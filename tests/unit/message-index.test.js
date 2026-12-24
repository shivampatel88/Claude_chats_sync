// Unit tests for full-text message search in dist/shared/message-index.js (built from
// src/shared/message-index.ts), on an in-memory IndexedDB. Run: npm test

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { IDBFactory, IDBKeyRange } = require("fake-indexeddb");

const source = fs.readFileSync(path.join(__dirname, "../../dist/shared/message-index.js"), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));

function load(local = {}) {
  const context = {
    indexedDB: new IDBFactory(), IDBKeyRange, Blob, Response, CompressionStream, DecompressionStream, setTimeout,
    chrome: { storage: { local: {
      get: async (key) => plain(key === null ? local : key in local ? { [key]: local[key] } : {}),
      set: async (values) => void Object.assign(local, values),
      remove: async (keys) => keys.forEach((key) => delete local[key]),
    } } },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  return context.cctMessages;
}

async function withChats(chats) {
  const messages = load();
  for (const [id, ...texts] of chats) {
    const [accountId, chatId] = id.split(":");
    await messages.put({ accountId, chatId, serverUpdatedAt: 1, messages: texts });
  }
  await messages.index.refresh();
  return messages;
}
const found = (messages, query, accountId) => plain(messages.index.search(query, accountId)).map((hit) => hit.storageId);

test("a word anywhere in the conversation finds the chat", async () => {
  const middle = Array.from({ length: 40 }, (_, i) => (i === 20 ? "we settled on Redis" : `message ${i}`));
  const messages = await withChats([["a:1", ...middle], ["a:2", "about postgres"]]);
  assert.deepEqual(found(messages, "redis"), ["a:1"]);
  const [hit] = await messages.addSnippets(messages.index.search("redis"), "redis");
  assert.equal(hit.snippet, "we settled on Redis");
});

test("every word of the query must be in the chat, in any message", async () => {
  const messages = await withChats([["a:1", "connection reset", "the pool is full"], ["a:2", "connection reset"]]);
  assert.deepEqual(found(messages, "pool connection"), ["a:1"]);
  assert.deepEqual(found(messages, "pool elephant"), []);
  assert.deepEqual(found(messages, "  ?! "), []);
});

test("results can be limited to one account", async () => {
  const messages = await withChats([["a:1", "budget"], ["ab:1", "budget"]]);
  assert.deepEqual(found(messages, "budget", "a"), ["a:1"]);
  assert.equal(found(messages, "budget", "all").length, 2);
  await messages.deleteAccount("a"); // and not account "ab"
  await messages.index.refresh();
  assert.deepEqual(found(messages, "budget"), ["ab:1"]);
});

test("the chat that is more about the word ranks first", async () => {
  const messages = await withChats([
    ["a:mention", `cache ${"other words here ".repeat(50)}`],
    ["a:topic", "cache keys", "cache expiry", "warm the cache"],
    ["a:none", "nothing"],
  ]);
  assert.deepEqual(found(messages, "cache"), ["a:topic", "a:mention"]);
});

test("long terms match the start of words, short ones only whole words", async () => {
  const messages = await withChats([["a:1", "deployment failed"], ["a:2", "awesome award"], ["a:3", "deploy"]]);
  assert.deepEqual(found(messages, "deploy"), ["a:3", "a:1"]);
  assert.deepEqual(found(messages, "aws"), []);
});

test("a typo still finds the word, unless the typed word exists", async () => {
  const messages = await withChats([["a:1", "please receive it"], ["a:2", "kubernetes"]]);
  assert.deepEqual(found(messages, "recieve"), ["a:1"]);
  assert.deepEqual(found(messages, "kubernets"), ["a:2"]);
  assert.deepEqual(found(messages, "mongodb"), []);
  for (const [a, b, same] of [["abcdef", "abcdef", true], ["abcdef", "abcdxf", true], ["abcdef", "bacdef", true], ["abcdef", "abcde", true], ["abcdef", "abdce", false], ["abcdef", "abcdefgh", false]]) {
    assert.equal(messages.isOneTypoApart(a, b), same, `${a} ${b}`);
  }
});

test("words of other scripts and c++ / c# are searchable", async () => {
  const messages = await withChats([["a:1", "हिन्दी में लिखो"], ["a:2", "Überprüfung"], ["a:3", "learn C++"], ["a:4", "learn C#"]]);
  assert.deepEqual(found(messages, "हिन्दी"), ["a:1"]);
  assert.deepEqual(found(messages, "überprüfung"), ["a:2"]);
  assert.deepEqual(found(messages, "c++"), ["a:3"]);
  assert.deepEqual(found(messages, "c#"), ["a:4"]);
});

test("words that are also object properties are ordinary words", async () => {
  const messages = await withChats([["a:1", "the constructor and __proto__"]]);
  assert.deepEqual(found(messages, "constructor"), ["a:1"]);
  assert.deepEqual(found(messages, "hasownproperty"), []);
});

test("refresh picks up changed, new and deleted chats only", async () => {
  const messages = await withChats([["a:1", "alpha"], ["a:2", "bravo"]]);
  assert.equal(await messages.index.refresh(), false);
  await new Promise((resolve) => setTimeout(resolve, 5)); // a later indexedAt
  await messages.put({ accountId: "a", chatId: "1", serverUpdatedAt: 2, messages: ["charlie"] });
  await messages.deleteChat("a:2");
  await messages.put({ accountId: "a", chatId: "3", serverUpdatedAt: 1, messages: ["delta"] });
  assert.equal(await messages.index.refresh(), true);
  for (const [word, ids] of [["alpha", []], ["bravo", []], ["charlie", ["a:1"]], ["delta", ["a:3"]]]) {
    assert.deepEqual(found(messages, word), ids, word);
  }
});

test("prune deletes chats that are no longer tracked, and nothing when none are", async () => {
  const local = {};
  const messages = load(local);
  for (const chatId of ["1", "2"]) await messages.put({ accountId: "a", chatId, serverUpdatedAt: 1, messages: ["x1"] });
  assert.equal(await messages.prune(), 0);
  local.chats = { "a:1": {} };
  assert.equal(await messages.prune(), 1);
  assert.deepEqual(plain(await messages.list("a")).map((c) => c.chatId), ["1"]);
});

test("the old index is moved over once, marked for a new scan", async () => {
  const record = (chatId, first, last) => ({ storageId: `a:${chatId}`, accountId: "a", chatId, firstMessage: first, lastMessage: last, indexedAt: 1, serverUpdatedAt: 9 });
  const local = {
    searchIndex_a: { "a:1": record("1", "old question", "old answer") },
    searchIndex: { "a:2": record("2", "older question", "") },
    indexingQueue: { status: "complete" },
    chats: { "a:1": {} },
  };
  const messages = load(local);
  await messages.migrateFromLocalStorage();
  await messages.index.refresh();
  assert.deepEqual(found(messages, "answer"), ["a:1"]);
  assert.deepEqual(found(messages, "older"), ["a:2"]);
  assert.ok((await messages.list("a")).every((chat) => chat.serverUpdatedAt === 0));
  assert.deepEqual(Object.keys(local).sort(), ["chats", "migration_messageIndex_v1"]);
});

test("snippets show the message with the most query words, around the first", () => {
  const { extractSnippet } = load();
  const long = `${"intro ".repeat(60)}the connection pool ran out ${"outro ".repeat(60)}`;
  const snippet = extractSnippet(["a connection", long], ["connection", "pool"]);
  assert.match(snippet, /^….*the connection pool ran out.*…$/);
  assert.ok(snippet.length <= 152);
  assert.equal(extractSnippet(["lawsuits", "use aws"], ["aws"]), "use aws");
  assert.equal(extractSnippet(["", "nothing here"], ["zebra"]), "nothing here");
  assert.equal(extractSnippet([], ["zebra"]), "");
});
