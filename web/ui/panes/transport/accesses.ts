/** Text of the decoded JTAG content for the inspector. */

import {
  CATEGORIES,
  describeFields,
  dmiName,
  isControl,
  operationNs,
  tapStateName,
  KIND,
  type Access,
  type AccessStatus,
  type DebugCapture,
  type JtagTrace,
} from "../../../../src/debug-transport/index.js";
import { formatNs } from "../../../core/open-capture.js";
import type { Field } from "./details.js";

const ANSWERS: Readonly<Record<AccessStatus, string>> = {
  ok: "OK",
  busy: "busy",
  failed: "failed",
  ignored: "dropped",
  unknown: "not read",
};

const hex32 = (n: number): string => `0x${n.toString(16).padStart(8, "0")}`;

export interface AccessRow {
  name: string;
  value: string;
  /** What the chip answered. */
  answer: string;
  /** Fields of the register that are set. */
  fields: string;
  failed: boolean;
}

export function accessToRow(a: Access): AccessRow {
  const row = { value: "", answer: "", fields: "", failed: false };
  switch (a.type) {
    case "dmi":
      return {
        name: `${a.write ? "write" : "read"} ${dmiName(a.address)}`,
        value: a.data === null ? "" : hex32(a.data),
        answer: ANSWERS[a.status],
        fields: a.data === null ? "" : describeFields(a.address, a.data),
        failed: a.status === "busy" || a.status === "failed" || a.status === "ignored",
      };
    case "dtmcs":
      return { ...row, name: "read dtmcs", value: a.answer === null ? "" : hex32(a.answer), answer: a.answer === null ? "not read" : "OK" };
    case "ir":
      return { ...row, name: a.instruction === null ? `IR scan of ${a.bits} bits` : `select IR 0x${a.instruction.toString(16)}` };
    case "dr":
      return { ...row, name: `DR scan of ${a.bits} bits` };
    case "tap-reset":
      return { ...row, name: tapStateName(0) };
    default:
      return { ...row, name: a.type === "srst-on" ? "assert SRST" : "release SRST" };
  }
}

/** Accesses that an OUT begins, or those that an IN answers. */
export function accessesOf(c: DebugCapture, trace: JtagTrace, index: number): Access[] {
  const e = c.entries[index]!;
  if (e.type !== "transfer" || isControl(e)) return [];
  return trace.accesses.filter((a) => (e.kind === KIND.BULK_OUT ? a.first : a.answeredBy) === index);
}

/** Fields of the operation that a transfer counts for, or none. */
export function operationFields(trace: JtagTrace, index: number): Field[] {
  const o = trace.operations[trace.operationOf[index]!];
  if (!o) return [];
  return [
    ["Operation", o.title],
    ["Kind", CATEGORIES[o.category]],
    ["Host time", formatNs(operationNs(o))],
    ["In OUT calls", formatNs(o.outNs)],
    ["In IN calls", formatNs(o.inNs)],
    ["Between calls", formatNs(o.betweenNs)],
    ["Transfers", String(o.transfers)],
    ["Accesses", String(o.to - o.from)],
    ...(o.problem ? [["Problem", o.problem] as const] : []),
  ];
}
