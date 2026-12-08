import {
  type OrchestratorMcpProviderUsageLimits,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  antigravityWindowLimitsModel,
  type LimitPoolMember,
  type LimitPoolWindow,
  nextPoolReset,
  remainingPercent,
  resolveInstanceUsageLimits,
} from "@t3tools/shared/usageLimits";

interface QuotaWindow {
  readonly id: string;
  readonly kind: "session" | "weekly" | "monthly" | "other";
  readonly left: number;
  readonly resets: string | undefined;
  /** Pool windows only: the accounts whose readings the number covers. */
  readonly members?: readonly LimitPoolMember[];
}

// Agents read these on every call, so times are UTC and need no seconds; bad ones are left out.
function minuteTime(at: string): string | undefined {
  const millis = Date.parse(at);
  if (!Number.isFinite(millis)) return undefined;
  const time = `${DateTime.formatIso(DateTime.makeUnsafe(millis)).slice(0, 16)}Z`;
  // Years past 9999 format with a sign, which the contract's minute format rejects.
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/.test(time) ? time : undefined;
}

function quota(window: QuotaWindow | undefined) {
  if (window === undefined) return undefined;
  const resets = window.resets === undefined ? undefined : minuteTime(window.resets);
  return { left: window.left, ...(resets === undefined ? {} : { resets }) };
}

function lowest(windows: readonly QuotaWindow[]): QuotaWindow | undefined {
  return windows.reduce<QuotaWindow | undefined>(
    (least, window) => (least === undefined || window.left < least.left ? window : least),
    undefined,
  );
}

function instanceQuotaWindows(limits: ServerProviderUsageLimits): readonly QuotaWindow[] {
  return limits.windows
    .filter((window) => window.stale === undefined)
    .map((window) => ({
      id: window.id,
      kind: window.kind,
      left: remainingPercent(window),
      resets: window.resetsAt,
    }));
}

function poolQuotaWindows(
  windows: readonly LimitPoolWindow[],
  now: number,
): readonly QuotaWindow[] {
  return windows
    .filter((window) => !window.stale)
    .map((window) => ({
      id: window.id,
      kind: window.kind,
      left: window.remainingPercent,
      resets: nextPoolReset(window, now)?.member.window.resetsAt,
      members: window.members,
    }));
}

/** The compact session and weekly quotas of one capability entry, or nothing when it has none. */
export function capabilityUsageLimits(input: {
  readonly provider: ServerProvider;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}): OrchestratorMcpProviderUsageLimits | undefined {
  // A failed account read keeps its old windows unmarked, so such accounts cannot be pooled.
  const sources = input.sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter((account) => account.usageLimits.stale === undefined),
  }));
  const reading = resolveInstanceUsageLimits(
    input.provider.instanceId,
    null,
    input.providers,
    sources,
    input.now,
  );
  if (reading === null) return undefined;

  let windows: readonly QuotaWindow[];
  if (reading.kind === "instance") {
    if (
      reading.limits.unavailable !== undefined ||
      reading.limits.needsUsageAccess === true ||
      reading.limits.stale !== undefined
    ) {
      return undefined;
    }
    windows = instanceQuotaWindows(reading.limits);
  } else {
    windows = poolQuotaWindows(reading.windows, input.now);
  }

  const driver = input.provider.driver;
  const scoped =
    driver === "antigravity"
      ? windows.filter((window) => antigravityWindowLimitsModel(window, "gemini"))
      : windows;
  // Claude's scoped weekly windows meter one model each; only Fable's is worth a field.
  const weekly =
    driver === "claudeAgent"
      ? scoped.filter((window) => window.id === "seven_day")
      : scoped.filter((window) => window.kind === "weekly");
  const sessionWindow = lowest(scoped.filter((window) => window.kind === "session"));
  const weeklyWindow = lowest(weekly);
  const fableWindow =
    driver === "claudeAgent"
      ? lowest(scoped.filter((window) => window.id === "seven_day_fable"))
      : undefined;
  const session = quota(sessionWindow);
  const weeklyQuota = quota(weeklyWindow);
  const weeklyFable = quota(fableWindow);
  if (session === undefined && weeklyQuota === undefined && weeklyFable === undefined) {
    return undefined;
  }
  const at =
    reading.kind === "instance"
      ? reading.limits.checkedAt
      : [sessionWindow, weeklyWindow, fableWindow]
          .flatMap((window) => window?.members ?? [])
          .map((member) => member.account.limits.checkedAt)
          .sort((left, right) => Date.parse(left) - Date.parse(right))[0]!;
  const normalizedAt = minuteTime(at);
  if (normalizedAt === undefined) return undefined;
  return {
    at: normalizedAt,
    ...(session === undefined ? {} : { session }),
    ...(weeklyQuota === undefined ? {} : { weekly: weeklyQuota }),
    ...(weeklyFable === undefined ? {} : { weeklyFable }),
  };
}
