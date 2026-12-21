/* global createDownloadEngine, createPublishers, Services, ChromeUtils, Components, Zotero, IOUtils, PathUtils */
(function () {
  const { classes: Cc, interfaces: Ci } = Components;

  const PLUGIN_ID = "zotero-si-downloader@researchtools.local";
  const TOOLBAR_BTN_ID = "zotero-tb-si-download";
  const FULLTEXT_TOOLBAR_BTN_ID = "zotero-tb-fulltext-download";
  const KEY_ID = "zotero-si-downloader-key";
  const FULLTEXT_KEY_ID = "zotero-fulltext-downloader-key";
  const READER_BTN_CLASS = "zotero-reader-si-download-btn";
  const ICON_CHROME_URL = "chrome://zotero-si-downloader/content/icons/si-button.svg";
  const PDF_ICON_CHROME_URL = "chrome://zotero-si-downloader/content/icons/pdf-button.svg";
  const WILEY_TDM_PREF = "extensions.zotero.siDownloader.wileyTdmToken";
  const CHALLENGE_TITLE_RE =
    /just a moment|请稍候|attention required|verify you are human|确认您是真人|security check|access denied|human verification|bot verification|cloudflare|ddos-guard|radware|institutional login|sign in/i;

  const CHALLENGE_HTML_RE =
    /challenges\.cloudflare\.com|cf-browser-verification|cf_chl_opt|turnstile|id=["']captcha-box["']|g-recaptcha|h-captcha|px-captcha|datadome|verify you are human|确认您是真人|enable javascript and cookies to continue|_sec\/verify|bm-verify=/i;

  const LOGIN_GATE_RE =
    /sign in through your institution|institutional login|shibboleth|openathens|log in to access|purchase this article|get access to the full|wayf|webvpn/i;

  const CONFIG = {
    maxPDFsPerItem: 25,
    maxLandingPages: 10,
    maxFigshareArticles: 30,
    maxElsevierComponents: 10,
    prefixGenericFilenames: true,
  };

  const engine = createDownloadEngine({ isChallengeText, loginGate: LOGIN_GATE_RE });
  const { httpText, isAuthStatus, hasPDFMagic, hasWordOrRTFMagic, WORD_EXT_SET, normalizeEscapes,
    cleanURL, extensionFromName, parseFilenameFromDisposition, filenameFromURL } = engine;
  const {
    PLAIN_UA_HOSTS, SI_TEXT_RE, SI_URL_RE, getPII, detectPublisher, buildArticleURLs,
    createCollector, scanDocumentAndLinks, scanArticle, addWileyConstructedLinks, addElsevierConstructedLinks,
    expandFigshareURL, figshareSearchByDOIOrTitle, similarEnough, addEuropePMCSupplements, prepareCandidates,
    extractArxivID, collectFulltextCandidates, extractFulltextURLsFromHTML,
  } = createPublishers(engine, CONFIG, log);

  async function findSofficeBinary() {
    const candidates = [
      "/Applications/LibreOffice.app/Contents/MacOS/soffice",
      "/opt/homebrew/bin/soffice",
      "/usr/local/bin/soffice",
    ];
    for (const p of candidates) {
      if (await IOUtils.exists(p).catch(() => false)) return p;
    }
    return "";
  }

  async function convertWordBytesToPDF(wordBytes, rawFilename) {
    const sofficePath = await findSofficeBinary();
    if (!sofficePath) return null;

    const ext = WORD_EXT_SET.has(extensionFromName(rawFilename)) ? extensionFromName(rawFilename) : "docx";
    const tmpDir = await IOUtils.createUniqueDirectory(Zotero.getTempDirectory().path, "si-lo-conv-");
    const profileDir = PathUtils.join(tmpDir, "lo_profile");
    await IOUtils.makeDirectory(profileDir, { ignoreExisting: true });
    const inputPath = PathUtils.join(tmpDir, `si_source.${ext}`);
    const outputPath = PathUtils.join(tmpDir, "si_source.pdf");

    try {
      await IOUtils.write(inputPath, wordBytes);
      const profileURI = Services.io.newFileURI(Zotero.File.pathToFile(profileDir)).spec;
      const proc = Cc["@mozilla.org/process/util;1"].createInstance(Ci.nsIProcess);
      proc.init(Zotero.File.pathToFile(sofficePath));
      const args = [
        "--headless",
        "--nologo",
        "--nodefault",
        "--nofirststartwizard",
        `-env:UserInstallation=${profileURI}`,
        "--convert-to",
        "pdf",
        "--outdir",
        tmpDir,
        inputPath,
      ];
      await new Promise((resolve, reject) => {
        let finished = false;
        const win = Zotero.getMainWindow();
        const timer = win.setTimeout(() => {
          if (finished) return;
          finished = true;
          try {
            proc.kill();
          } catch (_) {}
          reject(new Error("LibreOffice 转换超时"));
        }, 45000);
        proc.runwAsync(args, args.length, {
          observe(_subject, topic) {
            if (finished) return;
            finished = true;
            win.clearTimeout(timer);
            if (topic === "process-finished") resolve();
            else reject(new Error(`LibreOffice 退出异常: ${topic}`));
          },
        });
      });

      if (await IOUtils.exists(outputPath)) {
        const pdfBytes = await IOUtils.read(outputPath);
        if (hasPDFMagic(pdfBytes)) {
          return pdfBytes;
        }
      }
      return null;
    } catch (e) {
      log(`Word->PDF conversion failed: ${e}`);
      return null;
    } finally {
      await IOUtils.remove(tmpDir, { recursive: true, ignoreAbsent: true }).catch(() => {});
    }
  }

  function log(msg) {
    Zotero.debug(`[SIDownloader] ${msg}`);
  }

  async function sha256HexFromBytes(bytes) {
    try {
      const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const win = Zotero.getMainWindow();
      const digest = await win.crypto.subtle.digest("SHA-256", arr);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch (_) {
      return "";
    }
  }

  async function sha256HexFromFile(path) {
    try {
      if (typeof IOUtils?.computeHexDigest === "function") {
        return await IOUtils.computeHexDigest(path, "sha256");
      }
      const bytes = await IOUtils.read(path);
      return await sha256HexFromBytes(bytes);
    } catch (_) {
      return "";
    }
  }

  function ensurePDFExtension(filename) {
    let safe = sanitizeLocalFilename(filename || "Supporting_Information.pdf");
    if (!/\.pdf$/i.test(safe)) {
      safe = safe.replace(/\.[^.]{1,6}$/, "") + ".pdf";
    }
    if (CONFIG.prefixGenericFilenames && /^(?:Supporting_Information|Supplementary_Information|document|download)\.pdf$/i.test(safe)) {
      safe = `SI_${safe}`;
    }
    return safe;
  }

  function sanitizeLocalFilename(filename) {
    let name = normalizeEscapes(filename || "Supporting_Information.pdf")
      .replace(/^.*[\\/]/, "")
      .trim();
    try {
      name = Zotero.File.getValidFileName(name);
    } catch (_) {
      name = name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_").replace(/[. ]+$/g, "");
    }
    if (!name) name = "Supporting_Information.pdf";
    if (name.length > 180) {
      const ext = extensionFromName(name);
      const suffix = ext ? `.${ext}` : "";
      name = `${name.slice(0, 180 - suffix.length)}${suffix}`;
    }
    return name;
  }

  async function cleanAppleDouble(filePath) {
    try {
      if (!filePath || !filePath.startsWith("/Volumes/")) return;
      const dir = PathUtils.parent(filePath);
      const leaf = PathUtils.filename(filePath);
      if (dir && leaf && !leaf.startsWith("._")) {
        await IOUtils.remove(PathUtils.join(dir, `._${leaf}`), { ignoreAbsent: true });
      }
    } catch (_) {}
  }

  function getDOI(item) {
    const fields = [item.getField("DOI"), item.getField("url"), item.getField("extra")]
      .filter(Boolean)
      .join("\n");
    const m = fields.match(/10\.\d{4,9}\/[A-Z0-9._;()/:+-]+/i);
    return m ? m[0].replace(/[\s.,;:)\]}]+$/g, "") : "";
  }

  function isChallengeText(title = "", htmlOrBody = "") {
    if (CHALLENGE_TITLE_RE.test(title)) return true;
    if (!CHALLENGE_HTML_RE.test(htmlOrBody)) return false;
    if (/cf-browser-verification|cf_chl_opt|verify you are human|确认您是真人|enable javascript and cookies to continue|id=["']captcha-box["']/i.test(htmlOrBody)) {
      return true;
    }
    // A widget may be embedded alongside actual article content.
    if (/MOESM\d*_ESM|ndownloader\.figshare\.com|ars\.els-cdn\.com\/content\/image\/1-s2\.0-[^"']+-mmc/i.test(htmlOrBody)) return false;
    if (/(?:g-recaptcha|h-captcha|turnstile)/i.test(htmlOrBody) &&
        /<meta\b[^>]*\bname\s*=\s*["']citation_(?:title|doi)["']/i.test(htmlOrBody)) {
      for (const [, href, label] of htmlOrBody.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#]+)["'][^>]*>([^<]{0,200})/gi)) {
        if (SI_URL_RE.test(href) || SI_TEXT_RE.test(label)) return false;
      }
    }
    return true;
  }

  function isChallengeSnapshot(snap) {
    if (!snap) return false;
    return isChallengeText(snap.title || "", `${snap.bodyText || ""}\n${(snap.html || "").slice(0, 40000)}`);
  }

  function createSerialQueue() {
    let tail = Promise.resolve();
    return {
      run(fn) {
        const next = tail.then(
          () => fn(),
          () => fn()
        );
        tail = next.then(
          () => undefined,
          () => undefined
        );
        return next;
      },
      async drain(timeoutMs = 15000) {
        const win = Zotero.getMainWindow?.();
        let timer = null;
        try {
          await Promise.race([
            tail,
            new Promise((resolve) => {
              if (win?.setTimeout) timer = win.setTimeout(resolve, timeoutMs);
              else resolve();
            }),
          ]);
        } finally {
          if (timer != null && win?.clearTimeout) {
            try {
              win.clearTimeout(timer);
            } catch (_) {}
          }
        }
      },
    };
  }

  function parseHTML(html) {
    const win = Zotero.getMainWindow();
    return new win.DOMParser().parseFromString(String(html || ""), "text/html");
  }

  const SI_FILENAME_RE =
    /(?:supporting|supplementary|supplemental|supp(?:mat|info|data)|[-_.]suppl\.(?:pdf|docx?|rtf)$|[-_.]si[-_.]?\d+|[-_.]si\.(?:pdf|docx?|rtf)$|-sup-\d+|moesm\d*_esm|-mmc\d+|[-_.]esm\.(?:pdf|docx?|rtf)$|[-_.]esi\.(?:pdf|docx?|rtf)$|[-_.]sm\.(?:pdf|docx?|rtf)$)/i;

  function isLikelySIChild(att) {
    const title = att.getField?.("title") || "";
    const url = att.getField?.("url") || "";
    const fn = att.attachmentFilename || "";
    // Mixed-case Si is the chemical symbol for silicon, often at the start of a title.
    if (/^SI\b/.test(title) || /^si(?:\.(?:pdf|docx?|rtf))?$/i.test(title.trim())) return true;
    if (/^si\.(?:pdf|docx?|rtf)$/i.test(fn)) return true;
    if (/^SI[-_](?:[^-_]+[-_])?(?:19|20)\d{2}[-_]/.test(fn)) return true;
    if (SI_TEXT_RE.test(title)) return true;
    if (url && SI_URL_RE.test(url)) return true;
    if (fn && SI_FILENAME_RE.test(fn)) return true;
    return false;
  }

  async function locateMainAttachmentDirectory(parentItem) {
    const ids = parentItem.getAttachments?.() || [];
    const atts = ids.length ? Zotero.Items.get(ids) : [];
    const candidates = [];

    for (const att of atts) {
      if (!att?.isAttachment?.() || att.deleted) continue;
      // Only link SI into the same folder when the main attachment itself is a user-managed linked file (e.g. ZotFile/Attanger).
      // Never write linked files into Zotero's internal storage/<KEY>/ directory of an imported attachment,
      // because deleting/replacing the main attachment wipes that directory and breaks synced links.
      if (att.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_LINKED_FILE) continue;
      if (isLikelySIChild(att)) continue;
      let p = "";
      try {
        p = await att.getFilePathAsync();
      } catch (_) {
        continue;
      }
      if (!p) continue;
      const exists = await IOUtils.exists(p).catch(() => false);
      if (!exists) continue;

      const title = att.getField("title") || "";
      const fn = att.attachmentFilename || "";
      const ct = att.attachmentContentType || "";
      let score = 0;
      if (ct === "application/pdf" || /\.pdf$/i.test(fn)) score += 100;
      if (/full[\s_-]*text|article[\s_-]*pdf|publisher[\s_-]*pdf|正文/i.test(`${title} ${fn}`)) score += 40;
      candidates.push({ att, path: p, score });
    }

    if (!candidates.length) return null;
    candidates.sort((a, b) => b.score - a.score);
    const anchor = candidates[0];
    const dir = PathUtils.parent(anchor.path);
    if (!dir) return null;
    return {
      directory: dir,
      anchorAttachment: anchor.att,
      anchorPath: anchor.path,
    };
  }

  function isSpecificSIFilename(filename) {
    const lower = String(filename || "").trim().toLowerCase();
    if (!lower || !lower.endsWith(".pdf")) return false;
    return !/^(?:si_)?(?:supporting[_ -]?information|supplementary[_ -]?(?:information|material|materials|data|file|files)|supplement|document|download|index|file|si|esi|\d+)\.pdf$/i.test(
      lower
    );
  }

  async function collectExistingState(parentItem) {
    const urls = new Set();
    const filenames = new Set();
    const siFilenames = new Set();
    const hashes = new Set();
    const ids = parentItem.getAttachments?.() || [];
    const atts = ids.length ? Zotero.Items.get(ids) : [];

    for (const att of atts) {
      if (!att?.isAttachment?.()) continue;
      if (att.deleted) continue;
      const u = normalizeEscapes(att.getField("url") || "").replace(/#.*$/, "");
      const fn = String(att.attachmentFilename || "").toLowerCase();
      if (u) urls.add(u);
      try {
        const p = await att.getFilePathAsync();
        if (p && (await IOUtils.exists(p))) {
          if (fn) {
            filenames.add(fn);
            if (isLikelySIChild(att)) siFilenames.add(fn);
          }
          const h = await sha256HexFromFile(p);
          if (h) hashes.add(h);
        }
      } catch (_) {}
    }
    return { urls, filenames, siFilenames, hashes };
  }

  function isFileExistsError(err) {
    const name = String(err?.name || "");
    const msg = String(err?.message || err || "");
    return (
      name === "NoModificationAllowedError" ||
      name === "InvalidAccessError" ||
      /already exists|EEXIST/i.test(msg)
    );
  }

  async function writeUniqueFileInDirectory(directory, requestedFilename, bytes) {
    const safeName = sanitizeLocalFilename(requestedFilename);
    const ext = extensionFromName(safeName);
    const suffix = ext ? `.${ext}` : "";
    const stem = suffix ? safeName.slice(0, -suffix.length) : safeName;

    for (let i = 1; i <= 999; i++) {
      const fn = i === 1 ? safeName : `${stem} (${i})${suffix}`;
      const candidatePath = PathUtils.join(directory, fn);
      try {
        await IOUtils.write(candidatePath, bytes, { mode: "create" });
        return { path: candidatePath, filename: fn };
      } catch (err) {
        if (isFileExistsError(err)) continue;
        throw err;
      }
    }
    throw new Error(`无法生成唯一文件名：${safeName}`);
  }

  function isLibraryFilesEditable(parentItem) {
    try {
      const lib = Zotero.Libraries.get(parentItem.libraryID);
      if (lib && lib.filesEditable === false) return false;
    } catch (_) {}
    return true;
  }

  async function saveBytesAndAttachPDF(parentItem, bytes, rawFilename, sourceURL, existing, destination) {
    if (!hasPDFMagic(bytes)) {
      return { success: false, notPDF: true };
    }
    const cleanURLKey = normalizeEscapes(sourceURL || "").replace(/#.*$/, "");
    const hash = await sha256HexFromBytes(bytes);
    const desiredName = ensurePDFExtension(rawFilename || filenameFromURL(sourceURL, "Supporting_Information.pdf"));

    if (hash && existing.hashes.has(hash)) {
      return { skipped: true, filename: desiredName };
    }
    if (isSpecificSIFilename(desiredName) && existing.siFilenames?.has(desiredName.toLowerCase())) {
      return { skipped: true, filename: desiredName };
    }
    if (cleanURLKey && existing.urls.has(cleanURLKey) && existing.filenames.has(desiredName.toLowerCase())) {
      return { skipped: true, filename: desiredName };
    }

    return storeSupplement({
      parentItem, bytes, filename: desiredName, contentType: "application/pdf", sourceURL, existing, destination, hash,
    });
  }

  async function setAttachmentSource(att, url) {
    if (!url || !att) return;
    try {
      att.setField("url", url);
      att.setField("accessDate", "CURRENT_TIMESTAMP");
      await att.saveTx();
    } catch (_) {}
  }

  async function storeSupplement({ parentItem, bytes, filename, contentType, sourceURL, existing, destination, hash }) {
    const lib = Zotero.Libraries.get(parentItem.libraryID);
    const linked = !!destination?.directory && (!lib || lib.libraryType === "user");
    let att, path;
    if (linked) {
      const out = await writeUniqueFileInDirectory(destination.directory, filename, bytes);
      path = out.path;
      filename = out.filename;
      try {
        await Zotero.File.setNormalFilePermissions(path);
      } catch (_) {}
      try {
        att = await Zotero.Attachments.linkFromFile({
          file: path, parentItemID: parentItem.id, contentType, title: "Supporting Information — " + filename,
        });
      } catch (err) {
        await IOUtils.remove(path, { ignoreAbsent: true }).catch(() => {});
        await cleanAppleDouble(path);
        throw err;
      }
    } else {
      const tmpDir = await IOUtils.createUniqueDirectory(Zotero.getTempDirectory().path, "si-");
      try {
        const file = PathUtils.join(tmpDir, filename);
        await IOUtils.write(file, bytes, { mode: "create" });
        att = await Zotero.Attachments.importFromFile({
          file, libraryID: parentItem.libraryID, parentItemID: parentItem.id,
          contentType, title: "Supporting Information — " + filename,
        });
      } finally {
        await IOUtils.remove(tmpDir, { recursive: true, ignoreAbsent: true }).catch(() => {});
      }
      try { path = await att?.getFilePathAsync?.(); } catch (_) {}
    }

    await setAttachmentSource(att, sourceURL);
    if (path) await cleanAppleDouble(path);
    const key = normalizeEscapes(sourceURL || "").replace(/#.*$/, "");
    if (key) existing.urls.add(key);
    if (hash) existing.hashes.add(hash);
    existing.filenames.add(filename.toLowerCase());
    existing.siFilenames?.add(filename.toLowerCase());
    return { success: true, filename, path: path || "", linked, attachmentID: att?.id };
  }

  async function saveWordFallbackOrPDF(parentItem, bytes, rawFilename, sourceURL, existing, destination) {
    if (hasPDFMagic(bytes)) {
      return await saveBytesAndAttachPDF(parentItem, bytes, rawFilename, sourceURL, existing, destination);
    }
    if (hasWordOrRTFMagic(bytes)) {
      const convertedPDF = await convertWordBytesToPDF(bytes, rawFilename);
      if (convertedPDF && hasPDFMagic(convertedPDF)) {
        const pdfName = ensurePDFExtension((rawFilename || "Supporting_Information").replace(/\.(?:docx?|rtf)$/i, ".pdf"));
        const res = await saveBytesAndAttachPDF(parentItem, convertedPDF, pdfName, sourceURL, existing, destination);
        if (res.success) res.convertedFromWord = true;
        return res;
      }
      // Fallback if LibreOffice is unavailable: attach the Word file directly so user never loses SI
      const ext = WORD_EXT_SET.has(extensionFromName(rawFilename)) ? extensionFromName(rawFilename) : "docx";
      const safeWordName = sanitizeLocalFilename(
        /\.(?:docx?|rtf)$/i.test(rawFilename || "") ? rawFilename : `${rawFilename || "Supporting_Information"}.${ext}`
      );
      const mime =
        ext === "doc"
          ? "application/msword"
          : ext === "rtf"
          ? "application/rtf"
          : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      const hash = await sha256HexFromBytes(bytes);
      if (hash && existing.hashes.has(hash)) {
        return { skipped: true, filename: safeWordName };
      }

      return storeSupplement({
        parentItem, bytes, filename: safeWordName, contentType: mime, sourceURL, existing, destination, hash,
      });
    }
    return { success: false, notPDF: true };
  }

  async function extractPDFsFromZipBytes(parentItem, zipBytes, sourceURL, existing, destination) {
    const tmpDir = await IOUtils.createUniqueDirectory(Zotero.getTempDirectory().path, "si-zip-");
    const zipPath = PathUtils.join(tmpDir, "supplement.zip");
    const names = [];
    let downloaded = 0;
    let skipped = 0;

    try {
      await IOUtils.write(zipPath, zipBytes);
      const zipFile = Zotero.File.pathToFile(zipPath);
      const zipReader = Cc["@mozilla.org/libjar/zip-reader;1"].createInstance(Ci.nsIZipReader);
      zipReader.open(zipFile);
      try {
        const processPattern = async (globPat) => {
          const entries = zipReader.findEntries(globPat);
          while (entries.hasMore()) {
            const entryName = entries.getNext();
            if (!entryName || entryName.includes("__MACOSX") || /(?:^|\/)\._/.test(entryName)) continue;
            const entryObj = zipReader.getEntry(entryName);
            if (entryObj?.isDirectory) continue;
            const rawLeaf = entryName.split("/").pop() || "SI.pdf";
            const extractedPath = PathUtils.join(tmpDir, `${Date.now()}_${sanitizeLocalFilename(rawLeaf)}`);
            zipReader.extract(entryName, Zotero.File.pathToFile(extractedPath));
            const entryBytes = await IOUtils.read(extractedPath);
            const res = await saveWordFallbackOrPDF(
              parentItem,
              entryBytes,
              rawLeaf,
              `${sourceURL}#${entryName}`,
              existing,
              destination
            );
            if (res.success) {
              downloaded++;
              names.push(res.filename);
            } else if (res.skipped) {
              skipped++;
            }
          }
        };
        await processPattern("*.pdf");
        if (!downloaded && !skipped) {
          await processPattern("*.docx");
          await processPattern("*.doc");
        }
      } finally {
        try {
          zipReader.close();
        } catch (_) {}
      }
    } catch (e) {
      log(`ZIP PDF extraction failed: ${e}`);
    } finally {
      await IOUtils.remove(tmpDir, { recursive: true, ignoreAbsent: true }).catch(() => {});
    }
    return { downloaded, skipped, names };
  }

  async function tryDownloadCandidateDirect(parentItem, candidate, existing, destination, browser) {
    const clean = normalizeEscapes(candidate.url).replace(/#.*$/, "");
    const rawCandName = candidate.filename || filenameFromURL(candidate.url, "SI.pdf");
    const tentativePDFName = ensurePDFExtension(rawCandName.replace(/\.(?:docx?|rtf)$/i, ".pdf"));
    if (isSpecificSIFilename(tentativePDFName) && existing.siFilenames?.has(tentativePDFName.toLowerCase())) {
      return { skipped: true, filename: tentativePDFName };
    }
    if (clean && existing.urls.has(clean) && existing.filenames.has(tentativePDFName.toLowerCase())) {
      return { skipped: true, filename: tentativePDFName };
    }

    return engine.download(candidate, {
      browser, supplement: true, referrer: candidate.referrer || parentItem.getField("url"),
      save({ type, bytes, name }) {
        if (type === "zip") return extractPDFsFromZipBytes(parentItem, bytes, candidate.url, existing, destination);
        if (type === "word") return saveWordFallbackOrPDF(parentItem, bytes, name, candidate.url, existing, destination);
        return saveBytesAndAttachPDF(parentItem, bytes, name, candidate.url, existing, destination);
      },
    });
  }

  async function openInteractiveAuthDialog(parentItem, context) {
    if (engine.stopped || !Zotero.SIDownloader) {
      return { downloaded: 0, names: [], directory: "" };
    }
    const win = Zotero.getMainWindow();
    const destination = await locateMainAttachmentDirectory(parentItem);
    const existing = await collectExistingState(parentItem);
    const sessionQueue = createSerialQueue();

    return await new Promise((resolve) => {
      let resolved = false;
      let finishing = false;
      const downloadedNames = [];

      const finish = () => {
        if (resolved) return;
        resolved = true;
        resolve({
          downloaded: downloadedNames.length,
          names: downloadedNames,
          directory: destination?.directory || "",
        });
      };

      const session = {
        publisher: context.publisher,
        paperTitle: parentItem.getField("title") || "未命名条目",
        initialURL: context.initialURL,
        initialReason: context.reasonText,
        blockedDirectCandidates: context.blockedCandidates || [],
        autoCloseOnFirstStreamPDF: Boolean(context.directSinglePDFMode),
        expectedMinCount: context.blockedCandidates?.length || 1,
        downloadedCount: 0,

        isChallengeSnapshot,

        ingestCapturedPDF({ bytes, filename, url }) {
          return sessionQueue.run(async () => {
            const freshDest = (await locateMainAttachmentDirectory(parentItem)) || destination;
            const res = await saveWordFallbackOrPDF(
              parentItem,
              bytes,
              filename || filenameFromURL(url, "Supporting_Information.pdf"),
              url,
              existing,
              freshDest
            );
            if (res.success) {
              this.downloadedCount++;
              downloadedNames.push(res.filename);
            }
            return res;
          });
        },

        ingestLocalPDFFile(filePath, opts = {}) {
          return sessionQueue.run(async () => {
            const bytes = await IOUtils.read(filePath);
            const leaf = PathUtils.filename(filePath);
            const freshDest = (await locateMainAttachmentDirectory(parentItem)) || destination;
            let res;
            if (/\.zip$/i.test(leaf) && bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
              const zres = await extractPDFsFromZipBytes(parentItem, bytes, opts.sourceURL || "", existing, freshDest);
              if (zres.downloaded > 0) {
                this.downloadedCount += zres.downloaded;
                downloadedNames.push(...zres.names);
                // Never delete the source ZIP: it may contain non-PDF scientific data (.xlsx, .cif, videos, etc.).
                return { success: true, filename: zres.names.join("；") };
              }
              return { skipped: zres.skipped > 0, filename: leaf };
            }
            res = await saveWordFallbackOrPDF(
              parentItem,
              bytes,
              leaf,
              opts.sourceURL || "",
              existing,
              freshDest
            );
            if (res.success) {
              this.downloadedCount++;
              downloadedNames.push(res.filename);
            }
            return res;
          });
        },

        async fetchCandidateViaAuthBrowser(browser, candidate, pageURL) {
          const request = { ...candidate, referrer: pageURL || candidate.referrer };
          const freshDest = (await locateMainAttachmentDirectory(parentItem)) || destination;
          return tryDownloadCandidateDirect(parentItem, request, existing, freshDest, browser);
        },

        tryQueuedCandidatesAfterAuth(browser, snap) {
          return sessionQueue.run(async () => {
            let count = 0;
            let remaining = 0;
            const names = [];
            for (const cand of this.blockedDirectCandidates || []) {
              const r = await this.fetchCandidateViaAuthBrowser(browser, cand, snap?.url || "");
              if (r?.success) {
                count++;
                this.downloadedCount++;
                downloadedNames.push(r.filename);
                names.push(r.filename);
              } else if (r?.downloaded > 0) {
                count += r.downloaded;
                this.downloadedCount += r.downloaded;
                downloadedNames.push(...(r.names || []));
                names.push(...(r.names || []));
              } else if (!r?.skipped) {
                remaining++;
              }
            }
            return { downloaded: count, names, remaining };
          });
        },

        extractAndDownloadFromAuthBrowser(browser, snap) {
          return sessionQueue.run(async () => {
          const baseURL = snap?.url || context.initialURL || "";
          const collector = createCollector(baseURL);
          const doc = snap?.html ? parseHTML(snap.html) : null;
          scanArticle(doc, snap?.html || "", baseURL, collector, parentItem, context.publisher, context.doi, snap?.domLinks);

          await expandLandingPages(collector, context.doi, { count: 0 }, baseURL);

          for (const prev of this.blockedDirectCandidates || []) {
            collector.add(prev.url, {
              filename: prev.filename,
              title: prev.title,
              context: "Supporting Information PDF",
              force: true,
              referrer: baseURL || prev.referrer,
              source: "queued",
            });
          }

          const { pdfCandidates, zipCandidates } = prepareCandidates(collector.candidates);
          let downloaded = 0;
          let skipped = 0;
          let failed = 0;
          const names = [];

          for (const cand of pdfCandidates) {
            const r = await this.fetchCandidateViaAuthBrowser(browser, cand, baseURL);
            if (r?.success) {
              downloaded++;
              this.downloadedCount++;
              downloadedNames.push(r.filename);
              names.push(r.filename);
            } else if (r?.skipped) {
              skipped++;
            } else {
              failed++;
            }
          }

          if (!downloaded && zipCandidates.length) {
            for (const zc of zipCandidates) {
              const r = await this.fetchCandidateViaAuthBrowser(browser, zc, baseURL);
              if (r?.downloaded > 0) {
                downloaded += r.downloaded;
                this.downloadedCount += r.downloaded;
                downloadedNames.push(...(r.names || []));
                names.push(...(r.names || []));
                break;
              }
            }
          }

          if (!downloaded && !skipped && context.publisher === "Elsevier") {
            const pii = getPII(parentItem, `${baseURL} ${(snap?.html || "").slice(0, 20000)}`);
            if (pii) {
              const freshDest = (await locateMainAttachmentDirectory(parentItem)) || destination;
              const probe = await probeElsevierComponents(parentItem, pii, baseURL, existing, freshDest);
              if (probe.downloaded > 0) {
                downloaded += probe.downloaded;
                this.downloadedCount += probe.downloaded;
                downloadedNames.push(...probe.names);
                names.push(...probe.names);
              } else if (probe.skipped > 0) {
                skipped += probe.skipped;
              }
            }
          }

          // Last-mile browser navigation trigger: ONLY if a genuine file download URL failed XHR due to cross-origin Turnstile
          if (!downloaded && pdfCandidates.length >= 1 && failed > 0) {
            const firstBlocked = pdfCandidates[0];
            if (firstBlocked.url && firstBlocked.url !== baseURL.replace(/#.*$/, "")) {
              this.autoCloseOnFirstStreamPDF = pdfCandidates.length === 1;
              this.expectedMinCount = this.downloadedCount + 1;
              try {
                browser.loadURI(Services.io.newURI(firstBlocked.url), {
                  triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
                });
                return {
                  downloaded: 0,
                  skipped,
                  failed,
                  names: [],
                  streamingInProgress: true,
                  reason: "正在浏览器内直连加载候选 SI 文件并自动捕获，请稍候…",
                };
              } catch (_) {}
            }
          }

          return {
            downloaded,
            skipped,
            failed,
            names,
            reason: pdfCandidates.length ? `识别 ${pdfCandidates.length} 个候选，下载失败 ${failed} 个` : "当前页面未检出可转换的 SI PDF / Word 文档",
          };
          });
        },

        onDialogClosed() {
          finishWithCleanup();
        },
      };

      const timeoutMs = Number(context.authTimeoutMs) > 0 ? Number(context.authTimeoutMs) : 600000;
      let dialogWin = null;
      let trackedXulWin = null;

      const wmListener = {
        onOpenWindow(xulWin) {
          trackedXulWin ||= xulWin;
        },
        onCloseWindow(xulWin) {
          let isDialogWin = Boolean(trackedXulWin && xulWin === trackedXulWin);
          if (!isDialogWin && dialogWin) {
            try {
              isDialogWin = xulWin?.docShell?.domWindow === dialogWin;
            } catch (_) {}
          }
          if (isDialogWin) {
            finishWithCleanup();
          }
        },
      };
      Services.wm.addListener(wmListener);

      const origFinish = finish;
      const finishWithCleanup = async () => {
        if (finishing) return;
        finishing = true;
        win.clearTimeout(safetyTimer);
        try {
          Services.wm.removeListener(wmListener);
        } catch (_) {}
        if (Zotero.SIDownloader?._pendingAuthSession === session) {
          delete Zotero.SIDownloader._pendingAuthSession;
        }
        await sessionQueue.drain(15000);
        origFinish();
      };

      const safetyTimer = win.setTimeout(() => {
        try {
          if (dialogWin && !dialogWin.closed) dialogWin.close();
        } catch (_) {}
        finishWithCleanup();
      }, timeoutMs);

      session.onDialogClosed = () => {
        finishWithCleanup();
      };
      session.wrappedJSObject = session;
      Zotero.SIDownloader._pendingAuthSession = session;
      const ww = Cc["@mozilla.org/embedcomp/window-watcher;1"].getService(Ci.nsIWindowWatcher);
      try {
        dialogWin = ww.openWindow(
          null,
          "chrome://zotero-si-downloader/content/auth-dialog.xhtml",
          "_blank",
          "chrome,dialog=yes,close=yes,resizable=yes,centerscreen,width=1120,height=780",
          session
        );
      } catch (e) {
        Zotero.logError(e);
        finishWithCleanup();
      }
    });
  }

  async function probeElsevierComponents(parentItem, pii, referrer, existing, destination) {
    let downloaded = 0;
    let skipped = 0;
    const names = [];
    let misses = 0;
    const exts = ["pdf", "docx", "doc"];

    for (let i = 1; i <= CONFIG.maxElsevierComponents; i++) {
      let componentHit = false;
      for (const ext of exts) {
        const filename = `1-s2.0-${pii}-mmc${i}.${ext}`;
        const url = `https://ars.els-cdn.com/content/image/${filename}`;
        const res = await tryDownloadCandidateDirect(
          parentItem,
          { url, filename, ext, isWord: ext !== "pdf", title: `Elsevier SI ${i}`, referrer, source: "elsevier-probe" },
          existing,
          destination
        );
        if (res.success) {
          downloaded++;
          names.push(res.filename);
          componentHit = true;
          break;
        } else if (res.skipped) {
          skipped++;
          componentHit = true;
          break;
        }
      }
      if (componentHit) {
        misses = 0;
      } else {
        // Note: mmc1 could be an excluded spreadsheet (.xlsx) while mmc2 is a PDF/Word SI, so allow 1 miss on mmc1 before stopping!
        misses++;
        if (!downloaded && !skipped && i >= 2) break;
        if (misses >= 2) break;
      }
    }
    return { downloaded, skipped, names };
  }

  async function expandLandingPages(collector, doi, limiter, referrer) {
    let blocked = null;
    const pages = collector.candidates.filter(c => c.landing).slice(0, CONFIG.maxLandingPages);
    for (const page of pages) {
      if (engine.stopped) break;
      if (/figshare\.com\/(?:articles|collections)/i.test(page.url)) {
        await expandFigshareURL(page.url, collector, limiter, doi);
        continue;
      }
      try {
        const { text, status, finalURL } = await httpText(page.url, referrer || page.referrer);
        const doc = text ? parseHTML(text) : null;
        if (isAuthStatus(status) || isChallengeText(doc?.title || "", text)) {
          blocked = { url: finalURL || page.url, status };
        } else if (text) {
          scanDocumentAndLinks(doc, text, finalURL || page.url, collector);
        }
      } catch (err) {
        const status = err?.status || err?.responseStatus;
        if (isAuthStatus(status)) blocked = { url: page.url, status };
      }
    }
    return blocked;
  }

  async function scanLocalHTMLSnapshots(parentItem, publisher, doi, fallbackURL, collector) {
    try {
      const ids = parentItem.getAttachments?.() || [];
      const atts = ids.length ? Zotero.Items.get(ids) : [];
      for (const att of atts) {
        if (!att?.isAttachment?.() || att.deleted) continue;
        const ct = att.attachmentContentType || "";
        const fn = att.attachmentFilename || "";
        if (ct !== "text/html" && !/\.html?$/i.test(fn)) continue;
        const p = await att.getFilePathAsync().catch(() => "");
        if (!p || !(await IOUtils.exists(p).catch(() => false))) continue;
        const bytes = await IOUtils.read(p);
        const html = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        if (!html || isChallengeText("", html.slice(0, 30000))) continue;
        const base = cleanURL(att.getField("url") || fallbackURL) || fallbackURL;
        const doc = parseHTML(html);
        scanArticle(doc, html, base, collector, parentItem, publisher, doi);
      }
    } catch (e) {
      log(`Local snapshot scan warning: ${e}`);
    }
  }

  async function processParentItem(parentItem, options = {}) {
    const title = parentItem.getField("title") || "未命名文献";
    const shortTitle = title.length > 56 ? `${title.slice(0, 53)}…` : title;
    if (!isLibraryFilesEditable(parentItem)) {
      return { status: "error", downloaded: 0, message: `✗ 当前文献所在文库不支持写入附件：${shortTitle}` };
    }
    const doi = getDOI(parentItem);
    const originalURL = parentItem.getField("url") || "";
    const publisher = detectPublisher(parentItem, doi, originalURL);
    const urls = buildArticleURLs(parentItem, publisher, doi, originalURL);

    if (!urls.length && !doi) {
      return { status: "error", message: `✗ 缺少 DOI 与网址，无法定位 SI：${shortTitle}` };
    }

    const collector = createCollector(urls[0] || (doi ? `https://doi.org/${doi}` : ""));
    const figshareLimiter = { count: 0 };

    // Fast path 0: Mine any local Zotero Connector HTML Snapshot already saved under the item
    await scanLocalHTMLSnapshots(parentItem, publisher, doi, urls[0] || originalURL, collector);

    // Fast path 1: For ACS papers, Figshare public API often yields direct SI PDFs cleanly without touching Cloudflare!
    if (publisher === "ACS" && doi) {
      await figshareSearchByDOIOrTitle(doi, title, collector, figshareLimiter);
    }

    let authTriggered = false;
    let authTriggerURL = urls[0] || (doi ? `https://doi.org/${doi}` : "");
    let authReason = "";
    let fetchedAnyCleanPage = collector.candidates.some((c) => !c.landing);

    // Fast path 2: Fetch article / SI landing pages if we don't already have direct candidates
    if (!collector.candidates.some((c) => !c.landing && (c.ext === "pdf" || c.isWord))) {
      for (const u of urls) {
        try {
          const resp = await httpText(u, originalURL || "");
          const doc = resp.text ? parseHTML(resp.text) : null;
          const docTitle = doc?.title || "";
          if (isAuthStatus(resp.status) || isChallengeText(docTitle, resp.text)) {
            authTriggered = true;
            authTriggerURL = resp.finalURL || u;
            authReason = `检测到 ${publisher} 人机验证 / 访问认证（HTTP ${resp.status || "Challenge"}），请在下方完成验证后提取或直接点击 SI PDF。`;
            continue;
          }
          if (LOGIN_GATE_RE.test(resp.text)) {
            authTriggerURL = resp.finalURL || u;
            authReason = `检测到 ${publisher} 机构访问登录提示，可在下方完成认证或点「系统浏览器打开」。`;
          }
          fetchedAnyCleanPage = true;
          const base = resp.finalURL || u;
          scanArticle(doc, resp.text, base, collector, parentItem, publisher, doi);
          if (collector.candidates.some((c) => !c.landing)) break;
        } catch (err) {
          const st = err?.status || err?.responseStatus || 0;
          if (isAuthStatus(st)) {
            authTriggered = true;
            authTriggerURL = u;
            authReason = `访问 ${publisher} 页面触发认证拦截（HTTP ${st}），请在下方完成人工验证。`;
          }
          log(`Landing fetch failed ${u}: ${err}`);
        }
      }
    }

    const blockedPage = await expandLandingPages(collector, doi, figshareLimiter);
    if (blockedPage) {
      authTriggered = true;
      authTriggerURL = blockedPage.url;
      authReason = `访问 SI 列表页触发验证（${publisher}，HTTP ${blockedPage.status || "Challenge"}），请在下方完成人工验证。`;
    }

    // Europe PMC open mirror fallback before troubling the user with manual auth!
    let { pdfCandidates, zipCandidates } = prepareCandidates(collector.candidates);
    if (!pdfCandidates.length && !zipCandidates.length && doi && !doi.startsWith("10.9999/")) {
      await addEuropePMCSupplements(doi, collector);
      ({ pdfCandidates, zipCandidates } = prepareCandidates(collector.candidates));
    }

    const destination = await locateMainAttachmentDirectory(parentItem);
    const existing = await collectExistingState(parentItem);

    let downloaded = 0;
    let skipped = 0;
    let saveErrorMsg = "";
    const names = [];
    const blockedCandidates = [];

    for (const cand of pdfCandidates) {
      const res = await tryDownloadCandidateDirect(parentItem, cand, existing, destination);
      if (res.success) {
        downloaded++;
        names.push(res.filename);
      } else if (res.skipped) {
        skipped++;
      } else if (res.saveError) {
        saveErrorMsg = res.error || "保存 SI 附件失败";
        break;
      } else if (res.authBlocked) {
        authTriggered = true;
        blockedCandidates.push(cand);
        if (!authReason) {
          authReason = `下载 SI PDF 直链时触发 ${publisher} 认证拦截，请在下方完成人工验证（通过后将自动续传挂载）。`;
        }
      }
    }

    if (saveErrorMsg && !downloaded) {
      return {
        status: "error",
        downloaded: 0,
        message: `✗ 保存 SI 附件失败（${saveErrorMsg}）：${shortTitle}`,
      };
    }

    if (!downloaded && !blockedCandidates.length && zipCandidates.length) {
      for (const zc of zipCandidates) {
        const res = await tryDownloadCandidateDirect(parentItem, zc, existing, destination);
        if (res.downloaded > 0) {
          downloaded += res.downloaded;
          names.push(...(res.names || []));
          break;
        } else if (res.authBlocked) {
          authTriggered = true;
          blockedCandidates.push(zc);
        }
      }
    }

    if (!downloaded && !skipped && !blockedCandidates.length && publisher === "Elsevier") {
      const pii = getPII(parentItem, `${authTriggerURL} ${urls.join(" ")}`);
      if (pii) {
        const probe = await probeElsevierComponents(
          parentItem,
          pii,
          originalURL || `https://www.sciencedirect.com/science/article/pii/${pii}`,
          existing,
          destination
        );
        if (probe.downloaded > 0) {
          downloaded += probe.downloaded;
          names.push(...probe.names);
        } else if (probe.skipped > 0) {
          skipped += probe.skipped;
        }
      }
    }

    if (downloaded > 0 && !blockedCandidates.length) {
      const locLabel = destination?.directory ? "同目录链接" : "条目附件";
      return {
        status: "ok",
        downloaded,
        message: `✓ ${publisher}｜已下载 ${downloaded} 个 SI PDF（${locLabel}）：${names.slice(0, 3).join("；")}${names.length > 3 ? "…" : ""}`,
      };
    }

    if (skipped > 0 && !downloaded && !blockedCandidates.length) {
      return {
        status: "skipped",
        downloaded: 0,
        message: `＝ ${publisher}｜当前条目已存在全部 ${skipped} 个 SI PDF，跳过重复。`,
      };
    }

    // Escalate to interactive manual authentication window when auth/challenge triggered OR when allowInteractiveFallback is enabled (default true on manual button click!)
    const shouldOpenInteractive =
      options.allowInteractive !== false &&
      (authTriggered || blockedCandidates.length > 0 || !fetchedAnyCleanPage || (!pdfCandidates.length && urls.length > 0));

    if (shouldOpenInteractive) {
      const openURL =
        blockedCandidates.length === 1
          ? blockedCandidates[0].url
          : authTriggerURL || urls[0] || `https://doi.org/${doi}`;
      const reasonText =
        authReason ||
        `直接请求未在 ${publisher} 页面检出公开 SI PDF（可能需登录或动态加载）。您可在下方完成登录/验证并点「已完成认证」，或直接点击页面上的 SI PDF 链接自动捕获。`;

      const authRes = await openInteractiveAuthDialog(parentItem, {
        publisher,
        doi,
        initialURL: openURL,
        reasonText,
        blockedCandidates,
        directSinglePDFMode: blockedCandidates.length === 1,
        authTimeoutMs: options.authTimeoutMs || 600000,
      });

      const totalDownloaded = downloaded + (authRes?.downloaded || 0);
      const allNames = [...names, ...(authRes?.names || [])];
      if (totalDownloaded > 0) {
        const locLabel = (await locateMainAttachmentDirectory(parentItem))?.directory ? "同目录链接" : "条目附件";
        return {
          status: "ok",
          downloaded: totalDownloaded,
          message: `✓ ${publisher}｜人工认证后成功挂载 ${totalDownloaded} 个 SI PDF（${locLabel}）：${allNames.slice(0, 3).join("；")}`,
        };
      }
      return {
        status: "cancelled",
        downloaded: 0,
        message: `未新增 SI PDF（已关闭人工认证窗口）：${shortTitle}`,
      };
    }

    return {
      status: "none",
      downloaded: 0,
      message: `✗ ${publisher}｜未找到 SI PDF：${shortTitle}`,
    };
  }

  // =========================================================================
  // Full-Text Main PDF Auto-Completion Engine (Wiley TDM + Open Repos + Auth)
  // =========================================================================

  function getSharedTokenFilePath() {
    try {
      const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
      return PathUtils.join(home, ".config", "research-chain", "pdf_tokens.json");
    } catch (_) {
      return "";
    }
  }

  async function getWileyTdmToken() {
    try {
      const prefVal = String(Zotero.Prefs.get(WILEY_TDM_PREF, true) || "").trim();
      if (prefVal) return prefVal;
    } catch (_) {}
    const tokenPath = getSharedTokenFilePath();
    if (tokenPath) {
      try {
        if (await IOUtils.exists(tokenPath)) {
          const raw = await IOUtils.readUTF8(tokenPath);
          const doc = JSON.parse(raw || "{}");
          const tok = String(doc?.wiley_tdm_token || "").trim();
          if (tok) return tok;
        }
      } catch (e) {
        log(`Read shared token file warning: ${e}`);
      }
    }
    return "";
  }

  async function saveWileyTdmToken(token) {
    const clean = String(token || "").trim();
    try {
      Zotero.Prefs.set(WILEY_TDM_PREF, clean, true);
    } catch (e) {
      log(`Save Wiley TDM pref warning: ${e}`);
    }
    const tokenPath = getSharedTokenFilePath();
    if (tokenPath) {
      try {
        const dir = PathUtils.parent(tokenPath);
        if (dir) {
          await IOUtils.makeDirectory(dir, { ignoreExisting: true, createAncestors: true, permissions: 0o700 });
          await IOUtils.setPermissions?.(dir, 0o700).catch?.(() => {});
        }
        let doc = {};
        if (await IOUtils.exists(tokenPath)) {
          try {
            doc = JSON.parse((await IOUtils.readUTF8(tokenPath)) || "{}") || {};
          } catch (_) {
            doc = {};
          }
        }
        if (clean) doc.wiley_tdm_token = clean;
        else delete doc.wiley_tdm_token;
        const payload = JSON.stringify(doc, null, 2) + "\n";
        const tmpTokenPath = `${tokenPath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
        try {
          await IOUtils.writeUTF8(tmpTokenPath, "");
          await IOUtils.setPermissions?.(tmpTokenPath, 0o600).catch?.(() => {});
          await IOUtils.writeUTF8(tmpTokenPath, payload);
          await IOUtils.move(tmpTokenPath, tokenPath);
        } finally {
          await IOUtils.remove(tmpTokenPath, { ignoreAbsent: true }).catch(() => {});
        }
      } catch (e) {
        log(`Save shared token file warning: ${e}`);
      }
    }
    return clean;
  }

  async function hasValidMainPDF(parentItem) {
    const ids = parentItem.getAttachments?.() || [];
    const atts = ids.length ? Zotero.Items.get(ids) : [];
    for (const att of atts) {
      if (!att?.isAttachment?.() || att.deleted) continue;
      if (att.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL) continue;
      if (isLikelySIChild(att)) continue;
      const ct = String(att.attachmentContentType || "").toLowerCase();
      const fn = String(att.attachmentFilename || "");
      if (ct !== "application/pdf" && !/\.pdf$/i.test(fn)) continue;
      let p = "";
      try {
        p = await att.getFilePathAsync();
      } catch (_) {
        continue;
      }
      if (!p || !(await IOUtils.exists(p).catch(() => false))) continue;
      try {
        const head = await IOUtils.read(p, { maxBytes: 1024 });
        if (hasPDFMagic(head)) {
          return { exists: true, attachment: att, path: p, filename: fn || PathUtils.filename(p) };
        }
      } catch (_) {}
    }
    return { exists: false };
  }

  async function saveBytesAndAttachMainPDF(parentItem, bytes, rawFilename, sourceURL, existing) {
    if (!hasPDFMagic(bytes)) {
      return { success: false, notPDF: true };
    }
    const hash = await sha256HexFromBytes(bytes);
    if (hash && existing?.hashes?.has(hash)) {
      return { skipped: true, filename: rawFilename || "全文.pdf" };
    }

    const tmpDir = await IOUtils.createUniqueDirectory(Zotero.getTempDirectory().path, "main-pdf-");
    const safeOrig = sanitizeLocalFilename(rawFilename || filenameFromURL(sourceURL, "article.pdf"));
    const safePdfName = /\.pdf$/i.test(safeOrig) ? safeOrig : `${safeOrig.replace(/\.[^.]{1,6}$/, "")}.pdf`;
    const tmpPath = PathUtils.join(tmpDir, safePdfName);
    try {
      await IOUtils.write(tmpPath, bytes);
      let fileBaseName = "";
      try {
        fileBaseName =
          (await Zotero.Attachments.getRenamedFileBaseNameIfAllowedType?.(parentItem, tmpPath)) ||
          Zotero.Attachments.getFileBaseNameFromItem?.(parentItem) ||
          "";
      } catch (_) {
        fileBaseName = "";
      }

      const importOpts = {
        file: tmpPath,
        libraryID: parentItem.libraryID,
        parentItemID: parentItem.id,
        contentType: "application/pdf",
        title: "全文",
      };
      if (fileBaseName) importOpts.fileBaseName = fileBaseName;

      const att = await Zotero.Attachments.importFromFile(importOpts);
      await setAttachmentSource(att, sourceURL);
      let storedPath;
      try { storedPath = await att?.getFilePathAsync?.(); } catch (_) {}
      if (storedPath) await cleanAppleDouble(storedPath);
      const finalFilename = att?.attachmentFilename || (fileBaseName ? `${fileBaseName}.pdf` : safePdfName);
      if (existing) {
        if (hash) existing.hashes.add(hash);
        if (sourceURL) existing.urls.add(normalizeEscapes(sourceURL).replace(/#.*$/, ""));
        existing.filenames.add(finalFilename.toLowerCase());
      }
      return {
        success: true,
        filename: finalFilename,
        path: storedPath || "",
        attachmentID: att?.id,
      };
    } finally {
      await IOUtils.remove(tmpDir, { recursive: true, ignoreAbsent: true }).catch(() => {});
    }
  }

  function tryDownloadFulltextCandidateDirect(parentItem, candidate, existing, browser) {
    return engine.download(candidate, {
      browser, referrer: candidate.referrer || parentItem.getField("url"),
      async save({ bytes, name }) {
        const saved = await saveBytesAndAttachMainPDF(parentItem, bytes, name, candidate.url, existing);
        if (saved.success) saved.source = candidate.source;
        return saved;
      },
    });
  }

  async function openFulltextInteractiveAuthDialog(parentItem, context) {
    if (engine.stopped || !Zotero.SIDownloader) {
      return { downloaded: 0, names: [], stopBatch: true };
    }
    const win = Zotero.getMainWindow();
    const existing = await collectExistingState(parentItem);
    const sessionQueue = createSerialQueue();

    return await new Promise((resolve) => {
      let resolved = false;
      let finishing = false;
      const downloadedNames = [];

      const session = {
        mode: "fulltext",
        publisher: context.publisher,
        paperTitle: parentItem.getField("title") || "未命名条目",
        initialURL: context.initialURL,
        initialReason: context.reasonText,
        blockedDirectCandidates: context.blockedCandidates || [],
        autoCloseOnFirstStreamPDF: true,
        expectedMinCount: 1,
        downloadedCount: 0,
        batchIndex: context.batchIndex || 1,
        batchTotal: context.batchTotal || 1,
        stopBatchRequested: false,

        isChallengeSnapshot,

        ingestCapturedPDF({ bytes, filename, url }) {
          return sessionQueue.run(async () => {
            const res = await saveBytesAndAttachMainPDF(
              parentItem,
              bytes,
              filename || filenameFromURL(url, "article.pdf"),
              url,
              existing
            );
            if (res.success) {
              this.downloadedCount++;
              downloadedNames.push(res.filename);
            }
            return res;
          });
        },

        ingestLocalPDFFile(filePath, opts = {}) {
          return sessionQueue.run(async () => {
            const bytes = await IOUtils.read(filePath);
            const leaf = PathUtils.filename(filePath);
            const res = await saveBytesAndAttachMainPDF(
              parentItem,
              bytes,
              leaf,
              opts.sourceURL || "",
              existing
            );
            if (res.success) {
              this.downloadedCount++;
              downloadedNames.push(res.filename);
            }
            return res;
          });
        },

        async fetchCandidateViaAuthBrowser(browser, candidate, pageURL) {
          const request = { ...candidate, referrer: pageURL || candidate.referrer };
          return tryDownloadFulltextCandidateDirect(parentItem, request, existing, browser);
        },

        tryQueuedCandidatesAfterAuth(browser, snap) {
          return sessionQueue.run(async () => {
            for (const cand of this.blockedDirectCandidates || []) {
              if (cand.source === "wiley-tdm") continue;
              const r = await this.fetchCandidateViaAuthBrowser(browser, cand, snap?.url || "");
              if (r?.success) {
                this.downloadedCount++;
                downloadedNames.push(r.filename);
                return { downloaded: 1, names: [r.filename], remaining: 0 };
              }
              if (r?.skipped) {
                return { downloaded: 0, skipped: 1, names: [r.filename], remaining: 0 };
              }
            }
            return { downloaded: 0, names: [], remaining: 1 };
          });
        },

        extractAndDownloadFromAuthBrowser(browser, snap) {
          return sessionQueue.run(async () => {
          const baseURL = snap?.url || context.initialURL || "";
          const doc = snap?.html ? parseHTML(snap.html) : null;
          const extracted = extractFulltextURLsFromHTML(
            doc,
            snap?.html || "",
            baseURL,
            context.publisher,
            context.doi,
            snap?.domLinks || []
          );
          const merged = [...extracted];
          const seenU = new Set(merged.map((x) => x.url));
          for (const prev of this.blockedDirectCandidates || []) {
            if (prev.source === "wiley-tdm") continue;
            if (prev.url && !seenU.has(prev.url)) {
              seenU.add(prev.url);
              merged.push(prev);
            }
          }

          let failed = 0;
          for (const cand of merged.slice(0, 6)) {
            const r = await this.fetchCandidateViaAuthBrowser(browser, cand, baseURL);
            if (r?.success) {
              this.downloadedCount++;
              downloadedNames.push(r.filename);
              return { downloaded: 1, skipped: 0, failed: 0, names: [r.filename] };
            }
            if (r?.skipped) {
              return { downloaded: 0, skipped: 1, failed: 0, names: [r.filename] };
            }
            failed++;
          }

          // Last-mile browser navigation so httpObserver intercepts the PDF stream directly
          const firstCand = merged[0];
          if (firstCand?.url && firstCand.url !== baseURL.replace(/#.*$/, "")) {
            try {
              browser.loadURI(Services.io.newURI(firstCand.url), {
                triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
              });
              return {
                downloaded: 0,
                skipped: 0,
                failed,
                names: [],
                streamingInProgress: true,
                reason: "正在浏览器内加载正文 PDF 文件流并自动捕获，请稍候…",
              };
            } catch (_) {}
          }

          return {
            downloaded: 0,
            skipped: 0,
            failed,
            names: [],
            reason: merged.length ? `尝试 ${merged.length} 个候选链接均被拦截` : "未在当前页面识别到正文 PDF 链接",
          };
          });
        },

        onDialogClosed() {
          finishWithCleanup();
        },
      };

      const finish = () => {
        if (resolved) return;
        resolved = true;
        resolve({
          downloaded: downloadedNames.length,
          names: downloadedNames,
          stopBatch: Boolean(session.stopBatchRequested || engine.stopped),
        });
      };

      const timeoutMs = Number(context.authTimeoutMs) > 0 ? Number(context.authTimeoutMs) : 600000;
      let dialogWin = null;
      let trackedXulWin = null;

      const wmListener = {
        onOpenWindow(xulWin) {
          trackedXulWin ||= xulWin;
        },
        onCloseWindow(xulWin) {
          let isDialogWin = Boolean(trackedXulWin && xulWin === trackedXulWin);
          if (!isDialogWin && dialogWin) {
            try {
              isDialogWin = xulWin?.docShell?.domWindow === dialogWin;
            } catch (_) {}
          }
          if (isDialogWin) {
            finishWithCleanup();
          }
        },
      };
      Services.wm.addListener(wmListener);

      const finishWithCleanup = async () => {
        if (finishing) return;
        finishing = true;
        win.clearTimeout(safetyTimer);
        try {
          Services.wm.removeListener(wmListener);
        } catch (_) {}
        if (Zotero.SIDownloader?._pendingAuthSession === session) {
          delete Zotero.SIDownloader._pendingAuthSession;
        }
        await sessionQueue.drain(15000);
        finish();
      };

      const safetyTimer = win.setTimeout(() => {
        try {
          if (dialogWin && !dialogWin.closed) dialogWin.close();
        } catch (_) {}
        finishWithCleanup();
      }, timeoutMs);

      session.onDialogClosed = () => {
        finishWithCleanup();
      };
      session.wrappedJSObject = session;
      Zotero.SIDownloader._pendingAuthSession = session;
      const ww = Cc["@mozilla.org/embedcomp/window-watcher;1"].getService(Ci.nsIWindowWatcher);
      try {
        dialogWin = ww.openWindow(
          null,
          "chrome://zotero-si-downloader/content/auth-dialog.xhtml",
          "_blank",
          "chrome,dialog=yes,close=yes,resizable=yes,centerscreen,width=1120,height=780",
          session
        );
      } catch (e) {
        Zotero.logError(e);
        finishWithCleanup();
      }
    });
  }

  async function processFulltextForParentItem(parentItem, options = {}) {
    const title = parentItem.getField("title") || "未命名文献";
    const shortTitle = title.length > 52 ? `${title.slice(0, 49)}…` : title;
    const doi = getDOI(parentItem);
    const originalURL = parentItem.getField("url") || "";
    const publisher = detectPublisher(parentItem, doi, originalURL);

    if (!isLibraryFilesEditable(parentItem)) {
      return {
        status: "error",
        downloaded: 0,
        itemID: parentItem.id,
        key: parentItem.key,
        publisher,
        doi,
        title,
        message: `✗ 当前文献所在文库不支持写入附件：${shortTitle}`,
      };
    }

    if (!options.forceRedownload) {
      const check = await hasValidMainPDF(parentItem);
      if (check.exists) {
        return {
          status: "exists",
          downloaded: 0,
          itemID: parentItem.id,
          key: parentItem.key,
          publisher,
          doi,
          title,
          message: `＝ 已有正文 PDF，跳过：${shortTitle}`,
        };
      }
    }

    if (!doi && !originalURL) {
      return {
        status: "error",
        downloaded: 0,
        itemID: parentItem.id,
        key: parentItem.key,
        publisher,
        doi,
        title,
        message: `✗ 缺少 DOI 与网址：${shortTitle}`,
      };
    }

    const wileyToken = await getWileyTdmToken();
    const candidates = await collectFulltextCandidates(parentItem, publisher, doi, originalURL, wileyToken);
    const existing = await collectExistingState(parentItem);

    let authTriggered = false;
    let saveErrorMsg = "";
    let networkErrorCount = 0;
    const blockedCandidates = [];

    for (const cand of candidates) {
      const res = await tryDownloadFulltextCandidateDirect(parentItem, cand, existing);
      if (res.success) {
        return {
          status: "ok",
          downloaded: 1,
          source: res.source || cand.source,
          filename: res.filename,
          attachmentID: res.attachmentID || null,
          itemID: parentItem.id,
          key: parentItem.key,
          publisher,
          doi,
          title,
          message: `✓ ${publisher}（${res.source || cand.source}）｜已下载正文：${res.filename}`,
        };
      }
      if (res.skipped) {
        return {
          status: "exists",
          downloaded: 0,
          itemID: parentItem.id,
          key: parentItem.key,
          publisher,
          doi,
          title,
          message: `＝ 已有相同正文 PDF：${shortTitle}`,
        };
      }
      if (res.saveError) {
        saveErrorMsg = res.error || "保存正文 PDF 失败";
        break;
      }
      if (res.networkError) {
        networkErrorCount++;
      }
      if (res.authBlocked) {
        authTriggered = true;
        if (cand.source !== "wiley-tdm") blockedCandidates.push(cand);
      }
    }

    if (saveErrorMsg) {
      return {
        status: "error",
        downloaded: 0,
        itemID: parentItem.id,
        key: parentItem.key,
        publisher,
        doi,
        title,
        message: `✗ 保存正文 PDF 失败（${saveErrorMsg}）：${shortTitle}`,
      };
    }

    const allCandidatesNetworkFailed = candidates.length > 0 && networkErrorCount === candidates.length && !authTriggered;
    if (allCandidatesNetworkFailed) {
      return {
        status: "error",
        downloaded: 0,
        itemID: parentItem.id,
        key: parentItem.key,
        publisher,
        doi,
        title,
        message: `✗ 网络连接失败或请求超时，跳过认证弹窗：${shortTitle}`,
      };
    }

    const articleURLs = buildArticleURLs(parentItem, publisher, doi, originalURL);
    const directPDFOpenPreferred = ["Wiley", "ChemRxiv", "Science/AAAS", "ACS", "arXiv"].includes(publisher);
    const preferredDirect = blockedCandidates.find((c) => c.source !== "wiley-tdm") || candidates.find((c) => c.isPublisherDirect);
    const openURL =
      (directPDFOpenPreferred && preferredDirect?.url) ||
      articleURLs[0] ||
      preferredDirect?.url ||
      (doi ? `https://doi.org/${doi}` : originalURL);

    if (options.allowInteractive === false) {
      return {
        status: authTriggered || openURL ? "needs_auth" : "none",
        downloaded: 0,
        itemID: parentItem.id,
        key: parentItem.key,
        publisher,
        doi,
        title,
        authURL: openURL,
        blockedCandidates,
        wileyTokenConfigured: Boolean(wileyToken),
        message: `⚠ ${publisher}｜需认证后捕获正文：${shortTitle}`,
      };
    }

    const reasonParts = [];
    if (publisher === "Wiley" && !wileyToken) {
      reasonParts.push("检测到 Wiley 人机验证（在「工具 → 配置 Wiley TDM Token」填入免费 Token 后可后台全自动直下）。");
    } else {
      reasonParts.push(`检测到 ${publisher} 人机验证 / 机构访问拦截。`);
    }
    reasonParts.push("请在下方勾选验证——通过后正文 PDF 将自动流式截获挂载并切到下一篇；也可点「系统浏览器打开」用 Chrome 校园网自动接管。");

    const authRes = await openFulltextInteractiveAuthDialog(parentItem, {
      publisher,
      doi,
      initialURL: openURL,
      reasonText: reasonParts.join(""),
      blockedCandidates: blockedCandidates.length ? blockedCandidates : preferredDirect ? [preferredDirect] : [],
      batchIndex: options.batchIndex || 1,
      batchTotal: options.batchTotal || 1,
      authTimeoutMs: options.authTimeoutMs || 600000,
    });

    if (authRes?.downloaded > 0) {
      return {
        status: "ok",
        downloaded: authRes.downloaded,
        source: "auth-capture",
        filename: authRes.names[0] || "",
        stopBatch: Boolean(authRes.stopBatch),
        itemID: parentItem.id,
        key: parentItem.key,
        publisher,
        doi,
        title,
        message: `✓ ${publisher}（认证捕获）｜已挂载正文：${authRes.names[0] || shortTitle}`,
      };
    }

    return {
      status: authRes?.stopBatch ? "stop_batch" : "cancelled",
      downloaded: 0,
      stopBatch: Boolean(authRes?.stopBatch),
      itemID: parentItem.id,
      key: parentItem.key,
      publisher,
      doi,
      title,
      message: `－ 已跳过正文补全：${shortTitle}`,
    };
  }

  function resolveCollectionRegularItems(explicitCollection = null) {
    const win = Zotero.getMainWindow();
    const pane = Zotero.getActiveZoteroPane?.() || win?.ZoteroPane;
    const col = explicitCollection || pane?.getSelectedCollection?.();
    if (!col) return { collection: null, items: [] };
    const raw = col.getChildItems?.(false, false) || [];
    const items = raw.filter((it) => it?.isRegularItem?.() && !it.deleted);
    return { collection: col, items };
  }

  async function promptConfigureWileyTdmToken() {
    const current = await getWileyTdmToken();
    const masked = current
      ? `${current.slice(0, 4)}…${current.slice(-4)}（共 ${current.length} 位）`
      : "尚未配置";
    const input = { value: current };
    const ok = Services.prompt.prompt(
      Zotero.getMainWindow(),
      "配置 Wiley TDM API Token（自动下载免 Cloudflare 验证）",
      `当前状态：${masked}\n\n` +
        `1. 在校园网下打开 https://onlinelibrary.wiley.com/library-info/resources/text-and-datamining 免费生成个人 TDM Token；\n` +
        `2. 粘贴到下方后将保存至 Zotero 配置（留空确定可清除）：`,
      input,
      null,
      {}
    );
    if (!ok) return { cancelled: true };
    const saved = await saveWileyTdmToken(input.value);
    showToast(
      saved ? "已保存 Wiley TDM Token" : "已清除 Wiley TDM Token",
      saved
        ? "后续补全 Wiley 文献正文（Adv. Mater. / Adv. Funct. Mater. 等）将优先走官方 TDM 接口后台直下。"
        : "已清空本地与 Zotero 中的 Wiley TDM Token。"
    );
    return { ok: true, configured: Boolean(saved) };
  }

  function resolveTargetParentItems(explicitItemID = null) {
    const win = Zotero.getMainWindow();
    const out = [];
    const pushParent = (it) => {
      if (!it) return;
      if (it.isAnnotation?.()) {
        it = it.parentItem?.parentItem;
      } else if (it.isAttachment?.() || it.isNote?.()) {
        it = it.parentItem;
      }
      if (it?.isRegularItem?.() && !out.some((p) => p.id === it.id)) {
        out.push(it);
      }
    };

    if (explicitItemID) {
      pushParent(Zotero.Items.get(explicitItemID));
      return out;
    }

    // Check if user is currently inside an active PDF Reader tab
    const selectedTabID = win?.Zotero_Tabs?.selectedID;
    if (selectedTabID && selectedTabID !== "zotero-pane") {
      const reader = Zotero.Reader.getByTabID?.(selectedTabID) || (Zotero.Reader._readers || []).find((r) => r.tabID === selectedTabID);
      if (reader?.itemID) {
        pushParent(Zotero.Items.get(reader.itemID));
        if (out.length) return out;
      }
    }

    const pane = Zotero.getActiveZoteroPane?.() || win?.ZoteroPane;
    const selected = pane?.getSelectedItems?.() || [];
    for (const it of selected) {
      pushParent(it);
    }
    return out;
  }

  function showToast(headline, body, isError = false) {
    try {
      const pw = new Zotero.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline(headline);
      pw.addDescription(body);
      pw.show();
      pw.startCloseTimer(isError ? 6000 : 4200);
    } catch (e) {
      log(`Toast fallback: ${headline} - ${body}`);
    }
  }

  const SIDownloader = {
    running: false,
    registeredMenuIDs: [],
    _readerToolbarListener: null,

    async onStartup() {
      await Promise.all([Zotero.initializationPromise, Zotero.unlockPromise, Zotero.uiReadyPromise]);

      for (const host of PLAIN_UA_HOSTS) {
        try {
          Zotero.VersionHeader?.registerPlainUAHost?.(host);
        } catch (_) {}
      }

      this.registerMenus();
      this.registerReaderToolbar();

      for (const win of Zotero.getMainWindows()) {
        await this.onMainWindowLoad(win);
      }
    },

    async onMainWindowLoad(win) {
      if (!win?.document) return;
      this.injectMainToolbarButton(win);
      this.injectFulltextToolbarButton(win);
      this.injectShortcutKey(win);
      this.retrofitExistingReaders();
    },

    async onMainWindowUnload(win) {
      if (!win?.document) return;
      win.document.getElementById(TOOLBAR_BTN_ID)?.remove();
      win.document.getElementById(FULLTEXT_TOOLBAR_BTN_ID)?.remove();
      win.document.getElementById(KEY_ID)?.remove();
      win.document.getElementById(FULLTEXT_KEY_ID)?.remove();
    },

    async onShutdown() {
      engine.stop();

      for (const id of this.registeredMenuIDs) {
        try {
          Zotero.MenuManager?.unregisterMenu?.(id);
        } catch (_) {}
      }
      this.registeredMenuIDs = [];

      try {
        if (this._readerToolbarListener) {
          Zotero.Reader?.unregisterEventListener?.("renderToolbar", this._readerToolbarListener);
          this._readerToolbarListener = null;
        }
      } catch (_) {}

      for (const reader of Zotero.Reader?._readers || []) {
        try {
          reader._iframeWindow?.document?.querySelectorAll?.(`.${READER_BTN_CLASS}`)?.forEach((el) => el.remove());
        } catch (_) {}
      }

      for (const win of Zotero.getMainWindows()) {
        await this.onMainWindowUnload(win);
      }

      for (const shWin of Services.wm.getEnumerator("zotero:siAuthViewer")) {
        try {
          shWin.close();
        } catch (_) {}
      }

      delete Zotero.SIDownloader;
    },

    injectMainToolbarButton(win) {
      const doc = win.document;
      if (doc.getElementById(TOOLBAR_BTN_ID)) return;

      const toolbar = doc.getElementById("zotero-items-toolbar");
      if (!toolbar) return;

      const btn = doc.createXULElement("toolbarbutton");
      btn.id = TOOLBAR_BTN_ID;
      btn.classList.add("zotero-tb-button");
      btn.setAttribute("tooltiptext", "一键下载 Supporting Information PDF 到当前条目（触发认证可人工验证，快捷键 ⌥⌘S）");
      btn.setAttribute("tabindex", "-1");

      const img = doc.createXULElement("image");
      img.style.listStyleImage = `url("${ICON_CHROME_URL}")`;
      img.style.width = "18px";
      img.style.height = "18px";
      btn.appendChild(img);

      btn.addEventListener("command", () => {
        this.runForSelection();
      });

      const attachBtn = doc.getElementById("zotero-tb-attachment-add");
      if (attachBtn?.parentNode === toolbar) {
        attachBtn.after(btn);
      } else {
        toolbar.appendChild(btn);
      }
    },

    injectFulltextToolbarButton(win) {
      const doc = win.document;
      if (doc.getElementById(FULLTEXT_TOOLBAR_BTN_ID)) return;

      const toolbar = doc.getElementById("zotero-items-toolbar");
      if (!toolbar) return;

      const btn = doc.createXULElement("toolbarbutton");
      btn.id = FULLTEXT_TOOLBAR_BTN_ID;
      btn.classList.add("zotero-tb-button");
      btn.setAttribute(
        "tooltiptext",
        "一键补全缺失正文 PDF（选中条目优先；未选条目时批量补全当前目录，支持 Wiley TDM / 开放源直下与认证流式捕获，快捷键 ⌥⌘P）"
      );
      btn.setAttribute("tabindex", "-1");

      const img = doc.createXULElement("image");
      img.style.listStyleImage = `url("${PDF_ICON_CHROME_URL}")`;
      img.style.width = "18px";
      img.style.height = "18px";
      btn.appendChild(img);

      btn.addEventListener("command", () => {
        this.runFulltextForSelection();
      });

      const siBtn = doc.getElementById(TOOLBAR_BTN_ID);
      const attachBtn = doc.getElementById("zotero-tb-attachment-add");
      if (siBtn?.parentNode === toolbar) {
        siBtn.before(btn);
      } else if (attachBtn?.parentNode === toolbar) {
        attachBtn.after(btn);
      } else {
        toolbar.appendChild(btn);
      }
    },

    injectShortcutKey(win) {
      const doc = win.document;
      const keyset = doc.getElementById("mainKeyset") || doc.querySelector("keyset");
      if (!keyset) return;

      if (!doc.getElementById(KEY_ID)) {
        const key = doc.createXULElement("key");
        key.id = KEY_ID;
        key.setAttribute("key", "S");
        key.setAttribute("modifiers", "accel alt");
        key.addEventListener("command", () => {
          this.runForSelection();
        });
        keyset.appendChild(key);
      }

      if (!doc.getElementById(FULLTEXT_KEY_ID)) {
        const ftKey = doc.createXULElement("key");
        ftKey.id = FULLTEXT_KEY_ID;
        ftKey.setAttribute("key", "P");
        ftKey.setAttribute("modifiers", "accel alt");
        ftKey.addEventListener("command", () => {
          this.runFulltextForSelection();
        });
        keyset.appendChild(ftKey);
      }
    },

    registerReaderToolbar() {
      if (typeof Zotero.Reader?.registerEventListener !== "function") return;
      try {
        if (this._readerToolbarListener) {
          Zotero.Reader?.unregisterEventListener?.("renderToolbar", this._readerToolbarListener);
        }
        this._readerToolbarListener = (event) => {
          this.injectIntoReaderEvent(event);
        };
        Zotero.Reader.registerEventListener("renderToolbar", this._readerToolbarListener, PLUGIN_ID);
      } catch (e) {
        log(`Reader registerEventListener warning: ${e}`);
      }
    },

    injectIntoReaderEvent(event) {
      try {
        const { reader, doc, append } = event;
        if (!doc || doc.querySelector(`.${READER_BTN_CLASS}`)) return;
        const btn = this.createReaderHTMLButton(doc, reader);
        append(btn);
      } catch (e) {
        log(`injectIntoReaderEvent warning: ${e}`);
      }
    },

    retrofitExistingReaders() {
      for (const reader of Zotero.Reader?._readers || []) {
        try {
          const doc = reader?._iframeWindow?.document;
          if (!doc || doc.querySelector(`.${READER_BTN_CLASS}`)) continue;
          const customSections = doc.querySelector(".toolbar .end .custom-sections") || doc.querySelector(".toolbar .end");
          if (!customSections) continue;
          const wrap = doc.createElement("div");
          wrap.className = `section ${READER_BTN_CLASS}`;
          wrap.appendChild(this.createReaderHTMLButton(doc, reader));
          customSections.prepend(wrap);
        } catch (_) {}
      }
    },

    createReaderHTMLButton(doc, reader) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.tabIndex = -1;
      btn.className = `toolbar-button ${READER_BTN_CLASS}`;
      btn.title = "一键下载 Supporting Information PDF 到当前文献条目（⌥⌘S）";
      const svgNS = "http://www.w3.org/2000/svg";
      const svg = doc.createElementNS(svgNS, "svg");
      svg.setAttribute("width", "20");
      svg.setAttribute("height", "20");
      svg.setAttribute("viewBox", "0 0 20 20");
      svg.setAttribute("fill", "none");
      const p1 = doc.createElementNS(svgNS, "path");
      p1.setAttribute("fill", "currentColor");
      p1.setAttribute("fill-rule", "evenodd");
      p1.setAttribute("clip-rule", "evenodd");
      p1.setAttribute("d", "M4.25 2A1.75 1.75 0 0 0 2.5 3.75v12.5c0 .966.784 1.75 1.75 1.75h5.6a5.5 5.5 0 0 1-.55-1.4H4.25a.35.35 0 0 1-.35-.35V3.75c0-.193.157-.35.35-.35h6.65v3.1c0 .69.56 1.25 1.25 1.25h3.1v1.65c.5.14.972.368 1.4.668V6.19c0-.398-.158-.78-.44-1.06l-3.44-3.44A1.5 1.5 0 0 0 11.71 1.25H4.25V2Zm7.95 1.79L14.66 6.25h-2.46V3.79Z");
      const p2 = doc.createElementNS(svgNS, "path");
      p2.setAttribute("fill", "currentColor");
      p2.setAttribute("d", "M5.2 9.2c0-.66.52-1.12 1.33-1.12.55 0 1.01.2 1.28.56l-.56.45c-.18-.23-.42-.35-.73-.35-.33 0-.54.14-.54.37 0 .25.25.34.69.46.66.18 1.15.42 1.15 1.09 0 .69-.56 1.16-1.41 1.16-.65 0-1.16-.24-1.45-.66l.57-.46c.22.3.52.45.89.45.38 0 .61-.16.61-.41 0-.25-.22-.36-.71-.49-.65-.17-1.12-.41-1.12-1.05Zm3.23-.99h.8v3.5h-.8V8.21Z");
      const circle = doc.createElementNS(svgNS, "circle");
      circle.setAttribute("cx", "14.75");
      circle.setAttribute("cy", "14.75");
      circle.setAttribute("r", "4.25");
      circle.setAttribute("fill", "#2563EB");
      const arrow = doc.createElementNS(svgNS, "path");
      arrow.setAttribute("d", "M14.75 12.35v3.35m0 0-1.45-1.45m1.45 1.45 1.45-1.45M12.95 16.95h3.6");
      arrow.setAttribute("stroke", "#FFFFFF");
      arrow.setAttribute("stroke-width", "1.35");
      arrow.setAttribute("stroke-linecap", "round");
      arrow.setAttribute("stroke-linejoin", "round");
      svg.append(p1, p2, circle, arrow);
      btn.appendChild(svg);
      btn.addEventListener("click", () => {
        this.runForSelection(reader?.itemID || null);
      });
      return btn;
    },

    registerMenus() {
      if (typeof Zotero.MenuManager?.registerMenu !== "function") return;
      try {
        const itemMenuId = Zotero.MenuManager.registerMenu({
          menuID: `${PLUGIN_ID}-item-menu`,
          pluginID: PLUGIN_ID,
          target: "main/library/item",
          menus: [
            {
              menuType: "menuitem",
              icon: PDF_ICON_CHROME_URL,
              onShowing: (_event, context) => {
                context?.menuElem?.removeAttribute?.("data-l10n-id");
                context?.menuElem?.setAttribute?.("label", "补全缺失正文 PDF（自动直下 / 认证捕获）");
                const targets = resolveTargetParentItems();
                context?.setVisible?.(targets.length > 0);
                context?.setEnabled?.(targets.length > 0);
              },
              onCommand: () => {
                this.runFulltextForSelection();
              },
            },
            {
              menuType: "menuitem",
              icon: ICON_CHROME_URL,
              onShowing: (_event, context) => {
                context?.menuElem?.removeAttribute?.("data-l10n-id");
                context?.menuElem?.setAttribute?.("label", "下载 Supporting Information PDF");
                const targets = resolveTargetParentItems();
                context?.setVisible?.(targets.length > 0);
                context?.setEnabled?.(targets.length > 0);
              },
              onCommand: () => {
                this.runForSelection();
              },
            },
          ],
        });
        if (itemMenuId) this.registeredMenuIDs.push(itemMenuId);
      } catch (e) {
        log(`MenuManager item register warning: ${e}`);
      }

      try {
        const colMenuId = Zotero.MenuManager.registerMenu({
          menuID: `${PLUGIN_ID}-collection-menu`,
          pluginID: PLUGIN_ID,
          target: "main/library/collection",
          menus: [
            {
              menuType: "menuitem",
              icon: PDF_ICON_CHROME_URL,
              onShowing: (_event, context) => {
                context?.menuElem?.removeAttribute?.("data-l10n-id");
                context?.menuElem?.setAttribute?.("label", "补全本目录缺失正文 PDF");
                const { collection } = resolveCollectionRegularItems();
                context?.setVisible?.(Boolean(collection));
                context?.setEnabled?.(Boolean(collection));
              },
              onCommand: () => {
                this.runFulltextForCollection();
              },
            },
          ],
        });
        if (colMenuId) this.registeredMenuIDs.push(colMenuId);
      } catch (e) {
        log(`MenuManager collection register warning: ${e}`);
      }

      try {
        const toolsMenuId = Zotero.MenuManager.registerMenu({
          menuID: `${PLUGIN_ID}-tools-menu`,
          pluginID: PLUGIN_ID,
          target: "main/menubar/tools",
          menus: [
            {
              menuType: "menuitem",
              icon: PDF_ICON_CHROME_URL,
              onShowing: (_event, context) => {
                context?.menuElem?.removeAttribute?.("data-l10n-id");
                context?.menuElem?.setAttribute?.("label", "补全当前目录缺失正文 PDF");
                context?.setVisible?.(true);
                context?.setEnabled?.(true);
              },
              onCommand: () => {
                this.runFulltextForCollection();
              },
            },
            {
              menuType: "menuitem",
              icon: ICON_CHROME_URL,
              onShowing: (_event, context) => {
                context?.menuElem?.removeAttribute?.("data-l10n-id");
                context?.menuElem?.setAttribute?.("label", "配置 Wiley TDM Token（自动下载免验证）…");
                context?.setVisible?.(true);
                context?.setEnabled?.(true);
              },
              onCommand: () => {
                promptConfigureWileyTdmToken();
              },
            },
          ],
        });
        if (toolsMenuId) this.registeredMenuIDs.push(toolsMenuId);
      } catch (e) {
        log(`MenuManager tools register warning: ${e}`);
      }
    },

    setButtonsBusy(busy) {
      for (const win of Zotero.getMainWindows()) {
        for (const id of [TOOLBAR_BTN_ID, FULLTEXT_TOOLBAR_BTN_ID]) {
          const btn = win.document?.getElementById(id);
          if (btn) {
            btn.disabled = busy;
            btn.style.opacity = busy ? "0.55" : "1";
          }
        }
      }
      for (const reader of Zotero.Reader?._readers || []) {
        const btns = reader?._iframeWindow?.document?.querySelectorAll?.(`button.${READER_BTN_CLASS}`) || [];
        for (const b of btns) {
          b.disabled = busy;
          b.style.opacity = busy ? "0.55" : "1";
        }
      }
    },

    async runFulltextForItems(targets, options = {}) {
      if (this.running) {
        if (!options.silent) {
          showToast("PDF 下载进行中", "请等待当前文献的下载或认证完成后再操作。");
        }
        return { ok: false, busy: true };
      }

      const regularTargets = (targets || []).filter((it) => it?.isRegularItem?.() && !it.deleted);
      if (!regularTargets.length) {
        if (!options.silent) {
          showToast("未找到可处理的文献条目", "请先选中文献，或选中一个包含文献的分类目录。", true);
        }
        return { ok: false, error: "no-targets", results: [] };
      }

      this.running = true;
      this.setButtonsBusy(true);

      const results = [];
      const needsAuth = [];
      let autoDownloaded = 0;
      let authDownloaded = 0;
      let alreadyExists = 0;

      try {
        // Pre-scan to count missing items so toast is crisp and accurate
        const missingItems = [];
        for (const item of regularTargets) {
          if (!options.forceRedownload) {
            const chk = await hasValidMainPDF(item);
            if (chk.exists) {
              alreadyExists++;
              results.push({
                status: "exists",
                downloaded: 0,
                itemID: item.id,
                key: item.key,
                title: item.getField("title") || "",
                filename: chk.filename,
              });
              continue;
            }
          }
          missingItems.push(item);
        }

        if (!missingItems.length) {
          if (!options.silent) {
            showToast(
              "全部已有正文 PDF",
              `已检查 ${regularTargets.length} 篇文献，均已有本地正文 PDF，无需重复下载。`
            );
          }
          return {
            ok: true,
            total: regularTargets.length,
            alreadyExists,
            autoDownloaded: 0,
            authDownloaded: 0,
            needsAuthCount: 0,
            results,
          };
        }

        if (!options.silent) {
          showToast(
            `正在自动补全 ${missingItems.length} 篇缺失正文 PDF…`,
            `已跳过 ${alreadyExists} 篇已有正文的文献；优先走 Wiley TDM / arXiv / EuropePMC / OA 直链。`
          );
        }

        // Pass 1: Silent automatic fetch across ALL missing items (never interrupts user mid-batch)
        for (const item of missingItems) {
          if (engine.stopped) break;
          const r = await processFulltextForParentItem(item, {
            allowInteractive: false,
            forceRedownload: Boolean(options.forceRedownload),
          });
          if (r.status === "ok") {
            autoDownloaded += r.downloaded || 1;
            results.push(r);
          } else if (r.status === "exists") {
            alreadyExists++;
            results.push(r);
          } else if (r.status === "needs_auth") {
            needsAuth.push({ item, probe: r });
          } else {
            results.push(r);
          }
        }

        // Pass 2: Interactive auth stream-capture ONLY for blocked items (if interactive allowed)
        let remainingNeedsAuth = [];
        if (!engine.stopped && options.allowInteractive !== false && needsAuth.length > 0) {
          for (let i = 0; i < needsAuth.length; i++) {
            if (engine.stopped) break;
            const { item, probe } = needsAuth[i];
            const r = await processFulltextForParentItem(item, {
              allowInteractive: true,
              forceRedownload: Boolean(options.forceRedownload),
              batchIndex: i + 1,
              batchTotal: needsAuth.length,
              authTimeoutMs: options.authTimeoutMs,
            });
            results.push(r);
            if (r.status === "ok") {
              authDownloaded += r.downloaded || 1;
            } else {
              remainingNeedsAuth.push(probe);
            }
            if (r.stopBatch || engine.stopped) {
              for (let j = i + 1; j < needsAuth.length; j++) {
                remainingNeedsAuth.push(needsAuth[j].probe);
                results.push({ ...needsAuth[j].probe, status: "skipped_batch" });
              }
              break;
            }
          }
        } else {
          for (const entry of needsAuth) {
            remainingNeedsAuth.push(entry.probe);
            results.push(entry.probe);
          }
        }

        const totalDownloaded = autoDownloaded + authDownloaded;
        if (!options.silent) {
          const summaryParts = [];
          if (autoDownloaded) summaryParts.push(`自动直下 ${autoDownloaded} 篇`);
          if (authDownloaded) summaryParts.push(`认证捕获 ${authDownloaded} 篇`);
          if (alreadyExists) summaryParts.push(`原有跳过 ${alreadyExists} 篇`);
          if (remainingNeedsAuth.length) summaryParts.push(`待补 ${remainingNeedsAuth.length} 篇`);
          showToast(
            totalDownloaded > 0 ? `正文 PDF 补全完成（新增 ${totalDownloaded} 篇）` : "正文 PDF 检查完成",
            summaryParts.join(" · ") || `共处理 ${regularTargets.length} 篇`,
            totalDownloaded === 0 && remainingNeedsAuth.length > 0
          );
        }

        return {
          ok: true,
          total: regularTargets.length,
          alreadyExists,
          autoDownloaded,
          authDownloaded,
          totalDownloaded,
          needsAuthCount: remainingNeedsAuth.length,
          needsAuth: remainingNeedsAuth.map((x) => ({
            itemID: x.itemID,
            key: x.key,
            publisher: x.publisher,
            doi: x.doi,
            title: x.title,
            authURL: x.authURL,
          })),
          results,
        };
      } catch (e) {
        Zotero.logError(e);
        if (!options.silent) {
          showToast("补全正文 PDF 出错", String(e?.message || e), true);
        }
        return { ok: false, error: String(e?.message || e), results };
      } finally {
        this.running = false;
        this.setButtonsBusy(false);
      }
    },

    async runFulltextForSelection(explicitItemID = null, options = {}) {
      let targets = resolveTargetParentItems(explicitItemID);
      if (!targets.length && !explicitItemID) {
        const { items } = resolveCollectionRegularItems();
        targets = items;
      }
      return await this.runFulltextForItems(targets, options);
    },

    async runFulltextForCollection(explicitCollection = null, options = {}) {
      const { collection, items } = resolveCollectionRegularItems(explicitCollection);
      if (!collection) {
        if (!options.silent) {
          showToast("请先选择一个分类目录", "在左侧目录树中点击目标分类目录后再运行。", true);
        }
        return { ok: false, error: "no-collection" };
      }
      return await this.runFulltextForItems(items, options);
    },

    async runFulltextForItemIDs(itemIDs, options = {}) {
      const ids = (Array.isArray(itemIDs) ? itemIDs : [itemIDs]).filter(Boolean);
      const items = ids.length ? Zotero.Items.get(ids) : [];
      return await this.runFulltextForItems(items, {
        allowInteractive: false,
        silent: true,
        ...options,
      });
    },

    configureWileyTdmToken() {
      return promptConfigureWileyTdmToken();
    },

    async runForSelection(explicitItemID = null, options = {}) {
      if (this.running) {
        showToast("Supporting Information 下载进行中", "请等待当前文献的 SI 下载或认证完成后再操作。");
        return { busy: true };
      }

      const targets = resolveTargetParentItems(explicitItemID);
      if (!targets.length) {
        showToast("请先选中文献条目", "请在当前分类目录中选中一篇文献（或在 PDF 阅读器标签页内点击 SI 按钮）。", true);
        return { error: "no-selection" };
      }

      this.running = true;
      this.setButtonsBusy(true);

      const summaries = [];
      let totalDownloaded = 0;

      try {
        showToast(
          "正在检索 Supporting Information PDF…",
          targets.length === 1
            ? `${targets[0].getField("title") || ""}`
            : `共选中 ${targets.length} 篇文献条目`
        );

        for (const item of targets) {
          if (engine.stopped) break;
          const res = await processParentItem(item, options);
          if (res?.message) summaries.push(res.message);
          totalDownloaded += res?.downloaded || 0;
        }

        const anyError = summaries.some((m) => m.startsWith("✗"));
        showToast(
          totalDownloaded > 0 ? `SI PDF 下载完成（新增 ${totalDownloaded} 个）` : "SI PDF 检查完成",
          summaries.join("\n"),
          anyError && totalDownloaded === 0
        );

        return {
          ok: true,
          targets: targets.map((t) => ({ id: t.id, key: t.key, title: t.getField("title") })),
          totalDownloaded,
          summaries,
        };
      } catch (e) {
        Zotero.logError(e);
        showToast("下载 Supporting Information 失败", String(e?.message || e), true);
        return { ok: false, error: String(e?.message || e) };
      } finally {
        this.running = false;
        this.setButtonsBusy(false);
      }
    },

    // Expose internal helpers for deterministic automated testing
    _internal: {
      similarEnough,
      figshareSearchByDOIOrTitle,
      hasPDFMagic,
      hasWordOrRTFMagic,
      convertWordBytesToPDF,
      cleanURL,
      filenameFromURL,
      parseFilenameFromDisposition,
      ensurePDFExtension,
      isLikelySIChild,
      getDOI,
      getPII,
      detectPublisher,
      buildArticleURLs,
      isChallengeText,
      createCollector,
      scanDocumentAndLinks,
      addWileyConstructedLinks,
      addElsevierConstructedLinks,
      prepareCandidates,
      locateMainAttachmentDirectory,
      collectExistingState,
      saveBytesAndAttachPDF,
      saveWordFallbackOrPDF,
      extractPDFsFromZipBytes,
      tryDownloadCandidateDirect,
      tryDownloadFulltextCandidateDirect,
      probeElsevierComponents,
      processParentItem,
      resolveTargetParentItems,
      getWileyTdmToken,
      saveWileyTdmToken,
      hasValidMainPDF,
      saveBytesAndAttachMainPDF,
      extractArxivID,
      collectFulltextCandidates,
      extractFulltextURLsFromHTML,
      processFulltextForParentItem,
      resolveCollectionRegularItems,
      controlActiveAuthWindow(action, payload = {}) {
        const w = Services.wm.getMostRecentWindow("zotero:siAuthViewer");
        if (!w?.SIAuthDialog) return { ok: false, reason: "no-window" };
        if (action === "status") {
          return {
            ok: true,
            url: w.SIAuthDialog.browser?.currentURI?.spec || "",
            banner: w.document.getElementById("si-status-box")?.textContent || "",
          };
        }
        if (action === "navigate") {
          w.SIAuthDialog.navigateTo(payload.url);
          return { ok: true };
        }
        if (action === "extract") {
          // Fire-and-forget just like a real DOM button click so we never await a Promise from a closing ChromeWindow realm!
          void w.SIAuthDialog.onExtractClick();
          return { ok: true };
        }
        if (action === "pollDownloads") {
          w.SIAuthDialog.downloadsBaseline = new Set();
          w.SIAuthDialog.downloadsStartMs = Date.now() - 5000;
          void w.SIAuthDialog.pollSystemDownloads(payload.dir);
          return { ok: true };
        }
        if (action === "pollDownloadsTick") {
          void w.SIAuthDialog.pollSystemDownloads(payload.dir);
          return { ok: true };
        }
        if (action === "close") {
          w.SIAuthDialog.closeDialog();
          return { ok: true };
        }
        return { ok: false, reason: "unknown-action" };
      },
    },
  };

  Zotero.SIDownloader = SIDownloader;
})();
