#!/usr/bin/env node
// Live smoke on a real setup (default: the rollout's test instance, ~/.t3-dev/verify). Spends a
// little quota: one short turn per enabled provider on its cheapest model.
// node scripts/scenarios/fork/live-smoke.ts [--home] [--origin] [--no-turns] [--model i=slug] [--skip i]
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import { Command, Flag } from "effect/cli";

import { ScenarioError } from "../shell.ts";
import { makeState, rpcClient } from "../t3.ts";
import { callMcpTool } from "./support.ts";

// Preferred cheap models, first match wins. A provider without a match uses its first model.
const CHEAP_MODEL = [/haiku/i, /luna/i, /flash-lite/i, /flash/i, /nano/i, /mini/i, /small/i];
const LIMITS_FRESH_MS = 10 * 60_000;

interface Row {
  readonly instance: string;
  readonly check: "limits" | "mcp" | "turn";
  readonly ok: boolean;
  readonly detail: string;
}

const smoke = Effect.fn("forkLiveSmoke")(function* (input: {
  readonly home: string;
  readonly origin: string;
  readonly turns: boolean;
  readonly models: ReadonlyMap<string, string>;
  readonly skip: ReadonlySet<string>;
}) {
  const rows: Row[] = [];
  const rpc = yield* rpcClient(input.home, input.origin);
  const startedAt = yield* Clock.currentTimeMillis;

  // 1. Limits: a forced limits-only refresh, as the Refresh button sends, then a fresh reading.
  yield* rpc["server.refreshProviders"]({ limitsOnly: true, fresh: true }).pipe(Effect.ignore);
  const config = yield* rpc["server.getConfig"]({}).pipe(
    Effect.flatMap((current) => {
      const pending = current.providers.filter(
        (provider) =>
          provider.enabled &&
          !input.skip.has(provider.instanceId) &&
          provider.usageLimits !== undefined &&
          Date.parse(provider.usageLimits.checkedAt) < startedAt - LIMITS_FRESH_MS,
      );
      return pending.length === 0
        ? Effect.succeed(current)
        : Effect.fail(new ScenarioError({ message: "readings still old" }));
    }),
    Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 45 }),
    Effect.catch(() => rpc["server.getConfig"]({})),
  );
  // orchestrator_capabilities, read once: it also resolves hub pools for instances without limits.
  const capabilities = (yield* Effect.promise(() =>
    callMcpTool(input.origin, "orchestrator_capabilities", {}, input.home),
  )) as {
    readonly providers: ReadonlyArray<{
      readonly providerInstanceId: string;
      readonly usageLimits?: {
        readonly at: string;
        readonly session?: { readonly left: number };
        readonly weekly?: { readonly left: number };
        readonly weeklyFable?: { readonly left: number };
      };
    }>;
  };
  const enabled = config.providers.filter(
    (provider) => provider.enabled && !input.skip.has(provider.instanceId),
  );
  const withLimits = new Set<string>();
  for (const provider of enabled) {
    const limits = provider.usageLimits;
    const own =
      limits === undefined
        ? "no reading"
        : limits.unavailable !== undefined
          ? `unavailable: ${limits.unavailable.message ?? limits.unavailable.reason}`
          : limits.needsUsageAccess === true
            ? "needs usage access"
            : limits.windows.filter((window) => window.stale === undefined).length === 0
              ? "no current windows"
              : undefined;
    if (own === undefined && limits !== undefined) {
      withLimits.add(provider.instanceId);
      const windows = limits.windows
        .filter((window) => window.stale === undefined)
        .map((window) => `${window.label} ${Math.round(100 - window.usedPercent)}% left`);
      rows.push({
        instance: provider.instanceId,
        check: "limits",
        ok: true,
        detail: `${limits.checkedAt.slice(11, 16)}Z · ${windows.join(", ")}`,
      });
      continue;
    }
    const pooled = capabilities.providers.find(
      (entry) => entry.providerInstanceId === provider.instanceId,
    )?.usageLimits;
    if (pooled !== undefined) {
      withLimits.add(provider.instanceId);
      rows.push({
        instance: provider.instanceId,
        check: "limits",
        ok: true,
        detail: `own: ${own}; pooled from a usage hub`,
      });
      continue;
    }
    rows.push({ instance: provider.instanceId, check: "limits", ok: false, detail: own ?? "?" });
  }

  // 2. orchestrator_capabilities gives each instance with a reading a `usageLimits` field.
  for (const instance of withLimits) {
    const entry = capabilities.providers.find((p) => p.providerInstanceId === instance);
    const limits = entry?.usageLimits;
    rows.push({
      instance,
      check: "mcp",
      ok: limits !== undefined && (limits.session !== undefined || limits.weekly !== undefined),
      detail:
        limits === undefined
          ? "no usageLimits"
          : `at ${limits.at.slice(11)} session ${limits.session?.left ?? "—"} weekly ${
              limits.weekly?.left ?? "—"
            }${limits.weeklyFable === undefined ? "" : ` fable ${limits.weeklyFable.left}`}`,
    });
  }

  // 3. One short turn per enabled provider on its cheapest model.
  if (input.turns) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = path.join(input.home, "fork-live-smoke");
    yield* fs.makeDirectory(project, { recursive: true });
    const { cli } = makeState(input.home);
    yield* cli(["project", "add", project], [0, 1]);
    for (const provider of enabled) {
      const model =
        input.models.get(provider.instanceId) ??
        CHEAP_MODEL.map((pattern) =>
          provider.models.find((candidate) => pattern.test(candidate.slug)),
        ).find((candidate) => candidate !== undefined)?.slug ??
        provider.models[0]?.slug;
      if (model === undefined) {
        rows.push({ instance: provider.instanceId, check: "turn", ok: false, detail: "no models" });
        continue;
      }
      const turn = yield* cli(
        [
          "thread",
          "start",
          project,
          "Reply with the single word OK and nothing else. Do not use tools.",
          "--title",
          `fork live smoke ${provider.instanceId}`,
          "--provider",
          provider.instanceId,
          "--model",
          model,
          "--wait",
          "--json",
        ],
        [0, 1, 2],
      ).pipe(
        Effect.flatMap((started) => {
          const threadId = /"threadId"\s*:\s*"([^"]+)"/.exec(started.stdout)?.[1];
          return threadId === undefined
            ? Effect.succeed(`no thread: ${(started.stdout + started.stderr).slice(0, 200)}`)
            : cli(["thread", "show", threadId, "--json", "--messages", "2"]).pipe(
                Effect.map((shown) => shown.stdout),
              );
        }),
        Effect.timeout("4 minutes"),
        Effect.catch((error) => Effect.succeed(`failed: ${String(error).slice(0, 200)}`)),
      );
      const replied = /"role"\s*:\s*"assistant"[\s\S]*?\bOK\b/.test(turn);
      // A failed run's reason is only in the provider's event log, under the thread id.
      const threadId = /"threadId"\s*:\s*"([^"]+)"/.exec(turn)?.[1];
      const reason =
        replied || threadId === undefined
          ? undefined
          : yield* fs
              .readFileString(
                path.join(
                  input.home,
                  "userdata/logs/provider",
                  `events.${threadId.replaceAll(":", "-")}.log`,
                ),
              )
              .pipe(
                Effect.flatMap((log) => {
                  const found = [
                    ...log.matchAll(/"status":"failed","error":\{"message":"([^"]+)"/g),
                  ].at(-1)?.[1];
                  return found === undefined
                    ? Effect.fail(new ScenarioError({ message: "no failure logged yet" }))
                    : Effect.succeed(found);
                }),
                // The provider log is written just after the CLI returns.
                Effect.retry({ schedule: Schedule.spaced("1 second"), times: 10 }),
                Effect.orElseSucceed(() => undefined),
              );
      rows.push({
        instance: provider.instanceId,
        check: "turn",
        ok: replied,
        detail: replied ? model : `${model}: ${reason ?? turn.replace(/\s+/g, " ").slice(0, 240)}`,
      });
    }
  }

  for (const row of rows) {
    yield* Console.log(
      `${row.ok ? "ok  " : "FAIL"} ${row.check.padEnd(6)} ${row.instance.padEnd(18)} ${row.detail}`,
    );
  }
  const failed = rows.filter((row) => !row.ok).length;
  yield* Console.log(
    failed === 0
      ? `FORK SMOKE OK: ${rows.length} checks`
      : `FORK SMOKE FAILED: ${failed} of ${rows.length} checks`,
  );
  return failed;
});

const pairs = (values: ReadonlyArray<string>) =>
  new Map(
    values.flatMap((value) => {
      const at = value.indexOf("=");
      return at > 0 ? [[value.slice(0, at), value.slice(at + 1)] as const] : [];
    }),
  );

const command = Command.make(
  "fork-live-smoke",
  {
    home: Flag.String("home").pipe(Flag.optional),
    origin: Flag.String("origin").pipe(Flag.withDefault("http://127.0.0.1:27758")),
    noTurns: Flag.Boolean("no-turns").pipe(Flag.withDefault(false)),
    model: Flag.String("model").pipe(Flag.atLeast(0)),
    skip: Flag.String("skip").pipe(Flag.atLeast(0)),
  },
  (flags) =>
    Effect.gen(function* () {
      const env = yield* HostProcess.Environment;
      const path = yield* Path.Path;
      const failed = yield* smoke({
        home: Option.getOrElse(flags.home, () => path.join(env.HOME ?? "", ".t3-dev/verify")),
        origin: flags.origin,
        turns: !flags.noTurns,
        models: pairs(flags.model),
        skip: new Set(flags.skip),
      });
      if (failed > 0) process.exitCode = 1;
    }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
