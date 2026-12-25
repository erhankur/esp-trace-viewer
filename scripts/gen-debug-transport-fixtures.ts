/**
 * Generate the synthetic OpenOCD USB/JTAG transport captures in test/fixtures/debug-transport/ and their manifest.
 *
 * The byte layout is specified in src/debug-transport/FORMAT.md. This script deliberately shares no code with
 * the reader, so a mistake in one does not hide in the other.
 *
 * Commands are encoded the way OpenOCD's `esp_usb_jtag` driver encodes them, for the chain of an ESP32-C5
 * (two 5-bit TAPs, with the debug module behind the second) and a DMI register of 44 bits followed by 7 idle
 * clocks. Every time, queue number and register value is invented. The output is deterministic.
 *
 *   npx tsx scripts/gen-debug-transport-fixtures.ts
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "../test/fixtures/debug-transport");

/** How a reader must classify a file. */
export type Outcome = "complete" | "incomplete" | "malformed" | "unsupported";

export interface Fixture {
  name: string;
  outcome: Outcome;
  /** Whole records a reader can use, unknown types included. */
  records: number;
  description: string;
  bytes: Uint8Array;
}

// ---- Constants from FORMAT.md --------------------------------------------

const MAGIC = [0x89, 0x4f, 0x55, 0x4a, 0x54, 0x0d, 0x0a, 0x1a];
const FLAG_METADATA_ONLY = 1;
const FLAG_SYNTHETIC = 2;
const FLAG_RING = 4;

const REC = { SESSION: 1, CHAIN: 2, TRANSFER: 3, CLOCK_PAIR: 4, MARK: 5, DISCONTINUITY: 6, END: 7 } as const;
const KIND = { BULK_OUT: 1, BULK_IN: 2, CONTROL_OUT: 3, CONTROL_IN: 4 } as const;
const REASON = { NONE: 0, FLUSH: 1, BUFFER_FULL: 2, IN_HIGH_WATER: 3, RESPONSE: 4, DRAIN: 5 } as const;
const DISC = { UNSYNC_START: 1, RECOVERY_STARTED: 2, RECOVERY_SUCCEEDED: 3, RECOVERY_FAILED: 4 } as const;

const NONE = 0xffffffff;
const TAP_IDLE = 1;
const TAP_UNKNOWN = 255;
const LIBUSB_TIMEOUT = -7;

const EP_OUT = 0x02;
const EP_IN = 0x83;
const TIMEOUT_MS = 6000;
const DRAIN_TIMEOUT_MS = 10;

// ---- Little-endian body builder ------------------------------------------

class Body {
  readonly out: number[] = [];
  private le(v: bigint, n: number): this {
    for (let i = 0; i < n; i++) this.out.push(Number((v >> BigInt(8 * i)) & 0xffn));
    return this;
  }
  u8(v: number): this {
    return this.le(BigInt(v), 1);
  }
  u16(v: number): this {
    return this.le(BigInt(v), 2);
  }
  /** Also stores negative values, as two's complement. */
  u32(v: number): this {
    return this.le(BigInt(v), 4);
  }
  u64(v: number | bigint): this {
    return this.le(BigInt(v), 8);
  }
  raw(bytes: Iterable<number>): this {
    for (const b of bytes) this.out.push(b);
    return this;
  }
  text(s: string): this {
    return this.raw(new TextEncoder().encode(s));
  }
  align8(): this {
    while (this.out.length % 8) this.out.push(0);
    return this;
  }
}

// ---- Capture writer ------------------------------------------------------

interface Transfer {
  requested: number;
  actual?: number;
  result?: number;
  timeout?: number;
  queue?: number;
  offset?: number;
  pending?: number;
  kind: number;
  reason?: number;
  setup?: number[];
  payload?: number[];
  /** Host duration of the call in ns. */
  duration?: number;
}

/** One recording. Time only moves when a method moves it. */
class Capture {
  private readonly file = new Body();
  private sequence = 0;
  private stored = 0;
  private lost = { records: 0, bytes: 0, time: 0, sequence: NONE, reasons: 0 };
  now = 900_000;
  queue = 11;
  flush = 12;

  constructor(
    private readonly opts: { metadataOnly?: boolean; major?: number; minor?: number; flags?: number; capacity?: number } = {},
  ) {
    const flags = FLAG_SYNTHETIC | (opts.metadataOnly ? FLAG_METADATA_ONLY : 0) | (opts.flags ?? 0);
    this.file.raw(MAGIC).u16(opts.major ?? 0).u16(opts.minor ?? 1).u32(flags);
  }

  /** Store a record, or count it as lost once the buffer has no room. Returns whether it was stored. */
  record(type: number, body: Body, time: number): boolean {
    const stride = Math.ceil((16 + body.out.length) / 8) * 8;
    const seq = this.sequence++;
    if (this.lost.records > 0 || this.file.out.length - 16 + stride > (this.opts.capacity ?? Infinity)) {
      if (this.lost.records === 0) Object.assign(this.lost, { time, sequence: seq });
      this.lost.records++;
      this.lost.bytes += stride;
      return false;
    }
    this.append(type, body, seq);
    this.stored++;
    return true;
  }

  private append(type: number, body: Body, seq: number): void {
    this.file.u16(type).u16(0).u32(body.out.length).u32(seq).u32(0).raw(body.out).align8();
  }

  session(divisor = "1", baseSpeed = "24000"): void {
    const lines = [
      "producer=synthetic fixture generator",
      "clock=clock_monotonic_raw",
      "clock_resolution_ns=41",
      "adapter=esp_usb_jtag",
      `base_speed_khz=${baseSpeed}`,
      `divisor=${divisor}`,
    ];
    this.record(REC.SESSION, new Body().u64(this.now).text(lines.map((l) => `${l}\n`).join("")), this.now);
  }

  /** The ESP32-C5 chain. With `reported` false only the topology is claimed. */
  chain(reported = true, idcodes = true): void {
    const body = new Body().u64(this.now).u8(reported ? TAP_IDLE : TAP_UNKNOWN).u8(0).u16(2).u32(0);
    for (const [name, ir, bypass] of [
      ["esp32c5.tap0", 0x1f, true],
      ["esp32c5.tap1", IR_DMI, false],
    ] as const) {
      const flags = 1 | (reported ? 2 : 0) | (reported && bypass ? 4 : 0) | 8 | (idcodes ? 16 : 0);
      body.u16(5).u8(flags).u8(name.length).u32(0x00017c25).u32(idcodes ? 0x00017c25 : 0).u32(0);
      body.u64(reported ? ir : 0).u64(0x1f).text(name).align8();
    }
    this.record(REC.CHAIN, body, this.now);
  }

  clockPair(): void {
    const utc = 1_767_225_600_000_000_000n + BigInt(this.now);
    this.record(REC.CLOCK_PAIR, new Body().u64(this.now).u64(utc).u64(this.now + 200), this.now);
    this.now += 200;
  }

  mark(text: string): void {
    this.record(REC.MARK, new Body().u64(this.now).text(text), this.now);
  }

  discontinuity(reason: number, extra: number[] = []): void {
    const body = new Body().u64(this.now).u16(reason).raw([0, 0, 0, 0, 0, 0]).raw(extra);
    if (!this.record(REC.DISCONTINUITY, body, this.now)) this.lost.reasons |= 1 << reason;
  }

  transfer(t: Transfer): void {
    const actual = t.actual ?? t.requested;
    const bulk = t.kind === KIND.BULK_OUT || t.kind === KIND.BULK_IN;
    const payload = this.opts.metadataOnly ? [] : (t.payload ?? []);
    const before = this.now;
    this.now += t.duration ?? 40_000;
    const body = new Body()
      .u64(before)
      .u64(this.now)
      .u32(t.requested)
      .u32(actual)
      .u32(t.result ?? 0)
      .u32(t.timeout ?? TIMEOUT_MS)
      .u32(bulk ? this.queue : NONE)
      .u32(this.flush)
      .u32(t.offset ?? 0)
      .u32(t.pending ?? 0)
      .u8(t.kind)
      .u8(t.kind === KIND.BULK_OUT ? EP_OUT : t.kind === KIND.BULK_IN ? EP_IN : 0)
      .u8(t.reason ?? REASON.NONE)
      .u8(0)
      .raw(t.setup ?? [0, 0, 0, 0, 0, 0, 0, 0])
      .u32(payload.length)
      .raw(payload);
    this.record(REC.TRANSFER, body, before);
    this.now += 15_000;
  }

  /** Vendor request without a data stage. */
  vendor(request: number, value: number): void {
    const setup = [0x40, request, value & 0xff, value >> 8, 0, 0, 0, 0];
    this.transfer({ kind: KIND.CONTROL_OUT, requested: 0, setup });
  }

  /** What the driver sends while opening the adapter. The capabilities say 48 MHz APB, divisor 1 to 255. */
  adapterInit(): void {
    this.transfer({
      kind: KIND.CONTROL_IN,
      requested: 255,
      actual: 10,
      setup: [0x80, 6, 0x00, 0x20, 0, 0, 255, 0],
      payload: [1, 10, 1, 8, 0xc0, 0x12, 1, 0, 255, 0],
    });
    this.vendor(3, 0);
  }

  end(): Uint8Array {
    const l = this.lost;
    const body = new Body().u64(this.now).u64(this.stored).u64(l.records).u64(l.bytes);
    body.u64(l.time).u32(l.sequence).u32(l.reasons);
    this.append(REC.END, body, this.sequence);
    return this.bytes();
  }

  /** The file as it stands, without an END record. */
  bytes(): Uint8Array {
    return Uint8Array.from(this.file.out);
  }
}

// ---- Model of the driver, the adapter and the debug module ---------------

const IR_DTMCS = 0x10;
const IR_DMI = 0x11;
/** version 1.0, abits 10, idle 7 */
const DTMCS = 0x70a1n;
const DMI_BITS = 44;
const DMI_IDLE = 7;

const DATA0 = 0x04;
const DMCONTROL = 0x10;
const DMSTATUS = 0x11;
/** Running and halted hart, all other fields equal. */
const DMSTATUS_RUNNING = 0x00400ca2;
const DMSTATUS_HALTED = 0x004003a2;

const FLUSH = 0xa;
const IN_PACKET_BITS = 64 * 8;
/** The driver reads early once more than this many bits are pending. */
const IN_HIGH_WATER_BITS = (64 + 4 - 1) * 8;

const read = (addr: number): bigint => 1n | (BigInt(addr) << 34n);
const write = (addr: number, data: number): bigint => 2n | (BigInt(data) << 2n) | (BigInt(addr) << 34n);

class Driver {
  private nibbles: number[] = [];
  private last = -1;
  private run = 0;
  /** Captured bits the host still expects. */
  private pending = 0;
  /** TDO bits in capture order, already padded at each FLUSH. */
  private tdo: number[] = [];
  /** What the next DMI scan captures. */
  private dmi = 0n;
  readonly registers = new Map<number, number>([[DMSTATUS, DMSTATUS_HALTED]]);

  constructor(
    private readonly cap: Capture,
    private readonly outNs = 120_000,
    private readonly inNs = 125_000,
  ) {}

  private send(reason: number): void {
    const bytes: number[] = [];
    for (let i = 0; i < this.nibbles.length; i += 2) bytes.push((this.nibbles[i]! << 4) | this.nibbles[i + 1]!);
    this.nibbles = [];
    this.out(bytes, reason);
    while (this.pending > IN_HIGH_WATER_BITS) this.in();
  }

  /** Replaced by fixtures that need a partial or failed OUT. */
  out(bytes: number[], reason: number): void {
    this.cap.transfer({
      kind: KIND.BULK_OUT,
      requested: bytes.length,
      payload: bytes,
      pending: this.pending,
      reason,
      duration: this.outNs,
    });
  }

  /** Read up to one packet. `limit` makes it short, `result` makes it fail without data. */
  in(limit = 64, result = 0): void {
    const requested = Math.ceil(Math.min(this.pending, IN_PACKET_BITS) / 8);
    const actual = result ? 0 : Math.min(requested, limit);
    const bits = this.tdo.splice(0, actual * 8);
    const payload = Array.from({ length: actual }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((a, b, k) => a | (b << k), 0));
    this.cap.transfer({
      kind: KIND.BULK_IN,
      requested,
      actual,
      result,
      payload,
      pending: this.pending,
      reason: REASON.RESPONSE,
      duration: result === LIBUSB_TIMEOUT ? TIMEOUT_MS * 1_000_000 : this.inNs,
    });
    this.pending -= Math.min(this.pending, actual * 8);
  }

  private nibble(n: number): void {
    this.nibbles.push(n);
    if (this.nibbles.length === 4096) this.send(REASON.BUFFER_FULL);
    else if (this.nibbles.length % 128 === 0 && this.pending > IN_HIGH_WATER_BITS) this.send(REASON.IN_HIGH_WATER);
  }

  private endRun(): void {
    if (this.run === 0) return;
    this.nibble(this.last);
    for (let n = this.run - 1; n > 0; n >>= 2) this.nibble(0xc | (n & 3));
    this.run = 0;
  }

  command(n: number): void {
    if (n === this.last && this.run > 0 && this.run < 1024) this.run++;
    else {
      this.endRun();
      this.last = n;
      this.run = 1;
    }
  }

  clock(tms: number, tdi = 0, tdo?: number): void {
    this.command((tdo === undefined ? 0 : 4) | (tms << 1) | tdi);
    if (tdo === undefined) return;
    this.pending++;
    this.tdo.push(tdo);
  }

  path(...tms: number[]): void {
    for (const t of tms) this.clock(t);
  }

  /** Encode what is left, append the FLUSH and send. `respond` reads the answer. */
  execute(respond: (() => void) | undefined = () => this.drain()): void {
    this.cap.queue++;
    this.endRun();
    this.nibble(FLUSH);
    if (this.nibbles.length % 2) this.nibble(FLUSH);
    while (this.tdo.length % 8) this.tdo.push(0);
    this.send(REASON.FLUSH);
    respond();
    this.cap.flush++;
  }

  private drain(): void {
    while (this.pending > 0) this.in();
  }

  /** Seven TMS=1 clocks and one TMS=0, from any state to Run-Test/Idle. */
  tapReset(): void {
    this.path(1, 1, 1, 1, 1, 1, 1, 0);
  }

  irScan(instruction: number): void {
    this.path(1, 1, 0, 0);
    const bits = 0x1f | (instruction << 5);
    for (let i = 0; i < 10; i++) this.clock(i === 9 ? 1 : 0, (bits >> i) & 1);
    this.path(0, 1, 1, 0);
  }

  drScan(value: bigint, captured: bigint, bits: number, idle: number): void {
    this.path(1, 0, 0);
    this.clock(0); // The bypassed first TAP.
    for (let i = 0; i < bits; i++) {
      const at = BigInt(i);
      this.clock(i === bits - 1 ? 1 : 0, Number((value >> at) & 1n), Number((captured >> at) & 1n));
    }
    this.path(0, 1, 1, 0);
    for (let i = 0; i < idle; i++) this.clock(0);
  }

  /** One DMI scan. It captures the previous operation's result, then starts its own. */
  dmiScan(request: bigint): void {
    this.drScan(request, this.dmi, DMI_BITS, DMI_IDLE);
    const op = request & 3n;
    if (op === 0n) return;
    const addr = Number(request >> 34n);
    if (op === 2n) this.registers.set(addr, Number((request >> 2n) & 0xffffffffn));
    this.dmi = (BigInt(addr) << 34n) | (BigInt(this.registers.get(addr) ?? 0) << 2n);
  }

  /** Requests, then the NOP that collects the last result. */
  batch(...requests: bigint[]): void {
    for (const r of requests) this.dmiScan(r);
    this.dmiScan(0n);
  }

  dtmcs(): void {
    this.irScan(IR_DTMCS);
    this.drScan(0n, DTMCS, 32, 0);
    this.irScan(IR_DMI);
    this.execute();
  }
}

// ---- Fixtures ------------------------------------------------------------

/** Records that open a synchronized capture. */
function open(cap: Capture): Capture {
  cap.session();
  cap.clockPair();
  cap.chain();
  cap.now = 1_000_000;
  return cap;
}

function statusRead(cap: Capture): Uint8Array {
  const d = new Driver(cap);
  d.batch(read(DMSTATUS));
  d.execute();
  return cap.end();
}

function splitRepeat(): Uint8Array {
  const cap = open(new Capture());
  const d = new Driver(cap);
  for (let i = 0; i < 64; i++) {
    d.registers.set(DATA0, (0x01010101 * (i + 1)) >>> 0);
    d.dmiScan(read(DATA0));
  }
  d.dmiScan(0n);
  d.execute();
  return cap.end();
}

function halt(): Uint8Array {
  const cap = open(new Capture());
  const d = new Driver(cap);
  const status = (value: number): void => {
    d.dtmcs();
    d.registers.set(DMSTATUS, value);
    d.batch(read(DMSTATUS));
    d.execute();
  };
  cap.mark("halt begin");
  status(DMSTATUS_RUNNING);
  d.batch(write(DMCONTROL, 0x80000001));
  d.execute();
  cap.now += 10_000_000; // The host sleeps here. Nothing in the file says so.
  status(DMSTATUS_HALTED);
  d.batch(write(DMCONTROL, 0x00000001));
  d.execute();
  cap.mark("halt end");
  return cap.end();
}

function failedIn(): Uint8Array {
  const cap = open(new Capture());
  const failing = new Driver(cap);
  failing.batch(read(DMSTATUS));
  failing.execute(() => failing.in(64, LIBUSB_TIMEOUT));
  cap.discontinuity(DISC.RECOVERY_STARTED);
  cap.now += 100_000_000;
  cap.adapterInit();
  cap.session("unknown");
  cap.chain(false);
  cap.discontinuity(DISC.RECOVERY_SUCCEEDED);
  const d = new Driver(cap);
  d.tapReset();
  d.irScan(IR_DMI);
  d.batch(read(DMSTATUS));
  d.execute();
  return cap.end();
}

function partial(): Uint8Array {
  const cap = open(new Capture());
  const d = new Driver(cap);
  d.out = (bytes, reason) => {
    const common = { kind: KIND.BULK_OUT, pending: 88, reason };
    cap.transfer({ ...common, requested: bytes.length, actual: 10, payload: bytes });
    cap.transfer({ ...common, requested: bytes.length - 10, offset: 10, payload: bytes.slice(10) });
  };
  d.batch(read(DMSTATUS));
  d.execute(() => {
    d.in(0); // An empty packet before the data.
    d.in(5);
    d.in();
  });
  return cap.end();
}

function overflow(): Uint8Array {
  // Room for the opening records and exactly one 18-byte OUT.
  const opening = open(new Capture()).bytes().length - 16;
  const cap = open(new Capture({ capacity: opening + 104 }));
  const d = new Driver(cap);
  d.batch(read(DMSTATUS));
  d.execute();
  cap.discontinuity(DISC.RECOVERY_STARTED);
  cap.mark("lost");
  return cap.end();
}

function earlyStart(): Uint8Array {
  const cap = new Capture();
  cap.queue = 0;
  cap.flush = 0;
  cap.session("unknown", "unknown");
  cap.clockPair();
  cap.adapterInit();
  cap.session("unknown");
  cap.vendor(0, 1);
  cap.chain(false, false);
  const d = new Driver(cap);
  d.tapReset();
  d.execute();
  d.dtmcs();
  d.batch(read(DMSTATUS));
  d.execute();
  return cap.end();
}

function controlReset(): Uint8Array {
  const cap = open(new Capture());
  const d = new Driver(cap);
  d.command(0x9);
  d.execute();
  d.command(0x8);
  d.execute();
  cap.vendor(1, 0x10);
  cap.transfer({ kind: KIND.CONTROL_IN, requested: 1, setup: [0xc0, 2, 0, 0, 0, 0, 1, 0], payload: [1] });
  cap.vendor(0, 2);
  d.command(0xb);
  d.execute();
  return cap.end();
}

function writeOnlyDrain(): Uint8Array {
  const cap = open(new Capture());
  const d = new Driver(cap);
  const drain = (t: Partial<Transfer>): void => {
    d.irScan(IR_DMI);
    d.execute(() =>
      cap.transfer({ kind: KIND.BULK_IN, requested: 64, timeout: DRAIN_TIMEOUT_MS, reason: REASON.DRAIN, ...t }),
    );
  };
  drain({ actual: 0, result: LIBUSB_TIMEOUT, duration: DRAIN_TIMEOUT_MS * 1_000_000 });
  drain({ actual: 0 });
  drain({ actual: 1, payload: [0xa5] });
  return cap.end();
}

function unsynchronized(): Uint8Array {
  const cap = new Capture();
  cap.session();
  cap.clockPair();
  cap.discontinuity(DISC.UNSYNC_START);
  cap.chain(false);
  const d = new Driver(cap);
  // Repeat nibbles whose base command was sent before the capture began.
  d.out = (bytes, reason) =>
    cap.transfer({ kind: KIND.BULK_OUT, requested: bytes.length + 1, payload: [0xed, ...bytes], pending: 88, reason });
  d.batch(read(DMSTATUS));
  d.execute();
  return cap.end();
}

function newerMinor(): Uint8Array {
  const cap = open(new Capture({ minor: 2 }));
  cap.record(0x0100, new Body().u64(cap.now).u8(1), cap.now);
  cap.discontinuity(DISC.RECOVERY_FAILED, [1, 2, 3, 4, 5, 6, 7, 8]);
  return statusRead(cap);
}

function shortBody(): Uint8Array {
  const cap = open(new Capture());
  cap.record(REC.TRANSFER, new Body().raw(new Uint8Array(40)), cap.now);
  return statusRead(cap);
}

export function buildFixtures(): Fixture[] {
  const complete = statusRead(open(new Capture()));
  return [
    {
      name: "status-read.oujt",
      outcome: "complete",
      records: 6,
      description: "One DMSTATUS read. Two DMI scans in one OUT, answered by one IN. The hart is halted.",
      bytes: complete,
    },
    {
      name: "split-repeat.oujt",
      outcome: "complete",
      records: 16,
      description: "64 DATA0 reads in one queue. Scans cross transfers, and an OUT begins with a repeat nibble.",
      bytes: splitRepeat(),
    },
    {
      name: "halt.oujt",
      outcome: "complete",
      records: 18,
      description: "Halt request between two marks, from a running DMSTATUS to a halted one, with a 10 ms host gap.",
      bytes: halt(),
    },
    {
      name: "failed-in.oujt",
      outcome: "complete",
      records: 14,
      description: "An IN times out without data. Recovery reopens the adapter and a TAP reset restores sync.",
      bytes: failedIn(),
    },
    {
      name: "partial-transfers.oujt",
      outcome: "complete",
      records: 9,
      description: "The status read with a partial OUT, an empty IN packet and a short IN.",
      bytes: partial(),
    },
    {
      name: "early-start.oujt",
      outcome: "complete",
      records: 13,
      description: "Capture started before the adapter was open. SESSION repeats and the state comes from a TAP reset.",
      bytes: earlyStart(),
    },
    {
      name: "control-reset.oujt",
      outcome: "complete",
      records: 10,
      description: "SRST on and off, SETIO, GETTDO, SETDIV and the reserved nibble.",
      bytes: controlReset(),
    },
    {
      name: "write-only-drain.oujt",
      outcome: "complete",
      records: 10,
      description: "Drains after write-only flushes. One times out, one is empty and one returns an unexpected byte.",
      bytes: writeOnlyDrain(),
    },
    {
      name: "unsynchronized-start.oujt",
      outcome: "complete",
      records: 7,
      description: "Capture started mid-stream. The first nibbles repeat a command that is not in the file.",
      bytes: unsynchronized(),
    },
    {
      name: "metadata-only.oujt",
      outcome: "complete",
      records: 6,
      description: "The status read without payloads.",
      bytes: statusRead(open(new Capture({ metadataOnly: true }))),
    },
    {
      name: "overflow.oujt",
      outcome: "complete",
      records: 5,
      description: "The buffer filled after one OUT. END reports an IN, a DISCONTINUITY and a MARK as lost.",
      bytes: overflow(),
    },
    {
      name: "truncated.oujt",
      outcome: "incomplete",
      records: 4,
      description: "The status read, cut inside the IN record.",
      bytes: complete.slice(0, complete.length - 64 - 40),
    },
    {
      name: "header-only.oujt",
      outcome: "incomplete",
      records: 0,
      description: "The writer stopped before it saved any record.",
      bytes: new Capture().bytes(),
    },
    {
      name: "short-body.oujt",
      outcome: "malformed",
      records: 3,
      description: "The fourth record is a TRANSFER shorter than its fixed part.",
      bytes: shortBody(),
    },
    {
      name: "trailing-data.oujt",
      outcome: "malformed",
      records: 6,
      description: "The status read with bytes after END.",
      bytes: Uint8Array.from([...complete, 1, 2, 3, 4, 5, 6, 7, 8]),
    },
    {
      name: "newer-minor.oujt",
      outcome: "complete",
      records: 8,
      description: "Version 0.2 with an unknown record type and a longer DISCONTINUITY.",
      bytes: newerMinor(),
    },
    {
      name: "newer-major.oujt",
      outcome: "unsupported",
      records: 0,
      description: "Version 1.0.",
      bytes: statusRead(open(new Capture({ major: 1, minor: 0 }))),
    },
    {
      name: "ring.oujt",
      outcome: "unsupported",
      records: 0,
      description: "Version 0.1 with the reserved RING flag.",
      bytes: statusRead(open(new Capture({ flags: FLAG_RING }))),
    },
  ];
}

export function buildManifest(fixtures: Fixture[]): string {
  const files = fixtures.map(({ name, outcome, records, description, bytes }) => ({
    name,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    outcome,
    records,
    description,
  }));
  return `${JSON.stringify({ format: "0.1", license: "MIT OR Apache-2.0", synthetic: true, files }, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fixtures = buildFixtures();
  mkdirSync(OUT_DIR, { recursive: true });
  for (const f of fixtures) writeFileSync(join(OUT_DIR, f.name), f.bytes);
  writeFileSync(join(OUT_DIR, "manifest.json"), buildManifest(fixtures));
  console.log(`Wrote ${fixtures.length} captures to ${OUT_DIR}`);
}
