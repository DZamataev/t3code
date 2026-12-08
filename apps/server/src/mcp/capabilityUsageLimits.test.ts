import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { capabilityUsageLimits } from "./capabilityUsageLimits.ts";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const earlierCheckedAt = "2026-10-30T11:30:00.000Z";
const hubOrigin = "http://127.0.0.1:8317";

const antigravity = ProviderDriverKind.make("antigravity");
const claudeAgent = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const opencode = ProviderDriverKind.make("opencode");

function instance(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: codex,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(label: string, accounts: readonly HubAccountInput[]): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin: hubOrigin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claudeAgent,
      ...(account.models === undefined ? {} : { models: account.models }),
      usageLimits: account.limits,
    })),
  };
}

function limits(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  extra: Partial<ServerProviderUsageLimits> = {},
): ServerProviderUsageLimits {
  return { checkedAt, windows, ...extra };
}

const window = (
  id: string,
  overrides: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow => ({
  id,
  kind: "session",
  label: id,
  usedPercent: 40,
  ...overrides,
});

const build = (input: {
  readonly provider: ServerProvider;
  readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot>;
}) =>
  capabilityUsageLimits({
    provider: input.provider,
    providers: [input.provider],
    sources: input.sources ?? [],
    now,
  });

describe("capabilityUsageLimits", () => {
  it("keeps the session and weekly quotas of an instance's own reading", () => {
    const provider = instance({
      usageLimits: limits([
        window("primary", {
          usedPercent: 40.4,
          resetsAt: "2026-10-30T13:17:00.000Z",
        }),
        window("secondary", {
          kind: "weekly",
          usedPercent: 70,
          resetsAt: "2026-11-06T09:00:00.000Z",
        }),
      ]),
    });
    expect(build({ provider })).toEqual({
      at: "2026-10-30T11:59Z",
      session: { left: 60, resets: "2026-10-30T13:17Z" },
      weekly: { left: 30, resets: "2026-11-06T09:00Z" },
    });
  });

  it("takes the higher of two weekly windows", () => {
    const provider = instance({
      usageLimits: limits([
        window("secondary", { kind: "weekly", usedPercent: 40 }),
        window("seven_day_credits", { kind: "weekly", usedPercent: 70 }),
      ]),
    });
    expect(build({ provider })).toEqual({ at: "2026-10-30T11:59Z", weekly: { left: 30 } });
  });

  it("shows Claude only the plain weekly and the Fable weekly", () => {
    const provider = instance({
      driver: claudeAgent,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      usageLimits: limits([
        window("five_hour", { usedPercent: 10 }),
        window("seven_day", { kind: "weekly", usedPercent: 20 }),
        window("seven_day_fable", { kind: "weekly", usedPercent: 50 }),
        window("seven_day_opus", { kind: "weekly", usedPercent: 80 }),
      ]),
    });
    expect(build({ provider })).toEqual({
      at: "2026-10-30T11:59Z",
      session: { left: 90 },
      weekly: { left: 80 },
      weeklyFable: { left: 50 },
    });
  });

  it("pools an Antigravity hub to its Gemini session and weekly quotas", () => {
    const provider = instance({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated", endpoint: hubOrigin },
    });
    const sources = [
      hub("Hub", [
        {
          id: "a.json",
          driver: antigravity,
          models: ["gemini-4-neon"],
          limits: {
            checkedAt: earlierCheckedAt,
            windows: [
              window("gemini-5h", { usedPercent: 20, resetsAt: "2026-10-30T13:17:00.000Z" }),
              window("gemini-weekly", { kind: "weekly", usedPercent: 50 }),
              window("3p-5h", { usedPercent: 90 }),
              window("gemini-argon-quota", { usedPercent: 70 }),
            ],
          },
        },
        {
          id: "b.json",
          driver: antigravity,
          models: ["gemini-4-neon"],
          limits: limits([
            window("gemini-5h", { usedPercent: 40, resetsAt: "2026-10-30T13:17:00.000Z" }),
            window("gemini-weekly", { kind: "weekly", usedPercent: 30 }),
          ]),
        },
      ]),
    ];
    expect(build({ provider, sources })).toEqual({
      at: "2026-10-30T11:30Z",
      session: { left: 70, resets: "2026-10-30T13:17Z" },
      weekly: { left: 60 },
    });
  });

  it("counts only a current account, not a stale hub snapshot", () => {
    const provider = instance({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated", endpoint: hubOrigin },
    });
    const sources = [
      hub("Hub", [
        {
          id: "a.json",
          driver: antigravity,
          models: ["gemini-4-neon"],
          limits: limits([window("gemini-5h", { usedPercent: 10 })], {
            stale: { message: "The latest read failed." },
          }),
        },
        {
          id: "b.json",
          driver: antigravity,
          models: ["gemini-4-neon"],
          limits: limits([window("gemini-5h", { usedPercent: 90 })]),
        },
      ]),
    ];
    expect(build({ provider, sources })).toEqual({
      at: "2026-10-30T11:59Z",
      session: { left: 10 },
    });
    // Every account's last read failed, so there is nothing current to pool.
    expect(
      build({
        provider,
        sources: [
          hub("Hub", [
            {
              id: "a.json",
              driver: antigravity,
              models: ["gemini-4-neon"],
              limits: limits([window("gemini-5h", { usedPercent: 10 })], {
                stale: { message: "The latest read failed." },
              }),
            },
          ]),
        ],
      }),
    ).toBeUndefined();
  });

  it("drops an instance's own reading when its latest read failed", () => {
    const provider = instance({
      usageLimits: limits([window("primary", { usedPercent: 90 })], {
        stale: { message: "The latest read failed." },
      }),
    });
    expect(build({ provider })).toBeUndefined();
  });

  it("takes the lower of two Fable weekly rows with its reset", () => {
    const provider = instance({
      driver: claudeAgent,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      usageLimits: limits([
        window("seven_day_fable", {
          kind: "weekly",
          usedPercent: 10,
          resetsAt: "2026-10-31T09:00:00.000Z",
        }),
        window("seven_day_fable", {
          kind: "weekly",
          usedPercent: 80,
          resetsAt: "2026-11-01T09:00:00.000Z",
        }),
      ]),
    });
    expect(build({ provider })).toEqual({
      at: "2026-10-30T11:59Z",
      weeklyFable: { left: 20, resets: "2026-11-01T09:00Z" },
    });
  });

  it("omits a reset time it cannot parse", () => {
    const provider = instance({
      usageLimits: limits([window("primary", { usedPercent: 30, resetsAt: "not-a-time" })]),
    });
    expect(build({ provider })).toEqual({
      at: "2026-10-30T11:59Z",
      session: { left: 70 },
    });
  });

  it("omits a reset time past year 9999, which the minute format cannot carry", () => {
    const provider = instance({
      usageLimits: limits([
        window("primary", { usedPercent: 30, resetsAt: "+010000-01-01T00:00:00.000Z" }),
      ]),
    });
    expect(build({ provider })).toEqual({
      at: "2026-10-30T11:59Z",
      session: { left: 70 },
    });
  });

  it("answers nothing when the reading time cannot be parsed", () => {
    const provider = instance({
      usageLimits: { checkedAt: "not-a-time", windows: [window("primary")] },
    });
    expect(build({ provider })).toBeUndefined();
  });

  it("drops a window the latest reading left out", () => {
    const provider = instance({
      usageLimits: limits([
        window("primary", {
          usedPercent: 90,
          stale: { checkedAt, message: "Left out of the latest reading." },
        }),
        window("secondary", { kind: "weekly", usedPercent: 10 }),
      ]),
    });
    expect(build({ provider })).toEqual({ at: "2026-10-30T11:59Z", weekly: { left: 90 } });
  });

  it("answers nothing for an unusable reading", () => {
    for (const usageLimits of [
      limits([window("primary", { usedPercent: 90 })], {
        unavailable: { reason: "probeFailed" },
      }),
      limits([window("primary", { usedPercent: 90 })], { needsUsageAccess: true }),
      undefined,
    ]) {
      expect(build({ provider: instance({ usageLimits }) })).toBeUndefined();
    }
  });

  it("answers nothing when no session or weekly window is reported", () => {
    const provider = instance({
      driver: opencode,
      usageLimits: limits([
        window("monthly", { kind: "monthly", usedPercent: 10 }),
        window("credits", { kind: "other", usedPercent: 20 }),
      ]),
    });
    expect(build({ provider })).toBeUndefined();
  });
});
