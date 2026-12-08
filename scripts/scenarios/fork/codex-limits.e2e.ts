import { expect } from "e2e";

import { test, WEB } from "../t3.ts";
import {
  fakeDirectory,
  limitCards,
  withProviderInstance,
  writeFakeCodex,
} from "./fake-providers.ts";
import { callMcpTool, startFakeHttp, waitForConfig } from "./support.ts";

const BALANCER = "codex-lb-scenario";
const PROXY = "codex-proxy-scenario";
const OTHER_ORIGIN = "codex-other-origin-scenario";
const API_KEY = "scenario-codex-lb-key";

// codex-lb's /v1/usage: credits used of a maximum, and the percent its pool accounts have left.
const balancerUsage = (weeklyCredits: number) => ({
  limits: [
    {
      limit_type: "credits",
      limit_window: "7d",
      max_value: 1000,
      current_value: weeklyCredits,
      model_filter: null,
      reset_at: "2030-01-07T00:00:00Z",
      source: "aggregate",
    },
  ],
  upstream_limits: [
    {
      limit_type: "credits",
      limit_window: "5h",
      max_value: 200,
      current_value: 50,
      reset_at: "2030-01-01T05:00:00Z",
      source: "aggregate",
    },
  ],
  account_pool_usage: { primary: 40, secondary: 66 },
});

const chatGptLogin = {
  account: { type: "chatgpt", email: "scenario@example.invalid", planType: "pro" },
  requiresOpenaiAuth: true,
};

// A proxy that serves both the model requests and the ChatGPT backend reads Codex makes.
const proxyRouting = (usageOrigin: string) => ({
  model_provider: "hub",
  model_providers: { hub: { base_url: "https://hub.example.invalid/v1" } },
  chatgpt_base_url: `${usageOrigin}/backend-api`,
});

const nativeRateLimits = {
  rateLimits: {
    limitId: "codex",
    planType: "pro",
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_900_000_000 },
    secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: 1_900_500_000 },
  },
  rateLimitsByLimitId: null,
  rateLimitResetCredits: null,
  accountId: null,
};

interface Capabilities {
  readonly providers: ReadonlyArray<{
    readonly providerInstanceId: string;
    readonly usageLimits?: unknown;
  }>;
}

test(
  "Usage shows Codex limits from a codex-lb balancer and from a proxy that answers usage reads",
  WEB,
  async ({ t3, app, browser, screen }) => {
    let weeklyCredits = 750;
    const balancer = await startFakeHttp((request) =>
      request.url === "/v1/usage" ? { json: balancerUsage(weeklyCredits) } : undefined,
    );
    try {
      const directory = fakeDirectory(BALANCER);
      await withProviderInstance(
        app.baseUrl,
        BALANCER,
        {
          driver: "codex",
          displayName: "Codex via codex-lb",
          enabled: true,
          // Unanswered, Usage asks for it and hides the limits behind the question.
          usageAccess: "denied",
          environment: [{ name: "CLB_KEY", value: API_KEY, sensitive: true }],
          config: {
            binaryPath: writeFakeCodex(directory, {
              account: { account: { type: "apiKey" }, requiresOpenaiAuth: false },
              config: {
                model_provider: "clb",
                model_providers: {
                  clb: { base_url: `${balancer.origin}/backend-api/codex`, env_key: "CLB_KEY" },
                },
              },
            }),
            homePath: directory,
            usageLimitsUrl: `${balancer.origin}/v1/usage`,
          },
        },
        async () => {
          await t3.open("/usage");
          await expect
            .poll(() => limitCards(browser, "Codex"), { timeout: 90_000 })
            .toEqual({
              "Weekly credits": "25%",
              "Session credits": "75%",
              "Session · pool accounts": "40%",
              "Weekly · pool accounts": "66%",
            });
          await app.screenshot("codex-lb-limits");
          expect(balancer.requests.length).toBeGreaterThan(0);
          expect(balancer.requests.map((request) => request.headers.authorization)).toEqual(
            balancer.requests.map(() => `Bearer ${API_KEY}`),
          );

          weeklyCredits = 500;
          await screen.getByRole("button", "Refresh limits", { exact: true }).tap();
          await expect
            .poll(() => limitCards(browser, "Codex"), { timeout: 30_000 })
            .toMatchObject({ "Weekly credits": "50%" });

          const capabilities = (await callMcpTool(
            app.baseUrl,
            "orchestrator_capabilities",
          )) as Capabilities;
          const codex = capabilities.providers.find(
            (provider) => provider.providerInstanceId === BALANCER,
          );
          expect(codex?.usageLimits).toMatchObject({ session: { left: 40 }, weekly: { left: 50 } });
        },
      );
    } finally {
      await balancer.close();
    }

    const proxyHome = fakeDirectory(PROXY);
    await withProviderInstance(
      app.baseUrl,
      PROXY,
      {
        driver: "codex",
        displayName: "Codex via proxy",
        enabled: true,
        usageAccess: "denied",
        config: {
          binaryPath: writeFakeCodex(proxyHome, {
            account: chatGptLogin,
            config: proxyRouting("https://hub.example.invalid"),
            rateLimits: nativeRateLimits,
          }),
          homePath: proxyHome,
        },
      },
      async () => {
        await expect
          .poll(() => limitCards(browser, "Codex"), { timeout: 60_000 })
          .toEqual({ Session: "58%", Weekly: "90%" });
        await app.screenshot("codex-proxy-limits");
      },
    );

    // Usage read from another origin than the model traffic does not tell this provider's quota.
    const otherHome = fakeDirectory(OTHER_ORIGIN);
    await withProviderInstance(
      app.baseUrl,
      OTHER_ORIGIN,
      {
        driver: "codex",
        displayName: "Codex via split proxy",
        enabled: true,
        usageAccess: "denied",
        config: {
          binaryPath: writeFakeCodex(otherHome, {
            account: chatGptLogin,
            config: proxyRouting("https://usage.example.invalid"),
            rateLimits: nativeRateLimits,
          }),
          homePath: otherHome,
        },
      },
      async () => {
        await waitForConfig(app.baseUrl, (config) =>
          config.providers.find(
            (provider) =>
              provider.instanceId === OTHER_ORIGIN &&
              provider.version === "0.0.0" &&
              provider.usageLimits?.unavailable?.reason === "unsupported",
          ),
        );
        await expect.poll(() => limitCards(browser, "Codex")).toEqual({});
      },
    );
  },
);
