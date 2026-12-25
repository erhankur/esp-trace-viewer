/** Content of the inspector for a USB/JTAG transport capture. */

import {
  discontinuityName,
  isControl,
  kindName,
  purposeName,
  resultName,
  tapStateName,
  type DebugCapture,
  type TapEntry,
  type Transfer,
} from "../../../../src/debug-transport/index.js";
import { formatNs } from "../../../core/open-capture.js";
import { gapNs, isOut } from "./rows.js";

export type Field = readonly [label: string, value: string];

const hex = (n: number | bigint, digits = 0): string => `0x${n.toString(16).padStart(digits, "0")}`;

/** Fields of the entry at `index`. */
export function entryFields(c: DebugCapture, index: number): Field[] {
  const e = c.entries[index]!;
  if (e.type === "mark") return [["Mark", e.text], ["Host time", formatNs(e.start)]];
  if (e.type === "discontinuity") return [["Break", discontinuityName(e.reason)], ["Host time", formatNs(e.start)]];

  const gap = (step: -1 | 1): string => {
    const ns = gapNs(c.entries, index, step);
    return ns === null ? "none" : formatNs(ns);
  };
  const fields: Field[] = [
    ["Transfer", `${kindName(e.kind)} on endpoint ${hex(e.endpoint, 2)}`],
    ["Purpose", purposeName(e) || "not recorded"],
    ["Called", formatNs(e.start)],
    ["Returned", formatNs(e.end)],
    ["Call time", formatNs(e.end - e.start)],
    ["Gap before", gap(-1)],
    ["Gap after", gap(1)],
    ["Requested", `${e.requested} bytes`],
    ["Actual", `${e.actual} bytes`],
    ["Result", e.result === 0 ? resultName(0) : `${resultName(e.result)} (libusb ${e.result})`],
    ["Timeout", e.timeoutMs === 0 ? "none" : `${e.timeoutMs} ms`],
  ];
  if (isControl(e)) {
    const s = e.setup;
    fields.push([
      "Setup",
      `type ${hex(s.requestType, 2)}, request ${hex(s.request, 2)}, value ${hex(s.value, 4)}, index ${hex(s.index, 4)}, length ${s.length}`,
    ]);
  }
  if (e.queue !== null) {
    fields.push(["JTAG queue", String(e.queue)], ["Driver flush", String(e.flush)]);
    if (e.offset > 0) fields.push(["Buffer offset", `${e.offset} bytes, continuing a partial write`]);
    fields.push(["TDO bits expected", String(e.pendingBits)]);
  }
  return fields;
}

/** What the payload bytes are, or why there are none. */
export function payloadNote(c: DebugCapture, t: Transfer): string {
  const moved = isOut(t) ? t.requested : t.actual;
  if (t.payload.length === 0) return c.metadataOnly && moved > 0 ? "The bytes were not recorded." : "No bytes.";
  if (!isOut(t)) return `${t.payload.length} bytes received`;
  return t.actual < t.payload.length
    ? `${t.payload.length} bytes requested, of which the first ${t.actual} were accepted`
    : `${t.payload.length} bytes sent`;
}

export interface HexLine {
  offset: string;
  /** Two digits for each byte. */
  bytes: string[];
}

/** Bytes shown at once, far above the size of a USB packet of this adapter. */
const MAX_BYTES = 4096;

export function hexLines(payload: Uint8Array): HexLine[] {
  const lines: HexLine[] = [];
  for (let at = 0; at < Math.min(payload.length, MAX_BYTES); at += 16) {
    lines.push({
      offset: at.toString(16).padStart(4, "0"),
      bytes: Array.from(payload.subarray(at, Math.min(at + 16, MAX_BYTES)), (b) => b.toString(16).padStart(2, "0")),
    });
  }
  return lines;
}

/** Number of payload bytes that {@link hexLines} leaves out. */
export const hiddenBytes = (payload: Uint8Array): number => Math.max(0, payload.length - MAX_BYTES);

function tapText(t: TapEntry): string {
  const ir =
    t.ir === null ? "IR unknown" : `IR ${hex(t.ir)}${t.bypassed ? " (bypass)" : ""}`;
  const idcode = t.idcode === null ? "IDCODE not read" : `IDCODE ${hex(t.idcode, 8)}`;
  return `${t.irLength}-bit ${ir}, ${idcode}${t.enabled ? "" : ", disabled"}`;
}

/** Session fields shown while nothing is selected. Later values replace earlier ones. */
export function sessionFields(c: DebugCapture): Field[] {
  const fields = new Map<string, string>([["format", `${c.version.major}.${c.version.minor}`]]);
  for (const s of c.sessions) for (const [k, v] of s.values) fields.set(k, v);
  const chain = c.chains.at(-1);
  if (chain) {
    fields.set("tap_state", `${tapStateName(chain.state)} at ${formatNs(chain.time)}`);
    for (const t of chain.taps) fields.set(t.name, tapText(t));
  }
  return [...fields];
}
