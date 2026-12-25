/**
 * Reader for OpenOCD USB/JTAG transport captures, as specified in FORMAT.md.
 *
 * A damaged file still yields every record before the damage. Only a file this reader must not interpret at
 * all, such as one with an unknown major version, is refused with a {@link CaptureError}.
 */

import type {
  DebugCapture,
  Discontinuity,
  EndRecord,
  Mark,
  SessionRecord,
  TapEntry,
  Transfer,
} from "./types.js";

/** Raised for a file that cannot be opened. The message is meant for the user. */
export class CaptureError extends Error {}

const MAGIC = [0x89, 0x4f, 0x55, 0x4a, 0x54, 0x0d, 0x0a, 0x1a];
const FILE_HEADER = 16;
const RECORD_HEADER = 16;
const TAP_ENTRY = 32;
const MAJOR = 0;

const FLAG_METADATA_ONLY = 1;
const FLAG_SYNTHETIC = 2;
const FLAG_RING = 4;

const SESSION = 1;
const CHAIN = 2;
const TRANSFER = 3;
const CLOCK_PAIR = 4;
const MARK = 5;
const DISCONTINUITY = 6;
const END = 7;

/** Length of the fixed part of each known record body. */
const FIXED: Readonly<Record<number, number>> = {
  [SESSION]: 8,
  [CHAIN]: 16,
  [TRANSFER]: 64,
  [CLOCK_PAIR]: 24,
  [MARK]: 8,
  [DISCONTINUITY]: 16,
  [END]: 48,
};

const align8 = (n: number): number => Math.ceil(n / 8) * 8;

/** Whether the bytes start with the magic of a transport capture. */
export function isCapture(bytes: Uint8Array): boolean {
  return bytes.length >= MAGIC.length && MAGIC.every((b, i) => bytes[i] === b);
}

/** Read a capture. Payloads are views into `bytes`, so the caller must not modify it afterwards. */
export function parseCapture(bytes: Uint8Array): DebugCapture {
  if (!isCapture(bytes) || bytes.length < FILE_HEADER) {
    throw new CaptureError("This is not an OpenOCD USB/JTAG capture.");
  }
  const file = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const major = file.getUint16(8, true);
  const minor = file.getUint16(10, true);
  const flags = file.getUint32(12, true);
  if (major !== MAJOR) {
    throw new CaptureError(`This USB/JTAG capture has format version ${major}.${minor}, which this viewer cannot read.`);
  }
  if (flags & FLAG_RING) {
    throw new CaptureError("This USB/JTAG capture overwrites old records, which this viewer cannot read.");
  }

  const capture: DebugCapture = {
    version: { major, minor },
    metadataOnly: (flags & FLAG_METADATA_ONLY) !== 0,
    synthetic: (flags & FLAG_SYNTHETIC) !== 0,
    status: "incomplete",
    problem: null,
    recordCount: 0,
    unknownRecords: 0,
    durationNs: 0,
    entries: [],
    transferCount: 0,
    sessions: [],
    chains: [],
    end: null,
  };

  let origin: bigint | null = null;
  // Subtract as integers first. The clock has an arbitrary origin and can exceed the exact range of a number.
  const time = (view: DataView, offset: number): number => {
    const t = view.getBigUint64(offset, true);
    origin ??= t;
    const ns = Number(t - origin);
    capture.durationNs = Math.max(capture.durationNs, ns);
    return ns;
  };

  const malformed = (at: number, what: string): DebugCapture => {
    capture.status = "malformed";
    capture.problem = `${what} at byte ${at}. Everything before it is shown.`;
    return capture;
  };

  let at = FILE_HEADER;
  while (at + RECORD_HEADER <= bytes.length) {
    const type = file.getUint16(at, true);
    const length = file.getUint32(at + 4, true);
    const next = at + align8(RECORD_HEADER + length);
    if (next > bytes.length) break;
    if (length < (FIXED[type] ?? 0)) return malformed(at, "A record is too short");

    const body = new DataView(bytes.buffer, bytes.byteOffset + at + RECORD_HEADER, length);
    switch (type) {
      case SESSION:
        capture.sessions.push(readSession(body, time(body, 0)));
        break;
      case CHAIN: {
        const taps = readTaps(body);
        if (taps === null) return malformed(at, "A TAP list does not fit its record");
        capture.chains.push({ time: time(body, 0), state: body.getUint8(8), taps });
        break;
      }
      case TRANSFER: {
        const payloadLength = body.getUint32(60, true);
        if (payloadLength > length - 64) return malformed(at, "A payload does not fit its record");
        const index = capture.transferCount++;
        capture.entries.push(readTransfer(body, index, time(body, 0), time(body, 8), payloadLength));
        break;
      }
      case MARK: {
        const mark: Mark = { type: "mark", start: time(body, 0), text: text(body, 8) };
        capture.entries.push(mark);
        break;
      }
      case DISCONTINUITY: {
        const entry: Discontinuity = { type: "discontinuity", start: time(body, 0), reason: body.getUint16(8, true) };
        capture.entries.push(entry);
        break;
      }
      case CLOCK_PAIR:
        break;
      case END:
        capture.end = readEnd(body, time);
        break;
      default:
        capture.unknownRecords++;
    }
    capture.recordCount++;
    at = next;
    if (type === END) {
      if (at !== bytes.length) return malformed(at, "Data follows the end of the capture");
      capture.status = "complete";
      return capture;
    }
  }
  capture.problem =
    capture.recordCount === 0
      ? "OpenOCD did not save this capture. It was probably killed before the capture was stopped."
      : "The file is cut off. Every whole record is shown.";
  return capture;
}

function text(body: DataView, offset: number): string {
  return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset + offset, body.byteLength - offset));
}

function readSession(body: DataView, time: number): SessionRecord {
  const values = new Map<string, string>();
  for (const line of text(body, 8).split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) values.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return { time, values };
}

/** Read the TAP entries of a CHAIN, or return null if they do not fit. */
function readTaps(body: DataView): TapEntry[] | null {
  const count = body.getUint16(10, true);
  const taps: TapEntry[] = [];
  let at = 16;
  for (let i = 0; i < count; i++) {
    if (at + TAP_ENTRY > body.byteLength) return null;
    const flags = body.getUint8(at + 2);
    const nameLength = body.getUint8(at + 3);
    const next = at + align8(TAP_ENTRY + nameLength);
    if (next > body.byteLength) return null;
    taps.push({
      name: new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset + at + TAP_ENTRY, nameLength)),
      irLength: body.getUint16(at, true),
      enabled: (flags & 1) !== 0,
      ir: flags & 2 ? body.getBigUint64(at + 16, true) : null,
      bypassed: flags & 2 ? (flags & 4) !== 0 : null,
      expectedIdcode: flags & 8 ? body.getUint32(at + 4, true) : null,
      idcode: flags & 16 ? body.getUint32(at + 8, true) : null,
    });
    at = next;
  }
  return taps;
}

function readTransfer(body: DataView, index: number, start: number, end: number, payloadLength: number): Transfer {
  const queue = body.getUint32(32, true);
  return {
    type: "transfer",
    index,
    start,
    end,
    requested: body.getUint32(16, true),
    actual: body.getUint32(20, true),
    result: body.getInt32(24, true),
    timeoutMs: body.getUint32(28, true),
    queue: queue === 0xffffffff ? null : queue,
    flush: body.getUint32(36, true),
    offset: body.getUint32(40, true),
    pendingBits: body.getUint32(44, true),
    kind: body.getUint8(48),
    endpoint: body.getUint8(49),
    reason: body.getUint8(50),
    setup: {
      requestType: body.getUint8(52),
      request: body.getUint8(53),
      value: body.getUint16(54, true),
      index: body.getUint16(56, true),
      length: body.getUint16(58, true),
    },
    payload: new Uint8Array(body.buffer, body.byteOffset + 64, payloadLength),
  };
}

function readEnd(body: DataView, time: (view: DataView, offset: number) => number): EndRecord {
  const lost = Number(body.getBigUint64(16, true));
  return {
    time: time(body, 0),
    stored: Number(body.getBigUint64(8, true)),
    lost,
    lostBytes: Number(body.getBigUint64(24, true)),
    firstLost: lost > 0 ? time(body, 32) : null,
    lostDiscontinuities: body.getUint32(44, true),
  };
}
