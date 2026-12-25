/**
 * Content of the timeline of the USB/JTAG workspace.
 *
 * Its rows share one axis, from what the time was for down to the USB calls. A bar has the color of its kind of work in every row, so that a slow part can be followed from top to bottom.
 */

import {
  discontinuityName,
  isControl,
  kindName,
  spendingOf,
  KIND,
  type DebugCapture,
  type JtagTrace,
  type Transfer,
} from "../../../../src/debug-transport/index.js";
import { accessToRow } from "./accesses.js";
import { isFailed, TONES, toneOf, type Tone } from "./rows.js";

export interface Bar {
  /** Entry at which it starts, which is the one that a click selects. */
  first: number;
  /** Entry at which it ends. */
  last: number;
  tone: Tone;
  failed: boolean;
}

export interface BarRow {
  label: string;
  /** Bars in time order. They never overlap, because the driver makes one call at a time. */
  bars: Bar[];
  /** Text inside of a wide bar, if the row has any. */
  short: ((bar: Bar) => string) | null;
  /** Full text of a bar for its tooltip. */
  text: (bar: Bar) => string;
}

export function timelineRows(c: DebugCapture, trace: JtagTrace): BarRow[] {
  const { entries } = c;
  const purposes: Bar[] = [];
  const operations: Bar[] = [];
  const jtag: Bar[] = [];
  const out: Bar[] = [];
  const back: Bar[] = [];

  // Accesses are in the order they were sent, so each entry has one range of them.
  const firstAccess = new Map<number, number>();
  const accessCount = new Map<number, number>();
  trace.accesses.forEach((a, i) => {
    if (!firstAccess.has(a.first)) firstAccess.set(a.first, i);
    accessCount.set(a.first, (accessCount.get(a.first) ?? 0) + 1);
  });

  let before = -1;
  entries.forEach((e, i) => {
    if (e.type === "discontinuity") before = -1;
    if (e.type !== "transfer") return;
    const tone = toneOf(spendingOf(trace, e, i));
    const failed = isFailed(e);
    const bar = (): Bar => ({ first: i, last: i, tone, failed: false });
    const toHost = e.kind === KIND.BULK_IN || e.kind === KIND.CONTROL_IN;
    (toHost ? back : out).push({ ...bar(), failed });

    const purpose = purposes.at(-1);
    if (purpose && before >= 0 && purpose.tone === tone) purpose.last = i;
    else purposes.push(bar());

    const n = trace.operationOf[i]!;
    if (n >= 0) {
      const same = before >= 0 && trace.operationOf[before] === n;
      const operation = operations.at(-1);
      if (operation && same) operation.last = i;
      else operations.push({ ...bar(), failed: trace.operations[n]!.problem !== null });
      const part = jtag.at(-1);
      if (firstAccess.has(i)) jtag.push(bar());
      else if (part && same) part.last = i;
    }
    before = i;
  });

  const operation = (b: Bar) => trace.operations[trace.operationOf[b.first]!]!;
  const jtagText = (b: Bar): string => {
    const count = accessCount.get(b.first)!;
    const { name, value } = accessToRow(trace.accesses[firstAccess.get(b.first)!]!);
    return `${name}${value && ` = ${value}`}${count > 1 ? ` and ${count - 1} more` : ""}`;
  };
  const callText = (b: Bar): string => {
    const t = entries[b.first] as Transfer;
    return `${kindName(t.kind)} #${t.index + 1}, ${isControl(t) ? "" : `${t.actual} of `}${t.requested} bytes`;
  };
  return [
    { label: "What for", bars: purposes, short: (b) => TONES[b.tone], text: (b) => TONES[b.tone] },
    {
      label: "Operations",
      bars: operations,
      // The color says memory or register already.
      short: (b) => operation(b).title.replace(/^(read|write) (memory|register) /, "$1 "),
      text: (b) => [operation(b).title, operation(b).problem].filter(Boolean).join("\n"),
    },
    { label: "JTAG", bars: jtag, short: jtagText, text: jtagText },
    { label: "USB out", bars: out, short: null, text: callText },
    { label: "USB in", bars: back, short: null, text: callText },
  ];
}

export interface Flag {
  entry: number;
  text: string;
  failed: boolean;
}

/** Marks that a user or script placed, and breaks in the connection. */
export const timelineFlags = (c: DebugCapture): Flag[] =>
  c.entries.flatMap((e, entry) => {
    if (e.type === "transfer") return [];
    return [e.type === "mark" ? { entry, text: e.text, failed: false } : { entry, text: discontinuityName(e.reason), failed: true }];
  });

/** Position of the first bar that ends at or after `time` in nanoseconds. */
export function firstBar(c: DebugCapture, bars: readonly Bar[], time: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (barSpan(c, bars[mid]!)[1] < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Host time at which a bar starts and ends, in nanoseconds. */
export function barSpan(c: DebugCapture, bar: Bar): [number, number] {
  const last = c.entries[bar.last] as Transfer;
  return [c.entries[bar.first]!.start, last.end];
}
