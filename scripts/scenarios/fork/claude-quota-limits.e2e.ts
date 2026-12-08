import { expect } from "e2e";

import { test, WEB } from "../t3.ts";
import {
  fakeDirectory,
  limitCards,
  withProviderInstance,
  writeFakeClaude,
} from "./fake-providers.ts";
import { callMcpTool, startFakeHttp } from "./support.ts";

const INSTANCE = "claude-teamclaude";
const API_KEY = "scenario-teamclaude-key";

// teamclaude reports fractions used. Sonnet's bucket equals the shared weekly, so it gets no row.
const nextResetAt = 1_900_000_000_000;
const quota = (fiveHour: number) => ({
  aggregate: {
    fiveHour: { utilization: fiveHour, nextResetAt },
    weeklyShared: { utilization: 0.2, nextResetAt },
    weeklySonnet: { utilization: 0.2, nextResetAt },
    weeklyFable: { utilization: 0.02, nextResetAt },
  },
});

interface Capabilities {
  readonly providers: ReadonlyArray<{
    readonly providerInstanceId: string;
    readonly usageLimits?: unknown;
  }>;
}

test(
  "Usage shows Claude limits read from a teamclaude quota endpoint",
  WEB,
  async ({ t3, app, browser, screen }) => {
    let fiveHour = 0.5;
    const endpoint = await startFakeHttp((request) =>
      request.url === "/teamclaude/quota" ? { json: quota(fiveHour) } : undefined,
    );
    const directory = fakeDirectory(INSTANCE);
    try {
      await withProviderInstance(
        app.baseUrl,
        INSTANCE,
        {
          driver: "claudeAgent",
          displayName: "Claude via teamclaude",
          enabled: true,
          // Unanswered, Usage asks for it and hides the limits behind the question.
          usageAccess: "denied",
          environment: [{ name: "ANTHROPIC_API_KEY", value: API_KEY, sensitive: true }],
          config: {
            binaryPath: writeFakeClaude(directory),
            homePath: directory,
            usageLimitsUrl: `${endpoint.origin}/teamclaude/quota`,
          },
        },
        async () => {
          await t3.open("/usage");
          await expect
            .poll(() => limitCards(browser, "Claude"), { timeout: 90_000 })
            .toEqual({ Session: "50%", Weekly: "80%", "Weekly · Fable": "98%" });
          await app.screenshot("claude-limits-from-quota-endpoint");
          expect(endpoint.requests.length).toBeGreaterThan(0);
          expect(endpoint.requests.map((request) => request.headers["x-api-key"])).toEqual(
            endpoint.requests.map(() => API_KEY),
          );

          fiveHour = 0.25;
          await screen.getByRole("button", "Refresh limits", { exact: true }).tap();
          await expect
            .poll(() => limitCards(browser, "Claude"), { timeout: 30_000 })
            .toEqual({ Session: "75%", Weekly: "80%", "Weekly · Fable": "98%" });
          await app.screenshot("claude-limits-after-refresh");

          const capabilities = (await callMcpTool(
            app.baseUrl,
            "orchestrator_capabilities",
          )) as Capabilities;
          const claude = capabilities.providers.find(
            (provider) => provider.providerInstanceId === INSTANCE,
          );
          expect(claude?.usageLimits).toMatchObject({
            session: { left: 75 },
            weekly: { left: 80 },
            weeklyFable: { left: 98 },
          });
        },
      );
    } finally {
      await endpoint.close();
    }
  },
);
