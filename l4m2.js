const cheerio = require("cheerio");
const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

function generateUUID() {
  return crypto.randomUUID();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function decodeEscapes(str) {
  if (!str) return "";
  return String(str)
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) =>
      String.fromCharCode(parseInt(h, 16))
    )
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, u) =>
      String.fromCharCode(parseInt(u, 16))
    );
}

function normalizeUrl(rawUrl, baseUrl) {
  if (!rawUrl) return null;
  const trimmed = String(rawUrl).trim();
  if (trimmed.startsWith("//")) return "https:" + trimmed;
  return new URL(trimmed, baseUrl).href;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

function createCurlClient(proxyUrl, ua = DEFAULT_UA) {
  const cookieFile = path.join(
    os.tmpdir(),
    `l4m_ck_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`
  );

  function request(url, opts = {}) {
    const args = [
      "-sL",
      "-m",
      String(opts.timeoutSec || 25),
      "-w",
      "\n__CURL_EFFECTIVE_URL__:%{url_effective}\n__CURL_STATUS__:%{http_code}",
      "-A",
      ua,
      "-b",
      cookieFile,
      "-c",
      cookieFile,
    ];
    if (proxyUrl) args.push("-x", proxyUrl);
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        if (v !== undefined && v !== null) args.push("-H", `${k}: ${v}`);
      }
    }
    let finalUrl = url;
    if (opts.params) {
      const u = new URL(url);
      for (const [k, v] of opts.params.entries()) {
        u.searchParams.set(k, v);
      }
      finalUrl = u.href;
    }
    if (opts.postData !== undefined) {
      args.push("--data-raw", opts.postData);
    }
    args.push(finalUrl);

    const r = spawnSync("curl", args, {
      encoding: "utf8",
      maxBuffer: 25 * 1024 * 1024,
    });
    if (r.status !== 0) {
      throw new Error(`curl(${finalUrl}): ${(r.stderr || "").trim() || "exit " + r.status}`);
    }
    const raw = r.stdout || "";
    const markerIdx = raw.lastIndexOf("\n__CURL_EFFECTIVE_URL__:");
    let body = raw;
    let effectiveUrl = finalUrl;
    let status = 200;
    if (markerIdx !== -1) {
      body = raw.slice(0, markerIdx);
      const tail = raw.slice(markerIdx);
      effectiveUrl = tail.match(/__CURL_EFFECTIVE_URL__:([^\n]+)/)?.[1]?.trim() || finalUrl;
      status = Number(tail.match(/__CURL_STATUS__:(\d+)/)?.[1] || 200);
    }
    let data = body;
    if (!opts.rawText) {
      const trimmed = body.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          data = JSON.parse(trimmed);
        } catch {}
      }
    }
    return { status, finalUrl: effectiveUrl, data, text: body };
  }

  return {
    get: (url, opts = {}) => request(url, opts),
    post: (url, body, opts = {}) => request(url, { ...opts, postData: body }),
    cleanup: () => {
      try {
        if (fs.existsSync(cookieFile)) fs.unlinkSync(cookieFile);
      } catch {}
    },
  };
}

function pickSubPageUrls($, finalUrl) {
  const base = new URL(finalUrl);
  const candidates = [];
  const seen = new Set();
  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") || "").trim();
    if (
      !href ||
      href.startsWith("#") ||
      href.startsWith("javascript:") ||
      href.startsWith("mailto:") ||
      href.startsWith("tel:")
    ) {
      return;
    }
    try {
      const u = new URL(href, finalUrl);
      u.hash = "";
      if (
        u.hostname === base.hostname &&
        u.pathname !== base.pathname &&
        u.pathname.length > 1 &&
        !/\.(jpg|jpeg|png|gif|webp|svg|pdf|css|js|xml|ico)$/i.test(u.pathname) &&
        !u.pathname.startsWith("/wp-") &&
        !u.pathname.startsWith("/cdn-cgi/") &&
        !u.pathname.includes("/feed") &&
        !seen.has(u.href)
      ) {
        seen.add(u.href);
        candidates.push(u.href);
      }
    } catch {}
  });
  return candidates.length ? candidates : [finalUrl];
}

function extractTrafficConfigFromHtml(client, html, finalUrl) {
  const $ = cheerio.load(html);
  const scripts = [];

  $("script").each((_, el) => {
    const src =
      $(el).attr("src") ||
      $(el).attr("data-rocket-src") ||
      $(el).attr("data-src");
    if (src) {
      try {
        scripts.push(normalizeUrl(src, finalUrl));
      } catch {}
    }
  });

  // Order candidate widget scripts: service-v3.js -> service-v2.js -> service.js / /widget/
  const v3 = scripts.filter((s) => /service-v3\.js/i.test(s));
  const v2 = scripts.filter((s) => /service-v2\.js/i.test(s));
  const v1 = scripts.filter((s) => /service\.js|\/widget\//i.test(s) && !/service-v[23]\.js/i.test(s));
  const widgetCandidates = [...new Set([...v3, ...v2, ...v1])];

  if (!widgetCandidates.length) {
    throw new Error(`Không tìm thấy script widget/service-v2/v3.js trên ${finalUrl}`);
  }

  let parsedCfg = null;
  let lastMissing = "";
  for (const widgetScriptUrl of widgetCandidates) {
    const scriptRes = client.get(widgetScriptUrl, {
      rawText: true,
      headers: { Referer: finalUrl },
    });

    const rawJs = String(scriptRes.text || "");
    if (rawJs.length < 200) {
      lastMissing = `empty(${widgetScriptUrl})`;
      continue;
    }
    const decodedJs = decodeEscapes(rawJs);

    let key = null;
    try {
      key = new URL(widgetScriptUrl).searchParams.get("key");
    } catch {}
    if (!key) {
      const mKey =
        decodedJs.match(/var\s+traffic_key\s*=\s*["']([^"']+)["']/i) ||
        decodedJs.match(/var\s+[a-zA-Z0-9_]+\s*=\s*["']([A-Za-z0-9_-]{5,20})["']/);
      key = mKey ? mKey[1] : null;
    }

    let code = null;
    const mTrafficId = decodedJs.match(/var\s+traffic_id\s*=\s*["']([^"']+)["']/i);
    if (mTrafficId) {
      code = mTrafficId[1];
    } else {
      const hex32Matches = decodedJs.match(/\b[a-f0-9]{32}\b/gi) || [];
      code = hex32Matches[0] || null;
    }

    let session = null;
    const mSession = decodedJs.match(/var\s+traffic_session\s*=\s*["']([^"']+)["']/i);
    if (mSession) {
      session = mSession[1];
    } else {
      const hex24Matches = decodedJs.match(/\b[a-f0-9]{24}\b/gi) || [];
      session = hex24Matches[0] || null;
    }

    let domain = null;
    const mExplicitDomain = decodedJs.match(/var\s+traffic_domain\s*=\s*["']([^"']+)["']/i);
    if (mExplicitDomain) {
      domain = mExplicitDomain[1].replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    } else {
      const mWidgetDomain = decodedJs.match(/["']([a-z0-9.-]+\.[a-z]{2,})["'][\s\S]{0,120}?\/widget\/client\.js/i);
      if (mWidgetDomain) {
        domain = mWidgetDomain[1];
      } else {
        try {
          domain = new URL(widgetScriptUrl).hostname;
        } catch {}
      }
    }

    if (!domain || !key || !code || !session) {
      lastMissing = `domain=${domain}, key=${key}, code=${code}, session=${session}`;
      continue;
    }

    const mWait1 = decodedJs.match(/var\s+traffic_wait_time\s*=\s*(\d+)/);
    const mWait2 = decodedJs.match(/var\s+traffic_step_2_wait_time\s*=\s*(\d+)/);
    const waitStep1 = mWait1 ? Number(mWait1[1]) : 60;
    const waitStep2 = mWait2 ? Number(mWait2[1]) : 15;

    const scrollVar =
      decodedJs.match(/jscd\.hasOwnProperty\(["']([a-zA-Z0-9_]+)["']\)/)?.[1] || null;
    const isQuestMode = /get_quest_code\.html/i.test(decodedJs) || /service-v[23]\.js/i.test(widgetScriptUrl);

    const subPageUrls = pickSubPageUrls($, finalUrl);
    const subPageUrl = subPageUrls[0] || finalUrl;

    parsedCfg = {
      finalUrl,
      subPageUrl,
      subPageUrls,
      widgetScriptUrl,
      domain,
      key,
      code,
      session,
      waitStep1,
      waitStep2,
      scrollVar,
      isQuestMode,
    };
    break;
  }

  if (!parsedCfg) {
    throw new Error(`Thiếu tham số cấu hình -> ${lastMissing}`);
  }
  return parsedCfg;
}

function extractTrafficConfig(client, targetUrl, referer = "https://www.google.com/") {
  const res = client.get(targetUrl, {
    rawText: true,
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
      Referer: referer,
    },
  });
  return extractTrafficConfigFromHtml(client, res.text, res.finalUrl || targetUrl);
}

function evalClientRequest(clientJsCode) {
  const script = `
globalThis.jscd = {};
var jscd = globalThis.jscd;

${String(clientJsCode)}

try {
  if (jscd.request) {
    process.stdout.write(String(jscd.request));
  } else {
    process.stdout.write("ERROR:jscd keys=" + Object.keys(jscd).join(","));
  }
} catch (error) {
  process.stdout.write("ERROR:" + error.stack);
}

process.exit(0);
`;

  const executed = spawnSync(process.execPath, ["-"], {
    input: script,
    encoding: "utf8",
    timeout: 10000,
    maxBuffer: 10 * 1024 * 1024,
  });

  if (executed.error) throw executed.error;
  const out = String(executed.stdout || "").trim();
  if (!out || out.startsWith("ERROR:")) {
    throw new Error(`Không lấy được jscd.request (${out || executed.stderr})`);
  }
  return out;
}

async function runL4MFlow(targetUrl, onProgress = async () => {}, options = {}) {
  const proxyUrl = options.proxy || process.env.L4M_PROXY || process.env.PROXY_URL || null;
  const ua = options.userAgent || DEFAULT_UA;
  const client = createCurlClient(proxyUrl, ua);

  try {
    await onProgress("🔎 Đang đọc cấu hình widget...");
    const cfg1 = extractTrafficConfig(client, targetUrl, "https://www.google.com/");
    const originUrl = new URL(cfg1.finalUrl).origin;

    const headers = {
      accept: "*/*",
      "accept-language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
      "content-type": "application/x-www-form-urlencoded",
      origin: originUrl,
      referer: cfg1.finalUrl,
      "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "cross-site",
    };

    const clientId1 = generateUUID();
    const commonParams1 = {
      screen: "1280 x 720",
      browser: "Chrome",
      browserVersion: "124.0.0.0",
      browserMajorVersion: "124",
      mobile: "false",
      os: "Windows",
      osVersion: "10",
      cookies: "true",
      flashVersion: "no check",
      lang: "vi-VN",
      client_id: clientId1,
      href: cfg1.finalUrl,
      hostname: new URL(cfg1.finalUrl).hostname,
    };
    if (cfg1.scrollVar) commonParams1[cfg1.scrollVar] = "3";

    const payload1 = new URLSearchParams({
      traffic_session: cfg1.session,
      key: cfg1.key,
      pathname: new URL(cfg1.finalUrl).pathname || "/",
      ...commonParams1,
    });

    const clientRes1 = client.post(
      `https://${cfg1.domain}/widget/client.js`,
      payload1.toString(),
      { headers, rawText: true }
    );
    const reqHash1 = evalClientRequest(clientRes1.text);

    for (let sec = 1; sec <= cfg1.waitStep1 + 1; sec++) {
      if (sec === 1 || sec % 15 === 0 || sec >= cfg1.waitStep1) {
        await onProgress(`⏳ [Step 1] Đang chờ: ${sec}/${cfg1.waitStep1 + 1}s...`);
      }
      await sleep(1000);
    }

    if (cfg1.scrollVar) commonParams1[cfg1.scrollVar] = String(50 + Math.floor(Math.random() * 20));
    const paramsStep1 = new URLSearchParams({
      code: cfg1.code,
      traffic_session: cfg1.session,
      key: cfg1.key,
      request: reqHash1,
      pathname: new URL(cfg1.finalUrl).pathname || "/",
      ...commonParams1,
    });

    const step1Endpoint = cfg1.isQuestMode
      ? `https://${cfg1.domain}/widget/get_quest_code.html`
      : `https://${cfg1.domain}/widget/get_code.html`;

    const step1Res = client.get(step1Endpoint, {
      headers,
      params: paramsStep1,
    });

    const step1Data = step1Res.data || {};
    if (!cfg1.isQuestMode) {
      const codeV1 = step1Data.html || step1Data.code;
      if (!step1Data.success || !codeV1 || codeV1 === -1) {
        throw new Error(
          `[v1] Không lấy được mã: ${step1Data.info || JSON.stringify(step1Data)}`
        );
      }
      return {
        domain: cfg1.domain,
        step1Id: null,
        code: String(codeV1),
        raw: step1Data,
      };
    }

    const step1Id = step1Data.id;
    if (!step1Id) {
      throw new Error(
        `Không nhận được id ở Step 1: ${step1Data.info || JSON.stringify(step1Data)}`
      );
    }

    await onProgress(`✅ [Step 1] Xong — ID: \`${step1Id}\`. Đang vào Step 2 (${cfg1.subPageUrl})...`);

    let cfg2 = null;
    for (const candidateUrl of (cfg1.subPageUrls || [cfg1.subPageUrl]).slice(0, 5)) {
      try {
        cfg2 = extractTrafficConfig(client, candidateUrl, cfg1.finalUrl);
        break;
      } catch {}
    }
    if (!cfg2) {
      cfg2 = extractTrafficConfig(client, cfg1.finalUrl, cfg1.finalUrl);
    }
    const clientId2 = clientId1;
    const commonParams2 = {
      ...commonParams1,
      client_id: clientId2,
      href: cfg2.finalUrl,
      hostname: new URL(cfg2.finalUrl).hostname,
    };
    if (cfg2.scrollVar) commonParams2[cfg2.scrollVar] = "3";

    const payload2 = new URLSearchParams({
      ...commonParams2,
      traffic_session: cfg2.session,
      key: cfg2.key,
      pathname: new URL(cfg2.finalUrl).pathname || "/",
    });

    const clientRes2 = client.post(
      `https://${cfg2.domain}/widget/client.js`,
      payload2.toString(),
      { headers: { ...headers, referer: cfg2.finalUrl }, rawText: true }
    );

    let reqHash2 = reqHash1;
    if (clientRes2.status === 200 && clientRes2.text) {
      try {
        reqHash2 = evalClientRequest(clientRes2.text);
      } catch {}
    }

    for (let sec = 1; sec <= cfg2.waitStep2 + 1; sec++) {
      if (sec === 1 || sec % 10 === 0 || sec >= cfg2.waitStep2) {
        await onProgress(`⏳ [Step 2] Đang chờ: ${sec}/${cfg2.waitStep2 + 1}s...`);
      }
      await sleep(1000);
    }

    if (cfg2.scrollVar) commonParams2[cfg2.scrollVar] = String(18 + Math.floor(Math.random() * 10));
    const paramsStep2 = new URLSearchParams({
      ...commonParams2,
      id: step1Id,
      code: cfg2.code,
      traffic_session: cfg2.session,
      key: cfg2.key,
      request: reqHash2,
      pathname: new URL(cfg2.finalUrl).pathname || "/",
    });

    const step2Res = client.get(`https://${cfg2.domain}/widget/get_quest_code.html`, {
      headers: {
        ...headers,
        referer: cfg2.finalUrl,
      },
      params: paramsStep2,
    });

    const step2Data = step2Res.data || {};
    const codeResult = step2Data.html || step2Data.code;
    if (!codeResult || codeResult === -1) {
      throw new Error(
        `Step 2 không có mã: ${step2Data.info || JSON.stringify(step2Data)}`
      );
    }

    return {
      domain: cfg1.domain,
      step1Id,
      code: String(codeResult),
      raw: step2Data,
    };
  } finally {
    client.cleanup();
  }
}

module.exports = { runL4MFlow };

if (require.main === module) {
  const readline = require("readline");

  async function main() {
    let targetUrl = process.argv[2];

    if (!targetUrl && process.stdin.isTTY) {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      targetUrl = await new Promise((resolve) => {
        rl.question("🔗 Nhập target URL: ", (ans) => {
          rl.close();
          resolve(ans.trim());
        });
      });
    }

    if (!targetUrl) {
      console.log("Usage: node l4m.js <targetUrl>");
      process.exit(0);
    }

    if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
      targetUrl = "https://" + targetUrl;
    }

    console.log(`[*] Target URL: ${targetUrl}`);
    try {
      const result = await runL4MFlow(targetUrl, (msg) => console.log(msg));
      console.log("\n[+] Hoàn thành:", result);
    } catch (err) {
      console.error("\n[!] Lỗi:", err.message);
      process.exit(1);
    }
  }

  main();
}
