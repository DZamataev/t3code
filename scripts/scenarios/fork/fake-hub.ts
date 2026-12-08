// A fake CLIProxyAPI hub with one Antigravity account. T3 reaches Google only through the hub's
// `api-call`, so this fake answers those calls itself and nothing leaves 127.0.0.1.
import { UsageLimitSourceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { rpcClient, runPromise } from "../t3.ts";
import { startFakeHttp, type FakeHttp, type RecordedRequest } from "./support.ts";

const SUMMARY_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";

/** Remaining fractions (0 to 1) per quota bucket; a bucket left out is not in the summary. */
export interface QuotaLeft {
  readonly geminiWeekly?: number;
  readonly gemini5h?: number;
  readonly sharedWeekly?: number;
}

/** What the hub answers for `retrieveUserQuotaSummary`: quota, or a refusal with this status. */
export type SummaryAnswer = QuotaLeft | { readonly refusedWith: number };

export interface FakeHub extends FakeHttp {
  readonly email: string;
  /** How many times T3 asked the hub for the quota summary. */
  readonly summaryReads: () => number;
  /** Changes what the next summary reads get. */
  readonly answer: (next: SummaryAnswer) => void;
  /** Management requests, whose `authorization` header carries the management key. */
  readonly managementRequests: () => ReadonlyArray<RecordedRequest>;
}

// A reset a few days out, as a weekly bucket in use reports.
const resetTime = () => DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { days: 3 }));

function summaryBody(left: QuotaLeft) {
  const bucket = (bucketId: string, window: string, remainingFraction: number | undefined) =>
    remainingFraction === undefined
      ? []
      : [{ bucketId, window, remainingFraction, resetTime: resetTime() }];
  const gemini = [
    ...bucket("gemini-weekly", "weekly", left.geminiWeekly),
    ...bucket("gemini-5h", "5h", left.gemini5h),
  ];
  return {
    groups: [
      ...(gemini.length > 0 ? [{ displayName: "Gemini", buckets: gemini }] : []),
      { buckets: bucket("3p-weekly", "weekly", left.sharedWeekly) },
    ],
  };
}

export async function startFakeHub(options: {
  readonly email: string;
  readonly summary: SummaryAnswer;
}): Promise<FakeHub> {
  let summary = options.summary;
  let summaryReads = 0;
  const http = await startFakeHttp((request) => {
    const path = request.url.split("?")[0];
    if (request.method === "GET" && path === "/v0/management/auth-files") {
      return {
        json: {
          files: [
            {
              id: `antigravity-${options.email}.json`,
              auth_index: "scenario-index",
              provider: "antigravity",
              email: options.email,
              project_id: "scenario-project",
            },
          ],
        },
      };
    }
    if (request.method !== "POST" || path !== "/v0/management/api-call") return undefined;
    const call = JSON.parse(request.body) as { readonly url?: string };
    if (call.url !== SUMMARY_URL) {
      // userinfo among them: a fingerprinted reading would drop the e-mail the notices name.
      return { json: { status_code: 404, body: "" } };
    }
    summaryReads += 1;
    return "refusedWith" in summary
      ? { json: { status_code: summary.refusedWith, body: "" } }
      : { json: { status_code: 200, body: JSON.stringify(summaryBody(summary)) } };
  });
  return {
    ...http,
    email: options.email,
    summaryReads: () => summaryReads,
    answer: (next) => {
      summary = next;
    },
    managementRequests: () =>
      http.requests.filter((request) => request.url.startsWith("/v0/management/")),
  };
}

export const HUB_MANAGEMENT_KEY = "scenario-management-key";

/**
 * Adds the hub as usage limit source `id` of the server on `home` at `origin`, or removes the
 * source when `hub` is null. Antigravity is read at most every 30 minutes unless forced.
 */
export const setHubSource = (
  home: string,
  origin: string | undefined,
  id: string,
  hub: { readonly label: string; readonly origin: string } | null,
) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin ?? "");
      yield* client["server.updateSettings"]({
        patch: {
          usageLimitSources: {
            [UsageLimitSourceId.make(id)]:
              hub === null
                ? null
                : {
                    kind: "cliproxy",
                    label: hub.label,
                    url: hub.origin,
                    managementKey: HUB_MANAGEMENT_KEY,
                    enabled: true,
                    antigravityRefreshMinutes: 30,
                  },
          },
        },
      });
    }).pipe(Effect.scoped),
  );
