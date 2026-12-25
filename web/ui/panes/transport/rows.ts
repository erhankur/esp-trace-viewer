/** Text of the transfer list for a USB/JTAG transport capture. */

import {
  CATEGORIES,
  discontinuityName,
  operationNs,
  kindName,
  purposeName,
  resultName,
  KIND,
  type Entry,
  type JtagTrace,
  type Operation,
  type Spending,
  type Transfer,
} from "../../../../src/debug-transport/index.js";
import { formatNs } from "../../../core/open-capture.js";

/** Payload bytes shown in the list. The inspector shows all of them. */
const PREVIEW_BYTES = 16;

export interface EntryRow {
  num: string;
  time: string;
  /** Host time since the previous transfer returned. */
  gap: string;
  kind: string;
  /** JTAG operation that the transfer belongs to, or the name of a mark or break. */
  jtag: string;
  bytes: string;
  duration: string;
  result: string;
  /** Why the driver made the transfer. */
  purpose: string;
  data: string;
  cls: "out" | "in" | "control" | "mark" | "discontinuity";
  /** Whether the call failed or moved fewer bytes than requested by an OUT. */
  failed: boolean;
  /** Whether the operation began in an earlier transfer. */
  continued: boolean;
}

export const isOut = (t: Transfer): boolean => t.kind === KIND.BULK_OUT || t.kind === KIND.CONTROL_OUT;

/** A short IN is normal, because the driver asks for a whole packet. A short OUT is not. */
export const isFailed = (t: Transfer): boolean => t.result !== 0 || (isOut(t) && t.actual < t.requested);

export function entryClass(e: Entry): EntryRow["cls"] {
  if (e.type !== "transfer") return e.type;
  return e.kind === KIND.BULK_OUT ? "out" : e.kind === KIND.BULK_IN ? "in" : "control";
}

export function spendingName(spent: Spending): string {
  switch (spent) {
    case "undecoded": return "Not decoded";
    case "usb-control": return "USB control transfers";
    case "idle": return "Between operations";
    default: return CATEGORIES[spent];
  }
}

/** Color of an operation or of another part of the time. Writes and reads have the colors of OUT and IN. */
export function spendingColor(spent: Spending): string {
  if (spent === "memory-write" || spent === "register-write") return "--tr-out";
  if (spent === "memory-read" || spent === "register-read") return "--tr-in";
  return "--tr-other";
}

/** Name and time of an operation, with its problem if it had one. */
export function operationTooltip(o: Operation): string {
  const line = `${o.title}\n${formatNs(operationNs(o))} in ${o.transfers} transfers`;
  return o.problem ? `${line}\n${o.problem}` : line;
}

const hexByte = (b: number): string => b.toString(16).padStart(2, "0");

/** Index of the closest transfer before or after `index`, or -1. */
export function neighbour(entries: readonly Entry[], index: number, step: -1 | 1): number {
  let i = index + step;
  while (i >= 0 && i < entries.length && entries[i]!.type !== "transfer") i += step;
  return i < entries.length ? i : -1;
}

/** Host time between the return of one transfer and the call of the next, or null without a neighbour. */
export function gapNs(entries: readonly Entry[], index: number, step: -1 | 1): number | null {
  const self = entries[index];
  const other = entries[neighbour(entries, index, step)];
  if (self?.type !== "transfer" || other?.type !== "transfer") return null;
  return step < 0 ? self.start - other.end : other.start - self.end;
}

/** Name of the JTAG operation in a transfer. More operations can begin in the same one. */
function operationText(trace: JtagTrace, index: number): string {
  const at = trace.operationOf[index]!;
  if (at < 0) return trace.undecoded.has(index) ? "not decoded" : "";
  let more = 0;
  while (trace.operations[at + more + 1]?.firstEntry === index) more++;
  const { title } = trace.operations[at]!;
  return more > 0 ? `${title}, and ${more} more` : title;
}

export function entryToRow(entries: readonly Entry[], trace: JtagTrace, index: number): EntryRow {
  const e = entries[index]!;
  const cls = entryClass(e);
  if (e.type !== "transfer") {
    return {
      num: "",
      time: formatNs(e.start),
      gap: "",
      kind: e.type === "mark" ? "Mark" : "Break",
      jtag: e.type === "mark" ? e.text : discontinuityName(e.reason),
      bytes: "",
      duration: "",
      result: "",
      purpose: "",
      data: "",
      cls,
      failed: false,
      continued: false,
    };
  }
  const gap = gapNs(entries, index, -1);
  const preview = Array.from(e.payload.subarray(0, PREVIEW_BYTES), hexByte).join(" ");
  return {
    num: String(e.index + 1),
    time: formatNs(e.start),
    gap: gap === null ? "" : formatNs(gap),
    kind: kindName(e.kind),
    jtag: operationText(trace, index),
    bytes: `${e.actual} / ${e.requested}`,
    duration: formatNs(e.end - e.start),
    result: resultName(e.result),
    purpose: purposeName(e),
    data: e.payload.length > PREVIEW_BYTES ? `${preview} …` : preview,
    cls,
    failed: isFailed(e),
    continued: (trace.operations[trace.operationOf[index]!]?.firstEntry ?? index) !== index,
  };
}
