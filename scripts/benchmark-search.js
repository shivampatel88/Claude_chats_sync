// Measures full-text message search in a real browser: storage, load time and search time.
//
// Usage: npm run benchmark [-- <chats> <messages per chat>]     (default: 1000 40)
// The text is real technical prose and code comments (the .md and .d.ts files of the dev
// dependencies), cut into chat-sized messages. Real chats will differ somewhat.

"use strict";

/* global cctMessages -- in measure(), which runs in the page */

const fs = require("fs");
const path = require("path");
const { withBrowser, connect, waitFor } = require("./screenshots.js");

const [CHATS = 1000, MESSAGES = 40] = process.argv.slice(2).map(Number);
const QUERIES = ["retry", "connection pool", "typescript generic", "callback returns promise", "webhook", "install", "configuration", "recieve"];

function readCorpus() {
  const texts = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(md|d\.ts)$/i.test(entry.name)) texts.add(fs.readFileSync(file, "utf8"));
    }
  };
  walk(path.join(__dirname, "../node_modules"));
  return [...texts].join("\n");
}

// Consecutive passages, 200 to 1400 characters each, starting over when the corpus runs out.
function makeChats(corpus) {
  let at = 0;
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  return Array.from({ length: CHATS }, (_, i) => ({
    accountId: `account${i % 3}`,
    chatId: String(i),
    serverUpdatedAt: 1,
    messages: Array.from({ length: MESSAGES }, () => {
      const length = 200 + Math.floor(random() * 1200);
      if (at + length > corpus.length) at = 0;
      return corpus.slice(at, (at += length));
    }),
  }));
}

async function measure(queries) {
  const timed = async (work) => {
    const start = performance.now();
    const result = await work();
    return [performance.now() - start, result];
  };
  const { usage } = await navigator.storage.estimate();
  const index = new cctMessages.MessageIndex();
  const [load] = await timed(() => index.refresh());
  const find = [];
  const withSnippets = [];
  for (let round = 0; round < 5; round++) {
    for (const query of queries) {
      const [searching, hits] = await timed(() => index.search(query));
      const [unpacking] = await timed(() => cctMessages.addSnippets(hits, query));
      find.push(searching);
      withSnippets.push(searching + unpacking);
    }
  }
  return { usage, load, find, withSnippets, hits: queries.map((query) => index.search(query).length) };
}

async function main() {
  const corpus = readCorpus();
  const chats = makeChats(corpus);
  const rawBytes = chats.reduce((sum, chat) => sum + Buffer.byteLength(chat.messages.join("")), 0);
  const mb = (bytes) => `${(bytes / 2 ** 20).toFixed(1)} MB`;
  const summary = (times) => {
    const sorted = [...times].sort((a, b) => a - b);
    return `median ${sorted[sorted.length >> 1].toFixed(1)} ms, slowest ${sorted.at(-1).toFixed(1)} ms`;
  };

  await withBrowser(async (base, debugPort) => {
    const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${base}/icons/icon16.png`, { method: "PUT" })).json();
    const cdp = await connect(target.webSocketDebuggerUrl);
    await waitFor("the page", () => cdp.evaluate(`location.protocol === "http:" && document.readyState === "complete"`));
    await cdp.evaluate(fs.readFileSync(path.join(__dirname, "../dist/shared/message-index.js"), "utf8") + "\n;true");
    let writing = 0;
    for (let i = 0; i < chats.length; i += 25) {
      writing += await cdp.evaluate(`(async () => {
        const chats = ${JSON.stringify(chats.slice(i, i + 25))};
        const start = performance.now();
        for (const chat of chats) await cctMessages.put(chat);
        return performance.now() - start;
      })()`);
    }
    const result = await cdp.evaluate(`(${measure})(${JSON.stringify(QUERIES)})`);
    cdp.close();
    console.log(`${CHATS} chats of ${MESSAGES} messages: ${mb(rawBytes)} of text (from a ${mb(corpus.length)} corpus)`);
    console.log(`Stored        ${mb(result.usage)}`);
    console.log(`Add one chat  ${(writing / chats.length).toFixed(1)} ms`);
    console.log(`Load index    ${result.load.toFixed(0)} ms, once per popup, in the background`);
    console.log(`Search        ${summary(result.find)}`);
    console.log(`  + snippets  ${summary(result.withSnippets)}`);
    console.log(`Matches       ${QUERIES.map((query, i) => `${query}: ${result.hits[i]}`).join(", ")}`);
  });
}

main().catch((err) => {
  console.error(`FAILED   ${err.message}`);
  process.exitCode = 1;
});
