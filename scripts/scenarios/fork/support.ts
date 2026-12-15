// oxlint-disable effecttsgo/node-builtin-import -- Fork scenarios stand up local fakes of external services.
// Shared helpers for the fork's own scenarios. Upstream has no `scenarios/fork/`, so merges from
// upstream never conflict here; `vp run scenarios:fork` runs just this folder.
import * as NodeHttp from "node:http";

import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { T3_HOME } from "../../e2e.config.ts";
import { ScenarioError } from "../shell.ts";
import { makeState, rpcClient, runPromise } from "../t3.ts";

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

export interface FakeReply {
  readonly status?: number;
  readonly json?: unknown;
}

export interface FakeHttp {
  readonly origin: string;
  readonly port: number;
  readonly requests: RecordedRequest[];
  readonly close: () => Promise<void>;
}

/** A local HTTP fake on a free port. `handle` answers each request; `undefined` means 404. */
export async function startFakeHttp(
  handle: (request: RecordedRequest) => FakeReply | undefined,
): Promise<FakeHttp> {
  const requests: RecordedRequest[] = [];
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const recorded = {
        method: request.method ?? "GET",
        url: request.url ?? "/",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(recorded);
      const reply = handle(recorded);
      if (reply === undefined) {
        response.writeHead(404).end();
        return;
      }
      response
        .writeHead(reply.status ?? 200, { "content-type": "application/json" })
        .end(reply.json === undefined ? "" : JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No fake port");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

type Rpc = Effect.Success<ReturnType<typeof rpcClient>>;

/** Runs `use` with the typed RPC client of the scenario server. */
export function withRpc<A, E>(
  baseUrl: string | undefined,
  use: (client: Rpc) => Effect.Effect<A, E>,
): Promise<A> {
  return runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(T3_HOME, baseUrl ?? "");
      return yield* use(client);
    }).pipe(Effect.scoped),
  );
}

type ServerConfig = Effect.Success<ReturnType<Rpc["server.getConfig"]>>;

const describeConfig = (config: ServerConfig | undefined) =>
  JSON.stringify(
    {
      providers: config?.providers.map((p) => ({
        instanceId: p.instanceId,
        status: p.status,
        usageLimits: p.usageLimits,
      })),
      usageLimitSources: config?.usageLimitSources,
    },
    null,
    1,
  ).slice(0, 4000);

/** Polls `server.getConfig` until `ready` returns a value, or fails after `timeoutMs`. */
export function waitForConfig<A>(
  baseUrl: string | undefined,
  ready: (config: ServerConfig) => A | undefined,
  timeoutMs = 60_000,
): Promise<A> {
  return runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(T3_HOME, baseUrl ?? "");
      let last: ServerConfig | undefined;
      const attempt = Effect.gen(function* () {
        last = yield* client["server.getConfig"]({});
        const value = ready(last);
        if (value === undefined) return yield* new ScenarioError({ message: "not ready" });
        return value;
      });
      return yield* attempt.pipe(
        Effect.retry(Schedule.spaced("500 millis")),
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () =>
            Effect.fail(
              new ScenarioError({
                message: `Server config never got ready: ${describeConfig(last)}`,
              }),
            ),
        }),
      );
    }).pipe(Effect.scoped),
  );
}

/** Calls one T3 MCP tool as an outside client and returns its JSON result. */
export const callMcpTool = (
  baseUrl: string | undefined,
  name: string,
  args: object = {},
  home: string = T3_HOME,
) =>
  runPromise(
    Effect.gen(function* () {
      const { stdout } = yield* makeState(home).cli([
        "auth",
        "session",
        "issue",
        "--subject",
        "mcp-client",
        "--scope",
        "orchestration:read",
        "--scope",
        "orchestration:operate",
        "--token-only",
      ]);
      const client = yield* HttpClient.HttpClient;
      let sessionId: string | null = null;
      const send = Effect.fnUntraced(function* (message: object) {
        const response = yield* client.execute(
          HttpClientRequest.post(`${baseUrl ?? ""}/mcp`).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${stdout.trim()}`,
              ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
            }),
            HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message }),
          ),
        );
        sessionId = response.headers["mcp-session-id"] ?? sessionId;
        const body = yield* response.text;
        if (response.status >= 300) {
          return yield* new ScenarioError({ message: `MCP ${response.status}: ${body}` });
        }
        return body;
      });
      yield* send({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fork-scenario", version: "1" },
        },
      });
      yield* send({ method: "notifications/initialized" });
      const raw = yield* send({ id: 2, method: "tools/call", params: { name, arguments: args } });
      return parseToolResult(raw);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

/** The tool result's structured content, or its first text block parsed as JSON. */
function parseToolResult(raw: string): unknown {
  const json = raw.trimStart().startsWith("{")
    ? raw
    : raw
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .at(-1);
  if (json === undefined) throw new Error(`No MCP result in: ${raw.slice(0, 500)}`);
  const message = JSON.parse(json) as {
    result?: { isError?: boolean; structuredContent?: unknown; content?: { text?: string }[] };
    error?: unknown;
  };
  if (message.error !== undefined || message.result?.isError === true) {
    throw new Error(`MCP tool failed: ${json.slice(0, 1000)}`);
  }
  if (message.result?.structuredContent !== undefined) return message.result.structuredContent;
  const text = message.result?.content?.find((block) => block.text !== undefined)?.text;
  if (text === undefined) throw new Error(`MCP result has no content: ${json.slice(0, 500)}`);
  return JSON.parse(text);
}
