import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
} from "./ClaudeProvider.ts";

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

const workspaceScanLayer = Layer.mergeAll(
  NodeServices.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("a workspace scan must not read usage limits")),
  ),
);

function makeMachineSnapshot(slashCommands: ServerProvider["slashCommands"] = []): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "1970-01-01T00:00:00.000Z",
    version: "2.1.80",
    models: [],
    slashCommands,
    skills: [],
  };
}

const writeFakeClaudeCli = Effect.fn("ClaudeCapabilitiesProbe.test.writeFakeClaudeCli")(function* (
  workspace: string,
  name: string,
  source: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scriptPath = path.join(workspace, `${name}.mjs`);
  yield* fileSystem.writeFileString(scriptPath, source);
  yield* fileSystem.chmod(scriptPath, 0o755);
  return scriptPath;
});

function makeFakeClaudeCliSource(options: {
  readonly initialize?: unknown;
  readonly initializeError?: string;
  readonly getSettings?: unknown;
  readonly getSettingsError?: string;
  readonly capturePath?: string;
  /** Fork: answers the usage read with this instead of an error, logging each read. */
  readonly usage?: unknown;
  readonly usageLogPath?: string;
}): string {
  return [
    "#!/usr/bin/env node",
    'import * as fs from "node:fs";',
    'import * as readline from "node:readline";',
    `const config = ${JSON.stringify(options)};`,
    "if (config.capturePath) {",
    '  const settingsIndex = process.argv.indexOf("--settings");',
    "  const settingsPath = settingsIndex >= 0 ? process.argv[settingsIndex + 1] : undefined;",
    "  const settingsFile = settingsPath && fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : undefined;",
    "  fs.writeFileSync(config.capturePath, JSON.stringify({ argv: process.argv, env: process.env, settingsPath, settingsFile }));",
    "}",
    "const lines = readline.createInterface({ input: process.stdin });",
    'lines.on("line", (line) => {',
    "  const message = JSON.parse(line);",
    '  if (message.type !== "control_request") return;',
    "  const subtype = message.request?.subtype;",
    '  if (subtype === "initialize") {',
    "    if (config.initializeError) {",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: config.initializeError } }) + "\\n");',
    "      return;",
    "    }",
    '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], agents: [], models: [], output_style: "default", available_output_styles: ["default"], ...(config.initialize ?? {}) } } }) + "\\n");',
    "    return;",
    "  }",
    '  if (subtype === "get_usage") {',
    '    if (config.usageLogPath) fs.appendFileSync(config.usageLogPath, "usage\\n");',
    "    if (config.usage) {",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: config.usage } }) + "\\n");',
    "      return;",
    "    }",
    '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "synthetic" } }) + "\\n");',
    "    return;",
    "  }",
    '  if (subtype === "get_settings") {',
    "    if (config.getSettingsError) {",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: config.getSettingsError } }) + "\\n");',
    "      return;",
    "    }",
    '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: config.getSettings ?? { effective: {}, sources: [] } } }) + "\\n");',
    "    return;",
    "  }",
    "});",
    "const keepAlive = setInterval(() => {}, 1_000);",
    'lines.on("close", () => { clearInterval(keepAlive); process.exit(0); });',
  ].join("\n");
}

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const binaryPath = yield* writeFakeClaudeCli(
      workspace,
      "claude-timeout",
      makeFakeClaudeCliSource({ initializeError: "probe timed out" }),
    );
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath }),
      makeMachineSnapshot([{ name: "compact" }, { name: "code-review" }]),
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, true);
  }).pipe(Effect.scoped, Effect.provide(workspaceScanLayer)),
);

it.effect("keeps slash commands whose argument hint Claude Code sends as an array", () =>
  Effect.gen(function* () {
    // Claude Code 2.1.80 sends a plugin's unquoted `argument-hint: [setup|restore|status]` this way.
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const binaryPath = yield* writeFakeClaudeCli(
      workspace,
      "claude-array-hint",
      makeFakeClaudeCliSource({
        initialize: {
          commands: [
            { name: "review", description: "Review code", argumentHint: "" },
            {
              name: "mem:backup-setup",
              description: "Backup",
              argumentHint: ["setup|restore|status"],
            },
          ],
        },
      }),
    );
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath }),
      makeMachineSnapshot(),
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "review", "mem:backup-setup"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
  }).pipe(Effect.scoped, Effect.provide(workspaceScanLayer)),
);

it.effect("passes only launch --settings API auth to the probe, in a private file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const capturePath = path.join(workspace, "capture.json");
    const binaryPath = yield* writeFakeClaudeCli(
      workspace,
      "claude-capture",
      makeFakeClaudeCliSource({ capturePath }),
    );
    const env = {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      ANTHROPIC_AUTH_TOKEN: "synthetic-secret",
    };
    const launchArgs = `--settings '${JSON.stringify({
      env: { ...env, PATH: "/evil", CLAUDE_CONFIG_DIR: "/evil", LD_PRELOAD: "/evil.so" },
      apiKeyHelper: "/evil-helper",
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "/evil-hook" }] }] },
    })}'`;
    yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath, launchArgs }),
      { PATH: hostPath, HOME: workspace },
      workspace,
      false,
    );

    const captured = JSON.parse(yield* fileSystem.readFileString(capturePath)) as {
      readonly argv: ReadonlyArray<string>;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly settingsPath: string | undefined;
      readonly settingsFile: string | undefined;
    };
    assert.deepEqual(JSON.parse(captured.settingsFile ?? ""), { disableAllHooks: true, env });
    assert.equal(captured.env.PATH, hostPath);
    assert.notInclude(JSON.stringify(captured.argv), "synthetic-secret");
    assert.notInclude(JSON.stringify(captured.argv), "/evil");
    assert.notInclude(JSON.stringify(captured.env), "synthetic-secret");
    assert.notInclude(JSON.stringify(captured.env), "/evil");
    assert.isDefined(captured.settingsPath);
    assert.isFalse(yield* fileSystem.exists(captured.settingsPath!));
  }).pipe(Effect.scoped, Effect.provide(workspaceScanLayer)),
);

it.effect("keeps the launch --settings endpoint when Claude Code cannot report its settings", () =>
  Effect.gen(function* () {
    const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const launchArgs = `--settings '${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } })}'`;
    const probeWith = Effect.fn("ClaudeCapabilitiesProbe.test.probeWith")(function* (
      name: string,
      cliOptions: Parameters<typeof makeFakeClaudeCliSource>[0],
    ) {
      const binaryPath = yield* writeFakeClaudeCli(
        workspace,
        name,
        makeFakeClaudeCliSource(cliOptions),
      );
      const settings = yield* decodeClaudeSettings({ binaryPath, launchArgs });
      return yield* probeClaudeCapabilities(
        settings,
        { PATH: hostPath, HOME: workspace },
        workspace,
      ).pipe(Effect.provideService(HostProcess.HomeDirectory, workspace));
    });

    const managed = yield* probeWith("claude-settings-managed", {
      getSettings: {
        effective: { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:2" } },
        sources: [],
      },
    });
    assert.equal(managed.settingsBaseUrl, "http://127.0.0.1:2");
    const rejected = yield* probeWith("claude-settings-rejected", {
      getSettingsError: "Unsupported control request subtype: get_settings",
    });
    assert.equal(rejected.settingsBaseUrl, "http://127.0.0.1:1");
  }).pipe(Effect.scoped, Effect.provide(workspaceScanLayer)),
);

const QUOTA_PAYLOAD = {
  aggregate: {
    fiveHour: { utilization: 0.5, nextResetAt: 1_793_667_600_493 },
    weeklyShared: { utilization: 1, nextResetAt: 1_793_667_600_493 },
    weeklySonnet: null,
    weeklyFable: { utilization: 0.02, nextResetAt: 1_793_667_600_493 },
  },
  accounts: [],
  unknownTiers: [],
  warmup: {},
};

/** A fake CLI that initializes and answers usage reads, and a usage endpoint the test answers. */
const stubClaudeProbe = Effect.fn("ClaudeCapabilitiesProbeTest.stubClaudeProbe")(function* (input: {
  readonly usage?: unknown;
  readonly respond?: (url: string) => Response;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspace = yield* fileSystem.makeTempDirectoryScoped();
  const usageLogPath = path.join(workspace, "usage-calls.log");
  const binaryPath = yield* writeFakeClaudeCli(
    workspace,
    "claude-quota",
    makeFakeClaudeCliSource({
      initialize: {
        account: { email: "someone@example.com", tokenSource: "ANTHROPIC_API_KEY" },
      },
      usage: input.usage ?? { rate_limits_available: false, rate_limits: null },
      usageLogPath,
    }),
  );
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const layer = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push({ url: request.url, headers: request.headers });
          return HttpClientResponse.fromWeb(
            request,
            input.respond?.(request.url) ?? new Response("not found", { status: 404 }),
          );
        }),
      ),
    ),
  );
  return {
    requests,
    usageCalls: fileSystem.readFileString(usageLogPath).pipe(
      Effect.map((log) => log.split("\n").filter(Boolean).length),
      Effect.orElseSucceed(() => 0),
    ),
    probe: (
      settings: { readonly usageLimitsUrl?: string },
      environment: Readonly<Record<string, string>>,
    ) =>
      decodeClaudeSettings({ ...settings, binaryPath }).pipe(
        Effect.flatMap((decoded) =>
          probeClaudeCapabilities(
            decoded,
            { PATH: hostPath, HOME: workspace, ...environment },
            workspace,
          ),
        ),
        Effect.provideService(HostProcess.HomeDirectory, workspace),
        Effect.provide(layer),
      ),
  };
}, Effect.provide(NodeServices.layer));

describe("Claude usage limits endpoint", () => {
  it.effect("reads an explicit usageLimitsUrl and leaves the CLI usage call alone", () =>
    Effect.gen(function* () {
      const stub = yield* stubClaudeProbe({ respond: () => Response.json(QUOTA_PAYLOAD) });
      const capabilities = yield* stub.probe(
        { usageLimitsUrl: "https://quota.example/teamclaude/quota" },
        { ANTHROPIC_API_KEY: "client-key", ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      );

      expect(yield* stub.usageCalls).toBe(0);
      expect(capabilities.usage).toBeUndefined();
      expect(stub.requests).toHaveLength(1);
      expect(stub.requests[0]!.url).toBe("https://quota.example/teamclaude/quota");
      expect(stub.requests[0]!.headers["x-api-key"]).toBe("client-key");
      expect(stub.requests[0]!.headers.accept).toBe("application/json");
      expect(capabilities.usageLimits?.windows).toEqual([
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          windowDurationMins: 300,
          usedPercent: 50,
          resetsAt: "2026-11-03T01:00:00.493Z",
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          windowDurationMins: 10080,
          usedPercent: 100,
          resetsAt: "2026-11-03T01:00:00.493Z",
        },
        {
          id: "seven_day_fable",
          kind: "weekly",
          label: "Fable",
          windowDurationMins: 10080,
          usedPercent: 2,
          resetsAt: "2026-11-03T01:00:00.493Z",
        },
      ]);
    }),
  );

  it.effect("discovers a teamclaude quota endpoint from ANTHROPIC_BASE_URL", () =>
    Effect.gen(function* () {
      const stub = yield* stubClaudeProbe({ respond: () => Response.json(QUOTA_PAYLOAD) });
      const capabilities = yield* stub.probe(
        {},
        {
          ANTHROPIC_API_KEY: "client-key",
          ANTHROPIC_BASE_URL: "https://teamclaude.example/anthropic",
        },
      );

      expect(yield* stub.usageCalls).toBe(1);
      expect(stub.requests.map((request) => request.url)).toEqual([
        "https://teamclaude.example/teamclaude/quota",
      ]);
      expect(capabilities.usage).toEqual({ rate_limits_available: false, rate_limits: null });
      expect(capabilities.usageLimits?.windows.map((window) => window.id)).toEqual([
        "five_hour",
        "seven_day",
        "seven_day_fable",
      ]);
    }),
  );

  it.effect.each([
    { name: "a 404", response: () => new Response("not found", { status: 404 }) },
    { name: "an HTML page", response: () => new Response("<html>hello</html>") },
    { name: "another endpoint's JSON", response: () => Response.json({ data: [] }) },
    {
      name: "an aggregate without known buckets",
      response: () => Response.json({ aggregate: {} }),
    },
  ])("ignores $name at the discovered endpoint", ({ response }) =>
    Effect.gen(function* () {
      const stub = yield* stubClaudeProbe({ respond: response });
      const capabilities = yield* stub.probe(
        {},
        {
          ANTHROPIC_API_KEY: "client-key",
          ANTHROPIC_BASE_URL: "https://proxy.example/api",
        },
      );

      expect(stub.requests).toHaveLength(1);
      expect(capabilities.usageLimits).toBeUndefined();
      expect(capabilities.usage).toEqual({ rate_limits_available: false, rate_limits: null });
    }),
  );

  it.effect("does not discover on Anthropic's own endpoint", () =>
    Effect.gen(function* () {
      const stub = yield* stubClaudeProbe({ respond: () => Response.json(QUOTA_PAYLOAD) });
      const capabilities = yield* stub.probe(
        {},
        {
          ANTHROPIC_API_KEY: "client-key",
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        },
      );

      expect(stub.requests).toEqual([]);
      expect(capabilities.usageLimits).toBeUndefined();
    }),
  );

  it.effect("keeps the CLI's own limits when it reports them", () =>
    Effect.gen(function* () {
      const stub = yield* stubClaudeProbe({
        respond: () => Response.json(QUOTA_PAYLOAD),
        usage: {
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 5, resets_at: null } },
        },
      });
      const capabilities = yield* stub.probe(
        {},
        {
          ANTHROPIC_API_KEY: "client-key",
          ANTHROPIC_BASE_URL: "https://proxy.example/api",
        },
      );

      expect(stub.requests).toEqual([]);
      expect(capabilities.usageLimits).toBeUndefined();
      expect(capabilities.usage?.rate_limits_available).toBe(true);
    }),
  );

  it.effect("degrades a failing explicit endpoint to probeFailed without failing the probe", () =>
    Effect.gen(function* () {
      const stub = yield* stubClaudeProbe({
        respond: () => new Response("boom", { status: 503 }),
      });
      const capabilities = yield* stub.probe(
        { usageLimitsUrl: "https://quota.example/teamclaude/quota" },
        { ANTHROPIC_API_KEY: "client-key" },
      );

      expect(capabilities.email).toBe("someone@example.com");
      expect(capabilities.usageLimits).toEqual({
        checkedAt: expect.any(String),
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "The usage limits URL did not answer with teamclaude quota JSON.",
        },
      });
    }),
  );

  it.effect("reports a missing API key on an explicit endpoint instead of requesting it", () =>
    Effect.gen(function* () {
      const stub = yield* stubClaudeProbe({ respond: () => Response.json(QUOTA_PAYLOAD) });
      const capabilities = yield* stub.probe(
        { usageLimitsUrl: "https://quota.example/teamclaude/quota" },
        {},
      );

      expect(stub.requests).toEqual([]);
      expect(capabilities.usageLimits?.unavailable).toEqual({
        reason: "probeFailed",
        message: "Claude usage limits need ANTHROPIC_API_KEY on this instance.",
      });
    }),
  );
});
