/** Inspector of the USB/JTAG workspace. It shows the operation, the JTAG content, every field and byte of the selected entry, or the session. */

import { isControl, KIND, type DebugCapture, type JtagTrace } from "../../../../src/debug-transport/index.js";
import { clear, el } from "../../../trace-ui-toolkit/ui/dom.js";
import { Pane } from "../../../trace-ui-toolkit/ui/pane.js";
import type { PaneContext, PaneHandle } from "../types.js";
import { accessesOf, accessToRow, operationFields } from "./accesses.js";
import { entryFields, hexLines, hiddenBytes, payloadNote, sessionFields, type Field } from "./details.js";
import { isOut } from "./rows.js";

/** Accesses shown at once. A full OUT holds a few hundred. */
const MAX_ACCESSES = 500;

export function createTransportInspectorPane(ctx: PaneContext): PaneHandle {
  const pane = new Pane({ id: "transport-inspector", title: "Inspector", collapsible: false });
  const { store } = ctx;
  pane.body.classList.add("tr-inspector");
  pane.body.tabIndex = 0;
  pane.body.setAttribute("role", "region");
  pane.body.setAttribute("aria-label", "Inspector");

  const heading = (text: string): HTMLElement => el("h3", { text });
  const fieldList = (fields: Field[]): HTMLElement =>
    el("dl", {}, fields.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v })]));

  /** The operation of a transfer and the debug module accesses in it. */
  const decoded = (c: DebugCapture, trace: JtagTrace, index: number): HTMLElement[] => {
    const e = c.entries[index]!;
    if (e.type !== "transfer" || isControl(e)) return [];
    const parts: HTMLElement[] = [];
    const operation = operationFields(c, trace, index);
    if (operation.length > 0) parts.push(heading("Whole operation"), fieldList(operation));

    const accesses = accessesOf(c, trace, index);
    const why = trace.undecoded.get(index);
    parts.push(heading(e.kind === KIND.BULK_OUT ? "Accesses sent" : "Accesses answered"));
    if (why) parts.push(el("p", { text: `Not decoded, because ${why}.` }));
    else if (accesses.length === 0) parts.push(el("p", { text: "None begins or ends here." }));
    if (accesses.length > 0) {
      const cell = (text: string): HTMLElement => el("td", { text });
      parts.push(
        el("table", { "aria-label": "JTAG accesses" }, [
          el("thead", {}, [el("tr", {}, ["Access", "Value", "Answer", "Fields"].map((text) => el("th", { scope: "col", text })))]),
          el("tbody", {}, accesses.slice(0, MAX_ACCESSES).map((a) => {
            const r = accessToRow(a);
            return el("tr", { class: r.failed ? "is-failed" : "" }, [cell(r.name), cell(r.value), cell(r.answer), cell(r.fields)]);
          })),
        ]),
      );
    }
    if (accesses.length > MAX_ACCESSES) parts.push(el("p", { text: `${accesses.length - MAX_ACCESSES} more accesses are not shown.` }));
    return parts;
  };

  const render = (): void => {
    const { debugCapture: c, jtag, selectedEntry } = store.get();
    clear(pane.body);
    pane.body.scrollTop = 0;
    if (!c || !jtag) return;
    if (selectedEntry === null) {
      pane.body.append(heading("Session"), fieldList(sessionFields(c)), el("p", { text: "Select a transfer to see its JTAG content and bytes." }));
      return;
    }
    const e = c.entries[selectedEntry]!;
    if (e.type !== "transfer") {
      pane.body.append(fieldList(entryFields(c, selectedEntry)));
      return;
    }
    pane.body.append(...decoded(c, jtag, selectedEntry));
    pane.body.append(heading(`This transfer, #${e.index + 1}`), fieldList(entryFields(c, selectedEntry)));
    pane.body.append(heading("Bytes"), el("p", { "data-testid": "transport-payload-note", text: payloadNote(c, e) }));

    const accepted = isOut(e) ? e.actual : e.payload.length;
    const dump = el("pre", { class: "tr-hex", "data-testid": "transport-hex" });
    hexLines(e.payload).forEach((line, i) => {
      const split = Math.max(0, Math.min(line.bytes.length, accepted - i * 16));
      dump.append(
        el("span", { class: "tr-hex-offset", text: `${line.offset}  ` }),
        line.bytes.slice(0, split).join(" "),
        el("span", { class: "tr-hex-refused", text: `${split > 0 && split < line.bytes.length ? " " : ""}${line.bytes.slice(split).join(" ")}` }),
        "\n",
      );
    });
    pane.body.append(dump);
    const hidden = hiddenBytes(e.payload);
    if (hidden > 0) pane.body.append(el("p", { text: `${hidden} more bytes are not shown.` }));
  };

  store.select(["debugCapture", "selectedEntry"], render);
  return { pane };
}
