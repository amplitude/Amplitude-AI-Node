#!/usr/bin/env node

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const checkMode = process.argv.includes('--check');


function extractContentShapingExcerpt(guidePath) {
  const start = '<!-- llms-excerpt:content-shaping:start -->';
  const end = '<!-- llms-excerpt:content-shaping:end -->';
  const raw = readFileSync(guidePath, 'utf8');
  const i = raw.indexOf(start);
  const j = raw.indexOf(end);
  if (i === -1 || j === -1 || j <= i) {
    throw new Error(
      `Missing content-shaping excerpt markers in ${guidePath} (expected ${start} and ${end})`,
    );
  }
  return raw.slice(i + start.length, j).trim();
}

const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const catalog = JSON.parse(
  readFileSync(join(root, 'data', 'agent_event_catalog.json'), 'utf8'),
);
const integrations = JSON.parse(
  readFileSync(join(root, 'docs', 'integrations', 'manifest.json'), 'utf8'),
);
const platforms = integrations.platforms;
const runtimes = integrations.runtimes ?? [];
const protocols = integrations.protocols ?? [];
const hostedPlatforms = platforms.filter((p) => p.category === 'hosted_agent_platform');
const tracingTools = platforms.filter((p) => p.category === 'tracing_tool');
const warehouses = integrations.warehouses;
const frameworks = integrations.frameworks ?? [];
const providers = integrations.providers ?? [];
const providerRoutes = {
  console_otlp_destination: {
    decision: 'add a Custom OTLP destination in the provider console (no code in the agent)',
    label: 'traces from a console OTLP destination (no SDK)',
  },
  otel_instrumentor: {
    decision: "export the OpenTelemetry instrumentor's spans over native OTLP",
    label: 'native OTLP export from its OpenTelemetry instrumentor',
  },
};
const providerRoute = (p) => {
  const route = providerRoutes[p.extraction_methods?.[0]];
  if (!route) throw new Error(`manifest provider ${p.id} has no known extraction method`);
  return route;
};
const codingAgents = integrations.coding_agents ?? { harnesses: [], recipes: [] };
const platformGuideLabel = (p) =>
  p.category === 'tracing_tool'
    ? `${p.name} trace forwarding over the HTTP API (no SDK)`
    : `${p.name} conversation ingestion over the HTTP API (no SDK)`;

const toolNames = [
  'get_event_schema',
  'get_integration_pattern',
  'validate_setup',
  'suggest_instrumentation',
  'validate_file',
  'search_docs',
  'scan_project',
  'generate_verify_test',
  'instrument_file',
];

const resources = ['amplitude-ai://event-schema', 'amplitude-ai://integration-patterns', 'amplitude-ai://instrument-guide'];
const events = Array.isArray(catalog?.events)
  ? catalog.events
      .filter((event) => event?.deprecated !== true)
      .map((event) => event?.event_type)
      .filter((name) => typeof name === 'string')
      .sort((a, b) => a.localeCompare(b))
  : [];

const mcpArgs = JSON.stringify(['-y', '-p', packageJson.name, 'amplitude-ai', 'mcp']).replaceAll(',', ', ');
const mcpServerJson = `"amplitude-ai": { "command": "npx", "args": ${mcpArgs} }`;
const mcpJsonGeneric = `{ ${mcpServerJson} }`;
const mcpJsonCursor = `{ "mcpServers": { ${mcpServerJson} } }`;
const claudeAddCommand = `claude mcp add --scope project amplitude-ai -- npx -y -p ${packageJson.name} amplitude-ai mcp`;
const codexToml = `[mcp_servers.amplitude-ai]\ncommand = "npx"\nargs = ${mcpArgs}`;

// Public guide URLs track main. Search already indexes that ref, and a version tag
// would need a docs edit on every release. The published package still matches the
// guide that was on main when the tag was cut.
const releaseRawPrefix = 'https://raw.githubusercontent.com/amplitude/Amplitude-AI-Node/main/';
const rawRefPattern = /https:\/\/raw\.githubusercontent\.com\/amplitude\/Amplitude-AI-Node\/[^/\s"'`]+\//g;
const pinnedRawUrlFiles = [
  join('docs', 'integrations', 'manifest.json'),
  join('docs', 'integrations', 'README.md'),
  join('docs', 'integrations', 'analytics-metadata.schema.json'),
];

const generatedHeader = '<!-- GENERATED FILE: do not edit manually. Update scripts/generate-agent-docs.mjs instead. -->';

const agentsMd = `# AGENTS.md

Package: \`${packageJson.name}\` v${packageJson.version}

## Install

\`\`\`bash
pnpm add ${packageJson.name}
\`\`\`

## MCP Server Setup

The SDK ships an MCP server for AI coding agents. It provides project scanning,
file validation, instrumentation, test generation, and the complete API reference.

Install \`${packageJson.name}\` in the project first, and configure the server per
project (not in a global config) so it runs the version installed in that project.
Always name the scoped package in \`npx\` (\`npx -y -p ${packageJson.name} amplitude-ai ...\`):
\`amplitude-ai\` is only a bin name, and \`npx\` without \`-p\` looks it up as a separate package.

### Cursor

Add to \`.cursor/mcp.json\` in your project root:
\`\`\`json
${mcpJsonCursor}
\`\`\`
Then point the agent at the instrumentation guide: \`node_modules/@amplitude/ai/amplitude-ai.md\`

### Claude Code

\`\`\`bash
${claudeAddCommand}
\`\`\`
This writes \`.mcp.json\` in the project root. Then point the agent at the instrumentation guide: \`node_modules/@amplitude/ai/amplitude-ai.md\`

### OpenAI Codex CLI

Add to \`.codex/config.toml\` in your project root (Codex reads project config for trusted projects):
\`\`\`toml
${codexToml}
\`\`\`
Codex auto-reads this \`AGENTS.md\` file for context.

### Generic (any MCP-compatible agent)

\`\`\`json
${mcpJsonGeneric}
\`\`\`

## Decision Tree

- **Default: use \`ai.agent(...).session(...)\` with provider wrappers** — gives you every event type, per-user analytics, session enrichment, quality scoring.
- Already have a provider client: use \`wrap()\` to instrument it.
- Multiple agents collaborating: use \`session.runAs(childAgent, fn)\` for automatic identity propagation.
- Need tool telemetry: use \`tool()\`.
- Need span/observability: use \`observe()\`.
- Cannot modify call sites at all: use \`patch()\` for aggregate-only monitoring (no per-user analytics).
- Already emit OTEL GenAI spans: use \`AmplitudeAgentExporter({ amplitudeAI: ai })\` (or \`enableOtel()\`) to map them to [Agent] events.
- LangChain / LangGraph: use \`AmplitudeCallbackHandler\` (duck-typed; implements \`handleChatModelStart\` for User Message).
- App reads an A/B test or feature flag that changes agent behavior: pass the assignment as \`experiments\` — \`experimentsFromAmplitude(variants, { keys: [...] })\` for Amplitude Experiment, \`new AmplitudeAIHook({ flags: [...] })\` from \`@amplitude/ai/openfeature\` for any OpenFeature provider, or the literal entry — so \`[Agent] Experiments\` splits any chart by arm (see Experiments in \`amplitude-ai.md\`).
- Need agent-assistant guidance: run MCP prompt \`instrument_app\`.
- Want local verification: use \`MockAmplitudeAI().summary()\` for fill-rate report.
- HTML artifact snapshots are producer-owned content: existing capture modes and ordinary best-effort string redaction apply. Choose approved source content and preflight size before tracking; the SDK does not parse or sanitize rendered HTML.
- Agent runs on a hosted platform (${hostedPlatforms.map((p) => p.name).join(', ')}): no SDK; forward conversations over HTTP by following \`docs/integrations/<platform>.md\`.
- Voice agent you run yourself: add \`voiceTurnProperties({ direction, ... })\` as \`eventProperties\` on each turn, add \`sttMs\` / \`llmTtftMs\` / \`ttsTtfbMs\` stage latency and \`turnStartOffsetMs\` / \`turnEndOffsetMs\` call offsets when the stack reports them, use \`attach\` from \`@amplitude/ai/integrations/livekit\` for LiveKit Agents, \`PipecatVoiceTracker\` for Pipecat, \`RealtimeTurnMapper\` for the OpenAI Realtime API, and \`NovaSonicTurnMapper\` for Amazon Nova Sonic, and put \`recordingAttachment(url)\` on the last turn (a link only; Amplitude never fetches it). Never put a raw phone number in \`userId\` or \`deviceId\`; \`deviceId\` is the customer's choice, a hash is allowed, and no algorithm is required. See Step 3l in \`amplitude-ai.md\`.
${runtimes.map((r) => `- Agent built on the ${r.name}: the runtime owns the model loop, so there is nothing to wrap; forward live sessions from a hook by following \`docs/integrations/${r.id}.md\`.`).join('\n')}
- Developers use Claude Code, Codex, goose, Cursor, Gemini CLI or GitHub Copilot and you want those sessions and their commits in Agent Analytics: run \`amplitude-ai coding-agents init\`, then \`amplitude-ai coding-agents doctor\`, and follow \`docs/integrations/<harness>.md\` (${codingAgents.harnesses.filter((h) => h.id !== 'buzz').map((h) => h.id).join(', ')}). The key is \`AMPLITUDE_AI_API_KEY\`, falling back to \`AMPLITUDE_API_KEY\`; the outcomes workflow reads the \`AMPLITUDE_API_KEY\` repository secret. Set \`AMPLITUDE_SESSION_TRIGGER\` (\`interactive\`, \`headless\`, \`ci\`, \`scheduled\`, \`event\`) where the harness can't tell how a session started; it becomes \`[Agent] Session Trigger\` and the commit's \`Agent-Trigger\` trailer (CI runs are \`ci\` without it). The outcomes workflow sends each code outcome as \`[Agent] Score\` (Evaluation Source \`outcome\`) on the session that wrote the commit; chart them by \`[Agent] Score Name\` with \`docs/integrations/recipes/code-outcomes.md\`.
- Agent built on the Claude Agent SDK or the Codex SDK in your own app: use \`ClaudeAgentSDKTracker\` from \`@amplitude/ai/integrations/claude-agent-sdk\` or \`CodexSDKTracker\` from \`@amplitude/ai/integrations/codex-sdk\` inside \`ai.agent(...).session(...).run(...)\` (Path 1 of \`docs/integrations/claude-code.md\` and \`docs/integrations/codex.md\`).
- Agents talk in Buzz (block/buzz): read the relay archive and forward with \`docs/integrations/buzz.md\`.
${protocols.map((p) => `- Users reach your agent through their own personal agent over ${p.name}: set \`messageSource: 'personal_agent'\` on user turns an AI wrote and \`'user'\` on the user's own words, and put the personal agent in \`context\`. Use the Conversation ID as the session ID on every turn, a device ID from \`iss\` and \`sub\` until sign-in, and send one Session End when the conversation closes; follow \`docs/integrations/${p.id}.md\`.`).join('\n')}
- Agents call each other over A2A, ACP or HTTP, including agents another company runs: send context with \`injectA2aMetadata\` / \`injectAcpMeta\` / \`injectContext\`, and on the receiver pass the extracted context to \`agent.session({ context })\` (never spread its fields into session options). A context signed with a shared \`AMPLITUDE_AI_CONTEXT_KEYS\` joins the caller's session; anything else starts a new session linked by \`[Agent] Peer Agent ID\`. Reply with \`injectA2aResponseMetadata\` / \`injectAcpResultMeta\` / \`injectResponseHeaders\`, attach replies to the call with \`trackToolCall(..., { peer })\`, and spread \`contextProperties()\` into business events such as a checkout. See "Agents in other processes" in \`amplitude-ai.md\`.
- Conversations already traced in ${tracingTools.map((p) => p.name).join(', ')}: forward them, including history, over HTTP by following \`docs/integrations/<tool>.md\`.
- Conversations or traces already in a warehouse (${warehouses.sources.join(', ')}), including Google ADK's BigQuery Agent Analytics table (\`docs/integrations/warehouses/adk-bigquery-agent-analytics.md\`): follow \`docs/integrations/warehouses/README.md\`; check output with \`docs/integrations/check-agent-events.mjs\`.
- Requests go through an inference router or AI gateway (Fireworks, OpenRouter, LiteLLM, Requesty): follow \`docs/integrations/routers.md\` for the base URL, the \`context: { ingestion_path: 'gateway', gateway: '...' }\` tag, the routed model ID rule, and pricing; the per-request identity contract is \`docs/integrations/analytics-metadata.schema.json\`.
- Agent runs on AWS Strands (Python): export native OTLP by following \`docs/integrations/strands.md\`. Scrub content before export with \`docs/integrations/privacy.md\`. When the app already runs this SDK, \`AmplitudeAgentExporter\` / \`enableOtel()\` can map spans in process.
${frameworks.filter((f) => f.id !== 'strands').map((f) => `- Agent runs on ${f.name}: export native OTLP by following \`docs/integrations/${f.id}.md\`. Scrub content before export with \`docs/integrations/privacy.md\`. When the app already runs this SDK, \`AmplitudeAgentExporter\` / \`enableOtel()\` can map spans in process.`).join('\n')}
${providers.map((p) => `- Model calls go through ${p.name}${p.products ? ` (${p.products.join(', ')})` : ''} and you want them without the SDK: ${providerRoute(p).decision} by following \`docs/integrations/${p.id}.md\`. When your code makes the call, \`${p.native_alternative}\` records the same turns, with cost, in process; send each call one way, never both.`).join('\n')}

## MCP Surface

Tools:
${toolNames.map((name) => `- \`${name}\``).join('\n')}

Resources:
${resources.map((uri) => `- \`${uri}\``).join('\n')}

Prompt:
- \`instrument_app\` — Short prompt; fetch \`amplitude-ai://instrument-guide\` (full amplitude-ai.md) before editing

## Canonical Patterns

- zero-code patching — \`patch({ amplitudeAI: ai })\`
- wrap-openai — \`wrap(existingClient, ai)\`
- bound-agent-session — \`ai.agent('id').session({ sessionId, userId }).run(fn)\`
- multi-agent-runas — \`s.runAs(childAgent, fn)\`
- tool-decorator — \`tool(fn, { name: 'tool_name' })\`
- observe-spans — \`observe(fn, { name: 'span-name' })\`
- express-middleware — \`createAmplitudeAIMiddleware({ amplitudeAI: ai, userIdResolver })\`
- agent-protocol-propagation — \`agent.session({ context: extractA2aMetadata(message.metadata) })\`

## Gotchas

- \`session_id\` (\`sessionId\` in Node) is the conversation ID your app already has: the same on every turn, never a per-request UUID. \`[Agent] Session End\` is an explicit app event: send it only when the conversation has really ended. If there is no real end, don't send it; the idle timeout closes the session.
- \`tool()\` in Node requires explicit JSON schema for robust agent input shaping.
- Keep \`AMPLITUDE_AI_API_KEY\` available in runtime env for telemetry delivery.
- Use \`MockAmplitudeAI\` for deterministic tests.
- Call \`ai.flush()\` before returning from serverless handlers (Next.js, Lambda, Vercel).
- \`session.run()\` relies on \`AsyncLocalStorage\`; not available in Edge Runtime. **Cloudflare Workers:** do NOT import \`AmplitudeAI\`, \`AIConfig\`, or any runtime export from \`@amplitude/ai\` in Worker bundles — they pull in \`node:async_hooks\` / \`node:module\` which break Workers Builds. Use the SDK-free \`FetchAmplitudeClient\` pattern with direct \`[Agent]\` event construction (see "Edge Runtime / Cloudflare Workers" in amplitude-ai.md). Only \`import type { ... } from '@amplitude/ai/types'\` is safe.
- **User message text:** \`trackUserMessage(content, opts?)\` — put human-readable intent in \`content\`; large JSON / RAG / pipeline state in \`opts.context\` (preferred — maps to the registered \`[Agent] Context\` property, always queryable in charts), not as the only \`content\`, or session labels and segmentation show raw JSON. Avoid \`opts.eventProperties\` for custom dimensions on \`[Agent]\` events — unregistered properties may be silently dropped by schema enforcement.
- **Turns vs spans:** \`[Agent] User Message\` + \`[Agent] AI Response\` drive turn-level analytics; \`observe()\` / \`trackSpan()\` complement them — do not use spans alone for conversation metrics.
- **Gateways / custom \`baseURL\`:** use \`trackAiMessage\` with \`usage\` fields, the **real** routed model id, and \`totalCostUsd\` when genai-prices cannot resolve the model string (install \`@pydantic/genai-prices\` for automatic cost when supported). Tag gateway traffic with \`context: { ingestion_path: 'gateway', gateway: 'openrouter'|'litellm'|'requesty' }\`.
- **LangChain callbacks:** \`AmplitudeCallbackHandler\` is duck-typed (no hard \`@langchain/core\` dep). Prefer \`handleChatModelStart\` coverage for chat models.

## CLI

- \`amplitude-ai\` — Print instrumentation prompt for AI coding agents
- \`amplitude-ai --print-guide\` — Print the full amplitude-ai.md guide to stdout
- \`amplitude-ai mcp\` — Start the MCP server for AI coding agents
- \`amplitude-ai doctor [--json]\` — Validate environment, deps, and event pipeline
- \`amplitude-ai doctor --verify '<envelope JSON>' [--transport a2a|acp|http] [--json]\` — Explain why an agent context is or isn't trusted
- \`amplitude-ai status [--json]\` — Show SDK version, installed providers, and env config
- \`amplitude-ai coding-agents init [--harness claude-code|codex|goose|cursor|gemini|copilot] [--privacy full|metadata] [--region us|eu] [--api-key-stdin | --api-key-env NAME] [--dry-run] [--force] [--dir PATH] [--json]\` — Wire coding-agent sessions and commit outcomes into a repo
- \`amplitude-ai coding-agents doctor [--dir PATH] [--json]\` — Check that setup
- \`amplitude-ai hook codex [--dry-run]\` — Codex \`Stop\` hook: forward the finished turn (reads hook JSON on stdin, always exits 0)

## Testing

- Run package tests: \`pnpm --filter @amplitude/ai test\`
- Run typecheck: \`pnpm --filter @amplitude/ai test:typescript\`
- Run docs freshness: \`node scripts/generate-agent-docs.mjs --check\`

## Examples

- \`examples/zero-code.ts\`
- \`examples/wrap-openai.ts\`
- \`examples/multi-agent.ts\`
- \`examples/framework-integration.ts\`
- \`examples/experiments.ts\`
- \`examples/real-openai.ts\` (requires OPENAI_API_KEY)

## Instrumentation Guide

Fetch the public guide for the job. These URLs track \`main\`.

- Node app: fetch \`${releaseRawPrefix}amplitude-ai.md\` and follow it, then install \`${packageJson.name}\` as that guide says.
- Python app: \`python3 -m pip install amplitude-ai\`, then run \`amplitude-ai --print-guide\`.
- Hosted platform, ${runtimes.map((r) => `${r.name}, `).join('')}tracing tool, warehouse, gateway, model provider OTLP export, or AWS Strands: start at \`${releaseRawPrefix}docs/integrations/README.md\` and follow the linked page, including privacy.
- \`amplitude-ai.md\` — **Start here** once the package is installed. Complete 4-phase instrumentation workflow + API reference. The installed copy is \`node_modules/@amplitude/ai/amplitude-ai.md\`.
- \`llms-full.txt\` — Extended API reference with MCP tools and patterns
${runtimes.map((r) => `- \`docs/integrations/${r.id}.md\` — ${r.name} live sessions over the HTTP API, from a hook (no SDK)`).join('\n')}
${platforms.map((p) => `- \`docs/integrations/${p.id}.md\` — ${platformGuideLabel(p)}`).join('\n')}
${protocols.map((p) => `- \`docs/integrations/${p.id}.md\` — ${p.name} traffic: who wrote each message, a person or an AI`).join('\n')}
- \`docs/integrations/warehouses/README.md\` — ${warehouses.sources.join(', ')} ingestion through a SQL view and warehouse import (no SDK)
${codingAgents.harnesses.map((h) => `- \`docs/integrations/${h.id}.md\` — ${h.name} ${h.id === 'buzz' ? 'conversations from the relay archive (no SDK)' : 'sessions and commit outcomes'}`).join('\n')}
${codingAgents.recipes.map((r) => `- \`docs/integrations/recipes/${r.id}.md\` — Join coding-agent sessions to commits, PRs, and CI`).join('\n')}
- \`docs/integrations/routers.md\` — Inference routers and AI gateways: SDK wrap, router-exported OTLP spans, or HTTP API
- \`docs/integrations/strands.md\` — AWS Strands (Python) native OTLP export
${frameworks.filter((f) => f.id !== 'strands').map((f) => `- \`docs/integrations/${f.id}.md\` — ${f.name} native OTLP export`).join('\n')}
${providers.map((p) => `- \`docs/integrations/${p.id}.md\` — ${p.name} ${providerRoute(p).label}`).join('\n')}
- \`docs/integrations/privacy.md\` — Client-side scrubbing for HTTP, OTLP, Batch, S3, and warehouse paths that do not run the SDK

## Event Schema (names)

${events.map((name) => `- \`${name}\``).join('\n')}
`;

const llmsTxt = `${generatedHeader}
# llms.txt
package=${packageJson.name}
version=${packageJson.version}

[routing]
instrument-node=${releaseRawPrefix}amplitude-ai.md
instrument-python=python3 -m pip install amplitude-ai && amplitude-ai --print-guide
other-sources=${releaseRawPrefix}docs/integrations/README.md

[mcp.tools]
${toolNames.join('\n')}

[mcp.resources]
${resources.join('\n')}

[events]
${events.join('\n')}

[integrations]
${platforms.map((p) => `${p.id}=${p.raw_url}`).join('\n')}
${protocols.map((p) => `${p.id}=${p.raw_url}`).join('\n')}
warehouses=${warehouses.raw_url}
${codingAgents.harnesses.map((h) => `${h.id}=${h.raw_url}`).join('\n')}
${codingAgents.recipes.map((r) => `${r.id}=${r.raw_url}`).join('\n')}
routers=${integrations.routers.raw_url}
${frameworks.map((f) => `${f.id}=${f.raw_url}`).join('\n')}
${providers.map((p) => `${p.id}=${p.raw_url}`).join('\n')}
privacy=${integrations.privacy.raw_url}
${integrations.schemas.map((s) => `${s.id}-schema=${s.raw_url}`).join('\n')}
${integrations.tools.map((t) => `${t.id}=${t.raw_url}`).join('\n')}
`.replace(rawRefPattern, releaseRawPrefix);

const mcpSchema = JSON.stringify(
  {
    generated: true,
    package: packageJson.name,
    version: packageJson.version,
    prompt: 'instrument_app',
    tools: toolNames,
    resources,
  },
  null,
  2,
);

const llmsFullTxt = `# llms-full.txt
# @amplitude/ai ${packageJson.version} — Complete API Reference for AI Coding Agents
#
# This file is the definitive guide for any coding agent instrumenting
# a JavaScript/TypeScript AI application with @amplitude/ai.
# For tool discovery only, see llms.txt.

## Quick Setup for AI Coding Agents

Install the SDK, then configure your coding agent's MCP server for
project analysis tools (scan_project, validate_file):

\`\`\`bash
pnpm add @amplitude/ai
\`\`\`

MCP config (one line — works with any MCP-compatible agent). Configure it per
project, and always name the scoped package in npx:
\`\`\`json
${mcpJsonGeneric}
\`\`\`

Agent-specific setup:

Cursor: Add to .cursor/mcp.json in the project root:
  ${mcpJsonCursor}
  Then point the agent at: node_modules/@amplitude/ai/amplitude-ai.md

Claude Code (writes .mcp.json in the project root):
  ${claudeAddCommand}
  Then point the agent at: node_modules/@amplitude/ai/amplitude-ai.md

Codex CLI: Add to .codex/config.toml in the project root:
${codexToml.split('\n').map((line) => `  ${line}`).join('\n')}
  AGENTS.md in the npm package is auto-read by Codex.

Without MCP: Read amplitude-ai.md for the complete guided workflow, or this file for the API reference.

## Instrumentation Workflow (4 Phases)

Phase 1 — Detect: Run scan_project MCP tool (or read package.json + grep for providers manually).
Phase 2 — Discover: Identify agents, call sites, delegation patterns. Read source files.
Phase 3 — Instrument: Create bootstrap file, swap providers, add session wrapping, tool tracking.
Phase 4 — Verify: Run tsc --noEmit, validate_file on changed files, amplitude-ai doctor.

For the full guided workflow with code examples for every phase,
read the MCP resource: amplitude-ai://instrument-guide

---

## Core API

### AmplitudeAI(options)
Initialize the SDK. Required entry point.
\`\`\`
import { AmplitudeAI, AIConfig } from '@amplitude/ai';
const ai = new AmplitudeAI({
  apiKey: string,
  config?: new AIConfig({
    contentMode?: 'full' | 'metadata_only' | 'customer_enriched',
    redactPii?: boolean,
    debug?: boolean,
  }),
});
\`\`\`

### patch(options) / unpatch()
Zero-code instrumentation. Monkey-patches all detected provider SDKs.
Captures aggregate \`[Agent] AI Response\` events only — no user identity, no funnels. Use as a quick verification or for legacy codebases where you cannot modify call sites.
\`\`\`
import { patch, unpatch } from '@amplitude/ai';
patch({ amplitudeAI: ai });
// All provider calls are now tracked. Call unpatch() to restore.
\`\`\`

### wrap(client, ai, opts?)
Wrap an existing provider client without changing its construction.
\`\`\`
import { wrap } from '@amplitude/ai';
const instrumented = wrap(existingOpenAIClient, ai);
\`\`\`

### ai.agent(agentId, opts?) → BoundAgent
Create a bound agent for identity and session lineage.
\`\`\`
const agent = ai.agent('shopping-agent', {
  description?: string,   // human-readable, appears in event streams
  userId?: string,
  parentAgentId?: string,
  customerOrgId?: string,
  agentVersion?: string,
  env?: string,
  context?: Record<string, unknown>,
  sessionId?: string,
  groups?: Record<string, unknown>,
  deviceId?: string,
  browserSessionId?: string,
  experiments?: { key, variant, provider?, unit? }[], // see Experiments
});
\`\`\`

### agent.child(agentId, overrides?) → BoundAgent
Create a child agent that inherits parent identity.
\`\`\`
const recipeAgent = shoppingAgent.child('recipe-agent', {
  description: 'Finds recipes and checks ingredient availability',
});
\`\`\`

### agent.session(opts?) → Session
Create a session for multi-turn tracking.
\`\`\`
const session = agent.session({
  sessionId?: string,        // your conversation ID, same on every turn (random UUID + one-time warning if omitted)
  userId?: string,
  deviceId?: string,
  browserSessionId?: string, // links to Amplitude browser session
  autoFlush?: boolean,       // auto-flush on completion (default: auto-detect serverless)
  experiments?: { key, variant, provider?, unit? }[], // overrides the agent's, by key
  trackSessionEnd?: boolean, // send Session End when run() exits (default false)
});
\`\`\`

### session.run(fn) / session.runSync(fn)
Execute code within session context. Sends no Session End on exit unless \`trackSessionEnd: true\` or \`s.setEnrichments()\` was called.
Provider calls inside run() are automatically tagged with session/agent identity.
\`\`\`
await session.run(async (s) => {
  s.trackUserMessage(content);
  // ... LLM calls are auto-tracked by provider wrappers ...
  s.trackAiMessage(response, model, provider, latencyMs);
});
// No Session End here. Where your app defines the end (user closes the chat,
// ticket resolved), call agent.trackSessionEnd({ sessionId }); otherwise the
// idle timeout closes the session.
\`\`\`

### s.runAs(childAgent, fn) / s.runAsSync(childAgent, fn)
Delegate to a child agent within the same session.
Shares sessionId, traceId, turn counter. Does NOT emit Session End for child.
\`\`\`
await s.runAs(recipeAgent, async (cs) => {
  cs.trackUserMessage('Find me a pancake recipe');
  // LLM calls here are tagged with recipe-agent's agentId
  // parentAgentId is automatically set to shopping-agent
});
\`\`\`

### s.trackUserMessage(content, opts?) → eventId
Track a user message. Returns the event ID. The \`content\` string becomes \`$llm_message.text\` in Amplitude — use a short natural-language line; put structured segmentation dimensions in \`opts.context\` (maps to the registered \`[Agent] Context\` property). Avoid \`opts.eventProperties\` for custom dimensions on \`[Agent]\` events — unregistered properties may not be queryable.
\`\`\`
s.trackUserMessage('What recipes do you have for pancakes?');
s.trackUserMessage('Summarize the design doc', { context: { outline: docOutline } });
\`\`\`

### s.trackAiMessage(content, model, provider, latencyMs, opts?) → eventId
Track an AI response. Use when provider wrappers can't auto-capture (e.g. Assistants API, gateways). Pass **token usage** from the provider response; use the **real** model id (not an internal gateway label). Set \`totalCostUsd\` in \`opts\` if automatic cost lookup cannot resolve the model.
\`\`\`
s.trackAiMessage('Here are some pancake recipes...', 'gpt-4o-mini', 'openai', 1250, {
  inputTokens: 150, outputTokens: 400, totalTokens: 550,
});
\`\`\`

### s.trackToolCall(toolName, latencyMs, success, opts?) → eventId
Track a tool call explicitly (prefer tool() HOF instead).
\`\`\`
s.trackToolCall('search_products', 45, true);
\`\`\`

### s.score(name, value, targetId, opts?)
Track a quality score (user feedback, automated eval, reviewer).
\`\`\`
s.score('user-feedback', 1, 'msg-001', { targetType: 'message', source: 'user' });
\`\`\`

### ai.score(opts)
Track a score outside session context.
\`\`\`
ai.score({ userId, name: 'user-feedback', value: 1, targetId: 'msg-001', targetType: 'message', source: 'user' });
\`\`\`

### ai.flush() / agent.flush()
Flush pending events. CRITICAL for serverless (Next.js, Vercel, Lambda):
\`\`\`
await session.run(async (s) => { /* ... */ });
await ai.flush(); // Must call before returning response in serverless!
\`\`\`

### tool(fn, opts?) / tool(opts)(fn)
Higher-order function that wraps a function to auto-emit [Agent] Tool Call events.
Works inside session.run() — automatically inherits session/agent context.
\`\`\`
import { tool } from '@amplitude/ai';
const searchProducts = tool(async (args: { query: string }) => { /* ... */ }, {
  name: 'search_products',
});
// Inside session.run(), just call the wrapped function:
const results = await searchProducts({ query: 'pancakes' });
// [Agent] Tool Call event is automatically emitted with duration, success, input/output.
\`\`\`

### Experiments
Record A/B test or feature flag assignment with \`experiments\`, not \`context\`:
\`\`\`
const agent = ai.agent('support-bot', { experiments: [{ key: 'router', variant: 'fast' }] });
await agent.session({ userId: 'u1', experiments: [{ key: 'prompt', variant: 'v2', provider: 'statsig' }] }).run(async (s) => {
  s.trackUserMessage('Hi', { experiments: [{ key: 'retry', variant: 'on', unit: 'turn' }] });
});
\`\`\`
Every event carries \`[Agent] Experiments\` (an array of \`"key:variant"\` strings; split charts by it) and, when exactly one experiment applies, also \`[Agent] Experiment Key\` / \`Variant\` / \`Unit\` / \`Provider\`. Call entries override session entries, which override agent entries, by key; \`child()\` and \`runAs()\` inherit them. \`unit\` is \`agent_session\` (default), \`turn\`, or \`span\`. Key, variant, and provider are up to 256 characters, keys without \`:\`; at most 32 per event; invalid entries are dropped with a debug log.
Take the assignment from the flag tool in use: \`experiments: experimentsFromAmplitude(variants, { keys: [...] })\` for an Amplitude Experiment \`fetchV2()\` / \`evaluateV2()\` result (\`provider: "amplitude"\`, fallback variants skipped; \`keys\` names the experiment flags, otherwise every flag is recorded and more than 32 warns); \`OpenFeature.addHooks([new AmplitudeAIHook({ flags: [...] })])\` from \`@amplitude/ai/openfeature\` for any OpenFeature provider (each listed flag evaluated inside a session is recorded with the provider's name; \`variantOf: (key, value) => ...\` names the arm for object-valued flags such as Statsig experiments); \`s.addExperiments([...])\` for an assignment learned after the session was entered. Neither sends an exposure event. Requires \`@amplitude/ai\` 0.25.0 or later.

### observe(fn, opts?) / observe(opts)(fn)
Higher-order function that wraps a function to auto-emit [Agent] Span events.
Creates a session boundary if none exists.
\`\`\`
import { observe } from '@amplitude/ai';
const handleRequest = observe(async (req) => { /* ... */ }, { name: 'request-handler' });
\`\`\`

### injectContext() / extractContext(headers)
Cross-service context propagation for message queues and microservices.
\`\`\`
import { injectContext, extractContext } from '@amplitude/ai';
// Sender (inside session.run):
const headers = injectContext();
await queue.send({ payload, headers });
// Receiver: pass the context; never copy its fields into session options.
const session = agent.session({ context: extractContext(message.headers) });
\`\`\`
Signed context (\`AMPLITUDE_AI_CONTEXT_KEYS\` on both sides) joins the sender's session; anything else is linked with \`[Agent] Peer Agent ID\`. See "Agents in other processes" below.

### createAmplitudeAIMiddleware(opts)
Express/Fastify/Hono middleware that opens a session context per request. It sends no Session End unless \`trackSessionEvents: true\`.
\`\`\`
import { createAmplitudeAIMiddleware } from '@amplitude/ai';
app.use(createAmplitudeAIMiddleware({
  amplitudeAI: ai,
  userIdResolver: (req) => req.user?.id ?? null, // authenticated user, not a request header
  sessionIdResolver: (req) => req.body?.conversationId ?? null, // same on every turn
}));
\`\`\`

### MockAmplitudeAI (testing)
Deterministic test double. Captures events in-memory.
\`\`\`
import { AIConfig } from '@amplitude/ai';
import { MockAmplitudeAI } from '@amplitude/ai/testing';
const mock = new MockAmplitudeAI(new AIConfig({ contentMode: 'full' }));
const agent = mock.agent('test-agent', { userId: 'u1' });
await agent.session({ sessionId: 's1' }).run(async (s) => { /* ... */ });
mock.getEvents()                              // all events
mock.getEvents('[Agent] Tool Call')            // filtered by type
mock.eventsForAgent('recipe-agent')           // filtered by agent ID
mock.assertEventTracked('[Agent] User Message', { userId: 'u1' })
mock.assertSessionClosed('s1')
await mock.flush();
\`\`\`

---

## Provider Wrappers

| Provider    | Import                           | Streaming | Tool Calls | TTFB | Cache |
|-------------|----------------------------------|-----------|------------|------|-------|
| OpenAI      | \`new OpenAI({ amplitude: ai })\`  | Yes       | Yes        | Yes  | Yes   |
| Anthropic   | \`new Anthropic({ amplitude: ai })\`| Yes      | Yes        | Yes  | Yes   |
| Gemini      | \`new Gemini({ amplitude: ai })\`  | Yes       | No         | No   | No    |
| AzureOpenAI | \`new AzureOpenAI({ amplitude: ai })\`| Yes    | Yes        | Yes  | No    |
| Bedrock     | \`new Bedrock({ amplitude: ai })\` | Yes       | Yes        | No   | No    |
| Mistral     | \`new Mistral({ amplitude: ai })\` | Yes       | No         | No   | No    |

All wrappers are imported from '@amplitude/ai'.

---

## Canonical Patterns

### 1. Zero-code (patch)
\`\`\`typescript
import { AmplitudeAI, patch } from '@amplitude/ai';
const ai = new AmplitudeAI({ apiKey: process.env.AMPLITUDE_AI_API_KEY! });
patch({ amplitudeAI: ai });
\`\`\`

### 2. Wrap existing client
\`\`\`typescript
import { AmplitudeAI, wrap } from '@amplitude/ai';
const ai = new AmplitudeAI({ apiKey: process.env.AMPLITUDE_AI_API_KEY! });
const instrumented = wrap(existingOpenAIClient, ai);
\`\`\`

### 3. Provider wrapper (recommended)
\`\`\`typescript
import { AmplitudeAI, AIConfig, OpenAI } from '@amplitude/ai';
const ai = new AmplitudeAI({
  apiKey: process.env.AMPLITUDE_AI_API_KEY!,
  config: new AIConfig({ contentMode: 'full', redactPii: true }),
});
const openai = new OpenAI({ amplitude: ai, apiKey: process.env.OPENAI_API_KEY! });
\`\`\`

### 4. Multi-agent with session + runAs (recommended for multi-agent apps)
\`\`\`typescript
import { AmplitudeAI, AIConfig, OpenAI, tool } from '@amplitude/ai';

const ai = new AmplitudeAI({ apiKey: process.env.AMPLITUDE_AI_API_KEY!, config: new AIConfig({ contentMode: 'full', redactPii: true }) });
const openai = new OpenAI({ amplitude: ai, apiKey: process.env.OPENAI_API_KEY! });

const orchestrator = ai.agent('shopping-agent', { description: 'Orchestrates shopping requests' });
const recipeAgent = orchestrator.child('recipe-agent', { description: 'Finds recipes' });

const askRecipeAgent = tool(async (args: { query: string }) => {
  // ... calls openai inside s.runAs(recipeAgent, ...)
}, { name: 'ask_recipe_agent' });

export async function POST(req: Request) {
  const { messages } = await req.json();
  const userId = await getAuthenticatedUserId(req); // from your auth, never the request body
  const browserSessionId = req.headers.get('x-amplitude-session-id');
  const deviceId = req.headers.get('x-amplitude-device-id');

  return orchestrator.session({ userId, browserSessionId, deviceId }).run(async (s) => {
    s.trackUserMessage(messages[messages.length - 1].content);

    // Provider calls auto-tracked. tool() calls auto-tracked.
    const response = await openai.chat.completions.create({ model: 'gpt-4o-mini', messages });

    s.trackAiMessage(response.choices[0].message.content, 'gpt-4o-mini', 'openai', latencyMs);
    await ai.flush(); // serverless: flush before returning
    return Response.json({ content: response.choices[0].message.content });
  });
}
\`\`\`

### 5. Express middleware
\`\`\`typescript
import { AmplitudeAI, createAmplitudeAIMiddleware } from '@amplitude/ai';
const ai = new AmplitudeAI({ apiKey: process.env.AMPLITUDE_AI_API_KEY! });
app.use(createAmplitudeAIMiddleware({
  amplitudeAI: ai,
  userIdResolver: (req) => req.user?.id ?? null, // authenticated user, not a request header
  acceptContext: true, // optional: link calls from other agent services (signed context joins their session)
}));
\`\`\`

### 6. Agents in other processes (A2A, ACP, HTTP)
\`\`\`typescript
import {
  extractA2aMetadata, injectA2aMetadata, injectA2aResponseMetadata, contextProperties,
} from '@amplitude/ai';

// Caller, inside session.run(): send context; the user ID stays out unless identity is set.
message.metadata = injectA2aMetadata(message.metadata);
const reply = await client.sendMessage({ message });
s.trackToolCall('call_seller', latencyMs, true, { peer: extractA2aMetadata(reply.metadata) });

// Receiver: pass the extracted context; never copy its fields into session options.
const session = agent.session({ context: extractA2aMetadata(message.metadata) });
await session.run(async () => ({ ...result, metadata: injectA2aResponseMetadata(result.metadata) }));

// Business events join the agent session in charts:
amplitude.track('Checkout Completed', { orderId, ...contextProperties() });
\`\`\`
Signed context (\`AMPLITUDE_AI_CONTEXT_KEYS\` on both sides) is trusted: the receiver joins the caller's session, user, parent agent and trace. Unsigned or failed context is untrusted: the receiver starts its own session and trace and records \`[Agent] Peer Agent ID\`, \`[Agent] Peer Session ID\` and \`[Agent] Peer Trace ID\`. Every event also carries \`[Agent] Context Trust\`, \`[Agent] Context Verify Result\`, \`[Agent] Actor Type\` and \`[Agent] Identity Type\`. ACP uses \`injectAcpMeta\` / \`extractAcpMeta\` / \`injectAcpResultMeta\`; HTTP uses \`injectContext\` / \`extractContext\` / \`injectResponseHeaders\`. A browser that can't hold a key gets a context minted by its backend with \`mintContext({ sessionId, userId })\`.

### 7. Testing with MockAmplitudeAI
\`\`\`typescript
import { AIConfig, tool } from '@amplitude/ai';
import { MockAmplitudeAI } from '@amplitude/ai/testing';
const mock = new MockAmplitudeAI(new AIConfig({ contentMode: 'full' }));
const agent = mock.agent('test-agent');
const session = agent.session({ userId: 'test-user', sessionId: 'test-session' });
await session.run(async (s) => {
  s.trackUserMessage('hello');
});
expect(mock.getEvents('[Agent] User Message').length).toBe(1);
mock.assertSessionClosed('test-session');
\`\`\`

---

## MCP Tools (via amplitude-ai mcp)

All tools are available when the MCP server is connected.

### scan_project(root_path) → ScanResult
Detect framework, providers, agents, call sites, and multi-agent signals.
Returns structured JSON with: framework, providers[], agents[] (each with inferred_id,
file, call_site_details, tool_definitions), is_multi_agent, multi_agent_signals[],
has_streaming, has_edge_runtime, has_frontend_deps, recommendations[].
Use this as the first step of instrumentation.

### validate_file(source, language?) → FileAnalysis
AST-based analysis of a single file for uninstrumented LLM call sites.
Returns: call_sites[] with instrumented (bool), has_patch, has_amplitude_import,
has_session_context. Run before and after instrumentation to verify coverage.

### instrument_file(source, language?, scan_result?) → InstrumentedSource
Apply text-based provider swap and session transforms.
Best for simple import swaps. For multi-agent patterns, prefer direct editing.

### generate_verify_test(scan_result) → TestSource
Generate a vitest verification test using MockAmplitudeAI.
Tests each discovered agent and multi-agent delegation.

### validate_setup() → SetupStatus
Check required environment variables (AMPLITUDE_AI_API_KEY, etc.).

### suggest_instrumentation(framework?, provider?, content_tier?) → Guidance
Framework-specific instrumentation guidance with content-tier and privacy defaults.

### get_event_schema(event_type?) → EventSchema
Return the event property catalog for all or specific event types.

### get_integration_pattern(id?) → Pattern
Return canonical instrumentation patterns (zero-code, wrap, bound-agent, etc.).

### search_docs(query, max_results?) → SearchResults
Keyword search over README, this file, and amplitude-ai.md.

## MCP Resources

### amplitude-ai://event-schema
Full event property catalog (all [Agent] event types and their properties).

### amplitude-ai://integration-patterns
Canonical instrumentation patterns as structured JSON.

### amplitude-ai://instrument-guide
The complete 4-phase instrumentation workflow (Detect → Discover → Instrument → Verify)
with code examples for every step. Read this for guided instrumentation.

---

## CLI

- \`amplitude-ai\` — Print instrumentation prompt for AI coding agents
- \`amplitude-ai --print-guide\` — Print the full amplitude-ai.md guide to stdout
- \`amplitude-ai mcp\` — Start the MCP server for AI coding agents
- \`amplitude-ai doctor [--json] [--no-mock-check]\` — Validate environment and event pipeline
- \`amplitude-ai doctor --verify '<envelope JSON>' [--transport a2a|acp|http] [--json]\` — Explain why an agent context is or isn't trusted
- \`amplitude-ai status [--json]\` — Show SDK version, installed providers, and env config
- \`amplitude-ai coding-agents init [--harness claude-code|codex|goose|cursor|gemini|copilot] [--privacy full|metadata] [--region us|eu] [--api-key-stdin | --api-key-env NAME] [--dry-run] [--force] [--dir PATH] [--json]\` — Wire coding-agent sessions and commit outcomes into a repo
- \`amplitude-ai coding-agents doctor [--dir PATH] [--json]\` — Check that setup
- \`amplitude-ai hook codex [--dry-run]\` — Codex \`Stop\` hook: forward the finished turn (reads hook JSON on stdin, always exits 0)
- \`amplitude-ai --help\` / \`amplitude-ai --version\`

---

## Events Emitted

| Event Type | Emitted By |
|---|---|
| [Agent] User Message | s.trackUserMessage() |
| [Agent] AI Response | Provider wrappers (auto) or s.trackAiMessage() |
| [Agent] Tool Call | tool() HOF (auto) or s.trackToolCall() |
| [Agent] Span | observe() HOF (auto) or s.trackSpan() |
| [Agent] Session End | agent.trackSessionEnd() (explicit), or session.run() exit with trackSessionEnd: true or setEnrichments() |
| [Agent] Score | ai.score() or s.score() |
| [Agent] Embedding | provider wrappers (auto) |
| [Agent] Session Enrichment | s.trackSessionEnrichment() |

---

## Common Errors

- "No events captured" → Ensure session.run() wraps your LLM calls
- "patch() drops events silently" → patch() requires active SessionContext; use session.run()
- "flush() timeout" → Call ai.flush() before process exit in serverless (Next.js, Lambda)
- "tool() not tracking" → tool() must be called inside session.run() to inherit context
- "child agent events missing parentAgentId" → Use s.runAs(child, fn), not direct child calls
- "observe() not emitting spans" → observe() must be called inside session.run() for session context
`;

const contentShapingExcerpt = extractContentShapingExcerpt(
  join(root, 'amplitude-ai.md'),
);
const llmsFullTxtWithExcerpt = `${llmsFullTxt}
---

## Content shaping (excerpt from amplitude-ai.md)

Full guide: \`amplitude-ai.md\` or MCP resource \`amplitude-ai://instrument-guide\`.

${contentShapingExcerpt}
`;

const outputs = [
  { path: join(root, 'AGENTS.md'), content: agentsMd },
  { path: join(root, 'llms.txt'), content: llmsTxt },
  { path: join(root, 'llms-full.txt'), content: llmsFullTxtWithExcerpt },
  { path: join(root, 'mcp.schema.json'), content: `${mcpSchema}\n` },
  ...pinnedRawUrlFiles.map((file) => ({
    path: join(root, file),
    content: readFileSync(join(root, file), 'utf8').replace(rawRefPattern, releaseRawPrefix),
  })),
];

let stale = false;
for (const output of outputs) {
  let existing = '';
  try {
    existing = readFileSync(output.path, 'utf8');
  } catch {
    existing = '';
  }
  if (existing !== output.content) {
    stale = true;
    if (!checkMode) {
      writeFileSync(output.path, output.content);
    }
  }
}

if (checkMode && stale) {
  process.stderr.write(
    'Generated docs are stale. Run: node scripts/generate-agent-docs.mjs\n',
  );
  process.exit(1);
}
