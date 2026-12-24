// src/shared/message-index.ts
// Full-text search over every message of the scanned chats.
//
// Each chat has three small records in the extension's own IndexedDB:
//   chats  which chats are indexed, and how fresh they are
//   terms  the chat's distinct words with their counts; all a search needs
//   text   its messages, compressed; unpacked only to show a snippet
// So scanning a chat writes that chat alone, and searching never reads message text.
//
// Runs in the service worker (the only writer of scanned chats) and in the popup. Scripts
// on claude.ai can't open this database: they send chats to the worker instead.

export interface IndexedChat {
  storageId: string; // "accountId:chatId"
  accountId: string;
  chatId: string;
  indexedAt: number;
  serverUpdatedAt: number; // from Claude's API; 0 means "scan again"
  isEmpty: boolean;
}

export interface SearchHit {
  storageId: string;
  score: number;
  snippet?: string;
}

const DB_NAME = 'cct-message-index';
const STORES = ['chats', 'terms', 'text'] as const;
type StoreName = (typeof STORES)[number];

// ─── Database ──────────────────────────────────────────────────────

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => STORES.forEach((name) => open.result.createObjectStore(name));
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => {
      dbPromise = null;
      reject(open.error);
    };
  });
  return dbPromise;
}

async function transact<T>(
  names: readonly StoreName[],
  mode: IDBTransactionMode,
  run: (store: (name: StoreName) => IDBObjectStore) => IDBRequest<T>[] | void,
): Promise<T[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, mode);
    const requests = run((name) => tx.objectStore(name)) || [];
    tx.oncomplete = () => resolve(requests.map((r) => r.result));
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

const accountRange = (accountId: string) => IDBKeyRange.bound(`${accountId}:`, `${accountId}:\uffff`);

// ─── Text ──────────────────────────────────────────────────────────

// Words of any script, including combining marks (Hindi vowel signs, for one), and the
// suffixes that make c++, c# and f# different words from c and f.
const WORD = /[\p{L}\p{M}\p{N}]+(?:\+\+|#)?/gu;
const MAX_WORD_LENGTH = 40; // longer "words" are hashes and encoded data

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(WORD) || []).filter((w) => w.length >= 2 && w.length <= MAX_WORD_LENGTH);
}

const SEPARATOR = '\u0000';

async function pack(messages: string[]): Promise<ArrayBuffer> {
  const text = messages.map((m) => m.split(SEPARATOR).join('')).join(SEPARATOR);
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer();
}

async function unpack(data: ArrayBuffer): Promise<string[]> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return (await new Response(stream).text()).split(SEPARATOR);
}

// ─── Writing ───────────────────────────────────────────────────────

export async function put(chat: { accountId: string; chatId: string; serverUpdatedAt: number; messages: string[] }): Promise<void> {
  const storageId = `${chat.accountId}:${chat.chatId}`;
  const counts = new Map<string, number>();
  for (const message of chat.messages) {
    for (const word of tokenize(message)) counts.set(word, (counts.get(word) || 0) + 1);
  }
  const terms = [...counts].map(([word, count]) => `${word} ${count}`).join('\n');
  const text = await pack(chat.messages);
  const record: IndexedChat = {
    storageId,
    accountId: chat.accountId,
    chatId: chat.chatId,
    indexedAt: Date.now(),
    serverUpdatedAt: chat.serverUpdatedAt,
    isEmpty: !chat.messages.some((m) => m.trim()),
  };
  await transact(STORES, 'readwrite', (store) => {
    store('chats').put(record, storageId);
    store('terms').put(terms, storageId);
    store('text').put(text, storageId);
  });
}

async function remove(keys: string | IDBKeyRange): Promise<void> {
  await transact(STORES, 'readwrite', (store) => STORES.forEach((name) => store(name).delete(keys)));
}

export const deleteChat = (storageId: string): Promise<void> => remove(storageId);
export const deleteAccount = (accountId: string): Promise<void> => remove(accountRange(accountId));

export async function clear(): Promise<void> {
  await transact(STORES, 'readwrite', (store) => STORES.forEach((name) => store(name).clear()));
}

export async function list(accountId: string): Promise<IndexedChat[]> {
  const [chats] = await transact<IndexedChat[]>(['chats'], 'readonly', (store) => [store('chats').getAll(accountRange(accountId))]);
  return chats;
}

// Deletes chats that are no longer tracked. A scan tracks a chat before indexing it, so
// reading the index first and the tracked chats second can't mistake a new chat for an old one.
export async function prune(): Promise<number> {
  const [keys] = await transact<IDBValidKey[]>(['chats'], 'readonly', (store) => [store('chats').getAllKeys()]);
  const { chats } = (await chrome.storage.local.get('chats')) as { chats?: Record<string, unknown> };
  if (!chats || Object.keys(chats).length === 0) return 0;
  const orphans = (keys as string[]).filter((key) => !chats[key]);
  if (orphans.length > 0) {
    await transact(STORES, 'readwrite', (store) => {
      for (const key of orphans) STORES.forEach((name) => store(name).delete(key));
    });
  }
  return orphans.length;
}

// Versions up to 6.4 kept the first and last message of each chat in chrome.storage.local.
// Move those over so search keeps working, marked as outdated so the next scan reads the
// whole chat. Dropping the finished queue makes the popup start that scan by itself.
export async function migrateFromLocalStorage(): Promise<void> {
  const FLAG = 'migration_messageIndex_v1';
  if ((await chrome.storage.local.get(FLAG))[FLAG]) return;
  const items = await chrome.storage.local.get(null);
  const oldKeys = Object.keys(items).filter((key) => key === 'searchIndex' || key.startsWith('searchIndex_'));
  for (const key of oldKeys) {
    for (const record of Object.values((items[key] || {}) as Record<string, any>)) {
      if (!record || !record.accountId || !record.chatId) continue;
      const messages = [record.firstMessage, record.lastMessage].filter(Boolean);
      const known = (await list(record.accountId)).some((chat) => chat.chatId === record.chatId);
      if (!known) await put({ accountId: record.accountId, chatId: record.chatId, serverUpdatedAt: 0, messages });
    }
  }
  if (oldKeys.length > 0) await chrome.storage.local.remove([...oldKeys, 'indexingQueue']);
  await chrome.storage.local.set({ [FLAG]: true });
}

// ─── Searching ─────────────────────────────────────────────────────

interface Doc {
  chat: IndexedChat;
  length: number;
}

const LOAD_BATCH = 100;
const PREFIX_WEIGHT = 0.4; // "deploy" also finds "deployment", ranked below "deploy"
const BM25_K1 = 1.2;
const BM25_B = 0.75;

export class MessageIndex {
  loaded = false;
  private docs: (Doc | null)[] = []; // null once the chat was removed or replaced
  private numbers = new Map<string, number>(); // storageId → position in docs
  private postings = new Map<string, number[]>(); // word → [doc, count, doc, count, …]
  private totalLength = 0;
  private refreshing: Promise<unknown> = Promise.resolve();

  add(chat: IndexedChat, terms: string): void {
    this.drop(chat.storageId);
    const number = this.docs.length;
    let length = 0;
    for (const line of terms ? terms.split('\n') : []) {
      const space = line.lastIndexOf(' ');
      const word = line.slice(0, space);
      const count = Number(line.slice(space + 1));
      const list = this.postings.get(word);
      if (list) list.push(number, count);
      else this.postings.set(word, [number, count]);
      length += count;
    }
    this.docs.push({ chat, length });
    this.numbers.set(chat.storageId, number);
    this.totalLength += length;
  }

  drop(storageId: string): void {
    const number = this.numbers.get(storageId);
    if (number === undefined) return;
    this.totalLength -= this.docs[number]!.length;
    this.docs[number] = null;
    this.numbers.delete(storageId);
  }

  // Brings the index up to date with the database, reading only chats that changed.
  // Resolves to whether anything did.
  refresh(): Promise<boolean> {
    const result = this.refreshing.then(() => this.load());
    this.refreshing = result.catch(() => {});
    return result;
  }

  private async load(): Promise<boolean> {
    const [chats] = await transact<IndexedChat[]>(['chats'], 'readonly', (store) => [store('chats').getAll()]);
    const stored = new Set(chats.map((chat) => chat.storageId));
    const gone = [...this.numbers.keys()].filter((id) => !stored.has(id));
    gone.forEach((id) => this.drop(id));

    const changed = chats.filter((chat) => {
      const number = this.numbers.get(chat.storageId);
      return number === undefined || this.docs[number]!.chat.indexedAt !== chat.indexedAt;
    });
    for (let i = 0; i < changed.length; i += LOAD_BATCH) {
      const batch = changed.slice(i, i + LOAD_BATCH);
      const terms = await transact<string | undefined>(['terms'], 'readonly', (store) => batch.map((chat) => store('terms').get(chat.storageId)));
      batch.forEach((chat, j) => {
        if (terms[j] !== undefined) this.add(chat, terms[j]!);
      });
      await new Promise((resolve) => setTimeout(resolve)); // let the popup draw and take input
    }
    this.loaded = true;
    return gone.length + changed.length > 0;
  }

  // Chats containing every word of the query, best match first (BM25).
  search(query: string, accountId = 'all'): SearchHit[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0) return [];
    const averageLength = this.totalLength / this.numbers.size || 1;

    let scores: Map<number, number> | null = null;
    for (const term of terms) {
      // How often each chat uses the term, over all the words that match it.
      const counts = new Map<number, number>();
      for (const [word, weight] of this.matchingWords(term)) {
        const list = this.postings.get(word)!;
        for (let i = 0; i < list.length; i += 2) {
          if (this.docs[list[i]]) counts.set(list[i], (counts.get(list[i]) || 0) + list[i + 1] * weight);
        }
      }
      const rarity = Math.log(1 + (this.numbers.size - counts.size + 0.5) / (counts.size + 0.5));
      const next = new Map<number, number>();
      for (const [number, count] of counts) {
        if (scores && !scores.has(number)) continue;
        const norm = BM25_K1 * (1 - BM25_B + (BM25_B * this.docs[number]!.length) / averageLength);
        next.set(number, (scores?.get(number) || 0) + (rarity * count * (BM25_K1 + 1)) / (count + norm));
      }
      scores = next;
    }

    return [...scores!]
      .map(([number, score]) => ({ chat: this.docs[number]!.chat, score }))
      .filter(({ chat }) => accountId === 'all' || chat.accountId === accountId)
      .sort((a, b) => b.score - a.score)
      .map(({ chat, score }) => ({ storageId: chat.storageId, score }));
  }

  // The indexed words a search term stands for, with their weights. Short terms match whole
  // words only ("aws" is not "awesome"); a long one that matches nothing may be a typo.
  matchingWords(term: string): [string, number][] {
    const matches: [string, number][] = [];
    if (this.postings.has(term)) matches.push([term, 1]);
    if (term.length >= 4) {
      for (const word of this.postings.keys()) {
        if (word.length > term.length && word.startsWith(term)) matches.push([word, PREFIX_WEIGHT]);
      }
    }
    if (matches.length === 0 && term.length >= 6) {
      for (const word of this.postings.keys()) {
        if (isOneTypoApart(term, word)) matches.push([word, PREFIX_WEIGHT]);
      }
    }
    return matches;
  }
}

// One letter added, missing or wrong, or two neighbours swapped.
export function isOneTypoApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
  );
}

// ─── Snippets ──────────────────────────────────────────────────────

const SNIPPET_LENGTH = 150;
const SNIPPET_LIMIT = 100; // chats to unpack per search; results past that show no snippet

// The passage around the first match, from the message containing the most query words.
export function extractSnippet(messages: string[], terms: string[]): string {
  const patterns = terms.map((term) => {
    const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${literal}${term.length < 4 ? '(?![\\p{L}\\p{M}\\p{N}])' : ''}`, 'iu');
  });
  let best = { found: 0, at: 0, message: messages.find((m) => m.trim()) || '' };
  for (const message of messages) {
    const positions = patterns.map((pattern) => message.search(pattern)).filter((at) => at !== -1);
    if (positions.length > best.found) best = { found: positions.length, at: Math.min(...positions), message };
  }
  const start = Math.max(0, best.at - SNIPPET_LENGTH / 2);
  const end = start + SNIPPET_LENGTH;
  return (start > 0 ? '…' : '') + best.message.slice(start, end).trim() + (end < best.message.length ? '…' : '');
}

export async function addSnippets(hits: SearchHit[], query: string): Promise<SearchHit[]> {
  const terms = [...new Set(tokenize(query))];
  const top = hits.slice(0, SNIPPET_LIMIT);
  if (top.length === 0) return hits;
  const texts = await transact<ArrayBuffer | undefined>(['text'], 'readonly', (store) => top.map((hit) => store('text').get(hit.storageId)));
  const withSnippets = await Promise.all(
    top.map(async (hit, i) => (texts[i] ? { ...hit, snippet: extractSnippet(await unpack(texts[i]!), terms) } : hit)),
  );
  return [...withSnippets, ...hits.slice(SNIPPET_LIMIT)];
}

// ─── Shared with the other scripts ─────────────────────────────────

(globalThis as any).cctMessages = {
  put, deleteChat, deleteAccount, clear, list, prune, migrateFromLocalStorage,
  tokenize, extractSnippet, isOneTypoApart, addSnippets, MessageIndex,
  index: new MessageIndex(),
};
