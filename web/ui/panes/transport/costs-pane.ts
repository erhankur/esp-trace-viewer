/**
 * Table of the USB/JTAG workspace that says where the host time went.
 *
 * It divides the time of the whole capture among the kinds of JTAG operations, and lists the slowest operations. Picking one selects its first transfer.
 */

import { costs, operationNs, type JtagTrace, type Spending } from "../../../../src/debug-transport/index.js";
import { formatShort } from "../../../core/open-capture.js";
import { clear, el } from "../../../trace-ui-toolkit/ui/dom.js";
import { Pane } from "../../../trace-ui-toolkit/ui/pane.js";
import type { PaneContext, PaneHandle } from "../types.js";
import { selectEntry } from "./list-pane.js";
import { operationTooltip, spendingName, toneOf } from "./rows.js";

const swatch = (spent: Spending): string => (spent === "idle" ? "transparent" : `var(--tr-${toneOf(spent)})`);

const SLOWEST = 20;

/** The operations of a kind, or all of them, with the slowest first. */
function slowest(trace: JtagTrace, kind: Spending | null): number[] {
  return trace.operations
    .flatMap((o, n) => (o.transfers > 0 && (kind === null || o.category === kind) ? [n] : []))
    .sort((a, b) => operationNs(trace.operations[b]!) - operationNs(trace.operations[a]!));
}

export function createTransportCostsPane(ctx: PaneContext): PaneHandle {
  const pane = new Pane({ id: "transport-costs", title: "Where the time went", collapsible: false });
  const { store } = ctx;
  pane.body.classList.add("tr-costs");

  /** The kind whose operations are listed, or null for all of them. */
  let kind: Spending | null = null;

  const content = el("div");
  pane.body.append(content);

  const table = (label: string, head: string[], rows: HTMLElement[]): HTMLElement =>
    el("table", { "aria-label": label }, [
      el("thead", {}, [el("tr", {}, head.map((text) => el("th", { scope: "col", text })))]),
      el("tbody", {}, rows),
    ]);

  const row = (color: string, name: HTMLElement | string, cells: string[], selected = false): HTMLElement =>
    el("tr", { class: selected ? "is-selected" : "" }, [
      el("td", {}, [el("span", { class: "tr-swatch", style: `background: ${color}` }), name]),
      ...cells.map((text) => el("td", { text })),
    ]);

  function render(): void {
    const { debugCapture: c, jtag, selectedEntry } = store.get();
    // A press moves the focus into the table, and drawing it again must lose neither that nor the scroll position.
    const { scrollTop } = pane.body;
    const focused = content.contains(document.activeElement) ? document.activeElement!.getAttribute("data-key") : null;
    clear(content);
    if (!c || !jtag) return;
    const total = c.durationNs;
    const share = (ns: number): string => (total > 0 ? `${((100 * ns) / total).toFixed(1)} %` : "");

    const parts = costs(c, jtag, 0, total);
    const partRows = parts.map((p) => {
      const listed = jtag.operations.some((o) => o.category === p.spent);
      const name = spendingName(p.spent);
      const button = el("button", {
        type: "button",
        "data-key": p.spent,
        "aria-pressed": kind === p.spent ? "true" : "false",
        title: "List only these operations",
        text: name,
        onclick: () => {
          kind = kind === p.spent ? null : p.spent;
          render();
        },
      });
      return row(swatch(p.spent), listed ? button : name, [p.count > 0 ? String(p.count) : "", formatShort(p.ns), share(p.ns)], kind === p.spent);
    });
    partRows.push(el("tr", { class: "tr-total" }, ["Total", "", formatShort(total), ""].map((text) => el("td", { text }))));
    content.append(table("Host time by kind of operation", ["Kind", "Count", "Time", "Share"], partRows));

    const operations = slowest(jtag, kind);
    if (operations.length > 0) {
      const selected = selectedEntry === null ? -1 : jtag.operationOf[selectedEntry]!;
      content.append(
        el("h3", { text: `Slowest operations${kind === null ? "" : `, ${spendingName(kind).toLowerCase()}`}` }),
        table(
          "Slowest operations",
          ["Operation", "Transfers", "Total time"],
          operations.slice(0, SLOWEST).map((n) => {
            const o = jtag.operations[n]!;
            const button = el("button", {
              type: "button",
              "data-key": n,
              title: operationTooltip(o),
              text: o.title,
              onclick: () => selectEntry(store, o.firstEntry),
            });
            return row(swatch(o.category), button, [String(o.transfers), formatShort(operationNs(o))], n === selected);
          }),
        ),
      );
      if (operations.length > SLOWEST) content.append(el("p", { text: `${operations.length - SLOWEST} faster ones are not listed.` }));
    }
    if (focused !== null) content.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus({ preventScroll: true });
    pane.body.scrollTop = scrollTop;
  }

  store.select(["debugCapture"], () => {
    kind = null;
    render();
    pane.body.scrollTop = 0;
  });
  store.select(["selectedEntry"], render);
  return { pane };
}
