/**
 * Host timeline of the USB/JTAG workspace, with one row for each kind of transfer and one for marks and breaks.
 *
 * A bar spans the time the libusb call took on the host. The transfer list below shows the same entries and is their keyboard and screen reader route.
 */

import type { DebugCapture, Entry } from "../../../../src/debug-transport/index.js";
import { discontinuityName } from "../../../../src/debug-transport/index.js";
import { toSeconds } from "../../../core/open-capture.js";
import { publishWindow } from "../../../core/zoom.js";
import { Pane } from "../../../trace-ui-toolkit/ui/pane.js";
import { beginFrame, cssVar, drawTimeGrid } from "../../canvas-util.js";
import type { PaneContext, PaneHandle, PaneIntrospection } from "../types.js";
import { selectEntry } from "./list-pane.js";
import { entryClass, isFailed } from "./rows.js";

const GUTTER_W = 84;
const RULER_H = 18;
const ROW_H = 30;
const BAR_PAD = 6;
/** Bars are never narrower than this, so that short calls stay visible. */
const MIN_BAR_W = 2;
const HIT_SLOP = 4;
const DRAG_SLOP = 3;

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
}

export function createTransportTimelinePane(ctx: PaneContext): PaneHandle {
  const pane = new Pane({ id: "transport-timeline", title: "Host timeline", canvas: true, collapsible: false });
  const { store, timeScale, scheduler } = ctx;
  const canvas = pane.canvas!;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "USB transfers over host time. The transfer list below has the same content.");

  // Entry indices of each row in time order.
  let rows: number[][] = ROWS.map(() => []);
  let capture: DebugCapture | null = null;

  /**
   * Range of positions in `row` that can touch the visible window.
   *
   * The driver makes one call at a time, so only the entry just before the window can reach into it.
   */
  const visibleRange = (row: readonly number[]): [number, number] => {
    const firstFrom = (t: number): number => {
      let lo = 0;
      let hi = row.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (toSeconds(capture!.entries[row[mid]!]!.start) < t) lo = mid + 1;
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
        rows.forEach((row, r) => drawRow(c, capture!, row, r, cssHeight));
      }
      c.restore();

      c.font = "11px system-ui, sans-serif";
      c.textBaseline = "middle";
      ROWS.forEach((label, r) => {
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

  const drawRow = (c: CanvasRenderingContext2D, cap: DebugCapture, row: readonly number[], r: number, height: number): void => {
    const y = RULER_H + r * ROW_H + BAR_PAD;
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
        c.fillRect(Math.round(x), RULER_H, 1, height - RULER_H);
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

  /** Entry under a canvas position, or null. */
  const entryAtPoint = (x: number, y: number): number | null => {
    const row = rows[Math.floor((y - RULER_H) / ROW_H)];
    if (!capture || !row || x < GUTTER_W || y < RULER_H) return null;
    const [first, last] = visibleRange(row);
    let best: number | null = null;
    let bestDistance = HIT_SLOP;
    for (let k = first; k < last; k++) {
      const [t0, t1] = span(capture.entries[row[k]!]!);
      const x0 = timeScale.timeToX(t0);
      const x1 = Math.max(x0 + MIN_BAR_W, timeScale.timeToX(t1));
      const distance = Math.max(x0 - x, x - x1, 0);
      if (distance < bestDistance) {
        best = row[k]!;
        bestDistance = distance;
      }
    }
    return best;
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
      return { x: timeScale.timeToX(toSeconds(e.start)) + 1, y: RULER_H + (ROW_OF[entryClass(e)] + 0.5) * ROW_H };
    },
  });
  return { pane, drawable, introspect };
}
