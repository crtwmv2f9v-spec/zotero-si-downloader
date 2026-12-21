// No Zotero access unless explicitly requested. Never print per-item data or raw errors.
import { open } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { loadInternal, makeItem, makeAttachment } from "../tests/helpers.mjs";

export function sample(papers, plugin, limit) {
  const groups = new Map();
  for (const paper of papers) {
    const item = makeItem(paper);
    const doi = plugin.getDOI(item);
    const publisher = plugin.detectPublisher(item, doi, paper.url || "");
    const year = paper.date?.match(/\b(?:19|20)\d{2}\b/)?.[0] || "unknown";
    const key = publisher + "/" + year;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ key: paper.key, title: paper.title, doi, year, publisher });
  }
  // Stable round-robin over publisher/year strata, independent of API page order.
  const buckets = [...groups.keys()].sort().map(key =>
    groups.get(key).sort((a, b) => a.key.localeCompare(b.key, "en")));
  const selected = [];
  for (let round = 0; selected.length < limit; round++) {
    const before = selected.length;
    for (const bucket of buckets) {
      if (bucket[round]) selected.push(bucket[round]);
      if (selected.length === limit) break;
    }
    if (before === selected.length) break;
  }
  return selected;
}

function compact(value) {
  return (value || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export function evidence({ doi, title }, text) {
  if (!text) return "unknown";
  const ids = text.slice(0, 3000).toLowerCase().match(/\b10\.\d{4,9}\/[a-z0-9._;()/:+-]+/g) || [];
  const distinct = new Set(ids.map(id => id.replace(/[.;:)]*$/, "")));
  if (doi && distinct.has(doi.toLowerCase())) return "parentSeen";
  const name = compact(title);
  const titleSeen = name.length >= 16 && compact(text.slice(0, 3000)).includes(name);
  if (titleSeen) return doi && distinct.size === 1 ? "titleWithOtherDOI" : "titleOnly";
  if (!doi) return "unknown";
  return distinct.size === 1 ? "otherOnly" : "unknown";
}

async function local(route) {
  const response = await fetch("http://127.0.0.1:23119/api/users/0/items" + route, {
    redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Local API unavailable");
  return response;
}

async function list(route) {
  const rows = [];
  for (;;) {
    const res = await local(route + "&limit=100&start=" + rows.length);
    const page = await res.json();
    rows.push(...page.map(row => row.data));
    const total = res.headers.get("Total-Results");
    if (!page.length || (total !== null && rows.length >= Number(total))) return rows;
  }
}

async function readPDF(key) {
  if (!/^[A-Z0-9]{8}$/.test(key)) return {};
  const route = "/" + key;
  let head;
  try {
    const url = new URL(await (await local(route + "/file/view/url")).text());
    if (url.protocol !== "file:" || url.host) return {};
    const file = await open(url, "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(1024));
      head = buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return {};
  }
  let text;
  try {
    text = (await (await local(route + "/fulltext")).json()).content;
  } catch {
    // An unindexed file may still be a valid PDF.
  }
  return { head, text };
}

export async function evaluate(plugin, papers, children, read) {
  const counts = () => ({ parentSeen: 0, titleOnly: 0, titleWithOtherDOI: 0, otherOnly: 0, unknown: 0 });
  const result = {
    papers: papers.length, publishers: new Set(papers.map(p => p.publisher)).size,
    years: new Set(papers.map(p => p.year).filter(y => y !== "unknown")).size,
    withMain: 0, withSI: 0, withBoth: 0, unreadable: 0, invalidHeader: 0,
    main: counts(), si: counts(),
  };
  const durations = [];
  for (const paper of papers) {
    const start = performance.now();
    const roles = new Set();
    for (const child of children.get(paper.key) || []) {
      if (child.linkMode === "linked_url" ||
          (child.contentType !== "application/pdf" && !/\.pdf$/i.test(child.filename || ""))) continue;
      const { head, text } = await read(child.key);
      if (!head) {
        result.unreadable++;
      } else if (!plugin.hasPDFMagic(head)) {
        result.invalidHeader++;
      } else {
        const role = plugin.isLikelySIChild(makeAttachment(child)) ? "si" : "main";
        roles.add(role);
        result[role][evidence(paper, text)]++;
      }
    }
    if (roles.has("main")) result.withMain++;
    if (roles.has("si")) result.withSI++;
    if (roles.size === 2) result.withBoth++;
    durations.push(performance.now() - start);
  }
  durations.sort((a, b) => a - b);
  const percentile = p => Math.round(durations[Math.ceil(durations.length * p) - 1] || 0);
  return { ...result, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

// Independently labelled synthetic examples, including plausible misleading metadata.
export function fixtures(plugin) {
  const main = [
    { title: "Si nanowire photodetectors" },
    { title: "Si/C composites" },
    { title: "Si-based emitters" },
    { title: "Full Text PDF", filename: "Li_2023_Si_nanowire.pdf" },
    { title: "全文", filename: "Si-based-cells.pdf" },
    { filename: "SI-units.pdf" },
    { filename: "paper.pdf", url: "https://example.org/doi/pdf/10.9999/test" },
  ];
  const si = [
    { title: "Supporting Information — s1.pdf" },
    { title: "SI" },
    { title: "ESI" },
    { filename: "paper_si_001.pdf" },
    { filename: "paper-mmc1.pdf" },
    { filename: "123_MOESM1_ESM.pdf" },
    { filename: "SI.pdf" },
    { filename: "SI-2023-Example-Paper.pdf" },
    { filename: "SI-Example-2023-Paper.pdf" },
    { filename: "example_suppl.pdf" },
    { title: "Si nanowires", url: "https://example.org/doi/suppl/10.9999/test/suppl_file/a.pdf" },
  ];
  const isSI = data => plugin.isLikelySIChild(makeAttachment(data));
  return { main: main.length, mainAsSI: main.filter(isSI).length,
    si: si.length, siAsMain: si.filter(data => !isSI(data)).length };
}

async function run() {
  const start = performance.now();
  const plugin = loadInternal({ sourcePath: process.argv[3] });
  if (process.argv[2] === "--fixtures") {
    console.log(JSON.stringify(fixtures(plugin), null, 2));
    return;
  }
  const papers = sample(await list("/top?itemType=journalArticle"), plugin, 150);
  const children = new Map(papers.map(p => [p.key, []]));
  for (const child of await list("?itemType=attachment")) children.get(child.parentItem)?.push(child);
  const result = await evaluate(plugin, papers, children, readPDF);
  console.log(JSON.stringify({ ...result, totalMs: Math.round(performance.now() - start) }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!["--zotero", "--fixtures"].includes(process.argv[2])) {
    console.error("Usage: node scripts/benchmark.mjs (--fixtures | --zotero) [trusted-plugin-source.js]");
    process.exitCode = 1;
  } else {
    run().catch(() => {
      console.error("Benchmark failed. Check the local Zotero API and plugin source.");
      process.exitCode = 1;
    });
  }
}
