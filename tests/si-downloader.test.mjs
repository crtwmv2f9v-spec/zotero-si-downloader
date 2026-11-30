import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function loadInternal() {
  const source = fs.readFileSync(path.join(ROOT, "content/scripts/si-downloader.js"), "utf8");
  const context = {
    Components: { classes: {}, interfaces: {}, results: {} },
    Services: {},
    ChromeUtils: {},
    IOUtils: {},
    PathUtils: {
      join: (...parts) => path.join(...parts),
      parent: (p) => path.dirname(p),
      filename: (p) => path.basename(p),
    },
    Zotero: {
      debug() {},
      logError() {},
      File: {
        getValidFileName(name) {
          return String(name || "")
            .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
            .replace(/[. ]+$/g, "");
        },
      },
      Items: {
        get() {
          return [];
        },
      },
    },
    URL,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Set,
    Map,
    Promise,
    Date,
    Math,
    JSON,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    encodeURIComponent,
    decodeURIComponent,
  };
  vm.runInNewContext(source, context, { filename: "content/scripts/si-downloader.js" });
  return context.Zotero.SIDownloader._internal;
}

function makeItem(fields = {}) {
  return {
    getField(key) {
      return fields[key] || "";
    },
    getAttachments() {
      return [];
    },
  };
}

function makeAttachment({ title = "", url = "", filename = "" } = {}) {
  return {
    getField(key) {
      if (key === "title") return title;
      if (key === "url") return url;
      return "";
    },
    attachmentFilename: filename,
  };
}

const internal = loadInternal();

test("hasPDFMagic detects %PDF- header with optional leading offset", () => {
  assert.equal(internal.hasPDFMagic(Buffer.from("%PDF-1.7\n...")), true);
  assert.equal(internal.hasPDFMagic(Buffer.concat([Buffer.alloc(32, 0x20), Buffer.from("%PDF-1.5")])), true);
  assert.equal(internal.hasPDFMagic(Buffer.from("<!DOCTYPE html><html>")), false);
  assert.equal(internal.hasPDFMagic(Buffer.from("")), false);
});

test("hasWordOrRTFMagic detects DOCX, DOC (OLE2), and RTF headers", () => {
  assert.equal(internal.hasWordOrRTFMagic(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14])), true);
  assert.equal(internal.hasWordOrRTFMagic(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1])), true);
  assert.equal(internal.hasWordOrRTFMagic(Buffer.from("{\\rtf1\\ansi")), true);
  assert.equal(internal.hasWordOrRTFMagic(Buffer.from("%PDF-1.7")), false);
});

test("cleanURL resolves relative URLs, strips escapes, and rejects unsafe schemes", () => {
  assert.equal(
    internal.cleanURL("/doi/suppl/10.1021/jacs.1c00001/suppl_file/ja1c00001_si_001.pdf", "https://pubs.acs.org/doi/10.1021/jacs.1c00001"),
    "https://pubs.acs.org/doi/suppl/10.1021/jacs.1c00001/suppl_file/ja1c00001_si_001.pdf"
  );
  assert.equal(internal.cleanURL("//cdn.example.edu/file.pdf"), "https://cdn.example.edu/file.pdf");
  assert.equal(internal.cleanURL("https:\\/\\/example.org\\/a\\u0026b=1"), "https://example.org/a&b=1");
  assert.equal(internal.cleanURL("#sec3"), "");
  assert.equal(internal.cleanURL("javascript:void(0)"), "");
  assert.equal(internal.cleanURL("mailto:test@example.edu"), "");
});

test("parseFilenameFromDisposition handles RFC 5987, quoted, and plain filenames", () => {
  assert.equal(
    internal.parseFilenameFromDisposition("attachment; filename*=UTF-8''Supporting%20Info%20S1.pdf"),
    "Supporting Info S1.pdf"
  );
  assert.equal(
    internal.parseFilenameFromDisposition('attachment; filename="ja1c00001_si_001.pdf"'),
    "ja1c00001_si_001.pdf"
  );
  assert.equal(internal.parseFilenameFromDisposition("inline; filename=mmc1.pdf; size=1234"), "mmc1.pdf");
  assert.equal(internal.parseFilenameFromDisposition(""), "");
});

test("filenameFromURL and ensurePDFExtension normalize generic and nested names", () => {
  assert.equal(
    internal.filenameFromURL("https://onlinelibrary.wiley.com/action/downloadSupplement?doi=10.1002%2Fadma.202400001&file=adma202400001-sup-0001-SuppMat.pdf"),
    "adma202400001-sup-0001-SuppMat.pdf"
  );
  assert.equal(internal.ensurePDFExtension("Supporting_Information.pdf"), "SI_Supporting_Information.pdf");
  assert.equal(internal.ensurePDFExtension("adma2024-sup-0001.docx"), "adma2024-sup-0001.pdf");
});

test("getDOI, getPII, and extractArxivID parse standard identifiers", () => {
  assert.equal(
    internal.getDOI(makeItem({ DOI: "https://doi.org/10.1021/jacs.4c01234." })),
    "10.1021/jacs.4c01234"
  );
  assert.equal(
    internal.getPII(makeItem({ url: "https://www.sciencedirect.com/science/article/pii/S0092867423001234" })),
    "S0092867423001234"
  );
  assert.equal(internal.extractArxivID("10.48550/arXiv.2401.12345v2", ""), "2401.12345v2");
  assert.equal(internal.extractArxivID("", "https://arxiv.org/abs/2312.00001"), "2312.00001");
});

test("detectPublisher identifies major scientific publishers", () => {
  assert.equal(internal.detectPublisher(makeItem(), "10.1021/jacs.4c01234", ""), "ACS");
  assert.equal(internal.detectPublisher(makeItem(), "10.1002/adma.202400001", ""), "Wiley");
  assert.equal(internal.detectPublisher(makeItem(), "10.1038/s41586-024-00001-1", ""), "Nature/Springer");
  assert.equal(internal.detectPublisher(makeItem(), "10.1016/j.joule.2024.01.001", ""), "Elsevier");
  assert.equal(internal.detectPublisher(makeItem(), "10.1126/science.abc1234", ""), "Science/AAAS");
  assert.equal(internal.detectPublisher(makeItem(), "10.1039/D4EE00001A", ""), "RSC");
  assert.equal(internal.detectPublisher(makeItem(), "10.1103/PhysRevB.109.014501", ""), "APS");
  assert.equal(internal.detectPublisher(makeItem(), "10.48550/arXiv.2401.00001", ""), "arXiv");
});

test("buildArticleURLs constructs publisher-specific article and SI URLs", () => {
  const acs = Array.from(internal.buildArticleURLs(makeItem(), "ACS", "10.1021/jacs.4c01234", ""));
  assert.deepEqual(acs, [
    "https://pubs.acs.org/doi/10.1021/jacs.4c01234",
    "https://pubs.acs.org/doi/suppl/10.1021/jacs.4c01234",
    "https://doi.org/10.1021/jacs.4c01234",
  ]);

  const wileyAdv = Array.from(
    internal.buildArticleURLs(
      makeItem(),
      "Wiley",
      "10.1002/adma.202400001",
      "https://advanced.onlinelibrary.wiley.com/doi/10.1002/adma.202400001"
    )
  );
  assert.equal(wileyAdv[0], "https://advanced.onlinelibrary.wiley.com/doi/10.1002/adma.202400001");
  assert.ok(wileyAdv.includes("https://advanced.onlinelibrary.wiley.com/doi/full/10.1002/adma.202400001"));

  const localOnly = Array.from(
    internal.buildArticleURLs(makeItem(), "ACS", "10.1021/jacs.4c01234", "http://127.0.0.1:8080/mock")
  );
  assert.deepEqual(localOnly, ["http://127.0.0.1:8080/mock"]);
});

test("addWileyConstructedLinks extracts PDF supplements and skips redundant Word when PDF exists", () => {
  const collector = internal.createCollector("https://onlinelibrary.wiley.com/doi/10.1002/adma.202400001");
  const syntheticHtml = `
    <div class="support-info">
      <span>adma202400001-sup-0001-SuppMat.pdf</span>
      <span>adma202400001-sup-0001-SuppMat.docx</span>
    </div>
  `;
  internal.addWileyConstructedLinks(
    syntheticHtml,
    "https://onlinelibrary.wiley.com/doi/10.1002/adma.202400001",
    "10.1002/adma.202400001",
    collector
  );
  assert.equal(collector.candidates.length, 1);
  assert.equal(collector.candidates[0].filename, "adma202400001-sup-0001-SuppMat.pdf");
});

test("addElsevierConstructedLinks infers mmc PDF and Word CDN URLs from synthetic text", () => {
  const baseURL = "https://www.sciencedirect.com/science/article/pii/S0092867423001234";
  const item = makeItem({ url: baseURL });

  const pdfCollector = internal.createCollector(baseURL);
  internal.addElsevierConstructedLinks(
    "<section><p>Download Acrobat PDF file (2MB) — Multimedia component 1</p></section>",
    item,
    baseURL,
    pdfCollector,
    null
  );
  assert.ok(
    Array.from(pdfCollector.candidates)
      .map((c) => c.url)
      .includes("https://ars.els-cdn.com/content/image/1-s2.0-S0092867423001234-mmc1.pdf")
  );

  const wordCollector = internal.createCollector(baseURL);
  internal.addElsevierConstructedLinks(
    "<section><p>Multimedia component 2: Download Word document</p></section>",
    item,
    baseURL,
    wordCollector,
    null
  );
  assert.ok(
    Array.from(wordCollector.candidates)
      .map((c) => c.url)
      .includes("https://ars.els-cdn.com/content/image/1-s2.0-S0092867423001234-mmc2.docx")
  );
});

test("prepareCandidates sorts PDF before Word, drops same-stem Word duplicate, and rejects non-doc extensions", () => {
  const collector = internal.createCollector("https://example.org/article/1");
  collector.add("https://example.org/supp/data_s1.xlsx", { context: "Supplementary data", force: true });
  collector.add("https://example.org/supp/file_s1.docx", { context: "Supporting Information", force: true });
  collector.add("https://example.org/supp/file_s1.pdf", { context: "Supporting Information", force: true });
  collector.add("https://example.org/supp/file_s2.docx", { context: "Supporting Information", force: true });
  collector.add("https://example.org/supp/all_si.zip", { context: "Supporting Information archive", force: true });

  const { pdfCandidates, zipCandidates } = internal.prepareCandidates(collector.candidates);
  assert.deepEqual(
    Array.from(pdfCandidates).map((c) => c.filename),
    ["file_s1.pdf", "file_s2.docx"]
  );
  assert.deepEqual(
    Array.from(zipCandidates).map((c) => c.filename),
    ["all_si.zip"]
  );
});

test("isChallengeText flags Cloudflare challenge but preserves real pages containing SI anchors", () => {
  assert.equal(internal.isChallengeText("Just a moment...", "<div>Checking your browser</div>"), true);
  assert.equal(
    internal.isChallengeText(
      "Article Title",
      '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script><a href="https://static-content.springer.com/esm/art/MediaObjects/123_MOESM1_ESM.pdf">SI</a>'
    ),
    false
  );
});

// ---------------------------------------------------------------------------
// Documented regression cases for upcoming fixes (marked todo until fixed)
// ---------------------------------------------------------------------------

test("isLikelySIChild distinguishes Silicon (Si) paper filenames from real SI attachments", () => {
  assert.equal(
    internal.isLikelySIChild(makeAttachment({ title: "全文", filename: "Li_2023_Si_nanowire.pdf" })),
    false
  );
  assert.equal(
    internal.isLikelySIChild(makeAttachment({ title: "Full Text PDF", filename: "Wang_2024_Si-C_composite.pdf" })),
    false
  );
  assert.equal(
    internal.isLikelySIChild(makeAttachment({ title: "Supporting Information — s1.pdf", filename: "s1.pdf" })),
    true
  );
  assert.equal(
    internal.isLikelySIChild(makeAttachment({ title: "Attachment", filename: "ja1c00001_si_001.pdf" })),
    true
  );
  assert.equal(
    internal.isLikelySIChild(makeAttachment({ title: "Attachment", filename: "1-s2.0-S0092867423001234-mmc1.pdf" })),
    true
  );
});

test("buildArticleURLs maps non-PRL APS journals (e.g., PhysRevB -> prb)", () => {
  const urls = Array.from(internal.buildArticleURLs(makeItem(), "APS", "10.1103/PhysRevB.109.014501", ""));
  assert.ok(urls.includes("https://journals.aps.org/prb/supplemental/10.1103/PhysRevB.109.014501"));
  assert.ok(!urls.some((u) => u.includes("/prl/supplemental/")));
});

test(
  "regression: isChallengeText should not false-positive on normal article HTML embedding recaptcha",
  { todo: "Track for fix/zotero7-compat PR: guard against recaptcha widgets on real article pages" },
  () => {
    const articleHtml =
      '<html><head><meta name="citation_title" content="Catalysis Study"></head><body><div class="g-recaptcha"></div><a href="/supp/si.pdf">Supporting Information</a></body></html>';
    assert.equal(internal.isChallengeText("Catalysis Study", articleHtml), false);
  }
);
