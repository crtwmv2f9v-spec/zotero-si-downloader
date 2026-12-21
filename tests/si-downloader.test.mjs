import assert from "node:assert/strict";
import test from "node:test";
import { loadInternal, makeItem, makeAttachment } from "./helpers.mjs";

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

test("article metadata and an SI link distinguish an embedded widget from a challenge", () => {
  const widget = '<div class="g-recaptcha"></div>';
  const meta = '<meta name="citation_title" content="Catalysis Study">';
  const link = '<a href="/supp/si.pdf">Supporting Information</a>';
  const page = '<html><head>' + meta + '</head><body>' + widget + link + '</body></html>';
  assert.equal(internal.isChallengeText("Catalysis Study", page), false);
  assert.equal(internal.isChallengeText("", meta + widget), true);
  assert.equal(internal.isChallengeText("", widget + link), true);
  assert.equal(internal.isChallengeText("Just a moment...", page), true);
  assert.equal(internal.isChallengeText("", page + "Verify you are human"), true);
});

test("silicon article titles stay eligible as main PDFs, including linked attachments", async () => {
  const main = {
    ...makeAttachment({ title: "Si nanowire photodetectors", filename: "paper.pdf" }),
    isAttachment: () => true, attachmentLinkMode: 2, getFilePathAsync: async () => "/papers/paper.pdf",
  };
  const si = { ...main, ...makeAttachment({ title: "SI", filename: "s1.pdf" }) };
  const io = { exists: async () => true, read: async () => Buffer.from("%PDF-1.7") };
  const plugin = loadInternal({ attachments: [si, main], io });
  const parent = { getAttachments: () => [1, 2] };
  assert.equal((await plugin.hasValidMainPDF(parent)).attachment, main);
  assert.equal((await plugin.locateMainAttachmentDirectory(parent)).anchorAttachment, main);
  const state = await plugin.collectExistingState(parent);
  assert.deepEqual([...state.siFilenames], ["s1.pdf"]);
  assert.equal((await loadInternal({ attachments: [si], io }).hasValidMainPDF(parent)).exists, false);
});

test("Si is case-sensitive in article titles but explicit SI evidence still wins", () => {
  for (const title of ["Si nanowire photodetectors", "Si-based emitters", "Si/C composites"]) {
    assert.equal(internal.isLikelySIChild(makeAttachment({ title })), false, title);
  }
  for (const title of ["SI", "SI — Appendix", "SI for Article", "si.pdf", "ESI", "Supplementary Materials"]) {
    assert.equal(internal.isLikelySIChild(makeAttachment({ title })), true, title);
  }
  assert.ok(internal.isLikelySIChild(makeAttachment({ title: "Si nanowires", filename: "test_si_001.pdf" })));
  assert.ok(internal.isLikelySIChild(makeAttachment({ title: "Attachment", filename: "SI.pdf" })));
});

const doi = "10.1021/example.1";
const title = "Synthesis of GaN nanocrystals";
const fallback = { id: 1, title: "Supporting Information for " + title };
const exact = { id: 2, resource_doi: " https://doi.org/10.1021/EXAMPLE.1 ", title: "Other label" };
const conflict = { id: 3, resource_doi: doi + "0", resource_title: title, title: "Supporting Information" };

async function searchFigshare(results, { articles = [], details = {} } = {}) {
  const plugin = loadInternal({
    async request(method, url, options) {
      let data;
      if (method === "POST") {
        data = results(url.includes("/collections/"), JSON.parse(options.body).search_for);
      } else if (url.includes("/collections/")) {
        data = articles;
      } else {
        const id = url.split("/").pop();
        data = { ...details[id], files: [{ name: "si.pdf", download_url: "https://ndownloader.figshare.com/files/" + id }] };
      }
      return { status: 200, responseText: JSON.stringify(data) };
    },
  });
  const collector = plugin.createCollector("https://acs.figshare.com/");
  await plugin.figshareSearchByDOIOrTitle(doi, title, collector, { count: 0 });
  return Array.from(collector.candidates, c => c.url.split("/").pop());
}

test("Figshare prefers the parent DOI across endpoints and queries, even with a different title", async () => {
  const ids = await searchFigshare((collection, query) =>
    collection ? (query === title ? [exact] : []) : [fallback, conflict], { articles: [{ id: 4 }, conflict] });
  assert.deepEqual(ids, ["4"]);
});

test("Figshare vetoes conflicting parent DOIs in search and article details", async () => {
  const ids = await searchFigshare(collection => collection ? [] : [conflict, exact], { details: { 2: conflict } });
  assert.deepEqual(ids, []);
});

test("Figshare fallback needs a supplemental signal and the whole normalized title", async () => {
  const wrong = { id: 5, title: "Supporting Information", resource_title: "Synthesis of ZnO nanocrystals" };
  const plain = { id: 6, title, url: "https://example.org/abstracts" };
  assert.deepEqual(await searchFigshare(collection => collection ? [] : [wrong, plain, fallback]), ["1"]);
});

test("title fallback retains short scientific terms, numbers and non-Latin text", () => {
  for (const [a, b] of [
    [title, "Synthesis of ZnO nanocrystals"],
    [title, title + " in water"],
    ["Emission at 10 K", "Emission at 20 K"],
    ["α phase of GaN", "β phase of GaN"],
    ["", ""],
  ]) assert.equal(internal.similarEnough(a, b), false, a);
  assert.ok(internal.similarEnough("Supporting Information for " + title, title));
  assert.ok(internal.similarEnough("GaN–based   emitters.", "GaN-based emitters"));
  assert.ok(internal.similarEnough("TiO₂ 薄膜", "TiO2 薄膜"));
});

test("recognize prefixed and suffixed supplements even when imported as Full Text PDF", () => {
  for (const filename of ["SI-2023-Example-Paper.pdf", "SI-Example-2023-Paper.pdf", "example_suppl.pdf"]) {
    assert.equal(internal.isLikelySIChild(makeAttachment({ filename, title: "Full Text PDF" })), true, filename);
  }
  for (const filename of ["Si-2023-Example-Paper.pdf", "Si-based-cells.pdf", "SI-units.pdf"]) {
    assert.equal(internal.isLikelySIChild(makeAttachment({ filename })), false, filename);
  }
});

test("a conflicting DOI on a second search vetoes a previously unlabelled record", async () => {
  const ids = await searchFigshare((collection, query) => {
    if (collection) return [];
    return query === doi ? [fallback] : [{ ...fallback, resource_doi: doi + "0" }];
  });
  assert.deepEqual(ids, []);
});

test("an ACS landing page supports title fallback when the API URL is generic", async () => {
  const article = { id: 7, title, doi: "10.9999/dataset", url_public_html: "https://acs.figshare.com/articles/example/7" };
  assert.deepEqual(await searchFigshare(collection => collection ? [] : [article]), ["7"]);
});

function linkGroup(pairs, heading = "") {
  const parentElement = {
    textContent: [heading, ...pairs.map(([, label]) => label)].join(" "),
    querySelectorAll: () => links,
  };
  const links = pairs.map(([url, textContent]) => ({
    textContent, parentElement,
    getAttribute: key => key === "href" ? url : "",
  }));
  return { querySelectorAll: sel => sel.startsWith("a[href],") || sel === 'a[href$=".pdf"]' ? links : [] };
}

test("adjacent full text and SI links keep their own labels in both directions", () => {
  const base = "https://example.org/article";
  for (const [main, si] of [["Download full text PDF", "paper_si_001.pdf"], ["Download PDF", "file.pdf"]]) {
    const doc = linkGroup([["main.pdf", main], [si, "Supporting Information (PDF)"]]);
    const collector = internal.createCollector(base);
    internal.scanDocumentAndLinks(doc, "", base, collector);
    assert.deepEqual(Array.from(collector.candidates, c => c.url), ["https://example.org/" + si]);
    const full = internal.extractFulltextURLsFromHTML(doc, "", base, "Publisher", "");
    assert.deepEqual(Array.from(full, c => c.url), ["https://example.org/main.pdf"]);
  }
});

test("a single generic PDF in a supporting information block stays out of main candidates", () => {
  const base = "https://example.org/article";
  const doc = linkGroup([["file.pdf", "PDF"]], "Supporting Information");
  const collector = internal.createCollector(base);
  internal.scanDocumentAndLinks(doc, "", base, collector);
  assert.equal(collector.candidates.length, 1);
  assert.equal(internal.extractFulltextURLsFromHTML(doc, "", base, "Publisher", "").length, 0);
});

test("generic links in a multi-file SI section are never offered as the main PDF", () => {
  const base = "https://example.org/article";
  const doc = linkGroup([["one.pdf", "PDF"], ["two.pdf", "PDF"]]);
  for (const node of doc.querySelectorAll("a[href], area[href]")) {
    node.closest = sel => sel.includes(".supplementary-material") ? node.parentElement : null;
  }
  const collector = internal.createCollector(base);
  internal.scanDocumentAndLinks(doc, "", base, collector);
  assert.equal(collector.candidates.length, 2);
  assert.equal(internal.extractFulltextURLsFromHTML(doc, "", base, "Publisher", "").length, 0);
});

test("Nature editorial files stay excluded even when a generic link or raw HTML repeats their URLs", () => {
  const base = "https://www.nature.com/articles/test";
  const url = i => "https://static-content.springer.com/esm/test_MOESM" + i + "_ESM.pdf";
  const doc = linkGroup([
    [url(1), "Supplementary Information"], [url(2), "PDF"], [url(2), "Reporting Summary"],
    [url(3), "Transparent Peer Review File"], [url(4), "Supplementary Note on peer review"],
  ]);
  const collector = internal.createCollector(base);
  const html = [1, 2, 3, 4].map(i => '<a href="' + url(i) + '">PDF</a>').join("");
  internal.scanDocumentAndLinks(doc, html, base, collector, [
    { url: url(5), label: "Peer Review File" }, { url: url(5), label: "PDF" },
  ]);
  assert.deepEqual(Array.from(collector.candidates, c => c.url), [url(1), url(4)]);
});
