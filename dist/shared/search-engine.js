"use strict";
(() => {
  const KEYWORD_WEIGHT = 0.4;
  const SEMANTIC_WEIGHT = 0.6;
  const SEMANTIC_ONLY_THRESHOLD = 0.65;
  const MIN_COMBINED_SCORE = 0.15;
  const MIN_KEYWORD_SCORE_FRACTION = 0.1;
  function cosineSimilarity(vecA, vecB) {
    if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
      return 0;
    }
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
      dot += vecA[i] * vecB[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
    return Number.isFinite(sim) ? Math.max(0, sim) : 0;
  }
  async function searchContentHybrid(query, queryEmbedding, searchMode = "hybrid", accountId = "all") {
    const { index, addSnippets } = window.cctMessages;
    const keywordHits = index.search(query, accountId);
    if (searchMode === "text" || !queryEmbedding || queryEmbedding.length === 0) {
      return addSnippets(keywordHits, query);
    }
    const embeddings = await window.getAllEmbeddingsForAccount(accountId);
    const semantic = /* @__PURE__ */ new Map();
    for (const [storageId, vector] of Object.entries(embeddings)) {
      if (accountId === "all" || storageId.startsWith(`${accountId}:`)) {
        semantic.set(storageId, cosineSimilarity(queryEmbedding, vector));
      }
    }
    const semanticHits = [...semantic].filter(([, score]) => score >= SEMANTIC_ONLY_THRESHOLD);
    let hits;
    if (searchMode === "semantic") {
      hits = semanticHits.map(([storageId, score]) => ({ storageId, score }));
    } else {
      const topScore = keywordHits.reduce((top, hit) => Math.max(top, hit.score), 0) || 1;
      const keyword = new Map(keywordHits.map((hit) => [hit.storageId, hit.score / topScore]));
      const candidates = /* @__PURE__ */ new Set([...keyword.keys(), ...semanticHits.map(([storageId]) => storageId)]);
      hits = [...candidates].map((storageId) => ({
        storageId,
        keyword: keyword.get(storageId) ?? 0,
        score: (keyword.get(storageId) ?? 0) * KEYWORD_WEIGHT + (semantic.get(storageId) ?? 0) * SEMANTIC_WEIGHT
      })).filter((hit) => hit.keyword >= MIN_KEYWORD_SCORE_FRACTION || hit.score >= MIN_COMBINED_SCORE).map(({ storageId, score }) => ({ storageId, score }));
    }
    return addSnippets(hits.sort((a, b) => b.score - a.score), query);
  }
  window.searchContentHybrid = searchContentHybrid;
})();
