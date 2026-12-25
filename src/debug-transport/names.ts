/** Names for the numbers in a transport capture. Unknown values are shown as numbers. */

import { KIND, type Transfer } from "./types.js";

const KINDS: Readonly<Record<number, string>> = {
  [KIND.BULK_OUT]: "Bulk OUT",
  [KIND.BULK_IN]: "Bulk IN",
  [KIND.CONTROL_OUT]: "Control OUT",
  [KIND.CONTROL_IN]: "Control IN",
};

const REASONS: Readonly<Record<number, string>> = {
  1: "Flush",
  2: "Buffer full",
  3: "IN high water",
  4: "Response",
  5: "Write-only drain",
};

const DISCONTINUITIES: Readonly<Record<number, string>> = {
  1: "Capture started while OpenOCD was busy",
  2: "USB recovery started",
  3: "USB recovery succeeded",
  4: "USB recovery failed",
};

const RESULTS: Readonly<Record<number, string>> = {
  0: "OK",
  [-1]: "IO",
  [-2]: "INVALID_PARAM",
  [-3]: "ACCESS",
  [-4]: "NO_DEVICE",
  [-5]: "NOT_FOUND",
  [-6]: "BUSY",
  [-7]: "TIMEOUT",
  [-8]: "OVERFLOW",
  [-9]: "PIPE",
  [-10]: "INTERRUPTED",
  [-11]: "NO_MEM",
  [-12]: "NOT_SUPPORTED",
  [-99]: "OTHER",
};

const VENDOR_REQUESTS: Readonly<Record<number, string>> = { 0: "SETDIV", 1: "SETIO", 2: "GETTDO", 3: "SET_CHIPID" };
const GET_DESCRIPTOR = 6;
const REQUEST_TYPE_MASK = 0x60;
const REQUEST_TYPE_VENDOR = 0x40;

const TAP_STATES = [
  "Test-Logic-Reset", "Run-Test/Idle", "Select-DR-Scan", "Capture-DR", "Shift-DR", "Exit1-DR", "Pause-DR", "Exit2-DR",
  "Update-DR", "Select-IR-Scan", "Capture-IR", "Shift-IR", "Exit1-IR", "Pause-IR", "Exit2-IR", "Update-IR",
];

export const kindName = (kind: number): string => KINDS[kind] ?? `Kind ${kind}`;
export const resultName = (result: number): string => RESULTS[result] ?? `Error ${result}`;
export const discontinuityName = (reason: number): string => DISCONTINUITIES[reason] ?? `Discontinuity ${reason}`;
export const tapStateName = (state: number): string =>
  TAP_STATES[state] ?? (state === 255 ? "unknown" : `State ${state}`);

export const isControl = (t: Transfer): boolean => t.kind === KIND.CONTROL_OUT || t.kind === KIND.CONTROL_IN;

/** Why a bulk transfer was sent, or what a control transfer asked for. */
export function purposeName(t: Transfer): string {
  if (!isControl(t)) return REASONS[t.reason] ?? (t.reason === 0 ? "" : `Reason ${t.reason}`);
  const { requestType, request, value } = t.setup;
  if ((requestType & REQUEST_TYPE_MASK) === REQUEST_TYPE_VENDOR) {
    const name = VENDOR_REQUESTS[request] ?? `Vendor request ${request}`;
    return t.kind === KIND.CONTROL_IN ? name : `${name} ${value}`;
  }
  return request === GET_DESCRIPTOR ? `GET_DESCRIPTOR 0x${value.toString(16)}` : `Request ${request}`;
}
