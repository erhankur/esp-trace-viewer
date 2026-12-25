/** Routing and user messages for OpenOCD USB/JTAG transport captures. */

import {
  discontinuityName,
  isCapture,
  parseCapture,
  type DebugCapture,
} from "../../src/debug-transport/index.js";
import { formatDuration, formatTime, groupThousands } from "./format.js";

/** Host times in a capture are whole nanoseconds. */
const RESOLUTION = 1e-9;

/** Convert capture nanoseconds to the seconds used by the time axis. */
export const toSeconds = (ns: number): number => ns / 1e9;

/** Format a capture time or duration given in nanoseconds. */
export const formatNs = (ns: number): string => formatTime(toSeconds(ns), RESOLUTION);

/** Format a duration given in nanoseconds with the digits that matter for a comparison. */
export const formatShort = (ns: number): string => formatDuration(toSeconds(ns));

/**
 * Read the transport capture among `buffers`, or return null if they hold none.
 *
 * Throws when a capture cannot be read, or comes together with another file.
 */
export function captureFrom(buffers: readonly Uint8Array[]): DebugCapture | null {
  if (!buffers.some(isCapture)) return null;
  if (buffers.length > 1) throw new Error("Open a USB/JTAG capture on its own, without other files.");
  return parseCapture(buffers[0]!);
}

export interface CaptureNotice {
  text: string;
  /** Whether part of the session is missing from the file. */
  incomplete: boolean;
}

/** What the user must know about a capture before trusting it. */
export function captureNotices(c: DebugCapture): CaptureNotice[] {
  const notices: CaptureNotice[] = [];
  const add = (text: string, incomplete = false): number => notices.push({ text, incomplete });

  if (c.synthetic) add("Synthetic example. It was not recorded from hardware.");
  if (c.problem) add(`Incomplete capture. ${c.problem}`, true);
  if (c.end && c.end.lost > 0) {
    const from = c.end.firstLost === null ? "" : ` from ${formatNs(c.end.firstLost)} on`;
    add(`The capture buffer was full${from}. ${groupThousands(c.end.lost)} records were lost.`, true);
    for (let reason = 0; reason < 32; reason++) {
      if ((c.end.lostDiscontinuities >>> reason) & 1) add(`Among the lost records: ${discontinuityName(reason)}.`, true);
    }
  }
  if (c.metadataOnly) add("Recorded without the transferred bytes.");
  if (c.unknownRecords > 0) {
    add(`${groupThousands(c.unknownRecords)} records of a newer format version are not shown.`, true);
  }
  return notices;
}
