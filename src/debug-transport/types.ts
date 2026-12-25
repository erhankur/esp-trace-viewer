/**
 * Data model of an OpenOCD USB/JTAG transport capture.
 *
 * Every time is in nanoseconds of the host clock since the first record. It tells when OpenOCD called libusb
 * and when the call returned, not when anything happened on the bus or in the target.
 */

export const KIND = { BULK_OUT: 1, BULK_IN: 2, CONTROL_OUT: 3, CONTROL_IN: 4 } as const;

/** One libusb call. */
export interface Transfer {
  type: "transfer";
  /** Position among the transfers of the capture. */
  index: number;
  start: number;
  end: number;
  requested: number;
  actual: number;
  /** libusb code, 0 on success. A failed call can still have moved `actual` bytes. */
  result: number;
  timeoutMs: number;
  /** JTAG queue the transfer belongs to, or null for control transfers. */
  queue: number | null;
  flush: number;
  /** Offset of the sent bytes in OpenOCD's output buffer. Not zero after a partial write. */
  offset: number;
  /** Captured TDO bits OpenOCD still expected before the call. */
  pendingBits: number;
  /** One of {@link KIND}, or a value from a newer version. */
  kind: number;
  endpoint: number;
  reason: number;
  /** USB setup packet. Only meaningful for control transfers. */
  setup: { requestType: number; request: number; value: number; index: number; length: number };
  /** Requested bytes of an OUT, of which the first `actual` were accepted, or received bytes of an IN. */
  payload: Uint8Array;
}

/** A point that a user or a script named. */
export interface Mark {
  type: "mark";
  start: number;
  text: string;
}

/** A point where OpenOCD's view of the adapter changed. */
export interface Discontinuity {
  type: "discontinuity";
  start: number;
  reason: number;
}

export type Entry = Transfer | Mark | Discontinuity;

export interface SessionRecord {
  time: number;
  values: ReadonlyMap<string, string>;
}

export interface TapEntry {
  name: string;
  irLength: number;
  enabled: boolean;
  /** Instruction OpenOCD assumed, or null if it did not claim one. */
  ir: bigint | null;
  bypassed: boolean | null;
  expectedIdcode: number | null;
  idcode: number | null;
}

export interface ChainRecord {
  time: number;
  /** TAP state as numbered in FORMAT.md, 255 if unknown. */
  state: number;
  taps: TapEntry[];
}

export interface EndRecord {
  time: number;
  stored: number;
  lost: number;
  lostBytes: number;
  /** Time of the first lost record, or null if none was lost. */
  firstLost: number | null;
  /** One bit per lost discontinuity reason. */
  lostDiscontinuities: number;
}

export interface DebugCapture {
  version: { major: number; minor: number };
  metadataOnly: boolean;
  synthetic: boolean;
  /** State of the file. A complete file can still report lost records in {@link end}. */
  status: "complete" | "incomplete" | "malformed";
  /** Explanation for the user when the file is not complete. */
  problem: string | null;
  /** Records read, including unknown ones. */
  recordCount: number;
  /** Records of a type this reader does not know. */
  unknownRecords: number;
  /** Time of the last event. */
  durationNs: number;
  /** Transfers, marks and discontinuities in file order. */
  entries: Entry[];
  transferCount: number;
  sessions: SessionRecord[];
  chains: ChainRecord[];
  end: EndRecord | null;
}
