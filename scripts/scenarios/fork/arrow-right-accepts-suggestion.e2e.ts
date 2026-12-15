// oxlint-disable effecttsgo/node-builtin-import -- The scenario keeps a fake `codex` CLI in a folder of its own.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";

import { T3_HOME } from "../../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "../t3.ts";
import { FAKE_CODEX_MODEL, writeFakeCodex } from "./fake-codex-turns.ts";
import { waitForConfig, withRpc } from "./support.ts";

const ANSWER = "The change is in.";
const SUGGESTION = "Run the tests next";

test(
  "ArrowRight in an empty composer accepts the prompt suggestion and leaves a draft alone",
  WEB,
  async ({ t3, app, screen }) => {
    const instanceId = ProviderInstanceId.make("scenario-suggesting-codex");
    const fakeDirectory = NodeFS.mkdtempSync(NodePath.join(T3_HOME, "fake-codex-"));
    try {
      const binaryPath = writeFakeCodex(fakeDirectory, {
        answer: ANSWER,
        suggestion: SUGGESTION,
      });
      await withRpc(app.baseUrl, (client) =>
        client["server.updateSettings"]({
          patch: { promptSuggestionsEnabled: true },
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("codex"),
              displayName: "Suggesting Codex",
              enabled: true,
              config: { binaryPath, customModels: [FAKE_CODEX_MODEL] },
            },
          },
        }),
      );
      await waitForConfig(app.baseUrl, (config) =>
        config.providers.find(
          (provider) =>
            provider.instanceId === instanceId &&
            provider.status === "ready" &&
            provider.models.some((model) => model.slug === FAKE_CODEX_MODEL),
        ),
      );

      const project = await t3.project("demo");
      const started = await runPromise(
        makeState(T3_HOME).cli(
          [
            "thread",
            "start",
            project,
            "Make the change.",
            "--title",
            "Suggestion thread",
            "--provider",
            instanceId,
            "--model",
            FAKE_CODEX_MODEL,
            "--wait",
            "--json",
          ],
          [0, 1],
        ),
      );
      const result = JSON.parse(started.stdout) as { threadId: string; status: string };
      expect(result.status, started.stdout + started.stderr).toBe("completed");

      await t3.open({ threadId: result.threadId });
      await screen.getByText(ANSWER, { exact: true }).waitFor({ timeout: 60_000 });
      const composer = screen.getByRole("textbox");
      // The empty composer offers the suggestion once the run's prediction has arrived.
      await screen.getByRole("button", "Use suggested prompt").waitFor({ timeout: 30_000 });
      await composer.tap();

      // A draft keeps ArrowRight for the caret: it moves past "a" and "X" lands before "b".
      await composer.pressSequentially("ab");
      await composer.press("Home");
      await composer.press("ArrowRight");
      await composer.pressSequentially("X");
      await expect(composer).toHaveText("aXb");
      await composer.press("ControlOrMeta+a");
      await composer.press("Backspace");
      await expect(composer).toHaveText("");

      await composer.press("ArrowRight");
      await expect(composer).toHaveText(SUGGESTION);
      await app.screenshot("suggestion-accepted");
    } finally {
      await withRpc(app.baseUrl, (client) =>
        client["server.updateSettings"]({
          patch: { promptSuggestionsEnabled: false },
          providerInstanceMutation: { operation: "remove", instanceId },
        }),
      ).catch(() => undefined);
      NodeFS.rmSync(fakeDirectory, { recursive: true, force: true });
    }
  },
);
