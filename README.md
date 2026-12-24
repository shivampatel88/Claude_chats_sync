# Claude Chat Sync

[![CI](https://github.com/shivampatel88/Claude_chats_sync/actions/workflows/ci.yml/badge.svg)](https://github.com/shivampatel88/Claude_chats_sync/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green)](LICENSE)

If you use more than one Claude account, you've probably hunted for an old chat, realized it was in the other account, logged out, logged back in, and searched again.

This Chrome extension puts the chats from all your accounts in one list. You search once, click the chat, and it switches you to the right account.

<p align="center">
  <img src="assets/popup-dark.png" width="360" alt="Chats from three accounts in one list, each labelled with its account" />
  &nbsp;&nbsp;
  <img src="assets/popup-search.png" width="360" alt="Search results with the matching message text highlighted" />
</p>

<p align="center"><sub>The real popup with made-up chats. It picks up its colors from the page behind it.</sub></p>

## What you can do with it

- See chats from every account in one place, and star the ones you keep going back to.
- Search the full text of your conversations and see the line that matched.
- Open a chat from another account without signing in again.
- Update one account's chat list while you keep working in another.
- Search by meaning when you can't remember the exact words (optional, needs your own Gemini API key).

## Try it

There's no build step.

1. Run `git clone https://github.com/shivampatel88/Claude_chats_sync.git`
2. Go to `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick the folder you cloned.
4. Open [claude.ai](https://claude.ai) and click the extension icon.

Your chats show up as you use Claude. To add another account, sign in to it once. To search inside messages, open settings (⚙) and turn on scanning.

Please read [what to know before using it](#what-to-know-before-using-it) first. It's an unofficial project, and it saves your Claude logins on your computer.

## The interesting problems

It started as a simple list of chats. These are the parts that turned out to be hard.

### Using account B without logging you out of account A

To refresh account B's chats, the extension has to talk to Claude as B. My first version swapped the browser's cookies for a moment and then put them back. It worked, but every open Claude tab briefly became the wrong account.

Now the browser's cookies stay put. A temporary network rule (Chrome's `declarativeNetRequest`) adds B's login only to the extension's own requests, so your tabs never notice. The code is in [background.js](background/background.js).

### Searching every message without filling your disk

Loading every conversation each time you search would get slow. Instead, each chat gets a small list of the words in it, like the index at the back of a book. Search reads only those lists, then unzips the few chats it needs to show you the matching line.

I measured it in a real browser with 1,000 sample chats of 40 messages each:

| | |
|---|---|
| Original text | 31 MB |
| Space used | 12 MB |
| Time to find matches | 1 to 5 ms |

That's from one Windows laptop, so try `npm run benchmark` on yours. The search engine is about 340 lines with no libraries, in [message-index.ts](src/shared/message-index.ts).

### Keeping several tabs from overwriting each other

You might have three Claude tabs and the popup open, all saving to the same place. Rename an account in the popup, and a tab holding a 30-second-old copy could undo it.

So tabs don't save their own copy of the list anymore. Each one sends only what it changed, and one background script applies the changes in order.

### Testing something that depends on a website I don't control

The tests load the real extension into a real browser, with a fake Claude server behind it. The server works out who you are from the cookies it receives, just as a real one would, so a mix-up between accounts fails the test.

They run on every push to `main` and every pull request, and they've earned their place. One run on GitHub caught a bug I had never seen on my laptop: if the popup refreshed at just the wrong moment, "Clear tracked data" could bring the cleared chats back. It now has a test that recreates that exact moment.

## How it fits together

```mermaid
flowchart LR
  tab["Claude tabs<br/>read your chats"] -->|changes| worker["Background script<br/>saves, syncs, switches accounts"]
  popup["Popup<br/>list, search, settings"] -->|changes| worker
  worker --> local[("Your browser<br/>chats, messages, logins")]
  worker --> sync[("Chrome Sync<br/>chat list, never messages")]
```

Built with JavaScript, TypeScript (strict, for the search code), Chrome's Manifest V3 APIs, IndexedDB and Web Locks. Tests run on GitHub Actions. There are no runtime dependencies.

## What to know before using it

This is a personal project and isn't affiliated with Anthropic. It's meant for accounts you own, not for sharing accounts or getting around usage limits.

- It relies on parts of claude.ai that aren't documented, so an update to the site can break it. Automated access may also conflict with [Anthropic's terms](https://www.anthropic.com/legal/consumer-terms), so please read them and decide for yourself.
- Your Claude logins are saved in your browser profile, and so are your messages if you turn on message search. Neither is encrypted, so anyone who can open your profile's files could read them.
- Chrome Sync shares chat titles, links, dates, account names and email addresses with your other Chrome profiles. It never gets your messages or logins.
- If you turn on search by meaning, Google's Gemini API receives your searches and a short extract of each chat (up to 1,000 characters each from its first and last messages).
- If an account needs a fresh Google login, its email address is passed to Google so the right account is preselected.

There's no server of mine involved, and no analytics.

## Working on the code

You'll need Node.js 22 or newer.

```bash
npm install
npm run build        # compile src/ into dist/
npm test             # unit tests
npm run test:e2e     # browser tests (needs Microsoft Edge and openssl)
npm run lint
npm run typecheck
npm run benchmark    # search speed and storage
npm run screenshots  # redraw the images above
```

<details>
<summary>Where things are</summary>

| Folder | What's in it |
|---|---|
| `background/` | The background script: saving, syncing and account switching |
| `content/` | Runs on claude.ai and reads your chat list |
| `popup/` | The popup you see |
| `src/` | Scanning and search, in TypeScript |
| `shared/` | Code used by all of the above |
| `dist/` | Compiled `src/`, committed so you can load the extension without building it |
| `tests/` | Unit tests and browser tests |

</details>

Issues and pull requests are welcome. If claude.ai changes and something stops working, a short note about what broke is a big help. If you'd like something bigger, `popup.js` has grown too large and would be better as a few TypeScript files.

## License

[MIT](LICENSE). Built by [Shivam Patel](https://github.com/shivampatel88).
