/**
 * Timeline of the USB/JTAG workspace. The rows go from what the time was for, over operations and JTAG accesses, down to the USB calls, and marks stand above them.
 *
 * Times are those of the host. The transfer list below shows the same entries and is their keyboard and screen reader route.
 */

import type { DebugCapture } from "../../../../src/debug-transport/index.js";
import { formatShort, toSeconds } from "../../../core/open-capture.js";
import { publishWindow, zoomIn, zoomOut, zoomToFit } from "../../../core/zoom.js";
import { el } from "../../../trace-ui-toolkit/ui/dom.js";
import { Pane } from "../../../trace-ui-toolkit/ui/pane.js";
import { beginFrame, cssVar, drawTimeGrid } from "../../canvas-util.js";
import type { PaneContext, PaneHandle, PaneIntrospection } from "../types.js";
import { barSpan, firstBar, timelineFlags, timelineRows, type Bar, type BarRow, type Flag } from "./bars.js";
import { selectEntry } from "./list-pane.js";
import { TONES, type Tone } from "./rows.js";

const GUTTER_W = 84;
const RULER_H = 18;
const FLAGS_H = 20;
const NAMED_H = 21;
const PLAIN_H = 14;
const ROW_GAP = 4;
const FONT = "11px system-ui, sans-serif";
/** Bars below this width are joined with their neighbours, since they could not be told apart. */
const NARROW = 1.5;
const MAX_JOINED = 4;
/** Failures and the selection stay visible however short they are. */
const MIN_MARKED_W = 3;
const HIT_SLOP = 4;
const DRAG_SLOP = 3;

export interface TransportTimelineIntrospection extends PaneIntrospection {
  /** Canvas position of the bar with an entry in the row with this label, in CSS pixels. */
  barAt(row: string, entry: number): { x: number; y: number };
}

export function createTransportTimelinePane(ctx: PaneContext): PaneHandle {
  const { store, timeScale, scheduler } = ctx;
  const button = (text: string, title: string, onclick: () => void): HTMLElement =>
    el("button", { class: "tr-zoom", type: "button", text, title, "aria-label": title, onclick });
  const pane = new Pane({
    id: "transport-timeline",
    title: "Host timeline",
    canvas: true,
    collapsible: false,
    actions: [
      button("+", "Zoom in", () => zoomIn(store, timeScale, store.get().cursorTime)),
      button("−", "Zoom out", () => zoomOut(store, timeScale, store.get().cursorTime)),
      button("All", "Show the whole capture", () => zoomToFit(store, timeScale)),
    ],
  });
  const canvas = pane.canvas!;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "JTAG operations and USB transfers over host time. The transfer list below has the same content.");

  let capture: DebugCapture | null = null;
  let rows: (BarRow & { y: number; height: number })[] = [];
  let flags: Flag[] = [];
  let bottom = 0;

  const xOf = (ns: number): number => timeScale.timeToX(toSeconds(ns));
  /** Position of a mark. One at the very end of the view moves in, so that it stays visible. */
  const flagX = (f: Flag): number => {
    const x = xOf(capture!.entries[f.entry]!.start);
    return x <= timeScale.widthPx + 1 ? Math.min(x, timeScale.widthPx - MIN_MARKED_W) : x;
  };

  const drawable = {
    draw(): void {
      const frame = beginFrame(canvas);
      if (!frame) return;
      const { ctx: c, cssWidth, cssHeight } = frame;
      timeScale.setWidthPx(cssWidth);
      timeScale.setOffsetPx(GUTTER_W);
      drawTimeGrid(frame, timeScale, { labels: true });
      if (!capture) return;

      const text = cssVar("--text", "#000");
      const track = cssVar("--lane-stripe", "rgba(90, 100, 115, 0.045)");
      const error = cssVar("--error", "red");
      const panel = cssVar("--panel", "#fff");
      const tones = new Map((Object.keys(TONES) as Tone[]).map((t) => [t, cssVar(`--tr-${t}`, "#888")]));
      c.font = FONT;
      c.textBaseline = "middle";
      c.fillStyle = cssVar("--lane-text", "#444");
      if (flags.length > 0) c.fillText("Marks", 10, RULER_H + FLAGS_H / 2);
      for (const { label, y, height } of rows) c.fillText(label, 10, y + height / 2);

      c.save();
      c.beginPath();
      c.rect(GUTTER_W, 0, cssWidth - GUTTER_W, cssHeight);
      c.clip();
      drawLoss(c, capture);
      const { selectedEntry } = store.get();
      for (const row of rows) {
        c.fillStyle = track;
        c.fillRect(GUTTER_W, row.y, cssWidth - GUTTER_W, row.height);
        drawBars(c, capture, row, cssWidth, { tones, text, error, panel });
        if (selectedEntry !== null) outline(c, capture, row, selectedEntry, text);
      }
      flags.forEach((f, i) => {
        const x = flagX(f);
        c.fillStyle = f.failed ? error : text;
        c.fillRect(x, RULER_H, MIN_MARKED_W, FLAGS_H);
        c.globalAlpha = 0.4;
        c.fillRect(x, RULER_H + FLAGS_H, 1, bottom - RULER_H - FLAGS_H);
        c.globalAlpha = 1;
        const next = flags[i + 1];
        fitText(c, f.text, x + 6, RULER_H + FLAGS_H / 2, (next ? flagX(next) : cssWidth) - x - 10);
      });
      c.restore();
    },
  };

  /** Shade the time from which the full buffer lost records. */
  const drawLoss = (c: CanvasRenderingContext2D, { end }: DebugCapture): void => {
    if (!end || end.firstLost === null) return;
    const x = xOf(end.firstLost);
    c.fillStyle = cssVar("--tl-gap-fill", "rgba(192, 57, 43, 0.09)");
    c.fillRect(x, RULER_H, Math.max(MIN_MARKED_W, xOf(end.time) - x), bottom - RULER_H);
  };

  /** Draw a text, cut to `room` pixels, or nothing where only a few letters would fit. */
  const fitText = (c: CanvasRenderingContext2D, text: string, x: number, y: number, room: number): void => {
    if (room < 18) return;
    let shown = text;
    if (c.measureText(text).width > room) {
      let lo = 0;
      let hi = text.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (c.measureText(`${text.slice(0, mid)}…`).width <= room) lo = mid;
        else hi = mid - 1;
      }
      if (lo < 2) return;
      shown = `${text.slice(0, lo)}…`;
    }
    c.fillText(shown, x, y);
  };

  interface Colors {
    tones: ReadonlyMap<Tone, string>;
    text: string;
    error: string;
    panel: string;
  }

  const drawBars = (
    c: CanvasRenderingContext2D,
    cap: DebugCapture,
    { bars, short, y, height }: BarRow & { y: number; height: number },
    right: number,
    { tones, text, error, panel }: Colors,
  ): void => {
    const end = timeScale.t1 * 1e9;
    const failed: [number, number][] = [];
    // Joined bars take the color of the longest one.
    let run: { a: number; b: number; bar: Bar; longest: number; count: number } | null = null;
    const flush = (): void => {
      if (!run) return;
      const a = Math.max(GUTTER_W, run.a);
      const width = Math.max(0.7, Math.min(right, run.b) - a);
      const color = tones.get(run.bar.tone)!;
      if (!short || run.count > 1 || width < 5) {
        // Outlined bars are pale, so narrow ones beside them must not stand out.
        c.globalAlpha = short ? 0.55 : 1;
        c.fillStyle = color;
        c.fillRect(a, y, width, height);
        c.globalAlpha = 1;
      } else {
        c.beginPath();
        c.roundRect(a + 0.5, y + 0.5, width - 1, height - 1, 3);
        c.fillStyle = panel;
        c.fill();
        c.globalAlpha = 0.2;
        c.fillStyle = color;
        c.fill();
        c.globalAlpha = 1;
        c.lineWidth = 1;
        c.strokeStyle = color;
        c.stroke();
        c.fillStyle = text;
        if (width > 28) fitText(c, short(run.bar), a + 5, y + height / 2 + 0.5, width - 10);
      }
      run = null;
    };
    for (let k = firstBar(cap, bars, timeScale.t0 * 1e9); k < bars.length; k++) {
      const bar = bars[k]!;
      const [from, to] = barSpan(cap, bar);
      if (from > end) break;
      const [a, b] = [xOf(from), xOf(to)];
      if (bar.failed) failed.push([a, b]);
      if (run && b - a < NARROW && a - run.b < 0.7 && run.b - run.a < MAX_JOINED) {
        run.b = Math.max(run.b, b);
        run.count++;
        if (to - from > run.longest) Object.assign(run, { bar, longest: to - from });
        continue;
      }
      flush();
      run = { a, b, bar, longest: to - from, count: 1 };
    }
    flush();
    c.fillStyle = error;
    for (const [a, b] of failed) {
      // A named bar keeps its text and gets a red edge.
      c.fillRect(a, y, short ? MIN_MARKED_W : Math.max(MIN_MARKED_W, b - a), height);
    }
  };

  /** Frame the bar that holds the selected entry. */
  const outline = (c: CanvasRenderingContext2D, cap: DebugCapture, row: BarRow & { y: number; height: number }, entry: number, color: string): void => {
    const e = cap.entries[entry]!;
    // The purpose says no more about the selection than its operation does.
    if (e.type !== "transfer" || row === rows[0]) return;
    const bar = row.bars[firstBar(cap, row.bars, e.end)];
    if (!bar || bar.first > entry || bar.last < entry) return;
    const [from, to] = barSpan(cap, bar);
    // Frames at the edge of the view stay inside of it.
    const a = Math.max(xOf(from), GUTTER_W + 1);
    const width = Math.max(MIN_MARKED_W, Math.min(xOf(to), timeScale.widthPx - 1) - a);
    c.strokeStyle = color;
    c.lineWidth = 2;
    c.strokeRect(a, row.y, width, row.height);
  };

  /** What a canvas position shows and the entry it leads to, or null. */
  const hit = (x: number, y: number): { entry: number; text: string } | null => {
    if (!capture || x < GUTTER_W) return null;
    if (flags.length > 0 && y >= RULER_H && y < RULER_H + FLAGS_H) {
      const flag = flags.filter((f) => flagX(f) - HIT_SLOP <= x).at(-1);
      return flag ? { entry: flag.entry, text: flag.text } : null;
    }
    const row = rows.find((r) => y >= r.y && y < r.y + r.height);
    if (!row) return null;
    const time = timeScale.xToTime(x) * 1e9;
    const slop = timeScale.secondsPerPixel * HIT_SLOP * 1e9;
    let best: { bar: Bar; distance: number } | null = null;
    for (let k = firstBar(capture, row.bars, time - slop); k < row.bars.length; k++) {
      const bar = row.bars[k]!;
      const [from, to] = barSpan(capture, bar);
      if (from > time + slop) break;
      const distance = Math.max(from - time, time - to, 0);
      if (!best || distance < best.distance) best = { bar, distance };
    }
    if (!best) return null;
    const [from, to] = barSpan(capture, best.bar);
    return { entry: best.bar.first, text: `${row.text(best.bar)}\n${formatShort(to - from)}` };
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
      const found = hit(x, y);
      canvas.style.cursor = found ? "pointer" : "";
      canvas.title = found?.text ?? "";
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
      selectEntry(store, hit(x, y)?.entry ?? null);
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
  store.select(["debugCapture"], ({ debugCapture, jtag }) => {
    capture = debugCapture;
    flags = capture ? timelineFlags(capture) : [];
    bottom = RULER_H + (flags.length > 0 ? FLAGS_H + ROW_GAP : 0);
    rows = (capture && jtag ? timelineRows(capture, jtag) : []).map((row) => {
      const y = bottom;
      const height = row.short ? NAMED_H : PLAIN_H;
      bottom += height + ROW_GAP;
      return { ...row, y, height };
    });
    pane.body.style.flexBasis = `${bottom + ROW_GAP}px`;
    scheduler.requestDraw(drawable);
  });
  store.select(["view"], () => scheduler.requestDraw(drawable));
  store.select(["selectedEntry"], ({ selectedEntry, debugCapture }) => {
    const e = selectedEntry === null ? undefined : debugCapture?.entries[selectedEntry];
    if (e) {
      const t0 = toSeconds(e.start);
      const t1 = toSeconds(e.type === "transfer" ? e.end : e.start);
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
    barAt: (label, entry) => {
      const row = rows.find((r) => r.label === label)!;
      const [from, to] = barSpan(capture!, row.bars.find((b) => b.first <= entry && b.last >= entry)!);
      return { x: (xOf(from) + xOf(to)) / 2, y: row.y + row.height / 2 };
    },
  });
  return { pane, drawable, introspect };
}
