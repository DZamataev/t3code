// oxlint-disable effecttsgo/node-builtin-import -- The scenario writes a fake `codex app-server` to disk.
// A fake `codex` CLI that runs one scripted turn per `turn/start` and answers `thread/sample` with
// a prompt suggestion, the two calls the Codex adapter makes after a completed turn.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";

import { APP_DIR } from "../../e2e.config.ts";

export const FAKE_CODEX_MODEL = "fake-codex";

// Captured `thread/start` reply of a real Codex, so the adapter decodes the session as it would.
const WIRE = NodePath.join(
  APP_DIR,
  "apps/server/src/provider/testFixtures/codexMultiAgentWire.json",
);

const STUB = (wire: unknown, answer: string, suggestion: string) => `
import { createInterface } from "node:readline";

const { threadStart, turnStart } = ${JSON.stringify(wire)};
const threadId = threadStart.thread.id;
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
let turns = 0;

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method } = message;
  if (id === undefined) return;
  if (method === "initialize") {
    write({ id, result: { userAgent: "fake-codex/0.200.0", codexHome: "/tmp", platformFamily: "unix", platformOs: "linux" } });
  } else if (method === "account/read") {
    write({ id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: false } });
  } else if (method === "skills/list" || method === "model/list") {
    write({ id, result: { data: [] } });
  } else if (method === "thread/start" || method === "thread/resume") {
    write({ id, result: threadStart });
  } else if (method === "turn/start") {
    turns += 1;
    const turn = { ...turnStart.turn, id: "fake-turn-" + turns };
    const item = { type: "agentMessage", id: "fake-message-" + turns, text: ${JSON.stringify(answer)}, phase: "final_answer", memoryCitation: null, delivery: null, questions: null };
    write({ id, result: { turn } });
    notify("turn/started", { threadId, turn: { ...turn, startedAt: 1 } });
    notify("item/completed", { item, threadId, turnId: turn.id, completedAtMs: 1 });
    notify("turn/completed", { threadId, turn: { ...turn, items: [item], itemsView: "summary", status: "completed", startedAt: 1, completedAt: 2, durationMs: 1000 } });
  } else if (method === "thread/sample") {
    write({ id, result: { text: ${JSON.stringify(suggestion)} } });
  } else {
    write({ id, result: {} });
  }
});
`;

/** Writes the fake `codex` into `directory` and returns the launcher path. */
export function writeFakeCodex(
  directory: string,
  options: { readonly answer: string; readonly suggestion: string },
): string {
  const wire = JSON.parse(NodeFS.readFileSync(WIRE, "utf8")) as {
    responses: { threadStart: unknown; turnStart: unknown };
  };
  return writeFakeCli({
    directory,
    name: "codex",
    source: STUB(
      { threadStart: wire.responses.threadStart, turnStart: wire.responses.turnStart },
      options.answer,
      options.suggestion,
    ),
  });
}
