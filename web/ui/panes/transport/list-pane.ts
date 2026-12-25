/**
 * Transfer list of the USB/JTAG workspace.
 *
 * One row per libusb call, mark or break, in the order OpenOCD recorded them. The list is the keyboard route to everything the timeline shows.
 */

import { toSeconds } from "../../../core/open-capture.js";
import type { Store } from "../../../core/store.js";
import { el } from "../../../trace-ui-toolkit/ui/dom.js";
import { Pane } from "../../../trace-ui-toolkit/ui/pane.js";
import { VirtualList } from "../../../trace-ui-toolkit/ui/virtual-list.js";
import type { PaneContext, PaneHandle } from "../types.js";
import { entryToRow, type EntryRow } from "./rows.js";

/** Fixed row height in CSS px. Must match `.ev-row` in `styles.css`. */
const ROW_H = 20;

const COLUMNS: readonly { key: keyof EntryRow & string; label: string; title?: string }[] = [
  { key: "num", label: "#" },
  { key: "time", label: "Host time", title: "When OpenOCD called libusb, since the first record" },
  { key: "gap", label: "Gap", title: "Host time since the previous transfer returned" },
  { key: "kind", label: "Transfer" },
  { key: "jtag", label: "JTAG operation", title: "What the transfer was for, decoded from its bytes" },
  { key: "bytes", label: "Bytes", title: "Actual / requested" },
  { key: "duration", label: "Call time", title: "How long the libusb call took on the host" },
  { key: "result", label: "Result" },
  { key: "purpose", label: "Purpose", title: "Why the driver made the transfer" },
  { key: "data", label: "Data" },
];

/** Select an entry of the open capture, or nothing. Zoom keys then act around it. */
export function selectEntry(store: Store, index: number | null): void {
  const entry = index === null ? undefined : store.get().debugCapture?.entries[index];
  store.set({
    selectedEntry: entry ? index : null,
    cursorTime: entry ? toSeconds(entry.start) : null,
  });
}

export function createTransportListPane(ctx: PaneContext): PaneHandle {
  const pane = new Pane({ id: "transport-list", title: "Transfers", collapsible: false });
  const { store } = ctx;

  const list = new VirtualList({
    rowHeight: ROW_H,
    wrapperClass: "ev-table",
    scrollClass: "ev-scroll",
    sizerClass: "ev-sizer",
    bodyClass: "ev-body",
    header: el(
      "div",
      { class: "ev-row ev-head", role: "row" },
      COLUMNS.map((c) =>
        el("span", { class: `ev-cell tr-${c.key}`, role: "columnheader", text: c.label, title: c.title }),
      ),
    ),
    scrollAttrs: { "data-testid": "transport-scroll", role: "grid", "aria-label": "USB transfers", tabindex: 0 },
    bodyAttrs: { "data-testid": "transport-body", role: "rowgroup" },
    renderWindow,
  });
  pane.body.append(list.el);

  function renderWindow(first: number, last: number): void {
    const { debugCapture, jtag, selectedEntry } = store.get();
    if (!debugCapture || !jtag) return;
    const operation = selectedEntry === null ? -1 : jtag.operationOf[selectedEntry]!;
    for (let i = first; i < last; i++) {
      const r = entryToRow(debugCapture.entries, jtag, i);
      const selected = i === selectedEntry;
      const classes = [
        `ev-row tr-cls-${r.cls}`,
        r.failed && "is-failed",
        r.continued && "is-continued",
        operation >= 0 && jtag.operationOf[i] === operation && "is-operation",
        selected && "is-selected",
      ];
      list.body.append(
        el(
          "div",
          {
            class: classes.filter(Boolean).join(" "),
            role: "row",
            "data-row": i,
            "aria-selected": selected ? "true" : "false",
            onclick: () => {
              list.scroll.focus();
              selectEntry(store, i);
            },
          },
          COLUMNS.map((c) => el("span", { class: `ev-cell tr-${c.key}`, role: "gridcell", text: String(r[c.key]) })),
        ),
      );
    }
  }

  list.scroll.addEventListener("keydown", (e) => {
    if (list.count === 0 || e.metaKey || e.ctrlKey || e.altKey) return;
    const current = store.get().selectedEntry;
    const from = current ?? -1;
    let to: number;
    switch (e.key) {
      case "ArrowDown": to = from + 1; break;
      case "ArrowUp": to = from - 1; break;
      case "PageDown": to = from + list.pageRows; break;
      case "PageUp": to = from - list.pageRows; break;
      case "Home": to = 0; break;
      case "End": to = list.count - 1; break;
      case "Escape": selectEntry(store, null); return;
      default: return;
    }
    e.preventDefault();
    selectEntry(store, Math.max(0, Math.min(list.count - 1, to)));
  });

  pane.onResize(() => list.render());
  store.select(["debugCapture"], (s) => {
    list.setCount(s.debugCapture?.entries.length ?? 0);
    list.scrollToTop();
    list.render();
  });
  store.select(["selectedEntry"], (s) => {
    if (s.selectedEntry !== null) list.ensureVisible(s.selectedEntry);
    list.render();
  });
  return { pane };
}
