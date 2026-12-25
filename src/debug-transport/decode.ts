/**
 * Decoder from USB transfers to JTAG scans and RISC-V debug module accesses.
 *
 * It follows the adapter commands of FORMAT.md clock by clock and matches every captured TDO bit to its clock. After a loss it reports nothing until the state is known again, so an access in the result was really sent.
 */

import { isControl } from "./names.js";
import { KIND, type ChainRecord, type DebugCapture, type TapEntry, type Transfer } from "./types.js";

/**
 * What came of a debug module access.
 *
 * The answer to an access comes back with the scan after it. `ignored` means the debug module dropped the access, because an earlier one was still running or had failed. `unknown` means OpenOCD did not ask, or the answer is not in the capture.
 */
export type AccessStatus = "ok" | "busy" | "failed" | "ignored" | "unknown";

interface AccessBase {
  /** Entry of the OUT transfer that holds the first clock. */
  first: number;
  /** Entry of the IN transfer that completed the answer, or null without one. */
  answeredBy: number | null;
}

/** Read or write of a debug module register. */
export interface DmiAccess extends AccessBase {
  type: "dmi";
  write: boolean;
  address: number;
  /** Value written, or value read if {@link status} is `ok`, otherwise null. */
  data: number | null;
  status: AccessStatus;
}

/** Read or write of the `dtmcs` register of the debug transport. */
export interface DtmcsAccess extends AccessBase {
  type: "dtmcs";
  sent: number;
  answer: number | null;
}

/** Scan with no meaning known here. */
export interface ScanAccess extends AccessBase {
  type: "ir" | "dr";
  bits: number;
  /** Instruction that an IR scan selected in the only TAP that is not bypassed, or null. */
  instruction: number | null;
}

/** Change of the reset state of the TAPs or of the target. */
export interface ResetAccess extends AccessBase {
  type: "tap-reset" | "srst-on" | "srst-off";
  /** Whether accesses before this one are missing, because their commands could not be followed. */
  afterLoss: boolean;
}

export type Access = DmiAccess | DtmcsAccess | ScanAccess | ResetAccess;

export interface Decoded {
  /** Accesses in the order they were sent. */
  accesses: Access[];
  /** JTAG clocks in each entry. */
  clocks: Uint32Array;
  /** Entries whose bytes have no known meaning, with the reason. */
  undecoded: Map<number, string>;
}

// TAP states as numbered in FORMAT.md.
const RESET = 0;
const SHIFT_DR = 4;
const UPDATE_DR = 8;
const SHIFT_IR = 11;
const UPDATE_IR = 15;
const UNKNOWN_STATE = 255;
/** Next state for TMS 0 and 1. */
const NEXT = [
  [1, 0], [1, 2], [3, 9], [4, 5], [4, 5], [6, 8], [6, 7], [4, 8],
  [1, 2], [10, 0], [11, 12], [11, 12], [13, 15], [13, 14], [11, 15], [1, 2],
] as const;

const IR_DTMCS = 0x10;
const IR_DMI = 0x11;
/** The `op` and `data` fields of a DMI scan. The address follows them. */
const DMI_FIXED_BITS = 34;
const DMI_MIN_ADDRESS_BITS = 7;
const DMI_MAX_ADDRESS_BITS = 32;
const OP_READ = 1;
const OP_WRITE = 2;
const OP_FAILED = 2;
const OP_BUSY = 3;

const FLUSH = 0xa;
const RESERVED = 0xb;
const FIRST_REPEAT = 0xc;
/** OpenOCD sends five repeat nibbles at most. A long row of them is damage and would expand without end. */
const MAX_REPEATS = 8;
/** Longest run of one command that OpenOCD holds back and already counts as expected bits. */
const MAX_HELD_BITS = 1024;
/** TMS=1 clocks after which every TAP is reset. */
const RESET_CLOCKS = 5;

const REASON_FLUSH = 1;
const REASON_DRAIN = 5;
const LIBUSB_TIMEOUT = -7;
const REQUEST_SETIO = 1;
const VENDOR_TYPE = 0x40;
const TYPE_MASK = 0x60;
const UNSYNCHRONIZED = 1;
const RECOVERY_SUCCEEDED = 3;

/** Marks a clock whose TDO nobody asked for, or whose answer is missing. */
const NO_BIT = 2;

interface Scan {
  ir: boolean;
  first: number;
  sent: number[];
  /** TDO of each clock, or {@link NO_BIT}. */
  got: number[];
  /** Captured bits still on their way. */
  waiting: number;
  /** Called with the entry of the last answer. Null until the scan has ended. */
  answered: ((entry: number | null) => void) | null;
}

const newScan = (ir: boolean, first: number): Scan => ({ ir, first, sent: [], got: [], waiting: 0, answered: null });

/** Register that a DR scan reaches, with the bypassed TAPs around it. */
interface Selection {
  instruction: number;
  before: number;
  after: number;
}

/** Bits `from` to `from + width` with the first as the lowest, or null if one is missing. */
function number(bits: readonly number[], from: number, width: number): number | null {
  let value = 0;
  for (let i = from + width - 1; i >= from; i--) {
    const bit = bits[i];
    if (bit === undefined || bit === NO_BIT) return null;
    value = value * 2 + bit;
  }
  return value;
}

/** The TAP that takes part in scans with an instruction other than bypass, if there is exactly one. */
function select(instructions: readonly (number | null)[], taps: readonly TapEntry[]): Selection | null {
  const active = instructions.flatMap((ir, i) => (ir === 2 ** taps[i]!.irLength - 1 ? [] : [i]));
  if (active.length !== 1) return null;
  const at = active[0]!;
  const instruction = instructions[at]!;
  return instruction === null ? null : { instruction, before: at, after: taps.length - at - 1 };
}

class Decoder {
  readonly accesses: Access[] = [];
  readonly clocks: Uint32Array;
  readonly undecoded = new Map<number, string>();

  private entry = 0;
  /** Why commands or answers have no known meaning now, or null while they do. */
  private commandsLost: string | null = null;
  private answersLost: string | null = null;
  /** Between the records of a USB recovery that started and one that succeeded. */
  private recovering = false;
  /** Whether OpenOCD has read every bit it asked for, so that the next flush starts clean. */
  private drained = false;
  private flush: number | null = null;

  private state = RESET;
  private selection: Selection | null = null;
  /** Clocks in a row with TMS=1. */
  private ones = 0;
  private command: number | null = null;
  private repeats = 0;
  private scan: Scan | null = null;
  /** Latest DMI access, whose answer comes with the next DMI scan. */
  private dmi: DmiAccess | null = null;

  /** Scan and position of each captured bit on its way, from `head` on. Null fills a byte. */
  private waiting: (Scan | null)[] = [];
  private waitingBit: number[] = [];
  private head = 0;
  /** Captured bits in that queue, without fill. */
  private expected = 0;
  /** Whether the last OUT ended with a FLUSH, so that OpenOCD holds nothing back. */
  private flushed = false;
  /** Where the rest of a partial OUT must continue, or null. */
  private continueAt: number | null = null;

  constructor(private readonly capture: DebugCapture) {
    this.clocks = new Uint32Array(capture.entries.length);
  }

  run(): Decoded {
    const { entries, chains } = this.capture;
    this.start(chains[0], entries.findIndex((e) => e.type === "transfer" && !isControl(e)));
    entries.forEach((e, i) => {
      this.entry = i;
      if (e.type === "discontinuity") this.discontinuity(e.reason);
      else if (e.type === "transfer") this.transfer(e);
    });
    return { accesses: this.accesses, clocks: this.clocks, undecoded: this.undecoded };
  }

  /** Take the state of the first CHAIN, which is only true ahead of the first bulk transfer. */
  private start(chain: ChainRecord | undefined, firstBulk: number): void {
    const bulk = this.capture.entries[firstBulk];
    if (!chain || chain.state === UNKNOWN_STATE || !bulk || chain.time > bulk.start) {
      this.loseCommands("the state of the JTAG chain is not known yet");
      return;
    }
    this.state = chain.state;
    const taps = chain.taps.filter((t) => t.enabled);
    this.selection = select(taps.map((t) => (t.ir === null ? null : Number(t.ir))), taps);
  }

  /** The TAPs in the chain now. A CHAIN says which TAPs there are even where it does not know their state. */
  private taps(): TapEntry[] {
    const now = this.capture.entries[this.entry]!.start;
    const { chains } = this.capture;
    const chain = chains.filter((c) => c.time <= now).at(-1) ?? chains[0];
    return chain?.taps.filter((t) => t.enabled) ?? [];
  }

  private discontinuity(reason: number): void {
    this.recovering = reason !== UNSYNCHRONIZED && reason !== RECOVERY_SUCCEEDED;
    this.loseAll(reason === UNSYNCHRONIZED ? "the capture started in the middle of a session" : "the USB connection was lost");
    this.drained = reason === RECOVERY_SUCCEEDED;
  }

  /** Forget where the TAPs are, until enough TMS=1 clocks reset them. */
  private loseCommands(why: string): void {
    this.commandsLost = why;
    this.selection = null;
    this.scan = null;
    this.ones = 0;
    this.dmi = null;
  }

  /** Forget which captured bits are on their way, until a flush starts with none. */
  private loseAnswers(why: string): void {
    this.answersLost = why;
    this.waiting = [];
    this.waitingBit = [];
    this.head = 0;
    this.expected = 0;
    this.dmi = null;
  }

  private loseAll(why: string): void {
    this.command = null;
    this.continueAt = null;
    this.loseCommands(why);
    this.loseAnswers(why);
  }

  private transfer(t: Transfer): void {
    if (isControl(t)) {
      if (t.setup.request === REQUEST_SETIO && (t.setup.requestType & TYPE_MASK) === VENDOR_TYPE) {
        this.loseCommands("OpenOCD drove the JTAG pins directly");
      }
      return;
    }
    if (this.capture.metadataOnly) this.undecoded.set(this.entry, "the bytes were not recorded");
    else if (this.recovering) this.undecoded.set(this.entry, "the USB connection was lost");
    else if (t.kind === KIND.BULK_OUT) this.out(t);
    else if (t.kind === KIND.BULK_IN) this.in(t);
  }

  private out(t: Transfer): void {
    if (t.flush !== this.flush && this.drained) this.answersLost = null;
    this.flush = t.flush;
    if (this.continueAt !== null && t.offset !== this.continueAt) this.loseAll("an earlier OUT was not sent completely");
    this.continueAt = t.actual < t.requested ? t.offset + t.actual : null;
    for (const byte of t.payload.subarray(0, t.actual)) {
      this.nibble(byte >> 4);
      this.nibble(byte & 15);
    }
    if (t.result !== 0 && this.continueAt === null) this.loseAll("an OUT failed");
    this.flushed = t.reason === REASON_FLUSH;
    if (t.pendingBits > 0 || t.result !== 0) this.drained = false;
    if (this.commandsLost) this.undecoded.set(this.entry, this.commandsLost);
  }

  private in(t: Transfer): void {
    if (t.reason === REASON_DRAIN && t.actual === 0 && (t.result === 0 || t.result === LIBUSB_TIMEOUT)) return;
    this.flush = t.flush;
    this.drained = t.result === 0 && t.pendingBits <= 8 * t.actual;
    if (!this.answersLost) {
      const surplus = t.pendingBits - this.expected;
      if (surplus < 0 || surplus > (this.flushed ? 0 : MAX_HELD_BITS)) {
        this.loseAnswers("OpenOCD expected another number of bits");
      }
    }
    if (!this.answersLost) {
      for (const byte of t.payload) this.answer(byte);
      if (t.result !== 0) this.loseAnswers("an IN failed");
    }
    if (this.answersLost) this.undecoded.set(this.entry, this.answersLost);
  }

  private answer(byte: number): void {
    if (this.answersLost) return;
    if (this.head === this.waiting.length) {
      this.loseAnswers("the adapter sent more than was asked for");
      return;
    }
    for (let bit = 0; bit < 8 && this.head < this.waiting.length; bit++) {
      const scan = this.waiting[this.head]!;
      const at = this.waitingBit[this.head++]!;
      if (!scan) continue;
      this.expected--;
      scan.got[at] = (byte >> bit) & 1;
      if (--scan.waiting === 0) scan.answered?.(this.entry);
    }
    if (this.head === this.waiting.length) {
      this.waiting = [];
      this.waitingBit = [];
      this.head = 0;
    }
  }

  private nibble(n: number): void {
    if (n < 8) {
      this.command = n;
      this.repeats = 0;
      this.clock(n);
    } else if (n >= FIRST_REPEAT) {
      if (this.command === null) {
        // The repeated command is not known, so neither are its clocks and captured bits.
        this.loseAll(this.commandsLost ?? "a repeat has no command before it");
        return;
      }
      if (this.repeats >= MAX_REPEATS) {
        this.loseAll("a command is repeated too often");
        return;
      }
      const times = (n - FIRST_REPEAT) << (2 * this.repeats++);
      if (this.command < 8) for (let i = 0; i < times; i++) this.clock(this.command);
    } else {
      this.command = n;
      this.repeats = 0;
      if (n === FLUSH) while ((this.waiting.length - this.head) % 8 !== 0) this.wait(null, 0);
      else if (n === RESERVED) this.loseAll("a reserved command was sent");
      else if (!this.commandsLost) this.accesses.push({ type: n & 1 ? "srst-on" : "srst-off", first: this.entry, answeredBy: null, afterLoss: false });
    }
  }

  private wait(scan: Scan | null, bit: number): void {
    this.waiting.push(scan);
    this.waitingBit.push(bit);
  }

  private clock(command: number): void {
    const tdi = command & 1;
    const tms = (command >> 1) & 1;
    this.clocks[this.entry]!++;
    this.ones = tms ? this.ones + 1 : 0;
    const shifting = !this.commandsLost && (this.state === SHIFT_DR || this.state === SHIFT_IR);
    if (shifting) this.scan ??= newScan(this.state === SHIFT_IR, this.entry);
    if (command & 4 && !this.answersLost) {
      // A bit captured outside of a scan means nothing, but takes its place in the answer.
      const scan = shifting ? this.scan! : newScan(false, this.entry);
      this.wait(scan, scan.sent.length);
      scan.waiting++;
      this.expected++;
    }
    if (shifting) {
      this.scan!.sent.push(tdi);
      this.scan!.got.push(NO_BIT);
    }
    if (this.commandsLost) {
      if (this.ones < RESET_CLOCKS) return;
      this.commandsLost = null;
      this.tapReset(true);
      return;
    }

    const before = this.state;
    this.state = NEXT[before]![tms]!;
    if (this.state === RESET && before !== RESET) this.tapReset(false);
    else if ((this.state === UPDATE_DR || this.state === UPDATE_IR) && this.scan) {
      const { scan } = this;
      this.scan = null;
      if (scan.ir) this.irScan(scan);
      else this.drScan(scan);
    }
  }

  private tapReset(afterLoss: boolean): void {
    this.state = RESET;
    this.selection = null;
    this.scan = null;
    this.accesses.push({ type: "tap-reset", first: this.entry, answeredBy: null, afterLoss });
  }

  /** Run `use` once the answer to a scan is complete, which it can be already. */
  private whenAnswered(scan: Scan, access: Access | null, use?: () => void): void {
    const captured = scan.waiting > 0 || scan.got.some((b) => b !== NO_BIT);
    scan.answered = (entry) => {
      if (access && captured) access.answeredBy = entry;
      use?.();
    };
    if (captured && scan.waiting === 0) scan.answered(this.entry);
  }

  private irScan(scan: Scan): void {
    const taps = this.taps();
    const instructions: (number | null)[] = [];
    let at = 0;
    for (const t of taps) {
      instructions.push(number(scan.sent, at, t.irLength));
      at += t.irLength;
    }
    this.selection = at === scan.sent.length ? select(instructions, taps) : null;
    const access: ScanAccess = {
      type: "ir",
      first: scan.first,
      answeredBy: null,
      bits: scan.sent.length,
      instruction: this.selection?.instruction ?? null,
    };
    this.accesses.push(access);
    this.whenAnswered(scan, access);
  }

  private drScan(scan: Scan): void {
    const { selection } = this;
    if (selection) {
      const width = scan.sent.length - selection.before - selection.after;
      const addressBits = width - DMI_FIXED_BITS;
      if (selection.instruction === IR_DMI && addressBits >= DMI_MIN_ADDRESS_BITS && addressBits <= DMI_MAX_ADDRESS_BITS) {
        this.dmiScan(scan, selection.before, addressBits);
        return;
      }
      if (selection.instruction === IR_DTMCS && width === 32) {
        const access: DtmcsAccess = {
          type: "dtmcs",
          first: scan.first,
          answeredBy: null,
          sent: number(scan.sent, selection.before, 32)!,
          answer: null,
        };
        this.accesses.push(access);
        this.whenAnswered(scan, access, () => {
          access.answer = number(scan.got, selection.before, 32);
        });
        return;
      }
    }
    const access: ScanAccess = { type: "dr", first: scan.first, answeredBy: null, bits: scan.sent.length, instruction: null };
    this.accesses.push(access);
    this.whenAnswered(scan, access);
  }

  private dmiScan(scan: Scan, at: number, addressBits: number): void {
    const op = number(scan.sent, at, 2)!;
    const before = this.dmi;
    let access: DmiAccess | null = null;
    if (op === OP_READ || op === OP_WRITE) {
      access = {
        type: "dmi",
        first: scan.first,
        answeredBy: null,
        write: op === OP_WRITE,
        address: number(scan.sent, at + DMI_FIXED_BITS, addressBits)!,
        data: op === OP_WRITE ? number(scan.sent, at + 2, 32) : null,
        status: "unknown",
      };
      this.accesses.push(access);
    }
    // After a NOP the next scan repeats the same result, which adds nothing.
    this.dmi = access;
    this.whenAnswered(scan, before, () => {
      const result = number(scan.got, at, 2);
      const refused = result === OP_BUSY || result === OP_FAILED;
      if (refused && access) access.status = "ignored";
      if (!before || before.status === "ignored" || result === null) return;
      before.status = result === OP_BUSY ? "busy" : result === OP_FAILED ? "failed" : "ok";
      if (!before.write && !refused) before.data = number(scan.got, at + 2, 32);
    });
  }
}

/** Decode every transfer of a capture. A capture without payloads gives no accesses. */
export const decodeJtag = (capture: DebugCapture): Decoded => new Decoder(capture).run();
