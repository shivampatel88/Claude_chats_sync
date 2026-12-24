"use strict";
(() => {
  const PREFIX = "[CCT-Search]";
  const cctLog = (...args) => console.log(PREFIX, ...args);
  const cctWarn = (...args) => console.warn(PREFIX, ...args);
  class RateLimitError extends Error {
    constructor(status) {
      super(`Rate limit or forbidden: ${status}`);
      this.name = "RateLimitError";
      this.status = status;
    }
  }
  function extractTextFromMessage(message) {
    if (typeof message.text === "string" && message.text) {
      return message.text;
    }
    if (typeof message.content === "string" && message.content) {
      return message.content;
    }
    if (Array.isArray(message.content)) {
      return message.content.filter((block) => block.type === "text" || typeof block.text === "string").map((block) => block.text || "").join("\n");
    }
    return "";
  }
  async function fetchChatContent(orgId, chatId) {
    cctLog(`Fetching chat content for ${chatId}...`);
    try {
      const res = await fetch(
        `https://claude.ai/api/organizations/${orgId}/chat_conversations/${chatId}?tree=true&rendering_mode=messages&render_all_tools=true`,
        { credentials: "include", headers: { Accept: "application/json" } }
      );
      if (res.status === 403 || res.status === 429) {
        throw new RateLimitError(res.status);
      }
      if (res.status === 404) {
        cctWarn(`Chat ${chatId} not found (404)`);
        return null;
      }
      if (!res.ok) {
        cctWarn(`Chat ${chatId} returned status ${res.status}`);
        return null;
      }
      const data = await res.json();
      const messages = data.chat_messages;
      if (!Array.isArray(messages) || messages.length === 0) {
        return null;
      }
      const firstHumanMsg = messages.find((m) => m.sender === "human");
      const firstMsg = firstHumanMsg ?? messages[0];
      const lastMsg = messages[messages.length - 1];
      let firstText = extractTextFromMessage(firstMsg).trim();
      let lastText = extractTextFromMessage(lastMsg).trim();
      if (firstText.length > 2e3) firstText = firstText.slice(0, 2e3);
      if (lastText.length > 2e3) lastText = lastText.slice(0, 2e3);
      cctLog(`Successfully fetched chat content for ${chatId}`);
      return { firstMessage: firstText, lastMessage: lastText };
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      cctWarn(`Error fetching chat ${chatId}:`, err);
      return null;
    }
  }
  class IndexingQueue {
    constructor() {
      this.key = "indexingQueue";
      this.delayMs = 2500;
      this.rateLimitPauseMs = 5 * 60 * 1e3;
      // 5 minutes
      this.processNextTimeout = null;
      this.isProcessing = false;
      // Phase B: semantic embedding settings (loaded once at start(), never persisted)
      this.semanticEnabled = false;
      this.semanticApiKey = null;
      this.embeddingError = null;
    }
    hasStorage() {
      try {
        return typeof chrome !== "undefined" && chrome.runtime && !!chrome.runtime.id && chrome.storage && !!chrome.storage.local;
      } catch (_) {
        return false;
      }
    }
    async loadState() {
      if (!this.hasStorage()) return null;
      try {
        const data = await chrome.storage.local.get([this.key]);
        return data[this.key] ?? null;
      } catch (_) {
        return null;
      }
    }
    async saveState(state) {
      if (!this.hasStorage()) return;
      try {
        await chrome.storage.local.set({ [this.key]: state });
      } catch (_) {
      }
    }
    // The popup cancels a run by removing the stored queue; a newer run replaces it.
    async isCancelled(state) {
      const stored = await this.loadState();
      return !stored || stored.runId !== state.runId;
    }
    // Saves a step's state unless its run was cancelled meanwhile; returns whether it did.
    async saveIfCurrent(state) {
      if (await this.isCancelled(state)) return false;
      await this.saveState(state);
      return true;
    }
    // Called after each index write, for a cancellation that landed during it. The popup
    // removes the queue and then the account's index, but a write rewrites the whole index
    // as it read it, so it can bring back every record: delete them all again. If another
    // run is stored instead, nobody turned this account off and the record can stay.
    async undoWriteIfCancelled(state) {
      const stored = (await chrome.storage.local.get([this.key]))[this.key];
      if (stored) return stored.runId !== state.runId;
      await window.deleteChatContentForAccount?.(state.accountId);
      await window.deleteEmbeddingsForAccount?.(state.accountId);
      return true;
    }
    // Removes a cancelled run's state that a step saved just as the popup removed it.
    async discardRun(runId) {
      await navigator.locks.request("cct-indexing-queue", async () => {
        const state = await this.loadState();
        if (state && state.runId === runId) await chrome.storage.local.remove([this.key]);
      });
    }
    // Under the same lock as processNext(), so a step in flight can't overwrite the new run.
    // The lock isn't reentrant: never call start() or resume() from inside a step.
    async start(accountId, orgId, chatIds, updatedAtMap = {}, apiKey) {
      await navigator.locks.request(
        "cct-indexing-queue",
        () => this.startRun(accountId, orgId, chatIds, updatedAtMap, apiKey)
      );
      if (chatIds.length > 0) {
        this.resume();
      }
    }
    async startRun(accountId, orgId, chatIds, updatedAtMap, apiKey) {
      cctLog(`Starting queue for account ${accountId} with ${chatIds.length} chats`);
      this.semanticEnabled = false;
      this.semanticApiKey = null;
      this.embeddingError = null;
      const resolvedKey = apiKey || null;
      if (resolvedKey) {
        this.semanticEnabled = true;
        this.semanticApiKey = resolvedKey;
        cctLog(`Semantic embedding enabled for this queue run (key provided directly)`);
      } else if (window.getSemanticSettings) {
        const settings = await window.getSemanticSettings();
        if (settings && settings.enabled && settings.apiKey) {
          this.semanticEnabled = true;
          this.semanticApiKey = settings.apiKey;
          cctLog(`Semantic embedding enabled for this queue run (key from storage)`);
        }
      }
      const state = {
        runId: crypto.randomUUID(),
        accountId,
        orgId,
        pendingChatIds: [...chatIds],
        doneChatIds: [],
        failedChatIds: [],
        status: chatIds.length > 0 ? "running" : "complete",
        pausedAt: null,
        startedAt: Date.now(),
        updatedAtMap,
        embeddingError: null
      };
      await this.saveState(state);
    }
    forgetApiKey() {
      this.semanticApiKey = null;
      this.semanticEnabled = false;
    }
    resume() {
      if (this.isProcessing) return;
      navigator.locks.request("cct-indexing-queue", () => this._resumeAsync()).catch((err) => cctWarn("resume error:", err));
    }
    async _resumeAsync() {
      const state = await this.loadState();
      if (!state) return;
      if (state.status === "paused-ratelimited") {
        const cooldown = state.rateLimitCooldownMs ?? this.rateLimitPauseMs;
        const elapsed = Date.now() - (state.pausedAt ?? 0);
        if (elapsed < cooldown) {
          cctLog(
            `Queue is ratelimited, still in cooldown for ${Math.round((cooldown - elapsed) / 1e3)}s`
          );
          return;
        }
        cctLog(`Rate limit cooldown elapsed, resuming...`);
      }
      if (state.status !== "running" && state.status !== "paused-tab-hidden" && state.status !== "paused-ratelimited") {
        return;
      }
      if (!this.semanticApiKey && window.getSemanticSettings) {
        try {
          const settings = await window.getSemanticSettings();
          if (settings && settings.enabled && settings.apiKey) {
            this.semanticEnabled = true;
            this.semanticApiKey = settings.apiKey;
            this.embeddingError = null;
          }
        } catch (_) {
        }
      }
      state.status = "running";
      delete state.rateLimitCooldownMs;
      if (await this.saveIfCurrent(state)) this._scheduleNext(0);
    }
    _scheduleNext(delay) {
      if (this.processNextTimeout !== null) {
        clearTimeout(this.processNextTimeout);
      }
      this.processNextTimeout = setTimeout(() => this.processNext(), delay);
    }
    // Every open claude.ai tab runs its own IndexingQueue over the one stored queue state.
    // The lock (shared by all claude.ai tabs) makes each step — read state, fetch, write
    // the index, save state — atomic, so two tabs never take the same chat or drop each
    // other's index writes.
    async processNext() {
      await navigator.locks.request("cct-indexing-queue", () => this.processNextItem());
    }
    async processNextItem() {
      this.isProcessing = true;
      try {
        const state = await this.loadState();
        if (!state) return;
        if (state.status === "paused-ratelimited") {
          const cooldown = state.rateLimitCooldownMs ?? this.rateLimitPauseMs;
          const elapsed = Date.now() - (state.pausedAt ?? 0);
          if (elapsed >= cooldown) {
            cctLog(`Rate limit cooldown of ${cooldown}ms elapsed. Resuming queue...`);
            state.status = "running";
            delete state.rateLimitCooldownMs;
            if (!await this.saveIfCurrent(state)) return;
          } else {
            const remaining = cooldown - elapsed;
            this._scheduleNext(remaining);
            return;
          }
        }
        if (state.status !== "running") return;
        const currentStorage = await chrome.storage.local.get(["currentAccountId"]);
        if (currentStorage.currentAccountId && currentStorage.currentAccountId !== state.accountId) {
          cctWarn(`Active account switched (${state.accountId} -> ${currentStorage.currentAccountId}); aborting indexing queue.`);
          state.status = "idle";
          state.pendingChatIds = [];
          await this.saveIfCurrent(state);
          return;
        }
        if (document.hidden) {
          cctLog(`Tab is hidden; leaving the queue to visible tabs`);
          return;
        }
        if (!this.semanticApiKey && window.getSemanticSettings) {
          try {
            const settings = await window.getSemanticSettings();
            if (settings && settings.enabled && settings.apiKey) {
              this.semanticEnabled = true;
              this.semanticApiKey = settings.apiKey;
              this.embeddingError = null;
            }
          } catch (_) {
          }
        }
        if (state.pendingChatIds.length === 0) {
          cctLog(`Queue complete!`);
          state.status = "complete";
          if (!await this.saveIfCurrent(state)) return;
          if (this.semanticEnabled && window.getSemanticSettings && window.saveSemanticSettings) {
            try {
              const settings = await window.getSemanticSettings();
              if (settings) {
                await window.saveSemanticSettings({ ...settings, lastEmbeddedAt: Date.now() });
              }
            } catch (_) {
            }
          }
          return;
        }
        const wait = (state.lastProcessedAt ?? 0) + this.delayMs - Date.now();
        if (wait > 0) {
          this._scheduleNext(wait);
          return;
        }
        const chatId = state.pendingChatIds.shift();
        const storageId = `${state.accountId}:${chatId}`;
        try {
          const content = await fetchChatContent(state.orgId, chatId);
          if (await this.isCancelled(state)) return;
          if (content) {
            const serverUpdatedAt = state.updatedAtMap[chatId] ?? 0;
            const { putChatContent, generateEmbedding, putEmbedding } = window;
            if (putChatContent) {
              await putChatContent({
                storageId,
                accountId: state.accountId,
                chatId,
                firstMessage: content.firstMessage,
                lastMessage: content.lastMessage,
                indexedAt: Date.now(),
                serverUpdatedAt
              });
              if (await this.undoWriteIfCancelled(state)) return;
            } else {
              cctWarn("putChatContent not available on window");
            }
            state.doneChatIds.push(chatId);
            if (this.semanticEnabled && this.semanticApiKey && this.embeddingError !== "invalid-key" && generateEmbedding && putEmbedding) {
              try {
                const embedText = (content.firstMessage + " " + content.lastMessage).trim().slice(0, 2e3);
                if (embedText.length > 0) {
                  cctLog(`Generating embedding for ${chatId}...`);
                  const vector = await generateEmbedding(embedText, this.semanticApiKey);
                  if (await this.isCancelled(state)) return;
                  if (vector && vector.length > 0) {
                    await putEmbedding(storageId, vector);
                    if (await this.undoWriteIfCancelled(state)) return;
                    cctLog(`Embedding stored for ${chatId}`);
                    this.embeddingError = null;
                  }
                }
              } catch (embErr) {
                const msg = embErr instanceof Error ? embErr.message : String(embErr);
                if (msg === "INVALID_KEY") {
                  cctWarn("Invalid Gemini API key \u2014 disabling embedding for this run");
                  this.embeddingError = "invalid-key";
                  state.embeddingError = "invalid-key";
                } else if (msg === "RATE_LIMITED") {
                  state.retryCounts = state.retryCounts || {};
                  const embKey = `emb_${chatId}`;
                  const attempts = (state.retryCounts[embKey] || 0) + 1;
                  state.retryCounts[embKey] = attempts;
                  if (attempts <= 3) {
                    cctWarn(`Gemini rate limit hit (attempt ${attempts}/3) \u2014 backing off for 15s`);
                    state.doneChatIds.pop();
                    state.pendingChatIds.unshift(chatId);
                    state.status = "paused-ratelimited";
                    state.pausedAt = Date.now();
                    state.rateLimitCooldownMs = 15e3;
                    if (await this.saveIfCurrent(state)) this._scheduleNext(15e3);
                    return;
                  } else {
                    cctWarn(`Gemini rate limit persisted after ${attempts} attempts \u2014 disabling embeddings for this run`);
                    this.embeddingError = "rate-limited";
                    state.embeddingError = "rate-limited";
                  }
                } else {
                  cctWarn(`Embedding failed for ${chatId}:`, embErr);
                }
              }
            }
          } else {
            state.failedChatIds.push(chatId);
          }
        } catch (err) {
          if (err instanceof RateLimitError) {
            state.retryCounts = state.retryCounts || {};
            const attempts = (state.retryCounts[chatId] || 0) + 1;
            state.retryCounts[chatId] = attempts;
            if (err.status === 403) {
              const liveOrgId = await window.__cctInternal?.fetchOrganizationId?.();
              if (!liveOrgId || liveOrgId !== state.orgId) {
                cctWarn(`Session orgId changed or logged out on 403; aborting queue.`);
                state.status = "idle";
                state.pendingChatIds = [];
                await this.saveIfCurrent(state);
                return;
              }
            }
            if (attempts > 3) {
              cctWarn(`Chat ${chatId} exceeded max retries (${attempts}) on status ${err.status}; marking failed.`);
              state.failedChatIds.push(chatId);
            } else {
              cctWarn(`Rate limit hit (attempt ${attempts}/3), pausing for 5 minutes...`);
              state.pendingChatIds.unshift(chatId);
              state.status = "paused-ratelimited";
              state.pausedAt = Date.now();
              state.rateLimitCooldownMs = this.rateLimitPauseMs;
              if (await this.saveIfCurrent(state)) this._scheduleNext(this.rateLimitPauseMs);
              return;
            }
          } else {
            cctWarn(`Failed to process chat ${chatId}:`, err);
            state.failedChatIds.push(chatId);
          }
        }
        state.lastProcessedAt = Date.now();
        if (!await this.saveIfCurrent(state)) return;
        this._scheduleNext(this.delayMs);
      } finally {
        this.isProcessing = false;
      }
    }
    async getProgress() {
      const state = await this.loadState();
      if (!state) return { done: 0, total: 0, failed: 0, status: "idle" };
      return {
        done: state.doneChatIds.length,
        total: state.doneChatIds.length + state.pendingChatIds.length + state.failedChatIds.length,
        failed: state.failedChatIds.length,
        status: state.status
      };
    }
  }
  async function indexAccount(accountId, orgId, apiKey) {
    cctLog(`indexAccount called for account ${accountId}`);
    let effectiveApiKey = apiKey;
    if (!effectiveApiKey && window.getSemanticSettings) {
      try {
        const settings = await window.getSemanticSettings();
        if (settings && settings.enabled && settings.apiKey) {
          effectiveApiKey = settings.apiKey;
        }
      } catch (_) {
      }
    }
    const internalBridge = window.__cctInternal ?? {};
    if (!orgId) {
      if (internalBridge.fetchOrganizationId) {
        const fetched = await internalBridge.fetchOrganizationId();
        if (fetched) orgId = fetched;
      }
      if (!orgId) {
        cctWarn(`Could not fetch orgId`);
        return;
      }
    }
    const expectedAccountId = accountIdForOrg(orgId);
    const targetAccountId = expectedAccountId;
    if (accountId !== "all" && accountId !== expectedAccountId) {
      cctLog(`Re-targeting indexAccount from ${accountId} to active tab account ${targetAccountId}`);
    }
    if (!internalBridge.fetchRecentChats) {
      cctWarn(`fetchRecentChats not available on bridge`);
      return;
    }
    const recent = await internalBridge.fetchRecentChats();
    if (!recent) {
      cctWarn(`Could not fetch recent chats`);
      return;
    }
    if (accountIdForOrg(recent.orgId) !== targetAccountId) {
      cctWarn(`Chat list came from another account; indexing of ${targetAccountId} skipped`);
      return;
    }
    const recentChats = recent.chats;
    await internalBridge.trackMissingChats?.(recentChats, targetAccountId);
    let indexedRecords = [];
    if (window.getAllChatContentForAccount) {
      indexedRecords = await window.getAllChatContentForAccount(targetAccountId);
    }
    const indexedMap = /* @__PURE__ */ new Map();
    for (const record of indexedRecords) {
      indexedMap.set(record.chatId, record);
    }
    const existingEmbeddings = window.getAllEmbeddings ? await window.getAllEmbeddings() : {};
    const updatedAtMap = {};
    const chatIdsToProcess = [];
    for (const chat of recentChats) {
      const serverTime = chat.updatedAt ?? 0;
      updatedAtMap[chat.chatId] = serverTime;
      const existing = indexedMap.get(chat.chatId);
      const storageId = `${targetAccountId}:${chat.chatId}`;
      const hasEmbeddableContent = !existing || Boolean(((existing.firstMessage || "") + " " + (existing.lastMessage || "")).trim());
      const needsEmbedding = !!effectiveApiKey && !existingEmbeddings[storageId] && hasEmbeddableContent;
      const isUpToDate = existing && existing.serverUpdatedAt > 0 && existing.serverUpdatedAt === serverTime;
      if (isUpToDate && !needsEmbedding) {
        continue;
      }
      chatIdsToProcess.push(chat.chatId);
    }
    cctLog(`${chatIdsToProcess.length} chats need indexing out of ${recentChats.length}`);
    await queue.start(targetAccountId, orgId, chatIdsToProcess, updatedAtMap, effectiveApiKey);
  }
  async function waitForBridge() {
    const timeoutMs = 3e4;
    const pollMs = 100;
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      function check() {
        if (window.__cctInternal?.fetchRecentChats) {
          resolve();
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error("waitForBridge: timed out after 30 seconds"));
          return;
        }
        setTimeout(check, pollMs);
      }
      check();
    });
  }
  const queue = new IndexingQueue();
  window.__cctInternal = window.__cctInternal ?? {};
  window.__cctInternal.queue = queue;
  window.__cctInternal.indexAccount = indexAccount;
  const removedRunIds = /* @__PURE__ */ new Set();
  chrome.storage.onChanged.addListener((changes, areaName) => {
    const settings = areaName === "local" && changes.semanticSettings;
    if (settings && !settings.newValue?.apiKey) queue.forgetApiKey();
    const change = areaName === "local" && changes.indexingQueue;
    if (!change) return;
    const oldRunId = change.oldValue?.runId;
    const newRunId = change.newValue?.runId;
    if (!change.newValue && oldRunId) removedRunIds.add(oldRunId);
    if (newRunId && removedRunIds.has(newRunId)) {
      queue.discardRun(newRunId).catch((err) => cctWarn("discardRun error:", err));
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      queue.loadState().then((state) => {
        if (state && (state.status === "running" || state.status === "paused-tab-hidden")) {
          cctLog("Tab became visible, resuming queue...");
          queue.resume();
        }
      }).catch(() => {
      });
    }
  });
})();
