/** End-to-end tests for opening OpenOCD USB/JTAG captures. */

import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { gotoEmptyApp, openFixture } from "./helpers.js";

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
