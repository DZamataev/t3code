import { expect } from "e2e";

import { T3_HOME } from "../../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "../second-server.ts";
import { environmentId, runPromise, test, WEB } from "../t3.ts";
import { setHubSource, startFakeHub } from "./fake-hub.ts";

const SOURCE = "scenarioHub";
const PREFERENCES_KEY = "t3code:usage-page-preferences:v1";

test(
  "Usage keeps its environment filter, and the sidebar card previews limits left",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("demo");
    // One Antigravity account per environment, so each environment's share of a pool shows.
    const here = await startFakeHub({
      email: "alpha@example.com",
      summary: { geminiWeekly: 0.8, sharedWeekly: 0.5 },
    });
    const there = await startFakeHub({
      email: "beta@example.org",
      summary: { geminiWeekly: 0.4, sharedWeekly: 0.5 },
    });
    const server = startSecondServer(app.baseUrl ?? "");
    let secondOrigin: string | undefined;
    const savePreferences = (preferences: object) =>
      browser.evaluate(
        ({ key, value }) => {
          localStorage.setItem(key, value);
          return null;
        },
        { key: PREFERENCES_KEY, value: JSON.stringify(preferences) },
      );
    try {
      const { host, token } = await server.ready;
      secondOrigin = host;
      const secondId = await runPromise(environmentId(host));
      await setHubSource(T3_HOME, app.baseUrl, SOURCE, { label: "Here hub", origin: here.origin });
      await setHubSource(SECOND_HOME, host, SOURCE, { label: "There hub", origin: there.origin });

      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog", "Add Environment");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await expect(screen.getByRole("dialog", "Backend added")).toBeVisible({ timeout: 60_000 });

      // Hovering the sidebar's Usage button previews the pooled limits of both environments.
      await app.open("/");
      const usageButton = screen.getByRole("button", "Usage");
      await usageButton.hover();
      const card = browser.locator('[data-slot="preview-card-popup"]');
      await expect(card.getByText("Limits left")).toBeVisible();
      await expect(card).toContainText(/Gemini · Weekly\s*60%/, { timeout: 60_000 });
      await expect(card).toContainText(/Claude & GPT \(shared\) · Weekly\s*50%/);

      // The card's own refresh reads the paced quota at once and updates in place.
      const reads = here.summaryReads();
      here.answer({ geminiWeekly: 0.3, sharedWeekly: 0.5 });
      await card.getByRole("button", "Refresh limits").tap();
      await expect(card).toContainText(/Gemini · Weekly\s*35%/);
      await expect(card.getByText("Limits left")).toBeVisible();
      expect(here.summaryReads()).toBe(reads + 1);
      await app.screenshot("hover-card-refreshed");

      // Hiding the second environment drops its account from the pool.
      await usageButton.tap();
      const usage = screen.getByRole("dialog", "Usage");
      const theirSegment = usage.getByRole("button", /^BE: 40% left/);
      await expect(usage).toContainText(/Gemini · Weekly\s*35%\s*left/);
      await expect(theirSegment).toHaveCount(1);
      await usage.getByRole("button", "All environments").tap();
      const environments = screen.getByRole("menuitemcheckbox", "Scenario");
      await expect(environments).toHaveCount(2);
      const hidden = () =>
        browser.evaluate(
          (key) => JSON.parse(localStorage.getItem(key) ?? "{}").hiddenEnvironments ?? [],
          PREFERENCES_KEY,
        );
      // Both environments are labelled Scenario and listed in no fixed order, so the saved
      // preference tells which one a row is; a wrong guess is checked again.
      for (const row of [0, 1]) {
        await environments.nth(row).tap();
        await expect.poll(hidden).toHaveLength(1);
        if ((await hidden())[0] === secondId) break;
        await environments.nth(row).tap();
        await expect.poll(hidden).toHaveLength(0);
      }
      await browser.keyboard.press("Escape");
      expect(await hidden()).toEqual([secondId]);
      await expect(usage).toContainText(/Gemini · Weekly\s*30%\s*left/);
      await expect(theirSegment).toHaveCount(0);

      // Closing and opening Usage again keeps the filter.
      await usage.getByRole("button", "Close").tap();
      await expect(usage).toBeHidden();
      await usageButton.tap();
      await expect(usage.getByRole("button", "Scenario")).toBeVisible();
      await expect(usage).toContainText(/Gemini · Weekly\s*30%\s*left/);
      await expect(theirSegment).toHaveCount(0);

      // So does a full reload.
      await app.open("/usage");
      await expect(usage.getByRole("button", "Scenario")).toBeVisible();
      await expect(usage).toContainText(/Gemini · Weekly\s*30%\s*left/);
      await expect(theirSegment).toHaveCount(0);
      await app.screenshot("usage-filter-after-reload");

      // The sidebar card follows the saved filter: one environment, then no Antigravity at all.
      await app.open("/");
      await usageButton.hover();
      await expect(card).toContainText(/Gemini · Weekly\s*30%/, { timeout: 30_000 });
      await savePreferences({
        metric: "limits",
        windowDays: 30,
        hiddenProviders: ["antigravity"],
      });
      await app.open("/");
      await usageButton.hover();
      await expect(card.getByText("No provider reports subscription limits.")).toBeVisible();
      await app.screenshot("hover-card-provider-hidden");

      // A saved filter naming only an unknown environment shows every environment.
      await savePreferences({
        metric: "limits",
        windowDays: 30,
        hiddenEnvironments: ["environment-that-is-gone"],
      });
      await app.open("/usage");
      await expect(usage.getByRole("button", "All environments")).toBeVisible();
      await expect(usage).toContainText(/Gemini · Weekly\s*35%\s*left/, { timeout: 30_000 });
      await expect(theirSegment).toHaveCount(1);
    } finally {
      await browser
        .evaluate((key) => {
          localStorage.removeItem(key);
          return null;
        }, PREFERENCES_KEY)
        .catch(() => undefined);
      await setHubSource(T3_HOME, app.baseUrl, SOURCE, null);
      if (secondOrigin !== undefined) {
        await setHubSource(SECOND_HOME, secondOrigin, SOURCE, null).catch(() => undefined);
      }
      await server.stop();
      await here.close();
      await there.close();
    }
  },
);
