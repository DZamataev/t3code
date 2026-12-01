import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import type { UsageLimitSourceAccount } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { makeCliproxyApi } from "./cliproxyApi.ts";

const config = {
  kind: "cliproxy",
  url: "http://hub.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;
const accounts = [
  {
    id: "first.json",
    auth_index: "a",
    provider: "codex",
    email: "first@example.com",
    id_token: { chatgpt_account_id: "account-a" },
  },
  {
    id: "second.json",
    auth_index: "b",
    provider: "codex",
    email: "second@example.com",
    id_token: { chatgpt_account_id: "account-b" },
  },
];
const credit = (id: string, expires_at = "2099-01-01T00:00:00Z") => ({
  id,
  expires_at,
  status: "available",
  reset_type: "codex_rate_limits",
});
const RequestBody = Schema.Struct({
  auth_index: Schema.String,
  method: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  header: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  data: Schema.optional(Schema.String),
});
type RequestBody = typeof RequestBody.Type;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestBody));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function fixture(
  options: {
    accounts?: Array<{
      id: string;
      auth_index: string;
      provider: string;
      email?: string;
      disabled?: boolean;
      project_id?: string;
      id_token?: { chatgpt_account_id: string; plan_type?: string; chatgpt_plan_type?: string };
    }>;
    upstream?: (request: RequestBody) => { status: number; body: unknown };
    cooldownStatus?: number;
    models?: (name: string) => Response;
  } = {},
) {
  const requests: Array<{ path: string; body?: RequestBody }> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      expect(request.headers.authorization).toBe("Bearer management-secret");
      const path = new URL(request.url).pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequest(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({ path, ...(body ? { body } : {}) });
      if (path.endsWith("/auth-files/models"))
        return HttpClientResponse.fromWeb(
          request,
          options.models?.(new URL(request.url).searchParams.get("name")!) ??
            Response.json({}, { status: 404 }),
        );
      if (path.endsWith("/auth-files"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ files: options.accounts ?? accounts }),
        );
      if (path.endsWith("/reset-quota"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({}, { status: options.cooldownStatus ?? 200 }),
        );
      expect(path).toMatch(/\/v0\/management\/api-call$/);
      expect(body?.header?.Authorization).toBe("Bearer $TOKEN$");
      const upstream = options.upstream?.(body!) ?? {
        status: 200,
        body: body?.url?.endsWith("/consume")
          ? { code: "reset" }
          : body?.url?.endsWith("/rate-limit-reset-credits")
            ? {
                credits: [
                  credit("later", "2099-02-01T00:00:00Z"),
                  credit("first"),
                  credit("expired", "2000-01-01T00:00:00Z"),
                  { ...credit("used"), status: "redeemed" },
                ],
              }
            : {
                plan_type: "pro",
                rate_limit: {
                  secondary_window: {
                    used_percent: 78,
                    reset_at: 4070908800,
                    limit_window_seconds: 604800,
                  },
                },
              },
      };
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ status_code: upstream.status, body: encodeJson(upstream.body) }),
      );
    }),
  );
  return {
    requests,
    api: makeCliproxyApi.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provide(NodeCrypto.layer),
    ),
  };
}

const unreachableHub = (
  fail: (
    request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
  ) => HttpClientError.HttpClientError,
) =>
  makeCliproxyApi.pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.fail(fail(request))),
    ),
    Effect.provide(NodeCrypto.layer),
  );

describe("CLIProxyAPI hub failures", () => {
  it.effect("names the TLS code when the hub's certificate is not trusted", () =>
    Effect.gen(function* () {
      const api = yield* unreachableHub(
        (request) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              // Node's fetch wraps the TLS error, which carries the code, in a generic TypeError.
              cause: new TypeError("fetch failed", {
                cause: Object.assign(new Error("unable to get local issuer certificate"), {
                  code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
                }),
              }),
            }),
          }),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toContain("UNABLE_TO_GET_ISSUER_CERT_LOCALLY");
      expect(error.detail).toContain("NODE_EXTRA_CA_CERTS");
    }),
  );

  // regression: #18168 Limits hub failures name their TLS, HTTP, or timeout cause
  it.effect("ignores a transport code that is not a short Node error code", () =>
    Effect.gen(function* () {
      const api = yield* unreachableHub(
        (request) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: Object.assign(new Error("odd"), { code: "X".repeat(200) }),
            }),
          }),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toBe("The hub management request failed.");
    }),
  );

  it.effect("names the status, not the body, when the hub rejects the request", () =>
    Effect.gen(function* () {
      const test = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "management-secret is wrong" }, { status: 401 }),
          ),
        ),
      );
      const api = yield* makeCliproxyApi.pipe(
        Effect.provideService(HttpClient.HttpClient, test),
        Effect.provide(NodeCrypto.layer),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toContain("401");
      expect(error.detail).not.toContain("management-secret");
    }),
  );
});

describe("CLIProxyAPI built-in management API", () => {
  it.effect(
    "reads both accounts and their earliest unexpired credits without plugin endpoints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        const test = fixture();
        const api = yield* test.api;
        const { accounts: result } = yield* api.readAccounts(config);
        expect(result.map((account) => account.usageLimits.resetCredits)).toEqual([
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
        ]);
        expect(result[0]?.usageLimits.windows).toMatchObject([
          { id: "secondary", usedPercent: 78, kind: "weekly" },
        ]);
        const calls = test.requests.filter((request) => request.body?.url);
        expect(calls.map((request) => request.body?.auth_index).sort()).toEqual([
          "a",
          "a",
          "b",
          "b",
        ]);
        expect(
          calls.find((request) => request.body?.auth_index === "b")?.body?.header?.[
            "Chatgpt-Account-Id"
          ],
        ).toBe("account-b");
      }),
  );

  it.effect("names the models the hub routes to each account, when the hub lists them", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [...accounts, { ...accounts[1]!, id: "third.json", auth_index: "c" }],
        models: (name) =>
          name === "first.json"
            ? Response.json({ models: [{ id: "gpt-5.6-sol" }, { id: " " }] })
            : name === "third.json"
              ? Response.json({ models: [] })
              : Response.json({}, { status: 404 }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result.map((account) => account.models)).toEqual([["gpt-5.6-sol"], undefined, []]);
      expect(result[1]?.usageLimits.windows).toHaveLength(1);
    }),
  );

  it.effect("resolves a missing usage plan from current, then legacy, token plans", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { ...accounts[0]!, id_token: { chatgpt_account_id: "account-a", plan_type: "free" } },
          {
            ...accounts[1]!,
            id_token: {
              chatgpt_account_id: "account-b",
              plan_type: "go",
              chatgpt_plan_type: "plus",
            },
          },
          {
            ...accounts[1]!,
            id: "third.json",
            auth_index: "c",
            id_token: { chatgpt_account_id: "account-c", chatgpt_plan_type: "free" },
          },
        ],
        upstream: (request) => ({
          status: 200,
          body: {
            ...(request.auth_index === "a" ? { plan_type: "plus" } : {}),
            rate_limit: { primary_window: { used_percent: 12 } },
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result.map((account) => [account.plan, account.usageLimits.windows[0]?.kind])).toEqual(
        [
          ["ChatGPT Plus Subscription", "session"],
          ["ChatGPT Go Subscription", "monthly"],
          ["ChatGPT Free Subscription", "monthly"],
        ],
      );
    }),
  );

  it.effect.each([
    "https://tools.test/cliproxy",
    "https://tools.test/cliproxy/",
    "https://tools.test/cliproxy/management.html",
    "https://tools.test/cliproxy/management.html/",
    "https://tools.test/cliproxy/MANAGEMENT.HTML",
    "https://tools.test/cliproxy/management.html?tab=accounts",
    "https://tools.test/cliproxy/management.html#accounts",
    "https://tools.test/cliproxy/management.html/?tab=accounts",
    "https://tools.test/cliproxy/management.html/#accounts",
  ])("keeps the path of a hub served under a prefix: %s", (url) =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) => request.path.startsWith("/cliproxy/v0/management/")),
      ).toBe(true);
    }),
  );

  it.effect("preserves a hub path that only ends with the panel filename", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url: "https://tools.test/team-management.html" });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) =>
          request.path.startsWith("/team-management.html/v0/management/"),
        ),
      ).toBe(true);
    }),
  );

  it.effect("keeps usage when the credits endpoint fails", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.url?.endsWith("rate-limit-reset-credits")
            ? { status: 503, body: { token: "do-not-publish" } }
            : { status: 200, body: { rate_limit: { primary_window: { used_percent: 12 } } } },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(result[0]?.usageLimits.resetCredits).toBeUndefined();
    }),
  );

  it.effect("isolates a failed account and never publishes upstream error bodies", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.auth_index === "a"
            ? { status: 401, body: { token: "do-not-publish" } }
            : {
                status: 200,
                body: request.url?.endsWith("rate-limit-reset-credits")
                  ? { credits: [] }
                  : { rate_limit: { primary_window: { used_percent: 12 } } },
              },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toEqual({
        reason: "probeFailed",
        message: "The provider refused the hub request (HTTP 401).",
      });
      expect(result[1]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(encodeJson(result)).not.toContain("do-not-publish");
    }),
  );

  it.effect("maps Claude scoped windows without a scheduler plugin", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        // The usage endpoint answers 429 to requests without a Claude Code user agent.
        upstream: (request) => ({
          status: request.header?.["User-Agent"]?.startsWith("claude-code/") ? 200 : 429,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
            limits: [
              {
                kind: "weekly_scoped",
                percent: 80,
                resets_at: null,
                scope: { model: { display_name: "Fable" } },
              },
            ],
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["seven_day", 50],
        ["seven_day_fable", 80],
      ]);
    }),
  );

  it.effect.each([
    {
      name: "spend budget",
      budget: {
        spend: {
          enabled: true,
          used: { amount_minor: 4_631, currency: "USD", exponent: 2 },
          limit: { amount_minor: 50_000, currency: "USD", exponent: 2 },
        },
      },
    },
    {
      name: "extra usage",
      budget: {
        extra_usage: {
          is_enabled: true,
          used_credits: 4_631,
          monthly_limit: 50_000,
          utilization: 9,
        },
      },
    },
  ])("keeps Claude monthly spend from $name beside rolling windows", ({ budget }) =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        upstream: () => ({
          status: 200,
          body: { five_hour: { utilization: 10, resets_at: null }, ...budget },
        }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["monthly_spend", expect.closeTo(9.262, 10)],
      ]);
    }),
  );

  it.effect("omits disabled Claude budgets without losing rolling windows", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        upstream: () => ({
          status: 200,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            spend: { enabled: false, used: null, limit: null },
            extra_usage: {
              is_enabled: false,
              used_credits: null,
              monthly_limit: null,
              utilization: null,
            },
          },
        }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(result[0]?.usageLimits.windows.map((window) => window.id)).toEqual(["five_hour"]);
    }),
  );

  it.effect("keeps a Claude account whose window reports no utilization", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        upstream: () => ({
          status: 200,
          body: {
            five_hour: { utilization: null, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
          },
        }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toBeUndefined();
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([["seven_day", 50]]);
    }),
  );

  const antigravitySummary = {
    buckets: [
      {
        bucketId: "gemini-weekly",
        window: "weekly",
        remainingFraction: 0.75,
        resetTime: "2099-01-01T00:00:00Z",
      },
    ],
  };

  it.effect("reads an xAI account as Grok with Grok CLI headers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "xai.json", auth_index: "x", provider: "xai", email: "x@example.com" }],
        upstream: () => ({
          status: 200,
          body: {
            config: {
              creditUsagePercent: 40,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2099-01-01T00:00:00Z" },
            },
          },
        }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ driver: "grok", email: "x@example.com" });
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "subscription", kind: "weekly", usedPercent: 40 },
      ]);
      const call = test.requests.find((request) => request.body?.url)?.body;
      expect(call?.method).toBe("GET");
      expect(call?.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      expect(call?.header).toMatchObject({
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": expect.any(String),
        "User-Agent": expect.stringMatching(/^grok-cli\//),
      });
    }),
  );

  it.effect("reads an Antigravity summary and keys the account by its Google ID", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "antigravity-g@example.com.json",
            auth_index: "g",
            provider: "antigravity",
            email: "g@example.com",
            project_id: "project-7",
          },
        ],
        upstream: (request) => ({
          status: 200,
          body: request.url?.endsWith("/userinfo") ? { id: "google-42" } : antigravitySummary,
        }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account?.driver).toBe("antigravity");
      expect(account?.email).toBeUndefined();
      expect(account?.usageLimits.credentialFingerprint).toBe(
        // sha256("google-account\0google-42"), as a local Antigravity probe reports it.
        "136d4952771fd67a3600053f37492cbd05828712e0b1c89ebab03d4c22ab6554",
      );
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "gemini-weekly", kind: "weekly", usedPercent: 25 },
      ]);
      const summary = test.requests.find((request) => request.body?.method === "POST")?.body;
      expect(summary?.url).toBe(
        "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      );
      expect(summary?.data).toBe(encodeJson({ project: "project-7" }));
      expect(summary).toMatchObject({
        auth_index: "g",
        method: "POST",
        header: {
          Authorization: "Bearer $TOKEN$",
          "Content-Type": "application/json",
          "User-Agent":
            "antigravity/hub/2.24.0 (aidev_client; os_type=linux; arch=x64; cl=963137146)",
        },
      });
      const identityCalls = test.requests.filter((request) =>
        request.body?.url?.endsWith("/userinfo"),
      );
      expect(identityCalls).toHaveLength(1);
      expect(identityCalls[0]?.body).toMatchObject({
        method: "GET",
        url: "https://www.googleapis.com/oauth2/v2/userinfo",
        header: { Authorization: "Bearer $TOKEN$" },
      });
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
    ),
  );

  it.effect("keeps Antigravity limits and listing email when its identity read fails", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "antigravity.json",
            auth_index: "g",
            provider: "antigravity",
            email: "g@example.com",
            project_id: "project-7",
          },
        ],
        upstream: (request) =>
          request.url?.endsWith("/userinfo")
            ? { status: 403, body: { error: "denied" } }
            : {
                status: 200,
                body: antigravitySummary,
              },
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(result).toHaveLength(1);
      const [account] = result;
      expect(account).toMatchObject({ driver: "antigravity", email: "g@example.com" });
      expect(account?.usageLimits.credentialFingerprint).toBeUndefined();
      expect(account?.usageLimits.unavailable).toBeUndefined();
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "gemini-weekly", kind: "weekly", usedPercent: 25 },
      ]);
    }),
  );

  it.effect.each([
    { name: "a refused xAI call", provider: "xai", status: 403, body: { error: "denied" } },
    { name: "a malformed xAI answer", provider: "xai", status: 200, body: { config: "x" } },
    { name: "a refused Antigravity call", provider: "antigravity", status: 401, body: {} },
    { name: "a malformed Antigravity answer", provider: "antigravity", status: 200, body: [] },
    { name: "an empty Antigravity summary", provider: "antigravity", status: 200, body: {} },
  ])("reports $name as unreadable", ({ provider, status, body }) =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: `${provider}.json`, auth_index: "a", provider, project_id: "project-7" }],
        upstream: () => ({ status, body }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account?.usageLimits.unavailable?.reason).toBe("probeFailed");
    }),
  );

  it.effect.each([undefined, "", "  "])(
    "rejects a missing or blank Antigravity project (%s) before upstream calls",
    (project_id) =>
      Effect.gen(function* () {
        const test = fixture({
          accounts: [
            {
              id: "antigravity.json",
              auth_index: "a",
              provider: "antigravity",
              ...(project_id === undefined ? {} : { project_id }),
            },
          ],
        });
        const {
          accounts: [account],
        } = yield* (yield* test.api).readAccounts(config);
        expect(account?.usageLimits.unavailable?.reason).toBe("probeFailed");
        expect(test.requests.map((request) => request.path)).not.toContain(
          "/v0/management/api-call",
        );
      }),
  );

  it.effect("skips accounts of providers the hub table does not know", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kiro.json", auth_index: "k", provider: "kiro", email: "k@example.com" },
          { ...accounts[0]!, provider: "claude" },
        ],
        upstream: () => ({ status: 200, body: { five_hour: { utilization: 1, resets_at: null } } }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(result.map((account) => account.driver)).toEqual(["claudeAgent"]);
      expect(test.requests.map((request) => request.body?.auth_index)).not.toContain("k");
    }),
  );

  it.effect("pins redemption to the displayed credit and clears only that account's cooldown", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      const redemptions = test.requests.filter((request) =>
        request.body?.url?.endsWith("/consume"),
      );
      expect(redemptions).toHaveLength(2);
      expect(redemptions[0]?.body?.data).toBe(redemptions[1]?.body?.data);
      expect(redemptions[0]?.body?.data).toBe(
        encodeJson({
          redeem_request_id: "519d5243-011a-5b7b-91f3-44d85f095705",
          credit_id: "credit-b",
        }),
      );
      expect(
        test.requests
          .filter((request) => request.path.endsWith("/reset-quota"))
          .map((request) => request.body?.auth_index),
      ).toEqual(["b", "b"]);
    }),
  );

  it.effect("reports redemption success even if cooldown clearing fails", () =>
    Effect.gen(function* () {
      const api = yield* fixture({ cooldownStatus: 404 }).api;
      const result = yield* api.consume(config, "first.json", "credit");
      expect(result.outcome).toBe("reset");
      expect(result.warning).toContain("cooldown");
    }),
  );

  it.effect("skips disabled accounts and rejects redemption on them", () =>
    Effect.gen(function* () {
      const test = fixture({ accounts: [{ ...accounts[0]!, disabled: true }] });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({ accounts: [], unreadProviders: [] });
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect("names the providers of enabled accounts it cannot read", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kimi.json", auth_index: "k", provider: "kimi-ai" },
          { id: "qwen.json", auth_index: "q", provider: "qwen" },
          { id: "other.json", auth_index: "o", provider: "kimi-ai" },
          { id: "off.json", auth_index: "x", provider: "qwen", disabled: true },
        ],
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({
        accounts: [],
        unreadProviders: ["kimi-ai", "qwen"],
      });
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect("keeps the same redemption id after an uncertain upstream failure", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const test = fixture({
        upstream: () =>
          ++attempts === 1
            ? { status: 503, body: {} }
            : { status: 200, body: { code: "already_redeemed" } },
      });
      const api = yield* test.api;
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(yield* api.consume(config, "first.json", "credit")).toEqual({
        outcome: "alreadyRedeemed",
      });
      const data = test.requests
        .filter((request) => request.body?.url?.endsWith("/consume"))
        .map((request) => request.body?.data);
      expect(data[0]).toBe(data[1]);
      expect(test.requests.filter((request) => request.path.endsWith("/reset-quota"))).toHaveLength(
        1,
      );
    }),
  );

  it.effect("rejects unknown accounts without forwarding a redemption", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      const result = yield* api.consume(config, "missing.json", "credit").pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(test.requests).toHaveLength(1);
    }),
  );
});

// Fork-only: Google may flag accounts whose Antigravity quota is polled often.
describe("paced Antigravity hub reads", () => {
  const antigravityAccount = {
    id: "antigravity-g@example.com.json",
    auth_index: "g",
    provider: "antigravity",
    email: "g@example.com",
    project_id: "project-7",
  };
  const codexAccount = accounts[0]!;
  const summary = (remainingFraction: number) => ({
    buckets: [
      {
        bucketId: "gemini-weekly",
        window: "weekly",
        remainingFraction,
        resetTime: "2099-01-01T00:00:00Z",
      },
    ],
  });
  const pacedFixture = (
    options: { accounts?: NonNullable<Parameters<typeof fixture>[0]>["accounts"] } = {},
  ) => {
    const state = { remaining: 0.75, status: 200 };
    const test = fixture({
      accounts: options.accounts ?? [antigravityAccount, codexAccount],
      upstream: (request) =>
        request.url?.endsWith("/userinfo")
          ? { status: 200, body: { id: "google-42" } }
          : request.url?.includes("retrieveUserQuotaSummary")
            ? { status: state.status, body: summary(state.remaining) }
            : {
                status: 200,
                body: {
                  plan_type: "pro",
                  rate_limit: { secondary_window: { used_percent: 10, reset_at: 4070908800 } },
                },
              },
    });
    const count = (match: (url: string) => boolean) =>
      test.requests.filter((request) => request.body?.url && match(request.body.url)).length;
    return {
      ...test,
      state,
      summaries: () => count((url) => url.includes("retrieveUserQuotaSummary")),
      userinfos: () => count((url) => url.endsWith("/userinfo")),
      codexReads: () => count((url) => url.endsWith("/wham/usage")),
    };
  };
  const paced = { antigravityInterval: Duration.minutes(30) };
  const antigravityOf = (result: { readonly accounts: ReadonlyArray<UsageLimitSourceAccount> }) =>
    result.accounts.find((account) => account.driver === "antigravity");

  it.effect("reads Antigravity at most once per interval while Codex reads every time", () =>
    Effect.gen(function* () {
      const test = pacedFixture();
      const api = yield* test.api;
      const first = antigravityOf(yield* api.readAccounts(config, paced));
      expect(first?.usageLimits.windows).toMatchObject([{ usedPercent: 25 }]);
      test.state.remaining = 0.5;
      for (let minute = 5; minute < 30; minute += 5) {
        yield* TestClock.adjust("5 minutes");
        // Between reads the account shows its last reading, with its own time.
        expect(antigravityOf(yield* api.readAccounts(config, paced))).toEqual(first);
      }
      expect(test.summaries()).toBe(1);
      expect(test.codexReads()).toBe(6);
      yield* TestClock.adjust("5 minutes");
      const due = antigravityOf(yield* api.readAccounts(config, paced));
      expect(due?.usageLimits.windows).toMatchObject([{ usedPercent: 50 }]);
      expect(due?.usageLimits.checkedAt).not.toBe(first?.usageLimits.checkedAt);
      expect(test.summaries()).toBe(2);
    }),
  );

  it.effect("a forced read reads Antigravity at once", () =>
    Effect.gen(function* () {
      const test = pacedFixture();
      const api = yield* test.api;
      yield* api.readAccounts(config, paced);
      test.state.remaining = 0.1;
      yield* TestClock.adjust("1 minute");
      const forced = antigravityOf(yield* api.readAccounts(config, { ...paced, force: true }));
      expect(forced?.usageLimits.windows).toMatchObject([{ usedPercent: 90 }]);
      expect(test.summaries()).toBe(2);
      // The forced read restarts the interval.
      yield* TestClock.adjust("29 minutes");
      yield* api.readAccounts(config, paced);
      expect(test.summaries()).toBe(2);
    }),
  );

  it.effect("asks for the Google identity once per account over many reads", () =>
    Effect.gen(function* () {
      const test = pacedFixture();
      const api = yield* test.api;
      for (let read = 0; read < 10; read += 1) {
        const account = antigravityOf(yield* api.readAccounts(config, { force: true }));
        expect(account?.usageLimits.credentialFingerprint).toBe(
          "136d4952771fd67a3600053f37492cbd05828712e0b1c89ebab03d4c22ab6554",
        );
        yield* TestClock.adjust("1 hour");
      }
      expect(test.summaries()).toBe(10);
      expect(test.userinfos()).toBe(1);
      // A day later the identity is asked again, in case the auth file changed hands.
      yield* TestClock.adjust("14 hours");
      yield* api.readAccounts(config, { force: true });
      expect(test.userinfos()).toBe(2);
    }),
  );

  it.effect("another project behind the same auth file is read and identified anew", () =>
    Effect.gen(function* () {
      const listed = [{ ...antigravityAccount }];
      const test = pacedFixture({ accounts: listed });
      const api = yield* test.api;
      yield* api.readAccounts(config, paced);
      listed[0] = { ...antigravityAccount, project_id: "project-8" };
      yield* api.readAccounts(config, paced);
      expect(test.summaries()).toBe(2);
      expect(test.userinfos()).toBe(2);
    }),
  );

  it.effect("a refused read keeps the last reading, marked stale, and waits out the interval", () =>
    Effect.gen(function* () {
      const test = pacedFixture();
      const api = yield* test.api;
      const good = antigravityOf(yield* api.readAccounts(config, paced));
      test.state.status = 503;
      yield* TestClock.adjust("30 minutes");
      const kept = antigravityOf(yield* api.readAccounts(config, paced));
      expect(kept?.usageLimits.unavailable).toBeUndefined();
      expect(kept?.usageLimits.windows).toEqual(good?.usageLimits.windows);
      expect(kept?.usageLimits.checkedAt).toBe(good?.usageLimits.checkedAt);
      expect(kept?.usageLimits.stale?.message).toBe(
        "The provider refused the hub request (HTTP 503).",
      );
      // A failed read is a read too: the next one waits for the interval.
      yield* TestClock.adjust("10 minutes");
      expect(antigravityOf(yield* api.readAccounts(config, paced))).toEqual(kept);
      expect(test.summaries()).toBe(2);
      test.state.status = 200;
      const fresh = antigravityOf(yield* api.readAccounts(config, { ...paced, force: true }));
      expect(fresh?.usageLimits.stale).toBeUndefined();
    }),
  );

  it.effect("a zero interval reads Antigravity only when forced", () =>
    Effect.gen(function* () {
      const test = pacedFixture();
      const api = yield* test.api;
      const manualOnly = { antigravityInterval: Duration.zero };
      const unread = antigravityOf(yield* api.readAccounts(config, manualOnly));
      expect(unread?.usageLimits.unavailable?.message).toBe(
        "Antigravity quota is read only when the limits are refreshed by hand.",
      );
      expect(test.summaries()).toBe(0);
      expect(test.codexReads()).toBe(1);
      const forced = antigravityOf(yield* api.readAccounts(config, { ...manualOnly, force: true }));
      yield* TestClock.adjust("1 day");
      expect(antigravityOf(yield* api.readAccounts(config, manualOnly))).toEqual(forced);
      expect(test.summaries()).toBe(1);
    }),
  );
});

// Fork-only: a hub client gets every group, Gemini's included. These guard a summary that has
// only the "Claude and GPT models" group: Gemini then is unknown, not spent or free.
describe("Antigravity summaries without the Gemini groups", () => {
  const account = {
    id: "antigravity-g@example.com.json",
    auth_index: "g",
    provider: "antigravity",
    email: "g@example.com",
    project_id: "project-7",
  };
  const bucket = (
    bucketId: string,
    window: string,
    remainingFraction: number,
    resetTime: string,
  ) => ({
    bucketId,
    window,
    remainingFraction,
    resetTime,
  });
  const claudeAndGpt = {
    displayName: "Claude and GPT models",
    buckets: [
      bucket("3p-weekly", "weekly", 0.6, "2099-01-07T00:00:00Z"),
      bucket("3p-5h", "5h", 0.9, "2099-01-01T05:00:00Z"),
    ],
  };
  const withGemini = (geminiReset: string) => ({
    groups: [
      claudeAndGpt,
      {
        displayName: "Gemini models",
        buckets: [
          bucket("gemini-weekly", "weekly", 0.25, geminiReset),
          bucket("gemini-5h", "5h", 0, "2099-01-01T05:00:00Z"),
        ],
      },
    ],
  });
  const summaryFixture = (first: unknown) => {
    const state = { summary: first };
    const test = fixture({
      accounts: [account],
      upstream: (request) => ({
        status: 200,
        body: request.url?.endsWith("/userinfo") ? { id: "google-42" } : state.summary,
      }),
    });
    return { ...test, state };
  };
  const read = (api: Effect.Success<ReturnType<typeof fixture>["api"]>) =>
    api.readAccounts(config, { force: true }).pipe(Effect.map(({ accounts }) => accounts[0]));

  it.effect(
    "shows Claude and GPT and says Gemini is not reported, without failing the account",
    () =>
      Effect.gen(function* () {
        const test = summaryFixture({ groups: [claudeAndGpt] });
        const reading = yield* read(yield* test.api);
        expect(reading?.usageLimits.unavailable).toBeUndefined();
        expect(reading?.usageLimits.unreported).toEqual(["Gemini"]);
        expect(
          reading?.usageLimits.windows.map((window) => [window.id, Math.round(window.usedPercent)]),
        ).toEqual([
          ["3p-5h", 10],
          ["3p-weekly", 40],
        ]);
      }),
  );

  it.effect("keeps an earlier Gemini reading, marked stale with its time, until it resets", () =>
    Effect.gen(function* () {
      const geminiReset = DateTime.formatIso(DateTime.makeUnsafe(Duration.toMillis("3 hours")));
      const test = summaryFixture(withGemini(geminiReset));
      const api = yield* test.api;
      const before = yield* read(api);
      expect(before?.usageLimits.unreported).toBeUndefined();
      test.state.summary = { groups: [claudeAndGpt] };
      yield* TestClock.adjust("1 hour");
      const after = yield* read(api);
      expect(after?.usageLimits.unreported).toEqual(["Gemini"]);
      expect(after?.usageLimits.checkedAt).not.toBe(before?.usageLimits.checkedAt);
      const geminiWeekly = after?.usageLimits.windows.find(
        (window) => window.id === "gemini-weekly",
      );
      expect(geminiWeekly).toMatchObject({
        usedPercent: 75,
        stale: { checkedAt: before?.usageLimits.checkedAt },
      });
      // The 5-hour window resets in 2099, so it stays too; both keep the first read's time.
      expect(
        after?.usageLimits.windows.filter((window) => window.stale).map((window) => window.id),
      ).toEqual(["gemini-5h", "gemini-weekly"]);
      yield* TestClock.adjust("1 hour");
      const later = yield* read(api);
      expect(
        later?.usageLimits.windows.find((window) => window.id === "gemini-weekly")?.stale
          ?.checkedAt,
      ).toBe(before?.usageLimits.checkedAt);
      // Past its reset the old reading says nothing, so it is dropped.
      yield* TestClock.adjust("2 hours");
      const reset = yield* read(api);
      expect(reset?.usageLimits.windows.map((window) => window.id).toSorted()).toEqual([
        "3p-5h",
        "3p-weekly",
        "gemini-5h",
      ]);
    }),
  );

  it.effect("a summary with the Gemini groups lists no unreported quota and no stale window", () =>
    Effect.gen(function* () {
      // Without Gemini first, so a stale window would have something to come from.
      const test = summaryFixture({ groups: [claudeAndGpt] });
      const api = yield* test.api;
      yield* read(api);
      test.state.summary = withGemini("2099-01-07T00:00:00Z");
      for (let cycle = 0; cycle < 2; cycle += 1) {
        yield* TestClock.adjust("1 hour");
        const reading = yield* read(api);
        expect(reading?.usageLimits.unreported).toBeUndefined();
        expect(reading?.usageLimits.stale).toBeUndefined();
        expect(reading?.usageLimits.windows.filter((window) => window.stale)).toEqual([]);
        expect(reading?.usageLimits.windows.map((window) => window.id).toSorted()).toEqual([
          "3p-5h",
          "3p-weekly",
          "gemini-5h",
          "gemini-weekly",
        ]);
      }
    }),
  );

  it.effect("parses cloudcode-pa's always-full Gemini buckets without a made-up reset", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-01T20:00:00.000Z"));
      // Some quota endpoints report Gemini as untouched, resetting a full window from now, even on
      // an account Google is refusing; such buckets carry no reset.
      const test = summaryFixture({
        groups: [
          claudeAndGpt,
          {
            displayName: "Gemini models",
            buckets: [
              bucket("gemini-weekly", "weekly", 1, "2026-12-08T20:00:00Z"),
              bucket("gemini-5h", "5h", 1, "2026-12-02T01:00:00Z"),
            ],
          },
        ],
      });
      const reading = yield* read(yield* test.api);
      expect(reading?.usageLimits.unavailable).toBeUndefined();
      expect(reading?.usageLimits.unreported).toBeUndefined();
      expect(
        reading?.usageLimits.windows
          .filter((window) => window.id.startsWith("gemini-"))
          .map((window) => [window.id, window.usedPercent, window.resetsAt]),
      ).toEqual([
        ["gemini-5h", 0, undefined],
        ["gemini-weekly", 0, undefined],
      ]);
    }),
  );
});
