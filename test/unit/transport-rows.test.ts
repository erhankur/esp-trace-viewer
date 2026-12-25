/** Tests for opening USB/JTAG captures and for the text of their transfer list. */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { captureFrom, captureNotices } from "../../web/core/open-capture.js";
import { entryToRow, gapNs, neighbour } from "../../web/ui/panes/transport/rows.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/debug-transport");
const bytes = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, `${name}.oujt`)));
const load = (name: string) => captureFrom([bytes(name)])!;

describe("captureFrom", () => {
  it("leaves traces to the trace parser", () => {
    assert.equal(captureFrom([]), null);
    assert.equal(captureFrom([new Uint8Array(32), new Uint8Array(0)]), null);
  });

  it("refuses a capture that comes with another file", () => {
    assert.throws(() => captureFrom([new Uint8Array(32), bytes("halt")]), /on its own/);
    assert.throws(() => captureFrom([bytes("halt"), bytes("halt")]), /on its own/);
  });

  it("names the version it cannot read", () => {
    assert.throws(() => load("newer-major"), /version 1\.0/);
  });
});

describe("captureNotices", () => {
  const texts = (name: string): string => captureNotices(load(name)).map((n) => n.text).join("\n");

  it("says what a capture lacks", () => {
    assert.match(texts("truncated"), /Incomplete capture.*cut off/);
    assert.match(texts("header-only"), /did not save/);
    assert.match(texts("overflow"), /buffer was full from .*3 records were lost/);
    assert.match(texts("overflow"), /Among the lost records: USB recovery started/);
    assert.match(texts("metadata-only"), /without the transferred bytes/);
    assert.match(texts("newer-minor"), /1 records of a newer format/);
  });

  it("marks only what makes a capture incomplete", () => {
    assert.deepEqual(captureNotices(load("halt")).map((n) => n.incomplete), [false]);
  });
});

describe("entryToRow", () => {
  it("describes a transfer with its gap to the previous one", () => {
    const { entries } = load("status-read");
    assert.deepEqual(entryToRow(entries, 1), {
      num: "2",
      time: "235.000 µs",
      gap: "15.000 µs",
      kind: "Bulk IN",
      purpose: "Response",
      bytes: "11 / 11",
      duration: "125.000 µs",
      result: "OK",
      data: "00 00 00 00 00 80 e8 00 10 40 04",
      cls: "in",
      failed: false,
    });
    assert.equal(entryToRow(entries, 0).gap, "");
  });

  it("flags a partial OUT but not a short IN", () => {
    const { entries } = load("partial-transfers");
    const rows = entries.map((_, i) => entryToRow(entries, i));
    assert.deepEqual(rows.map((r) => [r.kind, r.bytes, r.failed]), [
      ["Bulk OUT", "10 / 18", true],
      ["Bulk OUT", "8 / 8", false],
      ["Bulk IN", "0 / 11", false],
      ["Bulk IN", "5 / 11", false],
      ["Bulk IN", "6 / 6", false],
    ]);
  });

  it("measures gaps across marks and breaks", () => {
    const { entries } = load("failed-in");
    const brk = entries.findIndex((e) => e.type === "discontinuity");
    assert.equal(entryToRow(entries, brk).data, "USB recovery started");
    assert.equal(entryToRow(entries, brk).gap, "");
    const before = neighbour(entries, brk, -1);
    const after = neighbour(entries, brk, 1);
    assert.ok(before >= 0 && after > brk);
    assert.equal(gapNs(entries, after, -1), gapNs(entries, before, 1));
    assert.equal(neighbour(entries, entries.length, 1), -1);
  });
});
