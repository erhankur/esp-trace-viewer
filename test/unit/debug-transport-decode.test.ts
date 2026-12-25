/** Tests for decoding USB/JTAG captures into debug module accesses and operations. */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  analyzeJtag,
  costs,
  decodeJtag,
  describeFields,
  dmiName,
  hartRegisterName,
  KIND,
  memoryInstruction,
  parseCapture,
  type DebugCapture,
  type DmiAccess,
  type Entry,
  type Transfer,
} from "../../src/debug-transport/index.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/debug-transport");
const load = (name: string): DebugCapture => parseCapture(new Uint8Array(readFileSync(join(DIR, `${name}.oujt`))));

// ---- Illustrative sessions -----------------------------------------------

type Request = readonly [op: "r" | "w", address: number, data: number, status?: number];

const DATA0 = 4;
const DMSTATUS = 0x11;
const ABSTRACTCS = 0x16;
const COMMAND = 0x17;
const AUTO = 0x18;
const PROGBUF0 = 0x20;
const LOAD_WORD = 0x00042483; // lw s1, 0(s0)
const STORE_WORD = 0x00942023; // sw s1, 0(s0)
const WRITE_S0 = 0x231008;
const RUN = 0x240000;
const READ_S1_AND_RUN = 0x261009;
const WRITE_S1_AND_RUN = 0x271009;
const READ_S1 = 0x221009;
const READ_DPC = 0x2207b1;

/** Turn each group of requests into an OUT and the IN that answers it. All values are invented. */
function session(...groups: Request[][]): DebugCapture {
  const base = load("status-read");
  const model = base.entries.find((e): e is Transfer => e.type === "transfer")!;
  const entries: Transfer[] = [];
  let now = model.start;
  let answer = 0n;
  const add = (kind: number, payload: number[], pendingBits: number, flush: number): void => {
    const bytes = Uint8Array.from(payload);
    entries.push({ ...model, index: entries.length, kind, start: now, end: now + 100, requested: bytes.length, actual: bytes.length, queue: flush, flush, pendingBits, reason: kind === KIND.BULK_OUT ? 1 : 2, payload: bytes });
    now += 110;
  };
  groups.forEach((group, flush) => {
    const nibbles: number[] = [];
    const tdo: bigint[] = [];
    const clock = (tms: number, tdi = 0, capture = 0): number => nibbles.push((capture << 2) | (tms << 1) | tdi);
    const scan = (value: bigint): void => {
      for (const tms of [1, 0, 0, 0]) clock(tms);
      for (let i = 0n; i < 44n; i++) {
        clock(i === 43n ? 1 : 0, Number((value >> i) & 1n), 1);
        tdo.push((answer >> i) & 1n);
      }
      for (const tms of [0, 1, 1, 0]) clock(tms);
    };
    for (const [op, address, data, status = 0] of group) {
      scan(BigInt(op === "r" ? 1 : 2) | (op === "w" ? BigInt(data) << 2n : 0n) | (BigInt(address) << 34n));
      answer = BigInt(status) | (BigInt(op === "r" ? data : 0) << 2n) | (BigInt(address) << 34n);
    }
    scan(0n);
    nibbles.push(0xa);
    if (nibbles.length % 2) nibbles.push(0xa);
    const out: number[] = [];
    for (let i = 0; i < nibbles.length; i += 2) out.push((nibbles[i]! << 4) | nibbles[i + 1]!);
    const back: number[] = [];
    for (let i = 0; i < tdo.length; i += 8) back.push(tdo.slice(i, i + 8).reduce((a, b, k) => a | (Number(b) << k), 0));
    add(KIND.BULK_OUT, out, tdo.length, flush);
    add(KIND.BULK_IN, back, tdo.length, flush);
  });
  return { ...base, entries, transferCount: entries.length, durationNs: now };
}

const replace = (entries: readonly Entry[], at: number, by: Entry): Entry[] => entries.map((e, i) => (i === at ? by : e));
const titles = (c: DebugCapture): string[] => analyzeJtag(c).operations.map((o) => o.title);
const dmi = (c: DebugCapture): DmiAccess[] => decodeJtag(c).accesses.filter((a): a is DmiAccess => a.type === "dmi");

describe("decodeJtag", () => {
  it("reads the worked example of a status read", () => {
    const { accesses, clocks, undecoded } = decodeJtag(load("status-read"));
    assert.deepEqual(accesses, [
      { type: "dmi", first: 0, answeredBy: 1, write: false, address: DMSTATUS, data: 0x004003a2, status: "ok" },
    ]);
    assert.deepEqual([...clocks], [118, 0]);
    assert.equal(undecoded.size, 0);
  });

  it("follows a repeat and an answer that are split between transfers", () => {
    const accesses = dmi(load("split-repeat"));
    assert.equal(accesses.length, 64);
    accesses.forEach((a, i) => {
      assert.equal(a.data, (0x01010101 * (i + 1)) >>> 0);
      assert.equal(a.status, "ok");
    });
  });

  it("takes only accepted bytes of a partial OUT and joins short INs", () => {
    const { undecoded } = decodeJtag(load("partial-transfers"));
    assert.deepEqual(dmi(load("partial-transfers")).map((a) => [a.data, a.answeredBy]), [[0x004003a2, 4]]);
    assert.equal(undecoded.size, 0);
  });

  it("does not know the answer to a failed IN, and goes on after the recovery", () => {
    const { undecoded } = decodeJtag(load("failed-in"));
    assert.deepEqual([...undecoded], [[1, "an IN failed"]]);
    assert.deepEqual(dmi(load("failed-in")).map((a) => [a.data, a.status]), [[null, "unknown"], [0x004003a2, "ok"]]);
  });

  it("decodes nothing until the TAPs are reset", () => {
    const { accesses, undecoded } = decodeJtag(load("unsynchronized-start"));
    assert.deepEqual(accesses, []);
    assert.equal(undecoded.size, 2);
  });

  it("starts at the reset that opens a session", () => {
    const { accesses } = decodeJtag(load("early-start"));
    assert.equal(accesses[0]!.type, "tap-reset");
    assert.equal(dmi(load("early-start"))[0]!.data, 0x004003a2);
  });

  it("stops at a reserved command", () => {
    const { undecoded } = decodeJtag(load("control-reset"));
    assert.deepEqual([...undecoded.values()], ["a reserved command was sent"]);
  });

  it("loses only answers to data that a drain did not expect", () => {
    const { accesses, undecoded } = decodeJtag(load("write-only-drain"));
    assert.equal(accesses.length, 3);
    assert.deepEqual([...undecoded], [[5, "the adapter sent more than was asked for"]]);
  });

  it("trusts answers again at the first flush without pending bits", () => {
    const c = session([["r", DMSTATUS, 1]], [["r", DMSTATUS, 2]], [["r", DMSTATUS, 3]]);
    const broken = c.entries[1] as Transfer;
    const entries = replace(c.entries, 1, { ...broken, actual: broken.actual + 1, payload: Uint8Array.of(...broken.payload, 0) });
    assert.deepEqual(dmi({ ...c, entries }).slice(1).map((a) => a.data), [2, 3]);
  });

  it("drops what the debug module ignored", () => {
    const accesses = dmi(session([["w", DATA0, 1, 3], ["w", DATA0, 2, 3], ["w", DATA0, 3, 3]]));
    assert.deepEqual(accesses.map((a) => a.status), ["busy", "ignored", "ignored"]);
  });

  it("gives a reason where no bytes were recorded", () => {
    const { accesses, undecoded } = decodeJtag(load("metadata-only"));
    assert.equal(accesses.length, 0);
    assert.deepEqual(new Set(undecoded.values()), new Set(["the bytes were not recorded"]));
  });
});

describe("registers", () => {
  it("names registers and their fields", () => {
    assert.deepEqual([0x04, 0x10, 0x20, 0x3c, 0x7f].map(dmiName), ["data0", "dmcontrol", "progbuf0", "sbdata0", "0x7f"]);
    assert.deepEqual([0x7b1, 0x1000, 0x1008, 0x101f, 0x1021, 0x123].map(hartRegisterName), ["dpc", "zero", "s0", "t6", "f1", "CSR 0x123"]);
    assert.equal(describeFields(0x10, 0x80000001), "haltreq, dmactive");
    assert.equal(describeFields(DMSTATUS, 0x004003a2), "impebreak, allhalted, anyhalted, authenticated, hasresethaltreq, version 2");
    assert.equal(describeFields(COMMAND, READ_S1), "aarsize 2, transfer, regno s1");
  });

  it("knows the loads and stores that OpenOCD uses", () => {
    assert.deepEqual(memoryInstruction(LOAD_WORD), { store: false, size: 4, base: 0x1008, data: 0x1009 });
    assert.deepEqual(memoryInstruction(STORE_WORD), { store: true, size: 4, base: 0x1008, data: 0x1009 });
    assert.equal(memoryInstruction(0x00100073), null);
  });
});

describe("analyzeJtag", () => {
  it("names a halt with everything that belongs to it", () => {
    const { operations } = analyzeJtag(load("halt"));
    assert.deepEqual(operations.map((o) => [o.title, o.firstEntry, o.lastEntry, o.transfers]), [
      ["read the hart status → running", 1, 4, 4],
      ["halt the hart → halted", 5, 12, 8],
    ]);
    // The host slept within the halt, which is time that the halt took.
    assert.ok(operations[1]!.betweenNs > 1e7);
  });

  it("names a read of one word with its value", () => {
    const c = session(
      [["w", PROGBUF0, LOAD_WORD]],
      [["w", DATA0, 0x40800000], ["w", COMMAND, WRITE_S0], ["r", ABSTRACTCS, 0x02000001]],
      [["w", COMMAND, RUN]],
      [["w", COMMAND, READ_S1]],
      [["r", DATA0, 0x1234]],
    );
    assert.deepEqual(titles(c), ["read memory 0x40800000 = 0x1234"]);
  });

  it("counts the words of a block read, whose last one comes from the register", () => {
    const c = session(
      [["w", PROGBUF0, LOAD_WORD], ["w", DATA0, 0x40800000], ["w", COMMAND, WRITE_S0], ["w", COMMAND, READ_S1_AND_RUN]],
      [["w", AUTO, 1], ["r", DATA0, 0], ["r", DATA0, 0xa], ["r", DATA0, 0xb], ["w", AUTO, 0]],
      [["r", DATA0, 0xc], ["w", COMMAND, READ_S1], ["r", DATA0, 0xd]],
      [["w", COMMAND, READ_DPC], ["r", DATA0, 0x40800ef2]],
    );
    assert.deepEqual(titles(c), ["read memory 0x40800000, 16 bytes", "read register dpc = 0x40800ef2"]);
  });

  it("counts the words of a block write and ends it with its fence", () => {
    const c = session(
      [["w", PROGBUF0, STORE_WORD], ["w", DATA0, 0x40800000], ["w", COMMAND, WRITE_S0], ["w", DATA0, 1], ["w", COMMAND, WRITE_S1_AND_RUN]],
      [["w", AUTO, 1], ["w", DATA0, 2], ["w", DATA0, 3], ["w", DATA0, 4], ["w", AUTO, 0]],
      [["w", PROGBUF0, 0x100f], ["w", COMMAND, 0x241000]],
    );
    assert.deepEqual(titles(c), ["write memory 0x40800000, 16 bytes"]);
  });

  it("reports a command error and does not claim an exact size", () => {
    const [o] = analyzeJtag(session(
      [["w", PROGBUF0, STORE_WORD], ["w", DATA0, 0x40800000], ["w", COMMAND, WRITE_S0], ["w", COMMAND, WRITE_S1_AND_RUN]],
      [["w", AUTO, 1], ["w", DATA0, 2], ["r", ABSTRACTCS, 0x02000101]],
    )).operations;
    assert.equal(o!.title, "write memory 0x40800000, up to 8 bytes");
    assert.match(o!.problem!, /cmderr is 1/);
  });

  it("does not claim an address that was written before a loss", () => {
    const c = session([["w", DATA0, 0x40800000], ["w", COMMAND, WRITE_S0]], [["w", PROGBUF0, LOAD_WORD], ["w", COMMAND, READ_S1_AND_RUN]]);
    const second = c.entries[2] as Transfer;
    const reset = Uint8Array.of(0x22, 0x22, 0x20, 0x22, 0x00);
    // IR scan that selects BYPASS in the first TAP and DMI in the second, then back to idle.
    const ir = [1, 1, 1, 1, 1, 1, 0, 0, 0, 3, 2, 0];
    const payload = Uint8Array.of(...reset, ...Array.from({ length: 6 }, (_, i) => (ir[2 * i]! << 4) | ir[2 * i + 1]!), ...second.payload);
    const entries = replace(c.entries, 2, { ...second, payload, requested: payload.length, actual: payload.length });
    entries.splice(2, 0, { type: "discontinuity", start: second.start, reason: 2 }, { type: "discontinuity", start: second.start, reason: 3 });
    assert.equal(titles({ ...c, entries }).at(-1), "read memory, 4 bytes");
  });

  it("names accesses over the system bus", () => {
    const c = session([["w", 0x38, 0x00050000], ["w", 0x39, 0x40800000], ["w", 0x3c, 1], ["w", 0x3c, 2]]);
    assert.deepEqual(titles(c), ["write memory 0x40800000, 8 bytes, over the system bus"]);
  });

  it("keeps an unknown access visible", () => {
    assert.deepEqual(titles(session([["w", 0x7f, 5]])), ["write 0x7f = 0x5"]);
  });
});

describe("costs", () => {
  it("divides the whole time and nothing more", () => {
    for (const name of ["halt", "failed-in", "early-start", "control-reset", "metadata-only", "overflow"]) {
      const c = load(name);
      const trace = analyzeJtag(c);
      for (const [t0, t1] of [[0, c.durationNs], [c.durationNs * 0.3, c.durationNs * 0.7]] as const) {
        const sum = costs(c, trace, t0, t1).reduce((s, p) => s + p.ns, 0);
        assert.ok(Math.abs(sum - (t1 - t0)) < 1e-3, `${name} ${sum} ${t1 - t0}`);
      }
    }
  });

  it("puts the largest part first and counts operations", () => {
    const c = load("halt");
    const parts = costs(c, analyzeJtag(c), 0, c.durationNs);
    assert.deepEqual(parts.map((p) => [p.spent, p.count]), [["control", 1], ["status", 1], ["idle", 0]]);
  });
});
