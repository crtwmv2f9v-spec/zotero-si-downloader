/* global Services, ChromeUtils, Components, Zotero */
(function () {
  const { classes: Cc, interfaces: Ci, results: Cr } = Components;

  const StorageStream = Components.Constructor(
    "@mozilla.org/storagestream;1",
    "nsIStorageStream",
    "init"
  );
  const BufferedOutputStream = Components.Constructor(
    "@mozilla.org/network/buffered-output-stream;1",
    "nsIBufferedOutputStream",
    "init"
  );
  const BinaryInputStream = Components.Constructor(
    "@mozilla.org/binaryinputstream;1",
    "nsIBinaryInputStream",
    "setInputStream"
  );
  const ArrayBufferInputStream = Components.Constructor(
    "@mozilla.org/io/arraybuffer-input-stream;1",
    "nsIArrayBufferInputStream"
  );

  function hasPDFMagic(bytes) {
    if (!bytes || bytes.length < 5) return false;
    const limit = Math.min(bytes.length - 5, 1024);
    for (let i = 0; i <= limit; i++) {
      if (
        bytes[i] === 0x25 && // %
        bytes[i + 1] === 0x50 && // P
        bytes[i + 2] === 0x44 && // D
        bytes[i + 3] === 0x46 && // F
        bytes[i + 4] === 0x2d // -
      ) {
        return true;
      }
    }
    return false;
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

  function isChannelFromAuthWindow(channel, targetBrowser, authChromeWin) {
    try {
      const bc = channel.loadInfo?.browsingContext;
      if (bc?.top?.embedderElement && bc.top.embedderElement === targetBrowser) return true;
      if (bc?.embedderElement && bc.embedderElement === targetBrowser) return true;
      if (bc?.topChromeWindow && bc.topChromeWindow === authChromeWin) return true;
    } catch (_) {}
    try {
      const el = channel.notificationCallbacks?.getInterface(Ci.nsILoadContext)?.topFrameElement;
      if (el && el === targetBrowser) return true;
    } catch (_) {}
    try {
      const el = channel.loadGroup?.notificationCallbacks?.getInterface(Ci.nsILoadContext)?.topFrameElement;
      if (el && el === targetBrowser) return true;
    } catch (_) {}
    return false;
  }

  function hasWordOrRTFMagic(bytes) {
    if (!bytes || bytes.length < 5) return false;
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return true;
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return true;
    if (bytes[0] === 0x7b && bytes[1] === 0x5c && bytes[2] === 0x72 && bytes[3] === 0x74 && bytes[4] === 0x66) return true;
    return false;
  }

  function looksLikePDFDownloadChannel(contentType, disposition, urlSpec, mode = "si") {
    const ct = (contentType || "").toLowerCase();
    const isFulltext = mode === "fulltext";
    if (ct === "application/pdf" || ct === "application/x-pdf") {
      return true;
    }
    if (
      !isFulltext &&
      (ct === "application/msword" ||
        ct === "application/word" ||
        ct === "application/rtf" ||
        ct.includes("officedocument.wordprocessingml"))
    ) {
      return true;
    }
    const genericBinary =
      ct === "application/octet-stream" ||
      ct === "binary/octet-stream" ||
      ct === "application/download" ||
      ct === "application/force-download";
    if (!genericBinary) return false;
    const dispName = parseFilenameFromDisposition(disposition);
    if (isFulltext) {
      if (/\.pdf$/i.test(dispName)) return true;
      if (/\.pdf(?:[?#]|$)/i.test(urlSpec || "")) return true;
      if (/(?:\/doi\/pdfdirect\/|\/doi\/pdf\/|\/pdfft\b|\/content\/pdf\/|\/articlepdf\/|arxiv\.org\/pdf\/|chemrxiv\.org\/doi\/pdf\/)/i.test(urlSpec || "")) {
        return true;
      }
      return false;
    }
    if (/\.(?:pdf|docx?|rtf)$/i.test(dispName)) return true;
    if (/\.(?:pdf|docx?|rtf)(?:[?#]|$)/i.test(urlSpec || "")) return true;
    if (/(?:downloadSupplement|suppl_file|suppdata|ndownloader\.figshare\.com|MOESM|mmc\d+)/i.test(urlSpec || "")) {
      return true;
    }
    return false;
  }

  const SIAuthDialog = {
    session: null,
    browser: null,
    httpObserver: null,
    progressListener: null,
    downloadsTimer: null,
    downloadsBaseline: null,
    downloadsStartMs: 0,
    downloadsPendingSizes: new Map(),
    downloadsPolling: false,
    challengeStuckTimer: null,
    autoCheckTimer: null,
    autoCheckInFlight: false,
    autoRetriedAfterClear: false,
    busy: false,
    closed: false,

    isFulltextMode() {
      return this.session?.mode === "fulltext";
    },

    kindLabel() {
      return this.isFulltextMode() ? "正文 PDF" : "SI PDF";
    },

    extractButtonIdleText() {
      return this.isFulltextMode() ? "已完成认证，提取并下载正文 PDF" : "已完成认证，提取并下载 SI PDF";
    },

    init() {
      const rawArg = window.arguments?.[0] || Zotero.SIDownloader?._pendingAuthSession;
      if (Zotero.SIDownloader?._pendingAuthSession) {
        delete Zotero.SIDownloader._pendingAuthSession;
      }
      this.session = rawArg?.wrappedJSObject || rawArg || {};
      this.browser = document.getElementById("si-auth-browser");

      const isFT = this.isFulltextMode();
      const winTitle = isFT ? "正文 PDF 人工认证与下载助手" : "Supporting Information 人工认证与下载助手";
      try {
        document.title = winTitle;
        document.documentElement?.setAttribute("title", winTitle);
      } catch (_) {}

      const badge = document.getElementById("si-publisher-badge");
      const batchBadge = document.getElementById("si-batch-badge");
      const paperTitle = document.getElementById("si-paper-title");
      const extractBtn = document.getElementById("si-btn-extract");
      const pickBtn = document.getElementById("si-btn-pickfile");
      const finishBtn = document.getElementById("si-btn-finish");
      const stopBatchBtn = document.getElementById("si-btn-stop-batch");

      badge.textContent = this.session.publisher || "Publisher";
      paperTitle.textContent = this.session.paperTitle || "当前选中条目";
      paperTitle.title = this.session.paperTitle || "";

      if (extractBtn) extractBtn.textContent = this.extractButtonIdleText();
      if (pickBtn) {
        pickBtn.textContent = isFT ? "选择本地 PDF…" : "选择本地 SI…";
        pickBtn.title = isFT
          ? "直接选择本机已下载好的正文 PDF 挂载到当前条目"
          : "直接选择本机已下载好的 SI 文档（PDF / Word / ZIP，Word 自动无损转 PDF）挂载到当前条目";
      }
      if (Number(this.session.batchTotal) > 1) {
        const idx = Number(this.session.batchIndex) || 1;
        const tot = Number(this.session.batchTotal);
        if (batchBadge) {
          batchBadge.textContent = (isFT ? "正文" : "SI") + ` 认证 ${idx} / ${tot}`;
          batchBadge.style.display = "inline-block";
        }
        if (finishBtn) finishBtn.textContent = "跳过当前任务";
        if (stopBatchBtn) stopBatchBtn.style.display = "inline-block";
      }

      if (this.session.initialReason) {
        this.setStatus(this.session.initialReason, "warn");
      } else if (isFT) {
        this.setStatus(
          "请在下方页面完成人机验证或机构登录；通过后将自动捕获正文 PDF 并挂载到当前条目，也可以直接点击网页中的 Download PDF 按钮。",
          "warn"
        );
      }

      // Configure browser UA so Cloudflare Turnstile & publisher firewalls accept Gecko
      try {
        const plainUA = Zotero.VersionHeader?.getPlainFirefoxUA?.() || "";
        if (plainUA && this.browser?.browsingContext) {
          this.browser.browsingContext.customUserAgent = plainUA;
        }
        if (this.browser?.browsingContext) {
          this.browser.browsingContext.sandboxFlags &= ~0x80;
        }
      } catch (e) {
        Zotero.debug(`[SI Auth] UA setup warning: ${e}`);
      }

      this.bindUI();
      this.installHTTPObserver();
      this.installProgressListener();

      const startURL = this.session.initialURL || "about:blank";
      document.getElementById("si-url-input").value = startURL;
      if (startURL && startURL !== "about:blank") {
        this.navigateTo(startURL);
      }
    },

    bindUI() {
      document.getElementById("si-btn-extract").addEventListener("click", () => this.onExtractClick());
      document.getElementById("si-btn-sysbrowser").addEventListener("click", () => this.onSystemBrowserClick());
      document.getElementById("si-btn-pickfile").addEventListener("click", () => this.onPickLocalFileClick());
      document.getElementById("si-btn-finish").addEventListener("click", () => this.closeDialog());
      document.getElementById("si-btn-stop-batch")?.addEventListener("click", () => {
        if (this.session) this.session.stopBatchRequested = true;
        this.closeDialog();
      });
      document.getElementById("si-btn-back").addEventListener("click", () => {
        try {
          if (this.browser.canGoBack) this.browser.goBack();
        } catch (_) {}
      });
      document.getElementById("si-btn-forward").addEventListener("click", () => {
        try {
          if (this.browser.canGoForward) this.browser.goForward();
        } catch (_) {}
      });
      document.getElementById("si-btn-reload").addEventListener("click", () => this.reload());
      document.getElementById("si-btn-go").addEventListener("click", () => {
        const val = document.getElementById("si-url-input").value.trim();
        if (val) this.navigateTo(val);
      });
      document.getElementById("si-url-input").addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          const val = ev.target.value.trim();
          if (val) this.navigateTo(val);
        }
      });
    },

    setStatus(text, tone = "warn") {
      const box = document.getElementById("si-status-box");
      if (!box) return;
      box.textContent = text;
      if (tone === "ok") box.setAttribute("data-tone", "ok");
      else if (tone === "error") box.setAttribute("data-tone", "error");
      else box.removeAttribute("data-tone");
    },

    navigateTo(rawURL) {
      let url = String(rawURL || "").trim();
      if (!url) return;
      if (!/^https?:\/\//i.test(url) && !url.startsWith("about:")) {
        url = "https://" + url;
      }
      this.clearChallengeStuckWatchdog();
      this.clearAutoCheckTimer();
      try {
        document.getElementById("si-url-input").value = url;
        const uri = Services.io.newURI(url);
        this.browser.loadURI(uri, {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        });
      } catch (e) {
        this.setStatus(`无法打开链接：${e.message || e}`, "error");
      }
    },

    reload() {
      this.clearChallengeStuckWatchdog();
      this.clearAutoCheckTimer();
      try {
        this.browser.reloadWithFlags(Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE);
      } catch (_) {
        try {
          this.browser.reload();
        } catch (_) {}
      }
    },

    clearChallengeStuckWatchdog() {
      if (this.challengeStuckTimer) {
        window.clearTimeout(this.challengeStuckTimer);
        this.challengeStuckTimer = null;
      }
    },

    clearAutoCheckTimer() {
      if (this.autoCheckTimer) {
        window.clearTimeout(this.autoCheckTimer);
        this.autoCheckTimer = null;
      }
    },

    highlightSystemBrowserButton() {
      const btn = document.getElementById("si-btn-sysbrowser");
      if (btn && !btn.classList.contains("si-btn-success")) {
        btn.classList.add("si-btn-primary");
      }
    },

    armChallengeStuckWatchdog() {
      if (this.closed || this.downloadsTimer || this.challengeStuckTimer) return;
      this.challengeStuckTimer = window.setTimeout(async () => {
        this.challengeStuckTimer = null;
        if (this.closed || this.busy || this.downloadsTimer) return;
        try {
          const snap = await this.getPageSnapshot();
          const hasContent = Boolean((snap?.html || "").trim() || (snap?.bodyText || "").trim() || (snap?.title || "").trim());
          if (!hasContent || this.session.isChallengeSnapshot?.(snap)) {
            this.highlightSystemBrowserButton();
            this.setStatus(
              "内嵌浏览器人机验证超过 10 秒仍未出现可勾选框（Zotero 内置 Gecko 引擎在 Science 等 Cloudflare 站点易卡在无交互验证循环）。请直接点上方「系统浏览器打开（监听下载）」，在系统浏览器完成验证并下载后本窗口会自动捕获挂载。",
              "warn"
            );
          }
        } catch (_) {}
      }, 10000);
    },

    installProgressListener() {
      const self = this;
      this.progressListener = {
        QueryInterface: ChromeUtils.generateQI([Ci.nsIWebProgressListener, Ci.nsISupportsWeakReference]),
        onLocationChange(webProgress, request, location) {
          if (!webProgress.isTopLevel) return;
          const spec = location?.spec || "";
          if (spec && spec !== "about:blank") {
            const input = document.getElementById("si-url-input");
            if (input) input.value = spec;
          }
          self.scheduleAutoCheckAfterNavigation();
        },
        onStateChange(webProgress, request, stateFlags) {
          if (!webProgress.isTopLevel) return;
          if ((stateFlags & Ci.nsIWebProgressListener.STATE_STOP) && (stateFlags & Ci.nsIWebProgressListener.STATE_IS_WINDOW)) {
            self.scheduleAutoCheckAfterNavigation();
          }
        },
      };
      try {
        this.browser.webProgress.addProgressListener(
          this.progressListener,
          Ci.nsIWebProgress.NOTIFY_LOCATION | Ci.nsIWebProgress.NOTIFY_STATE_WINDOW
        );
      } catch (e) {
        Zotero.debug(`[SI Auth] addProgressListener failed: ${e}`);
      }
    },

    scheduleAutoCheckAfterNavigation() {
      if (this.closed || this.busy || this.autoRetriedAfterClear || this.autoCheckInFlight) return;
      const isFT = this.isFulltextMode();
      if (!isFT && !this.session?.blockedDirectCandidates?.length) return;
      this.clearAutoCheckTimer();
      this.autoCheckTimer = window.setTimeout(async () => {
        this.autoCheckTimer = null;
        if (this.closed || this.busy || this.autoRetriedAfterClear || this.autoCheckInFlight) return;
        this.autoCheckInFlight = true;
        try {
          const snap = await this.getPageSnapshot();
          if (this.closed || this.busy || this.autoRetriedAfterClear) return;
          if (!snap?.url || snap.url === "about:blank") return;
          const hasContent = Boolean((snap.html || "").trim() || (snap.bodyText || "").trim() || (snap.title || "").trim());
          if (!hasContent) {
            this.armChallengeStuckWatchdog();
            return;
          }
          if (this.session.isChallengeSnapshot?.(snap)) {
            this.armChallengeStuckWatchdog();
            return;
          }
          this.clearChallengeStuckWatchdog();
          this.autoRetriedAfterClear = true;
          const res = await this.session.tryQueuedCandidatesAfterAuth?.(this.browser, snap);
          if (this.closed) return;
          if (res?.downloaded > 0) {
            this.setStatus(
              `✓ 认证已通过，自动下载并挂载 ${res.downloaded} 个${this.kindLabel()}：${(res.names || []).join("；")}`,
              "ok"
            );
            if (!res.remaining || isFT) {
              window.setTimeout(() => {
                this.closeDialog();
              }, 650);
            }
            return;
          }
          if (isFT) {
            const extRes = await this.session.extractAndDownloadFromAuthBrowser?.(this.browser, snap);
            if (this.closed) return;
            if (extRes?.downloaded > 0) {
              this.setStatus(
                `✓ 认证已通过，自动提取并挂载${this.kindLabel()}：${(extRes.names || []).join("；")}`,
                "ok"
              );
              window.setTimeout(() => {
                this.closeDialog();
              }, 650);
            }
          }
        } catch (e) {
          Zotero.debug(`[SI Auth] Auto-check after nav skipped: ${e}`);
        } finally {
          this.autoCheckInFlight = false;
        }
      }, 1300);
    },

    installHTTPObserver() {
      const self = this;
      this.httpObserver = {
        observe(subject, topic) {
          if (topic !== "http-on-examine-response" || self.closed) return;
          let channel;
          try {
            channel = subject.QueryInterface(Ci.nsIHttpChannel);
          } catch (_) {
            return;
          }
          if (!isChannelFromAuthWindow(channel, self.browser, window)) return;

          let status = 0;
          try {
            status = channel.responseStatus;
          } catch (_) {
            return;
          }
          if (status >= 300 && status < 400) return;
          if (status !== 200) return;

          // Only intercept top-level or iframe document navigations (not subresource XHR/fetch)
          let isDoc = false;
          try {
            channel.QueryInterface(Ci.nsIRequest);
            isDoc = Boolean(channel.isDocument);
          } catch (_) {}
          if (!isDoc) return;

          let contentType = "";
          let disposition = "";
          try {
            contentType = channel.getResponseHeader("Content-Type").split(";")[0].trim().toLowerCase();
          } catch (_) {}
          try {
            disposition = channel.getResponseHeader("Content-Disposition") || "";
          } catch (_) {}

          const urlSpec = channel.URI?.spec || "";
          if (!looksLikePDFDownloadChannel(contentType, disposition, urlSpec, self.session?.mode || "si")) return;

          try {
            channel.setResponseHeader("Content-Disposition", "inline", false);
          } catch (_) {}

          try {
            channel.QueryInterface(Ci.nsITraceableChannel);
            const listener = self.createPDFStreamListener(urlSpec, contentType, disposition);
            const orig = channel.setNewListener(listener);
            try {
              orig.onStopRequest(channel, Cr.NS_BINDING_ABORTED);
            } catch (_) {}
          } catch (e) {
            Zotero.debug(`[SI Auth] Stream intercept failed: ${e}`);
          }
        },
      };
      Services.obs.addObserver(this.httpObserver, "http-on-examine-response", false);
    },

    createPDFStreamListener(urlSpec, contentType, disposition) {
      const self = this;
      let storageStream = null;
      let outStream = null;
      let started = false;

      return {
        QueryInterface: ChromeUtils.generateQI([Ci.nsIStreamListener, Ci.nsIRequestObserver]),
        onStartRequest() {
          started = true;
          storageStream = new StorageStream(8192, 0xffffffff);
          outStream = new BufferedOutputStream(storageStream.getOutputStream(0), 16384);
        },
        onDataAvailable(request, inputStream, offset, count) {
          if (!started) this.onStartRequest(request);
          outStream.writeFrom(inputStream, count);
        },
        async onStopRequest(request, statusCode) {
          try {
            if (outStream) {
              outStream.close();
              outStream = null;
            }
            if (!Components.isSuccessCode(statusCode) || !storageStream || !storageStream.length) {
              return;
            }
            const bin = new BinaryInputStream(storageStream.newInputStream(0));
            const buf = new ArrayBuffer(storageStream.length);
            bin.readArrayBuffer(buf.byteLength, buf);
            const bytes = new Uint8Array(buf);

            const dispFilename = parseFilenameFromDisposition(disposition);
            const isFT = self.isFulltextMode();
            const isWordStream =
              !isFT &&
              hasWordOrRTFMagic(bytes) &&
              (/\.(?:docx?|rtf)(?:[?#]|$)/i.test(dispFilename || urlSpec || "") ||
                contentType.includes("word") ||
                contentType.includes("officedocument.wordprocessingml"));

            if (!hasPDFMagic(bytes) && !isWordStream) {
              // Not a PDF or Word SI (e.g. .xlsx spreadsheet); pass to external helper if needed
              const extHelper = Cc["@mozilla.org/uriloader/external-helper-app-service;1"].getService(
                Ci.nsIExternalHelperAppService
              );
              const abStream = new ArrayBufferInputStream();
              abStream.setData(buf, 0, buf.byteLength);
              const sl = extHelper.doContent(contentType || "application/octet-stream", request, window, null);
              if (sl) {
                sl.onStartRequest(request);
                sl.onDataAvailable(request, abStream, 0, buf.byteLength);
                sl.onStopRequest(request, statusCode);
              }
              return;
            }

            if (isWordStream) {
              self.setStatus("检测到 Word 格式补充材料，正在通过 LibreOffice 自动转换为 PDF 并挂载…", "warn");
            }
            const res = await self.session.ingestCapturedPDF?.({
              bytes,
              filename: dispFilename,
              url: urlSpec,
              contentType: isWordStream ? contentType : "application/pdf",
            });
            const kind = self.kindLabel();
            if (res?.success) {
              self.setStatus(
                isFT
                  ? `✓ 已捕获并挂载${kind}：${res.filename}，即将自动关闭…`
                  : `✓ 已捕获并挂载 ${kind}：${res.filename}（共已下载 ${self.session.downloadedCount || 1} 个，可继续点击其他 SI 或点「完成 / 关闭」）`,
                "ok"
              );
              if (
                isFT ||
                (self.session.autoCloseOnFirstStreamPDF &&
                  (!self.session.expectedMinCount || self.session.downloadedCount >= self.session.expectedMinCount))
              ) {
                window.setTimeout(() => {
                  self.closeDialog();
                }, 650);
              }
            } else if (res?.skipped) {
              self.setStatus(`＝ 该${kind}已存在于当前条目中（${res.filename}），已自动跳过重复。`, "ok");
              if (isFT) {
                window.setTimeout(() => {
                  self.closeDialog();
                }, 650);
              }
            }
          } catch (e) {
            Zotero.logError(e);
            self.setStatus(`保存捕获的 PDF 失败：${e.message || e}`, "error");
          }
        },
      };
    },

    async getPageSnapshot() {
      const withTimeout = (promise, ms = 2500) =>
        Promise.race([
          promise,
          new Promise((_, reject) => window.setTimeout(() => reject(new Error("actor-timeout")), ms)),
        ]);

      // 1) In-process browser (remote="false") direct DOM access fast-path (0 IPC)
      try {
        const doc = this.browser?.contentDocument;
        const cwin = this.browser?.contentWindow;
        if (doc && cwin && doc.documentElement && (cwin.location?.href || "") !== "about:blank") {
          const baseURI = doc.documentURI || cwin.location?.href || "";
          const domLinks = [];
          for (const el of doc.querySelectorAll("a[href], area[href], [data-url], [data-href], [data-download-url]")) {
            const raw = (
              el.getAttribute("href") ||
              el.getAttribute("data-url") ||
              el.getAttribute("data-href") ||
              el.getAttribute("data-download-url") ||
              el.href ||
              ""
            ).trim();
            if (!raw || raw.startsWith("#") || /^(?:javascript:|mailto:|tel:)/i.test(raw)) continue;
            try {
              const abs = new cwin.URL(raw, baseURI).href;
              if (/^https?:\/\//i.test(abs)) {
                domLinks.push({
                  url: abs,
                  label: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200),
                  context: (el.parentElement?.textContent || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 500),
                  download: el.getAttribute("download") || "",
                  rel: el.getAttribute("rel") || "",
                });
              }
            } catch (_) {}
          }
          return {
            url: cwin.location?.href || baseURI,
            title: doc.title || "",
            bodyText: (doc.body?.innerText || "").slice(0, 12000),
            html: doc.documentElement.outerHTML || "",
            domLinks,
          };
        }
      } catch (_) {}

      // 2) Built-in Zotero PageData actor (mapped in omni.ja across all remote content processes)
      const wg = this.browser?.browsingContext?.currentWindowGlobal;
      if (wg) {
        try {
          const pageData = wg.getActor("PageData");
          const [html, title, bodyText] = await withTimeout(
            Promise.all([
              pageData.sendQuery("documentHTML"),
              pageData.sendQuery("title"),
              pageData.sendQuery("bodyText"),
            ]),
            2500
          );
          return {
            url: this.browser.currentURI?.spec || "",
            title: title || "",
            bodyText: bodyText || "",
            html: html || "",
            domLinks: [],
          };
        } catch (_) {}
      }
      return {
        url: this.browser?.currentURI?.spec || "",
        title: "",
        bodyText: "",
        html: "",
        domLinks: [],
      };
    },

    async onExtractClick() {
      if (this.busy) return;
      const btn = document.getElementById("si-btn-extract");
      const isFT = this.isFulltextMode();
      const kind = this.kindLabel();
      this.busy = true;
      btn.disabled = true;
      btn.textContent = "正在提取并下载…";
      try {
        const snap = await this.getPageSnapshot();
        const hasContent = Boolean((snap?.html || "").trim() || (snap?.bodyText || "").trim() || (snap?.title || "").trim());
        if (!hasContent) {
          this.highlightSystemBrowserButton();
          this.setStatus(
            "下方页面尚未加载完成或被验证脚本阻塞。若一直转圈无勾选框，请直接点上方「系统浏览器打开（监听下载）」在 Chrome/Safari 中完成验证并自动挂载。",
            "error"
          );
          return;
        }
        if (this.session.isChallengeSnapshot?.(snap)) {
          this.highlightSystemBrowserButton();
          this.setStatus(
            "当前页面仍处于人机验证或登录页。若一直转圈未出现勾选框，请直接点上方「系统浏览器打开（监听下载）」由 Chrome/Safari 完成验证并自动捕获 PDF。",
            "error"
          );
          return;
        }
        this.setStatus(
          isFT
            ? "正在扫描当前已认证页面中的正文 PDF 直链并下载…"
            : "正在扫描当前已认证页面中的补充材料（支持 PDF 及 Word 自动转 PDF）…",
          "warn"
        );
        const result = await this.session.extractAndDownloadFromAuthBrowser(this.browser, snap);
        if (result?.downloaded > 0) {
          this.setStatus(
            `✓ 成功下载并挂载 ${result.downloaded} 个${kind}：${result.names.join("；")}`,
            "ok"
          );
          window.setTimeout(() => {
            this.closeDialog();
          }, 650);
        } else if (result?.skipped > 0 && !result?.failed) {
          this.setStatus(`＝ 当前条目已包含页面上的全部 ${result.skipped} 个${kind}，无需重复下载。`, "ok");
          window.setTimeout(() => {
            this.closeDialog();
          }, 650);
        } else if (result?.streamingInProgress) {
          this.setStatus(result.reason || `正在浏览器内加载${kind}文件流并自动捕获，请稍候…`, "warn");
        } else {
          const detail = result?.reason || (isFT ? "未在当前页面识别到正文 PDF 直链" : "未在当前页面识别到可直连的 SI PDF / Word 文档");
          this.setStatus(
            isFT
              ? `自动提取未拿到正文 PDF（${detail}）。请直接在下方网页点击 Download PDF 按钮自动捕获，或点上方「系统浏览器打开（监听下载）」。`
              : `自动提取未拿到补充材料（${detail}）。您可以直接在下方网页点击 Supporting Information 链接（PDF / Word 均会自动捕获转存），或点上方「系统浏览器打开（监听下载）」。`,
            "error"
          );
        }
      } catch (e) {
        Zotero.logError(e);
        this.setStatus(`提取出错：${e.message || e}`, "error");
      } finally {
        this.busy = false;
        btn.disabled = false;
        btn.textContent = this.extractButtonIdleText();
      }
    },

    async onSystemBrowserClick() {
      const currentURL =
        document.getElementById("si-url-input").value.trim() ||
        this.browser?.currentURI?.spec ||
        this.session.initialURL ||
        "";
      if (!currentURL || currentURL === "about:blank") {
        this.setStatus("没有可用的网页地址。", "error");
        return;
      }
      try {
        const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
        const downloadsDir = PathUtils.join(home, "Downloads");
        const children = await IOUtils.getChildren(downloadsDir).catch(() => []);
        this.downloadsBaseline = new Set(children);
        this.downloadsStartMs = Date.now() - 1500;
        this.downloadsPendingSizes.clear();

        this.clearChallengeStuckWatchdog();
        Zotero.launchURL(currentURL);
        const btn = document.getElementById("si-btn-sysbrowser");
        btn.classList.remove("si-btn-primary");
        btn.classList.add("si-btn-success");
        btn.textContent = "正在监听 ~/Downloads…";
        this.setStatus(
          `已在系统默认浏览器打开页面。请在浏览器中认证并点击下载${this.kindLabel()}——下载到 ~/Downloads 后本窗口会自动复制到当前 Zotero 条目（保留原下载文件）！`,
          "ok"
        );

        if (!this.downloadsTimer) {
          this.downloadsTimer = window.setInterval(() => this.pollSystemDownloads(downloadsDir), 1000);
        }
      } catch (e) {
        this.setStatus(`打开系统浏览器失败：${e.message || e}`, "error");
      }
    },

    async pollSystemDownloads(downloadsDir) {
      if (this.closed || this.downloadsPolling) return;
      this.downloadsPolling = true;
      const isFT = this.isFulltextMode();
      try {
        const children = await IOUtils.getChildren(downloadsDir);
        for (const filePath of children) {
          if (this.downloadsBaseline?.has(filePath)) continue;
          const leaf = PathUtils.filename(filePath);
          if (!leaf || leaf.startsWith(".") || leaf.startsWith("~$")) continue;
          if (isFT ? !/\.pdf$/i.test(leaf) : !/\.(?:pdf|docx?|rtf|zip)$/i.test(leaf)) continue;
          if (await IOUtils.exists(filePath + ".crdownload")) continue;
          if (await IOUtils.exists(filePath + ".part")) continue;
          if (await IOUtils.exists(filePath + ".download")) continue;

          const stat = await IOUtils.stat(filePath).catch(() => null);
          if (!stat || stat.type === "directory" || stat.size < 512) continue;
          const fileTs = Math.max(stat.lastModified || 0, stat.creationTime || 0);
          if (fileTs && fileTs < this.downloadsStartMs) {
            this.downloadsBaseline.add(filePath);
            continue;
          }

          const prevSize = this.downloadsPendingSizes.get(filePath);
          if (prevSize !== stat.size) {
            this.downloadsPendingSizes.set(filePath, stat.size);
            continue;
          }

          const head = await IOUtils.read(filePath, { maxBytes: 1024 });
          if (isFT ? !hasPDFMagic(head) : !hasPDFMagic(head) && !hasWordOrRTFMagic(head)) continue;

          this.downloadsBaseline.add(filePath);
          this.downloadsPendingSizes.delete(filePath);

          const res = await this.session.ingestLocalPDFFile?.(filePath, {
            moveFromDownloads: false,
            sourceURL: document.getElementById("si-url-input").value.trim(),
          });
          if (res?.success) {
            this.setStatus(
              isFT
                ? `✓ 已从 ~/Downloads 自动捕获并挂载正文 PDF：${res.filename}，即将自动关闭…`
                : `✓ 已从 ~/Downloads 自动捕获并挂载：${res.filename}（共已挂载 ${this.session.downloadedCount || 1} 个；如无更多文件可点「完成 / 关闭」）`,
              "ok"
            );
            if (isFT) {
              window.setTimeout(() => {
                this.closeDialog();
              }, 650);
              return;
            }
          } else if (res?.skipped) {
            this.setStatus(`＝ 检测到 ${res.filename} 已存在于当前条目，跳过重复。`, "ok");
          }
        }
      } catch (e) {
        Zotero.debug(`[SI Auth] pollSystemDownloads warning: ${e}`);
      } finally {
        this.downloadsPolling = false;
      }
    },

    async onPickLocalFileClick() {
      const isFT = this.isFulltextMode();
      try {
        const fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
        fp.init(
          window.browsingContext,
          isFT ? "选择要挂载到当前条目的正文 PDF" : "选择要挂载到当前条目的补充材料（PDF 或 Word 自动转 PDF）",
          isFT ? Ci.nsIFilePicker.modeOpen : Ci.nsIFilePicker.modeOpenMultiple
        );
        if (isFT) {
          fp.appendFilter("PDF 文档 (*.pdf)", "*.pdf");
        } else {
          fp.appendFilter("补充材料文档 (*.pdf; *.docx; *.doc; *.zip)", "*.pdf; *.docx; *.doc; *.rtf; *.zip");
        }
        const rv = await new Promise((resolve) => fp.open(resolve));
        if (rv !== Ci.nsIFilePicker.returnOK) return;

        const files = [];
        if (isFT) {
          if (fp.file?.path) files.push(fp.file.path);
        } else {
          const iter = fp.files;
          while (iter.hasMoreElements()) {
            const f = iter.getNext().QueryInterface(Ci.nsIFile);
            if (f?.path) files.push(f.path);
          }
        }
        if (!files.length) return;

        let added = 0;
        const names = [];
        for (const p of files) {
          const res = await this.session.ingestLocalPDFFile?.(p, {
            moveFromDownloads: false,
            sourceURL: document.getElementById("si-url-input").value.trim(),
          });
          if (res?.success) {
            added++;
            names.push(res.filename);
          }
        }
        if (added > 0) {
          this.setStatus(`✓ 已手动挂载 ${added} 个${this.kindLabel()}：${names.join("；")}`, "ok");
          window.setTimeout(() => {
            this.closeDialog();
          }, 600);
        } else {
          this.setStatus("所选文件已存在于当前条目或不是有效 PDF。", "warn");
        }
      } catch (e) {
        this.setStatus(`选择本地文件失败：${e.message || e}`, "error");
      }
    },

    closeDialog() {
      this.cleanup();
      try {
        window.close();
      } catch (_) {}
    },

    cleanup() {
      if (this.closed) return;
      this.closed = true;
      this.clearChallengeStuckWatchdog();
      this.clearAutoCheckTimer();
      if (this.downloadsTimer) {
        window.clearInterval(this.downloadsTimer);
        this.downloadsTimer = null;
      }
      if (this.httpObserver) {
        try {
          Services.obs.removeObserver(this.httpObserver, "http-on-examine-response");
        } catch (_) {}
        this.httpObserver = null;
      }
      if (this.progressListener && this.browser?.webProgress) {
        try {
          this.browser.webProgress.removeProgressListener(this.progressListener);
        } catch (_) {}
        this.progressListener = null;
      }
      try {
        this.session?.onDialogClosed?.();
      } catch (_) {}
    },
  };

  window.SIAuthDialog = SIAuthDialog;
  window.addEventListener("load", () => SIAuthDialog.init(), { once: true });
  window.addEventListener("pagehide", () => SIAuthDialog.cleanup(), { once: true });
  window.addEventListener("unload", () => SIAuthDialog.cleanup(), { once: true });
})();
