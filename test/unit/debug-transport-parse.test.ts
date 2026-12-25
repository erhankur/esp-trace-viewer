/** Reader tests for OpenOCD USB/JTAG transport captures. */

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CaptureError,
  discontinuityName,
  isCapture,
  kindName,
  parseCapture,
  purposeName,
  resultName,
  type DebugCapture,
  type Transfer,
} from "../../src/debug-transport/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, "../fixtures/debug-transport");

const bytes = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, `${name}.oujt`)));
const load = (name: string): DebugCapture => parseCapture(bytes(name));
const transfers = (c: DebugCapture): Transfer[] => c.entries.filter((e) => e.type === "transfer");

const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as {
  files: { name: string; outcome: string; records: number }[];
};

describe("parseCapture", () => {
  for (const f of manifest.files) {
    it(`reads ${f.name} as ${f.outcome}`, () => {
      const name = f.name.replace(".oujt", "");
      if (f.outcome === "unsupported") {
        assert.throws(() => load(name), CaptureError);
        return;
      }
      const c = load(name);
      assert.equal(c.status, f.outcome);
      assert.equal(c.recordCount, f.records);
      assert.equal(c.problem === null, f.outcome === "complete");
      assert.ok(c.synthetic);
    });
  }

  it("reads the fields of a transfer", () => {
    const [out, input] = transfers(load("status-read"));
    assert.deepEqual(
      { ...out, payload: [...out!.payload.subarray(0, 3)] },
      {
        type: "transfer",
        index: 0,
        start: 100_000,
        end: 220_000,
        requested: 18,
        actual: 18,
        result: 0,
        timeoutMs: 6000,
        queue: 12,
        flush: 12,
        offset: 0,
        pendingBits: 88,
        kind: 1,
        endpoint: 0x02,
        reason: 1,
        setup: { requestType: 0, request: 0, value: 0, index: 0, length: 0 },
        payload: [0x20, 0xe5, 0x4c],
      },
    );
    assert.equal(input!.payload.length, 11);
    assert.equal(input!.endpoint, 0x83);
  });

  it("reads the session, the chain and the marks", () => {
    const c = load("halt");
    assert.equal(c.sessions[0]!.values.get("base_speed_khz"), "24000");
    assert.deepEqual(
      c.chains[0]!.taps.map((t) => [t.name, t.ir, t.bypassed, t.idcode]),
      [
        ["esp32c5.tap0", 0x1fn, true, 0x17c25],
        ["esp32c5.tap1", 0x11n, false, 0x17c25],
      ],
    );
    assert.deepEqual(c.entries.filter((e) => e.type === "mark").map((e) => e.text), ["halt begin", "halt end"]);
    assert.deepEqual(load("early-start").chains[0]!.taps.map((t) => [t.ir, t.bypassed, t.idcode]), [
      [null, null, null],
      [null, null, null],
    ]);
  });

  it("reports partial and failed transfers", () => {
    const partial = transfers(load("partial-transfers"));
    assert.deepEqual(partial.map((t) => [t.requested, t.actual, t.offset]), [[18, 10, 0], [8, 8, 10], [11, 0, 0], [11, 5, 0], [6, 6, 0]]);
    assert.equal(partial[0]!.payload.length, 18, "an OUT keeps the bytes that were not accepted");
    const failed = load("failed-in");
    assert.ok(transfers(failed).some((t) => resultName(t.result) === "TIMEOUT"));
    assert.deepEqual(failed.entries.flatMap((e) => (e.type === "discontinuity" ? [discontinuityName(e.reason)] : [])), [
      "USB recovery started",
      "USB recovery succeeded",
    ]);
  });

  it("reports what a full buffer lost", () => {
    const { end } = load("overflow");
    assert.equal(end!.lost, 3);
    assert.equal(end!.lostBytes, 160);
    assert.equal(end!.lostDiscontinuities, 1 << 2);
    assert.ok(end!.firstLost! > 0);
  });

  it("skips records and fields of a newer minor version", () => {
    const c = load("newer-minor");
    assert.equal(c.unknownRecords, 1);
    assert.equal(c.version.minor, 2);
    assert.equal(transfers(c).length, 2);
  });

  it("keeps times exact when the clock started long ago", () => {
    const file = bytes("status-read");
    const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const shift = 10n ** 18n + 1n;
    for (let at = 16; at < file.length; at += Math.ceil((16 + v.getUint32(at + 4, true)) / 8) * 8) {
      v.setBigUint64(at + 16, v.getBigUint64(at + 16, true) + shift, true);
      if (v.getUint16(at, true) === 3) v.setBigUint64(at + 24, v.getBigUint64(at + 24, true) + shift, true);
    }
    const plain = transfers(load("status-read"));
    assert.deepEqual(transfers(parseCapture(file)).map((t) => [t.start, t.end]), plain.map((t) => [t.start, t.end]));
  });

  it("reads a capture from the middle of a larger buffer", () => {
    const file = bytes("status-read");
    const larger = new Uint8Array(file.length + 24);
    larger.set(file, 5);
    assert.deepEqual(parseCapture(larger.subarray(5, 5 + file.length)), load("status-read"));
  });

  it("never throws anything but CaptureError on damaged files", () => {
    const original = bytes("early-start");
    const read = (file: Uint8Array): DebugCapture | null => {
      try {
        return parseCapture(file);
      } catch (e) {
        assert.ok(e instanceof CaptureError, String(e));
        return null;
      }
    };
    for (let length = 0; length < original.length; length++) {
      assert.notEqual(read(original.slice(0, length))?.status, "complete");
    }
    for (let at = 0; at < original.length; at++) {
      for (const value of [0, 0x7f, 0xff]) {
        const file = original.slice();
        file[at] = value;
        read(file);
      }
    }
  });

  it("is told apart from other files by its magic", () => {
    assert.ok(isCapture(bytes("header-only")));
    assert.ok(!isCapture(new Uint8Array(20)));
    assert.ok(!isCapture(bytes("header-only").subarray(0, 7)));
  });
});

describe("names", () => {
  it("name control requests and fall back to numbers", () => {
    const names = transfers(load("control-reset")).filter((t) => t.queue === null).map((t) => [kindName(t.kind), purposeName(t)]);
    assert.deepEqual(names, [["Control OUT", "SETIO 16"], ["Control IN", "GETTDO"], ["Control OUT", "SETDIV 2"]]);
    assert.equal(purposeName(transfers(load("early-start"))[0]!), "GET_DESCRIPTOR 0x2000");
    assert.equal(kindName(9), "Kind 9");
    assert.equal(resultName(-50), "Error -50");
  });
});

describe("src/debug-transport", () => {
  it("does not depend on the user interface", () => {
    const dir = join(HERE, "../../src/debug-transport");
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      const source = readFileSync(join(dir, f), "utf8");
      for (const [, path] of source.matchAll(/from "([^"]+)"/g)) assert.match(path!, /^\.\//, f);
    }
  });
});
