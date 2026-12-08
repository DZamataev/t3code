# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Usage access**: T3 Code reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

When Claude reports no limits, T3 can read them from a quota endpoint. Set **Usage limits URL**
on the Claude instance, or leave it empty and T3 probes `/teamclaude/quota` on the
`ANTHROPIC_BASE_URL` host when that host answers like a teamclaude proxy. The endpoint needs the
instance's `ANTHROPIC_API_KEY`. A model-scoped weekly window is shown only when its percentage
differs from the shared weekly limit, so plans without a per-model limit show one weekly bar
instead of the same bar twice.

A Codex instance whose model provider is a [codex-lb](https://github.com/Soju06/codex-lb) balancer
can show the balancer's limits instead. Set **Usage limits URL** on the instance to the balancer's
`/v1/usage`, such as `https://balancer.example/v1/usage`. T3 reads it with the API key the model
provider in `config.toml` names in `env_key`, so that variable must be in the instance's
**Environment variables**. The instance then shows the balancer's credit windows, any limits of
the key itself, and how much the pool's accounts have left, instead of the limits of the ChatGPT
login in its Codex home. Because those limits belong to the balancer, the instance no longer
counts as that login under **Usage → Limits**, and its windows get cards of their own there instead
of being averaged with other Codex accounts.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage providers → Add hub**, choose the environment, and enter the hub URL and management key. Pools Codex, Claude, Grok, and Antigravity accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

Antigravity quotas come from Google's internal quota API, read by the hub with each account's own credentials. Google has said calls to its internal APIs can get an account flagged; the hub's Antigravity accounts already reach those APIs for every request they serve, and a local Antigravity sign-in is never queried.

To keep those calls rare, T3 Code reads a hub's Antigravity quotas in the background only every 30 minutes, while its Codex, Claude, and Grok accounts follow the provider refresh interval. Between reads, Usage shows the last reading. Refreshing **Usage → Limits** by hand, or changing the hub's settings, reads them at once. If a read fails (for example, the hub answers 503), the last reading stays and Usage says it is old. Set `antigravityRefreshMinutes` on the hub's entry under `usageLimitSources` in `settings.json` to change the interval; `0` reads Antigravity quotas only on a manual refresh. The Google account identity behind each hub account is asked once a day at most.

A hub's quota summary normally includes Gemini's quota alongside the shared Claude & GPT one. If a summary leaves Gemini out, Usage says that the quota summary does not include the Gemini quota, and an earlier Gemini reading stays visible, dimmed and marked outdated with the time it was read, until that window would have reset. A quota missing from the summary, or an outdated reading of it, counts neither as spent nor as free when T3 Code works out when a hub's pool refills.

## Connect an HTTP quota source

Open **Settings → Providers → Usage providers → Add HTTP source** with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.
