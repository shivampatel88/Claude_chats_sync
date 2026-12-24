# Claude Chat Sync

[![CI](https://github.com/shivampatel88/Claude_chats_sync/actions/workflows/ci.yml/badge.svg)](https://github.com/shivampatel88/Claude_chats_sync/actions/workflows/ci.yml)
[![Manifest V3](https://img.shields.io/badge/Chrome_Extension-Manifest_V3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green)](LICENSE)

**One searchable list of every Claude conversation, across all your Claude accounts, with one-click account switching.**

A Chrome extension for people who use more than one [Claude.ai](https://claude.ai) account (such as personal and work). It keeps track of your chats from every account, searches them in one place, and switches the browser to the right account when you open a chat.

<p align="center">
  <img src="assets/popup-dark.png" width="360" alt="Chats from three accounts in one list, each labelled with its account" />
  &nbsp;&nbsp;
  <img src="assets/popup-search.png" width="360" alt="Search results with the matching message text highlighted" />
</p>

> **Unofficial personal project, not affiliated with Anthropic.** It is for finding chats across accounts you own, not for sharing accounts or getting around usage limits. See [Limitations](#limitations) before using it.

---

## Why

- Claude's own chat list and search only cover the account you're logged into.
- Finding an old conversation means remembering which account it was in, logging out, and logging back in.
- This extension puts every account's chats in one list and handles the switching for you.

## Features

- **All accounts in one list.** Chats are picked up as you use claude.ai and grouped by account, with stars and filters.
- **One-click account switching.** Sessions are saved locally, so opening a chat from another account switches to it without signing in again.
- **Background sync.** Refresh another account's chat list without leaving the account you're working in.
- **Search every message.** Instant keyword search over titles and whole conversations, with the matching passage shown, plus optional semantic search (find chats by meaning) using your own Gemini API key.
- **Syncs across Chrome profiles.** Chat titles follow you to other Chrome profiles signed into the same Google account.
- **Adaptive glass UI.** The popup takes its colors from the page behind it, in light or dark.

## How it works

```
 claude.ai tab ──────────────► Service worker ──────────────► chrome.storage.sync
 content script                 single writer for accounts,    (other Chrome profiles)
 • reads the sidebar            chats and synced data
 • reads messages to index      • sync queue + quota fitting
                                • session vault, message index (IndexedDB)
            ▲                   • per-request account cookies
            │                              │
         Popup ◄───────────────────────────┘
         list, search, switching
```

## Engineering highlights

Problems worth reading about if you're reviewing the code:

- **Syncing an account without hijacking your session.** Calling Claude's API as account B used to mean swapping the browser's cookies, so every open Claude tab briefly became B. The service worker now attaches B's saved cookies only to its own requests through a session-scoped `declarativeNetRequest` rule, so the browser's session is never touched.
- **Many writers, no lost updates.** Claude tabs, the popup and the service worker all update the same accounts and chats. Each writer sends only the fields it changed, and the service worker applies them in order to whatever is current. A rename no longer gets overwritten by a tab's 30-second-old copy.
- **Fitting Chrome's 100 KB sync limit.** Chats are packed into chunks by exact UTF-8 byte size. When there's too much, the least recently seen chats are left out, rather than every future sync failing.
- **Indexing across tabs.** Every open claude.ai tab can run the indexer. A Web Lock shared by all tabs makes each step atomic and keeps requests paced globally, so no chat is fetched twice.
- **Searching every message without the bloat.** Each chat is stored as a short list of its distinct words, which is all a search reads, plus its compressed text, which is unpacked only to show a snippet. Scanning a chat rewrites that chat alone. With 1,000 chats of 40 messages (31 MB of text), it takes 12 MB on disk, loads in about 0.35 s and searches in 1 to 5 ms (`npm run benchmark`, measured on one Windows laptop with sample text).
- **Small embeddings.** 768-dimension Gemini vectors are stored as int8 instead of JSON floats: about 1 KB per chat instead of 14 KB, with cosine similarity typically changing by less than 0.1%.

## Testing

The test suite runs the **real extension** in headless Microsoft Edge against local fakes of claude.ai, Google sign-in and the Gemini API. The fakes decide which account you are from the cookies they actually receive. It covers:

- account isolation during background sync;
- the Google sign-in steps of an account switch;
- concurrent writers and indexing across multiple tabs;
- finding a word that only appears in the middle of a conversation;
- the sync quota, and storage that content scripts must not be able to read.

Unit tests cover the merge logic, account switching, scanning, and message search and its ranking. CI runs lint, a type-check of the TypeScript modules, the unit tests and the end-to-end suite on every push to `main` and every pull request.

## Tech stack

Chrome Extension Manifest V3 · vanilla JavaScript, with the search modules in strict TypeScript · esbuild · IndexedDB · BM25 keyword search · Google Gemini embeddings · ESLint · Node test runner · GitHub Actions

## Install

1. Clone the repository: `git clone https://github.com/shivampatel88/Claude_chats_sync.git`
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the cloned folder. The built files in `dist/` are included, so no build step is needed.
4. Open [claude.ai](https://claude.ai), then click the extension icon.

**Using it:**
- **Your chats** appear as you use each account.
- **To add another account,** sign into it on claude.ai once. After that, open any of its chats, or use **Switch** in settings (⚙) under **Accounts**.
- **To search inside messages,** open settings (⚙) and turn on scanning under **Search**.
- **For semantic search,** choose **Meaning** or **Both** there and add a Gemini API key.

## Development

Requires Node.js 22+.

```bash
npm install
npm run build      # compile src/ into dist/
npm run lint       # ESLint
npm run typecheck  # tsc --strict over src/
npm test           # unit tests
npm run test:e2e   # end-to-end suite (needs Microsoft Edge and openssl)
npm run benchmark  # storage and speed of message search, in a real browser
npm run screenshots  # re-render the README images from the real popup, with invented chats
```

<details>
<summary>Project structure</summary>

```
background/background.js     service worker: sync queue, local-storage writer, vault, account cookies
content/content-script.js    runs on claude.ai: reads the sidebar, resolves the account, syncs timestamps
popup/                       the popup UI (glass.js adapts its colors to the page behind it)
shared/                      code shared by all of the above (merging, session vault, Google sign-in helper)
src/                         TypeScript: message scanning, full-text index, embeddings, hybrid search
dist/                        compiled output of src/ (committed so the extension loads without a build)
tests/                       unit tests and the end-to-end suite
```

</details>

## Limitations

- **It uses claude.ai's undocumented API.** Claude can change it at any time and break the extension. Automated access may also conflict with [Anthropic's consumer terms](https://www.anthropic.com/legal/consumer-terms), so read them before using it.
- **Saved sessions are not encrypted.** They are login cookies stored in this browser profile. Anyone who can read your profile's files could use them.
- **Whole conversations are saved on your computer** once you turn on message search, so that they can be searched. They are compressed but not encrypted. Turning it off deletes them.
- **Search by meaning looks at a short extract** of each chat (from its first and last messages). Keyword search covers every message.

## Privacy

- **Stays in your browser:** chats, message text, search indexes and saved Claude sessions. Saved sessions are unencrypted, but kept where the extension's scripts on claude.ai can't read them.
- **Chrome Sync:** chat titles, links and dates, plus account names and email addresses, go to your other Chrome profiles. Message text and sessions never do.
- **Google Gemini, only if you turn on semantic search:** text from the first and last message of each indexed chat (up to 1,000 characters of each), and your search queries, are sent to Google's Gemini API using your own API key. [Gemini API terms](https://ai.google.dev/gemini-api/terms) apply.
- **Google sign-in:** when you switch to an account that needs a fresh Google login, its email address is passed to Google to preselect it.
- **Nothing else** is sent to any other service.

## License

[MIT](LICENSE)
