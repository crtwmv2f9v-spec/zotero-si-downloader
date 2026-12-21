import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { loadInternal, makeItem } from "./helpers.mjs";

const parent = { ...makeItem({ url: "https://example.org/article" }), id: 17, libraryID: 1 };
const candidate = { url: "https://example.org/data", filename: "example_si_001.pdf", ext: "pdf" };
const pdf = Buffer.from("%PDF-1.7\nfixture");
const response = (status = 200, body = pdf, mime = "application/pdf") => ({
  status, response: body,
  getResponseHeader: key => key === "Content-Type" ? mime : "",
});
const state = () => ({ hashes: new Set(), filenames: new Set(), siFilenames: new Set(), urls: new Set() });

function setup({ request = () => response(), xhr, write, link, store, libraryType = "user" } = {}) {
  const imports = [], removed = [], writes = [], requests = [];
  const plugin = loadInternal({
    xhr,
    request(method, url, options) {
      requests.push(options);
      return request(method, url, options);
    },
    io: {
      exists: async () => false,
      createUniqueDirectory: async () => "/tmp/fake",
      write: async (file, bytes, options) => {
        writes.push(file);
        await write?.(file, bytes, options);
      },
      remove: async file => removed.push(file),
    },
    zotero: {
      getTempDirectory: () => ({ path: "/tmp" }),
      Libraries: { get: () => ({ libraryType }) },
      Attachments: {
        importFromFile: async opts => {
          imports.push(opts);
          return store ? store(opts) : { id: 19 };
        },
        linkFromFile: link,
      },
    },
  });
  return { plugin, imports, removed, writes, requests };
}

test("both paths decline partial, missing, challenged and non-document responses before writes", async () => {
  for (const [status, body, blocked] of [
    [206, pdf, false], [404, pdf, false], [410, pdf, false],
    [403, pdf, true], [429, pdf, true], [200, "Verify you are human", true], [200, "invalid", false],
  ]) {
    const { plugin, writes } = setup({ request: () => response(status, Buffer.from(body)) });
    for (const run of [plugin.tryDownloadCandidateDirect, plugin.tryDownloadFulltextCandidateDirect]) {
      const result = await run(parent, candidate, state());
      assert.equal(result.status, status);
      assert.equal(result.authBlocked, blocked);
    }
    assert.deepEqual(writes, []);
  }
});

test("network exceptions keep status and authorization information", async () => {
  for (const status of [0, 401, 407, 503]) {
    const { plugin } = setup({ request() { throw Object.assign(new Error("failed"), { responseStatus: status }); } });
    const result = await plugin.tryDownloadCandidateDirect(parent, candidate, state());
    assert.equal(result.networkError, status === 0);
    assert.equal(result.authBlocked, status !== 0);
  }
});

test("main and SI share HTTP but keep titles, timeouts, headers and deduplication separate", async () => {
  const { plugin, requests, imports, removed } = setup();
  const headers = { "Wiley-TDM-Client-Token": "synthetic" };
  const main = await plugin.tryDownloadFulltextCandidateDirect(parent, { ...candidate, headers, source: "wiley-tdm" }, state());
  assert.equal(main.source, "wiley-tdm");
  const existing = state();
  assert.ok((await plugin.tryDownloadCandidateDirect(parent, candidate, existing)).success);
  assert.ok((await plugin.tryDownloadCandidateDirect(parent, candidate, existing)).skipped);
  assert.deepEqual(requests.map(opts => opts.timeout), [30000, 25000]);
  assert.equal(requests[0].headers["Wiley-TDM-Client-Token"], "synthetic");
  assert.equal(requests[1].headers["Wiley-TDM-Client-Token"], undefined);
  assert.deepEqual(imports.map(opts => opts.title), ["全文", "Supporting Information — example_si_001.pdf"]);
  assert.ok(imports.every(opts => opts.parentItemID === 17 && opts.contentType === "application/pdf"));
  assert.equal(removed.length, 2);
});

test("DOCX stays a Word supplement without LibreOffice and is never imported as a main PDF", async () => {
  const { plugin, imports } = setup({
    request: () => response(200, Buffer.from([80, 75, 3, 4, 1]), "application/zip"),
    libraryType: "group",
  });
  const word = { ...candidate, filename: "extra.docx", ext: "docx" };
  const result = await plugin.tryDownloadCandidateDirect(parent, word, state(), { directory: "/papers" });
  assert.equal(result.linked, false);
  assert.equal(result.filename, "extra.docx");
  assert.equal((await plugin.tryDownloadFulltextCandidateDirect(parent, word, state())).success, false);
  assert.equal(imports.length, 1);
  assert.match(imports[0].contentType, /wordprocessingml/);
});

test("a failed SI link removes only the newly created file and leaves deduplication state intact", async () => {
  const { plugin, writes, removed } = setup({
    write(file, bytes, opts) {
      assert.equal(opts.mode, "create");
      if (file.endsWith("001.pdf")) throw new Error("EEXIST");
    },
    link() { throw new Error("link failed"); },
  });
  const existing = state();
  const result = await plugin.tryDownloadCandidateDirect(parent, candidate, existing, { directory: "/papers" });
  assert.equal(result.error, "link failed");
  assert.ok(result.saveError);
  assert.deepEqual(writes, ["/papers/example_si_001.pdf", "/papers/example_si_001 (2).pdf"]);
  assert.deepEqual(removed, [writes[1]]);
  assert.deepEqual(existing, state());
});

test("browser failure retries via HTTP, but failed writes never retry", async () => {
  class XHR {
    open() {}
    setRequestHeader() {}
    send() { Object.assign(this, response()); this.onload(); }
  }
  const browser = { contentWindow: {} };
  const first = setup({ xhr: XHR, store() { throw new Error("failed import"); } });
  const result = await first.plugin.tryDownloadFulltextCandidateDirect(parent, candidate, state(), browser);
  assert.equal(result.saveError, true);
  assert.equal(first.requests.length, 0);
  assert.equal(first.imports.length, 1);
  assert.equal(first.removed.length, 1);

  class Partial extends XHR {
    send() { Object.assign(this, response(206)); this.onload(); }
  }
  const second = setup({ xhr: Partial });
  assert.ok((await second.plugin.tryDownloadCandidateDirect(parent, candidate, state(), null, browser)).success);
  assert.equal(second.requests.length, 1);
  assert.equal(second.imports.length, 1);
});

test("bootstrap loads modules in one scope and shutdown cancels pending requests before late saves", async () => {
  const root = new URL("../", import.meta.url).href;
  let finish, cancelled = 0, calls = 0, writes = 0;
  const Zotero = {
    getMainWindows: () => [],
    logError: assert.fail,
    HTTP: { request(method, url, opts) {
      calls++;
      opts.cancellerReceiver(() => cancelled++);
      return new Promise(resolve => { finish = resolve; });
    } },
  };
  const Components = { interfaces: {}, classes: {
    "@mozilla.org/addons/addon-manager-startup;1": {
      getService: () => ({ registerChrome: () => ({ destruct() {} }) }),
    },
  } };
  const Services = {
    io: { newURI: value => value },
    wm: { getEnumerator: () => [] },
    scriptloader: { loadSubScript(url, ctx) {
      if (!vm.isContext(ctx)) {
        Object.assign(ctx, { Components, Services, Zotero, URL, TextDecoder, IOUtils: { write() { writes++; } } });
        vm.createContext(ctx);
      }
      vm.runInContext(fs.readFileSync(new URL(url), "utf8"), ctx, { filename: url });
    } },
  };
  const sandbox = { Components, Services, Zotero, APP_SHUTDOWN: 99 };
  vm.runInNewContext(fs.readFileSync(new URL("bootstrap.js", root), "utf8"), sandbox);
  await sandbox.startup({ rootURI: root });
  const run = Zotero.SIDownloader._internal.tryDownloadFulltextCandidateDirect;
  const pending = run(parent, candidate, state());
  await sandbox.shutdown({}, 0);
  assert.equal(cancelled, 1);
  assert.equal(Zotero.SIDownloader, undefined);
  finish(response());
  assert.equal((await pending).success, false);
  assert.equal((await run(parent, candidate, state())).success, false);
  assert.equal(calls, 1);
  assert.equal(writes, 0);
});

test("OA discovery excludes conflicting metadata and SI links, retaining the matching article", async () => {
  const doi = "10.1021/test";
  const wrong = "10.1021/another";
  const plugin = loadInternal({
    zotero: { Prefs: { get: () => "fixture@test.invalid" } },
    request(method, url) {
      const data = url.includes("openalex.org")
        ? { doi: "https://doi.org/10.1021/TEST", locations: [
            { pdf_url: "https://example.org/paper.pdf", source: { type: "repository" } },
            { pdf_url: "https://example.org/abc_si_001.pdf" },
          ] }
        : url.includes("unpaywall.org")
          ? { doi: wrong, best_oa_location: { url_for_pdf: "https://example.org/wrong.pdf" } }
          : { resultList: { result: [{ doi: wrong, pmcid: "PMC0000", isOpenAccess: "Y" }] } };
      return { status: 200, responseText: JSON.stringify(data) };
    },
  });
  const results = await plugin.collectFulltextCandidates(parent, "ACS", doi, "");
  assert.deepEqual(Array.from(results, c => c.url), ["https://example.org/paper.pdf", "https://pubs.acs.org/doi/pdf/" + doi]);
});

test("publisher direct links still work when metadata requests fail", async () => {
  const plugin = loadInternal({ request() { throw new Error("offline"); } });
  const items = await plugin.collectFulltextCandidates(parent, "Wiley", "10.1002/test", "", "fixture");
  assert.deepEqual(Array.from(items, c => c.source), ["wiley-tdm", "wiley-direct"]);
  const links = plugin.extractFulltextURLsFromHTML(null, "", "https://onlinelibrary.wiley.com", "Wiley", "", [
    { url: "/doi/epdf/10.1002/test" }, { url: "/doi/suppl/10.1002/test/file.pdf" },
  ]);
  assert.deepEqual(Array.from(links, c => c.url), ["https://onlinelibrary.wiley.com/doi/pdfdirect/10.1002/test"]);
});

test("linked SI tracks the actual collision-free filename and source without importing a copy", async () => {
  const fields = {};
  const { plugin, imports, removed } = setup({
    write(file) {
      if (file.endsWith("001.pdf")) throw new Error("EEXIST");
    },
    link(opts) {
      assert.equal(opts.file, "/papers/example_si_001 (2).pdf");
      assert.equal(opts.parentItemID, parent.id);
      return { id: 37, setField(key, value) { fields[key] = value; }, async saveTx() {} };
    },
  });
  const existing = state();
  const result = await plugin.tryDownloadCandidateDirect(parent, candidate, existing, { directory: "/papers" });
  assert.equal(result.attachmentID, 37);
  assert.equal(result.linked, true);
  assert.equal(fields.url, candidate.url);
  assert.deepEqual([...existing.siFilenames], ["example_si_001 (2).pdf"]);
  assert.deepEqual(removed, []);
  assert.deepEqual(imports, []);
});

test("path lookup failure after import does not turn a completed attachment into a retry", async () => {
  const { plugin, imports } = setup({
    store: () => ({ id: 23, async getFilePathAsync() { throw new Error("path unavailable"); } }),
  });
  const existing = state();
  assert.ok((await plugin.tryDownloadCandidateDirect(parent, candidate, existing)).success);
  assert.ok((await plugin.tryDownloadCandidateDirect(parent, candidate, existing)).skipped);
  assert.equal(imports.length, 1);
});

test("matching the opposite attachment type never satisfies a missing download", async () => {
  const item = { ...parent, getAttachments: () => [77] };
  for (const isSI of [true, false]) {
    const attachment = {
      isAttachment: () => true, getFilePathAsync: async () => "/fixture.pdf", attachmentFilename: "fixture.pdf",
      getField: key => key === "title" ? (isSI ? "Supporting Information" : "Full Text") : "",
    };
    const plugin = loadInternal({
      attachments: [attachment], request: () => response(),
      io: { exists: async () => true, read: async () => pdf },
      zotero: { getMainWindow: () => ({ crypto: globalThis.crypto }) },
    });
    const existing = await plugin.collectExistingState(item);
    const si = await plugin.tryDownloadCandidateDirect(item, candidate, existing);
    const main = await plugin.tryDownloadFulltextCandidateDirect(item, { url: "https://example.org/main.pdf" }, existing);
    assert.equal((isSI ? si : main).skipped, true);
    const opposite = isSI ? main : si;
    assert.equal(opposite.wrongKind, true);
    assert.equal(opposite.skipped, undefined);
  }
});
