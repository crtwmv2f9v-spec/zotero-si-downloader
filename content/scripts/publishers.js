/* global Zotero */
// Publisher detection and candidate discovery. All network access goes through the engine.
function createPublishers(engine, CONFIG, log) {
  const { httpText, httpJSON, httpJSONQuiet, cleanURL, normalizeEscapes, filenameFromURL,
    extensionFromName, WORD_EXT_SET } = engine;
  const UNPAYWALL_EMAIL_PREF = "extensions.zotero.siDownloader.unpaywallEmail";

  const APS_JOURNAL_SLUGS = {
    physrevlett: "prl",
    physreva: "pra",
    physrevb: "prb",
    physrevc: "prc",
    physrevd: "prd",
    physreve: "pre",
    physrevx: "prx",
    physrevapplied: "prapplied",
    physrevmaterials: "prmaterials",
    physrevfluids: "prfluids",
    physrevresearch: "prresearch",
    physrevaccelbeams: "prab",
    physrevphyseducres: "prper",
    prxquantum: "prxquantum",
    prxenergy: "prxenergy",
    prxlife: "prxlife",
    revmodphys: "rmp",
    physrev: "pr",
  };

  const PLAIN_UA_HOSTS = [
    "challenges.cloudflare.com",
    "pubs.acs.org",
    "acs.figshare.com",
    "ndownloader.figshare.com",
    "onlinelibrary.wiley.com",
    "advanced.onlinelibrary.wiley.com",
    "chemistry-europe.onlinelibrary.wiley.com",
    "chemrxiv.org",
    "www.nature.com",
    "link.springer.com",
    "www.science.org",
    "www.sciencedirect.com",
    "ars.els-cdn.com",
    "www.cell.com",
    "pubs.rsc.org",
    "www.rsc.org",
    "www.tandfonline.com",
    "iopscience.iop.org",
    "academic.oup.com",
    "pubs.aip.org",
    "journals.aps.org",
    "www.pnas.org",
    "www.biorxiv.org",
    "www.medrxiv.org",
    "arxiv.org",
  ];

  const WILEY_DOI_PREFIX_RE = /^10\.(?:1002|1111|1029|1046|1155)\//i;
  const OPEN_REPO_HOST_RE =
    /(?:^|\.)(?:arxiv\.org|europepmc\.org|pmc\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov|zenodo\.org|osf\.io|hal\.science|archives-ouvertes\.fr|escholarship\.org|biorxiv\.org|medrxiv\.org|nature\.com|link\.springer\.com|mdpi\.com|frontiersin\.org)$/i;

  const SI_TEXT_RE =
    /(?:supporting|supplementary|supplemental)\s*(?:information|info|data|material|materials|file|files|pdf|document|note|notes|appendix|figures?|tables?)|electronic\s+supplementary\s*(?:information|material)?|additional\s+(?:file|files|data)|supplement\s*\d+|suppl(?:ement)?\.?\s*(?:data|info|pdf|material)|\b(?:ESI|ESM|SuppMat|SuppInfo)\b|multimedia\s+component|补充(?:信息|材料|数据|文件|附录)|支持(?:信息|材料)|附加(?:文件|材料)/i;

  const SI_URL_RE =
    /(?:supp(?:lement|lementary|lemental|data|info)|supporting|suppl_file|downloadSupplement|suppdata|mmc\d+|MOESM\d*_ESM|static-content\.springer\.com\/esm|ars\.els-cdn\.com\/content\/image|figshare\.com\/(?:articles|collections)|ndownloader\.figshare\.com\/files|\/esm\/|additional-file|\/doi\/suppl\/|[-_.]sm\.pdf|[-_.]si(?:[-_.\d]|\.pdf))/i;

  const FULLTEXT_RE =
    /(?:full[\s_-]*text|article[\s_-]*pdf|main[\s_-]*article|citation_pdf_url|\/doi\/pdf\/|\/doi\/epdf\/|\/content\/pdf\/10\.|\/pdfft\?|-main\.pdf)/i;

  const NON_DOC_EXT_RE =
    /\.(?:xlsx?|xls|pptx?|csv|tsv|txt|xml|html?|mp4|mov|avi|mpg|mpeg|webm|mp3|wav|cif|xyz|mol|sdf|png|jpe?g|gif|tif|tiff|svg|eps|ps|rar|7z|tar|gz|tgz|bz2|py|m|r|ipynb|mat)(?:[?#]|$)/i;

  const NON_DOC_LABEL_RE =
    /\b(?:movie|video|audio|spreadsheet|excel|xlsx|cif\s+file|crystallographic|powerpoint|pptx|csv\s+file|source\s+data\s*\(xlsx\)|high-res\s+image|full-size\s+image|download\s+full\s+issue)\b/i;

  const NON_SI_URL_NOISE_RE =
    /(?:\/vol\/\d+\/suppl\/|\/science\/journal\/[^/]+\/\d+\/suppl\/|\/suppl\/[A-Z0-9]{1,3}(?:[?#]|$)|\/journal\/[^/]+\/vol\/|service\.elsevier\.com|supporthub|what-is-this|creativecommons\.org|1-s2\.0-[A-Z0-9]+-(?:gr|fx|ga)\d+)/i;

  function getPII(item, extraHint = "") {
    const candidates = [extraHint, item.getField("url"), item.getField("extra")];
    try {
      const attIDs = item.getAttachments?.() || [];
      for (const att of Zotero.Items.get(attIDs)) {
        candidates.push(att?.getField?.("url") || "");
        candidates.push(att?.attachmentFilename || "");
      }
    } catch (_) {}
    const text = candidates.filter(Boolean).join("\n");
    const m1 = text.match(/\/pii\/([S0-9X()-]{10,25})/i);
    if (m1?.[1]) return m1[1].replace(/[^A-Z0-9]/gi, "");
    const m2 = text.match(/1-s2\.0-([S0-9X]{10,25})/i);
    if (m2?.[1]) return m2[1].replace(/[^A-Z0-9]/gi, "");
    return "";
  }

  function detectPublisher(item, doi, url) {
    const s = `${doi} ${url} ${item.getField("libraryCatalog") || ""} ${item.getField("publicationTitle") || ""}`.toLowerCase();
    if (/pubs\.acs\.org|^10\.1021\/|\b10\.1021\//.test(s)) return "ACS";
    if (/wiley\.com|\b10\.1002\/|\b10\.1111\//.test(s)) return "Wiley";
    if (/nature\.com|springer\.com|\b10\.1038\/|\b10\.1007\/|\b10\.1186\//.test(s)) return "Nature/Springer";
    if (/sciencedirect\.com|elsevier|cell\.com|\b10\.1016\//.test(s)) return "Elsevier";
    if (/science\.org|sciencemag\.org|\b10\.1126\//.test(s)) return "Science/AAAS";
    if (/pubs\.rsc\.org|rsc\.org|\b10\.1039\//.test(s)) return "RSC";
    if (/tandfonline\.com|\b10\.1080\//.test(s)) return "Taylor & Francis";
    if (/iopscience\.iop\.org|\b10\.1088\//.test(s)) return "IOP";
    if (/pubs\.aip\.org|aip\.scitation\.org|\b10\.1063\//.test(s)) return "AIP";
    if (/journals\.aps\.org|\b10\.1103\//.test(s)) return "APS";
    if (/academic\.oup\.com|\b10\.1093\//.test(s)) return "Oxford";
    if (/pnas\.org|\b10\.1073\//.test(s)) return "PNAS";
    if (/mdpi\.com|\b10\.3390\//.test(s)) return "MDPI";
    if (/frontiersin\.org|\b10\.3389\//.test(s)) return "Frontiers";
    if (/chemrxiv\.org|\b10\.26434\//.test(s)) return "ChemRxiv";
    if (/arxiv\.org|\b10\.48550\/arxiv\./.test(s)) return "arXiv";
    if (/biorxiv\.org|medrxiv\.org|\b10\.1101\//.test(s)) return "bioRxiv/medRxiv";
    return "Publisher";
  }

  function buildArticleURLs(item, publisher, doi, originalURL) {
    const urls = [];
    const add = (v) => {
      const u = cleanURL(v);
      if (u) {
        const noHash = u.split("#")[0];
        if (!urls.includes(noHash)) urls.push(noHash);
      }
    };
    add(originalURL);
    const isLocalTestURL = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(originalURL);
    if (doi && !isLocalTestURL && !doi.startsWith("10.9999/")) {
      if (publisher === "ACS") {
        add(`https://pubs.acs.org/doi/${doi}`);
        add(`https://pubs.acs.org/doi/suppl/${doi}`);
      } else if (publisher === "Wiley") {
        const origin = /advanced\.onlinelibrary\.wiley\.com/i.test(originalURL)
          ? "https://advanced.onlinelibrary.wiley.com"
          : "https://onlinelibrary.wiley.com";
        add(`${origin}/doi/${doi}`);
        add(`${origin}/doi/full/${doi}`);
      } else if (publisher === "Science/AAAS") {
        add(`https://www.science.org/doi/${doi}`);
        add(`https://www.science.org/doi/suppl/${doi}`);
      } else if (publisher === "RSC") {
        add(`https://pubs.rsc.org/en/content/articlelanding/${doi}`);
      } else if (publisher === "Taylor & Francis") {
        add(`https://www.tandfonline.com/doi/suppl/${doi}`);
        add(`https://www.tandfonline.com/doi/full/${doi}`);
      } else if (publisher === "PNAS") {
        add(`https://www.pnas.org/doi/${doi}`);
      } else if (publisher === "APS") {
        const apsMatch = doi.match(/^10\.1103\/([A-Za-z]+)\./i);
        const slug = apsMatch ? APS_JOURNAL_SLUGS[apsMatch[1].toLowerCase()] : "";
        if (slug) {
          add(`https://journals.aps.org/${slug}/supplemental/${doi}`);
        }
      }
      add(`https://doi.org/${doi}`);
    }
    return urls;
  }

  function createCollector(baseURL) {
    const candidates = [];
    const seen = new Set();
    const editorialURLs = new Set();
    const baseClean = String(baseURL || "").replace(/#.*$/, "");

    function add(rawURL, opts = {}) {
      if (!rawURL || String(rawURL).trim().startsWith("#")) return;
      const url = cleanURL(rawURL, opts.baseURL || baseURL);
      if (!url) return;
      const urlNoHash = url.replace(/#.*$/, "");
      // Nature also serves editorial documents under the same MOESM URLs as SI.
      // An explicit link label takes precedence over generic links and raw HTML.
      if (editorialURLs.has(urlNoHash)) return;
      if (/^(?:(?:transparent\s+)?peer[- ]review(?:\s+(?:file|history|report))?|(?:nature\s+portfolio\s+)?reporting\s+summary)\b/i.test((opts.title || "").trim())) {
        editorialURLs.add(urlNoHash);
        for (let i = candidates.length - 1; i >= 0; i--) {
          if (candidates[i].url === urlNoHash) candidates.splice(i, 1);
        }
        return;
      }
      // Never add the article HTML page itself or non-SI noise URLs
      if (baseClean && urlNoHash === baseClean) return;
      if (NON_SI_URL_NOISE_RE.test(urlNoHash)) return;

      const context = `${opts.context || ""} ${opts.title || ""} ${opts.filename || ""}`.replace(/\s+/g, " ").trim();
      const filename = filenameFromURL(url, opts.filename || "");
      const ext = extensionFromName(filename);
      const isArchive = ext === "zip";
      const isWord = WORD_EXT_SET.has(ext);
      const force = Boolean(opts.force);

      // Reject explicit non-PDF / non-Word / non-ZIP extensions (e.g. .xlsx, .mp4, .jpg, .cif)
      if (NON_DOC_EXT_RE.test(urlNoHash) || (ext && ext !== "pdf" && !isWord && !isArchive)) {
        return;
      }
      // Reject ScienceDirect "Download all supplementary files" JS placeholder or obvious movie/excel links
      if (!ext && !opts.landing && /download\s+all\s+supplementary\s+files/i.test(context)) {
        return;
      }
      if (!ext && !opts.landing && NON_DOC_LABEL_RE.test(context) && !/\b(?:pdf|word|docx?)\b/i.test(context)) {
        return;
      }
      if (FULLTEXT_RE.test(`${urlNoHash} ${context}`) && !/-mmc\d+/i.test(urlNoHash)) {
        return;
      }

      const siSignal = force || SI_URL_RE.test(urlNoHash) || SI_TEXT_RE.test(context);
      if (!siSignal) return;

      const key = `${urlNoHash}|${filename.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);

      const priority =
        ext === "pdf" || /\bpdf\b/i.test(context)
          ? 10
          : isWord || /\bword\s+document\b/i.test(context)
          ? 8
          : isArchive
          ? 2
          : 5;

      candidates.push({
        url: urlNoHash,
        title: opts.title || context.slice(0, 160) || "Supporting Information",
        filename,
        ext,
        isWord,
        isArchive,
        landing: Boolean(opts.landing),
        referrer: opts.referrer || baseURL,
        source: opts.source || "page",
        priority,
      });
    }

    return { candidates, add };
  }

  const linkSelector = "a[href], area[href], [data-url], [data-href], [data-download-url], [data-pdf-url], [data-file]";

  const siSection = "#supplementary-information, .c-article-supplementary__item, .supp-info, .supplementary-data, .supplementary-material";

  function extractNodeContext(node) {
    try {
      let text = `${node.textContent || ""} ${node.getAttribute?.("aria-label") || ""} ${node.getAttribute?.("title") || ""} ${node.getAttribute?.("download") || ""}`;
      if (node.closest?.(siSection) || node.getAttribute?.("rel") === "supplemental-data") {
        text += " Supporting Information";
      }
      let cur = node.parentElement;
      for (let i = 0; cur && i < 4; i++, cur = cur.parentElement) {
        // Never borrow a neighbouring download's label from a shared wrapper.
        if (cur.localName === "body" || cur.localName === "html") break;
        const pt = (cur.textContent || "").replace(/\s+/g, " ").trim();
        if (pt.length > 650 || cur.querySelectorAll(linkSelector).length > 1) break;
        text += ` ${pt}`;
      }
      return text.replace(/\s+/g, " ").slice(0, 1200);
    } catch (_) {
      return "";
    }
  }

  function stripLargeDataURIs(raw) {
    return String(raw || "").replace(/data:[^"'\s<>]{200,}/gi, "data:omitted");
  }

  function scanDocumentAndLinks(doc, rawHTML, baseURL, collector, domLinks = []) {
    const specialSelectors = [
      ".article_content-left .suppl-anchor",
      "a[href*='/doi/suppl/']",
      "a[href*='/suppl_file/']",
      "a[href*='/action/downloadSupplement']",
      "#supplementary-information a[href]",
      ".c-article-supplementary__item a[href]",
      ".supp-info a[href]",
      "a[rel='supplemental-data']",
      "a[href*='static-content.springer.com/esm']",
      "a[href*='ars.els-cdn.com/content/image/'][href*='-mmc']",
      "a[href*='-mmc']",
      ".Appendices a[href]",
      "a[href*='/suppdata/']",
      "a[href*='figshare.com/articles']",
      "a[href*='figshare.com/collections']",
      "a[href*='ndownloader.figshare.com/files']",
      ".supplementary-data a[href]",
      ".supplementary-material a[href]",
      ".wd-jnl-art-supp-media-link",
      "a[href*='supplementary']",
      "a[href*='supplemental']",
      "a[href*='supporting']",
    ];

    if (doc) {
      for (const selector of specialSelectors) {
        let nodes = [];
        try {
          nodes = doc.querySelectorAll(selector);
        } catch (_) {
          continue;
        }
        for (const node of nodes) {
          const raw = node.getAttribute("href") || node.href || "";
          if (!raw) continue;
          const ctx = extractNodeContext(node);
          const fn = filenameFromURL(raw, node.getAttribute("download") || "");
          const ext = extensionFromName(fn);
          const isLanding =
            /figshare\.com\/(?:articles|collections)|\/doi\/suppl\/[^/]+\/[^/]+\/?$/i.test(raw) ||
            (!ext && /rel=["']?supplemental-data/i.test(node.outerHTML || ""));
          collector.add(raw, {
            baseURL,
            context: ctx,
            filename: node.getAttribute("download") || "",
            title: (node.textContent || "").replace(/\s+/g, " ").trim(),
            force: true,
            landing: isLanding,
            referrer: baseURL,
            source: `selector:${selector}`,
          });
        }
      }

      let allNodes = [];
      try {
        allNodes = doc.querySelectorAll(linkSelector);
      } catch (_) {}
      for (const node of allNodes) {
        const ctx = extractNodeContext(node);
        for (const attr of ["href", "data-url", "data-href", "data-download-url", "data-pdf-url", "data-file"]) {
          const raw = node.getAttribute?.(attr);
          if (!raw) continue;
          if (!SI_URL_RE.test(raw) && !SI_TEXT_RE.test(ctx)) continue;
          const fn = filenameFromURL(raw, node.getAttribute?.("download") || "");
          const ext = extensionFromName(fn);
          const isLanding = /figshare\.com\/(?:articles|collections)|\/doi\/suppl\/[^/]+\/[^/]+\/?$/i.test(raw);
          collector.add(raw, {
            baseURL,
            context: ctx,
            filename: node.getAttribute?.("download") || "",
            title: (node.textContent || "").replace(/\s+/g, " ").trim(),
            force: SI_TEXT_RE.test(ctx),
            landing: isLanding,
            referrer: baseURL,
            source: `attr:${attr}`,
          });
        }
      }
    }

    for (const item of domLinks || []) {
      const raw = item.url || "";
      const ctx = `${item.label || ""} ${item.context || ""} ${item.download || ""}`;
      if (!SI_URL_RE.test(raw) && !SI_TEXT_RE.test(ctx) && !/supplemental-data/i.test(item.rel || "")) continue;
      const isLanding = /figshare\.com\/(?:articles|collections)|\/doi\/suppl\/[^/]+\/[^/]+\/?$/i.test(raw);
      collector.add(raw, {
        baseURL,
        context: ctx,
        filename: item.download || "",
        title: item.label || "",
        force: true,
        landing: isLanding,
        referrer: baseURL,
        source: "live-dom",
      });
    }

    if (rawHTML) {
      const norm = normalizeEscapes(stripLargeDataURIs(rawHTML));
      const patterns = [
        /https?:\/\/[^\s"'<>()]{1,450}?(?:MOESM\d*_ESM\.(?:pdf|docx?)|suppl_file\/[^\s"'<>()]{1,220}\.(?:pdf|docx?)|downloadSupplement\?[^\s"'<>()]{1,300}|suppdata\/[^\s"'<>()]{1,220}\.(?:pdf|docx?)|ndownloader\.figshare\.com\/files\/\d+|figshare\.com\/(?:articles|collections)\/[^\s"'<>()]{1,260}|1-s2\.0-[A-Z0-9]+-mmc\d+\.(?:pdf|docx?|rtf)|[^\s"'<>()\/]{1,160}[-_.]sm\.(?:pdf|docx?))/gi,
        /(?:^|["'=(])(\/(?:doi\/suppl|action\/downloadSupplement|suppdata)\/[^\s"'<>()]{1,350})/gi,
        /1-s2\.0-[A-Z0-9]+-mmc\d+\.(?:pdf|docx?|rtf)/gi,
      ];
      for (const pat of patterns) {
        let match;
        while ((match = pat.exec(norm))) {
          let m = match[1] || match[0];
          if (/^1-s2\.0-/i.test(m)) m = `https://ars.els-cdn.com/content/image/${m}`;
          else if (/^\/content\/image\//i.test(m)) m = `https://ars.els-cdn.com${m}`;
          const isLanding = /figshare\.com\/(?:articles|collections)|\/doi\/suppl\/[^/]+\/[^/]+\/?$/i.test(m);
          collector.add(m, {
            baseURL,
            context: `raw-html ${m}`,
            force: true,
            landing: isLanding,
            referrer: baseURL,
            source: "raw-html",
          });
        }
      }
    }
  }

  function addWileyConstructedLinks(html, baseURL, doi, collector) {
    if (!doi || !html) return;
    const raw = normalizeEscapes(stripLargeDataURIs(html));
    const pdfNames = [...new Set(raw.match(/[A-Za-z0-9][A-Za-z0-9._-]{1,140}-sup-\d{1,4}(?:-[A-Za-z0-9._-]{1,120})?\.pdf/gi) || [])];
    const wordNames = pdfNames.length
      ? []
      : [...new Set(raw.match(/[A-Za-z0-9][A-Za-z0-9._-]{1,140}-sup-\d{1,4}(?:-[A-Za-z0-9._-]{1,120})?\.docx?/gi) || [])];
    const zipNames = pdfNames.length || wordNames.length
      ? []
      : [...new Set(raw.match(/[A-Za-z0-9][A-Za-z0-9._-]{1,140}-sup-\d{1,4}(?:-[A-Za-z0-9._-]{1,120})?\.zip/gi) || [])];
    let origin = "https://onlinelibrary.wiley.com";
    try {
      origin = new URL(baseURL).origin;
    } catch (_) {}
    for (const filename of [...pdfNames, ...wordNames, ...zipNames]) {
      collector.add(`${origin}/action/downloadSupplement?doi=${encodeURIComponent(doi)}&file=${encodeURIComponent(filename)}`, {
        filename,
        context: `Wiley Supporting Information ${filename}`,
        force: true,
        referrer: baseURL,
        source: "wiley-constructed",
      });
    }
  }

  function addElsevierConstructedLinks(html, item, baseURL, collector, parsedDoc = null) {
    const safeHTML = stripLargeDataURIs(html);
    const pii = getPII(item, `${baseURL} ${safeHTML.slice(0, 25000)}`);
    if (!pii || (!safeHTML && !parsedDoc)) return;
    const rawText = parsedDoc?.body?.textContent || safeHTML.replace(/<[^>]{1,2000}>/g, " ");
    const text = normalizeEscapes(rawText).replace(/\s+/g, " ");
    const regexes = [
      [/Download(?:\s+Acrobat)?\s+PDF(?:\s+file)?.{0,400}?Multimedia\s+component\s*(\d+)/gi, "pdf"],
      [/Multimedia\s+component\s*(\d+).{0,400}?Download(?:\s+Acrobat)?\s+PDF/gi, "pdf"],
      [/Supplementary\s+data\s*(\d+).{0,250}?PDF/gi, "pdf"],
      [/Download(?:\s+Word)?\s+document.{0,400}?Multimedia\s+component\s*(\d+)/gi, "docx"],
      [/Multimedia\s+component\s*(\d+).{0,400}?Download(?:\s+Word)?\s+document/gi, "docx"],
    ];
    for (const [re, ext] of regexes) {
      let m;
      while ((m = re.exec(text))) {
        const filename = `1-s2.0-${pii}-mmc${m[1]}.${ext}`;
        collector.add(`https://ars.els-cdn.com/content/image/${filename}`, {
          filename,
          context: `Elsevier Multimedia component ${m[1]} ${ext.toUpperCase()}`,
          force: true,
          referrer: baseURL,
          source: "elsevier-inferred",
        });
      }
    }
  }

  function extractFigshareID(url) {
    try {
      const u = new URL(url);
      const parts = u.pathname.split("/").filter(Boolean);
      const idx = parts.findIndex((p) => /^(?:articles|collections)$/i.test(p));
      if (idx < 0) return null;
      const nums = parts.slice(idx + 1).filter((p) => /^\d+$/.test(p));
      if (!nums.length) return null;
      const id = nums.length > 1 ? nums[nums.length - 2] : nums[0];
      return { type: parts[idx].toLowerCase(), id };
    } catch (_) {
      return null;
    }
  }

  function normalizeDOI(value) {
    return String(value || "").trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "").toLowerCase();
  }

  function doiMismatch(actual, expected) {
    const value = normalizeDOI(actual);
    return !!(value && expected && value !== normalizeDOI(expected));
  }

  // Figshare's own doi identifies the dataset. Only resource_doi identifies the paper.
  function conflictingParent(record, doi) {
    return doiMismatch(record?.resource_doi, doi);
  }

  async function addFigshareArticleFiles(articleID, collector, referrer, limiter, doi) {
    if (!articleID || limiter.count >= CONFIG.maxFigshareArticles) return;
    limiter.count++;
    try {
      const meta = await httpJSON(`https://api.figshare.com/v2/articles/${articleID}`, referrer);
      if (conflictingParent(meta, doi)) return;
      const files = Array.isArray(meta?.files) ? meta.files : [];
      const pdfFiles = files.filter((f) => f?.download_url && /\.pdf$/i.test(f.name || ""));
      const wordFiles = pdfFiles.length ? [] : files.filter((f) => f?.download_url && /\.(?:docx?|rtf)$/i.test(f.name || ""));
      const zipFiles = pdfFiles.length || wordFiles.length ? [] : files.filter((f) => f?.download_url && /\.zip$/i.test(f.name || ""));
      for (const file of [...pdfFiles, ...wordFiles, ...zipFiles]) {
        collector.add(file.download_url, {
          filename: file.name || "Supporting_Information.pdf",
          title: file.name || meta?.title || "Supporting Information",
          context: `Figshare SI PDF ${file.name || ""}`,
          force: true,
          referrer,
          source: "figshare-api",
        });
      }
    } catch (e) {
      log(`Figshare article ${articleID} failed: ${e}`);
    }
  }

  async function expandFigshareURL(url, collector, limiter, doi) {
    const parsed = extractFigshareID(url);
    if (!parsed) return;
    if (parsed.type === "articles") {
      await addFigshareArticleFiles(parsed.id, collector, url, limiter, doi);
      return;
    }
    try {
      const list = await httpJSON(`https://api.figshare.com/v2/collections/${parsed.id}/articles?page_size=100`, url);
      for (const art of Array.isArray(list) ? list.slice(0, CONFIG.maxFigshareArticles) : []) {
        if (!conflictingParent(art, doi)) await addFigshareArticleFiles(art.id, collector, url, limiter, doi);
      }
    } catch (e) {
      log(`Figshare collection ${parsed.id} failed: ${e}`);
    }
  }

  function similarEnough(a, b) {
    // Title-only fallback must preserve order, short formulas, numbers and Greek letters.
    const norm = (value) => String(value || "")
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/<\/?(?:sub|sup|i|b)>/g, "")
      .replace(/^(?:supporting|supplementary|supplemental)\s+(?:information|materials?)\s*(?:for\b|to\b|[:–—-])\s*/i, "")
      .replace(/[\s,.:;‐‑–—-]+/gu, " ")
      .trim();
    const left = norm(a);
    return !!left && left === norm(b);
  }

  async function figshareSearchByDOIOrTitle(doi, title, collector, limiter) {
    if (!doi && !title) return;
    const queries = [doi, title].filter(Boolean);
    const fallback = new Map();
    const exact = new Set();
    const rejected = new Set();
    async function expand(type, record) {
      if (type === "articles") {
        await addFigshareArticleFiles(record.id, collector, record.url_public_api || "https://acs.figshare.com/", limiter, doi);
      } else {
        await expandFigshareURL("https://acs.figshare.com/collections/x/" + record.id, collector, limiter, doi);
      }
    }
    const endpoints = [
      ["articles", "https://api.figshare.com/v2/articles/search"],
      ["collections", "https://api.figshare.com/v2/collections/search"],
    ];
    for (const term of queries) {
      for (const [type, endpoint] of endpoints) {
        let results = [];
        try {
          results = await httpJSON(endpoint, "https://acs.figshare.com/", "POST", {
            search_for: term,
            page_size: 15,
            order: "published_date",
            order_direction: "desc",
          });
        } catch (_) {
          continue;
        }
        for (const r of Array.isArray(results) ? results : []) {
          if (!r?.id) continue;
          const key = type + "/" + r.id;
          if (conflictingParent(r, doi)) {
            rejected.add(key);
            fallback.delete(key);
            continue;
          }
          if (rejected.has(key)) continue;
          if (doi && normalizeDOI(r.resource_doi)) {
            if (!exact.has(key)) await expand(type, r);
            exact.add(key);
            continue;
          }
          const isSupplement = SI_TEXT_RE.test(r.title || "") ||
            [r.url, r.url_public_html].some(url => /^https?:\/\/acs\.figshare\.com\//i.test(url || ""));
          if (isSupplement && title && similarEnough(r.resource_title || r.title, title)) {
            fallback.set(key, [type, r]);
          }
        }
      }
      if (collector.candidates.some((c) => c.source === "figshare-api")) return;
    }
    // Never mix a weaker title guess with a known DOI match, even if its files failed.
    if (!exact.size) {
      for (const [type, record] of fallback.values()) await expand(type, record);
    }
  }

  async function addEuropePMCSupplements(doi, collector) {
    if (!doi) return;
    let pmcid = "";
    try {
      const q = encodeURIComponent(`DOI:${doi}`);
      const search = await httpJSON(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${q}&format=json&pageSize=5`);
      const list = search?.resultList?.result || [];
      const exact = list.find((r) => normalizeDOI(r?.doi) === normalizeDOI(doi) && r.pmcid);
      pmcid = exact?.pmcid || "";
    } catch (_) {
      return;
    }
    if (!pmcid) return;

    let foundPDF = 0;
    try {
      const xmlRes = await httpText(`https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/fullTextXML`);
      const xml = normalizeEscapes(xmlRes.text);
      const blocks = [
        ...(xml.match(/<supplementary-material\b[\s\S]*?<\/supplementary-material>/gi) || []),
        ...(xml.match(/<sec\b[^>]*sec-type=["']supplementary-material["'][^>]*>[\s\S]*?<\/sec>/gi) || []),
      ];
      for (const blk of blocks) {
        const re = /(?:xlink:href|href)=["']([^"']+)["']/gi;
        let m;
        while ((m = re.exec(blk))) {
          const href = normalizeEscapes(m[1]);
          const fn = href.split(/[?#]/)[0].split("/").pop() || "";
          if (!/\.pdf$/i.test(fn)) continue;
          const url = /^https?:\/\//i.test(href)
            ? href
            : `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/bin/${href.replace(/^\/+/, "")}`;
          collector.add(url, {
            filename: fn,
            title: `Europe PMC SI ${fn}`,
            context: `Supplementary PDF ${fn}`,
            force: true,
            referrer: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`,
            source: "europepmc-xml",
          });
          foundPDF++;
        }
      }
    } catch (_) {}

    if (!foundPDF) {
      collector.add(`https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/supplementaryFiles`, {
        filename: `${pmcid}_supplementary_files.zip`,
        title: `${pmcid} supplementary files`,
        context: "Europe PMC supplementary files ZIP",
        force: true,
        referrer: `https://europepmc.org/article/PMC/${pmcid}`,
        source: "europepmc-zip",
      });
    }
  }

  function prepareCandidates(rawCandidates) {
    const directDocs = [];
    const archives = [];
    const seen = new Set();
    const pdfStems = new Set();

    const sorted = [...rawCandidates].sort((a, b) => (b.priority || 0) - (a.priority || 0));
    for (const c of sorted) {
      if (c.ext === "pdf") {
        const stem = (c.filename || "").replace(/\.pdf$/i, "").toLowerCase();
        if (stem) pdfStems.add(stem);
      }
    }

    for (const c of sorted) {
      if (c.landing && !c.ext && !/ndownloader\.figshare\.com\/files\//i.test(c.url)) continue;
      // Do not treat extensionless non-download endpoints (e.g. article pages) as direct PDF candidates unless URL explicitly looks like a file/supplement download endpoint
      if (
        !c.ext &&
        !/(?:downloadSupplement|suppl_file|suppdata|ndownloader\.figshare\.com|\/esm\/|-mmc\d+)/i.test(c.url)
      ) {
        continue;
      }
      if (WORD_EXT_SET.has(c.ext)) {
        const stem = (c.filename || "").replace(/\.(?:docx?|rtf)$/i, "").toLowerCase();
        // If publisher already offers the exact same file as .pdf, skip the redundant Word copy
        if (stem && pdfStems.has(stem)) continue;
      }

      const key = `${c.url.replace(/#.*$/, "")}|${(c.filename || "").toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (c.isArchive || /\.zip$/i.test(c.filename || "")) {
        archives.push(c);
      } else {
        directDocs.push(c);
      }
    }
    return {
      pdfCandidates: directDocs.slice(0, CONFIG.maxPDFsPerItem),
      zipCandidates: archives.slice(0, 3),
    };
  }

  function extractArxivID(doi, url) {
    const s = `${doi || ""} ${url || ""}`;
    const m1 = s.match(/10\.48550\/arxiv\.([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i);
    if (m1?.[1]) return m1[1];
    const m2 = s.match(/arxiv\.org\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i);
    if (m2?.[1]) return m2[1];
    return "";
  }

  function isOpenRepoURL(rawURL) {
    try {
      const host = new URL(rawURL).hostname.toLowerCase();
      return OPEN_REPO_HOST_RE.test(host);
    } catch (_) {
      return false;
    }
  }

  function getUnpaywallEmail() {
    try {
      const email = String(Zotero.Prefs.get(UNPAYWALL_EMAIL_PREF, true) || "").trim();
      if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !/@example\.(?:org|com|net)$/i.test(email)) {
        return email;
      }
    } catch (_) {}
    return "";
  }

  async function collectFulltextCandidates(parentItem, publisher, doi, originalURL, wileyToken = "") {
    const list = [];
    const seen = new Set();
    const add = (rawURL, opts = {}) => {
      const u = cleanURL(rawURL, opts.baseURL || originalURL);
      if (!u) return;
      const noHash = u.replace(/#.*$/, "");
      if (SI_URL_RE.test(noHash) || NON_DOC_EXT_RE.test(noHash)) return;
      const key = `${noHash}|${opts.source || ""}`;
      if (seen.has(noHash) && !opts.headers) return;
      if (seen.has(key)) return;
      seen.add(noHash);
      seen.add(key);
      list.push({
        url: noHash,
        priority: opts.priority ?? 50,
        source: opts.source || "direct",
        headers: opts.headers || null,
        referrer: opts.referrer || originalURL || "",
        isPublisherDirect: Boolean(opts.isPublisherDirect),
      });
    };

    // 1) Wiley official TDM API (zero Cloudflare, uses campus IP + free personal token)
    if (doi && wileyToken && (publisher === "Wiley" || WILEY_DOI_PREFIX_RE.test(doi))) {
      add(`https://api.wiley.com/onlinelibrary/tdm/v1/articles/${encodeURIComponent(doi)}`, {
        priority: 100,
        source: "wiley-tdm",
        headers: {
          "Wiley-TDM-Client-Token": wileyToken,
          Accept: "application/pdf",
        },
      });
    }

    // 2) arXiv direct PDF (zero Cloudflare)
    const arxivID = extractArxivID(doi, originalURL);
    if (arxivID) {
      add(`https://arxiv.org/pdf/${arxivID}.pdf`, {
        priority: 95,
        source: "arxiv",
      });
    }

    // 3) Parallel metadata lookup: EuropePMC + OpenAlex + Unpaywall (only when user email is configured)
    if (doi && !doi.startsWith("10.9999/") && !arxivID) {
      const encDoi = encodeURIComponent(doi);
      const unpaywallEmail = getUnpaywallEmail();
      const [epmc, work, upw] = await Promise.all([
        httpJSONQuiet(
          `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`DOI:"${doi}"`)}&format=json&resultType=core&pageSize=3`,
          7000
        ),
        httpJSONQuiet(
          `https://api.openalex.org/works/https://doi.org/${encDoi}?select=id,doi,open_access,best_oa_location,locations`,
          7000
        ),
        unpaywallEmail
          ? httpJSONQuiet(`https://api.unpaywall.org/v2/${encDoi}?email=${encodeURIComponent(unpaywallEmail)}`, 7000)
          : Promise.resolve(null),
      ]);

      // EuropePMC / PMC OA (require exact DOI match to avoid attaching an unrelated paper)
      if (Array.isArray(epmc?.resultList?.result)) {
        const rows = epmc.resultList.result;
        const match = rows.find((r) => normalizeDOI(r?.doi) === normalizeDOI(doi));
        if (match?.pmcid && (match.isOpenAccess === "Y" || match.inPMC === "Y")) {
          add(`https://europepmc.org/backend/ptpmcrender.fcgi?accid=${encodeURIComponent(match.pmcid)}&blobtype=pdf`, {
            priority: 92,
            source: "europepmc-pdf",
          });
        }
        const ftUrls = match?.fullTextUrlList?.fullTextUrl || [];
        for (const u of ftUrls) {
          if (String(u?.documentStyle || "").toLowerCase() === "pdf" && u?.url) {
            add(u.url, {
              priority: isOpenRepoURL(u.url) ? 90 : 68,
              source: "europepmc-link",
              isPublisherDirect: !isOpenRepoURL(u.url),
            });
          }
        }
      }

      // OpenAlex OA locations (repositories prioritized above Cloudflare publisher URLs)
      if (work && !doiMismatch(work.doi, doi)) {
        const locs = [];
        if (work.best_oa_location) locs.push(work.best_oa_location);
        if (Array.isArray(work.locations)) locs.push(...work.locations);
        for (const loc of locs) {
          const pdfUrl = loc?.pdf_url;
          if (!pdfUrl) continue;
          const repo = loc?.source?.type === "repository" || isOpenRepoURL(pdfUrl);
          add(pdfUrl, {
            priority: repo ? 86 : 66,
            source: repo ? "openalex-repo" : "openalex-pub",
            isPublisherDirect: !repo,
          });
        }
        if (work?.open_access?.oa_url && /\.pdf(?:[?#]|$)|\/pdf(?:direct)?\//i.test(work.open_access.oa_url)) {
          const repo = isOpenRepoURL(work.open_access.oa_url);
          add(work.open_access.oa_url, {
            priority: repo ? 85 : 64,
            source: "openalex-oa",
            isPublisherDirect: !repo,
          });
        }
      }

      // Unpaywall OA locations
      if (upw && !doiMismatch(upw.doi, doi)) {
        const locs = [];
        if (upw.best_oa_location) locs.push(upw.best_oa_location);
        if (Array.isArray(upw.oa_locations)) locs.push(...upw.oa_locations);
        for (const loc of locs) {
          const pdfUrl = loc?.url_for_pdf;
          if (!pdfUrl) continue;
          const repo = loc?.host_type === "repository" || isOpenRepoURL(pdfUrl);
          add(pdfUrl, {
            priority: repo ? 87 : 67,
            source: repo ? "unpaywall-repo" : "unpaywall-pub",
            isPublisherDirect: !repo,
          });
        }
      }

      // Semantic Scholar OA fallback only if no zero-Cloudflare repository hit yet
      if (!list.some((c) => c.priority >= 85)) {
        const s2 = await httpJSONQuiet(
          `https://api.semanticscholar.org/graph/v1/paper/DOI:${encDoi}?fields=openAccessPdf`,
          6000
        );
        const s2Pdf = s2?.openAccessPdf?.url;
        if (s2Pdf) {
          const repo = isOpenRepoURL(s2Pdf);
          add(s2Pdf, {
            priority: repo ? 84 : 62,
            source: "semanticscholar",
            isPublisherDirect: !repo,
          });
        }
      }
    }

    // 4) Deterministic publisher direct PDF endpoints
    if (doi && !doi.startsWith("10.9999/")) {
      if (publisher === "Wiley" || WILEY_DOI_PREFIX_RE.test(doi)) {
        add(`https://onlinelibrary.wiley.com/doi/pdfdirect/${doi}`, {
          priority: 60,
          source: "wiley-direct",
          isPublisherDirect: true,
        });
      } else if (publisher === "ChemRxiv") {
        add(`https://chemrxiv.org/doi/pdf/${doi}`, {
          priority: 60,
          source: "chemrxiv-direct",
          isPublisherDirect: true,
        });
      } else if (publisher === "Nature/Springer") {
        const artMatch = (originalURL || "").match(/(https?:\/\/(?:www\.)?nature\.com\/articles\/[A-Za-z0-9._-]+)/i);
        if (artMatch?.[1]) {
          add(`${artMatch[1]}.pdf`, { priority: 82, source: "nature-direct" });
        } else if (/^10\.1038\//i.test(doi)) {
          const suffix = doi.replace(/^10\.1038\//i, "");
          add(`https://www.nature.com/articles/${suffix}.pdf`, { priority: 80, source: "nature-doi" });
        } else if (/^10\.(?:1007|1186)\//i.test(doi) || /link\.springer\.com/i.test(originalURL)) {
          add(`https://link.springer.com/content/pdf/${doi}.pdf`, { priority: 82, source: "springer-direct" });
        }
      } else if (publisher === "Science/AAAS") {
        add(`https://www.science.org/doi/pdf/${doi}?download=true`, {
          priority: 60,
          source: "science-direct",
          isPublisherDirect: true,
        });
      } else if (publisher === "ACS") {
        add(`https://pubs.acs.org/doi/pdf/${doi}`, {
          priority: 58,
          source: "acs-direct",
          isPublisherDirect: true,
        });
      } else if (publisher === "bioRxiv/medRxiv" && originalURL) {
        const cleanBase = originalURL.replace(/[?#].*$/, "").replace(/\.full(?:\.pdf)?$/i, "").replace(/\/+$/, "");
        if (/biorxiv\.org|medrxiv\.org/i.test(cleanBase)) {
          add(`${cleanBase}.full.pdf`, { priority: 84, source: "biorxiv-direct" });
        }
      }
    }

    list.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    return list;
  }

  function extractFulltextURLsFromHTML(doc, rawHTML, baseURL, publisher, doi, domLinks = []) {
    const found = [];
    const seen = new Set();
    const push = (rawURL, priority = 60, source = "dom") => {
      let u = cleanURL(rawURL, baseURL);
      if (!u) return;
      u = u.replace(/#.*$/, "");
      if (SI_URL_RE.test(u) || NON_DOC_EXT_RE.test(u)) return;
      // Rewrite Wiley /doi/epdf/ viewer links to direct /doi/pdfdirect/ download links
      if (/wiley\.com\/doi\/epdf\//i.test(u)) {
        u = u.replace(/\/doi\/epdf\//i, "/doi/pdfdirect/");
      }
      if (seen.has(u)) return;
      seen.add(u);
      found.push({ url: u, priority, source, referrer: baseURL });
    };

    if (doc) {
      for (const meta of doc.querySelectorAll('meta[name="citation_pdf_url"], meta[name="wkhealth_pdf_url"]')) {
        const c = meta.getAttribute("content");
        if (c) push(c, 98, "meta-citation-pdf");
      }
      for (const lnk of doc.querySelectorAll('link[rel="alternate"][type="application/pdf"]')) {
        const h = lnk.getAttribute("href");
        if (h) push(h, 95, "link-alternate-pdf");
      }
      const selectors = [
        'a[href*="/doi/pdfdirect/"]',
        'a[href*="/doi/pdf/"]',
        'a[href*="/doi/epdf/"]',
        'a[href*="/content/pdf/"]',
        'a[href*="/articlepdf/"]',
        'a[href*="/pdfft"]',
        'a[data-test="pdf-link"]',
        'a[title*="Download PDF" i]',
        'a[aria-label*="Download PDF" i]',
        'a[href$=".pdf"]',
      ];
      for (const sel of selectors) {
        let nodes = [];
        try {
          nodes = doc.querySelectorAll(sel);
        } catch (_) {
          continue;
        }
        for (const n of nodes) {
          const href = n.getAttribute("href") || n.href || "";
          const ctx = extractNodeContext(n);
          if (SI_TEXT_RE.test(ctx) || SI_URL_RE.test(href)) continue;
          push(href, 85, `sel:${sel}`);
        }
      }
    }

    for (const item of domLinks || []) {
      const u = item.url || "";
      const ctx = `${item.label || ""} ${item.context || ""}`;
      if (SI_TEXT_RE.test(ctx) || SI_URL_RE.test(u)) continue;
      if (
        /\/doi\/pdfdirect\/|\/doi\/pdf\/|\/doi\/epdf\/|\/pdfft\b|\/articlepdf\/|\/content\/pdf\/|\.pdf(?:[?#]|$)/i.test(u) ||
        /\b(?:download\s+pdf|full[\s-]*text\s+pdf|view\s+pdf)\b/i.test(ctx)
      ) {
        push(u, 80, "live-dom-ft");
      }
    }

    if (rawHTML) {
      const norm = normalizeEscapes(stripLargeDataURIs(rawHTML));
      const pats = [
        /citation_pdf_url["']\s+content=["']([^"']+)["']/gi,
        /https?:\/\/[^\s"'<>()]{1,350}?(?:\/doi\/pdfdirect\/[^\s"'<>()]{3,160}|\/doi\/pdf\/[^\s"'<>()]{3,160}|\/articlepdf\/[^\s"'<>()]{3,160}|\/content\/pdf\/10\.[^\s"'<>()]{3,160}\.pdf)/gi,
      ];
      for (const pat of pats) {
        let m;
        while ((m = pat.exec(norm))) {
          push(m[1] || m[0], 72, "raw-html-ft");
        }
      }
    }

    if (doi) {
      if (publisher === "Wiley" || WILEY_DOI_PREFIX_RE.test(doi)) {
        push(`https://onlinelibrary.wiley.com/doi/pdfdirect/${doi}`, 75, "wiley-constructed-ft");
      } else if (publisher === "ChemRxiv") {
        push(`https://chemrxiv.org/doi/pdf/${doi}`, 75, "chemrxiv-constructed-ft");
      }
    }

    found.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    return found;
  }

  function scanArticle(doc, html, base, collector, parentItem, publisher, doi, domLinks = []) {
    scanDocumentAndLinks(doc, html, base, collector, domLinks);
    if (publisher === "Wiley") addWileyConstructedLinks(html, base, doi, collector);
    if (publisher === "Elsevier") addElsevierConstructedLinks(html, parentItem, base, collector, doc);
  }

  return {
    PLAIN_UA_HOSTS, SI_TEXT_RE, SI_URL_RE, extractNodeContext, getPII, detectPublisher, buildArticleURLs,
    createCollector, scanDocumentAndLinks, scanArticle, addWileyConstructedLinks, addElsevierConstructedLinks,
    expandFigshareURL, figshareSearchByDOIOrTitle, similarEnough, addEuropePMCSupplements, prepareCandidates,
    extractArxivID, collectFulltextCandidates, extractFulltextURLsFromHTML,
  };
}
