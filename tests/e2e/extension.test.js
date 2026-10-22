// End-to-end tests: account isolation and storage concurrency.
//
// Loads the real unpacked extension into headless Chromium and resolves claude.ai to
// a local fake Claude server that answers as account A or B based on the Cookie
// header it actually receives.
//
// Concurrent writers (two claude.ai windows, the popup, the service worker):
//   - A tab's sync is scheduled with the data it just scraped and fires ~30 s later.
//     Renaming the account in the popup before it fires must survive it.
//   - Re-syncing B in the background must keep fields the extension already stored
//     for B's chats (firstSeen, sidebar position).
//   - Indexing started in one tab and resumed in another must fetch each chat once,
//     store every chat in the search index, and stay paced across both tabs.
//
// Background vault sync must not hijack the browser's Claude session:
//
//   1. A claude.ai tab is logged in as A; B's session sits in the vault.
//   2. The popup asks the service worker to VAULT_SYNC_ACCOUNT B. The fake server
//      holds B's conversation list for SYNC_WINDOW_MS to keep the sync in flight.
//   3. During that window the tab makes its own API call and we read the cookie jar.
//
// Pass: the worker's requests carried B, the tab's carried A, the cookie jar never
// changed, and B's chats were stored under B (and none of them under A).
//
// Then the account-switch Google flow, with accounts.google.com also served by the
// fake: while a switch to B is pending, a Google consent screen whose redirect_uri
// returns to claude.ai must get login_hint and be auto-continued; one that returns
// to another site must get neither.
//
// Usage: node tests/e2e/extension.test.js [--ext <extension dir>]
//        CCT_E2E_DEBUG=1 also turns on the extension's dev-mode logs and streams the console.
// Needs Node 22+, openssl on PATH, and Microsoft Edge (override with CHROME_PATH).
// Google Chrome 137+ and Chrome for Testing ignore --load-extension, so Edge is the default;
// CI runs this on windows-latest, which ships Edge.

"use strict";

const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const extArg = process.argv.indexOf("--ext");
const EXT_DIR = path.resolve(extArg > -1 ? process.argv[extArg + 1] : ROOT);

const SERVER_PORT = 8443;
const DEBUG_PORT = 9339;
const SYNC_WINDOW_MS = 4000;
const CONTENT_DELAY_MS = 1000; // slow chat-content responses so two indexing tabs overlap
const TAB_SYNC_INTERVAL_MS = 30000; // MIN_SYNC_INTERVAL_MS in content-script.js
const CDP_TIMEOUT_MS = 60000;
const RUN_TIMEOUT_MS = 6 * 60 * 1000;
const DEBUG = Boolean(process.env.CCT_E2E_DEBUG);
const EXTENSION_NAME = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8")).name;
const PAGE_SIZE = 2; // the fake caps conversation pages well below the requested limit
const API_KEY = "test-gemini-key";

// Deterministic stand-in for a Gemini embedding of `text` (768 floats, many decimals).
function fakeEmbedding(text) {
  let seed = 0;
  for (const ch of text) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  return Array.from({ length: 768 }, () => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    return (seed / 2 ** 32 - 0.5) * 0.2;
  });
}
const cosine = (a, b) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / Math.sqrt(na * nb);
};

// A also belongs to a team org. Its personal org is the default and is the one claude.ai
// is showing (lastActiveOrg), so the team org must not be mistaken for the account.
const ACCOUNTS = {
  A: { session: "session-A", org: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", teamOrg: "cccccccc-3333-4333-8333-cccccccccccc", email: "alice@example.com" },
  B: { session: "session-B", org: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", email: "bob@example.com" },
};
const CHATS = {
  A: [["a0000000-0000-4000-8000-000000000001", "Alpha plan"], ["a0000000-0000-4000-8000-000000000002", "Alpha notes"]],
  B: [["b0000000-0000-4000-8000-000000000001", "Bravo budget"], ["b0000000-0000-4000-8000-000000000002", "Bravo trip"], ["b0000000-0000-4000-8000-000000000003", "Bravo recipe"]],
};
// In A's conversation list but not yet in the sidebar; the test adds it to one tab's DOM.
const A_EXTRA = ["a0000000-0000-4000-8000-000000000003", "Alpha extra"];
const apiChats = (who) => (who === "A" ? [...CHATS.A, A_EXTRA] : CHATS[who]);
// Same derivation as content-script.js / session-vault.js.
const accountIdOf = (org) => `acc_org_${org.replace(/[^a-z0-9]/gi, "").slice(0, 16)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(label, fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(250);
  }
}

// ─── Fake claude.ai ─────────────────────────────────────────────────────────

function sessionOf(req) {
  const match = /(?:^|;\s*)sessionKey=([^;]+)/.exec(req.headers.cookie || "");
  const session = match && match[1];
  return Object.keys(ACCOUNTS).find((k) => ACCOUNTS[k].session === session) || null;
}

function startFakeClaude(tmp) {
  const key = path.join(tmp, "key.pem");
  const cert = path.join(tmp, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=claude.ai"], { stdio: "ignore" });

  const log = [];
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, async (req, res) => {
    if ((req.headers.host || "").startsWith("accounts.google.com")) return fakeGoogle(req, res, log);
    if ((req.headers.host || "").startsWith("generativelanguage.googleapis.com")) return fakeGemini(req, res, log);

    const who = sessionOf(req);
    const url = new URL(req.url, "https://claude.ai");
    // Chromium sends the extension worker's requests with Sec-Fetch-Site: none (no Origin);
    // the claude.ai tab's own requests are same-origin.
    const fromExtension = req.headers["sec-fetch-site"] === "none" && url.pathname.startsWith("/api/");
    log.push({ at: Date.now(), path: url.pathname, who, from: fromExtension ? "extension" : "page" });

    const json = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": req.headers.origin || "*", "Access-Control-Allow-Credentials": "true" });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === "/api/organizations") {
      if (!who) return json(401, {});
      const { org, teamOrg } = ACCOUNTS[who];
      return json(200, teamOrg ? [{ uuid: org, is_default_org: true }, { uuid: teamOrg, is_default_org: false }] : [{ uuid: org, is_default_org: false }]);
    }
    if (url.pathname === "/api/account") {
      return who ? json(200, { email_address: ACCOUNTS[who].email }) : json(401, {});
    }
    const conv = url.pathname.match(/^\/api\/organizations\/([^/]+)\/chat_conversations$/);
    if (conv) {
      if (who && conv[1] === ACCOUNTS[who].teamOrg) return json(200, []); // the team org has no chats
      const owner = Object.keys(ACCOUNTS).find((k) => ACCOUNTS[k].org === conv[1]);
      if (!who || who !== owner) return json(403, {});
      // Paged like Claude's API, with a smaller server-side page size than the limit asked for.
      const offset = Number(url.searchParams.get("offset") || 0);
      if (who === "B" && offset === 0) await sleep(SYNC_WINDOW_MS);
      const pageSize = Math.min(Number(url.searchParams.get("limit") || PAGE_SIZE), PAGE_SIZE);
      const page = apiChats(who).slice(offset, offset + pageSize);
      return json(200, page.map(([uuid, name]) => ({ uuid, name, updated_at: new Date().toISOString() })));
    }
    const content = url.pathname.match(/^\/api\/organizations\/([^/]+)\/chat_conversations\/([^/]+)$/);
    if (content) {
      const owner = Object.keys(ACCOUNTS).find((k) => ACCOUNTS[k].org === content[1]);
      if (!who || who !== owner) return json(403, {});
      await sleep(CONTENT_DELAY_MS);
      const title = (apiChats(who).find(([id]) => id === content[2]) || [])[1];
      if (!title) return json(404, {});
      return json(200, { chat_messages: [{ sender: "human", text: `About ${title}` }, { sender: "assistant", text: `Notes on ${title}` }] });
    }
    if (url.pathname.startsWith("/api/")) return json(404, {});

    // Any page: a minimal Claude-like shell with the logged-in account's sidebar.
    const links = (who ? CHATS[who] : []).map(([id, title]) => `<a href="/chat/${id}">${title}</a>`).join("");
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><title>Claude</title><nav>${links}</nav><main>fake claude.ai</main>`);
  });

  return new Promise((resolve) => server.listen(SERVER_PORT, "127.0.0.1", () => resolve({ server, log })));
}

// Google's OAuth consent screen ("You're signing back in"), reduced to what the
// helper reads: the account email and a Continue button.
function fakeGoogle(req, res, log) {
  const url = new URL(req.url, "https://accounts.google.com");
  const redirect = url.searchParams.get("redirect_uri") || "";
  if (url.pathname === "/approve" || url.pathname === "/chose") {
    log.push({ at: Date.now(), google: url.pathname === "/approve" ? "approved" : "chose", redirect });
    res.writeHead(204);
    return res.end();
  }
  if (url.pathname.startsWith("/v3/signin/")) {
    // Google's current account chooser: one tile per signed-in Google account.
    log.push({ at: Date.now(), google: "chooser" });
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end(`<!doctype html><title>Choose an account</title><ul>
      <li data-authuser="0" onclick="fetch('/chose')">${ACCOUNTS.B.email}</li>
      <li data-authuser="1">someone.else@example.com</li></ul>`);
  }
  log.push({ at: Date.now(), google: "consent", redirect, loginHint: url.searchParams.get("login_hint") });
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(`<!doctype html><title>Sign in</title><p>You're signing back in</p><p>${ACCOUNTS.B.email}</p>
    <button onclick="fetch('/approve' + location.search)">Continue</button>
    <button>Cancel</button>`);
}

// Gemini embedContent: returns fakeEmbedding(text) and logs what it embedded.
function fakeGemini(req, res, log) {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const text = JSON.parse(body || "{}").content?.parts?.[0]?.text || "";
    log.push({ at: Date.now(), gemini: text, key: req.headers["x-goog-api-key"] });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ embedding: { values: fakeEmbedding(text) } }));
  });
}

// ─── Minimal CDP client ─────────────────────────────────────────────────────

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method) events.push(msg);
    if (pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  // Every call is bounded, so a step that never settles fails (and names itself) instead of hanging.
  const send = (method, params = {}, label = method) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${label}: no reply within ${CDP_TIMEOUT_MS / 1000} s`));
      }, CDP_TIMEOUT_MS);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${label}: ${msg.error.message}`));
        else resolve(msg.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression, contextId) => {
    const label = `evaluate(${expression.replace(/\s+/g, " ").slice(0, 80)}…)`;
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, ...(contextId ? { contextId } : {}) }, label);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  // The content script's isolated world in this page (what a content script can reach).
  const contentScriptContext = async () => {
    await send("Runtime.enable");
    const created = events.filter((e) => e.method === "Runtime.executionContextCreated").map((e) => e.params.context);
    const ctx = created.reverse().find((c) => c.auxData && c.auxData.type === "isolated" && c.name === EXTENSION_NAME);
    return ctx && ctx.id;
  };
  return { send, evaluate, contentScriptContext, close: () => ws.close() };
}

const devtools = (p, init) => fetch(`http://127.0.0.1:${DEBUG_PORT}${p}`, init).then((r) => r.json());

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error("No Chromium-based browser found; set CHROME_PATH");
  return found;
}

// ─── The test ───────────────────────────────────────────────────────────────

async function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cct-e2e-"));
  const { server, log } = await startFakeClaude(tmp);
  const browser = spawn(findBrowser(), [
    "--headless=new",
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${path.join(tmp, "profile")}`,
    `--load-extension=${EXT_DIR}`,
    `--host-resolver-rules=MAP claude.ai 127.0.0.1:${SERVER_PORT}, MAP accounts.google.com 127.0.0.1:${SERVER_PORT}, MAP generativelanguage.googleapis.com 127.0.0.1:${SERVER_PORT}`,
    "--ignore-certificate-errors",
    "--no-first-run",
    // Keep every test window visible; headless otherwise sometimes marks one occluded.
    "--disable-backgrounding-occluded-windows",
    "--disable-features=CalculateNativeWinOcclusion",
    ...(DEBUG ? ["--enable-logging=stderr", "--v=0"] : []),
    "about:blank",
  ], { stdio: ["ignore", "ignore", DEBUG ? "pipe" : "ignore"] });
  if (DEBUG) {
    browser.stderr.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) if (/CONSOLE|Uncaught/.test(line)) console.log("  [browser]", line.slice(0, 300));
    });
  }

  let dumpState = null;
  const results = [];
  const check = (name, pass, detail) => results.push({ name, pass: Boolean(pass), detail });

  try {
    const version = await waitFor("DevTools endpoint", () => devtools("/json/version"));
    const browserCdp = await cdpConnect(version.webSocketDebuggerUrl);

    // Log the browser in as A.
    await browserCdp.send("Storage.setCookies", {
      cookies: [
        { name: "sessionKey", value: ACCOUNTS.A.session, domain: ".claude.ai", path: "/", secure: true, httpOnly: true },
        { name: "lastActiveOrg", value: ACCOUNTS.A.org, domain: ".claude.ai", path: "/", secure: true },
        // Other Anthropic sites' sessions, which switching Claude accounts must not touch.
        { name: "consoleSession", value: "console-1", domain: "console.anthropic.com", path: "/", secure: true, httpOnly: true },
        { name: "ajs_anonymous_id", value: "anon-1", domain: ".anthropic.com", path: "/", secure: true },
      ],
    });
    const anthropicCookies = async () => {
      const { cookies } = await browserCdp.send("Storage.getCookies");
      return cookies.filter((c) => c.domain.endsWith("anthropic.com")).map((c) => `${c.name}=${c.value}`).sort();
    };
    const jarSession = async () => {
      const { cookies } = await browserCdp.send("Storage.getCookies");
      return (cookies.find((c) => c.name === "sessionKey" && c.domain.endsWith("claude.ai")) || {}).value;
    };

    const worker = await waitFor("extension service worker", async () =>
      (await devtools("/json/list")).find((t) => t.type === "service_worker" && t.url.endsWith("/background/background.js")),
    );
    const extId = new URL(worker.url).host;
    const swCdp = await cdpConnect(worker.webSocketDebuggerUrl);
    await waitFor("worker extension APIs", () => swCdp.evaluate(`typeof chrome !== "undefined" && !!chrome.storage`));
    if (DEBUG) await swCdp.evaluate(`chrome.storage.local.set({ devMode: true })`);
    dumpState = () => swCdp.evaluate(`chrome.storage.local.get(["accounts","chats","currentAccountId","syncStatus"]).then(d => JSON.stringify({ accounts: Object.keys(d.accounts || {}), chats: Object.keys(d.chats || {}), currentAccountId: d.currentAccountId, syncStatus: d.syncStatus }))`);

    // Open claude.ai as A and wait for the content script to record A's chats.
    const accA = accountIdOf(ACCOUNTS.A.org);
    const accB = accountIdOf(ACCOUNTS.B.org);
    const tab = await devtools("/json/new?https://claude.ai/", { method: "PUT" });
    const tabCdp = await cdpConnect(tab.webSocketDebuggerUrl);
    // The content script only scrapes visible tabs, like the tab a user is looking at.
    await tabCdp.send("Page.bringToFront");
    await tabCdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    const storedA = await waitFor("content script to store account A", () =>
      swCdp.evaluate(`chrome.storage.local.get(["accounts","chats"]).then(d => !!(d.accounts && d.accounts["${accA}"]) && Object.keys(d.chats || {}).length >= ${CHATS.A.length})`),
    ).catch(() => false);
    const trackedAs = await swCdp.evaluate(`chrome.storage.local.get("currentAccountId").then(d => d.currentAccountId)`);
    check("the tab tracks the org claude.ai is showing (lastActiveOrg), not another org", storedA && trackedAs === accA, `tracked as ${trackedAs}, expected ${accA}`);
    const vaultedA = await waitFor("A's session in the vault", () => swCdp.evaluate(`self.CctVault.hasSavedSession("${accA}")`)).catch(() => false);
    check("the vault saves the logged-in account's session", vaultedA, "no sessionVault entry for A");

    // A second claude.ai window, also logged in as A. Its first scrape syncs at once;
    // its next sync is throttled to TAB_SYNC_INTERVAL_MS after that.
    const tab2OpenedAt = Date.now();
    const { targetId: tab2Id } = await browserCdp.send("Target.createTarget", { url: "https://claude.ai/", newWindow: true });
    const tab2Target = await waitFor("second claude.ai window", async () => (await devtools("/json/list")).find((t) => t.id === tab2Id));
    const tab2Cdp = await cdpConnect(tab2Target.webSocketDebuggerUrl);
    const tab2SyncedAt = await waitFor("second window's first sync", () =>
      swCdp.evaluate(`chrome.storage.local.get("syncStatus").then(d => d.syncStatus && d.syncStatus.updatedAt > ${tab2OpenedAt} && d.syncStatus.updatedAt)`),
    );

    // Own window: a real popup doesn't hide the page under it, and hidden tabs don't scrape or index.
    const { targetId: popupId } = await browserCdp.send("Target.createTarget", { url: `chrome-extension://${extId}/popup/popup.html`, newWindow: true });
    const popup = await waitFor("popup page", async () => (await devtools("/json/list")).find((t) => t.id === popupId));
    const popupCdp = await cdpConnect(popup.webSocketDebuggerUrl);
    await waitFor("popup to load account A", () => popupCdp.evaluate(`typeof state !== "undefined" && !!state.accounts["${accA}"] && state.currentAccountId === "${accA}"`));

    // ── Concurrent writers: a tab's pending sync vs. a rename in the popup ──
    // The second window discovers a new chat, which schedules its next sync.
    await tab2Cdp.evaluate(`document.querySelector("nav").insertAdjacentHTML("beforeend", '<a href="/chat/${A_EXTRA[0]}">${A_EXTRA[1]}</a>'); true`);
    const extraStored = () => swCdp.evaluate(`chrome.storage.local.get("chats").then(d => !!(d.chats || {})["${accA}:${A_EXTRA[0]}"])`);
    await waitFor("second window to store the new chat", extraStored).catch(() => null);
    await sleep(3000); // the popup and the other window write meanwhile
    check("a chat found by one window isn't lost to another writer", await extraStored(), "the new chat is no longer in local storage");
    // Before that sync fires, rename A through the popup's own rename control.
    await popupCdp.evaluate(`(() => {
      document.getElementById("renameAccountBtn").click();
      const input = document.getElementById("inlineEditInput");
      input.value = "Work";
      input.onkeydown({ key: "Enter" });
      return true;
    })()`);
    await waitFor("rename to be stored", () => swCdp.evaluate(`chrome.storage.local.get("accounts").then(d => d.accounts["${accA}"].displayName === "Work")`));

    // ── Re-syncing B must keep what is already stored for B's chats ──
    const SEEDED_FIRST_SEEN = Date.UTC(2024, 0, 1);
    const SEEDED_ORDER = 7;
    const seededSid = `${accB}:${CHATS.B[0][0]}`;
    await swCdp.evaluate(`chrome.storage.local.get("chats").then(d => chrome.storage.local.set({ chats: { ...d.chats, "${seededSid}": {
      storageId: "${seededSid}", chatId: "${CHATS.B[0][0]}", accountId: "${accB}", title: "Old title",
      url: "https://claude.ai/chat/${CHATS.B[0][0]}", firstSeen: ${SEEDED_FIRST_SEEN}, lastSeen: ${SEEDED_FIRST_SEEN},
      sidebarOrder: ${SEEDED_ORDER}, orderSeenAt: Date.now(), sectionTimestamp: ${SEEDED_FIRST_SEEN} } } }))`);

    // Put B's session in the vault, as a previous switch to B would have.
    await swCdp.evaluate(`chrome.storage.local.get("sessionVault").then(d => {
      const vault = d.sessionVault || {};
      vault["${accB}"] = {
        accountId: "${accB}", orgId: "${ACCOUNTS.B.org}", email: "${ACCOUNTS.B.email}",
        savedAt: Date.now(), expired: false,
        cookies: [
          { name: "sessionKey", value: "${ACCOUNTS.B.session}", domain: ".claude.ai", path: "/", secure: true, httpOnly: true, hostOnly: false },
          { name: "lastActiveOrg", value: "${ACCOUNTS.B.org}", domain: ".claude.ai", path: "/", secure: true, httpOnly: false, hostOnly: false },
        ],
      };
      return chrome.storage.local.set({ sessionVault: vault });
    })`);

    // Trigger the sync from the popup, exactly as the Sync button does.
    const syncStartedAt = Date.now();
    await popupCdp.evaluate(`window.__syncResult = chrome.runtime.sendMessage({ type: "VAULT_SYNC_ACCOUNT", targetAccountId: "${accB}" }); true`);

    // Inside the sync window: what does the browser's own session look like?
    await sleep(SYNC_WINDOW_MS / 2);
    const jarDuring = await jarSession();
    const tabOrgDuring = await tabCdp.evaluate(`fetch("/api/organizations", { credentials: "include" }).then(r => r.ok ? r.json() : r.status).then(v => Array.isArray(v) ? v[0].uuid : "HTTP " + v)`);

    const syncResult = await popupCdp.evaluate(`window.__syncResult`);
    const jarAfter = await jarSession();
    const stored = await swCdp.evaluate(`chrome.storage.local.get("chats").then(d => Object.values(d.chats || {}).map(c => [c.accountId, c.chatId]))`);

    const extensionRequests = log.filter((r) => r.from === "extension" && r.at >= syncStartedAt);
    const bIds = new Set(CHATS.B.map(([id]) => id));
    const storedUnderB = stored.filter(([acc]) => acc === accB).map(([, id]) => id);
    const bChatsUnderOthers = stored.filter(([acc, id]) => acc !== accB && bIds.has(id));

    check("sync reports success for B", syncResult && syncResult.ok && syncResult.syncedCount === CHATS.B.length, JSON.stringify(syncResult));
    check("worker's API requests were authenticated as B", extensionRequests.length > 0 && extensionRequests.every((r) => r.who === "B"), JSON.stringify(extensionRequests.map((r) => `${r.path}→${r.who}`)));
    check("browser cookie jar stayed A during the sync", jarDuring === ACCOUNTS.A.session, `sessionKey=${jarDuring}`);
    check("claude.ai tab stayed A during the sync", tabOrgDuring === ACCOUNTS.A.org, `org=${tabOrgDuring}`);
    check("browser cookie jar is A after the sync", jarAfter === ACCOUNTS.A.session, `sessionKey=${jarAfter}`);
    check("B's chats stored under B", CHATS.B.every(([id]) => storedUnderB.includes(id)), `${storedUnderB.length} under B`);
    check("no B chat stored under another account", bChatsUnderOthers.length === 0, JSON.stringify(bChatsUnderOthers));

    const seeded = await swCdp.evaluate(`chrome.storage.local.get("chats").then(d => d.chats["${seededSid}"])`);
    check("re-syncing B keeps the stored firstSeen", seeded && seeded.firstSeen === SEEDED_FIRST_SEEN, `firstSeen=${seeded && seeded.firstSeen}`);
    check("re-syncing B keeps the stored sidebar position", seeded && seeded.sidebarOrder === SEEDED_ORDER, `sidebarOrder=${seeded && seeded.sidebarOrder}`);
    check("re-syncing B still updates the title", seeded && seeded.title === CHATS.B[0][1], `title=${seeded && seeded.title}`);

    // ── Saved sessions are out of content scripts' reach ──
    const csContext = await tab2Cdp.contentScriptContext();
    const sessionsSeenByContentScript = csContext
      ? await tab2Cdp.evaluate(`chrome.storage.local.get(null).then((all) => {
          const text = JSON.stringify(all);
          return ["${ACCOUNTS.A.session}", "${ACCOUNTS.B.session}"].filter((value) => text.includes(value));
        })`, csContext)
      : null;
    check("content scripts can't read saved session cookies", Array.isArray(sessionsSeenByContentScript) && sessionsSeenByContentScript.length === 0, `context=${csContext} saw=${JSON.stringify(sessionsSeenByContentScript)}`);
    check("the vault still holds B's session", await swCdp.evaluate(`self.CctVault.hasSavedSession("${accB}")`), "B's session is missing");

    // ── A failure before VAULT_SYNC's main work must still answer the popup ──
    const simulated = await swCdp.evaluate(`(() => {
      const area = chrome.storage.local;
      const original = area.get;
      area.get = function (keys, ...rest) {
        const names = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : [];
        if (!names.includes("sessionVault")) return original.call(this, keys, ...rest);
        area.get = original; // one-shot
        return Promise.reject(new Error("storage unavailable"));
      };
      return area.get !== original;
    })()`);
    const failedSync = await popupCdp.evaluate(`Promise.race([
      chrome.runtime.sendMessage({ type: "VAULT_SYNC_ACCOUNT", targetAccountId: "${accB}" }),
      new Promise((resolve) => setTimeout(() => resolve("no response after 8 s"), 8000)),
    ])`);
    check("a vault-sync failure still answers the popup", simulated && failedSync && failedSync.ok === false, `simulated=${simulated} response=${JSON.stringify(failedSync)}`);

    // ── Indexing started in one window and resumed in the other ──
    // (the popup's maybeResumeQueue sends CCT_RESUME_INDEXING to the active Claude tab)
    // With semantic search on, so each chat is also embedded (via the fake Gemini).
    await swCdp.evaluate(`chrome.storage.local.set({ semanticSettings: { enabled: true, apiKey: "${API_KEY}" } })`);
    const indexStartedAt = Date.now();
    const claudeTabs = await popupCdp.evaluate(`chrome.tabs.query({ url: "https://claude.ai/*" }).then(async (tabs) => {
      window.__claudeTabIds = tabs.map((t) => t.id);
      await chrome.tabs.sendMessage(tabs[0].id, { type: "CCT_INDEX_ACCOUNT", accountId: "${accA}", orgId: null, apiKey: "${API_KEY}" });
      return tabs.length;
    })`);
    await waitFor("indexing to start", () => swCdp.evaluate(`chrome.storage.local.get("indexingQueue").then(d => d.indexingQueue && d.indexingQueue.status === "running")`)).catch(() => null);
    await popupCdp.evaluate(`chrome.tabs.sendMessage(window.__claudeTabIds[1], { type: "CCT_RESUME_INDEXING" })`);
    await waitFor("indexing to finish", () => swCdp.evaluate(`chrome.storage.local.get("indexingQueue").then(d => d.indexingQueue && d.indexingQueue.status === "complete")`), 60000).catch(() => null);

    const contentFetches = log.filter((r) => r.at >= indexStartedAt && /\/chat_conversations\/[^/]+$/.test(r.path || ""));
    const fetchesPerChat = {};
    for (const r of contentFetches) {
      const id = r.path.split("/").pop();
      fetchesPerChat[id] = (fetchesPerChat[id] || 0) + 1;
    }
    const fetchGaps = contentFetches.slice(1).map((r, i) => r.at - contentFetches[i].at);
    const indexed = await swCdp.evaluate(`chrome.storage.local.get("searchIndex_${accA}").then(d => Object.keys(d["searchIndex_${accA}"] || {}))`);
    const queueEnd = await swCdp.evaluate(`chrome.storage.local.get("indexingQueue").then(({ indexingQueue: q }) => q && { status: q.status, pending: q.pendingChatIds.length, done: q.doneChatIds.length })`);
    const tabsHidden = [await tabCdp.evaluate("document.hidden"), await tab2Cdp.evaluate("document.hidden")];
    const aIds = apiChats("A").map(([id]) => id);
    check(`indexing ran in two tabs`, claudeTabs === 2, `claude.ai tabs=${claudeTabs}`);
    check("each chat's content fetched once across both tabs", aIds.every((id) => fetchesPerChat[id] === 1), `${JSON.stringify(fetchesPerChat)} queue=${JSON.stringify(queueEnd)} hidden=${JSON.stringify(tabsHidden)}`);
    check("search index has every chat", aIds.every((id) => indexed.includes(`${accA}:${id}`)), JSON.stringify(indexed));
    check("indexing stays paced across tabs (≥2 s between fetches)", fetchGaps.length > 0 && Math.min(...fetchGaps) >= 2000, JSON.stringify(fetchGaps));

    const storedEmbeddings = await swCdp.evaluate(`chrome.storage.local.get("embeddingIndex_${accA}")
      .then((d) => Object.entries(d["embeddingIndex_${accA}"] || {}).map(([sid, value]) => [sid, JSON.stringify(value).length]))`);
    const decoded = await popupCdp.evaluate(`window.getAllEmbeddingsForAccount("${accA}")`);
    const similarities = aIds.map((id) => {
      const title = apiChats("A").find(([chatId]) => chatId === id)[1];
      const vector = decoded[`${accA}:${id}`];
      return vector ? Number(cosine(vector, fakeEmbedding(`About ${title} Notes on ${title}`)).toFixed(5)) : 0;
    });
    check("every indexed chat got an embedding", aIds.every((id) => storedEmbeddings.some(([sid]) => sid === `${accA}:${id}`)), JSON.stringify(storedEmbeddings));
    check("embeddings are stored compactly (≤ 1.2 KB each)", storedEmbeddings.length > 0 && storedEmbeddings.every(([, size]) => size <= 1200), JSON.stringify(storedEmbeddings));
    check("stored embeddings keep their direction (cosine ≥ 0.999)", similarities.every((s) => s >= 0.999), JSON.stringify(similarities));

    // ── Indexing again, now with the second window's Claude tab in the background ──
    // A hidden tab must not stop the queue that a visible tab is working through.
    // Open a tab on top of one Claude tab, in that tab's own window.
    const coverTabId = await popupCdp.evaluate(`chrome.tabs.query({ url: "https://claude.ai/*" }).then(async ([visible, hidden]) => {
      window.__visibleClaudeTab = visible.id;
      window.__hiddenClaudeTab = hidden.id;
      return (await chrome.tabs.create({ windowId: hidden.windowId, url: "about:blank", active: true })).id;
    })`);
    await sleep(500);
    const hiddenStates = [await tabCdp.evaluate("document.hidden"), await tab2Cdp.evaluate("document.hidden")];
    await swCdp.evaluate(`chrome.storage.local.remove(["searchIndex_${accA}", "embeddingIndex_${accA}", "indexingQueue"])`);
    await popupCdp.evaluate(`chrome.tabs.sendMessage(window.__visibleClaudeTab, { type: "CCT_INDEX_ACCOUNT", accountId: "${accA}", orgId: null, apiKey: "${API_KEY}" })`);
    await waitFor("re-indexing to start", () => swCdp.evaluate(`chrome.storage.local.get("indexingQueue").then(d => d.indexingQueue && d.indexingQueue.status === "running")`)).catch(() => null);
    await popupCdp.evaluate(`chrome.tabs.sendMessage(window.__hiddenClaudeTab, { type: "CCT_RESUME_INDEXING" })`);
    await waitFor("re-indexing to finish", () => swCdp.evaluate(`chrome.storage.local.get("indexingQueue").then(d => d.indexingQueue && d.indexingQueue.status === "complete")`), 40000).catch(() => null);
    const reindexed = await swCdp.evaluate(`Promise.all([chrome.storage.local.get("searchIndex_${accA}"), chrome.storage.local.get("indexingQueue")])
      .then(([idx, q]) => ({ indexed: Object.keys(idx["searchIndex_${accA}"] || {}).length, status: q.indexingQueue && q.indexingQueue.status }))`);
    const oneTabHidden = hiddenStates.filter(Boolean).length === 1;
    check("indexing finishes even when one Claude tab is in the background", oneTabHidden && reindexed.indexed === aIds.length && reindexed.status === "complete", `hidden=${JSON.stringify(hiddenStates)} ${JSON.stringify(reindexed)}`);
    await popupCdp.evaluate(`chrome.tabs.remove(${coverTabId})`);

    // By now the second window's pending sync has fired.
    const untilTabSync = tab2SyncedAt + TAB_SYNC_INTERVAL_MS + 3000 - Date.now();
    if (untilTabSync > 0) await sleep(untilTabSync);
    const renamed = await swCdp.evaluate(`Promise.all([chrome.storage.local.get("accounts"), chrome.storage.sync.get("syncAccounts")])
      .then(([l, s]) => ({ local: l.accounts["${accA}"], synced: (s.syncAccounts || {})["${accA}"] }))`);
    check("rename survives a tab's pending sync (local)", renamed.local && renamed.local.displayName === "Work" && renamed.local.autoDetectedName === false, JSON.stringify(renamed.local));
    check("rename survives a tab's pending sync (sync storage)", renamed.synced && renamed.synced.displayName === "Work", JSON.stringify(renamed.synced));

    // ── Account switch to B: Google sign-in scoping ──
    await swCdp.evaluate(`chrome.storage.local.set({ pendingOpen: {
      accountId: "${accB}", accountEmail: "${ACCOUNTS.B.email}", accountName: "bob",
      chatTitle: "Bravo budget", chatUrl: "https://claude.ai/chat/${CHATS.B[0][0]}",
      createdAt: Date.now(), googleStarted: true, loginStartedAt: Date.now() } })`);
    await popupCdp.evaluate(`chrome.runtime.sendMessage({ type: "SET_LOGIN_HINT", email: "${ACCOUNTS.B.email}" })`);

    // Navigate from a claude.ai page, as Claude's "Continue with Google" button does.
    const signIn = async (redirectUri) => {
      await tabCdp.evaluate(`location.href = "https://claude.ai/login"; true`);
      await waitFor("claude.ai login page", () => tabCdp.evaluate(`location.pathname === "/login" && document.readyState === "complete"`));
      const startedAt = Date.now();
      const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=1.apps.googleusercontent.com&response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}`;
      await tabCdp.evaluate(`location.href = ${JSON.stringify(authUrl)}; true`);
      const consent = await waitFor("Google consent screen", async () => log.find((r) => r.google === "consent" && r.at >= startedAt));
      await sleep(3000); // the helper polls every 300 ms; it would have clicked by now
      const approved = log.some((r) => r.google === "approved" && r.at >= startedAt);
      return { loginHint: consent.loginHint, approved };
    };

    const foreign = await signIn("https://www.notion.so/googlepopupcallback");
    check("another site's Google sign-in gets no login_hint", !foreign.loginHint, `login_hint=${foreign.loginHint}`);
    check("another site's Google sign-in is not auto-continued", !foreign.approved, "Continue was clicked");

    const claude = await signIn("https://claude.ai/login/google-auth");
    check("Claude's Google sign-in gets login_hint for B", claude.loginHint === ACCOUNTS.B.email, `login_hint=${claude.loginHint}`);
    check("Claude's Google sign-in is auto-continued", claude.approved, "Continue was not clicked");

    await tabCdp.evaluate(`location.href = "https://claude.ai/login"; true`);
    await waitFor("claude.ai login page", () => tabCdp.evaluate(`location.pathname === "/login" && document.readyState === "complete"`));
    const chooserAt = Date.now();
    const claudeAuthUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=1.apps.googleusercontent.com&response_type=code&redirect_uri=${encodeURIComponent("https://claude.ai/login/google-auth")}`;
    await tabCdp.evaluate(`location.href = ${JSON.stringify(`https://accounts.google.com/v3/signin/accountchooser?continue=${encodeURIComponent(claudeAuthUrl)}&flowName=GeneralOAuthFlow`)}; true`);
    await waitFor("account chooser", async () => log.find((r) => r.google === "chooser" && r.at >= chooserAt)).catch(() => null);
    await sleep(3000);
    check("Google's account chooser (/v3/signin) picks B for Claude's sign-in", log.some((r) => r.google === "chose" && r.at >= chooserAt), "no account tile was clicked");

    // ── Switching accounts through the vault only touches Claude's cookies ──
    const restored = await popupCdp.evaluate(`restoreSessionViaSw("${accB}")`);
    const jarAfterSwitch = await jarSession();
    const anthropicAfterSwitch = await anthropicCookies();
    check("vault switch to B logs the browser into B", restored && restored.ok && jarAfterSwitch === ACCOUNTS.B.session, `${JSON.stringify(restored)} sessionKey=${jarAfterSwitch}`);
    check("vault switch leaves other Anthropic sites' cookies alone", JSON.stringify(anthropicAfterSwitch) === JSON.stringify(["ajs_anonymous_id=anon-1", "consoleSession=console-1"]), JSON.stringify(anthropicAfterSwitch));

    // ── More chats than chrome.storage.sync can hold ──
    // 800 chats, all seen within the last 90 days, with 200-character titles: ~2.5× the
    // 100 KB sync quota. Sent as one SYNC_DATA, as a tab or the popup would.
    const QUOTA_CHATS = 800;
    const quotaSync = (count) => popupCdp.evaluate(`(() => {
      const chats = {};
      for (let i = 0; i < ${count}; i++) {
        const chatId = "quota-" + String(i).padStart(4, "0");
        const sid = "${accA}:" + chatId;
        chats[sid] = { storageId: sid, chatId, accountId: "${accA}", title: ("Long title " + i + " ").padEnd(200, "x"),
          firstSeen: Date.now() - 86400000, lastSeen: Date.now() - i * 60000, sidebarOrder: i, orderSeenAt: Date.now() };
      }
      return chrome.runtime.sendMessage({ type: "SYNC_DATA", accounts: {}, chats, deletedAccounts: {}, deletedChatIds: [] });
    })()`);
    const overQuota = await quotaSync(QUOTA_CHATS);
    const quotaState = await swCdp.evaluate(`(async () => {
      const bytes = await chrome.storage.sync.getBytesInUse(null);
      const all = await chrome.storage.sync.get(null);
      const ids = new Set();
      for (const [key, rows] of Object.entries(all)) if (key.startsWith("syncChats_") && Array.isArray(rows)) rows.forEach((r) => ids.add(r.c));
      return { bytes, quota: chrome.storage.sync.QUOTA_BYTES, ids: [...ids] };
    })()`);
    const nextSync = await quotaSync(QUOTA_CHATS + 1);
    check("an over-quota sync succeeds by leaving out the oldest chats", overQuota && overQuota.ok && overQuota.prunedCount > 0, JSON.stringify(overQuota));
    check("sync storage stays within its quota", quotaState.bytes <= quotaState.quota, `${quotaState.bytes} of ${quotaState.quota} bytes`);
    check("the most recently seen chats are the ones kept", quotaState.ids.includes("quota-0000") && !quotaState.ids.includes(`quota-${String(QUOTA_CHATS - 1).padStart(4, "0")}`), `${quotaState.ids.filter((id) => id.startsWith("quota-")).length} quota chats kept`);
    check("the next sync succeeds too", nextSync && nextSync.ok, JSON.stringify(nextSync));

    // ── "Clear tracked data" ──
    const TOMBSTONED = "acc_org_deleted000000000";
    await swCdp.evaluate(`chrome.storage.sync.get("syncDeletedAccounts").then((d) => chrome.storage.sync.set({
      syncDeletedAccounts: { ...(d.syncDeletedAccounts || {}), ${TOMBSTONED}: { accountId: "${TOMBSTONED}", deletedAt: Date.now() } } }))`);
    // A sync is still on its way to the worker when the user confirms the clear.
    const inFlightSync = quotaSync(QUOTA_CHATS);
    await popupCdp.evaluate(`document.getElementById("confirmClearBtn").click(); true`);
    await inFlightSync;
    await sleep(3000);
    const afterClear = await swCdp.evaluate(`chrome.storage.sync.get(null).then((all) => ({
      quotaChats: Object.entries(all).filter(([key]) => key.startsWith("syncChats_")).flatMap(([, rows]) => rows).filter((row) => String(row.c).startsWith("quota-")).length,
      tombstone: !!(all.syncDeletedAccounts || {}).${TOMBSTONED},
    }))`);
    check("clearing data isn't undone by a sync already on its way", afterClear.quotaChats === 0, `${afterClear.quotaChats} cleared chats came back`);
    check("clearing data keeps account-deletion tombstones", afterClear.tombstone, "tombstone removed, so deleted accounts can come back from other profiles");

    [browserCdp, swCdp, tabCdp, tab2Cdp, popupCdp].forEach((c) => c.close());
  } catch (err) {
    if (dumpState) err.message += `\nextension storage: ${await dumpState().catch((e) => e.message)}`;
    err.message += `\nfake claude.ai saw:\n${log.map((r) => `  ${r.from} ${r.path} as ${r.who}`).join("\n") || "  (no requests)"}`;
    throw err;
  } finally {
    browser.kill();
    server.close();
    await sleep(500);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  console.log(`Extension under test: ${EXT_DIR}\n`);
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}${r.pass ? "" : `\n      ${r.detail}`}`);
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  return failed === 0;
}

// Last resort, so CI never hangs on a run that stops making progress.
setTimeout(() => {
  console.error(`E2E ERROR: run did not finish within ${RUN_TIMEOUT_MS / 60000} minutes`);
  process.exit(1);
}, RUN_TIMEOUT_MS).unref();

run().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error("E2E ERROR:", err.message);
    process.exit(1);
  },
);
