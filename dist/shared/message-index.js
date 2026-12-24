"use strict";
(() => {
  const DB_NAME = "cct-message-index";
  const STORES = ["chats", "terms", "text"];
  let dbPromise = null;
  function openDb() {
    dbPromise ??= new Promise((resolve, reject) => {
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
  async function transact(names, mode, run) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(names, mode);
      const requests = run((name) => tx.objectStore(name)) || [];
      tx.oncomplete = () => resolve(requests.map((r) => r.result));
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  const accountRange = (accountId) => IDBKeyRange.bound(`${accountId}:`, `${accountId}:\uFFFF`);
  const WORD = /[\p{L}\p{M}\p{N}]+(?:\+\+|#)?/gu;
  const MAX_WORD_LENGTH = 40;
  function tokenize(text) {
    return (text.toLowerCase().match(WORD) || []).filter((w) => w.length >= 2 && w.length <= MAX_WORD_LENGTH);
  }
  const SEPARATOR = "\0";
  async function pack(messages) {
    const text = messages.map((m) => m.split(SEPARATOR).join("")).join(SEPARATOR);
    return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer();
  }
  async function unpack(data) {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return (await new Response(stream).text()).split(SEPARATOR);
  }
  async function put(chat) {
    const storageId = `${chat.accountId}:${chat.chatId}`;
    const counts = /* @__PURE__ */ new Map();
    for (const message of chat.messages) {
      for (const word of tokenize(message)) counts.set(word, (counts.get(word) || 0) + 1);
    }
    const terms = [...counts].map(([word, count]) => `${word} ${count}`).join("\n");
    const text = await pack(chat.messages);
    const record = {
      storageId,
      accountId: chat.accountId,
      chatId: chat.chatId,
      indexedAt: Date.now(),
      serverUpdatedAt: chat.serverUpdatedAt,
      isEmpty: !chat.messages.some((m) => m.trim())
    };
    await transact(STORES, "readwrite", (store) => {
      store("chats").put(record, storageId);
      store("terms").put(terms, storageId);
      store("text").put(text, storageId);
    });
  }
  async function remove(keys) {
    await transact(STORES, "readwrite", (store) => STORES.forEach((name) => store(name).delete(keys)));
  }
  const deleteChat = (storageId) => remove(storageId);
  const deleteAccount = (accountId) => remove(accountRange(accountId));
  async function clear() {
    await transact(STORES, "readwrite", (store) => STORES.forEach((name) => store(name).clear()));
  }
  async function list(accountId) {
    const [chats] = await transact(["chats"], "readonly", (store) => [store("chats").getAll(accountRange(accountId))]);
    return chats;
  }
  async function prune() {
    const [keys] = await transact(["chats"], "readonly", (store) => [store("chats").getAllKeys()]);
    const { chats } = await chrome.storage.local.get("chats");
    if (!chats || Object.keys(chats).length === 0) return 0;
    const orphans = keys.filter((key) => !chats[key]);
    if (orphans.length > 0) {
      await transact(STORES, "readwrite", (store) => {
        for (const key of orphans) STORES.forEach((name) => store(name).delete(key));
      });
    }
    return orphans.length;
  }
  async function migrateFromLocalStorage() {
    const FLAG = "migration_messageIndex_v1";
    if ((await chrome.storage.local.get(FLAG))[FLAG]) return;
    const items = await chrome.storage.local.get(null);
    const oldKeys = Object.keys(items).filter((key) => key === "searchIndex" || key.startsWith("searchIndex_"));
    for (const key of oldKeys) {
      for (const record of Object.values(items[key] || {})) {
        if (!record || !record.accountId || !record.chatId) continue;
        const messages = [record.firstMessage, record.lastMessage].filter(Boolean);
        const known = (await list(record.accountId)).some((chat) => chat.chatId === record.chatId);
        if (!known) await put({ accountId: record.accountId, chatId: record.chatId, serverUpdatedAt: 0, messages });
      }
    }
    if (oldKeys.length > 0) await chrome.storage.local.remove([...oldKeys, "indexingQueue"]);
    await chrome.storage.local.set({ [FLAG]: true });
  }
  const LOAD_BATCH = 100;
  const PREFIX_WEIGHT = 0.4;
  const BM25_K1 = 1.2;
  const BM25_B = 0.75;
  class MessageIndex {
    constructor() {
      this.loaded = false;
      this.docs = [];
      // null once the chat was removed or replaced
      this.numbers = /* @__PURE__ */ new Map();
      // storageId → position in docs
      this.postings = /* @__PURE__ */ new Map();
      // word → [doc, count, doc, count, …]
      this.totalLength = 0;
      this.refreshing = Promise.resolve();
    }
    add(chat, terms) {
      this.drop(chat.storageId);
      const number = this.docs.length;
      let length = 0;
      for (const line of terms ? terms.split("\n") : []) {
        const space = line.lastIndexOf(" ");
        const word = line.slice(0, space);
        const count = Number(line.slice(space + 1));
        const list2 = this.postings.get(word);
        if (list2) list2.push(number, count);
        else this.postings.set(word, [number, count]);
        length += count;
      }
      this.docs.push({ chat, length });
      this.numbers.set(chat.storageId, number);
      this.totalLength += length;
    }
    drop(storageId) {
      const number = this.numbers.get(storageId);
      if (number === void 0) return;
      this.totalLength -= this.docs[number].length;
      this.docs[number] = null;
      this.numbers.delete(storageId);
    }
    // Brings the index up to date with the database, reading only chats that changed.
    // Resolves to whether anything did.
    refresh() {
      const result = this.refreshing.then(() => this.load());
      this.refreshing = result.catch(() => {
      });
      return result;
    }
    async load() {
      const [chats] = await transact(["chats"], "readonly", (store) => [store("chats").getAll()]);
      const stored = new Set(chats.map((chat) => chat.storageId));
      const gone = [...this.numbers.keys()].filter((id) => !stored.has(id));
      gone.forEach((id) => this.drop(id));
      const changed = chats.filter((chat) => {
        const number = this.numbers.get(chat.storageId);
        return number === void 0 || this.docs[number].chat.indexedAt !== chat.indexedAt;
      });
      for (let i = 0; i < changed.length; i += LOAD_BATCH) {
        const batch = changed.slice(i, i + LOAD_BATCH);
        const terms = await transact(["terms"], "readonly", (store) => batch.map((chat) => store("terms").get(chat.storageId)));
        batch.forEach((chat, j) => {
          if (terms[j] !== void 0) this.add(chat, terms[j]);
        });
        await new Promise((resolve) => setTimeout(resolve));
      }
      this.loaded = true;
      return gone.length + changed.length > 0;
    }
    // Chats containing every word of the query, best match first (BM25).
    search(query, accountId = "all") {
      const terms = [...new Set(tokenize(query))];
      if (terms.length === 0) return [];
      const averageLength = this.totalLength / this.numbers.size || 1;
      let scores = null;
      for (const term of terms) {
        const counts = /* @__PURE__ */ new Map();
        for (const [word, weight] of this.matchingWords(term)) {
          const list2 = this.postings.get(word);
          for (let i = 0; i < list2.length; i += 2) {
            if (this.docs[list2[i]]) counts.set(list2[i], (counts.get(list2[i]) || 0) + list2[i + 1] * weight);
          }
        }
        const rarity = Math.log(1 + (this.numbers.size - counts.size + 0.5) / (counts.size + 0.5));
        const next = /* @__PURE__ */ new Map();
        for (const [number, count] of counts) {
          if (scores && !scores.has(number)) continue;
          const norm = BM25_K1 * (1 - BM25_B + BM25_B * this.docs[number].length / averageLength);
          next.set(number, (scores?.get(number) || 0) + rarity * count * (BM25_K1 + 1) / (count + norm));
        }
        scores = next;
      }
      return [...scores].map(([number, score]) => ({ chat: this.docs[number].chat, score })).filter(({ chat }) => accountId === "all" || chat.accountId === accountId).sort((a, b) => b.score - a.score).map(({ chat, score }) => ({ storageId: chat.storageId, score }));
    }
    // The indexed words a search term stands for, with their weights. Short terms match whole
    // words only ("aws" is not "awesome"); a long one that matches nothing may be a typo.
    matchingWords(term) {
      const matches = [];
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
  function isOneTypoApart(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
    if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
    return a.slice(i + 1) === b.slice(i + 1) || a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  const SNIPPET_LENGTH = 150;
  const SNIPPET_LIMIT = 100;
  function extractSnippet(messages, terms) {
    const patterns = terms.map((term) => {
      const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${literal}${term.length < 4 ? "(?![\\p{L}\\p{M}\\p{N}])" : ""}`, "iu");
    });
    let best = { found: 0, at: 0, message: messages.find((m) => m.trim()) || "" };
    for (const message of messages) {
      const positions = patterns.map((pattern) => message.search(pattern)).filter((at) => at !== -1);
      if (positions.length > best.found) best = { found: positions.length, at: Math.min(...positions), message };
    }
    const start = Math.max(0, best.at - SNIPPET_LENGTH / 2);
    const end = start + SNIPPET_LENGTH;
    return (start > 0 ? "\u2026" : "") + best.message.slice(start, end).trim() + (end < best.message.length ? "\u2026" : "");
  }
  async function addSnippets(hits, query) {
    const terms = [...new Set(tokenize(query))];
    const top = hits.slice(0, SNIPPET_LIMIT);
    if (top.length === 0) return hits;
    const texts = await transact(["text"], "readonly", (store) => top.map((hit) => store("text").get(hit.storageId)));
    const withSnippets = await Promise.all(
      top.map(async (hit, i) => texts[i] ? { ...hit, snippet: extractSnippet(await unpack(texts[i]), terms) } : hit)
    );
    return [...withSnippets, ...hits.slice(SNIPPET_LIMIT)];
  }
  globalThis.cctMessages = {
    put,
    deleteChat,
    deleteAccount,
    clear,
    list,
    prune,
    migrateFromLocalStorage,
    tokenize,
    extractSnippet,
    isOneTypoApart,
    addSnippets,
    MessageIndex,
    index: new MessageIndex()
  };
})();
