// src/shared/search-engine.ts
// Combines keyword results (message-index.ts) with semantic ones (Gemini embeddings).

import type { SearchHit } from './message-index';

/** Fraction of the final score contributed by keyword (BM25) results. */
const KEYWORD_WEIGHT = 0.4;

/** Fraction of the final score contributed by semantic (cosine) results. */
const SEMANTIC_WEIGHT = 0.6;

/**
 * Minimum cosine similarity threshold for a semantic-only result (no keyword hit).
 * 0.65 means the embedding must be noticeably close in meaning — avoids noise.
 */
const SEMANTIC_ONLY_THRESHOLD = 0.65;

/**
 * Minimum final combined score to include ANY result in the list.
 * Raised from 0.05 → 0.15 to cut low-quality noise aggressively.
 */
const MIN_COMBINED_SCORE = 0.15;

/**
 * A keyword hit must reach at least this fraction of the top keyword score
 * to be counted as a genuine keyword match.  Prevents very weak BM25 matches
 * (e.g. a single occurrence deep in a long chat) from being treated as
 * keyword matches and bypassing the combined-score filter.
 */
const MIN_KEYWORD_SCORE_FRACTION = 0.1;

/**
 * Cosine similarity between two vectors.
 * Handles zero-norm vectors safely (returns 0).
 */
function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dot   += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  if (normA === 0 || normB === 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(sim) ? Math.max(0, sim) : 0;
}

/**
 * Searches messages by keyword, by meaning, or both, best match first, with snippets.
 *
 * Score fusion for 'hybrid':
 *   1. Keyword BM25 scores are normalized to 0–1 (score / top keyword score).
 *   2. Semantic cosine similarity is already 0–1.
 *   3. finalScore = normalizedKeyword * KEYWORD_WEIGHT + semanticScore * SEMANTIC_WEIGHT
 *
 * Without a query embedding it returns keyword results, whatever the mode.
 *
 * @param accountId  When provided (and not 'all'), only this account's chats are searched.
 */
export async function searchContentHybrid(
  query: string,
  queryEmbedding?: number[] | null,
  searchMode: 'text' | 'semantic' | 'hybrid' = 'hybrid',
  accountId = 'all',
): Promise<SearchHit[]> {
  const { index, addSnippets } = (window as any).cctMessages;
  const keywordHits: SearchHit[] = index.search(query, accountId);
  if (searchMode === 'text' || !queryEmbedding || queryEmbedding.length === 0) {
    return addSnippets(keywordHits, query);
  }

  const embeddings = (await (window as any).getAllEmbeddingsForAccount(accountId)) as Record<string, number[]>;
  const semantic = new Map<string, number>();
  for (const [storageId, vector] of Object.entries(embeddings)) {
    if (accountId === 'all' || storageId.startsWith(`${accountId}:`)) {
      semantic.set(storageId, cosineSimilarity(queryEmbedding, vector));
    }
  }
  const semanticHits = [...semantic].filter(([, score]) => score >= SEMANTIC_ONLY_THRESHOLD);

  let hits: SearchHit[];
  if (searchMode === 'semantic') {
    hits = semanticHits.map(([storageId, score]) => ({ storageId, score }));
  } else {
    // Normalize by the actual top score. (A floor of 1 left every score below 1 un-normalized,
    // under-weighting keyword hits against semantic ones.)
    const topScore = keywordHits.reduce((top, hit) => Math.max(top, hit.score), 0) || 1;
    const keyword = new Map(keywordHits.map((hit) => [hit.storageId, hit.score / topScore]));
    const candidates = new Set([...keyword.keys(), ...semanticHits.map(([storageId]) => storageId)]);
    hits = [...candidates]
      .map((storageId) => ({
        storageId,
        keyword: keyword.get(storageId) ?? 0,
        score: (keyword.get(storageId) ?? 0) * KEYWORD_WEIGHT + (semantic.get(storageId) ?? 0) * SEMANTIC_WEIGHT,
      }))
      // A weak keyword match alone isn't enough to be listed.
      .filter((hit) => hit.keyword >= MIN_KEYWORD_SCORE_FRACTION || hit.score >= MIN_COMBINED_SCORE)
      .map(({ storageId, score }) => ({ storageId, score }));
  }
  return addSnippets(hits.sort((a, b) => b.score - a.score), query);
}

(window as any).searchContentHybrid = searchContentHybrid;
