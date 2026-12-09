---
name: model-gateway
description: >-
  Set up, update, or diagnose the local gateway that puts ChatGPT/Codex, Grok, Kimi, Cursor, Muse,
  Vertex AI, Gemini API, Google AI Ultra plan, Ollama Cloud, OpenCode Go, local llama.cpp GGUF, and LM Studio models in Claude Code's /model picker. Use for gateway setup, login,
  model visibility, routing, or failures.
---

# model-gateway

Two local processes give Claude Code native access to the user's subscription models:
`claude-code-proxy` (signs in to each provider and translates the Anthropic Messages API for its
providers: codex, kimi, cursor, grok, muse, opencode, vertex, gemini, antigravity, ollama, local, and lmstudio) and a shim router this plugin owns.
`ANTHROPIC_BASE_URL` points at the shim. The shim's `/v1/models` advertises every model the
proxy's own `/v1/models` lists, as `claude-<proxy id>` (`claude-gpt-6-sol[1m]`, `claude-kimi-k3`,
`claude-glm-5.3`, `claude-opencode-go/kimi-k2.6`, `claude-cursor-agent`, `claude-gemini-4-argon[1m]`,
`claude-vertex/anthropic/claude-opus-5-5[1m]`, `claude-gemini/gemini-4-carbon[1m]`, `claude-antigravity/gemini-4-carbon[1m]`, `claude-ollama/gemma4:31b`, `claude-local/gguf`, `claude-lmstudio/qwen3-coder-30b`), because Claude Code's
model discovery drops ids that don't start with `claude`/`anthropic`. That prefix is shared with
the real Anthropic ids, so the prefix never decides a route. The rest of the id does: `gpt-*` is
Codex, an id the proxy's listing attributes to a provider goes un-prefixed to the proxy, a
measured `grok-*` row (4.5, 4.6, 4.7) goes to this plugin's own Grok backend, Grok 4.7 Fast, the measured
`muse-*` rows, the Vertex AI, Gemini API and Google AI Ultra plan policy rows, the local GGUF row, and the LM Studio rows go to the proxy (only the proxy serves them), and everything else
passes through to api.anthropic.com with the user's normal claude.ai login. The proxy's
Claude-style aliases (`haiku`, `sonnet`, `opus`, `fable`, `claude-*`) are never advertised or
routed to it: behind the gateway those names are real Claude models.

All commands: `node ~/.claude/model-gateway/model-gateway.js <command>`. SessionStart recreates this stable launcher from Claude Code's installed-plugin registry, so it follows upgrades and falls back to an installed downgrade; it reports a missing install directly.

## Recovery before a model request

The gate guards router health only (owned listener, installed serving version and `/healthz`); a Codex-only auth or upstream failure never blocks a prompt and stays visible in `doctor` and per-request errors. A healthy current router costs one local health request (750 ms timeout) and PID-record reads, without loading the recovery CLI or taking its lifecycle lock.

Wiring installs owned readiness hooks in that wiring's settings scope. Project wiring adds no global hooks; opt-in user fallback gets user-scope hooks. They use the stable launcher even when the project has no enabled plugin. `setup`, updater `setup --preserve-wiring`, and `ensure` migrate registered wiring without wiring new directories. Restart Claude Code after migration so it loads the hooks.

SessionStart `startup|resume` attempts early recovery but cannot block a prompt. UserPromptSubmit synchronously checks readiness and attempts bounded recovery before model access. The recovery child has a 25-second deadline; the hook has a 35-second timeout. A refusal (exit 2 with guidance) asks the user to fix the local problem and resubmit. A gate the host could not run at all lets the prompt through, so a prompt is never dropped without a message. `recover` restores readiness without changing settings, pins or caches; `start` and `setup` explicitly resume an intentional stop. `stop` persists across reboot and upgrades, and automatic recovery honors it.

Maintenance `setup --preserve-wiring` preserves intentional stop, including acquisition failures, and never starts a stopped gateway. Intentional stop is cleared once an explicit `start` or `setup` creates the supervisor process and records its PID; a launch that fails before that, including a spawn that yields no PID, leaves it stopped, and a PID-record failure after a successful spawn leaves both the marker and the process, so the next automatic path still refuses. A non-gateway effective endpoint is a cheap no-op before CLI resolution, even without an installed plugin. An absent `enabledPlugins` entry leaves recovery active; an explicit effective `false` for `model-gateway@eigenwise-toolshed` disables recovery without starting, stopping or touching gateway state. Project-local settings take precedence over project settings, then user settings; process endpoint env wins over settings endpoints. The disable notice names re-enabling the plugin or unwiring. `doctor` reports explicit plugin disable.

A non-gateway effective endpoint bypasses recovery. Host-disabled hooks and supervisor death inside an active turn, including subagents or compaction, are outside prompt-gate coverage. Do not promise recovery for those paths. Use stable `start`, `recover`, `doctor`, or `env --remove` locally when model access is unavailable. `doctor` reports gate presence, stop state and diagnostic paths. Unwire every registered scope before removing the plugin; remove project wiring with `env --remove` and user fallback with `env --remove --write-user`.

## First-time setup

Project-local wiring is the standard setup. `env --write-project` writes the current project's `.claude/settings.local.json`, so the gateway stays configured for this project's sessions and executor worktrees without putting a machine-local endpoint in a committed file. `setup` uses the same project-local target by default.

`env --write-user` remains an opt-in shared fallback for people who deliberately want one gateway URL in `~/.claude/settings.json` across every project. Claude Code gives a current project's `settings.local.json` higher precedence, so `doctor` marks the winner `[effective]`, names both files, and says that project-local wiring wins when their gateway modes disagree.

The first-run order matters:

1. Install Model Gateway at the recommended project scope.
2. Reload plugins so the new skill is available.
3. Invoke this skill and run `setup`.
4. If setup says sign-in is needed, have the user complete `login`, then run `setup` again. The second setup finishes the download, wiring, and project confirmation.
5. After the project wiring is confirmed, tell the user to fully restart the Claude Code process for this same project before selecting a model.

A plugin reload alone does not reload settings or the picker cache. Do not tell the user to select a new row until that full restart is complete.

The SessionStart hook injects a one-line nudge while the gateway is in any half-configured
state; act on it. The nudge still appears for a Codex auth problem, and does not block prompts. The user sees that same line in the transcript, because a state only they can fix used to
reach the model alone. Anything routine stays out of it, and the hook always exits 0 so the line survives:
run `ensure` yourself when you need an exit code. SessionStart waits at most 12 seconds for a newly started
gateway, then leaves its supervisor to finish in the background so it stays inside Claude Code's hook budget. `setup` is one-shot and idempotent: it downloads the claude-code-proxy binary
(sha256-verified) and starts everything. Re-running it later is also the upgrade path. Worker hot-replacement accepts the current CLI or a non-older version-shaped sibling under the same lexical and resolved parent directory. This checks filesystem layout, not marketplace registration; a development layout with the same structure can also satisfy it.

Setup fails before extraction when the required checksum asset is absent, its download fails, its contents are invalid or name a different archive, or the archive digest does not match. Report the verification failure; never skip the checksum check or run the unverified download.

Setup finds the latest release through the GitHub API, authenticated when a token is available: `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token --hostname github.com`. Without one the call is anonymous, and GitHub allows 60 anonymous calls an hour per IP address, which a busy machine can spend. A 403 or 429 from an anonymous call is that limit: tell the user to set `GH_TOKEN` or run `gh auth login`, or to retry after GitHub's reset time. The token is sent only to the API, never to the asset download or across a redirect to another host. Never print it.

Use the bundled lifecycle commands for restarts and drains. They authenticate with the per-user `~/.claude/model-gateway/control-token` file. Never print or copy this secret into a conversation, request body, or settings file. Browser-origin lifecycle requests are refused, and a replacement worker must be this CLI or a non-older sibling within the same resolved plugin cache. Development checkouts cannot hot-switch to unrelated installations. After updating, restart the calling Claude Code process to load the current control protocol. These controls do not authenticate inference requests to the separate proxy or protect against a process with the same OS-user access.

```bash
node ~/.claude/model-gateway/model-gateway.js setup
# only if setup says sign-in is needed:
node ~/.claude/model-gateway/model-gateway.js login    # browser OAuth; --device for headless
node ~/.claude/model-gateway/model-gateway.js setup    # finishes the wiring
```

`login` opens the user's browser; they complete it themselves (suggest `! node ... login` if it
needs a real TTY). `env --write-project` writes this project's `.claude/settings.local.json`.
Use `env --write-user` only when the user wants a shared fallback across projects. If both are
present, project-local wiring wins: `doctor` marks it `[effective]`, names the shadowed user file,
and fails when their gateway modes differ. All wiring changes apply to new Claude Code sessions,
so restart after the write. The Codex rows appear in `/model` labeled "From gateway".

The winning `ANTHROPIC_BASE_URL` source follows Claude Code's precedence: process environment,
current-project `.claude/settings.local.json`, project `.claude/settings.json`, then user
`~/.claude/settings.json`. A process export always wins, so settings writes cannot replace it.

When `doctor` or SessionStart says that process env shadows a wired settings file, Model Gateway is
bypassed. If the user controls the Claude Code CLI launch, they can correct or unset
`ANTHROPIC_BASE_URL`, then restart. If the host replaces that value, use the supported Claude Code CLI
on the wired project instead. Model Gateway does not support Desktop routing under forced overrides on
Windows or macOS, and settings, parent, or User-scope edits cannot be promised to win.

`env --write-user --reconcile` is confirmation-gated. Plain `env --write-user` writes the shared
user fallback, then lists recorded projects whose local URL differs without changing their files.
The confirmed command removes only Model Gateway-owned keys from those other projects'
`.claude/settings.local.json` files: its base URL, the three Claude alias pins, and static gateway
flags whose values equal plugin defaults. Alias pins are removed only when their values are gateway-owned; other pins survive and are named. It leaves unrelated settings alone, skips projects already
agreeing, cannot change `process.env`, and needs a restart to affect a new session.
Discovery needs Claude Code v2.1.129+; `models` shows exactly what the shim advertises. Claude Code
only refetches gateway discovery when it has an API-key credential. OAuth subscriptions do not give it
one, so Model Gateway writes Claude Code's discovery cache whenever its advertised list changes, but
only from a list the proxy answered. The shim and the CLI create the cache only where they can see the
gateway wired (their own environment, the settings of the directory they run in, or the user-level
`~/.claude/settings.json`). Once a cache
carrying the gateway's base URL exists they keep it current from any directory, because Claude Code
reads the cache only when that base URL equals the session's `ANTHROPIC_BASE_URL`; a cache written for
another base URL is never replaced by a caller that sees no wiring. A session reads the cache when it
starts, so a row the proxy renamed or dropped stays in an open session's `/model` until that session
restarts. While the proxy is unreachable the shim serves `models.json` or its
built-in list, keeps the previous cache, retries the proxy on its next refresh tick, and `status` says
`fallback catalog (proxy unreachable)`. `setup --preserve-wiring` (what the Toolshed updater runs) never
wires the directory it runs from.

Restart remains necessary to surface new rows in `/model`: Claude Code reads the picker cache once at
session start. `/reload-plugins` does not reload it. Restoring or refreshing auth on an already-wired
install needs no restart of the current Claude Code process: the proxy is a separate process, so once `login` + `setup` re-authenticate it,
the next request routes through cleanly. Settings, discovery-cache, plugin, or model-row changes do need a full restart of the affected project process. Keep these two recovery paths separate. The shim supervisor also probes the proxy's `/healthz` endpoint
(which must answer `{"ok":true}`) while it runs, confirming a failed probe through a fresh connection before restarting an unavailable proxy with single-flight bounded backoff. It does not probe `/v1/models`, because the proxy re-reads live model catalogs (LM Studio, Ollama Cloud) inside that request and a slow upstream is not a dead proxy; readiness still reads `/v1/models`, so `proxy-down` there with a healthy `/healthz` means a slow catalog, not a pending restart, and `recovered` in the log means `/healthz` answers, which can precede the model listing. It leaves a healthy proxy
alone. Recovery output remains in `~/.claude/model-gateway/logs/guardian.log`; bounded lifecycle records in
`~/.claude/model-gateway/logs/lifecycle.jsonl` identify supervisor, worker, and proxy PIDs, orderly
stop/restart requests, observed exits, and recovery outcomes. Use `doctor` to print the evidence path and
the last observed exit. An OS termination or force-killed supervisor may leave no final record, so treat an
absent exit record as absence of evidence, not a clean shutdown. Cleanup accepts a PID record whose start time matches even when the live command line is unavailable, and deletes a record only when a readable command line contradicts it; it never stops a reused PID. On Windows, an unavailable command line can mean the process is elevated, so `doctor` names the condition and `stop` or `setup` must run from a session with the same privileges. Proxy recovery stops a listener using the shared proxy binary only
when the live process tree proves it descends from the recovering supervisor. A matching shared binary alone
never proves ownership. A failed `/healthz` check gets one fresh-connection confirmation before recovery can stop an owned listener; a healthy confirmation resets recovery without stopping or starting the proxy. This matters when an agent is mid-orchestration
(e.g. dispatching Codex subagents through the gateway): do not tell the user to restart Claude Code just to
bring auth back, or you kill the session that was about to use it.

## Anthropic discovery and catalog pins

Anthropic inference requests start a background catalog refresh when its one-hour cache is absent or stale, using only allowlisted caller credentials in memory. Authenticated `/v1/models` requests also refresh it. Successful refreshes immediately write Anthropic rows first to `~/.claude/cache/gateway-models.json`, followed by Codex/Grok rows; `ensure` also merges the cached catalog into discovery. Upstream display names and policy-defined picker aliases are preserved. Inference never waits for discovery. Failures retain cached rows and `doctor` reports the last refresh error. After one normal Claude turn through a wired gateway, check that the picker cache lists `claude-fable-5-2` (when upstream advertises it), then fully restart Claude Code to load the new picker rows. The next `ensure` advances forward-only default pins; explicit overrides stay unchanged. No credentials are saved.

SessionStart (`ensure --quiet`) and updates compare cached same-family versions with pin defaults and synchronize registered gateway-owned settings. Newer active versions advance defaults; older or retired versions do not. Explicit overrides always survive catalog updates. When an override trails the catalog, `ensure`, `doctor` and `status` name both versions and the `pin --<alias> default` recovery. The temporary Fable 5.2 workaround is an explicit override too: its owner must remove it with `pin --fable default` after upgrading to follow future catalog releases. Do not delete overrides automatically.

## Selecting models

- `/model` picker: rows like "GPT-6.1-sol (Codex)", "Grok 4.5", "kimi-k3 (Kimi)", "muse-spark-1.3 (Muse)", "gemini-4-argon (Vertex AI)", "gemini/gemini-4-carbon (Gemini API)", "antigravity/gemini-4-carbon (Google AI Ultra plan)", "ollama/gemma4:31b (Ollama Cloud)", "glm-5.3 (OpenCode)", "cursor-agent (Cursor)", "local/gguf (Local GGUF)", and "lmstudio/qwen3-coder-30b (LM Studio)".
- Typed: `/model claude-gpt-6.1-sol[1m]`, `/model claude-grok-4.5[1m]`, or `/model claude-kimi-k3`. The picker and Sidequest catalog emit those exact ids. The suffix and `claude-` prefix are stripped before routing to the proxy or Grok.
- **Fable row behind the gateway**: with a custom base URL, Claude Code (inspected 2.1.322) lists the rows Anthropic's bootstrap sends, cached in `~/.claude.json` `additionalModelOptionsCache`, instead of its own Fable row, and that row can still be an older Fable (`claude-fable-5-1[1m]` labelled "Fable"). The bootstrap goes to api.anthropic.com directly, so the gateway cannot change it. Two supported levers fix the picker with no user action after update and restart: the wiring writes `ANTHROPIC_CUSTOM_MODEL_OPTION` (+`_NAME` "Fable", `_DESCRIPTION`) set to the effective Fable pin (newest catalog Fable, else the CLI's detected Fable), and the shim advertises any cached server row older than its family's pin under the same id as "<name> (previous)", which replaces the server row. Result: one "Fable" row on the current model, an honestly labelled previous row, and all Codex/Grok rows. Registered projects holding the Fable pin get the option at the next `ensure`; a user's own `ANTHROPIC_CUSTOM_MODEL_OPTION` value is never rewritten or removed. `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL` would restore Claude Code's own rows but switches gateway discovery off, so it is not used.
- **/model check**: `doctor` compares the first row named Fable, Opus and Sonnet behind the gateway with Claude Code's own rows (stream-json initialize, hooks disabled, no model request) and fails when one runs an older model or no Codex/Grok row is listed. `ensure` runs the same check once per `claude --version`, records it in `~/.claude/model-gateway/picker-guard.json`, and repeats a recorded failure as a SessionStart notice. A "(previous)" row is reported as an upstream note, not a failure.
- Kimi, Cursor, OpenCode Go, proxy-only Grok rows (`grok-composer-2.5-fast`), and the Vertex AI rows outside the policy table have no measured window, so they are advertised at Claude Code's 200k unknown-model window with no `[1m]` alias and no synthetic 413 sentry. A backend context-length error is still normalized to a 413 `request_too_large`, so Claude Code compacts. The Codex-only parts stay Codex-only: OpenAI rejection blocking, the ChatGPT sign-in rewrite, the empty-completion answer, and tool-schema adaptation. Plan-mode tools are hidden from every non-Claude model, and from every other row the proxy serves too: a Claude model reached through Vertex AI (`claude-vertex/anthropic/*`) loses them like any proxy row unless `CODEX_GATEWAY_KEEP_PLAN_TOOLS=1` is set where the gateway starts.
- Sign-in for those providers belongs to the proxy, not to `login`: `"~/.claude/model-gateway/bin/claude-code-proxy" <kimi|cursor|grok|muse|antigravity> auth login`. OpenCode Go takes an API key from `CCP_OPENCODE_API_KEY` or `OPENCODE_API_KEY` where the gateway starts, or `opencode.apiKey` in the proxy's `config.json`. The Gemini API and Ollama Cloud take an API key too and have no login (see **Gemini API** and **Ollama Cloud** below). Vertex AI has no proxy login: it uses Google Application Default Credentials and a Google Cloud project (see **Vertex AI** below). The local GGUF row has no sign-in at all: its readiness is whether the llama-server answers (see **Local GGUF** below). LM Studio rows have none either: their readiness is whether LM Studio's server answers, with an API token only when that server requires one (see **LM Studio** below). `doctor` prints `proxy <provider> auth:` for each listed provider (`proxy local server:` and `proxy lmstudio server:` for those two), and the Sidequest catalog carries a readiness entry per provider built from the same checks. Grok rows in the catalog report the Grok CLI sign-in this plugin's backend uses, even for the proxy-only Grok row.
- `lib/runtime.js`'s exported `MODEL_WINDOW_POLICY` is the sole authority for gateway backend windows, picker aliases, advertised windows, and sentry mode. GPT-6.1 Sol, GPT-5.6 Sol, Terra, Luna, and GPT-6 Astra are measured rows. GPT-6.1 Sol is the default Codex model; GPT-6 Astra is reserved for frontier or high-stakes tickets. GPT ids absent from the table are deliberately advertised through its explicitly unmeasured 920k default, rather than silently inheriting a window. Grok 4.5, 4.6, and 4.7 are 500k rows with a `[1m]` picker alias and the shared synthetic-413 sentry. Grok 4.7's 500k comes from models.dev and the Grok CLI catalog, not from a live probe. The Grok CLI defaults to 256k, but its README calls that an auto-compact threshold with 500k selectable, not a backend limit; input above 200k bills at twice the rate, so a user who wants to stay below it sets `context-window --grok` or `--grok-compact-at`.
- **Grok 4.7 Fast** (`claude-grok-4.7-fast[1m]`, and `claude-grok-4.7-build-fast[1m]` for the same model) is served only by claude-code-proxy, which sends both upstream as `grok-4.7-build-fast`. The rows appear when the proxy's `/v1/models` lists them; the claude-code-proxy `grok-4.7-fast` branch adds them. They are 500k policy rows, Grok 4.7's window, with `transport: 'proxy'`, the `[1m]` alias, and the synthetic-413 sentry, and the Grok `context-window` cap and `--grok-compact-at` apply to them. Fast bills at twice the standard rate (1.5 times for long-context requests) and needs a Grok Build plan, so do not pick it for routine work. `service_tier` does not select Fast; the model id does.
- **Muse** (`claude-muse-spark-1.3[1m]`, `claude-muse-spark-1.2[1m]`, `claude-muse-wonder-1.0[1m]`, `claude-muse-wonder-full-1.0[1m]`, `claude-muse-ember-1.0[1m]`) is Meta's Muse Code, served only by claude-code-proxy's `muse` provider, which is on the proxy's `dev` branch and not yet released. The rows appear when the proxy's `/v1/models` lists them. They are policy rows with `backend: 'muse'` and `transport: 'proxy'`; the 1,007,997 window comes from the proxy's provider docs, not a live probe. They take the `[1m]` alias, advertise 1,000,000, and use the synthetic-413 sentry at 967,997 (backend window minus 40000). No `context-window` flag covers Muse. Sign in with `claude-code-proxy muse auth login` (a Meta device-code login; it does not refresh and its lifetime is unknown, so run login again when a request reports that the login is no longer valid). `muse auth status` exits 1 when a new login is the fix and 2 when Meta's key service could not answer, which `doctor` reports as `MISSING` and `status unavailable`. The `muse-*-contributor` ids are OpenCode Go's, not Muse's, and stay 200k OpenCode rows. `setup` replaces the proxy binary whenever the latest release's version differs from the installed one, so a dev build loses its Muse rows if a later release without Muse is installed over it.
- **Vertex AI** rows come from claude-code-proxy's `vertex` provider, which is on the proxy's `dev` branch and not yet released; they appear when the proxy's `/v1/models` lists them, and `setup` replaces a dev build the same way it does for Muse. The proxy lists a Gemini model under its bare id and again as `vertex/<id>`, every other family as `vertex/<publisher>/<id>` (`anthropic`, `xai`, `openai`, `meta`, `mistralai`, and the `-maas` managed open models), and each `vertex.endpoints` entry of its `config.json` as `vertex/endpoint/<name>`. Picker ids are `claude-` plus that id: `claude-gemini-4-argon[1m]`, `claude-vertex/anthropic/claude-opus-5-5[1m]`, `claude-vertex/xai/grok-4.7[1m]`, `claude-vertex/mistralai/codestral-2`, `claude-vertex/endpoint/<name>`. The picker and the Sidequest catalog carry one row per Gemini model, the bare one; `claude-vertex/<gemini id>[1m]` is not advertised but still routes when typed. A `claude-vertex/anthropic/*` row is Claude served by Google Cloud through the proxy; it is not the api.anthropic.com passthrough that plain `claude-*` ids keep. An id the proxy did not list and the policy table does not hold, such as `claude-vertex/ai21/x`, is not a proxy route and goes to api.anthropic.com like any unknown id.
  - Windows: 51 registered ids are policy rows with `backend: 'vertex'` and `transport: 'proxy'`. From models.dev's `google-vertex` catalog (2026-11-12, and 2026-11-25 for `gemini-4-hydrogen` and `gemini-4-neon`): every registered Gemini model 1,048,576, except `gemini-3.8-flash-cyber`, which models.dev lacks and whose 1,048,576 comes from Google Cloud's model page (read 2026-12-09); Claude Fable 5, 5.1, 5.2, Opus 4.6 through 5.5, Sonnet 4.6, 5, 5.5, and Haiku 5.5 1,000,000; Grok 4.6 and 4.7 524,288; Grok 4.20 (both ids) 2,000,000; GLM 5.2 1,000,000; Gemma 4 262,144; Llama 4 Maverick 524,288; Llama 4 Scout 1,310,720. From the input limits the proxy's Vertex AI page quotes from Google: OpenAI 922,000 and Muse 1,048,576. None is a live probe. These rows take the `[1m]` alias, advertise the backend window capped at 1,000,000, and use the synthetic-413 sentry at the backend window minus 40000.
  - Priority PayGo: the proxy also lists `gemini-4-argon-fast`, `gemini-4-carbon-fast`, `gemini-4-hydrogen-fast`, `gemini-4-neon-fast`, and `gemini-3.8-flash-cyber-fast`, bare and as `vertex/<id>` (the picker shows the bare one). The proxy forwards the same model with the request header `X-Vertex-AI-LLM-Shared-Request-Type: priority`, which asks Vertex AI for its Priority PayGo tier. These ids have no row of their own: like Codex tier ids they share their model's row and sentry state (`claude-gemini-4-carbon-fast[1m]` is a 1,048,576 row), so a session can switch between a model and its `-fast` name within one spelling. The bare and `vertex/` spellings keep separate sentry state, so a switch from `claude-vertex/gemini-4-carbon-fast[1m]` to `claude-gemini-4-carbon[1m]` starts the new name's usage at zero. Priority PayGo bills above the standard rate, so do not pick a `-fast` row for routine work. Google documents it for the `global`, `us`, and `eu` locations; a project with Provisioned Throughput spends that first; and when Vertex AI has no priority capacity it serves and bills the request at the standard tier without an error, which neither the proxy nor the gateway reports. On every other Gemini id `-fast` is part of the id, not a tier.
  - Gemini 3.8 Flash Cyber (`claude-gemini-3.8-flash-cyber[1m]`) is Gemini 3.8 Flash post-trained for security work. Google serves it only to Google Cloud projects on its allowlist, and only in the `global` location and the `us` multi-region. A project without access, or a proxy whose Vertex location is a single region, gets Google's error on every request while the row is still listed; that is not a gateway or proxy fault. Google answers a project without access with HTTP 404 `NOT_FOUND` (`Publisher model ... was not found or your project does not have access to it`), which the proxy passes on as a 404 `invalid_request_error` saying the model `is not available in project <project> / location global`; it reads like a wrong model id, but the id is right and the fix is Google's allowlist (the Fairwind Program or a Google account team), not a retry or another spelling (seen 2026-12-09, with `gemini-3.8-flash` answering on the same project and location). For a regional location the fix is a proxy location override, `CCP_VERTEX_LOCATION_OVERRIDES=google/gemini-3.8-flash-cyber=global`, in the environment the proxy starts in.
  - Every other Vertex AI row is an unmeasured 200k row with no alias and no sentry: Mistral and `gpt-oss` (documented at 128k to 131k), Grok 4.3 and the two dated Claude ids (200k), DeepSeek (no documented window), deployed endpoints, and any id the proxy lists later. For a model that takes less than 200k the backend's own overflow error is the only compaction signal, and the gateway turns it into a 413 only when its text matches a context-length pattern (`context window`, `context length`, `input exceeds`, `prompt token count`, `too many tokens`, or Gemini's `The input token count (N) exceeds the maximum number of tokens allowed (M)`).
  - No `context-window` flag covers Vertex AI, and Codex's 272000 cap does not apply to `claude-vertex/openai/*`.
  - Credentials: Vertex AI has no subscription. Requests are billed pay-as-you-go to a Google Cloud project, with Google Application Default Credentials (`gcloud auth application-default login`, or `GOOGLE_APPLICATION_CREDENTIALS`) and a project (`vertex.project` in the proxy's `config.json`, or `CCP_VERTEX_PROJECT` or `GOOGLE_CLOUD_PROJECT` where the gateway starts). `claude-code-proxy vertex auth login` only prints the gcloud hint and exits 2; never send a user to it.
  - `vertex auth status` exits 0 when credentials and settings resolve, 1 when the settings are valid but no access token was obtained (no credentials, expired credentials, or Google unreachable, so an offline machine reports it too), and 2 when a setting is missing or invalid (an unset project most often, also a bad location, base URL, location override, or `vertex.endpoints` entry); 2 wins when both apply. `doctor` prints `proxy vertex auth: authenticated`, `MISSING (...)` with the gcloud command, or `NOT CONFIGURED (...)` naming the project settings, and `status unavailable` when the status did not answer within 15 seconds. The status requests a real token each time, and without a credentials file it waits on Google's metadata server, so the gateway does not start it at all when no project is set in `CCP_VERTEX_PROJECT`, `GOOGLE_CLOUD_PROJECT`, or `vertex.project`: that case is `NOT CONFIGURED` directly. The catalog's `providers.vertex.state` is `ready`, `auth-missing`, `config-invalid`, or `auth-unknown`; `config-invalid` belongs to Vertex AI, the Gemini API, the Google AI Ultra plan, the local GGUF row, and LM Studio only. A machine that never configured Vertex AI reports `NOT CONFIGURED`, which is not a fault.
  - The status runs in the checking process's environment, as the OpenCode key check does. A project set only in a shell variable can read as `NOT CONFIGURED` from a hook while the running proxy has it, or the reverse; `vertex.project` in `config.json` is read the same way by both. The status does not show whether a partner or open model is enabled in Model Garden; only a request does.
  - Per-family behaviour (locations, Claude beta headers, hosted tools the upstream refuses, deployed endpoint setup) is the proxy's, documented on its Vertex AI provider page.
- **Gemini API** rows (`claude-gemini/<id>[1m]`, label `Gemini API`) come from claude-code-proxy's `gemini` provider, which is on the proxy's `dev` branch and not yet released; `setup` replaces a dev build the same way it does for Muse. The provider sends requests to Google's Interactions API with a Gemini API key from Google AI Studio; Google ties each key to a Google Cloud project and bills paid usage to that project. It is not Vertex AI (Application Default Credentials and a project; the bare `claude-gemini-*` ids without the slash) and not the Google AI Ultra plan (a browser sign-in and the subscription's quota). The proxy lists `gemini/gemini-4-carbon`, `gemini/gemini-4-hydrogen`, and `gemini/gemini-4-neon`. `gemini/gemini-4-argon` still routes in the proxy but is not listed (Google deprecated it and routes it to Carbon at Carbon's rates from 2026-12-15), so the gateway has no row for it.
  - **The `google-ai` name now means nothing.** claude-code-proxy used it for the Google AI Ultra plan provider until dev 38881d9 (now `antigravity`) and for this provider until dev b56c62e (now `gemini`), with no alias either time, and no longer accepts `google-ai/<id>` as a model name. A `claude-google-ai/*` id saved earlier (a settings `model`, a pin, a Sidequest route or slug such as `google-ai-gemini-4-carbon`) matches no proxy model, so the gateway sends it to api.anthropic.com, which does not serve it. Re-point it to `claude-gemini/*` for the Gemini API (slug `gemini-gemini-4-carbon`) or to `claude-antigravity/*` for the plan; the two Orchestrator ids exist only under `claude-antigravity/`. A listing that still shows `google-ai/` rows comes from a proxy process started before the rename: restart the proxy before judging the rows.
  - Windows: the three listed ids are policy rows with `backend: 'gemini'`, `transport: 'proxy'`, the `[1m]` alias, a 1,048,576 backend window advertised at 1,000,000, and the synthetic-413 sentry at the backend window minus 40000. The figure is the models.dev catalog's for the Gemini API, because the proxy's page documents no context window; it is not a live probe. How the Interactions API words its refusal of a long prompt has not been observed, so do not assume the backend's own overflow error becomes a 413 here: the sentry is the only compaction trigger these rows rely on. No `context-window` flag covers these rows.
  - Credentials: an API key, read by the proxy in this order: `CCP_GEMINI_API_KEY`, `GEMINI_API_KEY` (both where the gateway starts; the proxy inherits the gateway's environment), then `gemini.apiKey` in the proxy's `config.json`. `GOOGLE_API_KEY` is not read, and neither are `CCP_GOOGLE_AI_API_KEY` and `googleAi.apiKey`, the names before the rename: a key left there reads as no key. The proxy reads its Gemini API settings when it starts, so restart the gateway (`stop`, then `start`) after changing one. `claude-code-proxy gemini auth login` only prints the key instructions and exits 2; never send a user to it.
  - `gemini auth status` reads the settings without contacting Google and never prints the key. It exits 0 when a key is configured and 2 otherwise; it has no exit 1. With no key it prints `API key configured: false` before the error, and with an invalid setting it prints only the validation message, which is how the gateway tells the two apart. `doctor` prints `proxy gemini auth: API key present`, `MISSING (...)` naming the key settings, `NOT CONFIGURED (...)` for an invalid setting, or `status unavailable`. The catalog's `providers.gemini.state` is `ready`, `auth-missing`, `config-invalid`, or `auth-unknown`. `ready` only proves a key is configured and the settings are valid; it does not prove Google accepts the key. The status runs in the checking process's environment, as the OpenCode key check does.
  - `NOT CONFIGURED` means a `CCP_GEMINI_*` variable or a key of the `gemini` section is invalid; `gemini auth status` prints which. A Cloud Code PA base URL is refused there, because that endpoint belongs to the plan's `antigravity` provider. While a setting is invalid, every Gemini API request fails in the proxy with a 400.
  - Billing behaviour worth knowing when diagnosing: before the first response step the proxy can send a failed request again up to three times, and Google can bill each attempt. It never retries a 429, which can be the Gemini API spend cap rather than a rate limit. Thinking levels, output caps, timeouts and the recovery settings are the proxy's, documented on its Gemini API provider page.
- **Google AI Ultra plan** rows (`claude-antigravity/<id>[1m]`, label `Google AI Ultra plan`) come from claude-code-proxy's `antigravity` provider (called `google-ai` until its dev commit 38881d9), which is on the proxy's `dev` branch and not yet released; `setup` replaces a dev build the same way it does for Muse. The provider serves Gemini on the quota of the user's own Google AI Ultra subscription through Cloud Code PA, the endpoint Google's Antigravity CLI (`agy`) uses; it is not Vertex AI and bills no Google Cloud project. Its fixed list carries the `antigravity/` prefix because the bare Gemini ids are Vertex AI's: `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-pro-orchestrator-carbon`, and `gemini-pro-orchestrator-neon`. An Orchestrator row is one request to that model; the proxy runs no second model, and every effort is sent as `HIGH`. Gemini 4 Argon is not on this list.
  - Tell the user before they sign in: Google's Antigravity terms forbid reaching the service with third-party software such as this proxy and name account suspension or termination as the consequence; the proxy's provider page quotes the clause, and Google's own advice for third-party agents is an API key, which is what the Gemini API rows use.
  - Windows: the five listed ids are policy rows with `backend: 'antigravity'`, `transport: 'proxy'`, the `[1m]` alias, and the synthetic-413 sentry at the backend window minus 40000. Hydrogen, Carbon and the Carbon orchestrator are 1,048,576 rows (Google's model list) advertised at 1,000,000. Neon and the Neon orchestrator are 512,000 rows, because Google's Antigravity documentation gives Gemini 4 Neon up to 512K (read as the smaller 512,000), below the model list's figure. The proxy passes Google's refusal of a long prompt on as a 400 with Google's text, which the gateway turns into a 413 only when it carries Gemini's usual wording, so the sentry is the dependable compaction trigger and a window set too high could strand a session. None is a live probe. `antigravity/gemini-pro-orchestrator` (Google's own id for the Carbon orchestrator) and other prefixed ids route in the proxy but are not listed, so the gateway has no row for them. No `context-window` flag covers these rows. The proxy caps output at 65,536 tokens.
  - Sign-in: `"~/.claude/model-gateway/bin/claude-code-proxy" antigravity auth login` (a browser sign-in with a loopback redirect; paste the final URL when the browser is on another machine). With no proxy sign-in and `CCP_CONFIG_DIR` unset, the proxy reuses an existing `agy` sign-in. The proxy signs in as Antigravity CLI's OAuth client by default, which Google can restrict; `CCP_ANTIGRAVITY_CLIENT_ID` and `CCP_ANTIGRAVITY_CLIENT_SECRET` (or `antigravity.clientId` and `clientSecret` in the proxy's `config.json`) replace it. A sign-in stored while the provider was called `google-ai` is not read or moved: sign in again.
  - `antigravity auth status` reads the stored sign-in without contacting Google. It exits 0 when signed in, 1 when there is no sign-in, and 2 when the stored sign-in cannot be used (issued to another OAuth client than the one in use, an older DPoP-bound sign-in, or an unreadable credential store) or an `antigravity` setting is invalid; `auth status` prints which. `doctor` prints `proxy antigravity auth: authenticated`, `MISSING (...)` with the login command, `NOT CONFIGURED (...)` naming the causes of exit 2, or `status unavailable`. The catalog's `providers.antigravity.state` is `ready`, `auth-missing`, `config-invalid`, or `auth-unknown`. A `ready` sign-in only proves a stored sign-in for the OAuth client in use; it does not prove Google accepts it or that the plan allows a model. A daily limit, or a 429 for a model outside the plan, comes back from the proxy with `x-should-retry: false`, so Claude Code stops instead of retrying; switch model or provider.
- **Ollama Cloud** rows (`claude-ollama/<name>`, label `Ollama Cloud`) come from claude-code-proxy's `ollama` provider, which is on the proxy's `dev` branch and not yet released; `setup` replaces a dev build the same way it does for Muse. The proxy forwards Claude Code's Messages request to Ollama Cloud's Anthropic-compatible `/v1/messages` with an Ollama API key, changing only the model name and a missing `max_tokens`.
  - Rows: the proxy reads Ollama's `/api/tags` with the key (kept 300 s; a failed read is answered from memory for 30 s) and lists every model it can answer as `ollama/<name>`, tag included, so the rows follow what Ollama serves and no gateway release is needed for a new model. The picker id is `claude-ollama/<name>` (`claude-ollama/gemma4:31b`); the Sidequest slug strips the provider namespace and turns the colon into a dash (`ollama-gemma4-31b`). The `ollama/` prefix is what selects Ollama: `glm-5.3-flash` and `kimi-k2.7-code` without it are OpenCode Go models and `kimi-k3` a Kimi model, so never drop the prefix when re-pointing a route.
  - Windows: Ollama documents no window per model and the gateway has no policy row or probe, so every row is an unmeasured 200k row with no `[1m]` alias and no synthetic-413 sentry. How Ollama words its refusal of an over-long prompt has not been observed, so do not assume it becomes a 413. A model's real limit is the `<family>.context_length` in Ollama's `POST /api/show` (`gemma4:31b` reported 262144 on the proxy's page); for a model below 200k, have the user start the session with `CLAUDE_CODE_AUTO_COMPACT_WINDOW` at or below that limit. No `context-window` flag covers these rows.
  - Credentials: an API key created at https://ollama.com/settings/keys, read by the proxy in this order: `CCP_OLLAMA_API_KEY`, `OLLAMA_API_KEY` (both where the gateway starts; the proxy inherits the gateway's environment), then `ollama.apiKey` in the proxy's `config.json`. A value of only whitespace counts as unset. The proxy reads its Ollama settings when it starts, so restart the gateway (`stop`, then `start`) after changing one. `claude-code-proxy ollama auth login` only prints the key instructions and exits 2; never send a user to it.
  - On by default: an `OLLAMA_API_KEY` exported for other tools where the gateway starts is used, so these rows appear and the proxy reads Ollama's list with that key. `CCP_OLLAMA_ENABLED=0` or `ollama.enabled: false` turns the provider off, and its `ollama/` names are then unknown models. Without a key the proxy sends nothing to Ollama and lists no Ollama model, so the provider is absent from the catalog.
  - `ollama auth status` reads the settings without contacting Ollama and never prints the key. It exits 0 with a key (and names its `Source:`) and 2 otherwise; it has no exit 1. With no key it prints `API key configured: false` first; an invalid setting (a base URL that is not `https`, or plain `http` to a non-loopback host, or one with a path) and a turned-off provider print only their message, so the gateway reads the first as `auth-missing` and the other two as `config-invalid`. Since the proxy lists no Ollama model in those states, they show up when `doctor` runs in another environment than the gateway's. `doctor` prints `proxy ollama auth: API key present`, `MISSING (...)` naming the key settings, `NOT CONFIGURED (...)` naming `CCP_OLLAMA_BASE_URL` and `CCP_OLLAMA_ENABLED`, or `status unavailable`; the catalog's `providers.ollama.state` is `ready`, `auth-missing`, `config-invalid`, or `auth-unknown`. `ready` only proves a key is configured and the settings are valid; a key Ollama rejects shows as a 401 on the request, with the setting that supplied it.
  - Slow listing: the proxy reads Ollama's list inside its own `GET /v1/models`, and a read waits up to 3 s. The supervisor judges the proxy alive from `/healthz`, which touches no provider, so a slow ollama.com never restarts the shared proxy. The worker's readiness check still reads `/v1/models` with a 2 s timeout, so `proxy-down` can last as long as Ollama stays slow (the proxy caches a list only after a read completes), while a failed listing refresh keeps the last listing. Turning the provider off removes the wait.
- **Local GGUF** (`claude-local/gguf`, or `claude-local/gguf[1m]` when the server's context is above 200k) is a llama.cpp `llama-server` on this machine, reached through claude-code-proxy's `local` provider, which is on the proxy's `dev` branch and not yet released; `setup` replaces a dev build the same way it does for Muse. The proxy lists `local/gguf` only when `CCP_LLAMA_PORT` is set where the gateway starts (the proxy inherits the gateway's environment) and forwards it to `127.0.0.1:$CCP_LLAMA_PORT` as model `gguf`. Start the server first: `llama-server -m <model>.gguf --jinja --host 127.0.0.1 --port <port>`, with a GGUF instruction model whose chat template handles tools. No Hugging Face token and no sign-in are involved, and the gateway never downloads a model.
  - Window: the server's own `GET /props` (`default_generation_settings.n_ctx`, the context of one slot), read on every listing refresh, so a server restarted with another `-c` is picked up within a minute without a gateway restart. A server that stops answering on the same port keeps its last window so the picker id does not change; router mode reports 0 and the row stays an unmeasured 200k row. llama-server caps a slot at the model's training context, so `-c 65536` on a model trained at 40960 reports 40960, and the gateway uses the reported value. Every local row has `transport: 'proxy'`; from 32768 up it also has the synthetic-413 sentry at the window minus a third, at most 40000 (40960 compacts past 27307, 131072 past 91072), because the compaction request goes to the same small server. An overflow llama-server reports with its exact `n_ctx` never lowers that trigger, unlike the learned ceiling of a Codex row. Below 32768 there is no sentry: Claude Code's own first request measured 12,732 tokens (2.1.332, no MCP servers, 2026-11-25), so such a server cannot hold a session, and `doctor` warns. No `context-window` flag covers this row; llama-server's `-c` is the setting.
  - Overflow: llama-server answers an over-long prompt with HTTP 400 `exceed_context_size_error` carrying `n_prompt_tokens` and `n_ctx`, before any stream starts. The gateway answers 413 `request_too_large` with those counts as `(N tokens > M tokens)`, so Claude Code compacts. llama-server reports input tokens only in `message_start`, and the gateway merges a stream's usage so the sentry counts them.
  - Readiness: no proxy CLI call, since the proxy has no `local` command group. `doctor` prints `proxy local server: llama-server answering on 127.0.0.1:<port>, context <n> tokens`, `NOT RUNNING (...)` with the llama-server command, or `NOT CONFIGURED (...)` when `CCP_LLAMA_PORT` is unset or not a port, and adds `proxy local window: MISMATCH (...)` when the running gateway advertises a different window than `doctor` measured, which means the two environments name different ports. The catalog's `providers.local.state` is `ready`, `backend-down`, `config-invalid`, or `auth-unknown` (not probed in this process). Like the OpenCode key check, this reads the checking process's environment.
- **LM Studio** (`claude-lmstudio/<model key>`, or `claude-lmstudio/<model key>[1m]` when the model is loaded with a context above 200k) is a model downloaded into LM Studio, reached through claude-code-proxy's `lmstudio` provider, which is on the proxy's `dev` branch and not yet released; `setup` replaces a dev build the same way it does for Muse. The provider is on by default and expects LM Studio 0.4.1 or later with its server started (`lms server start`, or the app's Developer page) at `http://127.0.0.1:1234`. The proxy lists every LLM LM Studio has as `lmstudio/<model key>` (the key `lms ls` shows; it can contain `/`), leaves embedding models out, and forwards requests to LM Studio's own Anthropic-compatible `/v1/messages` untranslated. While a loopback server is stopped it lists the models on this machine's disk instead, so rows can be listed with the server down. Settings are read where the gateway starts (the proxy inherits the gateway's environment) or from the proxy's `config.json`: `CCP_LMSTUDIO_ENABLED` or `lmstudio.enabled` (off means not listed and not routed), `CCP_LMSTUDIO_BASE_URL` or `lmstudio.baseUrl` (a scheme, a host and a port only; `https` unless the host is loopback), and `CCP_LMSTUDIO_API_KEY`, then `LM_API_TOKEN`, then `lmstudio.apiKey` for a server with "Require Authentication" on. There is no sign-in, and the gateway never downloads or loads a model.
  - Window: LM Studio's `GET /api/v1/models`, read on every listing refresh (about once a minute) at the address and with the token the proxy uses. A row's window is the context its model is loaded with (`loaded_instances[].config.context_length`: the instance whose id is the model key, else the smallest loaded one), not `max_context_length`, and `parallel` does not divide it. A model that is not loaded has no window: its row is an unmeasured 200k row with no alias and no sentry until a refresh sees it loaded, and LM Studio loads it on the first request with that model's default context, which LM Studio decides per model and can be smaller than Claude Code's own first request (about 13k tokens). Load it first with `lms load <model key> --context-length <tokens>`, 32768 or more. A loaded row has `transport: 'proxy'` and the local GGUF row's sentry rule: from 32768 up the synthetic-413 sentry at the window minus a third, at most 40000; below 32768 no sentry, and `doctor` warns. A server that stops answering at the same address keeps its last windows so picker ids do not change. A model unloaded while the server runs goes back to the unmeasured row, so its picker id can lose `[1m]`; both spellings still route. No `context-window` flag covers these rows.
  - Overflow and usage: with its llama.cpp engine, LM Studio 0.4.28 answers a prompt longer than the loaded context with HTTP 500 when not streaming, and with HTTP 200 and an `error` event as the first frame when streaming. Both carry llama.cpp's `exceed_context_size_error` with `n_prompt_tokens` and `n_ctx` as text inside an `api_error` message. The gateway answers a real 413 `request_too_large` with those counts in both cases, so Claude Code compacts: for an LM Studio stream it holds the status line until the first event has arrived, for at most 10 seconds from the response head, and LM Studio sends the refusal as soon as it has tokenized the prompt. A refusal that arrives later than that stays an in-band `api_error` on a 200 stream, which does not make Claude Code compact. An overflow with its exact `n_ctx` never lowers the sentry trigger. LM Studio reports the whole prompt as `input_tokens` and the cached part of it again as `cache_read_input_tokens`; on these rows the gateway takes the cached part out of `input_tokens`, in streams and JSON answers, so the sentry and Claude Code count a prompt once. The overflow answer of an MLX-engine model was not measured (2026-11-25): for an MLX model the sentry and the generic context-length patterns are the only compaction signals.
  - Readiness: no proxy CLI call, because `claude-code-proxy lmstudio auth status` exits 0 whatever the server does. `doctor` prints `proxy lmstudio server: LM Studio answering at <url>, <n> models, <m> loaded (<model key> context <n> tokens, ...)`, with a `WARNING` naming a model loaded below 32768 and a note when a model is not loaded; `NOT RUNNING (...)` with `lms server start`; `MISSING (...)` when the server requires a token that is unset or that it refused; or `NOT CONFIGURED (...)` when the provider is turned off or its base URL is invalid where the check runs. The catalog's `providers.lmstudio.state` is `ready`, `backend-down`, `auth-missing`, `config-invalid`, or `auth-unknown` (not probed in this process). `ready` means the server answered, not that a model is loaded. Like the OpenCode key check, this reads the checking process's environment and the proxy's `config.json`. Never send a user to `claude-code-proxy lmstudio auth login`; it only prints that no login exists.
- Codex service-tier ids share their base model's row: `-fast` requests the priority tier, and `-ultrafast` requests the ultrafast tier on the models that offer it (claude-code-proxy 0.1.45 lists `gpt-6-astra-ultrafast` and `gpt-6.1-sol-ultrafast`; its `dev` branch, not yet released, adds `gpt-6.2-astra-ultrafast` and `gpt-6.2-sol-ultrafast` and lists `gpt-6.2-astra` and `gpt-6.2-sol` with their `-fast` ids without a local Codex CLI model cache; all of them use the unmeasured 920k default row). The proxy decides which tier ids exist; the gateway advertises whatever `/v1/models` lists. A proxy-side `CCP_CODEX_SERVICE_TIER` or `codex.serviceTier` overrides either suffix on `/v1/messages`.
- **Codex models taken from the Codex CLI's catalog** (`claude-gpt-daybreak-blue-latest[1m]`, Daybreak Blue, is one): from claude-code-proxy 0.1.48 the proxy also lists every picker-visible, API-supported model in the Codex CLI's model cache (`$CODEX_HOME/models_cache.json`, default `~/.codex/models_cache.json`), each with the `-fast` id it gives every Codex model, so a model OpenAI ships to Codex gets a row before a proxy release names it. Such a row uses the unmeasured 920k default row, and its `-fast` id shares its sentry state. An id with no version number is a Codex row by its `gpt-` prefix alone; the catalog labels it `GPT Daybreak Blue Latest` and gives the 35-character `-fast` name the hashed slug `codex-gpt-daybreak-blue-l-750cd5`.
  - That cache describes the account the **Codex CLI** is signed in with, while the proxy sends every Codex request with its **own** sign-in. When these are two ChatGPT accounts and only the Codex CLI's has the model, the row is listed and every request to it fails with HTTP 400 `The '<model>' model is not supported when using Codex with a ChatGPT account.` (upstream code `model_not_found`, subreason `model_not_in_accessible_catalog`). `doctor` still shows Codex as authenticated, and the 400 changes no readiness state: only a 401, 403 or 429 blocks Codex, and only a 5xx or a failed connection marks it unavailable. Do not retry and do not change headers or the request body. Tell the user that the proxy must be signed in with the account that has the model (`login`, then `setup`), and that the proxy holds one Codex sign-in, so this moves every `claude-gpt-*` row to that account and its usage limits; which account the proxy uses is the user's decision, so do not run `login` unasked.
  - Observed 2026-12-07 with Daybreak Blue, a model OpenAI offers under an access program for defensive cybersecurity work: with the proxy's own account both ids returned that 400 on the proxy's port (the gateway rewrites only a 401, an authentication 403 and context-length errors, so it passes this message on); with the account the Codex CLI's catalog was read for, `gpt-daybreak-blue-latest` and `gpt-daybreak-blue-latest-fast` answered through an unmodified claude-code-proxy (dev 692080c, 0.1.51), and once the proxy was signed in with that account both rows answered through the gateway with no restart of the proxy or the shim. The `-fast` request was accepted with `service_tier: priority`, but Codex's catalog lists no speed tier for the model and the proxy's source says the backend serves an unlisted tier at standard speed, so do not pick `-fast` expecting it to be faster.
- Codex GPT-5.6 through the ChatGPT Codex product (the subscription login this gateway routes to, not the pay-per-token API) accepted 920,012 input tokens and refused 935,012 on 2026-09-05 through claude-code-proxy 0.1.35 (upstream 55bf0b58). Every `synthetic-413` policy row keeps its backend-window-minus-40000 ceiling. With no saved `compactAt`, the lowest legacy environment trigger or cap-minus-85000 wins. With `compactAt.codex` or `compactAt.grok` saved, the explicit maximum replaces those legacy candidates, is clamped to the cap, and ignores `CODEX_GATEWAY_COMPACT_TRIGGER` without mutating it. Claude Code 2.1.261 ignores a settings-file `CLAUDE_CODE_MAX_CONTEXT_TOKENS` value for its own unrecognized-model resolver, so rows above 200k use their policy's recognized `[1m]` alias. That alias gives Claude Code a 1M client window, the closest available setting to the verified 920k backend window; it does not promise a 1M backend input limit. A lower explicit `autoCompactWindow` still wins. Use `/context` to inspect the selected model and effective cap.
- **Context window and cost**: `context-window` saves backend windows in `~/.claude/model-gateway/context-window.json` (`--claude <tokens|full> --codex <tokens|full> --grok <tokens|full>`). Defaults stay Claude `full`, Codex `272000`, Grok `full`; existing installs are never auto-migrated. `/v1/models` advertises the cap and keeps `[1m]` ids. With no explicit maximum, the gateway's legacy cap policy subtracts 85000, so Codex still compacts past 187000.
- **Direct gateway compaction maximum**: `context-window --codex-compact-at <tokens|cap>` and `--grok-compact-at <tokens|cap>` save positive whole counts under `compactAt`; `cap` removes the explicit field and restores the legacy policy. These flags have no 100000 floor. Window-only updates preserve saved maxima. An explicit maximum has no hidden 85000 subtraction; the cap and actual backend window minus 40000 remain authoritative. `status`, `doctor`, and catalog notes report the requested and effective trigger, actual backend window, limiting source, and any ignored `CODEX_GATEWAY_COMPACT_TRIGGER` unchanged. `--codex-compact-at 242000` is an opt-in example that leaves the 272000 cap unchanged. OpenAI bills input above 272k at 2x; the crossing turn and compaction request can still exceed 272k and pay double. Never promise this example keeps every request below the billing boundary.
- **Sentry lifecycle**: Codex and Grok keep separate sentry state per session, agent, and model. Compaction requests bypass synthetic refusals. After a refusal, retries remain admitted until an ordinary response completes above the trigger; the next ordinary request gets another 413 with that observed count. Stream chunks, failed/incomplete responses, and high-usage compaction completions do not rearm it. Lower usage still resets the latch through the existing headroom watermark. This repairs the persistent latch after failed compaction; the original compaction failure's cause remains UNVERIFIED. Plugin reload does not update the running supervisor. Codex JSON rearms only for ordinary `end_turn`, `stop_sequence`, or `tool_use` responses; a tool handoff completes that assistant response. Null, missing, unknown, truncated, paused, and refused stop reasons leave the current attempt latched. This stop-reason rule applies only to sentry rearming; transport success, readiness recovery, and route telemetry keep their existing semantics.
- **Native Claude window**: preserve `--claude <tokens|full>` and existing gateway-owned `autoCompactWindow` synchronization to project-wired `.claude/settings.local.json`; numeric windows require project-scoped wiring. Native engine headroom and exact trigger are unverified. `--claude-compact-at` and `compactAt.claude` are unsupported and refuse without writing. Same-model main/subagent thresholds are unverified; use one backend policy with no role inference. A lower native session window can bound gateway models too. After deliberately adopting a change, restart the gateway (`stop`, then `ensure`) and restart open Claude Code sessions for native-window or picker changes. No automatic 242000 adoption, machine environment mutation, or worker restart during implementation. `CODEX_GATEWAY_CONTEXT_WINDOW` still applies only when no Codex window is saved.
- Claude models (opus/sonnet/fable, with or without `[1m]`) keep their OWN separate native windows
  and compaction limits: the shim forwards their requests byte-identically to Anthropic and never
  applies Codex window advertisement or error rewriting to them. The env block pins the current
  real 1M aliases (Opus, Sonnet, Fable) to `[1m]` ids so a gateway session on one gets its full 1M
  window instead of the 200k gateway default; Haiku stays unpinned (it's 200k). An `env --write-*`
  command resolves those aliases through the installed Claude CLI's credential-free headless probe;
  SessionStart refreshes its cache after the CLI changes or the cache ages out, and rewrites stale pins
  it wrote in wired projects. Unwired projects have owned pins removed so native aliases follow Claude Code. A failed probe keeps
  the last good pin, then a shipped safe default. A detected alias older than the shipped default, or
  one the plugin retired, loses to the shipped default. Set a persistent per-alias override with
  `pin --opus claude-opus-5-5[1m]` (same for `--sonnet` and `--fable`), or use `pin --opus default`
  to return to detected/catalog defaults. Overrides always win. `pin` with no arguments and `doctor` show each
  effective pin, whether it is overridden, and which lagging CLI alias a shipped pin replaced. Overrides live in
  `~/.claude/model-gateway/pins.json`, outside
  the plugin cache. A pin change, and every SessionStart pin refresh, updates every registered wired
  project's gateway-owned pins (so a new shipped default reaches them too) and skips any project with a
  user-owned pin value. Restart every open Claude Code session in an
  affected project; changing a saved value cannot alter an open session.
- Do NOT set a
  global `CLAUDE_CODE_AUTO_COMPACT_WINDOW`: it applies to both providers and can make Codex
  `/compact` fail after history already exceeds the Codex limit.
- Caution: loading a huge reference skill (e.g. `claude-api`, ~800k chars) in a single turn can
  spike Codex context past the point proactive compaction can recover from. Prefer pulling large
  references incrementally on Codex models.
- The proxy's `/v1/models` is the catalog, so a model a newer proxy adds appears once `setup` updates the proxy: the shim re-reads the listing on a `/v1/models` request when its copy is more than a minute old, and retries a failed read in the background (1 second, doubling to 30), so a proxy that starts after the shim is picked up within seconds. The picker shows new rows after a full Claude Code restart, and only a worker started from a wired project writes the picker cache; `catalog --refresh` run from a wired project writes it too. Only when that listing cannot be read does the shim fall back to `~/.claude/model-gateway/models.json`, which accepts only Codex `gpt-*` ids, and then to a built-in Codex list.
- **Claude Desktop cannot use Codex/Grok models in this version**: Desktop has its own native Gateway
  configuration, separate from Claude Code CLI settings, and can point at this shim's endpoint. But
  installed Desktop 1.49585.0 validates every Gateway model ID client-side and rejects any
  `gpt`/`codex`/non-Anthropic family marker before it reaches the picker or a session, whether the ID
  came from an explicit config entry or from discovery; a terminal `[1m]` is stripped first and does
  not change the outcome. Only a genuinely Anthropic-backed route (a real Claude alias) is usable
  there. This is a Desktop-side restriction, not a Model Gateway bug, and there is no supported
  workaround: do not suggest an Anthropic-named alias to disguise a Codex/Grok route, patch the
  Desktop binary, substitute credentials or auth, intercept TLS, or use a global env or hosts trick.
  Tell the user Desktop end-to-end Codex/Grok support is not available on this version; the Claude
  Code CLI is the verified path. VS Code success has been reported by users but is not independently
  verified here. This is version-specific and can be revisited if a future Desktop release removes
  the model-family filter.
- **RC-compat and missing Codex rows**: On inspected Claude Code 2.1.267, RC-compatibility points `ANTHROPIC_BASE_URL` at `api.anthropic.com`, which disables gateway model discovery. The rows disappear and cache refresh cannot restore them. Claude Code can accept and persist `/model claude-gpt-5.6-terra[1m]`, but that client-side action does not prove a later request reaches the gateway. The current cleaner preserves canonical `[1m]` ids; do not present it as a fix for a reported request error. RC-compatibility makes Claude Code treat the gateway as first-party and can enable experimental message threading. The shim refuses thread continuations for every gateway model (proxy and Grok backends alike) locally with HTTP 400 because those backends have no conversation state. Nothing is forwarded or rerouted. A recognizing client drops the threading beta and resends the full message history. This is version- and experiment-limited, so do not promise one refusal per session. Normal gateway mode is the verified inference path. The reported 2.1.259 client and inspected 2.1.267 client have no verified end-to-end RC result: inspected session creation uses HTTPS while compatibility transport is HTTP. A detected hosts entry or bound listener proves local HTTP transport only. Sidequest dispatch is unaffected because it resolves its explicit route marker and never uses picker discovery.
- Claude models keep working normally at the same time (passthrough path). That does not mean a
  subagent invocation can mix in a gateway id freely: the `Agent` tool's own `model` parameter is a
  fixed host enum (`sonnet`/`opus`/`haiku`/`fable`), independent of gateway or plugin state, and a
  gateway id passed there is refused. To route one subagent to a specific gateway model, give it a
  definition file instead, with a full gateway id in `model:` frontmatter, and omit `model` from the
  invocation so that frontmatter applies:

  ```markdown
  ---
  name: luna-reviewer
  description: Reviews code changes using the GPT-5.6 Luna gateway model.
  model: claude-gpt-5.6-luna[1m]
  tools: Read, Grep, Glob
  ---

  Review the diff for correctness and report findings.
  ```

  Save that as `.claude/agents/luna-reviewer.md` and start a new session before invoking it —
  definitions are read at session start, so a running session won't see one just added. Invoke with
  `subagent_type: "luna-reviewer"` and no `model` argument. This needs only Model Gateway, not
  Sidequest: a concrete gateway id needs no route marker, only Sidequest's own `claude-codex-auto` id
  does. Never edit Claude Code's built-in model aliases, the `Agent` tool schema, or the host binary —
  none of that is supported or necessary. This frontmatter contract and Model Gateway's routing for a
  concrete id are confirmed; an end-to-end custom-agent spawn through this path has not been verified
  here.
- **Codex schema compatibility**: Codex rejects some Unicode property escapes such as `\p{Cc}` and `\P{Cf}`. After deferred hydration, the shim changes only a Codex-bound provider hint, never Claude Code's host schema or an Anthropic request. It admits a missing dialect or Draft 2020-12 and only `pattern` instances reached through `properties`, compatible `patternProperties` values, `additionalProperties`, `items`, `prefixItems`, `allOf`, `anyOf`, `dependentSchemas`, `propertyNames`, or `unevaluatedProperties`/`unevaluatedItems`. Each real property atom must stand alone in a negated character class without ranges, set syntax, captures, backreferences, or a negative regex context. The shim removes only that atom and preserves every other regex byte. `not`, conditionals, `oneOf`, `contains`, references, definitions, content schemas, affected pattern-property keys, unknown containers, and unsafe regexes refuse locally with HTTP 400 naming the tool, JSON Pointer, and reason code. Tell the user it was not forwarded or rerouted. Do not claim arbitrary schemas are preserved or try to bypass that diagnostic.

## Local gateway records

Request-route logging is enabled by default. It writes metadata-only JSONL records to
`~/.claude/model-gateway/logs/request-routes.jsonl`: timestamp, backend, model, request path, route and
effort when present, safe session and agent correlation ids, and dispatch-marker length when present. It
never writes request bodies, prompts, messages, tools, authentication, or arbitrary headers. Honor a user
request to disable it by setting `CODEX_GATEWAY_REQUEST_LOG=0` before the shim starts, then restart the shim
through `setup` or `ensure`. The value is read when the shim process starts, so `/reload-plugins` does not
change an already-running shim. `CODEX_GATEWAY_REQUEST_LOG_PATH` changes the file location.

Usage observability also writes one high-water JSON file per valid session under
`~/.claude/model-gateway/request-body/`. The filename is derived from the session id. Its contents are the
largest forwarded request-body byte count observed for that session and an observation timestamp. It does
not contain the request body. No retention period is promised for either local record.

When the user asks about a failed Codex compaction and consent-gated route telemetry is available, inspect fixed compaction trace metadata only: selected/effective model, backend, upstream status, elapsed time, outcome, terminal/error code, and observed usage counters. `completed` and `empty_summary` both mean the generation finished: either a `message_stop` frame arrived, or a `message_delta` declared an `end_turn`/`stop_sequence` stop reason with no content after it and no content block left open. `empty_summary` is that finish with no visible non-whitespace text. `incomplete` means the HTTP-200 SSE stream never showed a finished generation: no stop reason, a stop reason that truncates (`max_tokens`, `refusal`, `pause_turn`, `tool_use`, anything unrecognized), content still arriving after the stop, an open block, or an upstream error frame. `compaction_terminal_code` is `message_stop` only when that frame really arrived, so a completed outcome with no terminal code means the frame was lost and the shim closed the turn itself instead of re-running the compaction. Unknown provider errors appear only as `unknown_error`. Never infer summary content or repeat prompts, response text, raw errors, headers, credentials, or environment values from diagnostics.

Claude Code's `/remote-control` only lights up when `ANTHROPIC_BASE_URL` is exactly the real
Anthropic host, which conflicts with gateway model discovery. RC-compatibility is a reversible,
opt-in local HTTP transport configuration, not a verified end-to-end Remote Control solution. At
inspected Claude Code 2.1.267 its session creation uses HTTPS while the compatibility listener is
HTTP; the reported 2.1.259 client and inspected client have no verified end-to-end RC result. A
bound port or detected hosts entry proves only that transport state. Before enabling, tell the user
that the picker rows disappear and an explicit `[1m]` id may be accepted client-side without proving
its later inference request reaches the gateway. Keep normal gateway mode as the verified inference
path. Do not suggest a cache refresh as a fix for a reported request error; the current cleaner
preserves canonical `[1m]` ids.

For the confirmation-gated procedure, use the `remote-control-compatibility` skill. It manages the
plugin-marked hosts block, creates a backup before an elevated write, reconciles gateway mode, and
checks the final transport state. Do not edit the hosts file outside that procedure. If effective
process env `ANTHROPIC_BASE_URL` is HTTPS `api.anthropic.com` (including port 443), enabling is
refused before any backup, hosts write, startup, or reconciliation because the loopback mapping
cannot serve TLS. A user-controlled Claude Code CLI launch can correct or unset that value, then
restart. If a host replaces it, use the supported Claude Code CLI on the wired project instead.
Desktop routing is unsupported under forced overrides on Windows and macOS, and settings, parent,
or User-scope edits cannot be promised to win. Disabling stays available.

- After the user directly confirms `remote-control enable --confirm`, the plugin creates a backup and writes its marked hosts block mapping `api.anthropic.com` to loopback: `127.0.0.1 api.anthropic.com` on Windows (`C:\Windows\System32\drivers\etc\hosts`, needs Administrator), macOS, and Linux (`/etc/hosts`, needs `sudo`). Do not edit the hosts file outside that procedure.
- `ensure`/`setup`/`doctor` detect the entry (read-only) and, only after confirming the shim can
  actually bind loopback port 80, switch `ANTHROPIC_BASE_URL` to `http://api.anthropic.com` and
  start a second listener on port 80 next to the usual `127.0.0.1:18764`. Exactly one line tells
  the user to restart Claude Code when the mode changes either direction.
- Removing the hosts entry, or port 80 becoming unavailable (no permission, or something else is
  using it), reverts to default mode automatically, again with one restart line.
- `doctor` reports the hosts entry (if any), whether port 80 actually bound (and why not if it
  didn't), and which mode each settings scope (user/project) is wired to.
- Test/advanced overrides: `CODEX_GATEWAY_HOSTS_FILE` (custom hosts path), `CODEX_GATEWAY_COMPAT_PORT`
  (port other than 80). Neither is needed for normal use.

Unwire with `env --remove` (or `env --remove --write-user` for the user fallback), then restart Claude Code. It removes owned routing, discovery, static env values and alias pins together. User-set pin values outside gateway ownership survive and are named.

`ensure` repairs settings files that have owned pins or discovery enabled without a base URL and prints one repair line. It also registers the current wired project if it is missing from pin sync. `doctor` reports "leftover gateway settings: aliases pinned to <ids>, no gateway routing" and "wired-but-unregistered project" with `ensure` as the fix. These diagnostics leave settings and the registry unchanged. Files with another base URL are left alone.

## Day-2 operations

```bash
... status      # what's running
... doctor      # binary, auth, ports, model count, settings wiring
... ensure      # start whatever is down (SessionStart hook runs this with --quiet)
... stop
... env --remove   # unwire Claude Code (do this BEFORE uninstalling the plugin)
```

`status`, `doctor` and `ensure` read the shim through one shared probe and print the same line,
`shim (model router) on :<port>: <state>`, where the state is `running-ours (serving <version>)`,
`running-foreign (PID <pid>, <install root or owner unidentified>)`, `starting (PID <pid> since <time>)` or
`stopped`. `ensure` leaves `running-ours` at the installed version alone and succeeds, waits up to its startup
window for `starting` before replacing anything, and refuses `running-foreign`.

After confirming a same-install current-version healthy shim, startup keeps protected orphan cleanup
under the install lifecycle lock. It can stop an older-version worker only with a saved birth record
under `~/.claude/model-gateway/worker-births/`: exact PID, start time, command, install root and version,
plus the original parent's PID and start identity. The original parent must be conclusively gone or
replaced, and current ancestry must exclude the serving supervisor. A reparented PID alone is not
ownership evidence. The healthy supervisor, its workers and live requests remain running; legacy or
unknown ownership/ancestry fails closed. Identity is checked again immediately before a single-target stop request,
without tree termination or escalation (Windows uses Node's native, non-graceful termination);
a requested stop alone never deletes a birth record. Cleanup retires that exact record only after
confirming the old process identity is absent. Explicit stop/restart behavior is unchanged. Other
`ensure` work, including ownership probes, settings/cache refresh and version reconciliation, still
runs; this is not a globally read-only operation or a transactional guarantee for all PID records.

`doctor` prints the full model-window table: backend and picker ids, backend and advertised windows,
Claude Code's resolved client window and compaction point, sentry mode and trigger, and the measurement
date. It includes Codex, Grok, and native Claude pin rows. Its model-id check is useful for stale shim ids,
but a `PASS` does not prove every supported model is present. A proxy from 0.1.14 through 0.1.35 can
omit GPT-6 Astra while this check passes. If Astra is missing, check the installed and serving proxy
version, rerun `setup` to fetch the latest release, and fully restart Claude Code. Astra requires
claude-code-proxy 0.1.36 or newer. A `models.json` edit cannot add a backend that the proxy allowlist
does not support. A `FAIL` naming missing and extra ids means the shim is stale even when its version
matches: restart it through the normal `ensure` or `setup` path, then restart Claude Code sessions so the
picker re-discovers the rows.

Logs live in `~/.claude/model-gateway/logs/`. `guardian.log` has recovery output; `lifecycle.jsonl`
has bounded process evidence that `doctor` summarizes. Ports: shim 18764, proxy 18765 (override with
`CODEX_GATEWAY_PORT` / `CODEX_GATEWAY_PROXY_PORT`, but the env block and running processes must
agree).

## Failure modes worth knowing

- **Client disconnects during upload**: the public shim relay and `/internal/rc-compatibility` discard aborted or failed body reads without stopping the supervisor or interrupting sibling streams. Aborted uploads are not forwarded or counted as worker failures, and the application does not write to a disconnected response. Other read failures return a non-retryable HTTP 400 only while the response is writable. Both readers enforce a 64 MiB body cap (HTTP 413). This protects incoming uploads only; do not infer that disconnecting after a completed upload cancels provider work or prevents charges.

- **Every request fails after wiring**: a SessionStart hook can time out while it starts the shim. Claude Code cancels that hook, and a directly spawned supervisor can die with its process tree before it records an exit. Model Gateway launches the supervisor outside that tree and stops waiting before the hook budget, but if this is an older install or it still repeats, run
  `doctor`, check logs. Worst case `env --remove` restores stock behavior instantly.
- **Codex sessions drop while this plugin's suite runs**: this version scopes fixture cleanup to
  the test gateway home, so the suite never touches the installed gateway. If it happens after
  updating, run `doctor` and include its supervisor conflict line and lifecycle evidence.
- **Codex models error, Claude models fine**: proxy or OpenAI side. Check `login` state
  (`doctor` shows auth), then proxy log. OpenAI gates non-Codex clients by request fingerprint;
  when they tighten it, requests die mid-stream until claude-code-proxy ships a fix, so
  suggest re-running `setup` (it fetches the latest release).
- **One Codex row answers 400 `model is not supported when using Codex with a ChatGPT account`, other Codex rows work**: the row came from the Codex CLI's model cache, and the account the proxy is signed in with does not have that model. See "Codex models taken from the Codex CLI's catalog" under Selecting models; the fix is the proxy's sign-in, which the user decides, not the request.
- **`doctor` says `upstream-unavailable`**: a final Codex inference failed in the last 30 seconds; the message names its status, time, and hold end.
  It records completed request outcomes, not `/v1/models` or a health check, and clears only after
  a completed successful Codex response. The 30-second expiry means there is no recent failure
  evidence, not that Codex is live. An attributed OpenAI 401, 403, or 429 rejection enters
  `upstream-blocked`. A 401 or 403 stays until `setup` or a completed successful Codex response
  clears it. A 429 block expires: `upstreamBlocked.expiresAt` comes from the 429's Retry-After,
  else claude-code-proxy's usage-limit reset header, else 60 seconds, and the `doctor` message
  names that time. It lifts by itself then, or sooner on a completed successful Codex response,
  and a later rejected request can latch it again. Sidequest consumes a cached catalog and can lag
  this state by up to five minutes.
- **HTTP 413 `request_too_large` / "Prompt is too long"**: every context overflow the gateway answers
  keeps the real token counts first (Claude Code parses `(N tokens > M tokens)` to size compaction),
  then appends `[model-gateway: phase …, refused by …; request … bytes, … tokens, limit … tokens; recovery: …]`
  and an `error.overflow` object with `phase`, `refused_by` (`gateway_sentry` or `upstream`),
  `request_bytes`, `tokens`, `tokens_from` (`upstream` or `previous_turn_usage`) and `limit_tokens`.
  The `codex_gateway.route` span carries the same values as `overflow_*` attributes, never prompt
  text. The phase is read from the request shape: `first_turn` (no prior assistant turn, so nothing
  to compact: shrink the first prompt, such as a dispatched subagent's briefing, or route to a
  larger-window model), `continuation` (compact and retry), `compaction` (the summary request itself
  is too big: drop older turns, start fresh, or use a larger window), or `UNVERIFIED`. A side request
  with no prior turn reads as `first_turn`, and its recovery is the same. `tokens UNVERIFIED` means
  upstream gave no count and this agent had no earlier turn on that model; the counts shown in
  parentheses are then a placeholder for Claude Code's parser. The sentry tracks usage per session
  and agent, so one agent crossing the trigger never refuses another agent's request.
- **Codex turn with no output**: claude-code-proxy answers a Codex turn that completed with no
  text, tool call, or thinking as a 503 "Codex completed without producing output". The shim
  answers it as an empty `end_turn` instead, so the session ends the turn rather than retrying
  into the same empty answer; the shim log records each one.
- **Gateway models vanish from a Sidequest board a few minutes after the shim starts**: Sidequest
  discards a catalog older than five minutes and refreshes it by running `catalog --refresh --json`.
  Run that command by hand and read stderr plus the exit code. It exits non-zero and names the reason
  when it declines to write (shim not answering `/healthz`, `/v1/models` erroring, or a model list
  with no gateway ids in it), leaving the stored catalog and its timestamp untouched. Exit 0 with no
  diagnostic means it did write, so compare the printed `updatedAt` with the stored file.
- **Startup, recovery, restart, or drain refuses to touch a listener**: each ownership probe shares one
  `CODEX_GATEWAY_PROBE_TIMEOUT_MS` budget (2 seconds by default, 8 seconds on Windows, where the Win32_Process
  lookup itself typically takes 1.8-2.4 seconds). When that budget expires, the refusal says so, names the elapsed
  budget, and points to `CODEX_GATEWAY_PROBE_TIMEOUT_MS` as the override. A malformed process result or
  unrecognized command remains an ownership-unknown refusal without the timeout guidance. Startup records
  `owner-unknown` and leaves that listener untouched; recovery leaves it for the next tick. A confirmed foreign
  owner is also left untouched. Probe children are stopped with the supervisor, so they cannot keep a test fixture home open.
- **`doctor` shows `Not authenticated` right after an upgrade**: bumping the proxy binary (e.g.
  0.1.10 → 0.1.17 via `setup`) can invalidate the credential the old version accepted — the new
  binary reads it as not authenticated and `setup` stops before wiring. Fix: re-run `login`, then
  `setup` again to finish. Until then every Codex model is down, so any run that routes to
  Codex (a whole sidequest board of Codex-tier tickets, for one) stalls entirely.
- **GPT-6 Astra is missing from `/model`**: do not diagnose account access first. Check the installed and serving claude-code-proxy version. Astra requires 0.1.36 or newer; 0.1.35 does not include its backend allowlist, while the current doctor floor can still pass. Re-run `setup` to fetch the latest GitHub release, then fully restart Claude Code. Do not propose `models.json`: it cannot add a backend the proxy does not allow.
- **No "From gateway" rows in /model**: discovery is off (`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY`
  missing), Claude Code < v2.1.129, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set (it
  disables discovery), or RC-compatibility is active. Claude Code only refetches discovery with an
  API-key credential, so OAuth users rely on Model Gateway's cache write. Run `doctor` to check the
  cache, then restart Claude Code after it updates; `/reload-plugins` does not reload picker rows.
- **`Switched to <model> because <row> is not available` after picking a `From gateway` row**: the
  row names an id the proxy no longer lists, such as a renamed provider prefix (`claude-google-ai/*`
  became `claude-gemini/*`) or a dropped model. No proxy route matched, so the gateway sent the id to
  Anthropic, Anthropic answered that the model does not exist, and Claude Code moved to its fallback
  model; `request-routes.jsonl` shows the request with `"backend":"anthropic"`. Run `doctor`. If it
  prints `discovery cache: ...; stale`, the cache still holds the old rows: run `catalog --refresh`
  from a wired project. If it prints `matches live list`, that session read the cache before it was
  rewritten. In both cases restart that Claude Code session and pick the current row; no alias maps
  a retired id to its replacement, because a prefix can change which account is billed.
- **Thinking/reasoning**: the Codex backend doesn't return thinking blocks into Claude Code's
  UI; that's an upstream limitation, not a bug here.
- **Permission mode flips to "accept edits on" during Codex sessions**: caused by GPT models
  calling the plan-mode tools; an approved ExitPlanMode downgrades the mode instead of
  restoring it (anthropics/claude-code#39973). The shim strips EnterPlanMode/ExitPlanMode from
  Codex-bound requests since 0.2.1, so this shouldn't recur; if it does, make sure the shim was
  restarted (`stop` + `start`). Shift+Tab restores the mode in an affected session. Escape
  hatch to re-enable plan tools: `CODEX_GATEWAY_KEEP_PLAN_TOOLS=1`.
