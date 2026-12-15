// oxlint-disable effecttsgo/node-builtin-import -- Fork scenarios write fake provider CLIs to disk.
// Fake `claude` and `codex` CLIs that answer just enough of their protocols for a provider check
// and a limits read. Neither runs a model: a turn fails at once instead of waiting. Also the
// instance and Usage page helpers the limits scenarios share.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Browser } from "@e2e-dev/web";
import {
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";

import { T3_HOME } from "../../e2e.config.ts";
import { withRpc } from "./support.ts";

/** A fresh folder under the scenario home, which the next run deletes with the rest of it. */
export function fakeDirectory(name: string): string {
  const directory = NodePath.join(T3_HOME, "fork-fakes", name);
  NodeFS.rmSync(directory, { recursive: true, force: true });
  NodeFS.mkdirSync(directory, { recursive: true });
  return directory;
}

/**
 * Claude Code as the Agent SDK drives it: `--version`, then NDJSON control requests on stdin.
 * `initialize` reports an API key login; `get_usage` says the CLI has no rate limits, as it does
 * for an API key. A user message (a turn) ends the process, so nothing waits on a model.
 */
export function writeFakeClaude(directory: string): string {
  return writeFakeCli({
    directory,
    name: "claude",
    source: `
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("2.1.300 (Claude Code)\\n");
  process.exit(0);
}
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const answers = {
  initialize: {
    commands: [],
    models: [],
    account: { tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY" },
  },
  get_usage: { rate_limits_available: false, rate_limits: null },
};
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type === "user") {
    process.stderr.write("fake claude runs no model\\n");
    process.exit(1);
  }
  if (message.type !== "control_request") return;
  const { request_id, request } = message;
  const answer = answers[request?.subtype];
  write({
    type: "control_response",
    response:
      answer === undefined
        ? { subtype: "error", request_id, error: "fake claude does not support " + request?.subtype }
        : { subtype: "success", request_id, response: answer },
  });
});
lines.on("close", () => process.exit(0));
`,
  });
}

export interface FakeCodexScript {
  /** `account/read` result. */
  readonly account: object;
  /** `config/read` result's `config`: the model provider routing Codex reads from config.toml. */
  readonly config: object;
  /** `account/rateLimits/read` result; without it the request fails. */
  readonly rateLimits?: object;
}

/**
 * `codex app-server` speaking NDJSON JSON-RPC: the requests a provider check and a limits read
 * make. Anything else, a turn included, gets a JSON-RPC error.
 */
export function writeFakeCodex(directory: string, script: FakeCodexScript): string {
  return writeFakeCli({
    directory,
    name: "codex",
    source: `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const script = ${JSON.stringify(script)};
const codexHome = ${JSON.stringify(directory)};
// A ChatGPT login waits for a model catalog written after spawn; this one is fresh.
writeFileSync(codexHome + "/models_cache.json", JSON.stringify({ fetched_at: new Date().toISOString() }));
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const results = {
  initialize: {
    userAgent: "fake_codex/0.0.0",
    codexHome,
    platformFamily: "unix",
    platformOs: process.platform,
  },
  "account/read": script.account,
  "config/read": { config: script.config, origins: {} },
  "skills/list": { data: [] },
  "model/list": { data: [] },
  "account/rateLimits/read": script.rateLimits,
};
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined || message.method === undefined) return;
  const result = results[message.method];
  write(
    result === undefined
      ? { id: message.id, error: { code: -32601, message: "fake codex does not support " + message.method } }
      : { id: message.id, result },
  );
});
lines.on("close", () => process.exit(0));
`,
  });
}

/**
 * The Usage → Limits cards under one provider heading, as label → percent left. A pool with one
 * window draws no label, so a card without one is left out.
 */
export const limitCards = (browser: Browser, provider: string) =>
  browser.evaluate((name: string) => {
    const cards: Record<string, string> = {};
    for (const section of document.querySelectorAll("section")) {
      if (section.querySelector("h2")?.textContent?.trim() !== name) continue;
      for (const percent of section.querySelectorAll("span")) {
        const text = percent.textContent?.trim() ?? "";
        if (!/^\d+%$/.test(text)) continue;
        if (!percent.nextElementSibling?.textContent?.trim().startsWith("left")) continue;
        const label = percent.parentElement?.previousElementSibling?.textContent?.trim();
        if (label) cards[label] = text;
      }
    }
    return cards;
  }, provider);

/** Adds a provider instance for the length of `use`, then removes it: the server outlives the test. */
export async function withProviderInstance<A>(
  baseUrl: string | undefined,
  id: string,
  instance: Omit<ProviderInstanceConfig, "driver"> & { readonly driver: string },
  use: () => Promise<A>,
): Promise<A> {
  const instanceId = ProviderInstanceId.make(id);
  try {
    await withRpc(baseUrl, (client) =>
      client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId,
          instance: { ...instance, driver: ProviderDriverKind.make(instance.driver) },
        },
      }),
    );
    return await use();
  } finally {
    await withRpc(baseUrl, (client) =>
      client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: { operation: "remove", instanceId },
      }),
    );
  }
}
