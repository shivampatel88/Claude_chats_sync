// Unit tests for the local-storage merge primitives in shared/shared.js.
// Run: npm test

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

// shared.js is a classic script (importScripts / <script>), so load it into a context.
const shared = {};
vm.runInNewContext(
  fs.readFileSync(path.join(__dirname, "../../shared/shared.js"), "utf8") +
    "\nObject.assign(exports, { diffRecords, applyRecordChange, pickActiveOrg });",
  { exports: shared, TextEncoder, console },
);
const { diffRecords, applyRecordChange, pickActiveOrg } = shared;
// Objects from the vm context have that realm's Object prototype; compare as plain data.
const plain = (value) => JSON.parse(JSON.stringify(value));

const stored = () => ({
  acc_a: { accountId: "acc_a", displayName: "alice", lastSeen: 1 },
  acc_b: { accountId: "acc_b", displayName: "bob", lastSeen: 1 },
});

test("two writers that read the same data keep both of their changes", () => {
  const base = stored();
  // Popup renames A; a tab, from the same read, updates B's lastSeen.
  const popupWrite = { ...base, acc_a: { ...base.acc_a, displayName: "Work" } };
  const tabWrite = { ...base, acc_b: { ...base.acc_b, lastSeen: 2 } };

  let current = base;
  current = applyRecordChange(current, diffRecords(base, popupWrite));
  current = applyRecordChange(current, diffRecords(base, tabWrite));

  assert.equal(current.acc_a.displayName, "Work");
  assert.equal(current.acc_b.lastSeen, 2);

  // Whole-object writes (the old behaviour) lose the first writer's change.
  assert.equal(tabWrite.acc_a.displayName, "alice");
});

test("writers touching different fields of the same record keep both", () => {
  const base = stored();
  const rename = { ...base, acc_a: { ...base.acc_a, displayName: "Work" } };
  const scrape = { ...base, acc_a: { ...base.acc_a, lastSeen: 5 } };

  let current = base;
  current = applyRecordChange(current, diffRecords(base, rename));
  current = applyRecordChange(current, diffRecords(base, scrape));

  assert.deepEqual(plain(current.acc_a), { accountId: "acc_a", displayName: "Work", lastSeen: 5 });
});

test("a removal by one writer is not undone by another writer's stale copy", () => {
  const base = stored();
  const deleter = { acc_a: base.acc_a };
  const staleTouch = { ...base, acc_a: { ...base.acc_a, lastSeen: 9 } };

  let current = base;
  current = applyRecordChange(current, diffRecords(base, deleter));
  current = applyRecordChange(current, diffRecords(base, staleTouch));

  assert.equal(current.acc_b, undefined);
  assert.equal(current.acc_a.lastSeen, 9);
});

test("a field update to a record removed meanwhile does not resurrect a partial record", () => {
  const base = stored();
  const current = applyRecordChange({ acc_a: base.acc_a }, diffRecords(base, { ...base, acc_b: { ...base.acc_b, lastSeen: 3 } }));
  assert.equal(current.acc_b, undefined);
});

test("new records are added whole; unchanged records produce no change", () => {
  const base = stored();
  const change = diffRecords(base, { ...base, acc_c: { accountId: "acc_c", displayName: "carol" } });
  assert.deepEqual(plain(change), { upsert: { acc_c: { accountId: "acc_c", displayName: "carol" } }, update: {}, remove: [] });
  assert.deepEqual(plain(diffRecords(base, stored())), { upsert: {}, update: {}, remove: [] });
});

const ORGS = [
  { uuid: "personal", is_default_org: true },
  { uuid: "team", is_default_org: false },
];

test("pickActiveOrg follows the lastActiveOrg cookie, even to the default org", () => {
  assert.equal(pickActiveOrg(ORGS, "personal").uuid, "personal");
  assert.equal(pickActiveOrg(ORGS, "team").uuid, "team");
});

test("pickActiveOrg falls back to the first non-default org when the cookie is missing or stale", () => {
  assert.equal(pickActiveOrg(ORGS, undefined).uuid, "team");
  assert.equal(pickActiveOrg(ORGS, "an-org-you-left").uuid, "team");
  assert.equal(pickActiveOrg([{ uuid: "only", is_default_org: true }], null).uuid, "only");
  assert.equal(pickActiveOrg([], "personal"), null);
});
