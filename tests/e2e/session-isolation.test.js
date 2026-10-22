// End-to-end test: background vault sync must not hijack the browser's Claude session.
//
// Loads the real unpacked extension into headless Chromium and resolves claude.ai to
// a local fake Claude server that answers as account A or B based on the Cookie
// header it actually receives. Scenario:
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
// Usage: node tests/e2e/session-isolation.test.js [--ext <extension dir>]
//        CCT_E2E_DEBUG=1 also turns on the extension's dev-mode logs and streams the console.
// Needs Node 22+, openssl on PATH, and Edge/Chromium (override with CHROME_PATH).
// Branded Google Chrome 137+ ignores --load-extension, so Edge is the default.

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
const DEBUG = Boolean(process.env.CCT_E2E_DEBUG);

const ACCOUNTS = {
  A: { session: "session-A", org: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", email: "alice@example.com" },
  B: { session: "session-B", org: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", email: "bob@example.com" },
};
const CHATS = {
  A: [["a0000000-0000-4000-8000-000000000001", "Alpha plan"], ["a0000000-0000-4000-8000-000000000002", "Alpha notes"]],
  B: [["b0000000-0000-4000-8000-000000000001", "Bravo budget"], ["b0000000-0000-4000-8000-000000000002", "Bravo trip"], ["b0000000-0000-4000-8000-000000000003", "Bravo recipe"]],
};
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
      return who ? json(200, [{ uuid: ACCOUNTS[who].org, is_default_org: false }]) : json(401, {});
    }
    if (url.pathname === "/api/account") {
      return who ? json(200, { email_address: ACCOUNTS[who].email }) : json(401, {});
    }
    const conv = url.pathname.match(/^\/api\/organizations\/([^/]+)\/chat_conversations$/);
    if (conv) {
      const owner = Object.keys(ACCOUNTS).find((k) => ACCOUNTS[k].org === conv[1]);
      if (!who || who !== owner) return json(403, {});
      if (who === "B") await sleep(SYNC_WINDOW_MS);
      return json(200, CHATS[who].map(([uuid, name]) => ({ uuid, name, updated_at: new Date().toISOString() })));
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
  if (url.pathname === "/approve") {
    log.push({ at: Date.now(), google: "approved", redirect });
    res.writeHead(204);
    return res.end();
  }
  log.push({ at: Date.now(), google: "consent", redirect, loginHint: url.searchParams.get("login_hint") });
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(`<!doctype html><title>Sign in</title><p>You're signing back in</p><p>${ACCOUNTS.B.email}</p>
    <button onclick="fetch('/approve' + location.search)">Continue</button>
    <button>Cancel</button>`);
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
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return { send, evaluate, close: () => ws.close() };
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
    `--host-resolver-rules=MAP claude.ai 127.0.0.1:${SERVER_PORT}, MAP accounts.google.com 127.0.0.1:${SERVER_PORT}`,
    "--ignore-certificate-errors",
    "--no-first-run",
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
      ],
    });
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
    await waitFor(`content script to store account A (tab hidden: ${await tabCdp.evaluate("document.hidden")})`, () =>
      swCdp.evaluate(`chrome.storage.local.get(["accounts","chats"]).then(d => !!(d.accounts && d.accounts["${accA}"]) && Object.keys(d.chats || {}).length >= ${CHATS.A.length})`),
    );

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
    const popup = await devtools(`/json/new?chrome-extension://${extId}/popup/popup.html`, { method: "PUT" });
    const popupCdp = await cdpConnect(popup.webSocketDebuggerUrl);
    await waitFor("popup scripts", () => popupCdp.evaluate(`typeof chrome !== "undefined" && !!chrome.runtime`));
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

    [browserCdp, swCdp, tabCdp, popupCdp].forEach((c) => c.close());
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

run().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error("E2E ERROR:", err.message);
    process.exit(1);
  },
);
