// Unit tests for the Claude tab's scripts (dist/content/search-indexer.js with
// content/content-script.js), against a fake chrome.storage, claude.ai API and page.
// Run: npm test

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "../..");
// Same order as manifest.json.
const SCRIPTS = ["shared/shared.js", "dist/shared/search-storage.js", "dist/content/search-indexer.js", "content/content-script.js"];

const ACCOUNTS = {
  A: { org: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", email: "alice@example.com" },
  B: { org: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", email: "bob@example.com" },
};
const ORG_A = ACCOUNTS.A.org;
const ACC_A = "acc_org_aaaaaaaa11114111";
const ACC_B = "acc_org_bbbbbbbb22224222";
const UPDATED = Date.UTC(2025, 0, 1);

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const settle = async () => {
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve));
};
function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}
const element = (testId, text) => ({ testId, textContent: text, getAttribute: () => null, getBoundingClientRect: () => ({ width: 0, height: 0 }) });

function chatLink(chatId, title) {
  return {
    ...element(null, title),
    getAttribute: (name) => (name === "href" ? `/chat/${chatId}` : null),
    getBoundingClientRect: () => ({ width: 10, height: 10, top: 0, left: 0 }),
    querySelector: () => null,
  };
}

// Loads one claude.ai tab. `server.who` is the account its cookies are logged in as.
async function openTab({ local = {}, server = {}, elements = [], links = [] } = {}) {
  const store = clone(local);
  const env = { store, indexed: new Map(), timers: [], clock: 0, fetched: [], onSet: null };
  Object.assign(server, { who: "A", chats: { A: [], B: [] }, accountOk: true, ...server });

  const listeners = [];
  const emit = (before) => {
    const changes = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(store)])) {
      if (JSON.stringify(before[key]) !== JSON.stringify(store[key])) changes[key] = { oldValue: before[key], newValue: clone(store[key]) };
    }
    if (Object.keys(changes).length > 0) setImmediate(() => listeners.forEach((listener) => listener(changes, "local")));
  };
  // Calls take effect in order and answer asynchronously, by callback or promise.
  const call = (fn) => (arg, callback) => {
    const result = fn(arg);
    if (callback) return void setImmediate(() => callback(result));
    return new Promise((resolve) => setImmediate(() => resolve(result)));
  };
  const area = {
    get: call((keys) => {
      const names = keys === null ? Object.keys(store) : [].concat(keys);
      return clone(Object.fromEntries(names.filter((name) => name in store).map((name) => [name, store[name]])));
    }),
    set: call((values) => {
      if (env.onSet) env.onSet(values);
      const before = clone(store);
      Object.assign(store, clone(values));
      emit(before);
    }),
    remove: call((keys) => {
      const before = clone(store);
      for (const key of [].concat(keys)) delete store[key];
      emit(before);
    }),
  };
  env.storage = area;

  const context = {
    TextEncoder, URL, crypto, Uint8Array, Int8Array,
    btoa, atob,
    console: { log() {}, info() {}, warn() {}, error() {}, group() {}, groupEnd() {} },
    setTimeout: (fn, delay) => env.timers.push({ fn, delay }),
    clearTimeout: (id) => id && (env.timers[id - 1] = null),
    location: new URL("https://claude.ai/recents"),
    addEventListener() {},
    getComputedStyle: () => ({}),
    MutationObserver: class {
      constructor(fn) { (env.observers ||= []).push(fn); }
      observe() {}
      disconnect() {}
    },
    document: {
      hidden: false, readyState: "complete", cookie: "", body: {},
      addEventListener() {},
      getElementById: () => null,
      querySelectorAll(selector) {
        if (selector === 'a[href*="/chat/"]') return links;
        const exact = selector.match(/^\[data-testid="(.*)"\]$/);
        const partial = selector.match(/^\[data-testid\*="(.*)"\]$/);
        return elements.filter(({ testId }) => (exact ? testId === exact[1] : partial ? testId.includes(partial[1]) : testId === selector));
      },
    },
    navigator: {
      locks: {
        // Exclusive and not reentrant, like Web Locks.
        tail: Promise.resolve(),
        request(_name, fn) {
          const result = this.tail.then(fn);
          this.tail = result.catch(() => {});
          return result;
        },
      },
    },
    async fetch(url) {
      const reply = (status, body) => ({ ok: status === 200, status, json: async () => clone(body) });
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/api/organizations") return reply(200, [{ uuid: ACCOUNTS[server.who].org }]);
      if (pathname === "/api/account") return server.accountOk ? reply(200, { email_address: ACCOUNTS[server.who].email }) : reply(500);
      const [, org, chatId] = pathname.match(/organizations\/([^/]+)\/chat_conversations\/?(.*)$/);
      if (org !== ACCOUNTS[server.who].org) return reply(403);
      if (!chatId) return reply(200, server.chats[server.who].slice(Number(searchParams.get("offset"))));
      env.fetched.push(chatId);
      if (server.beforeContent) await server.beforeContent(chatId);
      return server.contentStatus ? reply(server.contentStatus) : reply(200, { chat_messages: server.messages || [{ sender: "human", text: `about ${chatId}` }] });
    },
    chrome: {
      runtime: {
        id: "ext",
        onMessage: { addListener() {} },
        // The background worker's side; its real INDEX_CHAT is tested in session-vault.test.js.
        async sendMessage({ type, change, runId, chat, accountId }) {
          if (type === "INDEX_CHAT") {
            const stored = Boolean(store.indexingQueue && store.indexingQueue.runId === runId);
            if (stored) env.indexed.set(`${chat.accountId}:${chat.chatId}`, clone(chat));
            return { ok: true, stored };
          }
          if (type === "LIST_INDEXED_CHATS") {
            return { ok: true, chats: [...env.indexed.values()].filter((c) => c.accountId === accountId) };
          }
          if (type !== "COMMIT_LOCAL") return { ok: true };
          const before = clone(store);
          Object.assign(store, clone(change.set || {}));
          for (const key of ["accounts", "chats"]) if (change[key]) store[key] = context.applyRecordChange(store[key], clone(change[key]));
          if (change.deletedChatIds) {
            const ids = new Set([...(store.deletedChatIds || []), ...(change.deletedChatIds.add || [])]);
            for (const id of change.deletedChatIds.remove || []) ids.delete(id);
            store.deletedChatIds = [...ids];
          }
          emit(before);
          return { ok: true };
        },
      },
      storage: { local: area, onChanged: { addListener: (listener) => listeners.push(listener) } },
    },
  };
  context.window = context;
  vm.createContext(context);
  context.clock = () => env.clock;
  vm.runInContext("{ const now = Date.now; Date.now = () => now() + clock(); }", context);
  for (const file of SCRIPTS) vm.runInContext(fs.readFileSync(path.join(ROOT, file), "utf8"), context, { filename: file });
  await settle();

  env.window = context;
  env.queue = context.__cctInternal.queue;
  env.indexAccount = context.__cctInternal.indexAccount;
  // Runs the pending timers with this delay (every scrape / queue step / sync due then).
  env.runTimers = async (delay) => {
    env.timers.forEach((timer, i) => {
      if (timer && timer.delay === delay) {
        env.timers[i] = null;
        timer.fn();
      }
    });
    await settle();
  };
  // The first scrape after a page load only confirms the org; the next one saves.
  env.confirmOrg = async () => {
    await env.runTimers(800);
    await env.runTimers(1200);
  };
  env.scrape = async () => {
    await env.runTimers(1800);
    await env.runTimers(1200);
  };
  env.pendingSteps = () => env.timers.filter((timer) => timer && (timer.delay === 0 || timer.delay === 2500)).length;
  env.texts = (accountId = ACC_A) => [...env.indexed.keys()].filter((id) => id.startsWith(`${accountId}:`));
  // The popup's Turn Off: the queue first, then the account's text and embeddings.
  env.turnOff = async () => {
    await area.remove(["indexingQueue"]);
    for (const id of env.texts()) env.indexed.delete(id);
    await area.remove([`embeddingIndex_${ACC_A}`]);
  };
  return env;
}

function assertStopped(tab) {
  assert.equal(tab.store.indexingQueue, undefined, "the queue is back");
  assert.deepEqual(tab.texts(), [], "index text is back");
  assert.equal(tab.store[`embeddingIndex_${ACC_A}`], undefined, "embeddings are back");
  assert.equal(tab.pendingSteps(), 0, "another step is scheduled");
}

test("an uncancelled scan indexes every chat and completes", async () => {
  const tab = await openTab();
  await tab.queue.start(ACC_A, ORG_A, ["c1", "c2"]);
  await settle();
  await tab.runTimers(0);
  tab.clock += 2500;
  await tab.runTimers(2500);
  await tab.runTimers(2500);
  assert.deepEqual(tab.texts(), [`${ACC_A}:c1`, `${ACC_A}:c2`]);
  assert.equal(tab.store.indexingQueue.status, "complete");
});

test("a scan sends every message to the index, and a short extract to Gemini", async () => {
  const long = "x".repeat(3000);
  const tab = await openTab({ server: { messages: [
    { sender: "human", text: `first ${long}` },
    { sender: "assistant", content: [{ type: "text", text: "the middle answer" }, { type: "tool_use", input: {} }] },
    { sender: "human", text: "  " },
    { sender: "assistant", text: `last ${long}` },
  ] } });
  let embedded;
  tab.window.generateEmbedding = async (text) => { embedded = text; return [1]; };
  await tab.queue.start(ACC_A, ORG_A, ["c1"], { c1: 7 }, "key");
  await settle();
  await tab.runTimers(0);
  const chat = tab.indexed.get(`${ACC_A}:c1`);
  assert.equal(chat.serverUpdatedAt, 7);
  assert.deepEqual(chat.messages.map((m) => m.slice(0, 17)), [`first ${"x".repeat(11)}`, "the middle answer", `last ${"x".repeat(12)}`]);
  assert.ok(embedded.startsWith("first x") && embedded.includes(" last x") && embedded.length <= 2001, `${embedded.length} characters`);
  assert.ok(!embedded.includes("middle"));
});

test("Turn Off during a chat fetch stops the scan and leaves nothing behind", async () => {
  const gate = deferred();
  const tab = await openTab({ server: { beforeContent: () => gate.promise } });
  tab.indexed.set(`${ACC_A}:old`, { accountId: ACC_A, chatId: "old", messages: ["x"] });
  await tab.queue.start(ACC_A, ORG_A, ["c1", "c2"]);
  await settle();
  await tab.runTimers(0);
  assert.deepEqual(tab.fetched, ["c1"]);
  await tab.turnOff();
  gate.resolve();
  await settle();
  assertStopped(tab);
});

test("Turn Off during an embedding request stops the scan and leaves nothing behind", async () => {
  const gate = deferred();
  const tab = await openTab();
  let requested = 0;
  tab.window.generateEmbedding = async () => {
    requested++;
    await gate.promise;
    return [1, 2, 3];
  };
  await tab.queue.start(ACC_A, ORG_A, ["c1", "c2"], {}, "key");
  await settle();
  await tab.runTimers(0);
  assert.equal(requested, 1);
  await tab.turnOff();
  gate.resolve();
  await settle();
  assertStopped(tab);
});

test("removing the Gemini key mid-scan stops embeddings but not the scan", async () => {
  const gate = deferred();
  const tab = await openTab({
    local: { semanticSettings: { enabled: true, apiKey: "key" } },
    server: { beforeContent: () => gate.promise },
  });
  let requested = 0;
  tab.window.generateEmbedding = async () => { requested++; return [1]; };
  await tab.queue.start(ACC_A, ORG_A, ["c1"], {}, "key");
  await settle();
  await tab.runTimers(0);
  await tab.storage.remove(["semanticSettings"]);
  await settle();
  gate.resolve();
  await settle();
  assert.equal(requested, 0);
  assert.deepEqual(tab.texts(), [`${ACC_A}:c1`]);
});

test("Turn Off during the 403 organization check stops the scan", async () => {
  const gate = deferred();
  const tab = await openTab({ server: { contentStatus: 403 } });
  tab.window.__cctInternal.fetchOrganizationId = () => gate.promise;
  await tab.queue.start(ACC_A, ORG_A, ["c1"]);
  await settle();
  await tab.runTimers(0);
  await tab.turnOff();
  gate.resolve(ORG_A);
  await settle();
  assertStopped(tab);
  assert.ok(!tab.timers.some((timer) => timer && timer.delay === 5 * 60 * 1000), "a retry is scheduled");
});

test("Turn Off landing just before the step's save doesn't bring the queue back", async () => {
  const tab = await openTab();
  await tab.queue.start(ACC_A, ORG_A, ["c1", "c2"]);
  await settle();
  tab.onSet = (values) => {
    if (!values.indexingQueue) return;
    tab.onSet = null;
    tab.turnOff();
  };
  await tab.runTimers(0);
  await settle();
  assert.equal(tab.store.indexingQueue, undefined);
  tab.clock += 2500;
  await tab.runTimers(2500);
  assertStopped(tab);
});

test("a run started while another is mid-step is not overwritten by it", async () => {
  const gate = deferred();
  const server = { beforeContent: () => gate.promise };
  const tab = await openTab({ server });
  await tab.queue.start(ACC_A, ORG_A, ["c1", "c2"]);
  await settle();
  await tab.runTimers(0);
  const started = tab.queue.start(ACC_A, ORG_A, ["n1", "n2", "n3"]);
  await settle();
  gate.resolve();
  await started;
  await settle();
  assert.deepEqual(tab.store.indexingQueue.pendingChatIds, ["n1", "n2", "n3"]);
  await tab.runTimers(0);
  assert.deepEqual(tab.fetched, ["c1", "n1"]);
  assert.deepEqual(tab.store.indexingQueue.pendingChatIds, ["n2", "n3"]);
});

test("a queue stored by the previous version (no run id) still runs", async () => {
  const tab = await openTab();
  tab.store.indexingQueue = {
    accountId: ACC_A, orgId: ORG_A, pendingChatIds: ["c1"], doneChatIds: [], failedChatIds: [],
    status: "running", pausedAt: null, startedAt: 1, updatedAtMap: {}, embeddingError: null,
  };
  tab.queue.resume();
  await settle();
  await tab.runTimers(0);
  assert.deepEqual(tab.texts(), [`${ACC_A}:c1`]);
  assert.deepEqual(tab.store.indexingQueue.doneChatIds, ["c1"]);
});

test("a scan tracks the account's missing chats before fetching, and leaves tracked ones alone", async () => {
  const iso = new Date(UPDATED).toISOString();
  const tracked = { storageId: `${ACC_A}:c1`, chatId: "c1", accountId: ACC_A, title: "Mine", firstSeen: 5, lastSeen: 6, sidebarOrder: 3 };
  const tab = await openTab({
    // c2 has a deletion waiting to sync, which would drop it again.
    local: { chats: { [`${ACC_A}:c1`]: tracked }, deletedChatIds: [`${ACC_A}:c2`, `${ACC_A}:gone`] },
    server: { chats: { A: [{ uuid: "c1", name: "Server title", updated_at: iso }, { uuid: "c2", name: "Old chat", updated_at: iso }], B: [] } },
  });
  await tab.indexAccount(ACC_A, null);
  assert.deepEqual(tab.fetched, []);
  assert.deepEqual(clone(tab.store.chats), {
    [`${ACC_A}:c1`]: tracked,
    [`${ACC_A}:c2`]: {
      storageId: `${ACC_A}:c2`, chatId: "c2", accountId: ACC_A, title: "Old chat", url: "https://claude.ai/chat/c2",
      firstSeen: UPDATED, lastSeen: UPDATED, serverUpdatedAt: UPDATED,
    },
  });
  assert.deepEqual(tab.store.deletedChatIds, [`${ACC_A}:gone`]);
  assert.deepEqual(tab.store.indexingQueue.pendingChatIds, ["c1", "c2"]);
});

test("indexAccount discards a chat list that came from another org", async () => {
  const server = { chats: { A: [], B: [{ uuid: "b1", name: "Bravo" }] } };
  const tab = await openTab({ server });
  server.who = "B";
  tab.clock += 61 * 1000; // past the cached org's lifetime
  await tab.indexAccount(ACC_A, ORG_A);
  await settle();
  assert.equal(tab.store.indexingQueue, undefined);
  assert.equal(tab.store.chats, undefined);
});

test("an API sync whose login changed doesn't delete the previous account's chats", async () => {
  const server = { chats: { A: [], B: [{ uuid: "b1", name: "Bravo" }] } };
  const kept = { storageId: `${ACC_A}:a2`, chatId: "a2", accountId: ACC_A, title: "Kept", lastSeen: 1 };
  const tab = await openTab({ local: { chats: { [`${ACC_A}:a2`]: kept } }, server, links: [chatLink("a1", "Alpha")] });
  await tab.confirmOrg();
  server.who = "B";
  tab.clock += 61 * 1000; // past the cached org's lifetime
  await tab.scrape();
  assert.deepEqual(Object.keys(tab.store.chats).sort(), [`${ACC_A}:a1`, `${ACC_A}:a2`]);
});

// The page has other people's emails in a message and in a chat title.
const strangers = [element("user-message", "write to mallory@example.com"), element("nav", "Mail to carol@example.com")];
const scrapeEmail = async (tab) => {
  await tab.confirmOrg();
  await tab.scrape();
  return tab.store.accounts[ACC_A].email;
};

test("a wrong stored account email is corrected from /api/account", async () => {
  const local = { accounts: { [ACC_A]: { accountId: ACC_A, email: "mallory@example.com", displayName: "mallory" } } };
  const tab = await openTab({ local, elements: strangers, links: [chatLink("a1", "Alpha")] });
  assert.equal(await scrapeEmail(tab), "alice@example.com");
  assert.equal(tab.store.accounts[ACC_A].displayName, "alice");
});

test("emails in messages and titles are never the account's, even if /api/account fails", async () => {
  const tab = await openTab({ server: { accountOk: false }, elements: strangers, links: [chatLink("a1", "Alpha")] });
  assert.equal(await scrapeEmail(tab), null);
  const local = { accounts: { [ACC_A]: { accountId: ACC_A, email: "alice@example.com" } } };
  const known = await openTab({ local, server: { accountOk: false }, elements: strangers, links: [chatLink("a1", "Alpha")] });
  assert.equal(await scrapeEmail(known), "alice@example.com");
});

test("the account menu's email doesn't override /api/account", async () => {
  const tab = await openTab({ elements: [element("user-menu-email", "stale@example.com")], links: [chatLink("a1", "Alpha")] });
  tab.observers.forEach((onMutation) => onMutation([]));
  await tab.runTimers(500);
  assert.equal(await scrapeEmail(tab), "alice@example.com");
});

test("after an account switch the previous account's email isn't used for the new one", async () => {
  const server = {};
  const tab = await openTab({ server, links: [chatLink("b1", "Bravo")] });
  assert.equal(await scrapeEmail(tab), "alice@example.com");
  Object.assign(server, { who: "B", accountOk: false });
  await tab.storage.set({ currentAccountId: ACC_B }); // init runs again
  await settle();
  await tab.runTimers(1200);
  await tab.runTimers(3500);
  await tab.runTimers(1200);
  assert.equal(tab.store.accounts[ACC_B].email, null);
});
