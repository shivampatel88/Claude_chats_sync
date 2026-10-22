// ESLint flat config. TypeScript sources (src/) are checked by `tsc` instead (npm run typecheck).
const js = require("@eslint/js");
const globals = require("globals");

// The extension's scripts are classic scripts that share one global scope per context:
// shared/shared.js is loaded first everywhere and defines these for the others.
const sharedGlobals = Object.fromEntries(
  [
    "SYNC_KEYS", "ACCOUNT_COLORS", "accountIdForOrg", "colorForAccount", "utf8ByteLength",
    "compactChat", "expandChat", "makeChatChunks", "readSyncedData", "stableStringify",
    "fetchAllConversations", "pickActiveOrg", "diffRecords", "applyRecordChange",
    "isAccountDeleted", "mergeAccountRecords", "mergeAccounts", "mergeChatRecords", "mergeChats",
  ].map((name) => [name, "readonly"]),
);

module.exports = [
  { ignores: ["dist/**", "node_modules/**", "shared/vendor/**"] },
  js.configs.recommended,
  {
    files: ["background/**/*.js", "content/**/*.js", "popup/**/*.js", "shared/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: { ...globals.browser, ...globals.webextensions },
    },
    rules: {
      // Unused arguments are common in Chrome listener signatures.
      "no-unused-vars": ["error", { args: "none", caughtErrors: "none" }],
      // `catch (_) {}` marks deliberately ignored, non-critical failures.
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    files: ["background/**/*.js", "content/**/*.js", "popup/**/*.js", "shared/**/*.js"],
    ignores: ["shared/shared.js"],
    languageOptions: { globals: sharedGlobals },
  },
  {
    files: ["background/**/*.js"],
    languageOptions: { globals: { ...globals.serviceworker } },
  },
  {
    // shared.js defines the globals above for the other scripts.
    files: ["shared/shared.js"],
    rules: { "no-unused-vars": ["error", { vars: "local", args: "none", caughtErrors: "none" }] },
  },
  {
    files: ["tests/**/*.js", "scripts/**/*.js", "build.js", "eslint.config.js"],
    languageOptions: { sourceType: "commonjs", globals: { ...globals.node } },
  },
];
