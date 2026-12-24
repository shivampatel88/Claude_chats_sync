// shared/session-vault.js
// Saves the browser's Claude session cookies per account and restores them on an account switch.
// Compatible with both background service worker (self) and popup context (window).

"use strict";

(function (root) {
  const VAULT_STORAGE_KEY = "sessionVault";
  // Only Claude's own cookies. "anthropic.com" would also match console.anthropic.com
  // and the rest of anthropic.com, so every switch logged the user out of those sites.
  const CLAUDE_DOMAINS = ["claude.ai", "auth.anthropic.com"];
  const VTAG = "[CCT-VAULT]";

  function isClaudeCookie(cookie) {
    const host = (cookie.domain || "").replace(/^\./, "");
    return CLAUDE_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  }

  // Saved sessions live in this extension's IndexedDB, not chrome.storage.local:
  // content scripts can read chrome.storage.local, but not the extension's IndexedDB.
  const VAULT_DB = "cct-session-vault";

  function vaultStore(mode, operation) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(VAULT_DB, 1);
      open.onupgradeneeded = () => open.result.createObjectStore("vault");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction("vault", mode);
        const request = operation(tx.objectStore("vault"));
        tx.oncomplete = () => {
          db.close();
          resolve(request.result);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
  }

  async function readVault() {
    const stored = (await vaultStore("readonly", (s) => s.get(VAULT_STORAGE_KEY))) || {};
    // Earlier versions kept the vault in chrome.storage.local; move it out on first read.
    const legacy = (await chrome.storage.local.get(VAULT_STORAGE_KEY))[VAULT_STORAGE_KEY];
    if (!legacy) return stored;
    const merged = { ...legacy, ...stored };
    await writeVault(merged);
    await chrome.storage.local.remove(VAULT_STORAGE_KEY);
    return merged;
  }

  function writeVault(vault) {
    return vaultStore("readwrite", (s) => s.put(vault, VAULT_STORAGE_KEY));
  }

  const vLog = (...a) => console.log(VTAG, ...a);
  const vWarn = (...a) => console.warn(VTAG, ...a);

  /**
   * Clears all of Claude's authentication and session cookies (CLAUDE_DOMAINS only).
   */
  async function clearClaudeCookies() {
    if (typeof chrome === "undefined" || !chrome.cookies) return;
    try {
      for (const domain of CLAUDE_DOMAINS) {
        const cookies = await chrome.cookies.getAll({ domain });
        await Promise.all(
          cookies.map((cookie) => {
            const host = cookie.domain.startsWith(".")
              ? cookie.domain.slice(1)
              : cookie.domain;
            const path = cookie.path || "/";
            // The cookie's own host only: a www.<root> variant could remove a
            // same-named cookie belonging to another anthropic.com site.
            const urlVariants = [`https://${host}${path}`, `http://${host}${path}`];
            return Promise.all(
              urlVariants.map((url) =>
                chrome.cookies
                  .remove({ url, name: cookie.name, storeId: cookie.storeId })
                  .catch(() => {}),
              ),
            );
          }),
        );
      }
    } catch (err) {
      vWarn("Error clearing Claude cookies:", err);
    }
  }

  /**
   * Retrieves all current cookies for Claude and Anthropic domains from the browser cookie jar.
   */
  async function getActiveClaudeCookies() {
    if (typeof chrome === "undefined" || !chrome.cookies) return [];
    const all = [];
    for (const domain of CLAUDE_DOMAINS) {
      try {
        const list = await chrome.cookies.getAll({ domain });
        all.push(...list);
      } catch (err) {
        vWarn("Error reading cookies for domain", domain, err);
      }
    }
    // Deduplicate by name + domain + path
    const seen = new Set();
    const result = [];
    for (const c of all) {
      const key = `${c.domain}|${c.path}|${c.name}`;
      if (!seen.has(key)) {
        seen.add(key);
        result.push({
          name: c.name,
          value: c.value,
          domain: c.domain,
          hostOnly: Boolean(c.hostOnly),
          path: c.path,
          secure: c.secure,
          httpOnly: c.httpOnly,
          sameSite: c.sameSite,
          expirationDate: c.expirationDate,
          storeId: c.storeId,
          partitionKey: c.partitionKey,
        });
      }
    }
    return result;
  }

  /**
   * Injects an array of serialized cookie objects into the browser cookie jar.
   */
  async function injectCookies(cookies) {
    if (typeof chrome === "undefined" || !chrome.cookies || !Array.isArray(cookies)) {
      return 0;
    }
    let injected = 0;
    for (const c of cookies) {
      try {
        const host = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain;
        const protocol = c.secure ? "https:" : "http:";
        const isHostOnly = Boolean(c.hostOnly) || c.name.startsWith("__Host-");
        const cookiePath = c.name.startsWith("__Host-") ? "/" : (c.path || "/");
        const url = `${protocol}//${host}${cookiePath}`;
        const details = {
          url,
          name: c.name,
          value: c.value,
          path: cookiePath,
          secure: c.name.startsWith("__Host-") || c.name.startsWith("__Secure-") ? true : Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          storeId: c.storeId,
        };
        if (!isHostOnly && c.domain) {
          details.domain = c.domain;
        }
        if (c.sameSite && c.sameSite !== "unspecified") {
          details.sameSite = c.sameSite;
        }
        if (typeof c.expirationDate === "number") {
          details.expirationDate = c.expirationDate;
        }
        if (c.partitionKey) {
          details.partitionKey = c.partitionKey;
        }
        await chrome.cookies.set(details);
        injected++;
      } catch (err) {
        vWarn("Failed to inject cookie", c.name, err);
      }
    }
    return injected;
  }

  /**
   * Captures the current browser session cookies and saves them for the specified accountId.
   */
  async function captureSession(accountId, email = null, orgId = null) {
    if (!accountId) return null;
    const cookies = await getActiveClaudeCookies();
    if (cookies.length === 0) {
      vWarn("No cookies found to capture for account:", accountId);
      return null;
    }

    // Verify presence of session key
    const hasSessionKey = cookies.some((c) => c.name === "sessionKey" && c.value);
    if (!hasSessionKey) {
      vWarn("Active session does not contain sessionKey; skipping capture for", accountId);
      return null;
    }

    // Extract orgId from lastActiveOrg cookie
    const orgCookie = cookies.find((c) => c.name === "lastActiveOrg" && c.value);
    const activeCookieOrgId = orgCookie ? orgCookie.value : null;

    // Safety guard: prevent cross-contamination!
    if (orgId && activeCookieOrgId && orgId !== activeCookieOrgId) {
      vWarn(`Active browser session (${activeCookieOrgId}) does not match requested orgId (${orgId}); capture aborted.`);
      return null;
    }

    const resolvedOrgId = orgId || activeCookieOrgId;
    let targetAccountId = accountId;
    if (resolvedOrgId) {
      const canonicalAccountId = accountIdForOrg(resolvedOrgId);
      if (accountId.startsWith("acc_org_") && accountId !== canonicalAccountId) {
        vWarn(`Active browser session belongs to ${canonicalAccountId}, not ${accountId}; redirecting capture to canonical account.`);
        targetAccountId = canonicalAccountId;
      }
    }

    const vault = await readVault();

    const existing = vault[targetAccountId] || {};
    vault[targetAccountId] = {
      accountId: targetAccountId,
      orgId: resolvedOrgId || existing.orgId || null,
      email: email || existing.email || null,
      savedAt: Date.now(),
      expired: false,
      cookies,
    };

    await writeVault(vault);
    vLog(`💾 Session vault saved for ${targetAccountId} (${email || "no email"}) with ${cookies.length} cookies (orgId: ${resolvedOrgId || "unknown"})`);
    return vault[targetAccountId];
  }

  async function expiredResult(accountId) {
    await markSessionExpired(accountId);
    return { ok: false, expired: true, error: "Session expired for this account. Please log in again." };
  }

  /**
   * Restores a previously saved session for accountId into the browser cookie jar.
   * isRejected(cookies), if given, asks the server whether the session is still valid;
   * the worker passes it, the popup's direct fallback can't (it has no cookie rule).
   */
  async function restoreSession(accountId, isRejected = null) {
    if (!accountId) return { ok: false, error: "NO_ACCOUNT_ID" };
    const vault = await readVault();
    const session = vault[accountId];

    if (!session || !Array.isArray(session.cookies) || session.cookies.length === 0) {
      return { ok: false, error: "NO_SAVED_SESSION" };
    }

    // Sessions saved by earlier versions also hold other anthropic.com sites' cookies.
    const cookies = session.cookies.filter(isClaudeCookie);

    // 1. Check the session before touching the jar: replacing the current cookies with an
    // expired session would only log the user out.
    const nowSec = Date.now() / 1000;
    const sessionKey = cookies.find(
      (c) =>
        c.name === "sessionKey" &&
        c.value &&
        (typeof c.expirationDate !== "number" || c.expirationDate > nowSec),
    );
    if (!sessionKey) return expiredResult(accountId);
    if (isRejected && (await isRejected(cookies))) return expiredResult(accountId);

    // 2. Swap current cookies for the target account's
    const previousCookies = await getActiveClaudeCookies();
    await clearClaudeCookies();
    const count = await injectCookies(cookies);

    // 3. chrome.cookies.set can fail or drop a cookie without throwing, so read the jar back
    const jar = await getActiveClaudeCookies();
    if (!jar.some((c) => c.name === "sessionKey" && c.value === sessionKey.value)) {
      vWarn("Session key was not stored; putting the previous cookies back");
      await clearClaudeCookies();
      await injectCookies(previousCookies);
      return { ok: false, error: "Could not restore the saved session." };
    }

    // 4. Mark current active account in local storage
    await chrome.storage.local.set({ currentAccountId: accountId });

    vLog(`🔓 Restored session for ${accountId} (${count} cookies injected)`);
    return { ok: true, accountId, count };
  }

  /**
   * Checks whether a saved session exists for accountId.
   */
  async function hasSavedSession(accountId) {
    if (!accountId) return false;
    const vault = await readVault();
    const s = vault[accountId];
    return Boolean(s && Array.isArray(s.cookies) && s.cookies.length > 0 && !s.expired);
  }

  /**
   * Retrieves summary metadata for all sessions in the vault without leaking sensitive cookie values.
   */
  async function getAllSessionMetadata() {
    const vault = await readVault();
    const meta = {};
    for (const [accId, s] of Object.entries(vault)) {
      meta[accId] = {
        accountId: s.accountId,
        orgId: s.orgId || null,
        email: s.email || null,
        savedAt: s.savedAt || 0,
        expired: Boolean(s.expired),
        cookieCount: Array.isArray(s.cookies) ? s.cookies.length : 0,
      };
    }
    return meta;
  }

  /**
   * Flags a session as expired in the vault (e.g. when an API call returns 401/403).
   */
  async function markSessionExpired(accountId) {
    if (!accountId) return;
    const vault = await readVault();
    if (vault[accountId]) {
      vault[accountId].expired = true;
      await writeVault(vault);
      vWarn(`⚠️ Session marked as expired for account ${accountId}`);
    }
  }

  /**
   * Removes a saved session from the vault.
   */
  async function removeSavedSession(accountId) {
    if (!accountId) return;
    const vault = await readVault();
    if (vault[accountId]) {
      delete vault[accountId];
      await writeVault(vault);
      vLog(`🗑️ Session vault deleted for ${accountId}`);
    }
  }

  async function getSession(accountId) {
    return (await readVault())[accountId] || null;
  }

  async function updateSession(accountId, fields) {
    const vault = await readVault();
    if (!vault[accountId]) return;
    vault[accountId] = { ...vault[accountId], ...fields };
    await writeVault(vault);
  }

  async function clearVault() {
    await vaultStore("readwrite", (s) => s.delete(VAULT_STORAGE_KEY));
    await chrome.storage.local.remove(VAULT_STORAGE_KEY);
  }

  // Export onto root (window or self)
  root.CctVault = {
    getSession,
    updateSession,
    clearVault,
    captureSession,
    restoreSession,
    hasSavedSession,
    getAllSessionMetadata,
    markSessionExpired,
    removeSavedSession,
    clearClaudeCookies,
    injectCookies,
  };
})(typeof window !== "undefined" ? window : self);
