# goose + Amplitude Agent Analytics

**goose (CLI and desktop) exports OpenTelemetry traces. Point them at Amplitude and each goose session becomes an Agent Analytics session.**

Last verified: pending live capture. Telemetry pinned to goose v1.28.0 or later; commit stamping needs goose v1.44.0 or later. On 2026-11-19, goose 1.60.1's Developer shell set `AGENT_SESSION_ID` to the `sessions.db` session id, and that database parsed through the Buzz forwarder, including `commit_sha`. This is an Amplitude-authored guide; goose is a project of Block, Inc., which does not endorse it. Corrections are welcome as a pull request.

**Provenance.** Span and resource attributes come from goose source at v1.28.0: `crates/goose/src/otel/otlp.rs` (OTLP exporter and `EnvResourceDetector`, so `OTEL_RESOURCE_ATTRIBUTES` is honored) and the agent's `reply_stream`, chat and tool spans. goose v1.44.0 and later set `AGENT_SESSION_ID` to the session ID for the shell commands it runs, replacing any inherited value; the commit hook stamps it. Earlier versions pass an inherited `AGENT_SESSION_ID` through unchanged, so a goose started from another agent's shell stamps that agent's ID. Verified offline with goose v1.43.0 and v1.44.0; telemetry is not yet checked against a live capture.

Building agents on goose for your own users? The same export works per process; set `enduser.id` to your user ID instead of an engineer's email. For agent teams on Buzz, see [buzz.md](buzz.md).

## Setup

```sh
npx -y -p @amplitude/ai amplitude-ai coding-agents init --harness goose --dry-run
npx -y -p @amplitude/ai amplitude-ai coding-agents init --harness goose
```

goose has no lifecycle hooks, so `init` installs the commit hook and workflow and prints a per-run function for your Bash or Zsh profile:

```sh
goose() {
  local key="${AMPLITUDE_AI_API_KEY:-}" local_env=
  if [ -z "$key" ]; then
    local root tracked
    root="$(git rev-parse --show-toplevel 2>/dev/null)" || root=
    if [ -n "$root" ] && tracked="$(git -C "$root" ls-files -- .amplitude-ai/local.env 2>/dev/null)" && [ -z "$tracked" ]; then
      local_env="$root/.amplitude-ai/local.env"
    fi
    if [ -n "$local_env" ] && [ -r "$local_env" ]; then
      key="$(sed -n 's/^AMPLITUDE_AI_API_KEY=//p' "$local_env" | tail -n 1)"
    fi
  fi
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://api.amplitude.com/otlp/v1/traces \
  OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$key" \
  OTEL_RESOURCE_ATTRIBUTES='enduser.id=<your git email>' \
  OTEL_SERVICE_NAME=goose \
  OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true \
  command goose "$@"
}
```

The function limits telemetry variables to goose and the processes it starts. Set `AMPLITUDE_AI_API_KEY` or use the gitignored `.amplitude-ai/local.env`. For the desktop app, set telemetry in the environment of its own launcher. Remove earlier global goose telemetry exports from your shell profile.

- EU: `https://api.eu.amplitude.com/otlp/v1/traces`.
- `OTEL_SERVICE_NAME` is the agent ID: Amplitude reads `gen_ai.agent.id`, not the `gen_ai.agent.name` goose sets.
- `enduser.id` must equal the commit author email the outcomes workflow uses, so sessions and outcomes share a user.
- Keep the key out of committed files.

## Content gate

`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` adds `gen_ai.input.messages`, `gen_ai.output.messages`, tool arguments and results. `init --privacy metadata` sets it to `false`: model, tokens, tool names and success still flow. See [privacy.md](privacy.md).

## What carries over

| goose span attribute | Agent Analytics |
|---|---|
| `session.id` on every span; `gen_ai.conversation.id` on `reply_stream` | `[Agent] Session ID`; equals `AGENT_SESSION_ID`, which the commit hook stamps |
| `enduser.id` (resource) | user ID |
| `OTEL_SERVICE_NAME` | `[Agent] Agent ID` |
| chat spans: model, provider, input, output and cache tokens, finish reasons | `[Agent] AI Response` with `[Agent] Model Name`, `[Agent] Provider`, tokens |
| `gen_ai.input.messages`, `gen_ai.output.messages` | User Message and AI Response text (content gate on) |
| tool spans: `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` | `[Agent] Tool Call` with `[Agent] Tool Name`, `[Agent] Tool Input`, `[Agent] Tool Output` |
| how the session started | `[Agent] Session Trigger` is not mapped from goose telemetry yet; that receiver mapping ships separately. The commit trailer already carries it: in CI it is `Agent-Trigger: ci`, or set it per job, for example `AMPLITUDE_SESSION_TRIGGER=ci goose run -t "..."` |

A shared `goosed` server scopes sessions per call, so desktop sessions stay separate.

## Verify

1. `npx -y -p @amplitude/ai amplitude-ai coding-agents doctor`: hook and workflow present, and `goose_version` passes (v1.44.0 or later, checked when `goose` is on the `PATH`). goose's environment can't be read by `doctor`; `stamped_commits` shows whether recent commits carry a session.
2. Run one goose session that commits. Check the `Agent-Session-Id` and `Agent-Name: goose` trailers.
3. In Amplitude, the session appears under your email with its turns and tool calls.

## Connect to outcomes

Agent sessions join what happened to the code afterwards. Full recipe: [code-outcomes.md](recipes/code-outcomes.md).

- **In-session:** "Produced Commit", "Opened PR" and "Tests Passed" evaluators read tool calls (content gate on).
- **Downstream:** the trailer hook plus the workflow send each code outcome as an `[Agent] Score` on this session (Evaluation Source `outcome`; Score Names `commit_merged`, `commit_reverted`, `deploy_succeeded`, `deploy_failed`, and per PR `ci_passed_first_run`, `ci_failed_runs`, `review_rounds` and the review counts), with `commit_sha`, `task_id`, `task_type` and `agent_setup_version` (needs the `AMPLITUDE_API_KEY` repository secret).

## Coding-agent prompt

> Instrument goose with Amplitude following https://raw.githubusercontent.com/amplitude/Amplitude-AI-Node/main/docs/integrations/goose.md. Run `coding-agents init --harness goose --dry-run`, show me the plan, ask whether to send prompts and tool details, then run it and tell me where to put the goose shell function.
