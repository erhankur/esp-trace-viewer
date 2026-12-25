/**
 * USB/JTAG workspace, shown while an OpenOCD transport capture is open. It holds the host timeline above the transfer list, the cost table and the inspector.
 *
 * A notice bar says what the times mean and what the capture lacks, so that a cut or lossy recording never looks whole.
 */

import { captureNotices } from "../../../core/open-capture.js";
import { clear, el } from "../../../trace-ui-toolkit/ui/dom.js";
import { split } from "../../../trace-ui-toolkit/ui/splitter.js";
import type { PaneContext, PaneHandle } from "../types.js";
import { createTransportCostsPane } from "./costs-pane.js";
import { createTransportInspectorPane } from "./inspector-pane.js";
import { createTransportListPane } from "./list-pane.js";
import { createTransportTimelinePane } from "./timeline-pane.js";

const HOST_TIME = "Times are host times around each libusb call, not USB bus or target times.";

export interface TransportWorkspace {
  el: HTMLElement;
  panes: PaneHandle[];
}

export function createTransportWorkspace(ctx: PaneContext): TransportWorkspace {
  const timeline = createTransportTimelinePane(ctx);
  const list = createTransportListPane(ctx);
  const costs = createTransportCostsPane(ctx);
  const inspector = createTransportInspectorPane(ctx);
  const notices = el("div", { class: "transport-notices", "data-testid": "transport-notices", role: "status" });

  ctx.store.select(["debugCapture"], ({ debugCapture }) => {
    clear(notices);
    if (!debugCapture) return;
    for (const n of captureNotices(debugCapture)) {
      notices.append(el("span", { class: n.incomplete ? "transport-notice is-incomplete" : "transport-notice", text: n.text }));
    }
    notices.append(el("span", { class: "transport-notice", text: HOST_TIME }));
  });

  const side = split({
    orientation: "column",
    id: "transport-costs",
    a: costs.pane.el,
    b: inspector.pane.el,
    defaultFraction: 0.5,
    label: "Resize the cost table",
  });
  const lower = split({
    orientation: "row",
    id: "transport-inspector",
    a: list.pane.el,
    b: side.el,
    defaultFraction: 0.68,
    label: "Resize the inspector",
  });
  return {
    el: el("div", { class: "workspace workspace-transport" }, [notices, timeline.pane.el, lower.el]),
    panes: [timeline, list, costs, inspector],
  };
}
