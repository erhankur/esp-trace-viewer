/** Tests for opening USB/JTAG captures and for the text of their transfer list. */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { analyzeJtag } from "../../src/debug-transport/index.js";
import { captureFrom, captureNotices } from "../../web/core/open-capture.js";
import { accessesOf, accessToRow, operationFields } from "../../web/ui/panes/transport/accesses.js";
import { entryFields, hexLines, hiddenBytes, payloadNote, sessionFields } from "../../web/ui/panes/transport/details.js";
import { barSpan, firstBar, timelineFlags, timelineRows } from "../../web/ui/panes/transport/bars.js";
import { entryToRow, gapNs, neighbour } from "../../web/ui/panes/transport/rows.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/debug-transport");
const bytes = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, `${name}.oujt`)));
const load = (name: string) => captureFrom([bytes(name)])!;
const rowsOf = (name: string) => {
  const c = load(name);
  const trace = analyzeJtag(c);
  return c.entries.map((_, i) => entryToRow(c.entries, trace, i));
};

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
    const rows = rowsOf("status-read");
    assert.deepEqual(rows[1], {
      num: "2",
      time: "235.000 µs",
      gap: "15.000 µs",
      kind: "Bulk IN",
      jtag: "read the hart status → halted",
      bytes: "11 / 11",
      duration: "125.000 µs",
      result: "OK",
      purpose: "Response",
      data: "00 00 00 00 00 80 e8 00 10 40 04",
      cls: "control",
      failed: false,
      continued: true,
    });
    assert.equal(rows[0]!.gap, "");
    assert.equal(rows[0]!.continued, false);
  });

  it("flags a partial OUT but not a short IN", () => {
    const rows = rowsOf("partial-transfers");
    assert.deepEqual(rows.map((r) => [r.kind, r.bytes, r.failed]), [
      ["Bulk OUT", "10 / 18", true],
      ["Bulk OUT", "8 / 8", false],
      ["Bulk IN", "0 / 11", false],
      ["Bulk IN", "5 / 11", false],
      ["Bulk IN", "6 / 6", false],
    ]);
  });

  it("says when more operations share a transfer, and when one is not decoded", () => {
    const names = rowsOf("failed-in").map((r) => r.jtag);
    assert.equal(names[1], "not decoded");
    assert.equal(names.at(-2), "TAP reset, and 1 more");
    assert.equal(rowsOf("early-start")[1]!.jtag, "");
  });

  it("measures gaps across marks and breaks", () => {
    const { entries } = load("failed-in");
    const brk = entries.findIndex((e) => e.type === "discontinuity");
    assert.equal(rowsOf("failed-in")[brk]!.jtag, "USB recovery started");
    assert.equal(rowsOf("failed-in")[brk]!.gap, "");
    const before = neighbour(entries, brk, -1);
    const after = neighbour(entries, brk, 1);
    assert.ok(before >= 0 && after > brk);
    assert.equal(gapNs(entries, after, -1), gapNs(entries, before, 1));
    assert.equal(neighbour(entries, entries.length, 1), -1);
  });
});

describe("inspector JTAG content", () => {
  it("shows an access with the OUT that sent it and the IN that answered it", () => {
    const c = load("status-read");
    const trace = analyzeJtag(c);
    const row = {
      name: "read dmstatus",
      value: "0x004003a2",
      answer: "OK",
      fields: "impebreak, allhalted, anyhalted, authenticated, hasresethaltreq, version 2",
      failed: false,
    };
    assert.deepEqual(accessesOf(c, trace, 0).map(accessToRow), [row]);
    assert.deepEqual(accessesOf(c, trace, 1).map(accessToRow), [row]);
  });

  it("does not make up a value for a lost answer", () => {
    const c = load("failed-in");
    const [a] = accessesOf(c, analyzeJtag(c), 0);
    assert.deepEqual(accessToRow(a!), { name: "read dmstatus", value: "", answer: "not read", fields: "", failed: false });
  });

  it("divides the time of the operation", () => {
    const c = load("halt");
    const fields = new Map(operationFields(c, analyzeJtag(c), 6));
    assert.equal(fields.get("Operation"), "halt the hart → halted");
    assert.match(fields.get("Total time")!, /^11\.\d+ ms for 8 transfers$/);
    assert.match(fields.get("Sending")!, / in 4 calls, \d+ bytes$/);
    assert.match(fields.get("Between calls")!, /^10\.\d+ ms$/);
    assert.match(fields.get("JTAG clocks")!, /^\d+, which alone would take .* at 24 MHz$/);
    assert.deepEqual(operationFields(c, analyzeJtag(c), 0), []);
  });
});

describe("inspector details", () => {
  it("shows the exact failure and both gaps", () => {
    const c = load("failed-in");
    const index = c.entries.findIndex((e) => e.type === "transfer" && e.result === -7);
    const fields = new Map(entryFields(c, index));
    assert.equal(fields.get("Result"), "TIMEOUT (libusb -7)");
    assert.notEqual(fields.get("Gap before"), "none");
  });

  it("shows the setup packet of a control transfer and no queue", () => {
    const c = load("control-reset");
    const index = c.entries.findIndex((e) => e.type === "transfer" && e.queue === null);
    const fields = new Map(entryFields(c, index));
    assert.match(fields.get("Setup")!, /^type 0x40, request 0x01, value 0x0010/);
    assert.ok(!fields.has("JTAG queue"));
  });

  it("explains the payload", () => {
    const note = (name: string, i = 0): string => {
      const c = load(name);
      const t = c.entries.filter((e) => e.type === "transfer")[i]!;
      return payloadNote(c, t);
    };
    assert.equal(note("status-read"), "18 bytes sent");
    assert.equal(note("status-read", 1), "11 bytes received");
    assert.equal(note("partial-transfers"), "18 bytes requested, of which the first 10 were accepted");
    assert.equal(note("partial-transfers", 2), "No bytes.");
    assert.equal(note("metadata-only"), "The bytes were not recorded.");
  });

  it("dumps bytes and limits a huge payload", () => {
    assert.deepEqual(hexLines(new Uint8Array(17).fill(0xab, 16)).map((l) => [l.offset, l.bytes.length]), [["0000", 16], ["0010", 1]]);
    assert.equal(hexLines(new Uint8Array(5000)).length, 256);
    assert.equal(hiddenBytes(new Uint8Array(5000)), 904);
  });

  it("shows the session and the chain", () => {
    const fields = new Map(sessionFields(load("halt")));
    assert.equal(fields.get("base_speed_khz"), "24000");
    assert.match(fields.get("esp32c5.tap1")!, /^5-bit IR 0x11, IDCODE 0x00017c25$/);
  });
});

describe("timeline rows", () => {
  const rows = (name: string) => {
    const c = load(name);
    return { c, rows: new Map(timelineRows(c, analyzeJtag(c)).map((r) => [r.label, r])) };
  };

  it("goes from the purpose down to the calls", () => {
    const { rows: r } = rows("halt");
    const texts = (label: string): string[] => r.get(label)!.bars.map(r.get(label)!.short!);
    assert.deepEqual([...r.keys()], ["What for", "Operations", "JTAG", "USB out", "USB in"]);
    assert.deepEqual(texts("What for"), ["Hart control"]);
    assert.deepEqual(texts("Operations"), ["read the hart status → running", "halt the hart → halted"]);
    assert.deepEqual(texts("JTAG"), [
      "select IR 0x10 and 2 more",
      "read dmstatus = 0x00400ca2",
      "write dmcontrol = 0x80000001",
      "select IR 0x10 and 2 more",
      "read dmstatus = 0x004003a2",
      "write dmcontrol = 0x00000001",
    ]);
    assert.equal(r.get("USB out")!.bars.length + r.get("USB in")!.bars.length, 12);
  });

  it("shows each transfer once, and failures and breaks as such", () => {
    const { c, rows: r } = rows("failed-in");
    const calls = [...r.get("USB out")!.bars, ...r.get("USB in")!.bars];
    assert.equal(calls.length, c.transferCount);
    assert.deepEqual(calls.filter((b) => b.failed).map((b) => b.first), [1]);
    assert.deepEqual(r.get("What for")!.bars.map((b) => b.tone), ["control", "lost", "adapter", "other"]);
    assert.deepEqual(timelineFlags(c).map((f) => f.text), ["USB recovery started", "USB recovery succeeded"]);
  });

  it("finds the first bar in view", () => {
    const { c, rows: r } = rows("halt");
    const { bars } = r.get("USB in")!;
    const [from, to] = barSpan(c, bars[2]!);
    assert.equal(firstBar(c, bars, from), 2);
    assert.equal(firstBar(c, bars, to + 1), 3);
    assert.equal(firstBar(c, bars, Infinity), bars.length);
  });
});
