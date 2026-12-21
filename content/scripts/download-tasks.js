// One batch at a time. Only hand the view display fields, never requests or auth callbacks.
function createDownloadTasks({ engine, processMain, processSI, closeAuth, update }) {
  const retryable = new Set(["error", "none", "cancelled", "skipped_batch", "stop_batch", "needs_auth", "partial"]);
  let current = null;
  let last = null;

  function refresh(batch) {
    if (batch.silent || engine.stopped) return;
    last = {
      rows: batch.rows,
      active: batch.active,
      running: current === batch,
      stopping: batch.stop,
      skipping: batch.skip,
    };
    update(last);
  }

  function interrupt(stop) {
    if (!current || current.stop) return;
    current.stop = stop;
    current.skip = true;
    engine.interrupt();
    closeAuth();
    refresh(current);
  }

  async function run(requests, options = {}) {
    if (current || engine.stopped) return { ok: false, busy: true };
    const seen = new Set();
    const jobs = requests.filter(({ item, kind }) => {
      if (!item?.isRegularItem?.() || item.deleted) return false;
      const key = item.id + "/" + kind;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!jobs.length) return { ok: false, error: "no-targets", results: [] };

    // Retrying one row must leave all other rows (including other failures) available.
    const display = options.retry && last ? last.rows : [];
    const indices = new Map(display.map((row, index) => [row.itemID + "/" + row.kind, index]));
    const positions = jobs.map(({ item, kind }) => {
      const index = indices.get(item.id + "/" + kind) ?? display.length;
      display[index] = {
        itemID: item.id, kind, title: item.getField("title") || "未命名文献",
        status: "queued", count: display[index]?.count || 0,
      };
      return index;
    });
    const rows = positions.map(index => display[index]);
    const previousCounts = rows.map(row => row.count);
    const results = new Array(jobs.length);
    const auth = [];
    const batch = { rows: display, active: -1, silent: options.silent, stop: false, skip: false };
    current = batch;
    let autoDownloaded = 0;
    let authDownloaded = 0;

    function record(index, result) {
      const row = rows[index];
      const { item, kind } = jobs[index];
      results[index] = { itemID: item.id, key: item.key, title: row.title, kind, downloaded: 0, ...result };
      row.status = result.status;
      row.count = previousCounts[index] + (result.downloaded || 0);
      row.message = result.message || result.filename || "";
      row.retry = retryable.has(row.status);
    }

    async function perform(index, authenticate, position) {
      const { kind, item } = jobs[index];
      const row = rows[index];
      batch.active = positions[index];
      batch.skip = false;
      row.status = authenticate ? "auth" : "working";
      row.retry = false;
      refresh(batch);
      let result;
      try {
        if (item.deleted) throw new Error("条目已删除");
        const process = kind === "main" ? processMain : processSI;
        result = authenticate
          ? await authenticate(position, auth.length)
          : await process(item, { ...options, deferAuth: true });
      } catch (err) {
        result = { status: "error", downloaded: results[index]?.downloaded || 0, message: String(err?.message || err) };
      } finally {
        engine.resume();
      }
      if (result.stopBatch) batch.stop = true;
      const { authenticate: next, ...data } = result;
      const added = data.downloaded || 0;
      if (authenticate) authDownloaded += Math.max(0, added - (results[index]?.downloaded || 0));
      else autoDownloaded += added;
      if (batch.skip && !added) {
        record(index, { status: "cancelled", message: batch.stop ? "已停止" : "已跳过" });
      } else {
        if (next && !batch.skip && !batch.stop && options.allowInteractive !== false) {
          auth.push({ index, next, probe: data });
        }
        record(index, data);
      }
    }

    try {
      for (let i = 0; i < jobs.length && !batch.stop && !engine.stopped; i++) await perform(i);
      for (let i = 0; i < auth.length && !batch.stop && !engine.stopped; i++) {
        await perform(auth[i].index, auth[i].next, i + 1);
      }
      for (let i = 0; i < jobs.length; i++) {
        if (!results[i] || ((batch.stop || engine.stopped) && rows[i].status === "needs_auth")) {
          record(i, { status: "skipped_batch", downloaded: results[i]?.downloaded || 0, message: "已停止，可重试" });
        }
      }
      const pending = new Map(auth.map(entry => [entry.index, entry.probe]));
      const needsAuth = [];
      results.forEach((result, i) => {
        const probe = pending.get(i) || result;
        if (result.status !== "needs_auth" && !(pending.has(i) && rows[i].retry)) return;
        const { itemID, key, publisher, doi, title, authURL } = probe;
        needsAuth.push({ itemID, key, publisher, doi, title, authURL });
      });
      return {
        ok: true, total: jobs.length, results, autoDownloaded, authDownloaded,
        totalDownloaded: autoDownloaded + authDownloaded,
        alreadyExists: results.filter(r => r.status === "exists" || r.status === "skipped").length,
        needsAuthCount: needsAuth.length, needsAuth, stopped: batch.stop || engine.stopped,
        summaries: results.map(r => r.message).filter(Boolean),
      };
    } finally {
      current = null;
      batch.active = -1;
      batch.skip = false;
      refresh(batch);
    }
  }

  return {
    run, get running() { return !!current; }, get last() { return last; },
    skip: () => interrupt(false), stop: () => interrupt(true),
  };
}
