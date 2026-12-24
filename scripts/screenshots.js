// Renders the real popup with invented data and saves the README screenshots.
//
// popup/popup.html is served from the working tree and opened in headless Edge with
// chrome.* stubbed, so the images always show the current UI and nobody's real chats.
//
// Usage: npm run screenshots        (Node 22+, Microsoft Edge or CHROME_PATH)
// Writes assets/popup-dark.png, popup-search.png, popup-light.png and popup-accounts.png.

"use strict";

/* global document, window -- for installChromeStub, which runs in the page */

const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "assets");
const WIDTH = 416;
const HEIGHT = 600;
const SCALE = 2;
const TIMEOUT_MS = 15000;

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Invented data ──────────────────────────────────────────────────────────

const ACCOUNTS = {
  personal: { org: "11111111-aaaa-4aaa-8aaa-111111111111", name: "Personal", email: "sam@example.com", color: "#22b8cf" },
  work: { org: "22222222-bbbb-4bbb-8bbb-222222222222", name: "Work", email: "sam.work@example.com", color: "#9775fa" },
  side: { org: "33333333-cccc-4ccc-8ccc-333333333333", name: "Side project", email: "hello@example.com", color: "#f59f00" },
};
const CURRENT = "work";
const QUERY = "retry";

const HOUR = 60;
const DAY = 24 * HOUR;
// [account, minutes ago, title, options]
const CHATS = [
  ["work", 4, "Retry queue for failed webhooks", { indexed: ["How should a retry queue handle webhooks that fail with a 500?", "Use exponential backoff with jitter, and cap each retry at five attempts."] }],
  ["side", 38, "Name ideas for a plant care app"],
  ["personal", 95, "Weeknight dinners with chickpeas", { starred: true }],
  ["work", 3 * HOUR, "Quarterly planning outline"],
  ["side", 5 * HOUR, "Landing page copy, second draft"],
  ["work", DAY + 40, "Explain this SQL query plan", { starred: true }],
  ["personal", DAY + 3 * HOUR, "Three days in Lisbon in spring"],
  ["work", DAY + 6 * HOUR, "Postgres connection pool sizing", { indexed: ["Our pool runs out of connections under load.", "Lower the pool size, then retry the transaction once when a connection times out."] }],
  ["side", 2 * DAY, "Offline sync for a notes app", { indexed: ["What happens to edits made offline?", "Keep them in a local queue and retry the upload when the network returns."] }],
  ["personal", 2 * DAY + 5 * HOUR, "Beginner strength routine"],
  ["work", 3 * DAY, "Interview questions for a backend role"],
  ["personal", 3 * DAY + 4 * HOUR, "Fixing a squeaky door hinge"],
  ["side", 4 * DAY, "Pricing page: monthly or yearly?"],
  ["work", 5 * DAY, "Flaky test in the checkout suite", { indexed: ["This test fails about one run in ten.", "Avoid adding a retry here; wait for the network response instead."] }],
  ["personal", 6 * DAY, "Understanding index funds"],
  ["work", 8 * DAY, "Migrating cron jobs to a scheduler"],
  ["personal", 9 * DAY, "Birthday speech for my sister"],
  ["side", 11 * DAY, "Icon set for watering reminders"],
  ["work", 13 * DAY, "Incident review template"],
  ["personal", 16 * DAY, "Sourdough starter won't rise"],
  ["side", 18 * DAY, "First-run screen feedback"],
  ["work", 22 * DAY, "Caching strategy for product images"],
  ["personal", 26 * DAY, "Books like a slow mystery novel"],
  ["side", 31 * DAY, "App store description"],
  ["work", 36 * DAY, "Onboarding checklist for new engineers"],
];

// The popup groups chats by calendar day, so its clock is pinned to mid-afternoon:
// otherwise a run just after midnight would file recent chats under Yesterday.
const CLOCK_OFFSET = new Date().setHours(16, 10, 0, 0) - Date.now();

function demoStorage() {
  const now = Date.now() + CLOCK_OFFSET;
  const idOf = (key) => `acc_org_${ACCOUNTS[key].org.replace(/[^a-z0-9]/gi, "").slice(0, 16)}`; // accountIdForOrg in shared.js
  const local = {
    accounts: {}, chats: {}, starredChatIds: [], sessionVault: {},
    currentAccountId: idOf(CURRENT),
    allowedIndexingAccounts: Object.keys(ACCOUNTS).map(idOf),
    profileLocalId: "profile_demo",
    searchMode: "text",
    starredExpanded: true,
    syncStatus: { ok: true, updatedAt: now - 60000 },
  };
  for (const [key, a] of Object.entries(ACCOUNTS)) {
    const accountId = idOf(key);
    local.accounts[accountId] = {
      accountId, email: a.email, displayName: a.name, autoDetectedName: false, color: a.color,
      firstSeen: now - 60 * DAY * 60000, lastSeen: now,
    };
    // Read from here once and moved to IndexedDB by session-vault.js.
    local.sessionVault[accountId] = {
      accountId, orgId: a.org, email: a.email, savedAt: now - 2 * HOUR * 60000, expired: false,
      cookies: [{ name: "sessionKey", value: "demo", domain: ".claude.ai", path: "/", secure: true, expirationDate: now / 1000 + 86400 * 20 }],
    };
  }
  const messages = [];
  CHATS.forEach(([key, minutes, title, opts = {}], i) => {
    const accountId = idOf(key);
    const chatId = `d0000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const storageId = `${accountId}:${chatId}`;
    const at = now - minutes * 60000;
    local.chats[storageId] = {
      storageId, chatId, accountId, title, url: `https://claude.ai/chat/${chatId}`,
      firstSeen: at, lastSeen: now, serverUpdatedAt: at,
    };
    if (opts.starred) local.starredChatIds.push(storageId);
    messages.push({ accountId, chatId, serverUpdatedAt: at, messages: opts.indexed || [title] });
  });
  return { local, messages };
}

// ─── Stub that runs in the page before any popup script ─────────────────────

function installChromeStub(local, page, clockOffset) {
  const RealDate = Date;
  window.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.now() + clockOffset])); }
    static now() { return RealDate.now() + clockOffset; }
  };

  const event = { addListener() {}, removeListener() {} };
  // Like chrome.storage: a string, an array, an object of defaults or null; callback or promise.
  const area = (data) => {
    const reply = (value, cb) => (cb ? void setTimeout(() => cb(value), 0) : Promise.resolve(value));
    return {
      QUOTA_BYTES: 102400,
      get(keys, cb) {
        const wanted = keys == null ? Object.keys(data) : typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
        const defaults = keys && typeof keys === "object" && !Array.isArray(keys) ? keys : {};
        const out = { ...defaults };
        for (const k of wanted) if (k in data) out[k] = data[k];
        return reply(structuredClone(out), cb);
      },
      set(values, cb) { Object.assign(data, structuredClone(values)); return reply(undefined, cb); },
      remove(keys, cb) { for (const k of [].concat(keys)) delete data[k]; return reply(undefined, cb); },
      getBytesInUse(_keys, cb) { return reply(9400, cb); },
    };
  };

  // The page "behind" the popup, for the glass to pick its colours from.
  const capture = () => {
    const c = document.createElement("canvas");
    c.width = 1664; c.height = 1200;
    const g = c.getContext("2d");
    g.fillStyle = page.base;
    g.fillRect(0, 0, c.width, c.height);
    for (const [x, y, r, color] of page.blobs) {
      const grad = g.createRadialGradient(x, y, 0, x, y, r);
      grad.addColorStop(0, color);
      grad.addColorStop(1, "transparent");
      g.fillStyle = grad;
      g.fillRect(0, 0, c.width, c.height);
    }
    return c.toDataURL("image/jpeg", 0.9);
  };

  const respond = (message, cb) => {
    const value = { ok: true };
    if (typeof cb === "function") return void setTimeout(() => cb(value), 0);
    return Promise.resolve(value);
  };
  const stub = {
    runtime: { id: "demo", lastError: undefined, sendMessage: respond, onMessage: event, getURL: (p) => `/${p}`, getManifest: () => ({ version: "demo" }) },
    storage: { local: area(local), sync: area({}), onChanged: event },
    tabs: { captureVisibleTab: async () => capture(), query: async () => [], create: async () => ({}), reload: async () => {}, sendMessage: async () => ({}) },
  };
  Object.defineProperty(window, "chrome", { value: stub, configurable: true });
}

// The glass samples the right 416x600 of the window: x 832-1664 at 2x.
const DARK_PAGE = { base: "#12182b", blobs: [[900, 60, 620, "#b4552f"], [1640, 380, 700, "#2456b8"], [1000, 1180, 640, "#1f7a74"]] };
const LIGHT_PAGE = { base: "#f4f6fb", blobs: [[900, 40, 640, "#ffc9a3"], [1660, 420, 720, "#a9c8ff"], [1000, 1180, 620, "#b5ead7"]] };

const SHOTS = [
  { file: "popup-dark.png", page: DARK_PAGE, expect: ["Weeknight dinners with chickpeas", "Retry queue for failed webhooks"] },
  { file: "popup-light.png", page: LIGHT_PAGE, expect: ["Weeknight dinners with chickpeas", "Retry queue for failed webhooks"] },
  {
    file: "popup-search.png",
    page: DARK_PAGE,
    // Real input, as a user types; the snippet only exists if message text was searched.
    prepare: async (cdp) => {
      await cdp.evaluate(`document.getElementById("searchInput").focus()`);
      await cdp.send("Input.insertText", { text: QUERY });
    },
    expect: ["Retry queue for failed webhooks", "retry the transaction"],
    check: `[...document.querySelectorAll("#chatList mark, #chatList [class*=highlight]")].some((m) => m.textContent.toLowerCase() === ${JSON.stringify(QUERY)})`,
  },
  {
    file: "popup-accounts.png",
    page: DARK_PAGE,
    prepare: async (cdp) => {
      await cdp.evaluate(`document.getElementById("semanticGearBtn").click()`);
      await sleep(300);
      const found = await cdp.evaluate(`(() => {
        const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.trim() === "Accounts");
        if (tab) tab.click();
        return !!tab;
      })()`);
      return found ? null : 'settings has no "Accounts" tab yet';
    },
    expect: ["Saved login", "Sync storage used"],
    check: `[...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.trim() === "Accounts" && t.getAttribute("aria-selected") === "true")
      && document.getElementById("settingsAccountSelect").options.length >= ${Object.keys(ACCOUNTS).length}`,
  },
];

// ─── Browser plumbing (same approach as tests/e2e/extension.test.js) ────────

function startServer() {
  const server = http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(new URL(req.url, "http://localhost").pathname));
    if (!file.startsWith(ROOT + path.sep) || !MIME[path.extname(file)] || !fs.existsSync(file)) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)], "Cache-Control": "no-store" });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function findBrowser() {
  const found = [
    process.env.CHROME_PATH,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/microsoft-edge",
    "/usr/bin/chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].find((p) => p && fs.existsSync(p));
  if (!found) throw new Error("No Chromium-based browser found; set CHROME_PATH");
  return found;
}

async function waitFor(label, fn) {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(100);
  }
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("DevTools connection failed")), { once: true });
  });
  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params.exceptionDetails;
      errors.push((d.exception && d.exception.description) || d.text);
    }
    const settle = pending.get(msg.id);
    if (!settle) return;
    pending.delete(msg.id);
    settle(msg);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => reject(new Error(`${method}: no reply`)), TIMEOUT_MS);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`Page error: ${(r.exceptionDetails.exception || {}).description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  return { send, evaluate, errors, close: () => ws.close() };
}

async function takeShot(shot, base, debugPort) {
  const demo = demoStorage();
  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = await connect(target.webSocketDebuggerUrl);
  try {
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `if (location.protocol === "http:") (${installChromeStub})(${JSON.stringify(demo.local)}, ${JSON.stringify(shot.page)}, ${CLOCK_OFFSET});`,
    });
    await cdp.send("Page.navigate", { url: `${base}/popup/popup.html` });
    await waitFor("the chat list", () => cdp.evaluate(`!!document.getElementById("chatList") && document.getElementById("chatList").innerText.includes(${JSON.stringify(CHATS[0][2])})`));
    await waitFor("the glass", () => cdp.evaluate(`document.documentElement.dataset.glassSource === "tab"`));

    await cdp.evaluate(`Promise.all(${JSON.stringify(demo.messages)}.map((chat) => cctMessages.put(chat))).then(() => refreshMessageIndex())`);

    const skip = shot.prepare && (await shot.prepare(cdp));
    if (skip) {
      console.warn(`SKIPPED  ${shot.file}: ${skip}`);
      return false;
    }
    // On screen, not merely in the DOM: text scrolled or clipped out of view does not count.
    for (const text of shot.expect) {
      await waitFor(`"${text}" to be visible in ${shot.file}`, () => cdp.evaluate(`(() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
        for (let el = walker.nextNode(); el; el = walker.nextNode()) {
          if (!el.textContent.includes(${JSON.stringify(text)}) || [...el.children].some((c) => c.textContent.includes(${JSON.stringify(text)}))) continue;
          const r = el.getBoundingClientRect();
          const hit = r.width && document.elementFromPoint(r.left + Math.min(r.width / 2, 20), r.top + r.height / 2);
          if (hit && (el.contains(hit) || hit.contains(el))) return true;
        }
        return false;
      })()`));
    }
    if (shot.check && !(await cdp.evaluate(shot.check))) throw new Error(`${shot.file}: expected state not reached (${shot.check})`);
    if (cdp.errors.length) throw new Error(`${shot.file}: the popup threw\n${cdp.errors.join("\n")}`);

    await sleep(900); // let the backdrop fade and panel transitions finish
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT_DIR, shot.file), Buffer.from(data, "base64"));
    console.log(`SAVED    ${path.join(OUT_DIR, shot.file)}`);
    return true;
  } finally {
    cdp.close();
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`);
  }
}

// Serves the working tree and runs `use(base, debugPort)` with a browser that is closed after.
async function withBrowser(use) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cct-shots-"));
  const profile = path.join(tmp, "profile");
  const server = await startServer();
  const browser = spawn(findBrowser(), [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--hide-scrollbars",
    // Keep Edge from signing this profile into the Windows user's Microsoft account and syncing their data into it.
    "--disable-sync", "--disable-background-networking", "--disable-component-extensions-with-background-pages",
    "--disable-features=msImplicitSignin,msSeamlessWebToBrowserSignIn",
    "about:blank",
  ], { stdio: "ignore" });
  try {
    // Port 0 lets the browser pick a free port, which it writes to this file.
    const portFile = path.join(profile, "DevToolsActivePort");
    const debugPort = await waitFor("the browser", () => fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").split("\n")[0].trim());
    const base = `http://127.0.0.1:${server.address().port}`;
    await use(base, debugPort);
  } finally {
    const exited = new Promise((resolve) => browser.once("exit", resolve));
    browser.kill();
    await Promise.race([exited, sleep(3000)]);
    server.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch (err) {
      console.error(`WARNING: could not delete the temporary profile, delete it by hand: ${tmp} (${err.code})`);
    }
  }
}

async function main() {
  await withBrowser(async (base, debugPort) => {
    for (const shot of SHOTS) await takeShot(shot, base, debugPort);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`FAILED   ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { withBrowser, connect, waitFor }; // for benchmark-search.js
