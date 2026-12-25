/**
 * Host timeline of the USB/JTAG workspace, with a row for JTAG operations, one for each kind of transfer and one for marks and breaks.
 *
 * A bar of a transfer spans the time the libusb call took on the host. A bar of an operation spans all its transfers. The transfer list below shows the same entries and is their keyboard and screen reader route.
 */

import { discontinuityName, type DebugCapture, type Entry, type JtagTrace } from "../../../../src/debug-transport/index.js";
import { toSeconds } from "../../../core/open-capture.js";
import { publishWindow } from "../../../core/zoom.js";
import { Pane } from "../../../trace-ui-toolkit/ui/pane.js";
import { beginFrame, cssVar, drawTimeGrid } from "../../canvas-util.js";
import type { PaneContext, PaneHandle, PaneIntrospection } from "../types.js";
import { selectEntry } from "./list-pane.js";
import { entryClass, isFailed, operationTooltip, spendingColor } from "./rows.js";

const GUTTER_W = 84;
const RULER_H = 18;
const ROW_H = 30;
const BAR_PAD = 6;
/** Bars are never narrower than this, so that short calls stay visible. */
const MIN_BAR_W = 2;
/** The operations have the first row, and {@link ROWS} follow. */
const ENTRIES_Y = RULER_H + ROW_H;
const HIT_SLOP = 4;
const DRAG_SLOP = 3;

/** Width from which an operation bar holds its name. */
const MIN_LABEL_W = 48;

const ROWS = ["OUT", "IN", "Control", "Marks"] as const;
const ROW_OF = { out: 0, in: 1, control: 2, mark: 3, discontinuity: 3 } as const;
const COLOR_OF = ["--tr-out", "--tr-in", "--tr-control", "--tr-mark"] as const;

/** Start and end of an entry on the time axis, in seconds. */
function span(e: Entry): [number, number] {
  return [toSeconds(e.start), toSeconds(e.type === "transfer" ? e.end : e.start)];
}

export interface TransportTimelineIntrospection extends PaneIntrospection {
  /** Canvas position of an entry in CSS pixels. */
  entryAt(index: number): { x: number; y: number };
  /** Canvas position of the middle of an operation that has transfers of its own. */
  operationAt(index: number): { x: number; y: number };
}

export function createTransportTimelinePane(ctx: PaneContext): PaneHandle {
  const pane = new Pane({ id: "transport-timeline", title: "Host timeline", canvas: true, collapsible: false });
  const { store, timeScale, scheduler } = ctx;
  const canvas = pane.canvas!;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "JTAG operations and USB transfers over host time. The transfer list below has the same content.");

  // Entry indices of each row in time order.
  let rows: number[][] = ROWS.map(() => []);
  let capture: DebugCapture | null = null;
  let jtag: JtagTrace | null = null;
  /** Operations with transfers of their own, by the entry they start with. */
  let operations: number[] = [];

  /**
   * Range of positions in a row that can touch the visible window. `entryOf` gives the entry at which an item starts.
   *
   * The driver makes one call at a time, so only the item just before the window can reach into it.
   */
  const visibleRange = (row: readonly number[], entryOf = (item: number): number => item): [number, number] => {
    const firstFrom = (t: number): number => {
      let lo = 0;
      let hi = row.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (toSeconds(capture!.entries[entryOf(row[mid]!)]!.start) < t) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    return [Math.max(0, firstFrom(timeScale.t0) - 1), firstFrom(timeScale.t1 + timeScale.secondsPerPixel)];
  };

  const drawable = {
    draw(): void {
      const frame = beginFrame(canvas);
      if (!frame) return;
      const { ctx: c, cssWidth, cssHeight } = frame;
      timeScale.setWidthPx(cssWidth);
      timeScale.setOffsetPx(GUTTER_W);
      drawTimeGrid(frame, timeScale, { labels: true });

      c.save();
      c.beginPath();
      c.rect(GUTTER_W, 0, cssWidth - GUTTER_W, cssHeight);
      c.clip();
      if (capture) {
        drawLoss(c, capture, cssHeight);
        drawOperations(c);
        rows.forEach((row, r) => drawRow(c, capture!, row, r, cssHeight));
      }
      c.restore();

      c.font = "11px system-ui, sans-serif";
      c.textBaseline = "middle";
      ["JTAG", ...ROWS].forEach((label, r) => {
        const y = RULER_H + r * ROW_H;
        c.fillStyle = cssVar("--border", "#ccc");
        c.fillRect(0, y, cssWidth, 1);
        c.fillStyle = cssVar("--lane-text", "#444");
        c.fillText(label, 10, y + ROW_H / 2);
      });
    },
  };

  /** Shade the time from which the full buffer lost records. */
  const drawLoss = (c: CanvasRenderingContext2D, { end }: DebugCapture, height: number): void => {
    if (!end || end.firstLost === null) return;
    const x = timeScale.timeToX(toSeconds(end.firstLost));
    c.fillStyle = cssVar("--tl-gap-fill", "rgba(192, 57, 43, 0.09)");
    c.fillRect(x, 0, Math.max(MIN_BAR_W, timeScale.timeToX(toSeconds(end.time)) - x), height);
  };

  /** Start and end of an operation on the canvas. */
  const operationSpan = (n: number): [number, number] => {
    const { firstEntry, lastEntry } = jtag!.operations[n]!;
    const x = timeScale.timeToX(span(capture!.entries[firstEntry]!)[0]);
    return [x, Math.max(x + MIN_BAR_W, timeScale.timeToX(span(capture!.entries[lastEntry]!)[1]))];
  };
  const startOf = (n: number): number => jtag!.operations[n]!.firstEntry;

  const drawOperations = (c: CanvasRenderingContext2D): void => {
    const y = RULER_H + BAR_PAD;
    const h = ROW_H - 2 * BAR_PAD;
    const { selectedEntry } = store.get();
    const selected = selectedEntry === null ? -1 : jtag!.operationOf[selectedEntry]!;
    const errorColor = cssVar("--error", "red");
    const textColor = cssVar("--text", "#000");
    const colors = new Map(["--tr-out", "--tr-in", "--tr-other"].map((name) => [name, cssVar(name, "#888")]));
    const [first, last] = visibleRange(operations, startOf);
    c.font = "11px system-ui, sans-serif";
    c.textBaseline = "middle";
    let drawnTo = -Infinity;
    for (let k = first; k < last; k++) {
      const n = operations[k]!;
      const o = jtag!.operations[n]!;
      const [x0, x1] = operationSpan(n);
      if (x1 <= drawnTo && !o.problem && n !== selected) continue;
      // A line of background keeps neighbours apart where there is room for it.
      const x = x0 < drawnTo + 1 && x1 - drawnTo > 2 * MIN_BAR_W ? drawnTo + 1 : x0;
      drawnTo = Math.max(drawnTo, x1);
      const color = o.problem ? errorColor : colors.get(spendingColor(o.category))!;
      const from = Math.max(x, GUTTER_W);
      const width = Math.min(x1, timeScale.widthPx) - from;
      const labelled = width >= MIN_LABEL_W;
      c.fillStyle = color;
      c.globalAlpha = labelled ? 0.3 : 1;
      c.fillRect(x, y, x1 - x, h);
      c.globalAlpha = 1;
      if (labelled) {
        c.fillRect(x, y, MIN_BAR_W, h);
        c.save();
        c.beginPath();
        c.rect(from, y, width - 4, h);
        c.clip();
        c.fillStyle = textColor;
        c.fillText(o.title, from + 6, y + h / 2);
        c.restore();
      }
      if (n === selected) {
        c.strokeStyle = textColor;
        c.lineWidth = 2;
        c.strokeRect(x - 1, y - 2, x1 - x + 2, h + 4);
      }
    }
  };

  const drawRow = (c: CanvasRenderingContext2D, cap: DebugCapture, row: readonly number[], r: number, height: number): void => {
    const y = ENTRIES_Y + r * ROW_H + BAR_PAD;
    const h = ROW_H - 2 * BAR_PAD;
    const { selectedEntry } = store.get();
    // Reading a style is slow, so do it once for each row and not for each bar.
    const color = cssVar(COLOR_OF[r]!, "#888");
    const errorColor = cssVar("--error", "red");
    const [first, last] = visibleRange(row);
    let drawnTo = -Infinity;
    let labelEnd = GUTTER_W;
    for (let k = first; k < last; k++) {
      const index = row[k]!;
      const e = cap.entries[index]!;
      const [t0, t1] = span(e);
      const x = timeScale.timeToX(t0);
      const w = Math.max(MIN_BAR_W, timeScale.timeToX(t1) - x);
      const failed = e.type === "transfer" ? isFailed(e) : e.type === "discontinuity";
      // Zoomed out, many entries share a pixel. Skip those that would not change it.
      if (x + w <= drawnTo && !failed && index !== selectedEntry && e.type === "transfer") continue;
      drawnTo = Math.max(drawnTo, x + w);

      c.fillStyle = failed ? errorColor : color;
      if (e.type === "transfer") {
        c.fillRect(x, y, w, h);
      } else {
        c.globalAlpha = 0.5;
        c.fillRect(Math.round(x), ENTRIES_Y, 1, height - ENTRIES_Y);
        c.globalAlpha = 1;
        c.fillRect(Math.round(x), y, MIN_BAR_W, h);
        const next = cap.entries[row[k + 1] ?? -1];
        const limit = Math.min(next ? timeScale.timeToX(toSeconds(next.start)) : Infinity, timeScale.widthPx);
        const label = e.type === "mark" ? e.text : discontinuityName(e.reason);
        c.font = "11px system-ui, sans-serif";
        c.textBaseline = "middle";
        const width = c.measureText(label).width;
        // Prefer the right side of the line, and leave the label out where it would cover another one.
        const at = x + 6 + width < limit ? x + 6 : x - 6 - width;
        if (at > labelEnd) {
          c.fillText(label, at, y + h / 2);
          labelEnd = at + width;
        }
      }
      if (index === selectedEntry) {
        c.strokeStyle = cssVar("--text", "#000");
        c.lineWidth = 2;
        c.strokeRect(x - 2, y - 2, w + 4, h + 4);
      }
    }
  };

  /** Item of a row whose bar is closest to `x`, or null if none is near. */
  const nearest = (row: readonly number[], x: number, bar: (item: number) => [number, number], range: [number, number]): number | null => {
    let best: number | null = null;
    let bestDistance = HIT_SLOP;
    for (let k = range[0]; k < range[1]; k++) {
      const [x0, x1] = bar(row[k]!);
      const distance = Math.max(x0 - x, x - x1, 0);
      if (distance < bestDistance) {
        best = row[k]!;
        bestDistance = distance;
      }
    }
    return best;
  };

  const operationAtPoint = (x: number, y: number): number | null =>
    jtag && x >= GUTTER_W && y >= RULER_H && y < ENTRIES_Y
      ? nearest(operations, x, operationSpan, visibleRange(operations, startOf))
      : null;

  /** Entry under a canvas position, or null. An operation gives its first one. */
  const entryAtPoint = (x: number, y: number): number | null => {
    const operation = operationAtPoint(x, y);
    if (operation !== null) return startOf(operation);
    const row = rows[Math.floor((y - ENTRIES_Y) / ROW_H)];
    if (!capture || !row || x < GUTTER_W || y < ENTRIES_Y) return null;
    const bar = (index: number): [number, number] => {
      const [t0, t1] = span(capture!.entries[index]!);
      const x0 = timeScale.timeToX(t0);
      return [x0, Math.max(x0 + MIN_BAR_W, timeScale.timeToX(t1))];
    };
    return nearest(row, x, bar, visibleRange(row));
  };

  const local = (e: MouseEvent): { x: number; y: number } => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  let press: { x: number; lastX: number; dragging: boolean } | null = null;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const { x } = local(e);
    press = { x, lastX: x, dragging: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    const { x, y } = local(e);
    if (!press) {
      canvas.style.cursor = entryAtPoint(x, y) === null ? "" : "pointer";
      const operation = operationAtPoint(x, y);
      canvas.title = operation === null ? "" : operationTooltip(jtag!.operations[operation]!);
      return;
    }
    if (Math.abs(x - press.x) > DRAG_SLOP) press.dragging = true;
    if (press.dragging) {
      timeScale.panByPixels(press.lastX - x);
      publishWindow(store, timeScale);
    }
    press.lastX = x;
  });
  canvas.addEventListener("pointerup", (e) => {
    if (press && !press.dragging) {
      const { x, y } = local(e);
      selectEntry(store, entryAtPoint(x, y));
    }
    press = null;
  });
  canvas.addEventListener("pointercancel", () => {
    press = null;
  });
  canvas.addEventListener(
    "wheel",
    (e) => {
      if (!capture) return;
      e.preventDefault();
      const px = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      timeScale.zoomAt(Math.max(GUTTER_W, local(e).x), Math.pow(2, Math.max(-300, Math.min(300, px)) / 480));
      publishWindow(store, timeScale);
    },
    { passive: false },
  );

  scheduler.add(drawable);
  pane.onResize(() => scheduler.requestDraw(drawable));
  store.select(["debugCapture"], (s) => {
    capture = s.debugCapture;
    jtag = s.jtag;
    operations = (jtag?.operations ?? []).flatMap((o, n) => (o.transfers > 0 ? [n] : []));
    rows = ROWS.map(() => []);
    capture?.entries.forEach((e, i) => rows[ROW_OF[entryClass(e)]]!.push(i));
    // The writer records in time order, but a damaged file may not hold it.
    for (const row of rows) row.sort((a, b) => capture!.entries[a]!.start - capture!.entries[b]!.start);
    scheduler.requestDraw(drawable);
  });
  store.select(["view"], () => scheduler.requestDraw(drawable));
  store.select(["selectedEntry"], (s) => {
    const e = s.selectedEntry === null ? undefined : s.debugCapture?.entries[s.selectedEntry];
    if (e) {
      const [t0, t1] = span(e);
      if (t1 < timeScale.t0 || t0 > timeScale.t1) {
        timeScale.zoomToSpan(timeScale.spanSeconds, t0);
        publishWindow(store, timeScale);
      }
    }
    scheduler.requestDraw(drawable);
  });

  const introspect = (): TransportTimelineIntrospection => ({
    visibleWindow: { t0: timeScale.t0, t1: timeScale.t1 },
    widthPx: canvas.clientWidth,
    secondsPerPixel: timeScale.secondsPerPixel,
    timeAtX: (x) => timeScale.xToTime(x),
    entryAt: (index) => {
      const e = capture!.entries[index]!;
      return { x: timeScale.timeToX(toSeconds(e.start)) + 1, y: ENTRIES_Y + (ROW_OF[entryClass(e)] + 0.5) * ROW_H };
    },
    operationAt: (index) => {
      const [x0, x1] = operationSpan(index);
      return { x: (x0 + x1) / 2, y: RULER_H + ROW_H / 2 };
    },
  });
  return { pane, drawable, introspect };
}
