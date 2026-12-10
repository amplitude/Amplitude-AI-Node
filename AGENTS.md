# AGENTS.md

Package: `@amplitude/ai` v0.36.0

## Install

```bash
pnpm add @amplitude/ai
```

## MCP Server Setup

The SDK ships an MCP server for AI coding agents. It provides project scanning,
file validation, instrumentation, test generation, and the complete API reference.

Install `@amplitude/ai` in the project first, and configure the server per
project (not in a global config) so it runs the version installed in that project.
Always name the scoped package in `npx` (`npx -y -p @amplitude/ai amplitude-ai ...`):
`amplitude-ai` is only a bin name, and `npx` without `-p` looks it up as a separate package.

### Cursor

Add to `.cursor/mcp.json` in your project root:
```json
{ "mcpServers": { "amplitude-ai": { "command": "npx", "args": ["-y", "-p", "@amplitude/ai", "amplitude-ai", "mcp"] } } }
```
Then point the agent at the instrumentation guide: `node_modules/@amplitude/ai/amplitude-ai.md`

### Claude Code

```bash
claude mcp add --scope project amplitude-ai -- npx -y -p @amplitude/ai amplitude-ai mcp
```
This writes `.mcp.json` in the project root. Then point the agent at the instrumentation guide: `node_modules/@amplitude/ai/amplitude-ai.md`

### OpenAI Codex CLI

Add to `.codex/config.toml` in your project root (Codex reads project config for trusted projects):
```toml
[mcp_servers.amplitude-ai]
command = "npx"
args = ["-y", "-p", "@amplitude/ai", "amplitude-ai", "mcp"]
```
Codex auto-reads this `AGENTS.md` file for context.

### Generic (any MCP-compatible agent)

```json
{ "amplitude-ai": { "command": "npx", "args": ["-y", "-p", "@amplitude/ai", "amplitude-ai", "mcp"] } }
```

## Decision Tree

- **Default: use `ai.agent(...).session(...)` with provider wrappers** — gives you every event type, per-user analytics, session enrichment, quality scoring.
- Already have a provider client: use `wrap()` to instrument it.
- Multiple agents collaborating: use `session.runAs(childAgent, fn)` for automatic identity propagation.
- Need tool telemetry: use `tool()`.
- Need span/observability: use `observe()`.
- Cannot modify call sites at all: use `patch()` for aggregate-only monitoring (no per-user analytics).
- Already emit OTEL GenAI spans: use `AmplitudeAgentExporter({ amplitudeAI: ai })` (or `enableOtel()`) to map them to [Agent] events.
- LangChain / LangGraph: use `AmplitudeCallbackHandler` (duck-typed; implements `handleChatModelStart` for User Message).
- App reads an A/B test or feature flag that changes agent behavior: pass the assignment as `experiments` — `experimentsFromAmplitude(variants, { keys: [...] })` for Amplitude Experiment, `new AmplitudeAIHook({ flags: [...] })` from `@amplitude/ai/openfeature` for any OpenFeature provider, or the literal entry — so `[Agent] Experiments` splits any chart by arm (see Experiments in `amplitude-ai.md`).
- Need agent-assistant guidance: run MCP prompt `instrument_app`.
- Want local verification: use `MockAmplitudeAI().summary()` for fill-rate report.
- HTML artifact snapshots are producer-owned content: existing capture modes and ordinary best-effort string redaction apply. Choose approved source content and preflight size before tracking; the SDK does not parse or sanitize rendered HTML.
- Agent runs on a hosted platform (Sierra, Decagon, Scale GenAI Platform, Fin, Agentforce, Vapi, Retell AI, ElevenLabs Agents, Bland AI): no SDK; forward conversations over HTTP by following `docs/integrations/<platform>.md`.
- Voice agent you run yourself: add `voiceTurnProperties({ direction, ... })` as `eventProperties` on each turn, add `sttMs` / `llmTtftMs` / `ttsTtfbMs` stage latency and `turnStartOffsetMs` / `turnEndOffsetMs` call offsets when the stack reports them, use `attach` from `@amplitude/ai/integrations/livekit` for LiveKit Agents, `PipecatVoiceTracker` for Pipecat, `RealtimeTurnMapper` for the OpenAI Realtime API, and `NovaSonicTurnMapper` for Amazon Nova Sonic, and put `recordingAttachment(url)` on the last turn (a link only; Amplitude never fetches it). Never put a raw phone number in `userId` or `deviceId`; `deviceId` is the customer's choice, a hash is allowed, and no algorithm is required. See Step 3l in `amplitude-ai.md`.
- Agent built on the Cursor Agent SDK: the runtime owns the model loop, so there is nothing to wrap; forward live sessions from a hook by following `docs/integrations/cursor-agent-sdk.md`.
- Developers use Claude Code, Codex, goose, Cursor, Gemini CLI or GitHub Copilot and you want those sessions and their commits in Agent Analytics: run `amplitude-ai coding-agents init`, then `amplitude-ai coding-agents doctor`, and follow `docs/integrations/<harness>.md` (claude-code, codex, goose, cursor, gemini-cli, copilot). The key is `AMPLITUDE_AI_API_KEY`, falling back to `AMPLITUDE_API_KEY`; the outcomes workflow reads the `AMPLITUDE_API_KEY` repository secret. Set `AMPLITUDE_SESSION_TRIGGER` (`interactive`, `headless`, `ci`, `scheduled`, `event`) where the harness can't tell how a session started; it becomes `[Agent] Session Trigger` and the commit's `Agent-Trigger` trailer (CI runs are `ci` without it). The outcomes workflow sends each code outcome as `[Agent] Score` (Evaluation Source `outcome`) on the session that wrote the commit; chart them by `[Agent] Score Name` with `docs/integrations/recipes/code-outcomes.md`.
- Agent built on the Claude Agent SDK or the Codex SDK in your own app: use `ClaudeAgentSDKTracker` from `@amplitude/ai/integrations/claude-agent-sdk` or `CodexSDKTracker` from `@amplitude/ai/integrations/codex-sdk` inside `ai.agent(...).session(...).run(...)` (Path 1 of `docs/integrations/claude-code.md` and `docs/integrations/codex.md`).
- Agents talk in Buzz (block/buzz): read the relay archive and forward with `docs/integrations/buzz.md`.
- Users reach your agent through their own personal agent over Personal Agent Protocol: set `messageSource: 'personal_agent'` on user turns an AI wrote and `'user'` on the user's own words, and put the personal agent in `context`. Use the Conversation ID as the session ID on every turn, a device ID from `iss` and `sub` until sign-in, and send one Session End when the conversation closes; follow `docs/integrations/personal-agent-protocol.md`.
- Agents call each other over A2A, ACP or HTTP, including agents another company runs: send context with `injectA2aMetadata` / `injectAcpMeta` / `injectContext`, and on the receiver pass the extracted context to `agent.session({ context })` (never spread its fields into session options). A context signed with a shared `AMPLITUDE_AI_CONTEXT_KEYS` joins the caller's session; anything else starts a new session linked by `[Agent] Peer Agent ID`. Reply with `injectA2aResponseMetadata` / `injectAcpResultMeta` / `injectResponseHeaders`, attach replies to the call with `trackToolCall(..., { peer })`, and spread `contextProperties()` into business events such as a checkout. See "Agents in other processes" in `amplitude-ai.md`.
- Conversations already traced in Langfuse, LangSmith, Braintrust: forward them, including history, over HTTP by following `docs/integrations/<tool>.md`.
- Conversations or traces already in a warehouse (Snowflake, BigQuery, Databricks), including Google ADK's BigQuery Agent Analytics table (`docs/integrations/warehouses/adk-bigquery-agent-analytics.md`): follow `docs/integrations/warehouses/README.md`; check output with `docs/integrations/check-agent-events.mjs`.
- Requests go through an inference router or AI gateway (Fireworks, OpenRouter, LiteLLM, Requesty): follow `docs/integrations/routers.md` for the base URL, the `context: { ingestion_path: 'gateway', gateway: '...' }` tag, the routed model ID rule, and pricing; the per-request identity contract is `docs/integrations/analytics-metadata.schema.json`.
- Agent runs on AWS Strands (Python): export native OTLP by following `docs/integrations/strands.md`. Scrub content before export with `docs/integrations/privacy.md`. When the app already runs this SDK, `AmplitudeAgentExporter` / `enableOtel()` can map spans in process.
- Agent runs on Google ADK: export native OTLP by following `docs/integrations/google-adk.md`. Scrub content before export with `docs/integrations/privacy.md`. When the app already runs this SDK, `AmplitudeAgentExporter` / `enableOtel()` can map spans in process.
- Agent runs on Vercel AI SDK: export native OTLP by following `docs/integrations/vercel-ai-sdk.md`. Scrub content before export with `docs/integrations/privacy.md`. When the app already runs this SDK, `AmplitudeAgentExporter` / `enableOtel()` can map spans in process.
- Agent runs on Pydantic AI: export native OTLP by following `docs/integrations/pydantic-ai.md`. Scrub content before export with `docs/integrations/privacy.md`. When the app already runs this SDK, `AmplitudeAgentExporter` / `enableOtel()` can map spans in process.
- Agent runs on Mastra: export native OTLP by following `docs/integrations/mastra.md`. Scrub content before export with `docs/integrations/privacy.md`. When the app already runs this SDK, `AmplitudeAgentExporter` / `enableOtel()` can map spans in process.
- Agent runs on Microsoft Agent Framework: export native OTLP by following `docs/integrations/microsoft-agent-framework.md`. Scrub content before export with `docs/integrations/privacy.md`. When the app already runs this SDK, `AmplitudeAgentExporter` / `enableOtel()` can map spans in process.
- Agent runs on OpenInference: export native OTLP by following `docs/integrations/openinference.md`. Scrub content before export with `docs/integrations/privacy.md`. When the app already runs this SDK, `AmplitudeAgentExporter` / `enableOtel()` can map spans in process.
- Agent runs on Amazon Bedrock AgentCore: export native OTLP by following `docs/integrations/amazon-bedrock-agentcore.md`. Scrub content before export with `docs/integrations/privacy.md`. When the app already runs this SDK, `AmplitudeAgentExporter` / `enableOtel()` can map spans in process.
- Model calls go through Claude Platform (Messages API, Claude Managed Agents) and you want them without the SDK: add a Custom OTLP destination in the provider console (no code in the agent) by following `docs/integrations/claude-platform.md`. When your code makes the call, `wrap(new Anthropic(), ai)` records the same turns, with cost, in process; send each call one way, never both.
- Model calls go through Google Gen AI SDK and you want them without the SDK: export the OpenTelemetry instrumentor's spans over native OTLP by following `docs/integrations/google-genai.md`. When your code makes the call, `wrap(genai.Client(), amplitude=ai)` records the same turns, with cost, in process; send each call one way, never both.

## MCP Surface

Tools:
- `get_event_schema`
- `get_integration_pattern`
- `validate_setup`
- `suggest_instrumentation`
- `validate_file`
- `search_docs`
- `scan_project`
- `generate_verify_test`
- `instrument_file`

Resources:
- `amplitude-ai://event-schema`
- `amplitude-ai://integration-patterns`
- `amplitude-ai://instrument-guide`

Prompt:
- `instrument_app` — Short prompt; fetch `amplitude-ai://instrument-guide` (full amplitude-ai.md) before editing

## Canonical Patterns

- zero-code patching — `patch({ amplitudeAI: ai })`
- wrap-openai — `wrap(existingClient, ai)`
- bound-agent-session — `ai.agent('id').session({ sessionId, userId }).run(fn)`
- multi-agent-runas — `s.runAs(childAgent, fn)`
- tool-decorator — `tool(fn, { name: 'tool_name' })`
- observe-spans — `observe(fn, { name: 'span-name' })`
- express-middleware — `createAmplitudeAIMiddleware({ amplitudeAI: ai, userIdResolver })`
- agent-protocol-propagation — `agent.session({ context: extractA2aMetadata(message.metadata) })`

## Gotchas

- `session_id` (`sessionId` in Node) is the conversation ID your app already has: the same on every turn, never a per-request UUID. `[Agent] Session End` is an explicit app event: send it only when the conversation has really ended. If there is no real end, don't send it; the idle timeout closes the session.
- `tool()` in Node requires explicit JSON schema for robust agent input shaping.
- Keep `AMPLITUDE_AI_API_KEY` available in runtime env for telemetry delivery.
- Use `MockAmplitudeAI` for deterministic tests.
- Call `ai.flush()` before returning from serverless handlers (Next.js, Lambda, Vercel).
- `session.run()` relies on `AsyncLocalStorage`; not available in Edge Runtime. **Cloudflare Workers:** do NOT import `AmplitudeAI`, `AIConfig`, or any runtime export from `@amplitude/ai` in Worker bundles — they pull in `node:async_hooks` / `node:module` which break Workers Builds. Use the SDK-free `FetchAmplitudeClient` pattern with direct `[Agent]` event construction (see "Edge Runtime / Cloudflare Workers" in amplitude-ai.md). Only `import type { ... } from '@amplitude/ai/types'` is safe.
- **User message text:** `trackUserMessage(content, opts?)` — put human-readable intent in `content`; large JSON / RAG / pipeline state in `opts.context` (preferred — maps to the registered `[Agent] Context` property, always queryable in charts), not as the only `content`, or session labels and segmentation show raw JSON. Avoid `opts.eventProperties` for custom dimensions on `[Agent]` events — unregistered properties may be silently dropped by schema enforcement.
- **Turns vs spans:** `[Agent] User Message` + `[Agent] AI Response` drive turn-level analytics; `observe()` / `trackSpan()` complement them — do not use spans alone for conversation metrics.
- **Gateways / custom `baseURL`:** use `trackAiMessage` with `usage` fields, the **real** routed model id, and `totalCostUsd` when genai-prices cannot resolve the model string (install `@pydantic/genai-prices` for automatic cost when supported). Tag gateway traffic with `context: { ingestion_path: 'gateway', gateway: 'openrouter'|'litellm'|'requesty' }`.
- **LangChain callbacks:** `AmplitudeCallbackHandler` is duck-typed (no hard `@langchain/core` dep). Prefer `handleChatModelStart` coverage for chat models.

## CLI

- `amplitude-ai` — Print instrumentation prompt for AI coding agents
- `amplitude-ai --print-guide` — Print the full amplitude-ai.md guide to stdout
- `amplitude-ai mcp` — Start the MCP server for AI coding agents
- `amplitude-ai doctor [--json]` — Validate environment, deps, and event pipeline
- `amplitude-ai doctor --verify '<envelope JSON>' [--transport a2a|acp|http] [--json]` — Explain why an agent context is or isn't trusted
- `amplitude-ai status [--json]` — Show SDK version, installed providers, and env config
- `amplitude-ai coding-agents init [--harness claude-code|codex|goose|cursor|gemini|copilot] [--privacy full|metadata] [--region us|eu] [--api-key-stdin | --api-key-env NAME] [--dry-run] [--force] [--dir PATH] [--json]` — Wire coding-agent sessions and commit outcomes into a repo
- `amplitude-ai coding-agents doctor [--dir PATH] [--json]` — Check that setup
- `amplitude-ai hook codex [--dry-run]` — Codex `Stop` hook: forward the finished turn (reads hook JSON on stdin, always exits 0)

## Testing

- Run package tests: `pnpm --filter @amplitude/ai test`
- Run typecheck: `pnpm --filter @amplitude/ai test:typescript`
- Run docs freshness: `node scripts/generate-agent-docs.mjs --check`

## Examples

- `examples/zero-code.ts`
- `examples/wrap-openai.ts`
- `examples/multi-agent.ts`
- `examples/framework-integration.ts`
- `examples/experiments.ts`
- `examples/real-openai.ts` (requires OPENAI_API_KEY)

## Instrumentation Guide

Fetch the public guide for the job. These URLs track `main`.

- Node app: fetch `https://raw.githubusercontent.com/amplitude/Amplitude-AI-Node/main/amplitude-ai.md` and follow it, then install `@amplitude/ai` as that guide says.
- Python app: `python3 -m pip install amplitude-ai`, then run `amplitude-ai --print-guide`.
- Hosted platform, Cursor Agent SDK, tracing tool, warehouse, gateway, model provider OTLP export, or AWS Strands: start at `https://raw.githubusercontent.com/amplitude/Amplitude-AI-Node/main/docs/integrations/README.md` and follow the linked page, including privacy.
- `amplitude-ai.md` — **Start here** once the package is installed. Complete 4-phase instrumentation workflow + API reference. The installed copy is `node_modules/@amplitude/ai/amplitude-ai.md`.
- `llms-full.txt` — Extended API reference with MCP tools and patterns
- `docs/integrations/cursor-agent-sdk.md` — Cursor Agent SDK live sessions over the HTTP API, from a hook (no SDK)
- `docs/integrations/sierra.md` — Sierra conversation ingestion over the HTTP API (no SDK)
- `docs/integrations/decagon.md` — Decagon conversation ingestion over the HTTP API (no SDK)
- `docs/integrations/scale.md` — Scale GenAI Platform conversation ingestion over the HTTP API (no SDK)
- `docs/integrations/fin.md` — Fin conversation ingestion over the HTTP API (no SDK)
- `docs/integrations/agentforce.md` — Agentforce conversation ingestion over the HTTP API (no SDK)
- `docs/integrations/vapi.md` — Vapi conversation ingestion over the HTTP API (no SDK)
- `docs/integrations/retell.md` — Retell AI conversation ingestion over the HTTP API (no SDK)
- `docs/integrations/elevenlabs.md` — ElevenLabs Agents conversation ingestion over the HTTP API (no SDK)
- `docs/integrations/bland.md` — Bland AI conversation ingestion over the HTTP API (no SDK)
- `docs/integrations/langfuse.md` — Langfuse trace forwarding over the HTTP API (no SDK)
- `docs/integrations/langsmith.md` — LangSmith trace forwarding over the HTTP API (no SDK)
- `docs/integrations/braintrust.md` — Braintrust trace forwarding over the HTTP API (no SDK)
- `docs/integrations/personal-agent-protocol.md` — Personal Agent Protocol traffic: who wrote each message, a person or an AI
- `docs/integrations/warehouses/README.md` — Snowflake, BigQuery, Databricks ingestion through a SQL view and warehouse import (no SDK)
- `docs/integrations/claude-code.md` — Claude Code sessions and commit outcomes
- `docs/integrations/codex.md` — Codex sessions and commit outcomes
- `docs/integrations/goose.md` — goose sessions and commit outcomes
- `docs/integrations/cursor.md` — Cursor sessions and commit outcomes
- `docs/integrations/gemini-cli.md` — Gemini CLI sessions and commit outcomes
- `docs/integrations/copilot.md` — GitHub Copilot sessions and commit outcomes
- `docs/integrations/buzz.md` — Buzz conversations from the relay archive (no SDK)
- `docs/integrations/recipes/code-outcomes.md` — Join coding-agent sessions to commits, PRs, and CI
- `docs/integrations/routers.md` — Inference routers and AI gateways: SDK wrap, router-exported OTLP spans, or HTTP API
- `docs/integrations/strands.md` — AWS Strands (Python) native OTLP export
- `docs/integrations/google-adk.md` — Google ADK native OTLP export
- `docs/integrations/vercel-ai-sdk.md` — Vercel AI SDK native OTLP export
- `docs/integrations/pydantic-ai.md` — Pydantic AI native OTLP export
- `docs/integrations/mastra.md` — Mastra native OTLP export
- `docs/integrations/microsoft-agent-framework.md` — Microsoft Agent Framework native OTLP export
- `docs/integrations/openinference.md` — OpenInference native OTLP export
- `docs/integrations/amazon-bedrock-agentcore.md` — Amazon Bedrock AgentCore native OTLP export
- `docs/integrations/claude-platform.md` — Claude Platform traces from a console OTLP destination (no SDK)
- `docs/integrations/google-genai.md` — Google Gen AI SDK native OTLP export from its OpenTelemetry instrumentor
- `docs/integrations/privacy.md` — Client-side scrubbing for HTTP, OTLP, Batch, S3, and warehouse paths that do not run the SDK

## Event Schema (names)

- `[Agent] AI Response`
- `[Agent] Cluster Assignment`
- `[Agent] Embedding`
- `[Agent] Evaluator Result`
- `[Agent] Score`
- `[Agent] Session End`
- `[Agent] Session Enrichment`
- `[Agent] Session Record`
- `[Agent] Span`
- `[Agent] Tool Call`
- `[Agent] User Message`
