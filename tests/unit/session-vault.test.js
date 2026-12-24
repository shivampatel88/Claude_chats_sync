// Unit tests for switching accounts through the session vault and for clearing tracked
// data: the real service worker scripts, run against mocked chrome APIs.
// Run: npm test   (CCT_SRC_DIR=<dir> tests another copy of the extension's sources)

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { IDBFactory, IDBKeyRange } = require("fake-indexeddb");

const SRC = process.env.CCT_SRC_DIR || path.join(__dirname, "../..");
const plain = (value) => JSON.parse(JSON.stringify(value));
const nowSec = () => Date.now() / 1000;

const cookie = (name, value, extra = {}) => ({
  name, value, domain: ".claude.ai", path: "/", secure: true, httpOnly: true, hostOnly: false, ...extra,
});

function storageArea(data) {
  return {
    data,
    async get(keys) {
      const names = keys == null ? Object.keys(data) : [].concat(keys);
      return plain(Object.fromEntries(names.filter((k) => k in data).map((k) => [k, data[k]])));
    },
    async set(items) { Object.assign(data, plain(items)); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; },
  };
}

// Like Chrome's: setting a cookie whose expirationDate has passed deletes it, silently.
function cookieJar(initial) {
  let jar = [...initial];
  const hostOf = (c) => c.domain.replace(/^\./, "");
  const api = {
    dropped: new Set(), // values the browser refuses to store
    session: () => jar.find((c) => c.name === "sessionKey")?.value,
    all: () => plain(jar),
    async getAll({ domain }) {
      return plain(jar.filter((c) => hostOf(c) === domain || hostOf(c).endsWith(`.${domain}`)));
    },
    async remove({ url, name }) {
      const { hostname, pathname } = new URL(url);
      jar = jar.filter((c) => !(c.name === name && hostOf(c) === hostname && c.path === pathname));
    },
    async set({ url, ...details }) {
      const stored = { ...details, domain: details.domain || new URL(url).hostname, hostOnly: !details.domain };
      jar = jar.filter((c) => !(c.name === stored.name && c.domain === stored.domain && c.path === stored.path));
      if (stored.expirationDate <= nowSec() || api.dropped.has(stored.value)) return null;
      jar.push(stored);
      return stored;
    },
  };
  return api;
}

function loadWorker({ jar = [], vault = {}, local = {}, fetch }) {
  const cookies = cookieJar(jar);
  const rules = new Map();
  let listener;
  const event = { addListener() {} };
  const chrome = {
    cookies,
    runtime: { id: "ext", getURL: (file) => `chrome-extension://ext/${file}`, onMessage: { addListener: (fn) => (listener = fn) } },
    storage: {
      // Seeded as a pre-IndexedDB vault, which the vault moves over on first read.
      local: storageArea({ ...local, sessionVault: vault }),
      sync: storageArea({}),
      onChanged: event,
    },
    tabs: { TAB_ID_NONE: -1 },
    declarativeNetRequest: {
      async updateDynamicRules() {},
      async updateSessionRules({ removeRuleIds = [], addRules = [] }) {
        removeRuleIds.forEach((id) => rules.delete(id));
        addRules.forEach((rule) => rules.set(rule.id, rule));
      },
    },
  };
  const requests = [];
  const context = vm.createContext({
    chrome,
    indexedDB: new IDBFactory(), IDBKeyRange, Blob, Response, CompressionStream, DecompressionStream,
    console: { log() {}, warn() {} },
    fetch: async (url) => {
      const rule = [...rules.values()][0];
      requests.push({ url, cookie: rule?.action.requestHeaders[0].value, session: cookies.session() });
      return fetch(url);
    },
    setTimeout, clearTimeout, AbortController, TextEncoder, URL,
  });
  context.self = context;
  context.importScripts = (file) =>
    vm.runInContext(fs.readFileSync(path.join(SRC, "background", file), "utf8"), context);
  context.importScripts("background.js");

  return {
    cookies, rules, requests,
    local: chrome.storage.local.data,
    localArea: chrome.storage.local,
    sync: chrome.storage.sync,
    vault: context.CctVault,
    messages: context.cctMessages,
    send: (message, url = "chrome-extension://ext/popup/popup.html", id = "ext") =>
      new Promise((resolve) => listener(message, { id, url }, (res) => resolve(plain(res)))),
  };
}

const JSON_200 = () => new Response("[]", { status: 200 });
const session = (cookies) => ({ accountId: "acc_b", orgId: "org-b", email: "b@example.com", expired: false, cookies });
const switchable = (overrides = {}) => loadWorker({
  jar: [cookie("sessionKey", "key-a"), cookie("lastActiveOrg", "org-a")],
  vault: { acc_b: session([cookie("sessionKey", "key-b", { expirationDate: nowSec() + 3600 }), cookie("lastActiveOrg", "org-b")]) },
  local: { currentAccountId: "acc_a" },
  fetch: JSON_200,
  ...overrides,
});
const restore = (worker) => worker.send({ type: "VAULT_RESTORE_SESSION", accountId: "acc_b" });

async function assertStillOnA(worker, before) {
  assert.deepEqual(worker.cookies.all(), before);
  assert.equal(worker.local.currentAccountId, "acc_a");
  assert.equal(worker.rules.size, 0);
}

for (const [label, cookies] of [
  ["expired", [cookie("sessionKey", "key-b", { expirationDate: nowSec() - 60 }), cookie("lastActiveOrg", "org-b")]],
  ["missing", [cookie("lastActiveOrg", "org-b")]],
]) {
  test(`a saved session whose sessionKey is ${label} is refused and the current login kept`, async () => {
    const worker = switchable({ vault: { acc_b: session(cookies) } });
    const before = worker.cookies.all();
    const res = await restore(worker);
    assert.equal(res.ok, false);
    assert.equal(res.expired, true);
    assert.ok(res.error);
    assert.equal(await worker.vault.hasSavedSession("acc_b"), false);
    await assertStillOnA(worker, before);
  });
}

for (const [label, fetch] of [
  ["a 401", () => new Response("", { status: 401 })],
  ["a JSON 403", () => new Response('{"error":{}}', { status: 403 })],
]) {
  test(`${label} from the server refuses the switch and keeps the current login`, async () => {
    const worker = switchable({ fetch });
    const before = worker.cookies.all();
    const res = await restore(worker);
    assert.equal(res.ok, false);
    assert.equal(res.expired, true);
    assert.match(worker.requests[0].cookie, /sessionKey=key-b/);
    assert.equal(await worker.vault.hasSavedSession("acc_b"), false);
    await assertStillOnA(worker, before);
  });
}

for (const [label, fetch] of [
  ["an HTML 403 (Cloudflare challenge)", () => new Response("<!DOCTYPE html>", { status: 403 })],
  ["a network error", () => { throw new TypeError("Failed to fetch"); }],
]) {
  test(`${label} is inconclusive, so the switch goes ahead`, async () => {
    const worker = switchable({ fetch });
    const res = await restore(worker);
    assert.equal(res.ok, true);
    assert.equal(worker.requests.length, 1);
    assert.equal(worker.cookies.session(), "key-b");
    assert.equal(worker.rules.size, 0);
    assert.equal(await worker.vault.hasSavedSession("acc_b"), true);
  });
}

test("a session key the browser won't store rolls back to the previous cookies", async () => {
  const worker = switchable();
  const before = worker.cookies.all().map((c) => [c.name, c.value]).sort();
  worker.cookies.dropped.add("key-b");
  const res = await restore(worker);
  assert.equal(res.ok, false);
  assert.deepEqual(worker.cookies.all().map((c) => [c.name, c.value]).sort(), before);
  assert.equal(worker.local.currentAccountId, "acc_a");
});

test("a valid session is checked before the jar changes, then switched to", async () => {
  const worker = switchable();
  const res = await restore(worker);
  assert.deepEqual(res, { ok: true, accountId: "acc_b", count: 2 });
  assert.equal(worker.requests.length, 1);
  assert.equal(worker.requests[0].session, "key-a");
  assert.equal(worker.cookies.session(), "key-b");
  assert.equal(worker.local.currentAccountId, "acc_b");
  assert.equal(worker.rules.size, 0);
});

test("a fresh login makes an expired session usable again", async () => {
  const worker = switchable();
  await worker.vault.markSessionExpired("acc_b");
  assert.equal(await worker.vault.hasSavedSession("acc_b"), false);
  // The user logs in to B, and the content script captures it.
  await worker.cookies.set({ url: "https://claude.ai/", ...cookie("sessionKey", "key-b2") });
  await worker.cookies.set({ url: "https://claude.ai/", ...cookie("lastActiveOrg", "org-b") });
  assert.equal((await worker.send({ type: "VAULT_CAPTURE_SESSION", accountId: "acc_b", orgId: "org-b" })).ok, true);
  assert.equal(await worker.vault.hasSavedSession("acc_b"), true);
  assert.equal((await restore(worker)).ok, true);
  assert.equal(worker.cookies.session(), "key-b2");
});

const REFUSED = { ok: false, error: "Not allowed from this page" };

test("scripts on web pages can't switch accounts, sync another account or clear data", async () => {
  const worker = switchable();
  const before = worker.cookies.all();
  for (const url of ["https://claude.ai/chat/1", "https://accounts.google.com/o/oauth2/auth", "https://evil.example/", undefined]) {
    for (const message of [
      { type: "VAULT_RESTORE_SESSION", accountId: "acc_b" },
      { type: "VAULT_SYNC_ACCOUNT", targetAccountId: "acc_b" },
      { type: "CLEAR_TRACKED_DATA", localKeys: ["currentAccountId"] },
      { type: "SET_LOGIN_HINT", email: "x@example.com" },
      { type: "SOMETHING_NEW" },
    ]) {
      assert.deepEqual(await worker.send(message, url === undefined ? null : url), REFUSED, `${message.type} from ${url}`);
    }
  }
  assert.deepEqual(await worker.send({ type: "VAULT_RESTORE_SESSION", accountId: "acc_b" }, "chrome-extension://other/x.html", "other"), REFUSED);
  await assertStillOnA(worker, before);
  assert.equal(worker.requests.length, 0);
});

test("the claude.ai script can still do its own work", async () => {
  const worker = switchable();
  const tab = "https://claude.ai/chat/1";
  assert.equal((await worker.send({ type: "COMMIT_LOCAL", change: { set: { x: 1 } } }, tab)).ok, true);
  assert.equal((await worker.send({ type: "VAULT_CAPTURE_SESSION", accountId: "acc_a", orgId: "org-a" }, tab)).ok, true);
});

test("a recovery journal planted in local storage is discarded, not acted on", async () => {
  const worker = switchable({
    local: { currentAccountId: "acc_a", vaultSwapRecoveryJournal: { activeAccountId: "acc_evil", activeCookies: [cookie("sessionKey", "key-evil")] } },
  });
  const before = worker.cookies.all();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assertStillOnA(worker, before);
  assert.equal("vaultSwapRecoveryJournal" in worker.local, false);
});

// A vault sync of B that is waiting for the server; answer() lets it finish.
async function startVaultSync() {
  let answer;
  let arrived;
  const answered = new Promise((resolve) => (answer = resolve));
  const requested = new Promise((resolve) => (arrived = resolve));
  let page = 0;
  const worker = switchable({
    local: { currentAccountId: "acc_a", accounts: { acc_a: { accountId: "acc_a" } }, chats: {} },
    fetch: async () => {
      arrived();
      await answered;
      return new Response(JSON.stringify(page++ ? [] : [{ uuid: "chat-1", name: "Budget" }]));
    },
  });
  const syncing = worker.send({ type: "VAULT_SYNC_ACCOUNT", targetAccountId: "acc_b" });
  await requested;
  return { worker, syncing, answer };
}
const clear = (worker) =>
  worker.send({ type: "CLEAR_TRACKED_DATA", localKeys: ["accounts", "chats", "currentAccountId"] });

test("clearing during a running vault sync stays cleared", async () => {
  const { worker, syncing, answer } = await startVaultSync();
  const clearing = clear(worker);
  await new Promise((resolve) => setTimeout(resolve, 50)); // let the clear get as far as it can
  answer();
  assert.equal((await syncing).ok, true);
  assert.deepEqual(await clearing, { ok: true });
  assert.deepEqual(worker.local, { migration_messageIndex_v1: true });
  // Only the account deletion tombstones survive a clear.
  assert.deepEqual(Object.keys(worker.sync.data), ["syncDeletedAccounts"]);
  assert.equal(await worker.vault.getSession("acc_b"), null);
});

test("an open popup can't restore cleared chats from sync storage", async () => {
  const { worker, syncing, answer } = await startVaultSync();
  answer();
  await syncing;
  const syncedChats = () => Object.keys(worker.sync.data).filter((key) => key.startsWith("syncChats_"));
  assert.ok(syncedChats().length > 0);

  // A popup merges synced chats into local ones whenever local data changes, so by the
  // time the local chats go, the synced ones must be gone already.
  const remove = worker.localArea.remove;
  let atLocalClear;
  let late;
  worker.localArea.remove = async (keys) => {
    if ([].concat(keys).includes("chats")) {
      atLocalClear = syncedChats();
      // Meanwhile a tab sends what it read before the clear.
      late = worker.send({ type: "SYNC_DATA", accounts: {}, chats: { "acc_a:old": { storageId: "acc_a:old", chatId: "old", accountId: "acc_a", title: "Old", lastSeen: 1 } } });
    }
    return remove(keys);
  };
  assert.deepEqual(await clear(worker), { ok: true });
  assert.deepEqual(atLocalClear, []);
  assert.equal((await late).ok, true);
  assert.deepEqual(syncedChats(), []);
});

test("a clear that fails still answers, and does not block later vault work", async () => {
  const worker = switchable();
  worker.sync.remove = async () => { throw new Error("sync unavailable"); };
  assert.deepEqual(await clear(worker), { ok: false, error: "sync unavailable" });
  assert.equal((await restore(worker)).ok, true);
});

// ── Message index: the worker's side of a scan ──
const TAB = "https://claude.ai/chat/1";
const chat = (chatId, accountId = "acc_a") => ({ accountId, chatId, serverUpdatedAt: 5, messages: ["hello there"] });
const indexed = async (worker, accountId = "acc_a") => (await worker.messages.list(accountId)).map((c) => c.chatId);

test("a scanned chat is stored for the run that is current, and only then", async () => {
  const worker = switchable({ local: { indexingQueue: { runId: "r1" } } });
  assert.deepEqual(await worker.send({ type: "INDEX_CHAT", runId: "r1", chat: chat("c1") }, TAB), { ok: true, stored: true });
  assert.deepEqual(await worker.send({ type: "INDEX_CHAT", runId: "old", chat: chat("c2") }, TAB), { ok: true, stored: false });
  delete worker.local.indexingQueue;
  assert.deepEqual(await worker.send({ type: "INDEX_CHAT", runId: "r1", chat: chat("c3") }, TAB), { ok: true, stored: false });
  assert.deepEqual(await indexed(worker), ["c1"]);
});

test("Turn off landing during the write takes the chat back", async () => {
  const worker = switchable({ local: { indexingQueue: { runId: "r1" } } });
  const put = worker.messages.put;
  worker.messages.put = async (record) => {
    delete worker.local.indexingQueue; // the popup: queue first, then the account's index
    await worker.messages.deleteAccount("acc_a");
    await put(record);
  };
  assert.deepEqual(await worker.send({ type: "INDEX_CHAT", runId: "r1", chat: chat("c1") }, TAB), { ok: true, stored: false });
  assert.deepEqual(await indexed(worker), []);
});

test("a claude.ai script can list indexed chats but not their text", async () => {
  const worker = switchable({ local: { indexingQueue: { runId: "r1" } } });
  await worker.send({ type: "INDEX_CHAT", runId: "r1", chat: chat("c1") }, TAB);
  const listed = await worker.send({ type: "LIST_INDEXED_CHATS", accountId: "acc_a" }, TAB);
  assert.equal(listed.chats.length, 1);
  assert.ok(!JSON.stringify(listed).includes("hello"));
});

test("clearing tracked data clears the message index", async () => {
  const worker = switchable({ local: { indexingQueue: { runId: "r1" } } });
  await worker.send({ type: "INDEX_CHAT", runId: "r1", chat: chat("c1") }, TAB);
  assert.deepEqual(await clear(worker), { ok: true });
  assert.deepEqual(await indexed(worker), []);
});
