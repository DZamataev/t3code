import { expect } from "e2e";

import { test, WEB } from "../t3.ts";
import { callMcpTool } from "./support.ts";

test(
  "orchestrator_capabilities gives no usageLimits to a provider without limits",
  WEB,
  async ({ app }) => {
    const result = (await callMcpTool(app.baseUrl, "orchestrator_capabilities")) as {
      readonly providers: ReadonlyArray<{
        readonly providerInstanceId: string;
        readonly usageLimits?: unknown;
      }>;
    };
    const replay = result.providers.find((provider) => provider.providerInstanceId === "devReplay");
    expect(replay, JSON.stringify(result).slice(0, 2000)).toBeDefined();
    expect(replay?.usageLimits).toBeUndefined();
  },
);
