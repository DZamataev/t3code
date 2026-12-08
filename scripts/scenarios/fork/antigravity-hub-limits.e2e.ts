import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";

import { T3_HOME } from "../../e2e.config.ts";
import { test, WEB } from "../t3.ts";
import { HUB_MANAGEMENT_KEY, setHubSource, startFakeHub } from "./fake-hub.ts";
import { callMcpTool, waitForConfig, withRpc } from "./support.ts";

const SOURCE = "scenarioHub";
const INSTANCE = ProviderInstanceId.make("antigravityHubKey");

interface Capabilities {
  readonly providers: ReadonlyArray<{
    readonly providerInstanceId: string;
    readonly usageLimits?: {
      readonly session?: { readonly left: number };
      readonly weekly?: { readonly left: number };
    };
  }>;
}

const instanceLimits = async (baseUrl: string | undefined) =>
  ((await callMcpTool(baseUrl, "orchestrator_capabilities")) as Capabilities).providers.find(
    (provider) => provider.providerInstanceId === INSTANCE,
  )?.usageLimits;

test(
  "Antigravity hub limits are read on pace, again by hand, and keep the last reading",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("demo");
    // A fresh port per run: the server keeps paced readings per hub URL as long as it lives.
    const hub = await startFakeHub({
      email: "g@example.com",
      summary: { geminiWeekly: 0.75, sharedWeekly: 0.4 },
    });
    let instanceAdded = false;
    try {
      await setHubSource(T3_HOME, app.baseUrl, SOURCE, {
        label: "Scenario hub",
        origin: hub.origin,
      });
      await expect.poll(hub.summaryReads, { timeout: 30_000 }).toBe(1);
      const listings = () =>
        hub.managementRequests().filter((request) => request.url === "/v0/management/auth-files")
          .length;
      expect(
        new Set(hub.managementRequests().map((request) => request.headers.authorization)),
      ).toEqual(new Set([`Bearer ${HUB_MANAGEMENT_KEY}`]));

      await t3.open("/usage");
      const usage = screen.getByRole("dialog", "Usage");
      await expect(usage).toContainText(/Gemini · Weekly\s*75%\s*left/, { timeout: 90_000 });
      await expect(usage).toContainText(/Claude & GPT \(shared\) · Weekly\s*40%\s*left/);
      await app.screenshot("hub-limits-first-read");

      // An automatic refresh lists the hub again but leaves the paced quota alone.
      const listed = listings();
      await withRpc(app.baseUrl, (client) =>
        client["server.refreshProviders"]({ limitsOnly: true }),
      );
      expect(listings()).toBeGreaterThan(listed);
      expect(hub.summaryReads()).toBe(1);

      hub.answer({ geminiWeekly: 0.5, gemini5h: 0.9, sharedWeekly: 0.2 });
      const refresh = usage.getByRole("button", "Refresh limits");
      await refresh.tap();
      await expect(usage).toContainText(/Gemini · Weekly\s*50%\s*left/);
      await expect(usage).toContainText(/Gemini · 5-hour\s*90%\s*left/);
      expect(hub.summaryReads()).toBe(2);

      hub.answer({ refusedWith: 503 });
      await refresh.tap();
      await expect(usage).toContainText(
        "Scenario hub · g@example.com: Showing the last reading. The provider refused the hub request (HTTP 503).",
      );
      await expect(usage).toContainText(/Gemini · Weekly\s*50%\s*left/);
      await app.screenshot("hub-read-refused");

      hub.answer({ sharedWeekly: 0.2 });
      await refresh.tap();
      await expect(usage).toContainText(
        "Scenario hub: The quota summary does not include the Gemini quota.",
      );
      await expect(usage).toContainText(/Gemini · Weekly\s*50%\s*left\s*Outdated · Checked/);
      await app.screenshot("gemini-left-out");

      // An API-key instance whose requests go to the hub reports the hub's Gemini quota. It goes
      // last: a new instance makes the Usage page ask for usage access first.
      hub.answer({ geminiWeekly: 0.5, gemini5h: 0.9, sharedWeekly: 0.2 });
      await withRpc(app.baseUrl, (client) =>
        client["server.refreshProviders"]({ limitsOnly: true, force: true }),
      );
      const agy = writeFakeCli({
        directory: `${T3_HOME}/fork-antigravity-bin`,
        name: "agy",
        source: "process.exit(1);",
      });
      instanceAdded = true;
      await withRpc(app.baseUrl, (client) =>
        client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: INSTANCE,
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "Antigravity hub key",
              enabled: true,
              environment: [
                { name: "GOOGLE_GEMINI_BASE_URL", value: hub.origin, sensitive: false },
              ],
              config: { authMethod: "gemini-api-key", apiKey: "scenario-api-key", binaryPath: agy },
            },
          },
        }),
      );
      await waitForConfig(app.baseUrl, (config) =>
        config.providers.find(
          (provider) => provider.instanceId === INSTANCE && provider.auth.endpoint === hub.origin,
        ),
      );
      // Gemini only: the shared Claude & GPT quota (20% left) would be the lowest weekly.
      await expect
        .poll(() => instanceLimits(app.baseUrl), { timeout: 30_000 })
        .toMatchObject({ weekly: { left: 50 }, session: { left: 90 } });
    } finally {
      if (instanceAdded) {
        await withRpc(app.baseUrl, (client) =>
          client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: { operation: "remove", instanceId: INSTANCE },
          }),
        );
      }
      await setHubSource(T3_HOME, app.baseUrl, SOURCE, null);
      await hub.close();
    }
  },
);
