"use strict";
(() => {
  const EMBEDDING_KEY_PREFIX = "embeddingIndex_";
  const LEGACY_EMBEDDING_KEY = "embeddingIndex";
  const SEMANTIC_SETTINGS_KEY = "semanticSettings";
  function encodeEmbedding(vector) {
    const max = vector.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
    const bytes = new Uint8Array(Int8Array.from(vector, (v) => Math.round(v / max * 127)).buffer);
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return "i8:" + btoa(binary);
  }
  function decodeEmbedding(stored) {
    if (Array.isArray(stored)) return stored;
    const binary = atob(stored.slice(3));
    return Array.from(new Int8Array(Uint8Array.from(binary, (c) => c.charCodeAt(0)).buffer));
  }
  function decodeInto(all, index, keep = (_k) => true) {
    for (const [k, v] of Object.entries(index)) {
      if (keep(k)) all[k] = decodeEmbedding(v);
    }
  }
  async function getAllEmbeddings() {
    return new Promise((resolve) => {
      chrome.storage.local.get(null, (items) => {
        const all = {};
        if (items[LEGACY_EMBEDDING_KEY] && typeof items[LEGACY_EMBEDDING_KEY] === "object") {
          decodeInto(all, items[LEGACY_EMBEDDING_KEY]);
        }
        for (const [key, value] of Object.entries(items)) {
          if (key.startsWith(EMBEDDING_KEY_PREFIX) && typeof value === "object") {
            decodeInto(all, value);
          }
        }
        resolve(all);
      });
    });
  }
  async function getAllEmbeddingsForAccount(accountId) {
    if (!accountId || accountId === "all") {
      return getAllEmbeddings();
    }
    const accountKey = `${EMBEDDING_KEY_PREFIX}${accountId}`;
    return new Promise((resolve) => {
      chrome.storage.local.get([accountKey, LEGACY_EMBEDDING_KEY], (items) => {
        const all = {};
        if (items[LEGACY_EMBEDDING_KEY] && typeof items[LEGACY_EMBEDDING_KEY] === "object") {
          const prefix = `${accountId}:`;
          decodeInto(all, items[LEGACY_EMBEDDING_KEY], (k) => k.startsWith(prefix));
        }
        if (items[accountKey] && typeof items[accountKey] === "object") {
          decodeInto(all, items[accountKey]);
        }
        resolve(all);
      });
    });
  }
  async function deleteEmbeddingsForAccount(accountId) {
    const accountKey = `${EMBEDDING_KEY_PREFIX}${accountId}`;
    await new Promise((resolve, reject) => {
      chrome.storage.local.remove(accountKey, () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    });
    const legacy = await new Promise((resolve) => {
      chrome.storage.local.get(LEGACY_EMBEDDING_KEY, (res) => resolve(res));
    });
    const legacyIndex = legacy[LEGACY_EMBEDDING_KEY];
    if (legacyIndex && typeof legacyIndex === "object") {
      const prefix = `${accountId}:`;
      let legacyChanged = false;
      for (const k of Object.keys(legacyIndex)) {
        if (k.startsWith(prefix)) {
          delete legacyIndex[k];
          legacyChanged = true;
        }
      }
      if (legacyChanged) {
        if (Object.keys(legacyIndex).length === 0) {
          await chrome.storage.local.remove(LEGACY_EMBEDDING_KEY);
        } else {
          await chrome.storage.local.set({ [LEGACY_EMBEDDING_KEY]: legacyIndex });
        }
      }
    }
  }
  async function pruneOrphanedIndexEntries(validStorageIds) {
    let prunedEmbeddings = 0;
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(null, (items) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        const updates = {};
        const chatIdToValidStorageId = /* @__PURE__ */ new Map();
        for (const sid of validStorageIds) {
          const parts = sid.split(":");
          if (parts.length > 1) {
            chatIdToValidStorageId.set(parts[1], sid);
          }
        }
        for (const [key, value] of Object.entries(items)) {
          if ((key.startsWith(EMBEDDING_KEY_PREFIX) || key === LEGACY_EMBEDDING_KEY) && typeof value === "object") {
            const index = value;
            let changed = false;
            const newIndex = { ...updates[key] || index };
            for (const [k, vector] of Object.entries(index)) {
              if (validStorageIds.has(k)) {
                continue;
              }
              const chatId = k.includes(":") ? k.split(":")[1] : k;
              const canonicalSid = chatIdToValidStorageId.get(chatId);
              if (canonicalSid) {
                const newAcctId = canonicalSid.split(":")[0];
                const targetKey = `${EMBEDDING_KEY_PREFIX}${newAcctId}`;
                const targetMap = targetKey === key ? newIndex : updates[targetKey] || { ...items[targetKey] || {} };
                targetMap[canonicalSid] = vector;
                if (targetKey !== key) updates[targetKey] = targetMap;
                delete newIndex[k];
                changed = true;
              } else {
                delete newIndex[k];
                changed = true;
                prunedEmbeddings++;
              }
            }
            if (changed) {
              updates[key] = newIndex;
            }
          }
        }
        if (Object.keys(updates).length > 0) {
          chrome.storage.local.set(updates, () => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }
            resolve({ prunedEmbeddings });
          });
        } else {
          resolve({ prunedEmbeddings });
        }
      });
    });
  }
  async function migrateLegacyIndexToPerAccount() {
    return new Promise((resolve) => {
      chrome.storage.local.get(null, (items) => {
        const updates = {};
        const removals = [];
        const legacyEmbed = items[LEGACY_EMBEDDING_KEY];
        if (legacyEmbed && typeof legacyEmbed === "object") {
          const byAccount = {};
          for (const [storageId, vector] of Object.entries(legacyEmbed)) {
            const acctId = storageId.split(":")[0];
            if (!acctId) continue;
            if (!byAccount[acctId]) byAccount[acctId] = {};
            byAccount[acctId][storageId] = vector;
          }
          for (const [acctId, entries] of Object.entries(byAccount)) {
            const key = `${EMBEDDING_KEY_PREFIX}${acctId}`;
            const existing = items[key] && typeof items[key] === "object" ? items[key] : {};
            updates[key] = { ...entries, ...existing };
          }
          removals.push(LEGACY_EMBEDDING_KEY);
        }
        if (Object.keys(updates).length === 0 && removals.length === 0) {
          resolve();
          return;
        }
        chrome.storage.local.set(updates, () => {
          if (chrome.runtime.lastError) {
            resolve();
            return;
          }
          if (removals.length > 0) {
            chrome.storage.local.remove(removals, () => resolve());
          } else {
            resolve();
          }
        });
      });
    });
  }
  async function putEmbedding(storageId, vector) {
    const accountId = storageId.split(":")[0];
    const accountKey = `${EMBEDDING_KEY_PREFIX}${accountId}`;
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(accountKey, (result) => {
        const index = result[accountKey] && typeof result[accountKey] === "object" ? result[accountKey] : {};
        for (const [k, v] of Object.entries(index)) {
          if (Array.isArray(v)) index[k] = encodeEmbedding(v);
        }
        index[storageId] = encodeEmbedding(vector);
        chrome.storage.local.set({ [accountKey]: index }, () => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve();
        });
      });
    });
  }
  async function getSemanticSettings() {
    const data = await chrome.storage.local.get(SEMANTIC_SETTINGS_KEY);
    return data[SEMANTIC_SETTINGS_KEY] ?? null;
  }
  async function saveSemanticSettings(settings) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ [SEMANTIC_SETTINGS_KEY]: settings }, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      });
    });
  }
  window.getAllEmbeddings = getAllEmbeddings;
  window.getAllEmbeddingsForAccount = getAllEmbeddingsForAccount;
  window.putEmbedding = putEmbedding;
  window.deleteEmbeddingsForAccount = deleteEmbeddingsForAccount;
  window.pruneOrphanedIndexEntries = pruneOrphanedIndexEntries;
  window.migrateLegacyIndexToPerAccount = migrateLegacyIndexToPerAccount;
  window.getSemanticSettings = getSemanticSettings;
  window.saveSemanticSettings = saveSemanticSettings;
})();
