// HTML in a shadow root keeps Zotero's XUL theme and the panel's styles separate.
function createTaskPanel(doc, actions) {
  const labels = {
    queued: "等待中", working: "进行中", needs_auth: "待认证", auth: "认证中",
    ok: "已下载", exists: "已有", skipped: "已有", partial: "部分完成",
    error: "失败", none: "未找到", cancelled: "已跳过", stop_batch: "已停止", skipped_batch: "未处理",
  };
  function element(parent, tag, cls, text) {
    const node = doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    parent.appendChild(node);
    return node;
  }
  function button(parent, label, click, cls = "") {
    const node = element(parent, "button", cls, label);
    node.type = "button";
    node.addEventListener("click", click);
    return node;
  }

  const host = element(doc.documentElement, "div");
  host.id = "si-download-tasks";
  const root = host.attachShadow({ mode: "open" });
  const style = element(root, "style");
  style.textContent = taskPanelStyle();
  const panel = element(root, "section");
  panel.setAttribute("aria-label", "下载任务");
  const header = element(panel, "header");
  const toggle = button(header, "", () => collapse(!collapsed), "heading");
  element(toggle, "span", "icon", "↓");
  const heading = element(toggle, "strong", "", "下载任务");
  const numbers = element(toggle, "span", "numbers");
  const fold = element(toggle, "span", "fold");
  const close = button(header, "×", () => { host.hidden = true; }, "close");
  const track = element(panel, "div", "track");
  const bar = element(track, "div", "bar");
  const body = element(panel, "div");
  const summary = element(body, "div", "summary");
  summary.setAttribute("role", "status");
  const tabs = element(body, "nav");
  const filters = ["全部", "正文", "SI", "待处理"].map((name, i) =>
    button(tabs, name, () => { filter = i; render(); }));
  const list = element(body, "div", "list");
  const empty = element(body, "div", "empty");
  const footer = element(body, "footer");
  const start = button(footer, "下载所选正文和 SI", () => {
    const kind = otherKind();
    if (!kind) return actions.start();
    filter = 0;
    actions.retry(model.rows.map(row => ({ itemID: row.itemID, kind })));
  }, "primary");
  const skip = button(footer, "跳过当前", actions.skip);
  const stop = button(footer, "停止全部", actions.stop, "danger");
  const retry = button(footer, "重试未完成", () => actions.retry(model.rows.filter(r => r.retry)), "primary");
  const done = button(footer, "完成", () => { host.hidden = true; });

  const focus = button(footer, "前往认证", actions.focusAuth, "primary");

  function otherKind() {
    const kind = model.rows[0]?.kind;
    if (!kind || !model.rows.every(row => row.kind === kind)) return null;
    return kind === "main" ? "si" : "main";
  }

  let collapsed = false;
  let filter = 0;
  let model;
  let entries = [];
  let frame;
  function collapse(value) {
    collapsed = value;
    panel.classList.toggle("compact", value);
    body.hidden = value;
    fold.textContent = value ? "⌃" : "−";
    toggle.title = value ? "展开下载任务" : "收起下载任务";
    toggle.setAttribute("aria-expanded", String(!value));
  }

  function makeRow(row) {
    const line = element(list, "div", "row");
    element(line, "span", "type " + row.kind, row.kind === "main" ? "正文" : "SI");
    const title = button(line, row.title, () => { detail.hidden = !detail.hidden; }, "title");
    title.title = row.title;
    const status = element(line, "span", "status");
    const again = button(line, "重试", () => actions.retry([{ itemID: row.itemID, kind: row.kind }]), "again");
    const detail = element(line, "div", "detail");
    detail.hidden = true;
    return { line, title, status, again, detail };
  }

  function render() {
    const { rows, running, active, stopping, skipping } = model;
    const pending = rows.filter(r => r.retry).length;
    const waiting = rows.filter(r => r.status === "needs_auth").length;
    const completed = rows.filter(r => !["working", "queued", "auth", "skipped_batch"].includes(r.status) &&
      (!running || r.status !== "needs_auth")).length;
    const files = rows.reduce((n, r) => n + (r.count || 0), 0);
    const existing = rows.filter(r => r.status === "exists" || r.status === "skipped").length;
    const current = rows[active];
    if (running) {
      heading.textContent = stopping ? "正在停止" : skipping ? "正在跳过" :
        current?.status === "auth" ? "等待认证" : "正在下载";
    } else {
      heading.textContent = stopping ? "已停止" : pending ? "下载结束" : rows.length ? "已完成" : "下载任务";
    }
    close.title = running ? "隐藏面板，下载会继续" : "隐藏面板";
    close.setAttribute("aria-label", close.title);
    numbers.textContent = rows.length ? completed + " / " + rows.length : "";
    bar.style.width = (rows.length ? 100 * completed / rows.length : 0) + "%";
    summary.textContent = rows.length
      ? "新增 " + files + " 个文件　已有 " + existing + " 项　" +
        (running ? "待认证 " + waiting : "待处理 " + pending) + " 项"
      : "选中文献后，可以同时下载正文和补充材料。";
    filters[3].textContent = "待处理 " + pending;
    filters.forEach((node, i) => node.setAttribute("aria-pressed", String(i === filter)));
    tabs.hidden = !rows.length;
    track.hidden = !rows.length;
    const other = otherKind();
    start.hidden = running || (!other && !!pending);
    start.textContent = other ? "同批下载" + (other === "si" ? " SI" : "正文") : "下载所选正文和 SI";
    start.classList.toggle("primary", !pending);
    focus.hidden = !running || current?.status !== "auth" || skipping || stopping;
    skip.hidden = stop.hidden = !running;
    stop.disabled = stopping;
    skip.disabled = skipping || stopping;
    retry.hidden = running || !pending;
    done.hidden = running || !rows.length;
    let shown = 0;
    for (const [i, row] of rows.entries()) {
      const entry = entries[i] ||= makeRow(row);
      const visible = !filter || (filter === 1 && row.kind === "main") ||
        (filter === 2 && row.kind === "si") || (filter === 3 && row.retry);
      if (entry.line.hidden === visible) entry.line.hidden = !visible;
      if (!visible) continue;
      shown++;
      const stamp = [row.status, row.count, row.message, row.title, running].join("|");
      if (entry.stamp === stamp) continue;
      entry.stamp = stamp;
      entry.title.textContent = entry.title.title = row.title;
      entry.line.classList.toggle("active", active === i);
      entry.status.className = "status " + row.status;
      entry.status.textContent = (labels[row.status] || row.status) + (row.count > 1 ? " ×" + row.count : "");
      entry.again.hidden = !row.retry || running;
      entry.detail.textContent = row.title + (row.message ? "\n" + row.message : "");
    }
    list.hidden = !shown;
    empty.hidden = !!shown || !rows.length;
    empty.textContent = filter === 3 ? "没有待处理的任务" : "这个分类还没有任务";
    if (current && !host.hidden && !collapsed && !entries[active].line.hidden && list.matches(":not(:hover):not(:focus-within)")) {
      const line = entries[active].line;
      if (line.offsetTop < list.scrollTop || line.offsetTop + line.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = line.offsetTop - 2 * line.offsetHeight;
      }
    }
  }

  function update(next) {
    if (model?.rows !== next.rows) {
      entries = [];
      list.replaceChildren();
      filter = 0;
    }
    model = next;
    if (!frame) frame = doc.defaultView.requestAnimationFrame(() => {
      frame = null;
      render();
    });
  }

  return {
    doc, update,
    show(next) {
      host.hidden = false;
      collapse(false);
      update(next || { rows: [], active: -1, running: false });
    },
    remove() {
      if (frame) doc.defaultView.cancelAnimationFrame(frame);
      host.remove();
    },
  };
}

function taskPanelStyle() {
  return `
    :host {
      all: initial; display: block; position: fixed; z-index: 2147483600;
      right: 18px; bottom: 20px; color-scheme: light dark;
      font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --bg: #fff; --text: #212938; --muted: #616d80; --line: #e6e9ed; --soft: #f4f6f9;
      --blue: #235bbd; --blue-bg: #edf3ff; --green: #147058; --green-bg: #e7f6ef; --red: #b23630;
      color: var(--text);
    }
    @media (prefers-color-scheme: dark) {
      :host {
        --bg: #25272c; --text: #eef0f5; --muted: #b4bac7; --line: #40434b; --soft: #30333a;
        --blue: #a2c5ff; --blue-bg: #203a60; --green: #83dcb7; --green-bg: #164438; --red: #ff9993;
      }
    }
    :host([hidden]), [hidden] { display: none !important }
    * { box-sizing: border-box }
    section {
      width: min(424px, calc(100vw - 36px)); border: 1px solid var(--line); background: var(--bg);
      border-radius: 14px; overflow: hidden; box-shadow: 0 10px 36px #10172926, 0 2px 5px #10172912;
    }
    .compact { width: min(240px, calc(100vw - 36px)) }
    header, .heading, footer, nav, .row { display: flex; align-items: center; gap: 8px }
    header { padding: 13px 13px 11px 16px }
    button {
      font: inherit; color: inherit; background: transparent; border: none; padding: 0; cursor: pointer;
      border-radius: 6px; white-space: nowrap;
    }
    button:hover { background: var(--soft) }
    button:disabled { opacity: .55; cursor: default }
    button:focus-visible { outline: 2px solid var(--blue); outline-offset: -2px }
    .heading { flex: 1; font-size: 14px; text-align: left }
    .heading:hover, .title:hover { background: none; color: var(--blue) }
    .icon, .close, .fold { text-align: center; width: 25px; line-height: 25px; font-size: 19px }
    .close, .fold, .summary, .numbers, .status, nav, .empty, .detail { color: var(--muted) }
    .icon { background: var(--blue-bg); color: var(--blue); border-radius: 8px; font-weight: 600 }
    .numbers { font-size: 12px; font-variant-numeric: tabular-nums }
    .fold { margin-left: auto }
    .track { height: 3px; background: var(--line) }
    .bar { height: 100%; background: #3977df }
    .summary { padding: 12px 16px; font-size: 12px }
    nav { padding: 0 14px 10px; gap: 4px }
    nav button { padding: 4px 10px; font-size: 12px }
    nav button[aria-pressed=true] { color: var(--blue); background: var(--blue-bg); font-weight: 600 }
    .list { position: relative; overflow: auto; max-height: min(310px, calc(100vh - 240px)); overscroll-behavior: contain }
    .row { flex-wrap: wrap; padding: 12px 16px; border-top: 1px solid var(--line); gap: 8px }
    .row.active { background: var(--soft) }
    .type { width: 36px; border-radius: 5px; text-align: center; padding: 3px 0; font-size: 11px; font-weight: 600 }
    .main { background: var(--green-bg); color: var(--green) }
    .si { background: var(--blue-bg); color: var(--blue) }
    .title { text-align: left; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; line-height: 22px }
    .detail { width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; font-size: 12px }
    .status, .again { font-size: 12px }
    .ok { color: var(--green) }
    .auth, .working, .again { color: var(--blue) }
    .error, .partial, .danger { color: var(--red) }
    .empty { padding: 24px; text-align: center }
    footer { flex-wrap: wrap; padding: 12px 16px; border-top: 1px solid var(--line); justify-content: flex-end }
    footer button { padding: 6px 12px; background: var(--soft); font-size: 12px }
    footer button:hover { filter: brightness(.94) }
    button.primary { color: white; background: #265fc6 }
  `;
}
