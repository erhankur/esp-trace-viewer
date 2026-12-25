/**
 * USB/JTAG workspace, shown while an OpenOCD transport capture is open.
 *
 * A notice bar says what the times mean and what the capture lacks, so that a cut or lossy recording never looks whole.
 */

import { captureNotices } from "../../../core/open-capture.js";
import { clear, el } from "../../../trace-ui-toolkit/ui/dom.js";
import type { PaneContext, PaneHandle } from "../types.js";
import { createTransportListPane } from "./list-pane.js";

const HOST_TIME = "Times are host times around each libusb call, not USB bus or target times.";

export interface TransportWorkspace {
  el: HTMLElement;
  panes: PaneHandle[];
}

export function createTransportWorkspace(ctx: PaneContext): TransportWorkspace {
  const list = createTransportListPane(ctx);
  const notices = el("div", { class: "transport-notices", "data-testid": "transport-notices", role: "status" });

  ctx.store.select(["debugCapture"], ({ debugCapture }) => {
    clear(notices);
    if (!debugCapture) return;
    for (const n of captureNotices(debugCapture)) {
      notices.append(el("span", { class: n.incomplete ? "transport-notice is-incomplete" : "transport-notice", text: n.text }));
    }
    notices.append(el("span", { class: "transport-notice", text: HOST_TIME }));
  });

  return {
    el: el("div", { class: "workspace workspace-transport" }, [notices, list.pane.el]),
    panes: [list],
  };
}
