/* global Zotero, XMLHttpRequest */
// One instance per plugin startup. Neither the HTTP nor browser path writes to Zotero.
function createDownloadEngine({ isChallengeText, loginGate }) {
  const timeout = 25000;
  const binaryAccept = "application/pdf,application/octet-stream,*/*;q=0.8";
  const authStatuses = new Set([401, 403, 407, 429, 503]);
  const isAuthStatus = status => authStatuses.has(status);
  const WORD_EXT_SET = new Set(["docx", "doc", "rtf"]);

  function hasWordOrRTFMagic(bytes) {
    if (!bytes || bytes.length < 5) return false;
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    // ZIP container (.docx): PK\x03\x04
    if (arr[0] === 0x50 && arr[1] === 0x4b && arr[2] === 0x03 && arr[3] === 0x04) return true;
    // OLE2 Compound Document (.doc): \xD0\xCF\x11\xE0
    if (arr[0] === 0xd0 && arr[1] === 0xcf && arr[2] === 0x11 && arr[3] === 0xe0) return true;
    // Rich Text Format (.rtf): {\rtf
    if (arr[0] === 0x7b && arr[1] === 0x5c && arr[2] === 0x72 && arr[3] === 0x74 && arr[4] === 0x66) return true;
    return false;
  }

  function hasPDFMagic(bytes) {
    if (!bytes || bytes.length < 5) return false;
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const limit = Math.min(arr.length - 5, 1024);
    for (let i = 0; i <= limit; i++) {
      if (
        arr[i] === 0x25 &&
        arr[i + 1] === 0x50 &&
        arr[i + 2] === 0x44 &&
        arr[i + 3] === 0x46 &&
        arr[i + 4] === 0x2d
      ) {
        return true;
      }
    }
    return false;
  }

  function normalizeEscapes(value) {
    return String(value || "")
      .replace(/\\u002[fF]/g, "/")
      .replace(/\\u003[aA]/g, ":")
      .replace(/\\u0026/g, "&")
      .replace(/\\u003[dD]/g, "=")
      .replace(/\\u002[dD]/g, "-")
      .replace(/\\\//g, "/")
      .replace(/&amp;/gi, "&")
      .replace(/&#x2F;/gi, "/")
      .replace(/&#47;/g, "/")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/g, "'")
      .trim();
  }

  function cleanURL(value, baseURL = "") {
    const raw = normalizeEscapes(value)
      .replace(/^[\s"'`(<\[]+|[\s"'`)>\],;]+$/g, "")
      .replace(/[.]+$/g, "");
    // Reject empty, in-page fragment anchors (#sec36, #mmc1), and non-HTTP schemes
    if (!raw || raw.startsWith("#") || /^(?:javascript:|mailto:|tel:|data:|blob:|about:)/i.test(raw)) return "";
    try {
      if (raw.startsWith("//")) return `https:${raw}`;
      if (/^https?:\/\//i.test(raw)) return new URL(raw).href;
      if (baseURL) return new URL(raw, baseURL).href;
    } catch (_) {}
    return "";
  }

  function extensionFromName(name) {
    const clean = String(name || "").split(/[?#]/)[0].trim();
    const m = clean.match(/\.([A-Za-z0-9]{1,8})$/);
    return m ? m[1].toLowerCase() : "";
  }

  function parseFilenameFromDisposition(disp) {
    if (!disp) return "";
    const star = disp.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
    if (star?.[1]) {
      try {
        return decodeURIComponent(star[1].trim().replace(/^["']|["']$/g, ""));
      } catch (_) {}
    }
    const quoted = disp.match(/filename\s*=\s*"([^"]+)"/i);
    if (quoted?.[1]) return quoted[1].trim();
    const plain = disp.match(/filename\s*=\s*([^;\r\n]+)/i);
    if (plain?.[1]) return plain[1].trim().replace(/^["']|["']$/g, "");
    return "";
  }

  function filenameFromURL(rawURL, fallback = "") {
    if (fallback && extensionFromName(fallback)) {
      return normalizeEscapes(fallback).replace(/^.*[\\/]/, "");
    }
    try {
      const u = new URL(rawURL);
      for (const key of ["file", "filename", "download", "name", "attachment"]) {
        const param = u.searchParams.get(key);
        if (param && extensionFromName(param)) {
          return decodeURIComponent(param).replace(/^.*[\\/]/, "");
        }
      }
      const last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
      if (last && (extensionFromName(last) || last.length <= 120)) {
        return last;
      }
    } catch (_) {}
    return (fallback || "Supporting_Information.pdf").replace(/^.*[\\/]/, "");
  }

  function getPlainUA() {
    try {
      const ua = Zotero.VersionHeader?.getPlainFirefoxUA?.();
      if (ua) return ua;
    } catch (_) {}
    return "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0";
  }

  const pending = new Set();
  let stopped = false;
  let interrupted = false;

  function interrupt() {
    interrupted = true;
    for (const cancel of pending) {
      try { cancel(); } catch (_) {}
    }
    pending.clear();
  }

  async function tracked(start) {
    if (stopped || interrupted) throw new Error("Download cancelled");
    let cancel;
    const register = fn => {
      if (typeof fn !== "function") return;
      if (cancel) pending.delete(cancel);
      cancel = fn;
      if (stopped || interrupted) fn();
      else pending.add(fn);
    };
    try {
      const result = await start(register);
      if (stopped || interrupted) throw new Error("Download cancelled");
      return result;
    } finally {
      pending.delete(cancel);
    }
  }

  function request(method, url, options) {
    return tracked(cancellerReceiver => Zotero.HTTP.request(method, url, {
      timeout, followRedirects: true, successCodes: false, errorDelayMax: 0,
      ...options, cancellerReceiver,
    }));
  }

  async function httpText(url, referrer = "", method = "GET", body = null) {
    const headers = {
      Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "User-Agent": getPlainUA(),
    };
    if (referrer) headers.Referer = referrer;
    const options = {
      responseType: "text",
      headers,
    };
    if (body != null) {
      options.body = body;
      options.headers["Content-Type"] = "application/json";
    }
    const resp = await request(method, url, options);
    return {
      text: resp?.responseText ?? (typeof resp?.response === "string" ? resp.response : ""),
      status: resp?.status || 0,
      contentType: resp?.getResponseHeader?.("Content-Type") || "",
      finalURL: resp?.responseURL || url,
    };
  }

  async function httpJSON(url, referrer = "", method = "GET", payload = null) {
    const res = await httpText(url, referrer, method, payload == null ? null : JSON.stringify(payload));
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return JSON.parse(res.text || "null");
  }

  async function httpJSONQuiet(url, timeoutMs = 8000) {
    try {
      const resp = await request("GET", url, {
        timeout: timeoutMs,
        responseType: "text",
        headers: {
          Accept: "application/json",
          "User-Agent": "zotero-si-downloader/2.0 (https://github.com/crtwmv2f9v-spec/zotero-si-downloader)",
        },
      });
      if ((resp?.status || 0) >= 200 && (resp?.status || 0) < 300) {
        return JSON.parse(resp.responseText || "null");
      }
    } catch (_) {}
    return null;
  }

  function browserRequest(url, timeoutMs) {
    return tracked(register => new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", url, true);
      xhr.withCredentials = true;
      xhr.responseType = "arraybuffer";
      xhr.timeout = timeoutMs;
      xhr.setRequestHeader("Accept", binaryAccept);
      xhr.onload = () => resolve(xhr);
      xhr.onerror = xhr.ontimeout = xhr.onabort = () => reject(new Error("Browser request failed"));
      register(() => xhr.abort());
      xhr.send();
    }));
  }

  function documentType(bytes, mime, candidate, name, supplement) {
    if (hasPDFMagic(bytes)) return "pdf";
    if (!supplement) return null;
    const ext = extensionFromName(name);
    // DOCX and ZIP share the same signature. Check the document metadata first.
    if (WORD_EXT_SET.has(ext) || WORD_EXT_SET.has(candidate.ext) || mime.includes("word") || mime === "application/rtf") {
      return hasWordOrRTFMagic(bytes) ? "word" : null;
    }
    if ((ext === "zip" || candidate.isArchive || mime === "application/zip") &&
        bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) return "zip";
    return null;
  }

  function inspect(response, candidate, supplement) {
    const status = response.status || 0;
    const finalURL = response.responseURL || candidate.url;
    // Never accept a partial PDF or an error body merely because its first bytes look valid.
    if (status !== 200) {
      return { success: false, status, authBlocked: isAuthStatus(status), networkError: !status, finalURL };
    }
    const header = key => response.getResponseHeader?.(key) || "";
    const mime = header("Content-Type").split(";")[0].trim().toLowerCase();
    const bytes = new Uint8Array(response.response || 0);
    const fallback = supplement ? candidate.filename || filenameFromURL(candidate.url, "SI.pdf") : "article.pdf";
    const name = parseFilenameFromDisposition(header("Content-Disposition")) || filenameFromURL(finalURL, fallback);
    const type = documentType(bytes, mime, candidate, name, supplement);
    if (type) return { type, bytes, name };
    const preview = new TextDecoder().decode(bytes.subarray(0, 16384));
    const authBlocked = mime.includes("html") || isChallengeText("", preview) || loginGate.test(preview);
    return { success: false, status, authBlocked, finalURL };
  }

  async function download(candidate, { browser, referrer, supplement = false, save }) {
    let result;
    try {
      // Keep API credentials out of browser requests.
      if (browser?.contentWindow && !candidate.headers) {
        const response = await browserRequest(candidate.url, supplement ? 15000 : 18000);
        result = inspect(response, candidate, supplement);
      }
    } catch (_) {
      // Remote browser or unavailable XHR. Fall back to the shared cookie jar.
    }
    if (!result?.type) {
      try {
        const headers = { Accept: binaryAccept, "User-Agent": getPlainUA() };
        if (referrer) headers.Referer = referrer;
        for (const [key, value] of Object.entries(candidate.headers || {})) {
          if (value != null && String(value).trim()) headers[key] = String(value);
        }
        const response = await request("GET", candidate.url, {
          timeout: supplement ? timeout : candidate.source === "wiley-tdm" ? 30000 : 18000,
          headers, responseType: "arraybuffer",
        });
        result = inspect(response, candidate, supplement);
      } catch (err) {
        const status = err?.status || err?.responseStatus || 0;
        return { success: false, authBlocked: isAuthStatus(status), networkError: !status,
          status, error: String(err?.message || err) };
      }
    }
    if (!result.type) return result;
    // Once saving begins, a failure must never trigger another download or import.
    try {
      return await save(result);
    } catch (err) {
      Zotero.logError(err);
      return { success: false, authBlocked: false, saveError: true, error: String(err?.message || err) };
    }
  }

  return {
    stop() { stopped = true; interrupt(); },
    interrupt, resume() { interrupted = false; },
    get stopped() { return stopped; },
    get cancelled() { return stopped || interrupted; },
    download, isAuthStatus, httpText, httpJSON, httpJSONQuiet,
    hasPDFMagic, hasWordOrRTFMagic, WORD_EXT_SET, normalizeEscapes, cleanURL, extensionFromName,
    parseFilenameFromDisposition, filenameFromURL,
  };
}
