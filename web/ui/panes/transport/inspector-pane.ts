/** Inspector of the USB/JTAG workspace. It shows every field and byte of the selected entry, or the session. */

import { clear, el } from "../../../trace-ui-toolkit/ui/dom.js";
import { Pane } from "../../../trace-ui-toolkit/ui/pane.js";
import type { PaneContext, PaneHandle } from "../types.js";
import { entryFields, hexLines, hiddenBytes, payloadNote, sessionFields, type Field } from "./details.js";
import { isOut } from "./rows.js";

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

  const render = (): void => {
    const { debugCapture: c, selectedEntry } = store.get();
    clear(pane.body);
    pane.body.scrollTop = 0;
    if (!c) return;
    if (selectedEntry === null) {
      pane.body.append(heading("Session"), fieldList(sessionFields(c)), el("p", { text: "Select a transfer to see its bytes." }));
      return;
    }
    const e = c.entries[selectedEntry]!;
    if (e.type !== "transfer") {
      pane.body.append(fieldList(entryFields(c, selectedEntry)));
      return;
    }
    pane.body.append(heading(`Transfer ${e.index + 1}`), fieldList(entryFields(c, selectedEntry)));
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
