/** End-to-end tests for opening OpenOCD USB/JTAG captures. */

import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import type { TransportTimelineIntrospection } from "../../web/ui/panes/transport/timeline-pane.js";
import { gotoEmptyApp, openFixture, settle } from "./helpers.js";

const CAPTURES = "test/fixtures/debug-transport";
const TRACES = "test/fixtures/traces";

/** Give files to the picker behind File > Open Trace. */
async function open(page: Page, ...paths: string[]): Promise<void> {
  await page.locator('input[accept=".svdat,.oujt"]').setInputFiles(paths);
}

const state = (page: Page) => page.evaluate(() => window.__traceViewer!.state());

test("a capture opens in its own workspace", async ({ page }) => {
  await gotoEmptyApp(page);
  await expect(page.getByTestId("workspace-transport")).toBeHidden();
  await open(page, `${CAPTURES}/halt.oujt`);

  await expect(page.getByTestId("workspace-transport")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("workspace-timeline")).toBeHidden();
  await expect(page.getByTestId("timeline-controls")).toBeHidden();
  await expect(page.getByTestId("sb-events")).toContainText("transfers");
  await expect(page.getByTestId("sb-source")).toHaveText("halt.oujt");
  await expect(page.getByTestId("transport-notices")).toContainText("not USB bus or target times");
  const rows = page.getByTestId("transport-body").locator(".ev-row");
  await expect(rows.filter({ hasText: "halt begin" })).toHaveCount(1);

  // Saving and event filters belong to traces.
  await page.getByTestId("menu-file").click();
  await expect(page.getByTestId("menu-save")).toBeDisabled();
  await page.getByTestId("menu-clear").click();
  await expect(page.getByTestId("sb-events")).toHaveText("No trace loaded");
  await expect(page.getByTestId("workspace-timeline")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("workspace-transport")).toBeHidden();
});

test("the list is operated with the keyboard", async ({ page }) => {
  await openFixture(page, "usb-halt");
  await page.getByTestId("transport-scroll").focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  expect((await state(page)).selectedEntry).toBe(1);
  await page.keyboard.press("End");
  const last = (await state(page)).selectedEntry!;
  await page.keyboard.press("ArrowDown");
  expect((await state(page)).selectedEntry).toBe(last);
  await expect(page.locator(`[data-row="${last}"]`)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  expect((await state(page)).selectedEntry).toBeNull();
});

test("the list names JTAG operations and marks all transfers of the selected one", async ({ page }) => {
  await openFixture(page, "usb-halt");
  await expect(page.locator('[data-row="1"] .tr-jtag')).toHaveText("read the hart status → running");
  await page.locator('[data-row="6"]').click();
  await expect(page.locator('[data-row="6"] .tr-jtag')).toHaveText("halt the hart → halted");
  await expect(page.locator(".is-operation")).toHaveCount(8);
});

test("a transfer picked on the timeline shows its bytes", async ({ page }) => {
  await openFixture(page, "usb-failed-in");
  const inspector = page.locator('[data-pane="transport-inspector"]');
  await expect(inspector).toContainText("base_speed_khz");

  const { index, x, y } = await page.evaluate(() => {
    const index = 0;
    const pane = window.__traceViewer!.panes["transport-timeline"]!() as TransportTimelineIntrospection;
    return { index, ...pane.barAt("USB out", index) };
  });
  await page.locator('[data-pane="transport-timeline"] canvas').click({ position: { x, y } });
  expect((await state(page)).selectedEntry).toBe(index);
  await expect(inspector).toContainText("This transfer, #1");
  await expect(inspector).toContainText("Gap after");
  await expect(inspector.getByRole("table", { name: "JTAG accesses" })).toContainText("read dmstatus");
  await expect(page.getByTestId("transport-hex")).toContainText("0000  ");
  await expect(page.locator(`[data-row="${index}"]`)).toHaveAttribute("aria-selected", "true");

  await page.locator('[data-row="1"]').click();
  await expect(inspector).toContainText("Not decoded, because an IN failed.");
});

test("an operation picked on the timeline selects its transfers", async ({ page }) => {
  await openFixture(page, "usb-halt");
  const position = await page.evaluate(() => {
    const pane = window.__traceViewer!.panes["transport-timeline"]!() as TransportTimelineIntrospection;
    return pane.barAt("Operations", 5);
  });
  await page.locator('[data-pane="transport-timeline"] canvas').click({ position });
  expect((await state(page)).selectedEntry).toBe(5);
  await expect(page.locator(".is-operation")).toHaveCount(8);
});

test("picking an operation keeps the scroll position of the cost table", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 750 });
  await openFixture(page, "usb-flash-probe");
  const operation = page.getByRole("table", { name: "Slowest operations" }).getByRole("button").first();
  const top = (): Promise<number> => page.locator('[data-pane="transport-costs"] .tr-costs').evaluate((body) => body.scrollTop);
  await operation.scrollIntoViewIfNeeded();
  const before = await top();
  expect(before).toBeGreaterThan(0);
  await operation.click();
  expect((await state(page)).selectedEntry).not.toBeNull();
  expect(await top()).toBe(before);
});

test("the cost table divides the time and leads to the slowest operation", async ({ page }) => {
  await openFixture(page, "usb-halt");
  const parts = page.getByRole("table", { name: "Host time by kind of operation" }).locator("tbody tr");
  await expect(parts).toHaveCount(4);
  await expect(parts.first()).toContainText("Halt, resume and reset");

  const operations = page.getByRole("table", { name: "Slowest operations" }).locator("tbody tr");
  await expect(operations).toHaveCount(2);
  await parts.getByRole("button", { name: "Hart status" }).click();
  await expect(operations).toHaveCount(1);
  await expect(parts.getByRole("button", { name: "Hart status" })).toBeFocused();
  await operations.getByRole("button").click();
  expect((await state(page)).selectedEntry).toBe(1);

  await page.getByTestId("transport-scope").selectOption("halt begin → halt end");
  await expect(parts.first()).toContainText("Halt, resume and reset");
  // The visible window starts out as the whole capture, and follows the zoom.
  await page.getByTestId("transport-scope").selectOption("Visible time");
  const total = parts.last();
  const before = await total.textContent();
  await page.getByTestId("transport-scroll").focus();
  await page.keyboard.press("+");
  await expect(total).not.toHaveText(before!);
});

test("zoom keys act on the capture and the selection stays in view", async ({ page }) => {
  await openFixture(page, "usb-halt");
  await page.getByTestId("transport-scroll").focus();
  await page.keyboard.press("Home");
  for (let i = 0; i < 6; i++) await page.keyboard.press("+");
  const zoomed = (await state(page)).view;
  await page.getByRole("button", { name: "Zoom out" }).click();
  expect((await state(page)).view.t1).toBeGreaterThan(zoomed.t1);
  await page.getByTestId("transport-scroll").focus();
  await page.keyboard.press("+");
  await page.keyboard.press("End");
  await settle(page);
  const { view, domain } = await state(page);
  expect(zoomed.t1).toBeLessThan(domain.end);
  expect(view.t0).toBeGreaterThan(zoomed.t0);
  await page.keyboard.press("0");
  expect((await state(page)).view.t1).toBeCloseTo(domain.end, 9);
});

test("a trace and a capture replace each other", async ({ page }) => {
  await gotoEmptyApp(page);
  await open(page, `${TRACES}/unicore.svdat`);
  await expect(page.getByTestId("sb-events")).toContainText("events");
  const { eventCount } = await state(page);

  await open(page, `${CAPTURES}/halt.oujt`);
  await expect(page.getByTestId("sb-events")).toContainText("transfers");
  expect(await state(page)).toMatchObject({ eventCount: 0, workspace: "transport", loadError: null });

  await open(page, `${TRACES}/unicore.svdat`);
  await expect(page.getByTestId("sb-events")).toContainText("events");
  expect(await state(page)).toMatchObject({ eventCount, transferCount: null, workspace: "timeline" });
});

test("a refused file keeps the open capture", async ({ page }) => {
  await openFixture(page, "usb-halt");
  const { transferCount } = await state(page);

  await open(page, `${CAPTURES}/newer-major.oujt`);
  await expect(page.getByTestId("sb-error")).toContainText("format version 1.0");
  await open(page, `${CAPTURES}/failed-in.oujt`, `${TRACES}/unicore.svdat`);
  await expect(page.getByTestId("sb-error")).toContainText("on its own");
  await page.locator('input[accept=".elf"]').setInputFiles(`${TRACES}/unicore.elf`);
  await expect(page.getByTestId("sb-error")).toContainText("does not use an ELF file");
  expect(await state(page)).toMatchObject({ transferCount, elf: null, workspace: "transport" });
});

test("a cut capture shows its whole records and says so", async ({ page }) => {
  await openFixture(page, "usb-truncated");
  await expect(page.getByTestId("transport-notices")).toContainText("Incomplete capture");
  await expect(page.getByTestId("transport-body").locator(".ev-row").first()).toBeVisible();

  await openFixture(page, "usb-overflow");
  await expect(page.getByTestId("transport-notices")).toContainText("3 records were lost");
});

test("a capture is recognized by its content", async ({ page }) => {
  await gotoEmptyApp(page);
  const buffer = readFileSync(`${CAPTURES}/halt.oujt`);
  await page
    .locator('input[accept=".svdat,.oujt"]')
    .setInputFiles({ name: "renamed.svdat", mimeType: "application/octet-stream", buffer });
  await expect(page.getByTestId("workspace-transport")).toBeVisible();
});
