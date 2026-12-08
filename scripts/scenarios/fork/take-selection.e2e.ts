/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "../t3.ts";
import { waitForConfig } from "./support.ts";

const SENTENCE = "I added clamp next to sum and the tests pass.";

test(
  "Take puts the selected answer text into the composer as plain text at the caret",
  WEB,
  async ({ t3, app, browser, screen }) => {
    // The replay agent advertises its recordings once its first probe has finished.
    await waitForConfig(app.baseUrl, (config) =>
      config.providers
        .find((provider) => provider.instanceId === "devReplay")
        ?.models.some((model) => model.slug === "showcase")
        ? true
        : undefined,
    );
    const project = await t3.project("demo");
    const thread = await t3.thread({
      project,
      title: "Take selection",
      messages: ["Show me"],
      model: "showcase",
    });
    await t3.open(thread);

    // The answer shows `clamp` and `sum` as inline code; the plain text has no backticks.
    await screen.getByText("and the tests pass", { exact: false }).waitFor();

    const composer = screen.getByRole("textbox");
    await composer.pressSequentially("right");
    await expect(composer).toHaveText("right");
    await composer.press("Home");
    await composer.pressSequentially("left");
    await expect(composer).toHaveText("leftright");

    // A real drag across the sentence; a programmatic range would not raise the toolbar.
    const drag = await browser.evaluate(() => {
      const paragraph = [...document.querySelectorAll("p")].find((element) =>
        element.textContent?.includes("and the tests pass"),
      );
      if (!paragraph) return null;
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const rects = range.getClientRects();
      const first = rects[0]!;
      const last = rects[rects.length - 1]!;
      return {
        fromX: first.left + 1,
        fromY: first.top + first.height / 2,
        toX: last.right - 1,
        toY: last.top + last.height / 2,
      };
    });
    expect(drag).not.toBeNull();
    await browser.mouse.move(drag!.fromX, drag!.fromY);
    await browser.mouse.down();
    await browser.mouse.move((drag!.fromX + drag!.toX) / 2, drag!.toY);
    await browser.mouse.move(drag!.toX, drag!.toY);
    await browser.mouse.up();

    const take = screen.getByRole("button", "Take selection into composer as plain text");
    await expect(take).toBeVisible();
    await app.screenshot("take-toolbar");
    await take.tap();

    await expect(composer).toHaveText(`left ${SENTENCE} right`);
    expect(await composer.textContent()).not.toContain("`");
    await app.screenshot("taken-into-composer");
  },
);
