/** Text of the decoded JTAG content for the inspector. */

import {
  clockHz,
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
import { groupThousands } from "../../../core/format.js";
import { formatShort } from "../../../core/open-capture.js";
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

/** Time and size of the whole operation that a transfer counts for, or none. */
export function operationFields(c: DebugCapture, trace: JtagTrace, index: number): Field[] {
  const n = trace.operationOf[index]!;
  const o = trace.operations[n];
  if (!o) return [];
  const sent = { calls: 0, bytes: 0 };
  const read = { calls: 0, bytes: 0 };
  let clocks = 0;
  for (let i = o.firstEntry; i <= o.lastEntry; i++) {
    const e = c.entries[i]!;
    if (e.type !== "transfer" || trace.operationOf[i] !== n) continue;
    const way = e.kind === KIND.BULK_OUT ? sent : read;
    way.calls++;
    way.bytes += e.actual;
    clocks += trace.clocks[i]!;
  }
  const calls = (ns: number, way: typeof sent): string =>
    `${formatShort(ns)} in ${groupThousands(way.calls)} calls, ${groupThousands(way.bytes)} bytes`;
  const hz = clockHz(c);
  const least = hz === null ? "" : `, which alone would take ${formatShort((clocks / hz) * 1e9)} at ${hz / 1e6} MHz`;
  return [
    ["Operation", o.title],
    ["Total time", `${formatShort(operationNs(o))} for ${groupThousands(o.transfers)} transfers`],
    ["Sending", calls(o.outNs, sent)],
    ["Reading", calls(o.inNs, read)],
    ["Between calls", formatShort(o.betweenNs)],
    ["JTAG clocks", `${groupThousands(clocks)}${least}`],
    ...(o.problem ? [["Problem", o.problem] as const] : []),
  ];
}
