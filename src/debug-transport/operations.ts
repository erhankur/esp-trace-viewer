/**
 * Names what groups of debug module accesses do together, such as reading a block of memory, and adds up the time.
 *
 * One operation takes many accesses. OpenOCD reads a word of memory by loading a small program, writing the address into a register of the hart, running the program and reading the result back. The patterns here are those of OpenOCD's RISC-V target. Whatever does not fit one is named by its registers.
 */

import { decodeJtag, type Access, type Decoded, type DmiAccess } from "./decode.js";
import { isControl, purposeName } from "./names.js";
import { bits, DMI, dmiName, FIRST_GPR, hartRegisterName } from "./registers.js";
import { KIND, type DebugCapture, type Transfer } from "./types.js";

export const CATEGORIES = {
  "memory-write": "Write memory",
  "memory-read": "Read memory",
  "register-read": "Read registers",
  "register-write": "Write registers",
  control: "Halt, resume and reset",
  status: "Hart status",
  fence: "Fences",
  module: "Other debug module accesses",
  scan: "Other JTAG scans",
} as const;

export type Category = keyof typeof CATEGORIES;

export interface Operation {
  category: Category;
  title: string;
  /** Range of its accesses in {@link JtagTrace.accesses}, without the end. */
  from: number;
  to: number;
  /** What went wrong, or null. */
  problem: string | null;
  /** Entries of its first and last transfer. */
  firstEntry: number;
  lastEntry: number;
  /** Transfers counted for it. None if it shares its transfers with the operation before. */
  transfers: number;
  /** Host time in OUT calls, in IN calls, and between its calls, in nanoseconds. */
  outNs: number;
  inNs: number;
  betweenNs: number;
}

export interface JtagTrace extends Decoded {
  operations: Operation[];
  /** Operation that each entry counts for, or -1. */
  operationOf: Int32Array;
}

export const operationNs = (o: Operation): number => o.outNs + o.inNs + o.betweenNs;

/** After a pause this long, another look at the hart status is a new operation. OpenOCD polls every 100 ms. */
const POLL_PAUSE_NS = 5e6;

const HALT_REQUEST = 31;
const RESUME_REQUEST = 30;
const HART_RESET = 29;
const MODULE_RESET = 1;

const hex = (n: number, digits = 0): string => `0x${n.toString(16).padStart(digits, "0")}`;

function size(bytes: number): string {
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KB`;
  return bytes === 1 ? "1 byte" : `${bytes} bytes`;
}

interface MemoryInstruction {
  store: boolean;
  size: number;
  /** Hart register with the address, and the one with the data. */
  base: number;
  data: number;
}

/** Decode a load or store without an offset, which is how OpenOCD writes them into the program buffer. */
export function memoryInstruction(word: number): MemoryInstruction | null {
  const opcode = bits(word, 6, 0);
  const bytes = [1, 2, 4, 8][bits(word, 13, 12)]!;
  const base = FIRST_GPR + bits(word, 19, 15);
  if (opcode === 0x03 && bits(word, 31, 20) === 0) {
    return { store: false, size: bytes, base, data: FIRST_GPR + bits(word, 11, 7) };
  }
  if (opcode === 0x23 && bits(word, 31, 25) === 0 && bits(word, 11, 7) === 0) {
    return { store: true, size: bytes, base, data: FIRST_GPR + bits(word, 24, 20) };
  }
  return null;
}

const isFence = (word: number): boolean => bits(word, 6, 0) === 0x0f;

/** An operation while its accesses are collected. */
interface Draft {
  category: Category;
  from: number;
  to: number;
  title: (uncertain: boolean) => string;
  /** Register the hart moved, for a register operation. */
  regno?: number;
  value?: number | null;
  /** Register whose content the next register read fetches, for the last word of a memory read. */
  loads?: number | undefined;
  memory?: { address: number | null; size: number; words: number; value: number | null };
  /** Whether a halt or resume request was answered, after which a later look at the status stands alone. */
  settled?: boolean;
  status?: number | null | undefined;
  scan?: { queue: number | null };
}

class Namer {
  readonly drafts: Draft[] = [];
  /** First access that belongs to no operation yet. */
  private open = 0;
  private at = 0;

  private readonly program: number[] = [];
  /** Values the debugger put into registers of the hart. */
  private readonly hart = new Map<number, number | null>();
  private data0: number | null = null;
  /** Whether an access to data0 runs the abstract command again. */
  private auto = false;
  private busAddress: number | null = null;
  private sbcs = 0;

  constructor(
    private readonly capture: DebugCapture,
    private readonly accesses: readonly Access[],
  ) {}

  run(): Draft[] {
    this.accesses.forEach((a, i) => {
      this.at = i;
      if (a.type === "dmi") this.dmi(a);
      else if (a.type === "dtmcs" || (a.type === "ir" && (a.instruction === 0x10 || a.instruction === 0x11))) this.transport();
      else this.scan(a);
    });
    if (this.open < this.accesses.length) {
      this.at = this.accesses.length - 1;
      this.leftOver();
    }
    return this.drafts;
  }

  /** Forget what was written to the target, because it was reset or accesses are missing. */
  private forget(): void {
    this.program.length = 0;
    this.hart.clear();
    this.data0 = null;
    this.auto = false;
    this.busAddress = null;
    this.sbcs = 0;
  }

  private get last(): Draft | undefined {
    return this.drafts.at(-1);
  }

  /** Begin an operation that also takes the accesses that prepared it. */
  private begin(category: Category, title: (d: Draft, uncertain: boolean) => string, extra: Partial<Draft> = {}): Draft {
    const draft: Draft = { category, from: this.open, to: this.at + 1, title: (uncertain) => title(draft, uncertain), ...extra };
    this.open = draft.to;
    this.drafts.push(draft);
    return draft;
  }

  private extend(draft: Draft): void {
    draft.to = this.open = this.at + 1;
  }

  /** Add the access to the latest operation, unless accesses before it wait for the next one. */
  private follow(): void {
    if (this.last && !this.last.scan && this.open === this.at) this.extend(this.last);
  }

  /** Name accesses whose purpose did not show, such as a program that was loaded and never run. */
  private leftOver(): void {
    if (this.open > this.at) return;
    const count = this.at - this.open;
    const first = this.accesses[this.open]!;
    const name =
      first.type === "dmi" ? `${first.write ? "write" : "read"} ${dmiName(first.address)}` : first.type === "dtmcs" ? "read dtmcs" : "select a debug register";
    this.begin("module", () => (count > 0 ? `${name} and ${count} more accesses` : name));
  }

  /** Host time without a call before the transfer of the current access. */
  private pause(): number {
    const { entries } = this.capture;
    const { first } = this.accesses[this.at]!;
    let before = first - 1;
    while (before >= 0 && entries[before]!.type !== "transfer") before--;
    const e = entries[before];
    return e?.type === "transfer" ? entries[first]!.start - e.end : 0;
  }

  /** OpenOCD looks at dtmcs for errors ahead of or within an operation. */
  private transport(): void {
    if (this.last?.category === "control" && !this.last.settled) this.follow();
  }

  private scan(a: Access): void {
    if ((a.type === "tap-reset" && a.afterLoss) || a.type === "srst-on") this.forget();
    const e = this.capture.entries[a.first]!;
    const queue = e.type === "transfer" ? e.queue : null;
    // Without knowledge of the target, scans of one JTAG queue are all that is known to belong together.
    if (this.last?.scan && this.last.scan.queue === queue && this.open === this.at) this.extend(this.last);
    else {
      if (this.open < this.at) {
        this.at--;
        this.leftOver();
        this.at++;
      }
      this.begin("scan", (d) => scanTitle(this.accesses.slice(d.from, d.to)), { scan: { queue } });
    }
  }

  private dmi(a: DmiAccess): void {
    // The debug module dropped this one, and OpenOCD will send it again.
    if (a.status === "ignored") return this.follow();
    const { address, write, data } = a;
    if (address >= DMI.PROGBUF0 && address < DMI.PROGBUF0 + 16) {
      if (write) this.program[address - DMI.PROGBUF0] = data!;
    } else if (address === DMI.DATA0) this.dataAccess(a);
    else if (address === DMI.COMMAND && write) this.command(data!);
    else if (address === DMI.ABSTRACTAUTO && write) {
      this.auto = bits(data!, 0) === 1;
      this.follow();
    } else if (address === DMI.ABSTRACTCS) this.follow();
    else if (address === DMI.DMCONTROL && write) this.control(data!);
    else if (address === DMI.DMSTATUS) this.status(data);
    else if (address >= 0x37 && address <= DMI.SBDATA0 + 3) this.bus(a);
    else this.begin("module", () => `${write ? "write" : "read"} ${dmiName(address)}${data === null ? "" : ` = ${hex(data)}`}`);
  }

  private dataAccess({ write, data }: DmiAccess): void {
    if (write) this.data0 = data;
    const { last } = this;
    if (this.auto && last?.memory) {
      last.memory.words++;
      this.follow();
    } else if (!write) {
      if (last?.regno !== undefined && this.open === this.at && last.category === "register-read" && last.value === undefined) last.value = data;
      if (last?.memory && last.loads === undefined && last.category === "memory-read") last.memory.value = data;
      this.follow();
    }
  }

  /** An abstract command moves one register, runs the program buffer, or both. */
  private command(word: number): void {
    const register = bits(word, 31, 24) === 0;
    const transfer = register && bits(word, 17) === 1;
    const write = bits(word, 16) === 1;
    const run = register && bits(word, 18) === 1;
    const regno = bits(word, 15, 0);
    const name = hartRegisterName(regno);
    const { last } = this;

    if (transfer && write) this.hart.set(regno, this.data0);
    const program = run ? (this.program[0] ?? 0) : 0;
    const memory = memoryInstruction(program);
    if (memory) {
      const address = this.hart.get(memory.base) ?? null;
      // The command before put the address into the register, so both are one operation.
      if (last?.category === "register-write" && last.regno === memory.base) {
        this.drafts.pop();
        this.open = last.from;
      }
      this.begin(memory.store ? "memory-write" : "memory-read", memoryTitle, {
        memory: { address, size: memory.size, words: 1, value: memory.store ? (this.hart.get(memory.data) ?? null) : null },
        ...(memory.store ? {} : { loads: memory.data }),
      });
      // The program moved the address on and overwrote the data register.
      this.hart.delete(memory.base);
      this.hart.delete(memory.data);
      return;
    }
    if (isFence(program)) {
      // OpenOCD ends each write to memory with a fence. The accesses before this one loaded its program.
      if (last?.category === "memory-write" || last?.category === "fence") this.extend(last);
      else this.begin("fence", () => "fence, finish memory accesses");
      return;
    }
    if (!transfer) {
      this.begin("module", () => (run ? "run the program buffer" : "run an abstract command"));
      return;
    }
    if (!write && last?.loads === regno) {
      // The program loads a word ahead of the debugger, so the last one is still in the register.
      last.loads = undefined;
      this.extend(last);
      return;
    }
    const then = run ? ", then run the program buffer" : "";
    if (write) {
      const value = this.data0;
      this.begin("register-write", () => `write register ${name}${value === null ? "" : ` = ${hex(value)}`}${then}`, { regno });
    } else {
      this.begin("register-read", (d) => `read register ${name}${d.value == null ? "" : ` = ${hex(d.value)}`}${then}`, { regno });
    }
  }

  private control(value: number): void {
    const request =
      bits(value, HALT_REQUEST) ? "halt the hart"
      : bits(value, RESUME_REQUEST) ? "resume the hart"
      : bits(value, MODULE_RESET) ? "reset the chip (ndmreset)"
      : bits(value, HART_RESET) ? "reset the hart"
      : null;
    if (bits(value, MODULE_RESET) || bits(value, HART_RESET)) this.forget();
    if (!request && this.last?.category === "control") {
      this.last.settled = true;
      this.extend(this.last);
      return;
    }
    this.begin("control", (d) => `${request ?? "write dmcontrol"}${hartState(d.status)}`, { settled: !request });
  }

  private status(value: number | null): void {
    const { last } = this;
    const asks = last?.category === "control" || last?.category === "status";
    if (last && asks && ((last.category === "control" && !last.settled) || this.pause() < POLL_PAUSE_NS)) {
      last.status = value ?? last.status;
      this.extend(last);
      return;
    }
    this.begin("status", (d) => `read the hart status${hartState(d.status)}`, { status: value });
  }

  private bus({ address, write, data }: DmiAccess): void {
    if (address === DMI.SBCS) {
      if (write) this.sbcs = data!;
      // It prepares the next access, or looks for an error of the one before.
      if (!write) this.follow();
      return;
    }
    const step = 1 << bits(this.sbcs, 19, 17);
    const add = (store: boolean, value: number | null): void => {
      const { last } = this;
      const category: Category = store ? "memory-write" : "memory-read";
      const m = last?.category === category ? last.memory : undefined;
      if (last && m && m.address !== null && m.size === step && this.busAddress === m.address + m.words * step) {
        m.words++;
        this.extend(last);
      } else {
        this.begin(category, (d, uncertain) => `${memoryTitle(d, uncertain)}, over the system bus`, {
          memory: { address: this.busAddress, size: step, words: 1, value },
        });
      }
      if (this.busAddress !== null && bits(this.sbcs, 16)) this.busAddress += step;
    };
    if (address === DMI.SBADDRESS0) {
      if (!write) return this.follow();
      this.busAddress = data;
      if (bits(this.sbcs, 20)) add(false, null);
    } else if (address === DMI.SBDATA0) {
      if (write) add(true, data);
      else {
        const { last } = this;
        if (last?.memory && last.memory.words === 1) last.memory.value = data;
        this.follow();
        if (bits(this.sbcs, 15)) add(false, null);
      }
    }
  }
}

function memoryTitle({ category, memory }: Draft, uncertain: boolean): string {
  const { address, size: step, words, value } = memory!;
  const what = `${category === "memory-write" ? "write" : "read"} memory${address === null ? "" : ` ${hex(address, 8)}`}`;
  // After an error OpenOCD repeats words, which the count then holds twice.
  if (words > 1) return `${what}, ${uncertain ? "up to " : ""}${size(words * step)}`;
  // A register holds more than a byte or halfword that was moved.
  return value === null ? `${what}, ${size(step)}` : `${what} = ${hex(step < 4 ? value % 2 ** (8 * step) : value)}`;
}

function hartState(status: number | null | undefined): string {
  if (status == null) return "";
  const state = bits(status, 9) ? "halted" : bits(status, 11) ? "running" : bits(status, 13) ? "not available" : bits(status, 15) ? "not there" : null;
  return `${state ? ` → ${state}` : ""}${bits(status, 19) ? ", was reset" : ""}`;
}

function scanTitle(accesses: readonly Access[]): string {
  const names = accesses.map((a) => {
    switch (a.type) {
      case "tap-reset": return "TAP reset";
      case "srst-on": return "SRST on";
      case "srst-off": return "SRST off";
      case "ir": return a.instruction === null ? `IR scan of ${a.bits} bits` : `IR ${hex(a.instruction, 2)}`;
      case "dr": return `DR scan of ${a.bits} bits`;
      default: return "";
    }
  });
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}

/** The first error that the debug module reported within an operation. */
function problemOf(accesses: readonly Access[], from: number, to: number): string | null {
  for (let i = from; i < to; i++) {
    const a = accesses[i]!;
    if (a.type !== "dmi") continue;
    if (a.status === "failed") return "The debug module reported a failed access.";
    if (a.status === "busy") return "The debug module was still busy, and dropped accesses.";
    if (a.address === DMI.ABSTRACTCS && !a.write && a.data !== null && bits(a.data, 10, 8)) {
      return `The hart could not run a command. cmderr is ${bits(a.data, 10, 8)}.`;
    }
    if (a.address === DMI.SBCS && !a.write && a.data !== null && (bits(a.data, 14, 12) || bits(a.data, 22))) {
      return "The system bus reported an error.";
    }
  }
  return null;
}

/** Decode a capture, name its operations and count each transfer for one of them. */
export function analyzeJtag(capture: DebugCapture): JtagTrace {
  const decoded = decodeJtag(capture);
  const { accesses, undecoded } = decoded;
  const { entries } = capture;
  const operations = new Namer(capture, accesses).run().map(
    ({ category, title, from, to }): Operation => {
      const problem = problemOf(accesses, from, to);
      const { first } = accesses[from]!;
      return {
        category,
        title: title(problem !== null),
        from,
        to,
        problem,
        firstEntry: first,
        lastEntry: first,
        transfers: 0,
        outNs: 0,
        inNs: 0,
        betweenNs: 0,
      };
    },
  );

  // A transfer counts for the first operation that sends something in it, or for the one that was going on.
  const operationOf = new Int32Array(entries.length).fill(-1);
  operations.forEach((o, n) => {
    for (let i = o.from; i < o.to; i++) {
      const { first } = accesses[i]!;
      if (operationOf[first] === -1) operationOf[first] = n;
    }
  });
  let current = -1;
  let before: { entry: number; end: number } | null = null;
  entries.forEach((e, i) => {
    if (e.type === "discontinuity") current = -1;
    if (e.type !== "transfer") return;
    if (isControl(e) || (undecoded.has(i) && operationOf[i] === -1)) current = -1;
    else if (operationOf[i] !== -1) current = operationOf[i]!;
    operationOf[i] = current;
    const o = operations[current];
    if (o) {
      o.transfers++;
      if (o.transfers === 1) o.firstEntry = i;
      o.lastEntry = i;
      if (e.kind === KIND.BULK_OUT) o.outNs += e.end - e.start;
      else o.inNs += e.end - e.start;
      if (before && operationOf[before.entry] === current) o.betweenNs += e.start - before.end;
    }
    before = { entry: i, end: e.end };
  });
  return { ...decoded, operations, operationOf };
}

/** What a part of the time was spent on. The last three are not JTAG operations. */
export type Spending = Category | "undecoded" | "usb-control" | "idle";

/** JTAG clock of the session in hertz, or null if it is not known or changed during the capture. */
export function clockHz(capture: DebugCapture): number | null {
  const values = capture.sessions.at(-1)?.values;
  const base = Number(values?.get("base_speed_khz"));
  const divisor = Number(values?.get("divisor"));
  const changed = capture.entries.some((e) => e.type === "transfer" && isControl(e) && purposeName(e).startsWith("SETDIV"));
  return base > 0 && divisor > 0 && !changed ? (base * 1000) / divisor : null;
}

/** What the time of a transfer was spent on. */
export function spendingOf(trace: JtagTrace, t: Transfer, entry: number): Spending {
  return trace.operations[trace.operationOf[entry]!]?.category ?? (isControl(t) ? "usb-control" : "undecoded");
}

export interface Cost {
  spent: Spending;
  /** Operations, or transfers for what is not one. */
  count: number;
  ns: number;
}

/** Divide the host time from `t0` to `t1` completely, with the largest part first. */
export function costs(capture: DebugCapture, trace: JtagTrace, t0: number, t1: number): Cost[] {
  const parts = new Map<Spending, Cost>();
  const add = (spent: Spending, ns: number, count: number): void => {
    const part = parts.get(spent) ?? { spent, count: 0, ns: 0 };
    part.ns += ns;
    part.count += count;
    parts.set(spent, part);
  };
  const inside = (from: number, to: number): number => Math.max(0, Math.min(to, t1) - Math.max(from, t0));

  let end = t0;
  let before = -1;
  let counted = -1;
  capture.entries.forEach((e, i) => {
    if (e.type !== "transfer" || e.end <= t0 || e.start >= t1) return;
    const n = trace.operationOf[i]!;
    const spent = spendingOf(trace, e, i);
    const gap = inside(end, e.start);
    if (n >= 0 && n === before) add(spent, gap, 0);
    else if (gap > 0) add("idle", gap, 0);
    // An operation can go on after another one that shares its transfers, but counts once.
    add(spent, inside(e.start, e.end), n < 0 || n > counted ? 1 : 0);
    if (n > counted) counted = n;
    before = n;
    end = e.end;
  });
  const rest = inside(end, t1);
  if (rest > 0) add("idle", rest, 0);
  return [...parts.values()].sort((a, b) => b.ns - a.ns);
}
