// Unit tests for hybrid search scoring in dist/shared/search-engine.js (built from
// src/shared/search-engine.ts). Run: npm test   (SEARCH_ENGINE=<file> tests another build)

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const file = process.env.SEARCH_ENGINE || path.join(__dirname, "../../dist/shared/search-engine.js");

function loadSearchEngine(embeddings) {
  const window = {
    getAllEmbeddings: async () => embeddings,
    getAllEmbeddingsForAccount: async () => embeddings,
    getAllIndexedEntries: async () => ({}),
  };
  vm.runInNewContext(fs.readFileSync(file, "utf8"), { window });
  return window.searchContentHybrid;
}

// A MiniSearch stand-in: fixed keyword hits plus stored fields for every record.
function fakeIndex(hits, records) {
  return {
    search: () => hits.map((h) => ({ ...records[h.storageId], score: h.score })),
    getStoredFields: (id) => records[id],
  };
}

const record = (chatId, firstMessage) => ({ storageId: `acc:${chatId}`, accountId: "acc", chatId, firstMessage, lastMessage: "" });

test("the strongest keyword match outranks a borderline semantic-only match", async () => {
  const records = { "acc:kw": record("kw", "budget plan for q3"), "acc:sem": record("sem", "spending forecast") };
  // BM25 scores below 1 (common for short texts); the keyword hit is the top one.
  const index = fakeIndex([{ storageId: "acc:kw", score: 0.2 }], records);
  // Query embedding [1, 0]; "sem" sits just above the semantic-only threshold (0.66).
  const search = loadSearchEngine({ "acc:kw": [0, 1], "acc:sem": [0.66, Math.sqrt(1 - 0.66 ** 2)] });

  const results = await search(index, "budget", [1, 0], "hybrid", "acc");

  assert.equal(results.map((r) => r.chatId).join(","), "kw,sem");
  // Top keyword hit normalizes to 1.0 → 0.4 of the score (KEYWORD_WEIGHT), not 0.2 × 0.4.
  assert.ok(Math.abs(results[0].score - 0.4) < 1e-9, `keyword score ${results[0].score}`);
});

test("keyword scores are normalized relative to the top hit", async () => {
  const records = { "acc:a": record("a", "alpha"), "acc:b": record("b", "beta") };
  const index = fakeIndex([{ storageId: "acc:a", score: 0.5 }, { storageId: "acc:b", score: 0.25 }], records);
  const search = loadSearchEngine({});

  // With no query embedding the keyword results come back as-is; with one, normalized.
  const results = await search(index, "alpha", [1, 0], "hybrid", "acc");
  const byId = Object.fromEntries(results.map((r) => [r.chatId, r.score]));
  assert.ok(Math.abs(byId.a - 0.4) < 1e-9, `top hit ${byId.a}`);
  assert.ok(Math.abs(byId.b - 0.2) < 1e-9, `half-strength hit ${byId.b}`);
});
