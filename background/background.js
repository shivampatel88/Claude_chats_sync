"use strict";

importScripts("../shared/shared.js");
importScripts("../shared/session-vault.js");
importScripts("../dist/shared/message-index.js");

// IMP-01: Background service worker that owns all chrome.storage.sync writes.
// This prevents the content script and popup from racing on chunk writes when both
// are active simultaneously (e.g. popup open while a scrape fires).
//
// Both the content script and popup send:
//   chrome.runtime.sendMessage({ type: 'SYNC_DATA', accounts: {...}, chats: {...} })
// and await the response { ok: true } / { ok: false, error: '...' }.
//
// The queue merges every write request, in order, on top of what is already synced;
// requests that arrive during a write are batched into the next one. Only a clear
// (CLEAR_TRACKED_DATA) drops the writes queued before it.

function mergeDeletedAccounts(base = {}, incoming = {}) {
  return { ...base, ...incoming };
}

const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

function gcTombstones(deletedAccounts = {}, accounts = {}, chats = {}) {
  const now = Date.now();
  const cleaned = { ...deletedAccounts };

  for (const [accId, tombstone] of Object.entries(deletedAccounts)) {
    const age = now - (tombstone.deletedAt || 0);
    if (age > TOMBSTONE_RETENTION_MS) {
      const hasAccount = Boolean(accounts[accId]);
      const hasChat = Object.values(chats).some(
        (chat) => chat.accountId === accId,
      );
      if (!hasAccount && !hasChat) {
        delete cleaned[accId];
      }
    }
  }

  return cleaned;
}

// Phase 2: tryDecodeJwtEmail() and extractEmailFromCookies() deleted.
// accountId is now derived from the API-confirmed orgId, not from email at all.
// Email is fetched via /api/account in content-script.js for display metadata only.
// The GET_ACCOUNT_EMAIL message handler has also been removed.

// Single writer for the shared local `accounts` / `chats` / `deletedChatIds` keys.
// Claude tabs, the popup and this worker each send the per-record changes they made
// (see diffRecords in shared.js); they are applied one at a time on top of the
// current stored value, so concurrent writers can't drop each other's updates.
let localWriteMutex = Promise.resolve();

function commitLocalChange({ accounts, chats, deletedChatIds, set } = {}) {
  const apply = async () => {
    const current = await chrome.storage.local.get(["accounts", "chats", "deletedChatIds"]);
    const next = { ...(set || {}) };
    if (accounts) next.accounts = applyRecordChange(current.accounts, accounts);
    if (chats) next.chats = applyRecordChange(current.chats, chats);
    if (deletedChatIds) {
      const ids = new Set(current.deletedChatIds || []);
      for (const id of deletedChatIds.add || []) ids.add(id);
      for (const id of deletedChatIds.remove || []) ids.delete(id);
      next.deletedChatIds = [...ids];
    }
    await chrome.storage.local.set(next);
  };
  const result = localWriteMutex.then(apply, apply);
  localWriteMutex = result.catch(() => {});
  return result;
}

let syncInProgress = false;
const syncQueue = [];
let vaultSwapMutex = Promise.resolve();

// Versions up to 6.4 left cookies here to restore after an interrupted account sync. Scripts
// on claude.ai can write to local storage, so never act on it: it could log the browser into
// someone else's session.
chrome.storage.local.remove(["vaultSwapRecoveryJournal"]).catch(() => {});

function withVaultLock(fn) {
  const next = vaultSwapMutex.then(fn, fn);
  vaultSwapMutex = next.catch(() => {});
  return next;
}

function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

// Structured logging for the background service worker (visible in chrome://extensions → service worker)
// bgLog is silenced when developer mode is OFF (devMode key not set in chrome.storage.local);
// bgWarn always reports, so real problems show up in bug reports.
// Toggle dev mode by clicking the popup title 5 times.
const BGT = "[CCT-BG]";
const _noop = () => {};
let bgLog  = _noop;
const bgWarn = (...a) => console.warn(BGT, ...a);

// Default to silent; enable logging only when devMode is confirmed true.
(async () => {
  try {
    const result = await chrome.storage.local.get(["devMode"]);
    if (result.devMode) {
      bgLog  = (...a) => console.log(BGT, ...a);
    }
  } catch (_) {}
})();

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.devMode) {
    bgLog  = changes.devMode.newValue ? (...a) => console.log(BGT, ...a) : _noop;
  }
});

// ─── declarativeNetRequest: login_hint injection ──────────────────────────────
// When the user switches accounts, we register a dynamic DNR rule that appends
// login_hint=<email> to the Google OAuth URL. This causes Google to pre-select
// the right account on the chooser screen (or skip the chooser entirely).
// The rule is removed immediately after login completes or is cancelled.
const LOGIN_HINT_RULE_ID = 1001; // arbitrary stable ID for our single dynamic rule
const LOGIN_HINT_URL_REGEX =
  "^https://accounts\\.google\\.com/o/oauth2/[^?]*\\?(.*&)?redirect_uri=" +
  "(https(%3A|:)(%2F|/){2}|storagerelay(%3A|:)(%2F|/){2}https(%2F|/))" +
  "claude\\.ai(%2F|/|%3F|\\?|&|$)";

let loginHintTimer = null;

async function setLoginHintRule(email) {
  if (!email || typeof chrome.declarativeNetRequest === "undefined") return;
  if (loginHintTimer) clearTimeout(loginHintTimer);
  try {
    // Remove any existing rule first (idempotent).
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [LOGIN_HINT_RULE_ID],
    });
    await chrome.declarativeNetRequest.updateDynamicRules({
      addRules: [
        {
          id: LOGIN_HINT_RULE_ID,
          priority: 1,
          action: {
            type: "redirect",
            redirect: {
              transform: {
                queryTransform: {
                  addOrReplaceParams: [{ key: "login_hint", value: email }],
                },
              },
            },
          },
          condition: {
            // v2 and legacy Google OAuth endpoints, only when redirect_uri returns to
            // claude.ai (https or GIS storagerelay), so other sites' Google sign-ins
            // are never handed the hint.
            regexFilter: LOGIN_HINT_URL_REGEX,
            excludedInitiatorDomains: ["accounts.google.com"],
            resourceTypes: ["main_frame", "sub_frame"],
          },
        },
      ],
    });
    bgLog("🔑 login_hint rule set for:", email);
    loginHintTimer = setTimeout(clearLoginHintRule, 60000);
  } catch (err) {
    bgWarn("⚠️ setLoginHintRule error:", err && err.message);
  }
}

async function clearLoginHintRule() {
  if (loginHintTimer) {
    clearTimeout(loginHintTimer);
    loginHintTimer = null;
  }
  if (typeof chrome.declarativeNetRequest === "undefined") return;
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [LOGIN_HINT_RULE_ID],
    });
    bgLog("🔑 login_hint rule cleared.");
  } catch (err) {
    bgWarn("⚠️ clearLoginHintRule error:", err && err.message);
  }
}

// Clear any stale login_hint rule left from a previous session.
clearLoginHintRule();

// ─── declarativeNetRequest: per-request cookie for background vault sync ─────
// VAULT_SYNC_ACCOUNT must call Claude's API as a *different* account than the one
// the browser is logged into. Swapping the shared cookie jar made every open
// claude.ai tab briefly act as that account (mis-attributed scrapes, deleted
// chats). Instead, this session rule sets the Cookie header only on requests the
// service worker itself makes (no tab), so the browser's session is never touched.
const VAULT_COOKIE_RULE_ID = 1002;

function claudeCookieHeader(cookies) {
  const nowSec = Date.now() / 1000;
  return cookies
    .filter((c) => c.domain === "claude.ai" || c.domain === ".claude.ai")
    .filter((c) => typeof c.expirationDate !== "number" || c.expirationDate > nowSec)
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

async function setVaultCookieRule(cookieHeader) {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [VAULT_COOKIE_RULE_ID],
    addRules: [
      {
        id: VAULT_COOKIE_RULE_ID,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [{ header: "cookie", operation: "set", value: cookieHeader }],
        },
        condition: {
          requestDomains: ["claude.ai"],
          initiatorDomains: [chrome.runtime.id],
          tabIds: [chrome.tabs.TAB_ID_NONE],
        },
      },
    ],
  });
}

function clearVaultCookieRule() {
  return chrome.declarativeNetRequest
    .updateSessionRules({ removeRuleIds: [VAULT_COOKIE_RULE_ID] })
    .catch((err) => bgWarn("⚠️ clearVaultCookieRule error:", err && err.message));
}

// A worker killed mid-sync would leave the rule installed until browser restart.
clearVaultCookieRule();

// Asks Claude whether it still accepts a saved session, without touching the cookie jar.
// Only a definite refusal counts: a 403 with an HTML body may be a Cloudflare challenge,
// and being offline says nothing about the session. Call it under the vault lock.
async function isSessionRejected(cookies) {
  try {
    await setVaultCookieRule(claudeCookieHeader(cookies));
    const res = await fetchWithTimeout("https://claude.ai/api/organizations", {
      credentials: "omit",
      headers: { Accept: "application/json" },
    });
    if (res.status === 401) return true;
    if (res.status !== 403) return false;
    await res.json(); // throws on an HTML body
    return true;
  } catch (err) {
    bgLog("Session check inconclusive:", err && err.message);
    return false;
  } finally {
    await clearVaultCookieRule();
  }
}

// What the extension's scripts inside web pages may ask for. Everything else (switching
// accounts, syncing another account, clearing data) is for the extension's own pages only,
// so a compromised claude.ai tab can't use the other saved logins.
const CONTENT_SCRIPT_MESSAGES = {
  "https://claude.ai": new Set([
    "COMMIT_LOCAL", "SYNC_DATA", "RESURRECT_ACCOUNT", "VAULT_CAPTURE_SESSION", "CLEAR_LOGIN_HINT", "GENERATE_EMBEDDING",
    "INDEX_CHAT", "LIST_INDEXED_CHATS",
  ]),
  "https://accounts.google.com": new Set(["CLEAR_LOGIN_HINT"]),
};

self.cctMessages.migrateFromLocalStorage().catch((err) => bgWarn("Moving the old search index failed:", err));

// Stores a scanned chat, unless its scan was cancelled. The popup cancels one by removing
// the queue and then deleting the account's index, so look again after writing: a write
// that landed after that delete is taken back. Resolves to whether the scan goes on.
async function indexChat({ runId, chat }) {
  const storedQueue = async () => (await chrome.storage.local.get("indexingQueue")).indexingQueue;
  const before = await storedQueue();
  if (!before || before.runId !== runId) return false;
  await self.cctMessages.put(chat);
  const after = await storedQueue();
  if (!after) await self.cctMessages.deleteChat(`${chat.accountId}:${chat.chatId}`);
  return Boolean(after && after.runId === runId);
}

function isAllowedSender(message, sender) {
  if (!sender || sender.id !== chrome.runtime.id || !sender.url) return false;
  if (sender.url.startsWith(chrome.runtime.getURL(""))) return true;
  const allowed = CONTENT_SCRIPT_MESSAGES[new URL(sender.url).origin];
  return Boolean(allowed && allowed.has(message.type));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isAllowedSender(message, sender)) {
    sendResponse({ ok: false, error: "Not allowed from this page" });
    return false;
  }
  // COMMIT_LOCAL: apply a writer's per-record changes to local accounts/chats
  if (message.type === "COMMIT_LOCAL") {
    commitLocalChange(message.change).then(
      () => sendResponse({ ok: true }),
      (err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }),
    );
    return true;
  }

  // INDEX_CHAT, LIST_INDEXED_CHATS: message search, for the claude.ai tab running a scan.
  // It can add chats and see which ones are indexed, but not read their text.
  if (message.type === "INDEX_CHAT" || message.type === "LIST_INDEXED_CHATS") {
    const work = message.type === "INDEX_CHAT"
      ? indexChat(message).then((stored) => ({ ok: true, stored }))
      : self.cctMessages.list(message.accountId).then((chats) => ({ ok: true, chats }));
    work.then(sendResponse, (err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }

  // CLEAR_TRACKED_DATA: the popup's "Clear tracked data". Each part goes through the
  // writer that owns it, so no write already in flight can land after the clear. The
  // vault lock is held throughout: a running VAULT_SYNC_ACCOUNT finishes (and writes its
  // chats) first, instead of writing them back after local and synced data were cleared.
  if (message.type === "CLEAR_TRACKED_DATA") {
    withVaultLock(async () => {
      const clearLocal = () => {
        const remove = () => chrome.storage.local.remove(message.localKeys || []);
        const localCleared = localWriteMutex.then(remove, remove);
        localWriteMutex = localCleared.catch(() => {});
        return localCleared;
      };
      const cleared = await new Promise((resolve) => {
        syncQueue.push({ clear: true, clearLocal, resolve });
        processQueue();
      });
      if (!cleared.ok) throw new Error(cleared.error);

      await self.cctMessages.clear();
      await self.CctVault.clearVault();
      sendResponse({ ok: true });
    }).catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }

  // Phase 1: Tombstone resurrection
  if (message.type === "RESURRECT_ACCOUNT") {
    const { accountId } = message;
    bgLog("🌱 RESURRECT_ACCOUNT:", accountId);
    (async () => {
      try {
        const data = await chrome.storage.sync.get([SYNC_KEYS.deletedAccounts]);
        const deletedAccounts = data[SYNC_KEYS.deletedAccounts] || {};
        if (deletedAccounts[accountId]) {
          delete deletedAccounts[accountId];
          await chrome.storage.sync.set({
            [SYNC_KEYS.deletedAccounts]: deletedAccounts,
          });
          bgLog("🌱 Tombstone removed from sync for", accountId);
        } else {
          bgLog("🌱 No tombstone found for", accountId, "— nothing to remove");
        }
        sendResponse({ ok: true });
      } catch (err) {
        bgWarn("🌱 RESURRECT_ACCOUNT error:", err);
        sendResponse({
          ok: false,
          error: err && err.message ? err.message : String(err),
        });
      }
    })();
    return true;
  }

  // SET_LOGIN_HINT: install a declarativeNetRequest rule to inject login_hint
  // into the Google OAuth redirect URL before the browser navigates to accounts.google.com.
  if (message.type === "SET_LOGIN_HINT") {
    const { email } = message;
    bgLog("🔑 SET_LOGIN_HINT:", email);
    (async () => {
      await setLoginHintRule(email);
      sendResponse({ ok: true });
    })();
    return true;
  }

  // CLEAR_LOGIN_HINT: remove the declarativeNetRequest rule (login complete or cancelled).
  if (message.type === "CLEAR_LOGIN_HINT") {
    bgLog("🔑 CLEAR_LOGIN_HINT");
    (async () => {
      await clearLoginHintRule();
      sendResponse({ ok: true });
    })();
    return true;
  }

  // VAULT_CAPTURE_SESSION: captures active session into vault
  if (message.type === "VAULT_CAPTURE_SESSION") {
    const { accountId, email, orgId } = message;
    withVaultLock(async () => {
      try {
        if (self.CctVault && accountId) {
          const res = await self.CctVault.captureSession(accountId, email, orgId);
          sendResponse({ ok: Boolean(res), count: res?.cookies?.length || 0 });
          return;
        }
        sendResponse({ ok: false, error: "Vault not available or missing accountId" });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    });
    return true;
  }

  // VAULT_RESTORE_SESSION: restores saved session into browser cookie jar, unless it has expired
  if (message.type === "VAULT_RESTORE_SESSION") {
    const { accountId } = message;
    withVaultLock(async () => {
      try {
        if (self.CctVault && accountId) {
          const res = await self.CctVault.restoreSession(accountId, isSessionRejected);
          sendResponse(res);
          return;
        }
        sendResponse({ ok: false, error: "Vault not available or missing accountId" });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    });
    return true;
  }

  // VAULT_SYNC_ACCOUNT: fetches the account's conversations from Claude's API using its vaulted
  // cookies (attached by the DNR rule above, so the browser's cookie jar is never touched)
  // and syncs them to storage.
  if (message.type === "VAULT_SYNC_ACCOUNT") {
    const { targetAccountId } = message;
    bgLog(`⚡ VAULT_SYNC_ACCOUNT requested for: ${targetAccountId}`);
    withVaultLock(async () => {
      if (!self.CctVault) {
        sendResponse({ ok: false, error: "Session vault not loaded" });
        return;
      }
      const targetSession = await self.CctVault.getSession(targetAccountId);
      const data = await chrome.storage.local.get(["currentAccountId", "accounts", "chats"]);

      if (!targetSession || !Array.isArray(targetSession.cookies) || targetSession.cookies.length === 0) {
        sendResponse({
          ok: false,
          needsLogin: true,
          error: "No active session in vault for this account. Please open this account once to initialize the session vault.",
        });
        return;
      }

      const activeAccountId = data.currentAccountId;
      const isAlreadyActive = Boolean(activeAccountId && activeAccountId === targetAccountId);
      // Already-active account: the browser's own cookies are right. Otherwise send the
      // vaulted cookies via the DNR rule and keep the browser's cookie jar out of it.
      const credentials = isAlreadyActive ? "include" : "omit";

      let targetOrgId = targetSession.orgId;
      let newChatsCount = 0;

      try {
        if (!isAlreadyActive) {
          // 1. Attach the target account's cookies to this worker's requests only
          await setVaultCookieRule(claudeCookieHeader(targetSession.cookies));
        }

        // 2. Resolve organization UUID if missing
        if (!targetOrgId) {
          try {
            const orgRes = await fetchWithTimeout("https://claude.ai/api/organizations", {
              credentials,
              headers: { Accept: "application/json" },
            });
            if (orgRes.status === 401 || orgRes.status === 403) {
              await self.CctVault.markSessionExpired(targetAccountId);
              sendResponse({
                ok: false,
                expired: true,
                error: "Session expired for target account. Please re-authenticate.",
              });
              return;
            }
            if (orgRes.ok) {
              const orgData = await orgRes.json();
              const orgs = Array.isArray(orgData) ? orgData : orgData.organizations || [];
              const vaultedOrg = targetSession.cookies.find((c) => c.name === "lastActiveOrg");
              const org = pickActiveOrg(orgs, vaultedOrg && vaultedOrg.value);
              if (org && (org.uuid || org.id)) {
                targetOrgId = org.uuid || org.id;
                await self.CctVault.updateSession(targetAccountId, { orgId: targetOrgId });
              }
            }
          } catch (orgErr) {
            bgWarn("Failed to resolve orgId during vault sync:", orgErr);
          }
        }

        if (!targetOrgId) {
          sendResponse({ ok: false, error: "Could not resolve organization ID for account." });
          return;
        }

        // 3. Fetch conversations from Claude REST API (every page)
        const { response: convRes, conversations: rawConvs } = await fetchAllConversations((offset) =>
          fetchWithTimeout(
            `https://claude.ai/api/organizations/${targetOrgId}/chat_conversations?limit=100&offset=${offset}`,
            { credentials, headers: { Accept: "application/json" } }
          )
        );

        if (convRes && (convRes.status === 401 || convRes.status === 403)) {
          await self.CctVault.markSessionExpired(targetAccountId);
          sendResponse({
            ok: false,
            expired: true,
            error: "Session expired for target account. Please re-authenticate.",
          });
          return;
        }

        if (!rawConvs) {
          sendResponse({ ok: false, error: `Claude API returned status ${convRes.status}` });
          return;
        }

        const incomingChats = {};
        const now = Date.now();
        for (const c of rawConvs) {
          const chatId = c.uuid || c.id;
          if (!chatId) continue;
          const storageId = `${targetAccountId}:${chatId}`;
          const title = (c.name || c.title || "Untitled Chat").trim();
          const updatedAt = c.updated_at ? new Date(c.updated_at).getTime() : now;
          incomingChats[storageId] = {
            storageId,
            chatId,
            accountId: targetAccountId,
            title,
            url: `https://claude.ai/chat/${chatId}`,
            firstSeen: updatedAt || now,
            lastSeen: now,
            serverUpdatedAt: updatedAt || null,
          };
        }

        // 4. Merge new chats into storage and sync
        const accounts = data.accounts || {};
        const targetAccount = {
          ...(accounts[targetAccountId] || {
            accountId: targetAccountId,
            email: targetSession.email || null,
            displayName: targetSession.email ? targetSession.email.split("@")[0] : "Claude Account",
            firstSeen: now,
          }),
          lastSeen: now,
        };

        // Dual-write into local storage immediately. mergeChats keeps what is already
        // stored for these chats (firstSeen, sidebar position, section bucket).
        const localChats = data.chats || {};
        await commitLocalChange({
          accounts: diffRecords(accounts, { ...accounts, [targetAccountId]: targetAccount }),
          chats: diffRecords(localChats, mergeChats(localChats, incomingChats)),
        });

        // Queue write via existing sync pipeline and await completion before responding
        await new Promise((resolve) => {
          syncQueue.push({
            accounts: { [targetAccountId]: targetAccount },
            chats: incomingChats,
            deletedAccounts: {},
            deletedChatIds: [],
            resolve,
          });
          processQueue();
        });

        newChatsCount = Object.keys(incomingChats).length;
        bgLog(`✅ VAULT_SYNC_ACCOUNT completed: synced ${newChatsCount} chats for ${targetAccountId}`);
        sendResponse({ ok: true, syncedCount: newChatsCount, targetAccountId });
      } catch (syncErr) {
        bgWarn("VAULT_SYNC_ACCOUNT error:", syncErr);
        sendResponse({ ok: false, error: syncErr && syncErr.message ? syncErr.message : String(syncErr) });
      } finally {
        if (!isAlreadyActive) {
          // 5. Stop attaching the target account's cookies
          await clearVaultCookieRule();
        }
      }
    }).catch((err) => {
      // Anything that failed before the try above (e.g. reading the vault) still answers.
      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
    });
    return true;
  }

  // GENERATE_EMBEDDING: execute Gemini embedding fetch in privileged background context (bypasses content-script CORS)
  if (message.type === "GENERATE_EMBEDDING") {
    const { text, apiKey } = message;
    (async () => {
      if (!text || !text.trim()) {
        sendResponse({ ok: true, values: [] });
        return;
      }
      if (!apiKey) {
        sendResponse({ ok: false, error: "INVALID_KEY" });
        return;
      }
      try {
        const truncated = text.length > 2000 ? text.slice(0, 2000) : text;
        const res = await fetchWithTimeout(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
              model: "models/gemini-embedding-001",
              content: { parts: [{ text: truncated }] },
              outputDimensionality: 768,
            }),
          },
          15000
        );

        if (res.status === 401 || res.status === 403) {
          sendResponse({ ok: false, error: "INVALID_KEY" });
          return;
        }
        if (res.status === 429) {
          sendResponse({ ok: false, error: "RATE_LIMITED" });
          return;
        }
        if (!res.ok) {
          const errBody = await res.text().catch(() => "");
          bgWarn("Gemini API error:", res.status, errBody);
          if (res.status === 400 && (errBody.includes("API_KEY_INVALID") || errBody.includes("API key not valid"))) {
            sendResponse({ ok: false, error: "INVALID_KEY" });
            return;
          }
          sendResponse({ ok: false, error: `Gemini API error: ${res.status}${errBody ? ' - ' + errBody.slice(0, 200) : ''}` });
          return;
        }

        const data = await res.json();
        const values = data && data.embedding && data.embedding.values ? data.embedding.values : [];
        sendResponse({ ok: true, values });
      } catch (fetchErr) {
        bgWarn("GENERATE_EMBEDDING fetch exception:", fetchErr);
        sendResponse({ ok: false, error: fetchErr && fetchErr.message ? fetchErr.message : String(fetchErr) });
      }
    })();
    return true;
  }

  if (message.type !== "SYNC_DATA") return false;
  bgLog(`🔄 SYNC_DATA queued (queue depth: ${syncQueue.length + 1})`);
  syncQueue.push({
    accounts: message.accounts,
    chats: message.chats,
    deletedAccounts: message.deletedAccounts,
    deletedChatIds: message.deletedChatIds,
    resolve: sendResponse,
  });
  processQueue();
  return true;
});

async function processQueue() {
  if (syncInProgress || syncQueue.length === 0) return;
  syncInProgress = true;

  const batch = [...syncQueue];
  syncQueue.length = 0;
  bgLog(`🔄 processQueue: processing ${batch.length} item(s)`);

  try {
    // Synced data goes first: an open popup merges it into local data whenever that changes,
    // so clearing local data first would let the popup copy the synced chats back.
    const clears = batch.filter((item) => item.clear);
    if (clears.length > 0) {
      await clearSyncedData();
      for (const item of clears) await item.clearLocal();
      // Writes queued up to here carry data from before the clear.
      batch.push(...syncQueue.filter((item) => !item.clear));
      syncQueue.splice(0, syncQueue.length, ...syncQueue.filter((item) => item.clear));
    }
    const writes = clears.length > 0 ? [] : batch;

    let prunedCount = 0;
    if (writes.length > 0) {
      const synced = await readSyncedData();
      let currentAccounts = { ...synced.accounts };
      let currentChats = { ...synced.chats };
      let currentDeleted = { ...synced.deletedAccounts };

      for (const item of writes) {
        currentDeleted = mergeDeletedAccounts(
          currentDeleted,
          item.deletedAccounts,
        );
        currentAccounts = mergeAccounts(
          currentAccounts,
          item.accounts,
          currentDeleted,
        );
        currentChats = mergeChats(currentChats, item.chats, currentDeleted);
        if (item.deletedChatIds) {
          for (const id of item.deletedChatIds) {
            delete currentChats[id];
          }
        }
      }

      currentDeleted = gcTombstones(
        currentDeleted,
        currentAccounts,
        currentChats,
      );

      prunedCount = await doSyncWrite(
        currentAccounts,
        currentChats,
        currentDeleted,
      );
      bgLog(
        `🔄 processQueue done — accounts: ${Object.keys(currentAccounts).length}, chats: ${Object.keys(currentChats).length}, pruned: ${prunedCount}`,
      );
    }

    for (const item of batch) {
      if (typeof item.resolve === "function") {
        item.resolve({ ok: true, prunedCount });
      }
    }
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    bgWarn("🔄 processQueue error:", errMsg);
    for (const item of batch) {
      if (typeof item.resolve === "function") {
        item.resolve({ ok: false, error: errMsg });
      }
    }
  } finally {
    syncInProgress = false;
    processQueue();
  }
}

// "Clear tracked data": removes the synced accounts and chats but keeps the account
// deletion tombstones, so accounts deleted on other profiles can't come back from them.
async function clearSyncedData() {
  const header = await chrome.storage.sync.get([SYNC_KEYS.meta]);
  const chunkCount = Number((header[SYNC_KEYS.meta] || {}).chatChunkCount || 0);
  const keys = [SYNC_KEYS.accounts, SYNC_KEYS.meta];
  for (let i = 0; i < chunkCount; i++) {
    keys.push(`${SYNC_KEYS.chatPrefix}${i}`, `${SYNC_KEYS.chatPrefix}${i}_a`, `${SYNC_KEYS.chatPrefix}${i}_b`);
  }
  await chrome.storage.sync.remove(keys);
}

async function doSyncWrite(accounts, chats, deletedAccounts) {
  // Read the current meta to know how many chunks to clean up
  let previousChunkCount = 0;
  try {
    const header = await chrome.storage.sync.get([SYNC_KEYS.meta]);
    previousChunkCount = Number(
      (header[SYNC_KEYS.meta] || {}).chatChunkCount || 0,
    );
  } catch (_) {
    /* if read fails, proceed with 0 */
  }

  // 3. Before writing sync, remove accounts and chats whose account ID is tombstoned.
  const filteredAccounts = {};
  for (const [accId, acc] of Object.entries(accounts || {})) {
    if (!isAccountDeleted(accId, deletedAccounts)) {
      filteredAccounts[accId] = acc;
    }
  }
  const filteredChats = {};
  for (const [storageId, chat] of Object.entries(chats || {})) {
    if (!isAccountDeleted(chat.accountId, deletedAccounts)) {
      filteredChats[storageId] = chat;
    }
  }

  // Sanitise accounts: keep only the known fields to prevent old-version field bloat
  // from accumulating across sync cycles and eventually overflowing the 8192-byte key limit.
  const sanitisedAccounts = {};
  for (const [accId, acc] of Object.entries(filteredAccounts)) {
    sanitisedAccounts[accId] = {
      accountId: acc.accountId,
      email: acc.email || null,
      displayName: acc.displayName || "",
      color: acc.color || "#4A90D9",
      firstSeen: acc.firstSeen || Date.now(),
      lastSeen: acc.lastSeen || Date.now(),
    };
  }

  // chrome.storage.sync holds ~100 KB in total. Keep the most recently seen chats and
  // leave out the oldest until the whole payload fits (with headroom). Otherwise one
  // oversized write failed every sync after it, since each retry merged the same chats in.
  const budget = (chrome.storage.sync.QUOTA_BYTES || 102400) * 0.9;
  let keptChats = Object.values(filteredChats).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  let chunks;
  let payload;
  for (;;) {
    chunks = makeChatChunks(keptChats);
    payload = {
      [SYNC_KEYS.accounts]: sanitisedAccounts,
      [SYNC_KEYS.deletedAccounts]: deletedAccounts,
      [SYNC_KEYS.meta]: {
        chatChunkCount: chunks.length,
        updatedAt: Date.now(),
        version: 2,
      },
    };
    chunks.forEach((chunk, index) => {
      payload[`${SYNC_KEYS.chatPrefix}${index}`] = chunk;
    });

    const bytes = Object.entries(payload).reduce((sum, [key, value]) => sum + utf8ByteLength(value, key), 0);
    if (bytes <= budget || keptChats.length === 0) break;
    // Drop the oldest in proportion to the overshoot (at least one), then re-measure.
    const overshoot = Math.max(1, Math.ceil((keptChats.length * (bytes - budget)) / bytes));
    keptChats = keptChats.slice(0, keptChats.length - overshoot);
  }
  const prunedCount = Object.keys(filteredChats).length - keptChats.length;

  // Pre-write guard: validate no single key exceeds Chrome's 8192-byte per-item limit.
  // If a value is too large, we split chat chunks further or skip the oversized key.
  const CHROME_ITEM_LIMIT = 8100; // 8192 with 92-byte safety margin
  const safePayload = {};
  const overflowKeys = [];
  for (const [key, value] of Object.entries(payload)) {
    const len = typeof utf8ByteLength === "function" ? utf8ByteLength(value, key) : JSON.stringify(value).length;
    if (len > CHROME_ITEM_LIMIT) {
      overflowKeys.push({ key, len });
    } else {
      safePayload[key] = value;
    }
  }

  if (overflowKeys.length > 0) {
    bgWarn(
      "⚠️  Pre-write overflow detected — keys too large for sync:",
      overflowKeys.map((k) => k.key + "(" + k.len + "B)").join(", "),
    );
    // For chat chunk overflows: re-chunk the offending chunks at half size
    for (const { key } of overflowKeys) {
      if (!key.startsWith(SYNC_KEYS.chatPrefix)) {
        bgWarn("⚠️  Non-chat key overflow, skipping:", key);
        continue;
      }
      const idx = parseInt(key.replace(SYNC_KEYS.chatPrefix, ""), 10);
      const oversizedChunk = chunks[idx] || [];
      const half = Math.ceil(oversizedChunk.length / 2);
      // Write as two smaller keys using a sub-index suffix
      const subA = oversizedChunk.slice(0, half);
      const subB = oversizedChunk.slice(half);
      safePayload[key + "_a"] = subA;
      if (subB.length > 0) safePayload[key + "_b"] = subB;
      bgWarn(
        "⚠️  Re-split chunk",
        key,
        "into",
        key + "_a",
        "(" + subA.length + ") and",
        key + "_b",
        "(" + subB.length + ")",
      );
    }
  }

  // Remove stale chunk keys (including any _a/_b split keys not in safePayload) before
  // writing: the quota counts everything stored, so leftover chunks from a larger
  // previous write could push this one over.
  const maxIdx = Math.max(previousChunkCount, chunks.length);
  const staleKeys = [];
  for (let i = 0; i < maxIdx; i++) {
    for (const suffix of ["", "_a", "_b"]) {
      const candidateKey = `${SYNC_KEYS.chatPrefix}${i}${suffix}`;
      if (!(candidateKey in safePayload)) {
        staleKeys.push(candidateKey);
      }
    }
  }
  if (staleKeys.length > 0) {
    await chrome.storage.sync.remove(staleKeys);
  }

  await chrome.storage.sync.set(safePayload);

  return prunedCount;
}
