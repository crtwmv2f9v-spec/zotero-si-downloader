import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, evidence, fixtures, sample } from "../scripts/benchmark.mjs";
import { loadInternal } from "./helpers.mjs";

const plugin = loadInternal();

test("synthetic attachment benchmark keeps both types of classification error at zero", () => {
  assert.deepEqual(fixtures(plugin), { main: 7, mainAsSI: 0, si: 11, siAsMain: 0 });
});

test("sample is stable across API order and covers publisher/year strata before repeats", () => {
  const papers = [
    { key: "B", DOI: "10.1021/example", date: "2024" },
    { key: "A", DOI: "10.1021/other", date: "2024" },
    { key: "C", DOI: "10.1021/old", date: "2012" },
    { key: "D", DOI: "10.1038/example", date: "2024" },
  ];
  const selected = sample(papers, plugin, 3);
  assert.deepEqual(selected.map(p => p.key), ["C", "A", "D"]);
  assert.deepEqual(sample([...papers].reverse(), plugin, 3), selected);
  assert.equal(sample(papers, plugin, 150).length, 4);
});

test("index evidence distinguishes conflicts, title matches and missing data", () => {
  const paper = { doi: "10.9999/a", title: "Measuring the example" };
  assert.equal(evidence(paper, "https://doi.org/10.9999/A."), "parentSeen");
  assert.equal(evidence(paper, "10.9999/ab"), "otherOnly");
  assert.equal(evidence(paper, "Measuring the\nexample"), "titleOnly");
  assert.equal(evidence(paper, "Measuring the example 10.9999/b"), "titleWithOtherDOI");
  assert.equal(evidence(paper, "10.9999/b 10.9999/c"), "unknown");
  assert.equal(evidence(paper), "unknown");
});

test("count parents once per role and exclude URLs, inaccessible files and HTML", async () => {
  const papers = [{ key: "A", doi: "10.9999/a" }, { key: "B" }];
  const children = new Map([["A", [
    { key: "link", filename: "a.pdf", linkMode: "linked_url" },
    { key: "missing", filename: "missing.pdf" },
    { key: "html", filename: "download.pdf" },
    { key: "pdf", filename: "paper.pdf" },
    { key: "pdf", filename: "second.pdf" },
    { key: "si", contentType: "application/pdf", title: "SI" },
  ]]]);
  const result = await evaluate(plugin, papers, children, async key => {
    assert.notEqual(key, "link");
    if (key === "missing") return {};
    return { head: Buffer.from(key === "html" ? "<html>" : "%PDF-"), text: key === "pdf" ? "10.9999/a" : "" };
  });
  assert.equal(result.papers, 2);
  assert.equal(result.withMain, 1);
  assert.equal(result.withSI, 1);
  assert.equal(result.withBoth, 1);
  assert.equal(result.main.parentSeen, 2);
  assert.equal(result.si.unknown, 1);
  assert.equal(result.unreadable, 1);
  assert.equal(result.invalidHeader, 1);
});
