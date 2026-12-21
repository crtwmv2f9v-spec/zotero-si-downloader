import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { loadPlugin, makeItem } from "./helpers.mjs";

const context = {};
vm.runInNewContext(fs.readFileSync(new URL("../content/scripts/download-tasks.js", import.meta.url), "utf8"), context);

function job(id, kind = "main") {
  const item = { ...makeItem({ title: "Test " + id, url: "https://example.org/" + id }),
    id, key: String(id), isRegularItem: () => true };
  return { item, kind };
}

function queue(processMain, processSI = processMain) {
  const engine = {
    interrupt() { this.cancelled = true; },
    resume() { this.cancelled = false; },
  };
  return context.createDownloadTasks({ engine, processMain, processSI, closeAuth() {}, update() {} });
}

test("mixed batches defer auth, keep item order and count previously saved SI once", async () => {
  const calls = [];
  const tasks = queue(async item => {
    calls.push("main" + item.id);
    if (item.id === 2) return { status: "exists" };
    return { status: "needs_auth", authenticate: async (i, n) => {
      calls.push("auth" + i + "/" + n);
      return { status: "ok", downloaded: 1 };
    } };
  }, async item => {
    calls.push("si" + item.id);
    return { status: "needs_auth", downloaded: 2, authenticate: async (i, n) => {
      calls.push("auth" + i + "/" + n);
      return { status: "ok", downloaded: 3 };
    } };
  });
  const result = await tasks.run([job(1), job(1, "si"), job(2), job(1)]);
  assert.deepEqual(calls, ["main1", "si1", "main2", "auth1/2", "auth2/2"]);
  assert.deepEqual(Array.from(result.results, r => r.status), ["ok", "ok", "exists"]);
  assert.equal(result.totalDownloaded, 4);
  assert.equal(result.authDownloaded, 2);
  assert.equal(result.alreadyExists, 1);
  assert.equal(result.total, 3);
  assert.equal(tasks.last.running, false);
  assert.ok(tasks.last.rows.every(row => !row.retry && !row.authenticate));
});

test("one exception does not block other items, and a single retry retains other rows", async () => {
  let first = true;
  const tasks = queue(async item => {
    if (item.id === 2) return { status: "none" };
    if (first) throw new Error("test failure");
    return { status: "ok", downloaded: 1 };
  });
  await tasks.run([job(1), job(2, "si")]);
  assert.equal(tasks.last.rows[0].message, "test failure");
  first = false;
  await tasks.run([job(1)], { retry: true });
  assert.deepEqual(Array.from(tasks.last.rows, r => r.status), ["ok", "none"]);
  assert.equal(tasks.last.rows[1].retry, true);
});

test("skip cancels one task, concurrent runs stay out, stop leaves work retryable", async () => {
  let release;
  const tasks = queue(item => item.id === 1
    ? new Promise(resolve => { release = resolve; })
    : { status: "ok", downloaded: 1 });
  const run = tasks.run([job(1), job(2)]);
  assert.ok((await tasks.run([job(3)])).busy);
  tasks.skip();
  release({ status: "error" });
  assert.deepEqual(Array.from((await run).results, r => r.status), ["cancelled", "ok"]);
  const stopping = tasks.run([job(1), job(2)]);
  tasks.stop();
  release({ status: "error" });
  const report = await stopping;
  assert.ok(report.stopped);
  assert.equal(report.results[1].status, "skipped_batch");
  assert.ok(tasks.last.rows.every(r => r.retry));
  assert.equal((await tasks.run([job(2)])).totalDownloaded, 1);
});

test("silent calls avoid dialogs and leave the visible report alone", async () => {
  const tasks = queue(() => ({ status: "needs_auth", authenticate: assert.fail }));
  const result = await tasks.run([job(1)], { silent: true, allowInteractive: false });
  assert.equal(result.needsAuthCount, 1);
  assert.equal(tasks.last, null);
  assert.equal(result.results[0].authenticate, undefined);
});

test("selection runs both real processors and one auth queue without re-fetching pages", async () => {
  const items = [job(1).item, job(2).item];
  const events = [];
  const listeners = new Set();
  const win = { setTimeout, clearTimeout, ZoteroPane: { getSelectedItems: () => items } };
  const plugin = loadPlugin({
    zotero: { getMainWindow: () => win },
    services: { wm: { addListener: l => listeners.add(l), removeListener: l => listeners.delete(l) } },
    classes: { "@mozilla.org/embedcomp/window-watcher;1": { getService: () => ({
      openWindow(_a, _b, _c, _d, session) {
        events.push([session.mode, session.batchIndex, session.batchTotal]);
        if (session.mode === "si") session.stopBatchRequested = true;
        queueMicrotask(session.onDialogClosed);
        return { close() {} };
      },
    }) } },
    request(method, url) {
      events.push(url);
      return { status: 403, responseText: "" };
    },
  });
  const result = await plugin.runBothForSelection(null, { silent: true, authTimeoutMs: 1000 });
  assert.deepEqual(events, ["https://example.org/1", "https://example.org/2", ["fulltext", 1, 4], ["si", 2, 4]]);
  assert.equal(result.stopped, true);
  assert.equal(result.needsAuthCount, 4);
  assert.equal(result.results[2].status, "skipped_batch");
  assert.equal(listeners.size, 0);
  assert.equal(plugin.running, false);
});

test("existing silent API reports pending main PDFs without opening any window", async () => {
  const plugin = loadPlugin({ zotero: { Items: { get: () => [job(1).item] } } });
  const result = await plugin.runFulltextForItemIDs([1]);
  assert.equal(result.needsAuthCount, 1);
  assert.equal(result.needsAuth[0].authURL, "https://example.org/1");
});

test("adding the other kind keeps original file counts and never repeats the first kind", async () => {
  const calls = [];
  const tasks = queue(item => {
    calls.push(["main", item.id]);
    return { status: "ok", downloaded: 1 };
  }, item => {
    calls.push(["si", item.id]);
    return { status: "ok", downloaded: 2 };
  });
  await tasks.run([job(1), job(2)]);
  await tasks.run([job(1, "si"), job(2, "si")], { retry: true });
  assert.deepEqual(calls, [["main", 1], ["main", 2], ["si", 1], ["si", 2]]);
  assert.deepEqual(Array.from(tasks.last.rows, row => row.count), [1, 1, 2, 2]);
});

test("non-interactive SI reports blocked pages separately from pages with no links", async () => {
  for (const [status, expected] of [[403, "needs_auth"], [200, "none"]]) {
    const plugin = loadPlugin({ request: () => ({ status, responseText: "" }) });
    const result = await plugin.runTasks([job(1, "si")], { silent: true, allowInteractive: false });
    assert.equal(result.results[0].status, expected);
    assert.equal(result.needsAuthCount, status === 403 ? 1 : 0);
    assert.equal(result.results[0].authenticate, undefined);
  }
});
