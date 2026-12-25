/**
 * Checks the synthetic transport captures against src/debug-transport/FORMAT.md.
 *
 * The small reader and command decoder below follow the specification text and share nothing with the
 * generator, so they catch a generator that disagrees with the document.
 */

import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { buildFixtures, buildManifest } from "../../scripts/gen-debug-transport-fixtures.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/debug-transport");

interface Entry {
  name: string;
  size: number;
  sha256: string;
  outcome: string;
  records: number;
}
const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as { files: Entry[] };

interface Rec {
  type: number;
  seq: number;
  body: DataView;
}

const FIXED: Record<number, number> = { 1: 8, 2: 16, 3: 64, 4: 24, 5: 8, 6: 16, 7: 48 };

function load(name: string): { outcome: string; flags: number; records: Rec[] } {
  const file = new Uint8Array(readFileSync(join(DIR, name)));
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
  assert.deepEqual([...file.subarray(0, 8)], [0x89, 0x4f, 0x55, 0x4a, 0x54, 0x0d, 0x0a, 0x1a]);
  const flags = v.getUint32(12, true);
  const records: Rec[] = [];
  if (v.getUint16(8, true) !== 0 || flags & 4) return { outcome: "unsupported", flags, records };
  let at = 16;
  while (at + 16 <= file.length) {
    const type = v.getUint16(at, true);
    const length = v.getUint32(at + 4, true);
    const stride = Math.ceil((16 + length) / 8) * 8;
    if (at + stride > file.length) return { outcome: "incomplete", flags, records };
    if (length < (FIXED[type] ?? 0)) return { outcome: "malformed", flags, records };
    assert.equal(v.getUint16(at + 2, true), 0);
    assert.equal(v.getUint32(at + 12, true), 0);
    assert.ok(file.subarray(at + 16 + length, at + stride).every((b) => b === 0), "padding is zero");
    records.push({ type, seq: v.getUint32(at + 8, true), body: new DataView(file.buffer, file.byteOffset + at + 16, length) });
    at += stride;
    if (type === 7) return { outcome: at === file.length ? "complete" : "malformed", flags, records };
  }
  return { outcome: "incomplete", flags, records };
}

interface Xfer {
  before: bigint;
  after: bigint;
  requested: number;
  actual: number;
  result: number;
  queue: number;
  flush: number;
  offset: number;
  pending: number;
  kind: number;
  reason: number;
  setup: number[];
  payload: number[];
}

function transfers(records: Rec[]): Xfer[] {
  return records.filter((r) => r.type === 3).map(({ body: b }) => {
    const bytes = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    assert.equal(b.getUint32(60, true), b.byteLength - 64, "payload length matches the body");
    return {
      before: b.getBigUint64(0, true),
      after: b.getBigUint64(8, true),
      requested: b.getUint32(16, true),
      actual: b.getUint32(20, true),
      result: b.getInt32(24, true),
      queue: b.getUint32(32, true),
      flush: b.getUint32(36, true),
      offset: b.getUint32(40, true),
      pending: b.getUint32(44, true),
      kind: b.getUint8(48),
      reason: b.getUint8(50),
      setup: [...bytes.subarray(52, 60)],
      payload: [...bytes.subarray(64)],
    };
  });
}

const hex = (bytes: number[]): string => bytes.map((b) => b.toString(16).padStart(2, "0")).join(" ");

/** Next state for TMS 0 and 1, indexed by the state numbers in FORMAT.md. */
const NEXT = [
  [1, 0], [1, 2], [3, 9], [4, 5], [4, 5], [6, 8], [6, 7], [4, 8],
  [1, 2], [10, 0], [11, 12], [11, 12], [13, 15], [13, 14], [11, 15], [1, 2],
] as const;

interface Scan {
  ir: boolean;
  tdi: number[];
  /** Captured bits only. */
  tdo: number[];
}

/** Decode accepted OUT bytes and received IN bytes into scans, starting in Run-Test/Idle. */
function decode(list: Xfer[]): { scans: Scan[]; clocks: number; firstNibbles: number[] } {
  const tdo = list.filter((t) => t.kind === 2).flatMap((t) => t.payload).flatMap((b) => [0, 1, 2, 3, 4, 5, 6, 7].map((k) => (b >> k) & 1));
  const outs = list.filter((t) => t.kind === 1);
  const scans: Scan[] = [];
  let state = 1;
  let clocks = 0;
  let captured = 0;
  let last = -1;
  let repeats = 0;
  const run = (command: number): void => {
    clocks++;
    if (state === 4 || state === 11) {
      const scan = scans.at(-1)!;
      scan.tdi.push(command & 1);
      if (command & 4) scan.tdo.push(tdo[captured]!);
    }
    if (command & 4) captured++;
    state = NEXT[state]![(command >> 1) & 1]!;
    if (state === 3 || state === 10) scans.push({ ir: state === 10, tdi: [], tdo: [] });
  };
  for (const t of outs) {
    for (const n of t.payload.slice(0, t.actual).flatMap((b) => [b >> 4, b & 15])) {
      if (n < 12) {
        last = n;
        repeats = 0;
        if (n < 8) run(n);
        if (n === 10) captured = Math.ceil(captured / 8) * 8;
      } else {
        const count = (n & 3) << (2 * repeats++);
        for (let i = 0; i < count && last < 8; i++) run(last);
      }
    }
  }
  assert.equal(captured, tdo.length, "every received bit belongs to a clock");
  return { scans, clocks, firstNibbles: outs.map((t) => t.payload[0]! >> 4) };
}

const value = (bits: number[]): bigint => bits.reduce((a, b, i) => a | (BigInt(b) << BigInt(i)), 0n);
const dmi = (bits: number[]): { op: number; data: number; addr: number } => {
  assert.equal(bits.length, 44);
  const v = value(bits);
  return { op: Number(v & 3n), data: Number((v >> 2n) & 0xffffffffn), addr: Number(v >> 34n) };
};
/** The second TAP's request. The first shifted bit belongs to the bypassed TAP. */
const request = (s: Scan): ReturnType<typeof dmi> => dmi(s.tdi.slice(1));
const drScans = (name: string): Scan[] => decode(transfers(load(name).records)).scans.filter((s) => !s.ir);

describe("debug transport fixtures", () => {
  it("match the generator and the manifest", () => {
    const built = buildFixtures();
    assert.equal(readFileSync(join(DIR, "manifest.json"), "utf8"), buildManifest(built));
    assert.deepEqual(readdirSync(DIR).filter((f) => f.endsWith(".oujt")).sort(), built.map((f) => f.name).sort());
    for (const f of manifest.files) {
      const bytes = readFileSync(join(DIR, f.name));
      assert.equal(bytes.length, f.size, f.name);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), f.sha256, f.name);
    }
  });

  for (const f of manifest.files) {
    it(`${f.name} reads as ${f.outcome}`, () => {
      const { outcome, flags, records } = load(f.name);
      assert.equal(outcome, f.outcome);
      assert.equal(records.length, f.records);
      assert.ok(flags & 2, "marked synthetic");
      if (records.length === 0) return;
      assert.equal(records[0]!.type, 1, "SESSION comes first");
      let now = 0n;
      for (const t of transfers(records)) {
        assert.ok(t.before >= now && t.after >= t.before, "calls do not overlap");
        now = t.after;
        assert.ok(t.actual <= t.requested);
        const out = t.kind === 1 || t.kind === 3;
        assert.equal(t.payload.length, flags & 1 ? 0 : out ? t.requested : t.actual);
        assert.equal(t.queue === 0xffffffff, t.kind > 2, "only bulk transfers have a queue");
      }
      records.forEach((r, i) => {
        if (r.type !== 7) assert.equal(r.seq, i);
        else {
          const [stored, lost] = [Number(r.body.getBigUint64(8, true)), Number(r.body.getBigUint64(16, true))];
          assert.equal(stored, i);
          assert.equal(r.seq, stored + lost);
        }
      });
    });
  }

  it("encodes the worked status read", () => {
    const list = transfers(load("status-read.oujt").records);
    assert.equal(hex(list[0]!.payload), "20 e5 4c ce 54 e5 4f 60 2d 0f d2 0e 4e ee 60 2d 0f da");
    assert.equal(hex(list[1]!.payload), "00 00 00 00 00 80 e8 00 10 40 04");
    assert.deepEqual(list.map((t) => [t.before, t.after]), [[1_000_000n, 1_120_000n], [1_135_000n, 1_260_000n]]);
    const { scans, clocks } = decode(list);
    assert.equal(clocks, 118);
    assert.deepEqual(scans.map(request), [{ op: 1, data: 0, addr: 0x11 }, { op: 0, data: 0, addr: 0 }]);
    assert.deepEqual(dmi(scans[1]!.tdo), { op: 0, data: 0x004003a2, addr: 0x11 });
  });

  it("keeps repeat state and TDO alignment across transfers", () => {
    const list = transfers(load("split-repeat.oujt").records);
    assert.deepEqual(list.filter((t) => t.kind === 1).map((t) => t.requested), [128, 128, 128, 128, 64, 40]);
    assert.deepEqual(list.filter((t) => t.kind === 2).map((t) => t.requested), [64, 64, 64, 64, 64, 38]);
    const { scans, clocks, firstNibbles } = decode(list);
    assert.equal(clocks, 65 * 59);
    assert.ok(firstNibbles.some((n) => n >= 12), "an OUT begins with a repeat");
    const data = scans.slice(1).map((s) => dmi(s.tdo).data);
    assert.deepEqual(data, Array.from({ length: 64 }, (_, i) => (0x01010101 * (i + 1)) >>> 0));
  });

  it("walks from the halt request to a halted status", () => {
    const { scans } = decode(transfers(load("halt.oujt").records));
    assert.equal(scans.length, 14);
    const dr = scans.filter((s) => !s.ir);
    assert.deepEqual(dr.filter((s) => s.tdo.length === 32).map((s) => value(s.tdo)), [0x70a1n, 0x70a1n]);
    const scan = dr.filter((s) => s.tdo.length === 44);
    const answers = scan.flatMap((s, i) => {
      const r = request(s);
      return r.op === 0 ? [] : [{ op: r.op, addr: r.addr, data: r.op === 2 ? r.data : dmi(scan[i + 1]!.tdo).data }];
    });
    assert.deepEqual(answers, [
      { op: 1, addr: 0x11, data: 0x00400ca2 },
      { op: 2, addr: 0x10, data: 0x80000001 },
      { op: 1, addr: 0x11, data: 0x004003a2 },
      { op: 2, addr: 0x10, data: 0x00000001 },
    ]);
  });

  it("rebuilds the status read from partial transfers", () => {
    assert.deepEqual(drScans("partial-transfers.oujt"), drScans("status-read.oujt"));
    const list = transfers(load("partial-transfers.oujt").records);
    assert.deepEqual(list.map((t) => [t.requested, t.actual, t.offset, t.pending]), [
      [18, 10, 0, 88], [8, 8, 10, 88], [11, 0, 0, 88], [11, 5, 0, 88], [6, 6, 0, 48],
    ]);
  });

  it("reports what an overflow lost", () => {
    const end = load("overflow.oujt").records.at(-1)!.body;
    // An IN with 11 bytes is 96, a DISCONTINUITY 32 and a MARK with 4 bytes 32.
    assert.equal(end.getBigUint64(16, true), 3n);
    assert.equal(end.getBigUint64(24, true), 160n);
    assert.equal(end.getUint32(40, true), 4);
    assert.equal(end.getUint32(44, true), 1 << 2);
  });

  it("claims no TAP state after recovery, an early start or an unsynchronized start", () => {
    for (const [name, states] of [
      ["status-read.oujt", [1]],
      ["failed-in.oujt", [1, 255]],
      ["early-start.oujt", [255]],
      ["unsynchronized-start.oujt", [255]],
    ] as const) {
      const chains = load(name).records.filter((r) => r.type === 2);
      assert.deepEqual(chains.map((r) => r.body.getUint8(8)), [...states], name);
      for (const { body } of chains) {
        let at = 16;
        for (const tap of ["esp32c5.tap0", "esp32c5.tap1"]) {
          const length = body.getUint8(at + 3);
          const text = new Uint8Array(body.buffer, body.byteOffset + at + 32, length);
          assert.equal(new TextDecoder().decode(text), tap);
          assert.equal((body.getUint8(at + 2) & 2) !== 0, body.getUint8(8) !== 255, "IR is reported with the state");
          at += Math.ceil((32 + length) / 8) * 8;
        }
        assert.equal(at, body.byteLength);
      }
    }
  });
});
