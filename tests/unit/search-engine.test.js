// Unit tests for hybrid search scoring in dist/shared/search-engine.js (built from
// src/shared/search-engine.ts). Run: npm test   (SEARCH_ENGINE=<file> tests another build)

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const file = process.env.SEARCH_ENGINE || path.join(__dirname, "../../dist/shared/search-engine.js");

// `hits` stands in for the keyword index: fixed results, best first.
function loadSearchEngine(hits, embeddings) {
  const window = {
    getAllEmbeddingsForAccount: async () => embeddings,
    cctMessages: {
      index: { search: () => hits },
      addSnippets: async (results) => results,
    },
  };
  vm.runInNewContext(fs.readFileSync(file, "utf8"), { window });
  return window.searchContentHybrid;
}
const near = (cosine) => [cosine, Math.sqrt(1 - cosine ** 2)]; // a vector this close to [1, 0]

test("the strongest keyword match outranks a borderline semantic-only match", async () => {
  // BM25 scores below 1 (common for short texts); the keyword hit is the top one.
  // "sem" sits just above the semantic-only threshold.
  const search = loadSearchEngine([{ storageId: "acc:kw", score: 0.2 }], { "acc:kw": near(0), "acc:sem": near(0.66) });
  const results = await search("budget", [1, 0], "hybrid", "acc");
  assert.equal(results.map((r) => r.storageId).join(","), "acc:kw,acc:sem");
  // Top keyword hit normalizes to 1.0 → 0.4 of the score (KEYWORD_WEIGHT), not 0.2 × 0.4.
  assert.ok(Math.abs(results[0].score - 0.4) < 1e-9, `keyword score ${results[0].score}`);
});

test("keyword scores are normalized relative to the top hit", async () => {
  const search = loadSearchEngine([{ storageId: "acc:a", score: 0.5 }, { storageId: "acc:b", score: 0.25 }], {});
  const results = await search("alpha", [1, 0], "hybrid", "acc");
  assert.equal(results.map((r) => r.score.toFixed(9)).join(), "0.400000000,0.200000000");
});

test("semantic mode lists only close embeddings of the chosen account", async () => {
  const search = loadSearchEngine([{ storageId: "acc:kw", score: 1 }], { "acc:near": near(0.9), "acc:far": near(0.3), "other:near": near(0.95) });
  const results = await search("anything", [1, 0], "semantic", "acc");
  assert.equal(results.map((r) => r.storageId).join(","), "acc:near");
});

test("without an embedding the keyword results come back as they are", async () => {
  const hits = [{ storageId: "acc:kw", score: 3 }];
  assert.equal(await loadSearchEngine(hits, {})("anything", null, "semantic", "acc"), hits);
});
