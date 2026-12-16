# Instrument with @amplitude/ai

> **Reference:** [Agent Analytics SDK docs](https://amplitude.com/docs/sdks/agent-analytics/sdk#install-the-sdk)

Auto-instrument a JS/TS AI app with `@amplitude/ai` in 5 phases: **Detect → Discover → Instrument → Verify → Ship**. The result is a fully instrumented app with provider wrappers, session lifecycle, multi-agent delegation (when detected), and a verification test proving correctness — all before deploying anything.

---

## Phase 1: Detect Environment

1. Read `package.json` for dependencies
2. Detect framework: `next` → Next.js, `express` → Express, `fastify` → Fastify, `hono` → Hono
3. Detect LLM providers: `openai`, `@anthropic-ai/sdk`, `@google/generative-ai`, `@google/genai`, `@aws-sdk/client-bedrock-runtime`, `@mistralai/mistralai`. Also detect **local/on-device LLMs**: `node-llama-cpp`, `@ollama/sdk`, `ollama`, `lmstudio` in deps, or a `baseURL` pointing to `localhost` / `127.0.0.1` that is not a known proxy (LiteLLM, OpenRouter, etc.) — flag these as `Local LLM: yes`. No `@amplitude/ai` wrapper exists for local models; plan manual tracking. Also detect **OpenAI-compatible proxies** (custom `baseURL` that does **not** match OpenAI's official endpoints `api.openai.com` or `us.api.openai.com` — e.g., an in-house gateway or a client library that forwards to multiple models): there is often **no** `@amplitude/ai` provider wrapper for that hop — plan **`trackAiMessage`** with **`usage`** from the **completion response** (or final stream chunk), same as stock `openai`. **Do not flag a `baseURL` set to an official OpenAI endpoint as a proxy** — the standard provider wrapper works fine.
4. Detect agent frameworks: `langchain`, `@langchain/core`, `llamaindex`, `@openai/agents`, `crewai`
5. Detect existing instrumentation: `@amplitude/ai` in deps, `patch({` or `AmplitudeAI` in source. Also detect **plain `@amplitude/analytics-node` or `@amplitude/analytics-browser` instrumentation** — files calling `amplitude.track('EventName', ...)` with custom event names. This produces no `[Agent]` events and will not appear in Agent Analytics. Flag it explicitly: **"Found plain Amplitude tracking with custom event names — these events will not show in Agent Analytics sessions. They must be replaced with `@amplitude/ai` `track*` calls."** Do not silently leave both in place. **If plain Amplitude packages are present, inspect their initialization (e.g. `amplitude.init(...)`, `new Amplitude(...)`) to find the API key env var already in use** (e.g. `process.env.AMPLITUDE_API_KEY`). Ask the developer: "I found an existing Amplitude setup using `AMPLITUDE_API_KEY` — should I reuse that key for Agent Analytics, or use a separate key under a different env var?" Use whichever they confirm; do not assume `AMPLITUDE_AI_API_KEY` if they already have a key configured.
6. Check for multi-agent signals: multiple files with LLM calls, tool definitions that call other LLM-calling functions, delegation patterns
7. Check for streaming: `stream: true` in provider calls
8. Determine whether the server delivers a browser UI. Ask: does any route or static handler send HTML to a browser? Evidence: an `index.html` anywhere in the project, a static file directory (`public/`, `static/`, `dist/`), HTML template files, or any response with `Content-Type: text/html`. Framework-specific deps (`react`, `vue`, `svelte`) are one signal but not the only one. If yes, flag `Frontend: yes` — a browser client is generating or persisting `sessionId`
9. Check for Vercel AI SDK: `@ai-sdk/*` in deps
10. Check for edge runtime: `runtime = 'edge'` in route files
11. Check for coding agents: `.claude/` or `CLAUDE.md` (Claude Code), `.codex/` (Codex), `.goosehints` or `.goose/` (goose), `.cursor/` or `.cursorrules` (Cursor), `.gemini/` or `GEMINI.md` (Gemini CLI), `.github/copilot-instructions.md` or `.github/hooks/` (GitHub Copilot), and `@anthropic-ai/claude-agent-sdk` or `@openai/codex-sdk` in deps. `scan_project` reports these as `coding_agents`. If found, flag `Coding agents: [list]` and do Step 3m

**Output to the developer:**

```
Detected environment:
  Runtime:     Node.js (TypeScript)
  Framework:   [framework or "none"]
  Providers:   [list]
  Agent frameworks: [list or "none"]
  Existing instrumentation: [yes/no]
  Multi-agent signals: [yes/no]
  Streaming: [yes/no]
  Frontend deps: [yes/no]
  Coding agents: [list or "none"]
  Recommended: full instrumentation
```

After listing the environment, derive the instrumentation requirements and append them:

```
Your instrumentation requirements:
  REQUIRED  [if non-serverless — no Lambda/Vercel/Cloud Functions signals detected] Long-lived server → call `await ai.flush()` after each `session.run()`; use a stable sessionId tied to the conversation (not a per-request UUID); define agent at module level
  REQUIRED  [if Bedrock and "type":"module" in package.json] Bedrock + ESM → pass `bedrockModule` explicitly to `Bedrock` constructor (no CJS require() available)
  REQUIRED  [if streaming] Streaming → keep `session.run()` open until stream is fully consumed; do not return the stream before `run()` exits
  REQUIRED  [if Local LLM: yes] No provider wrapper available → use manual tracking: `trackUserMessage` + `trackAiMessage` + `trackToolCall`. Doctor will report `provider_dependency` — this is a false positive, not a bug; the instrumentation is correct. Pass `totalCostUsd: 0` on every `trackAiMessage` call — omitting it will silently fail the Phase 4 data quality cost check.
  REQUIRED  [if Frontend: yes] Client sessionId scope → verify the browser client resets `sessionId` when a new conversation starts; a sessionId persisted in localStorage across page loads will silently attach new events to an old session that predates instrumentation and will never appear in Agent Analytics
  WARNING   [if cross-region Bedrock model ID e.g. us.*, eu.*] Cross-region model ID → cost tracking will be missing; use canonical Bedrock model ID for cost (e.g. anthropic.claude-3-5-sonnet-20241022-v2:0)
  WARNING   [if Bedrock modelId is an application inference profile ARN] Bedrock application inference profile ARN → set a pricing alias: `new Bedrock({ ..., modelAliases: { [arn]: 'anthropic.claude-...' } })` or per call `amplitudePricingModelId`; without it cost is missing
```

Only emit requirement lines that apply to the detected environment. Carry this list through Phases 3 and 4: Phase 3 implements every REQUIRED item; Phase 4 verifies each one behaviorally.

**PAUSE.** Show the detection output and requirements list to the developer. Ask if anything looks wrong or missing before continuing. Do not start Phase 2 until they confirm. Once confirmed, proceed to Phase 2 — always instrument with agents, sessions, provider wrappers, tool tracking, and scoring. If multi-agent signals are detected, also add child agents and `runAs` delegation.

---

## Phase 2: Discover Agents and Call Sites

1. Identify files with LLM call sites (search for `chat.completions.create`, `messages.create`, `generateContent`, `streamText`, `generateText`)
2. For each file with call sites, read the actual source and review:
   - Is it a route handler / API endpoint?
   - What provider(s) does it use?
   - Does it call other files with LLM call sites? (delegation → multi-agent)
3. Identify:
   - Agent boundaries (each distinct orchestration unit = one agent)
   - Delegation patterns (parent calls child → `runAs`)
   - Feedback handlers (thumbs up/down UI components)
   - Tool functions (functions called by the LLM via function calling)
   - Flag and experiment reads (Amplitude Experiment `fetchV2` / `evaluateV2`, Statsig `checkGate` / `getExperiment`, LaunchDarkly `variation`, OpenFeature `get*Value`, and the like; `scan_project` lists them as `flag_call_sites`) and which of them change agent behavior (prompt, model, router, tool). Those are the ones to pass as `experiments` in Step 3d.
   - **If Frontend: yes was flagged in Phase 1**: also find the client-side file where `sessionId` is generated and stored. Identify whether it uses `localStorage`, a React state, or another mechanism — this is the file that Step 3j will fix.
4. For each event emission you plan to add, trace **all code paths** that should emit the same event type. Look for error handlers, retry-exhaustion paths, timeout handlers, and fallback branches that represent the same logical operation failing — these should also emit the event (typically with `success: false` or an `errorMessage`).

### Multi-Agent Detection

Look for these patterns by reading the source files:
1. Do any tool functions call other functions that make LLM calls? → **delegation-as-tools** (A2A) pattern
2. Does a parent function call a function in another file that has LLM call sites? → **sequential delegation**
3. Are there multiple distinct agent roles or personas with separate system prompts?
4. Identify **orchestration wrappers** — functions that invoke sub-agents and should measure their execution. These are candidates for `observe()` / `trackSpan()` to capture delegation latency, input/output summaries, and error status. Look for: try/catch blocks around sub-agent calls, functions that dispatch to multiple agents in sequence or parallel, and any function that measures duration of a delegated operation.

Only mark the architecture as multi-agent once you've confirmed one of these patterns by reading the source.

**Output to the developer:**

```
Found N agents across M files:

Agent 1: "chat-handler"
  Description: "Handles user chat requests via streaming OpenAI GPT-4o"
  File: src/app/api/chat/route.ts
  Provider: OpenAI (chat.completions.create)
  Entry point: POST /api/chat

Agent 2: "recipe-agent"  (child of chat-handler, called as a tool)
  Description: "Specialized recipe planning agent called by the orchestrator"
  File: src/lib/recipe-agent.ts
  Provider: OpenAI (chat.completions.create)
  Delegation: ask_recipe_agent() tool in Agent 1 delegates to this file

Multi-agent architecture: delegation-as-tools (A2A)
  → will instrument with ai.agent().child() + session.runAs()

Requirements to implement (from Phase 1):
  □ [copy each REQUIRED item that applied — do not omit any]

Files to create or modify:
  CREATE src/lib/amplitude.ts          — bootstrap (AmplitudeAI, AIConfig, provider wrappers)
  MODIFY src/app/api/chat/route.ts     — wrap handler with agent.session().run()
  [list all files that will change]

Proceed with instrumentation? [Review changes first / Apply / Skip]
```

**PAUSE.** Present the agent map, the REQUIRED items list, and the file plan to the developer — no code has been written yet. Confirm agent names and descriptions (these appear in dashboards) and get the go-ahead before starting Phase 3. The developer must see and approve the REQUIRED items here; do not begin Phase 3 until confirmed.

---

## Phase 3: Instrument

**Before writing any code**, verify your implementation plan covers every REQUIRED item from Phase 1. Each maps to a specific step:

| REQUIRED item | Implemented in |
|---------------|---------------|
| Non-serverless flush (`await ai.flush()` + `try/finally`) | Step 3d |
| Stable `sessionId` tied to conversation, not per-request UUID | Step 3d |
| Agent defined at module level (singleton) | Step 3b |
| Bedrock + ESM → pass `bedrockModule` explicitly | Step 3b |
| Streaming → keep `session.run()` open until stream consumed | Step 3i |
| Local LLM → manual tracking + `totalCostUsd: 0` on every call | Step 3e |
| Frontend `sessionId` scope → reset on new conversation | Step 3j |

If a REQUIRED item from your Phase 1 list does not appear in this table, implement it in the most relevant step and do not skip it. Every REQUIRED item must have code written for it before Phase 4.

### Step 3a: Install dependencies

Check whether `@amplitude/ai` is already in `package.json` dependencies. If it is, skip this step. If not, detect the package manager (`pnpm-lock.yaml` → pnpm, `yarn.lock` → yarn, otherwise npm) and install:

```bash
pnpm add @amplitude/ai          # pnpm
yarn add @amplitude/ai          # yarn
npm install @amplitude/ai       # npm
```

### Step 3b: Create bootstrap file

**Use the agent names confirmed with the developer in Phase 2** — not the example names below. Agent IDs appear in dashboards and the Application Registry; a wrong name here means wrong names everywhere.

Create `src/lib/amplitude.ts` (or the project's conventional lib path, as listed in the Phase 2 file plan):

**Choose `contentMode` based on privacy needs:**

- **`full`** — captures full prompt/response text. Best for debugging and enrichment. `redactPii` defaults to `true` in this mode, so emails, phone numbers (US and international E.164), SSNs, credit cards (13–19 digits, plain or grouped with spaces, hyphens or dots), and IPv4/IPv6 addresses are scrubbed automatically. Use `customRedactionPatterns` (strings or `{ pattern, replacement }` objects) and `customRedactionFn` for domain-specific PII. Only set `redactPii: false` with explicit customer consent.
- **`metadata_only`** — captures token counts, latency, model, cost, but no text. Use for sensitive PII or regulated data.
- **`customer_enriched`** — no text captured by default, but the customer can send enriched summaries via `trackSessionEnrichment()`.

```typescript
import { AmplitudeAI, AIConfig, OpenAI } from '@amplitude/ai';

export const ai = new AmplitudeAI({
  apiKey: process.env.AMPLITUDE_AI_API_KEY!,
  config: new AIConfig({
    contentMode: 'full',
    redactPii: true,
  }),
});

// One wrapped client per provider detected in Phase 1
export const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY!,
  amplitude: ai,
});

// Add more providers as detected:
// export const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY!, amplitude: ai });
```

Add `AMPLITUDE_AI_API_KEY` to `.env.example`. Check `.gitignore` includes `.env`.

> **`.env` is not loaded automatically by Node.** `process.env.AMPLITUDE_AI_API_KEY` is read at module load time — if the env var isn't in the shell when `node` starts, the SDK initializes with `undefined` and every session becomes a silent no-op (no error, no log output). Start the server with `node --env-file=.env server.js` (Node 20+) or add `import 'dotenv/config'` at the top of your entry point before any SDK imports. Verify the var is present before starting: `echo $AMPLITUDE_AI_API_KEY`.

> **Agent as module-level singleton:** Define agents at the top level of the bootstrap file or route module — never inside a request handler. Re-creating `ai.agent(...)` on every request produces a different `[Agent] Agent ID` per turn, which breaks session grouping in Agent Analytics.

> **Note:** If you cannot modify provider instantiation sites, use `wrap(existingClient, ai)` to instrument an existing client, or `patch({ amplitudeAI: ai })` for zero-code verification. These capture fewer event types — always prefer provider wrappers when possible. `wrap()` supports OpenAI, Azure OpenAI, Anthropic, Gemini (`@google/generative-ai`), Google Gen AI (`@google/genai`), Bedrock, and Mistral clients.

### Step 3c: Swap provider imports

Replace direct provider instantiation with imports from the bootstrap file:

**Before:**
```typescript
import OpenAI from 'openai';
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
```

**After:**
```typescript
import { openai as client } from '@/lib/amplitude';
```

### Step 3d: Add session context

Wrap route handlers with agent + session:

```typescript
import { ai } from '@/lib/amplitude';
const agent = ai.agent('chat-handler', {
  description: 'Handles user chat requests via streaming OpenAI GPT-4o',
});

export async function POST(req: Request) {
  const { messages, userId, sessionId } = await req.json();
  return agent.session({ userId, sessionId }).run(async (s) => {
    // Do NOT call s.trackUserMessage() here — the provider wrapper auto-emits
    // [Agent] User Message from the messages array. Calling both produces duplicates.
    const response = await client.chat.completions.create({ model: 'gpt-4o', messages });
    return Response.json(response);
  });
  // session.run() auto-flushes in serverless (Vercel, Lambda, Netlify, GCP Cloud Functions, Azure Functions, Cloudflare Pages Functions)
  // For non-serverless, or tracking outside session.run(), call: await ai.flush()
}
```

- Pass **`sessionId`** from the request — use the thread, ticket, call, or run ID the app already tracks (not a random UUID in production).
- `[Agent] Session End` is an explicit app event. `session.run()` does not send it. Call `agent.trackSessionEnd({ sessionId })` only where your app defines the end (user closes the chat, ticket resolved). Otherwise omit it: the server closes the session after 30 idle minutes by default. Enrichment runs once after that close, and the Session Record typically arrives 15–20 minutes after the ingestion batch processes it. Set **`idleTimeoutMinutes`** if turns can be hours apart.
- Full semantics: see README [What is an agent session?](#what-is-an-agent-session).

> **[Frontend: yes] Client-managed sessionId — required check.** If the browser client generates its own `sessionId` (common when the app doesn't use the Amplitude browser SDK), verify it is conversation-scoped: generate a fresh `crypto.randomUUID()` when a new conversation starts, and do not persist it indefinitely across page loads. A sessionId stored in `localStorage` and never reset will silently route all new events under an old session — the server accepts and enriches them correctly, but they never appear as new sessions in Agent Analytics because the ID predates instrumentation. This is invisible at the server level: HTTP 200, events ingested, nothing in the logs. The fix must happen in the client. During verification (Step 4d-live), use an incognito window, which starts with empty storage and guarantees a fresh sessionId.

> **Latency on error paths:** The happy-path examples above capture latency only on success. For production code, start the timer before the LLM call and record latency in a `finally` block so it's captured whether the call succeeds or throws:
> ```typescript
> const start = performance.now();
> try {
>   const response = await client.chat.completions.create({ model, messages });
>   // provider wrapper auto-emits [Agent] AI Response with latency on success
> } catch (e) {
>   s.trackAiMessage('', model, 'openai', performance.now() - start, {
>     isError: true,
>     errorMessage: (e as Error).message,
>   });
>   throw e;
> }
> ```
> Without this, a failed LLM call produces no `[Agent] AI Response` event — the turn is invisible in Agent Analytics and latency/error-rate charts miss the failure entirely.

> **Multi-turn HTTP servers:** Open the session on every request with the same `sessionId`: the conversation, thread or ticket ID your app already has, never a per-request UUID. `session.run()` sends no `[Agent] Session End`, so the turns stay one session and the idle timeout closes it. Call `agent.trackSessionEnd({ sessionId })` only where your app defines the end (user closes the chat, ticket resolved); the first close is the one enrichment uses. Define the agent at module level so `[Agent] Agent ID` stays consistent. If either drifts, turns appear as separate sessions.
>
> **Non-serverless flush:** `session.run()` auto-flushes only in serverless environments (Vercel, Lambda, Netlify). For long-lived servers (Express, Fastify, plain Node `http`), call `await ai.flush()` after each `session.run()`. Use `try/finally` so events are flushed even when `session.run()` throws — without it, an unhandled error silently drops all queued events:
> ```typescript
> try {
>   await agent.session({ userId, sessionId }).run(async (s) => { ... });
> } finally {
>   await ai.flush();
> }
> ```
> Without the flush, events are queued in memory and sent on the next interval — or never, if the process restarts. No error, no log output; silence here means data loss.

<!-- llms-excerpt:content-shaping:start -->
**User message text vs structured pipeline data (critical for Agent Analytics UI):**

- `s.trackUserMessage(...)` **first argument** (the string `content`) becomes **`$llm_message.text`** on `[Agent] User Message`. That string is what **session lists, segmentation, and enrichment** treat as “what the user said.”
- **Do not** pass large JSON blobs, RAG context packs, or internal pipeline state as the **only** user message body — the product will show that JSON as the session title and break down charts by raw JSON.
- **Do** pass a **short natural-language** line (the real end-user prompt, or a canonical summary for headless jobs, e.g. `"Summarize the attached design doc and list open questions"`).
- Put structured segmentation dimensions in the **options** object: **`context`** (object → `[Agent] Context` JSON, always queryable in charts). Avoid `eventProperties` for custom dimensions on `[Agent]` events — unregistered properties may be silently dropped by schema enforcement.

```typescript
// GOOD: readable user line + structured state in context
s.trackUserMessage('Summarize the attached design doc and list open questions', {
  context: { structuredPayload: payloadRecord },
});

// BAD: entire pipeline state as the "user message" (shows up as session label / $llm_message.text)
s.trackUserMessage(JSON.stringify(payloadRecord));
```

**Provider wrapper auto-tracking caution:** Wrapped providers automatically emit `[Agent] User Message` for every `role: "user"` message in the LLM request. **Do not call `s.trackUserMessage()` for the same user input you are also passing to a provider wrapper** — you will get two `[Agent] User Message` events for a single user turn. Choose one: either call `s.trackUserMessage()` manually and suppress auto-tracking, or rely on the provider wrapper and omit the manual call. If internal delegation calls include structured prompts as `role: "user"`, those will appear as duplicate user turns unless you use `runAs()` (which suppresses auto user-message tracking). See **Step 3g-b** for the canonical fan-out pattern.

Structured content channels, including tool input/output, attachments, and span state, recognize complete JSON object/array strings up to 100,000 characters, within the runtime parser limits. Within serialized JSON strings, built-in PII redaction scans decoded string values and object keys. Numeric tokens under recognized phone, card, and SSN field names (for example, `phone_number`, `creditCardNumber`, and `ssn`, ignoring case and punctuation) become string placeholders; that context extends through nested objects, arrays, and serialized JSON strings. Other numeric tokens, including timestamps and large integers, remain verbatim. Distinct original keys that would collapse to the same redacted key fail the entire serialized document closed. This field-sensitive handling does not change native object/array sanitization. Ambiguous unlabeled numbers require producer-selected content or configured custom redaction. Custom patterns and callbacks retain their original string boundary and run once after built-in redaction, followed by base64 redaction. If these later steps make an originally valid JSON document invalid, the SDK emits `[content redacted]`. Native parser limits or excessive nested JSON-string depth also fail closed. Numeric-looking strings, including timestamps embedded in HTML source, remain ordinary redaction. Malformed or oversized JSON follows the ordinary text-redaction and truncation path; existing final size limits can still truncate output.

**HTML artifact capture:** HTML inside `$agent_artifact` envelopes uses the same content settings, ordinary string redaction, and serialization as other tool/span input/output and AI/user message attachments. `full` captures these fields; `metadata_only` and `customer_enriched` omit them. This runtime behavior does not require a new artifact-specific SDK API or a minimum SDK version beyond the tracking APIs you use. Version 0.24.0 adds optional `$agent_artifact` typing for inline attachment literals; it does not add schema validation or change capture.

Select source data approved for analytics capture before constructing HTML. The producer owns the snapshot content. Ordinary redaction may retain text encoded in entities, split across elements, generated by CSS, or hidden by layout. The SDK does not parse HTML, inspect rendered output, enforce a CSS subset, or guarantee removal of every rendered identifier. Its configured PII patterns and custom redactor make one ordinary best-effort pass over each string value; they can change the HTML source and are not a browser-aware sanitizer. Do not add a second SDK redaction pass around these tracking calls. A custom callback should return the intended final string and can still fail closed through the existing ordinary sanitizer behavior.

Preflight the completed snapshot and containing serialized field against the receiving artifact contract and existing SDK/event size limits before tracking. Ordinary serialization can truncate oversized values; it does not provide artifact-specific completeness guarantees. Omit an optional snapshot at the producer when it cannot fit intact. Keep the original event and useful metadata, and emit each event once. HTTP/OTLP/warehouse integrations have their own transport-specific capture and redaction configuration; see `docs/integrations/privacy.md`.
<!-- llms-excerpt:content-shaping:end -->

**Enrichment vs Agent Analytics UI:** A short **`content`** line plus structured data in **`context`** keeps session titles and segmentation readable. Amplitude’s **server-side LLM enrichment** builds eval input primarily from **turn text** stored on each session (`input_text` / `output_text` derived from `$llm_message`). If automated evaluators must reason over the **full** structured payload, keep essential facts in **`content`**, add **scalar event properties** for key fields, or coordinate a pipeline change to merge allowlisted **`context`** into enrichment input—do not assume enrichments automatically parse large JSON blobs only present in `[Agent] Context`.

If multi-agent signals were detected, add delegation with `runAs`:

```typescript
const orchestrator = ai.agent('shopping-agent', { description: 'Orchestrates shopping requests' });
const recipeAgent = orchestrator.child('recipe-agent', { description: 'Finds recipes' });

// Inside parent's session.run() — track user message at orchestrator level,
// then delegate. Auto user-message tracking is suppressed inside runAs.
s.trackUserMessage(delegatedQuery);
const result = await s.runAs(recipeAgent, async () => {
  return openai.chat.completions.create({ model: 'gpt-4o', messages: [...] });
});
```

**Experiments.** If the agent runs under an A/B test or feature flag (a prompt, model, router, or tool variant), pass the assignment as `experiments`. Do not put it in `context` or `eventProperties`:

```typescript
await agent
  .session({
    userId,
    experiments: [{ key: 'planner', variant: flags.getVariant('planner'), provider: 'statsig' }],
  })
  .run(async (s) => {
    // ...
  });
```

Rules (follow these, do not guess):

- **Use the assignment the app already computes.** Find the flag client call (Amplitude Experiment, Statsig, LaunchDarkly, PostHog, GrowthBook, Optimizely, or in-house) and pass its key and variant. If there is no experiment, add nothing.
- **Where to set it:** `ai.agent(id, { experiments })` when the whole agent is under the variant, `agent.session({ experiments })` when it's assigned per session, `{ experiments }` on one `agent.track*` / `s.track*` call for a single turn. A session entry overrides an agent entry with the same key; a call entry overrides both. Child agents (`agent.child()`, `s.runAs()`) inherit them.
- **`unit`** is what was randomized: `'agent_session'` (the default), `'turn'`, or `'span'`. **`provider`** is free text; use lowercase `amplitude`, `statsig`, `launchdarkly`, `posthog`, `growthbook`, `optimizely`, or `custom`.
- **Limits:** key, variant, and provider are non-blank strings of up to 256 characters; keys can't contain `:`. At most 32 experiments per event. Invalid entries are dropped with a debug log, never thrown.
- **Sent as** `[Agent] Experiments` (`["planner:v2"]`, an array with one `key:variant` string per experiment) on every event and, when exactly one experiment applies, also `[Agent] Experiment Key`, `Variant`, `Unit`, and `Provider`. Split any Agent Analytics chart by `[Agent] Experiments` to compare arms; `[Agent] Experiment Variant` works when one experiment applies.
- **Existing `context: { experiment_variant }` code keeps working**; when you touch it, move the value to `experiments` instead of writing it in both places.
- **Prefer the helper for the flag tool in use** (requires `@amplitude/ai` 0.25.0 or later). Amplitude Experiment: `experiments: experimentsFromAmplitude(variants, { keys: [...] })` where `variants` is the `fetchV2()` / `evaluateV2()` / `all()` result and `keys` names the experiment flags (sets `provider: 'amplitude'`, skips fallback variants; without `keys` every flag is recorded and more than 32 warns). Any OpenFeature provider (LaunchDarkly, Statsig, GrowthBook, Flagsmith, Unleash, ...): register `new AmplitudeAIHook({ flags: [...] })` from `@amplitude/ai/openfeature` once with `OpenFeature.addHooks([...])` and every listed flag evaluated inside a session is recorded with the provider's name lowercased (without `flags` every evaluation is recorded, configuration flags included); add `variantOf: (key, value) => ...` when the provider returns an object (Statsig experiments and dynamic configs) so the arm name comes out of it. Other SDKs: build the entry from the evaluation and call `s.addExperiments([...])` (or the module-level `addExperiments`) right after the flag read; events tracked from then on carry it. The helpers record the arm; none of them sends an exposure event.

### Step 3e: Track tools and explicit AI responses

**Tool tracking** with the `tool()` higher-order function:

```typescript
import { tool } from '@amplitude/ai';

const searchProducts = tool(searchDB, { name: 'search_products' });

// Inside session.run(), just call the wrapped function:
const result = await searchProducts(query);
// [Agent] Tool Call event automatically emitted with duration, success, input/output
```

> `tool()` applies to **any function the agent calls as a tool step** — not just external API calls. Deterministic helpers, local classifiers, pre-processing functions — if the agent invokes it as part of its reasoning flow, wrap it. Without wrapping, the tool step is invisible to Agent Analytics even though the rest of the session is tracked.

**Agentic actions that drive business outcomes:** When an agent performs a business action on the user's behalf — adding to cart, completing a purchase, submitting a form — emit **two** events, on two different planes:

1. **`[Agent] Tool Call`** (via `tool()` or `trackToolCall()`) — operational telemetry: latency, success/failure, error rate on the action itself.
2. **The standard product event via the base Amplitude SDK** — business attribution, in the **same taxonomy as non-agent (web/mobile) journeys**.

The bootstrap (`src/lib/amplitude.ts`) creates only the AI SDK, so the business event uses whatever base analytics SDK the product already runs — `@amplitude/analytics-node` server-side (shown here) or `@amplitude/analytics-browser` client-side. Do not introduce a second analytics pipeline.

```typescript
import { track } from '@amplitude/analytics-node';
import { tool } from '@amplitude/ai';

const addToCart = tool(
  async (productId: string, quantity: number) => {
    const result = await cartService.add(productId, quantity); // throws on failure → no false conversion
    // Same event name + properties the web/mobile clients already send, plus one discriminator.
    track(
      'Product Added',
      { product_id: productId, quantity, journey_type: 'agent' }, // distinguishes agent- from click-driven
      { user_id: currentUserId },                                 // same user_id the [Agent] events use → join key
    );
    return result;
  },
  { name: 'add_to_cart' },
);
```

This gives you, with no joining:

- **Operational view:** `[Agent] Tool Call where tool_name="add_to_cart"` → latency, error rate, success rate on the action.
- **Business view:** `Product Added where journey_type=agent` vs `journey_type=web` in the **same funnel** — comparable because they share event taxonomy and user.

Rules to get this right (a coding agent must follow these, not guess):

- **Only for business actions that have a click-driven equivalent** (add to cart, purchase, signup, form submit). Read-only tools (`search_products`, `get*`) emit **only** `[Agent] Tool Call` — no product event.
- **Reuse the product's existing event name and property names — do not invent them.** Add only the `journey_type` discriminator. If you cannot locate/confirm the existing taxonomy in the codebase (common when instrumenting an agent-only service), **stop and ask the developer** rather than guess — inventing `Product Added`/property names silently forks the taxonomy and breaks the funnel join.
- **Emit after the action succeeds**, attributed to the **same `user_id`** the `[Agent]` events use. Use a consistent enum across the codebase (`agent` / `web` / `mobile`).
- `journey_type` is a new convention with no schema backstop — consistency is on you.

> This is the **one** place the base SDK's `track()` is correct (see Safety Rules). It applies only to genuine business/product events for cross-journey attribution — never to agent telemetry, which must always go through `track*`.

**Explicit AI response capture** (when provider wrappers can't auto-capture):

```typescript
s.trackAiMessage(completedMessage.content, 'gpt-4o', 'openai', latencyMs, {
  inputTokens: usage.prompt_tokens,
  outputTokens: usage.completion_tokens,
  totalTokens: usage.total_tokens,
});
```

**Proxies and OpenAI-compatible gateways:** When calls go through a gateway (custom `baseURL`, unified API, etc.), `@amplitude/ai` may not wrap that client. After each completion, read **`usage`** from the response (or final stream chunk) and pass **`inputTokens` / `outputTokens` / `totalTokens`** into `trackAiMessage`. For the **model** argument, use the **real provider model id** the gateway routed to (e.g. `gpt-4o-mini`, `claude-sonnet-4-20250514`) — not an internal gateway product label.

> **Cost tracking for proxies/gateways:** `client.trackAiMessage()` auto-calculates cost via genai-prices when `model` and token counts are provided and `totalCostUsd` is not set. If the model cannot be priced, the SDK omits `[Agent] Cost USD` rather than recording an authoritative `$0`.
>
> **1. Unrecognized model name.** Common causes of omitted cost:
> - Vertex AI model aliases (e.g. `claude-sonnet-4-6` instead of canonical `claude-sonnet-4-20250514`)
> - Internal gateway product labels (e.g. `my-company/gpt4` instead of `gpt-4o`)
> - Brand-new models not yet in genai-prices
>
> **2. Incorrect `inputTokens` with prompt caching.** `calculateCost` always expects `inputTokens` to be the **cache-inclusive total** (cache tokens are a subset, never additive). The built-in provider wrappers normalize this for you; only manual `trackAiMessage` callers need to handle it. Provider conventions for the raw API values:
> - **OpenAI:** `prompt_tokens` **already includes** `cached_tokens` — pass it directly as `inputTokens`
> - **Anthropic / Bedrock (Converse):** raw `input_tokens` **excludes** cache tokens — add them: `inputTokens = input_tokens + cache_read_input_tokens + cache_creation_input_tokens`. The Anthropic and Bedrock wrappers do this internally (AA-151026).
> - **Gemini:** `promptTokenCount` **already includes** cached tokens; cache reads are reported separately as `cachedContentTokenCount`. The Gemini wrapper now captures it so the cache discount is applied (AA-151026).
>
> Pass `cacheReadTokens` / `cacheCreationTokens` separately so the SDK applies differential pricing (cached tokens are cheaper).
>
> Fix cost issues by:
> 1. Normalizing the model name to the canonical provider ID
> 2. Normalizing `inputTokens` per the provider convention above
> 3. Or calling `calculateCost({ modelName, inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens })` yourself and passing **`totalCostUsd`** explicitly — this overrides auto-calculation
> 4. Use the Phase 4 data quality gate (below) to catch missing cost during development

**Cost guarantee contract (Monitor / Nova):**

| Path | Requirement |
|------|-------------|
| **Provider wrap** | Every LLM completion → `[Agent] AI Response`; `[Agent] Cost USD` is included automatically when pricing is available |
| **Custom / batch / artifact-only** | Call **`trackRunCost()`** at run end when wrap did not emit per-call AI Responses |
| **Session End** | Lifecycle only — **do not** attach cost fields |

`trackRunCost()` emits **delta** cost only. Default **empty content** — omit `$llm_message` for cost-only balancing events. Pass `content` when you want a session-viewer bubble.

```typescript
s.trackRunCost(runCostUsd, inputTokens, outputTokens, modelName, 'openai', {
  latencyMs,
  content: '[Artifact: batch run]', // optional
});
```

### Step 3f: Managed and hosted agent architectures

**Use this pattern when LLM calls happen server-side** — Anthropic Managed Agents, OpenAI Assistants API, agent-as-a-service platforms, or LLM gateways where you poll for results rather than calling `messages.create` directly. Provider wrappers have nothing to intercept in this architecture; use manual tracking instead.

**Claude Managed Agents without code:** the Claude API can send each session's turns, tool uses, and per-model-request token counts to Amplitude from a Custom OTLP destination in the Claude Console. Follow [`docs/integrations/claude-platform.md`](docs/integrations/claude-platform.md). Use it or the manual tracking below for a given workspace, not both: Amplitude does not join the two, so each turn would be recorded twice.

**Privacy / content mode:** For managed agents, use `contentMode: 'full'` with `redactPii: true`. The managed API already stores message content server-side, so `metadata_only` offers no additional privacy benefit — but PII redaction remains valuable.

**Track user messages** sent to the managed agent:

```typescript
s.trackUserMessage(userInput);
```

**Track AI responses** from polled events, passing token counts and cost from the API response:

```typescript
s.trackAiMessage(responseText, event.model, 'anthropic', responseLatencyMs, {
  inputTokens: event.usage.input_tokens,
  outputTokens: event.usage.output_tokens,
  totalCostUsd: event.usage.cost, // or omit — SDK auto-calculates from model + tokens
});
```

**Track tool calls** observed from the managed agent's event stream. Use `trackToolCall` (not `trackSpan`) — it emits the correct `[Agent] Tool Call` event type:

```typescript
s.trackToolCall(toolEvent.name, toolEvent.durationMs, !toolEvent.isError, {
  input: toolEvent.input,
  output: toolEvent.output,
});
```

**Anthropic Managed Agents example** — polling `client.beta.sessions` for events:

```typescript
import Anthropic from '@anthropic-ai/sdk';
import { AmplitudeAI } from '@amplitude/ai';

const ai = new AmplitudeAI({ apiKey: process.env.AMPLITUDE_AI_API_KEY! });
const agent = ai.agent('design-agent', { description: 'Anthropic managed design agent' });
const client = new Anthropic();

// Create a managed agent session
const managedSession = await client.beta.sessions.create({
  agent_id: 'your-anthropic-agent-id',
  messages: [{ role: 'user', content: userInput }],
});

const session = agent.session({ userId, sessionId });
await session.run(async (s) => {
  s.trackUserMessage(userInput);

  // Poll for completion events
  const events = await client.beta.sessions.messages.list({
    session_id: managedSession.id,
  });

  for (const event of events) {
    if (event.type === 'message' && event.role === 'assistant') {
      s.trackAiMessage(event.content[0].text, event.model, 'anthropic', event.latencyMs, {
        inputTokens: event.usage.input_tokens,
        outputTokens: event.usage.output_tokens,
      });
    } else if (event.type === 'tool_use') {
      s.trackToolCall(event.name, event.durationMs, true, {
        input: event.input,
        output: event.output,
      });
    }
  }
});
```

### Step 3g: Add span tracking for orchestration

**`[Agent] Span` and `observe()` / `trackSpan()` do not replace turn-level events.** Agent Analytics **turn counts** and conversation views are driven by **`[Agent] User Message`** and **`[Agent] AI Response`** (with **`[Agent] Session ID`** and **`[Agent] Turn ID`**). If you only add spans around internal completion steps, Amplitude may show **spans in a trace** but **missing or incomplete** turn-level analytics — always ensure **each user-visible cycle** has the **user + AI response** pair (or explicitly document intentional single-turn pipelines). Add spans **in addition to** that pair, not instead of it.

When a parent agent delegates work to a child agent, wrap the delegation call with span tracking to measure latency and capture errors. Look for existing try/catch blocks around sub-agent execution — these are natural places to add span tracking with both success and error paths:

```typescript
import { observe } from '@amplitude/ai';

// Option A: higher-order function on orchestration functions
const runSubAgent = observe(async (prompt: string) => {
  return await subAgent.execute(prompt);
}, { name: 'sub-agent-execution' });

// Option B: explicit tracking when you need more control
const start = Date.now();
try {
  const result = await subAgent.execute(prompt);
  s.trackSpan({
    name: childAgentName,
    latencyMs: Date.now() - start,
    inputState: { prompt: prompt.slice(0, 1000) },
    outputState: { response: result.slice(0, 1000) },
  });
} catch (e) {
  s.trackSpan({
    name: childAgentName,
    latencyMs: Date.now() - start,
    isError: true,
    errorType: (e as Error).name,
    errorMessage: (e as Error).message,
  });
  throw e;
}
```

### Step 3g-b: Fan-out LLM workflows (parallel child calls, single user turn)

**When to use:** A single user action triggers 2+ parallel internal LLM calls (e.g. scoring + content generation + matching). Each parallel call is a child agent sharing the parent's session and trace — it must never create its own user message or trace.

**Key invariants:**
1. `newTrace()` is called **once** per user-visible interaction, at the orchestrator level.
2. `trackUserMessage()` is called **once**, at the orchestrator level, before dispatching.
3. Each parallel LLM call runs inside `runAs(child, fn)`. Auto user-message tracking is **suppressed** inside delegation (provider wrappers will not emit `[Agent] User Message` for internal `role: "user"` prompts).
4. `trackAiMessage()` is called **once**, at the orchestrator level, with the assembled result.

```typescript
const orchestrator = ai.agent('orchestrator', { userId: uid });
const scorer = orchestrator.child('focus-scorer');
const matcher = orchestrator.child('catalog-matcher');

await orchestrator.session({ sessionId }).run(async (s) => {
  s.trackUserMessage('Generate plan from quiz results', { context: structuredState });

  const [a, b] = await Promise.all([
    s.runAs(scorer, () => openai.chat.completions.create({ model: 'gpt-4o', messages: [...] })),
    s.runAs(matcher, () => openai.chat.completions.create({ model: 'gpt-4o', messages: [...] })),
  ]);

  s.trackAiMessage(assemble(a, b), 'gpt-4o', 'openai', latency, {
    inputTokens: inTok, outputTokens: outTok,
  });
});
```

**Anti-patterns to avoid:**
- Calling `newTrace()` or `trackUserMessage()` inside `runAs` — inflates trace and turn counts.
- Passing raw JSON as the `content` string of `trackUserMessage()` — use `context` for structured data.
- Not using `runAs` for parallel calls — provider wrappers will auto-emit a `[Agent] User Message` for every `role: "user"` message in the request, creating duplicate turns.

> **Minimum SDK version:** `@amplitude/ai >= 0.11.0` for auto-suppression of user messages inside `runAs`.

### Step 3g-c: Trace ID assignment and Turn grouping

**`[Agent] Trace ID` controls how the trace tab groups events into visual "Turns."** Each distinct `[Agent] Trace ID` becomes one collapsible "Turn N" card in the Agent Analytics session viewer. Events without a `[Agent] Trace ID` fall back to using `[Agent] Session ID` as the trace ID — which causes every event without an explicit trace to collapse into a single "Turn 1."

When using the SDK's session `.run()`, `newTrace()` handles this automatically. But if you are constructing events manually (e.g., via the HTTP API), you must assign trace IDs yourself:

1. **One unique trace ID per user-to-response exchange.** All events within a single exchange (user message, AI response, tool calls, spans) share the same `[Agent] Trace ID`.
2. **`[Agent] Session End` needs its own trace ID** (or be placed on the last turn's trace ID with the latest timestamp). Without one, it falls back to the session ID and appears under "Turn 1."
3. **Opening AI messages (before the user's first input)** still need a trace ID. Assign them to a distinct trace (e.g., `${sessionId}-trace-0`) so they form their own turn.

```typescript
// SDK handles trace IDs automatically:
await agent.session({ sessionId }).run(async (s) => {
  s.newTrace(); // creates a unique trace ID for this turn
  s.trackUserMessage('hello');
  // ... LLM call ...
  // AI Response auto-inherits the trace ID
});

// HTTP API: you must set [Agent] Trace ID explicitly on every event
// All events in the same turn share the same trace ID
const traceId = `${sessionId}-trace-${turnNumber}`;
```

### Step 3g-d: Span events for rich UI components

When your agent renders **embedded UI components** — forms, accordions, suggestion panels, carousels, disclaimers — alongside text responses, use `[Agent] Span` events to capture the component metadata in the trace. This makes each component visible in the trace tab with its own identity and data payload.

```typescript
// After the AI response that triggered the UI render:
s.trackSpan({
  name: 'disclaimer-accordion',       // component type
  latencyMs: 0,                        // rendering latency, or 0 for static
  inputState: { disclaimerType: 'return_policy', sections: ['eligibility', 'terms'] },
  outputState: { userExpanded: true, accepted: false },
});

s.trackSpan({
  name: 'order-options',
  latencyMs: 0,
  inputState: { options: ['Track order', 'Return an item', 'Exchange'] },
  outputState: { selected: 'Return an item' },
});
```

**Key points:**
- Use `name` as the component type (e.g., `disclaimer-accordion`, `order-options`, `inline-form`).
- Put the component's data payload in `inputState` (what was rendered) and user interaction data in `outputState` (what the user did).
- These spans inherit the session's trace context, so they appear in the correct turn.
- Span events appear in the **trace tab** but not in the **conversation view**. For the conversation view, the `[Agent] AI Response` with text content is what drives the chat bubbles.

**Empty AI responses (when the agent renders a UI component instead of text):**
If your agent's response is purely a UI component with no text, you still need an `[Agent] AI Response` event for turn counting. Put a brief description in the content so the session viewer shows a readable bubble:

```typescript
s.trackAiMessage('[Displayed: plan-comparison-table]', 'gpt-4o', 'openai', 200);
// Then emit the span with the full component data:
s.trackSpan({
  name: 'plan-comparison-table',
  latencyMs: 200,
  inputState: { plans: [{ name: 'Basic', monthlyPrice: 10 }, ...] },
});
```

Sending an `[Agent] AI Response` with empty `$llm_message` content produces **no bubble** in the session viewer's conversation view and the turn's text is invisible to the enrichment pipeline (evaluators can't judge an empty response). Always include at least a placeholder description.

### Step 3g-e: Sending `[Agent]` events without the SDK (HTTP API)

For platform integrations where installing the SDK isn't practical (e.g., Sierra's export API or push delivery, Intercom Fin, custom chat platforms), you can send `[Agent]` events directly to the [Amplitude HTTP V2 API](https://www.docs.developers.amplitude.com/analytics/apis/http-v2-api/).

**Hosted agent platforms:** if the agent runs on Sierra, Decagon, or Scale, stop here and follow the platform guide instead; each is a complete, self-contained procedure with a tested forwarder: [`docs/integrations/sierra.md`](docs/integrations/sierra.md), [`docs/integrations/decagon.md`](docs/integrations/decagon.md), [`docs/integrations/scale.md`](docs/integrations/scale.md). Voice platforms (Vapi, Retell AI, ElevenLabs Agents, Bland AI) have their own guides; see Step 3l. For other platforms, the same guides' forwarder core works with your own `normalize` function.

**Cursor Agent SDK:** Cursor runs the model loop, so `patch()` and `wrap()` never see the call. Forward live sessions from a hook. Cursor's fixture evals stay in Cursor. Follow [`docs/integrations/cursor-agent-sdk.md`](docs/integrations/cursor-agent-sdk.md).

**Required structure** — each event in the `events` array:

```json
{
  "event_type": "[Agent] AI Response",
  "user_id": "user-123",
  "device_id": "anon-device-456",
  "time": 1719446400000,
  "event_properties": {
    "[Agent] Session ID": "session-abc-123",
    "[Agent] Trace ID": "session-abc-123-trace-1",
    "[Agent] Turn ID": 2,
    "[Agent] Agent ID": "my-agent",
    "[Agent] SDK Version": "http-api/1.0",
    "[Agent] Runtime": "custom",
    "$llm_message": {"text": "Here's what I found..."}
  }
}
```

**Identity:** Set `user_id` and/or `device_id` at the top level. At least one is required for user-level analytics.

**Content:** User and AI message text goes in `$llm_message.text` inside `event_properties`, not at the top level.

**Trace grouping:** Set `[Agent] Trace ID` on every event (see Step 3g-c). Events without it are grouped into a single turn.

**Session lifecycle:** Send `[Agent] Session End` when the unit of work finishes. It is optional and recommended. As with the SDK, nothing sends it for you. If it never arrives, the server closes the session after 30 idle minutes by default, and after 24 hours from the session start when no per-session override is set. Enrichment runs once after the first close.

**Experiments:** If the conversation ran under an A/B test or feature flag variant, set `"[Agent] Experiments": ["<key>:<variant>"]` on every event (one string per experiment, at most 32) and, only when exactly one applies, `"[Agent] Experiment Key"`, `"[Agent] Experiment Variant"`, `"[Agent] Experiment Unit"` (`agent_session`, `turn` or `span`) and `"[Agent] Experiment Provider"`. Same values and limits as Step 3d; the HTTP API does not validate them for you.

**Batching:** The HTTP V2 API accepts up to 2000 events per request and 20MB payload. For large sessions, batch events in groups (e.g., 10-50 per request). Event ordering is reconstructed from `[Agent] Turn ID` + `time` regardless of batch arrival order.

**Event types to send** (minimum viable session):
1. `[Agent] User Message` — one per user input
2. `[Agent] AI Response` — one per AI output (never empty `$llm_message`)
3. `[Agent] Session End` — optional, one when the unit of work finishes. If you omit it, the idle timeout closes the session.
4. `[Agent] Span` (optional) — for tool calls, UI components, or sub-operations
5. `[Agent] Score` (optional) — for user feedback (thumbs up/down)

### Step 3h: Add scoring

If feedback handlers were detected (thumbs up/down UI), add scoring. Check whether the handler receives a `messageId` — if so, target the specific message for finer-grained scoring. Otherwise fall back to session-level scoring:

```typescript
const targetId = messageId ?? sessionId;
const targetType = messageId ? 'message' : 'session';
ai.score({
  userId, name: 'user-feedback', value: thumbsUp ? 1 : 0,
  targetId, targetType, source: 'user',
  sessionId, comment: feedbackText,
});
```

### Step 3i: Streaming session lifecycle

If the app uses streaming, the session must stay open until the stream is fully consumed:

```typescript
// WRONG: session ends before stream is consumed
return agent.session({ userId }).run(async (s) => {
  const stream = await openai.chat.completions.create({ model: 'gpt-4o', messages, stream: true });
  return new Response(stream.toReadableStream());
});

// CORRECT: session stays open until stream completes
return agent.session({ userId }).run(async (s) => {
  const stream = await openai.chat.completions.create({ model: 'gpt-4o', messages, stream: true });
  const readable = stream.toReadableStream();
  const [passthrough, forClient] = readable.tee();
  const reader = passthrough.getReader();
  (async () => { while (!(await reader.read()).done) {} })();
  return new Response(forClient);
});
```

### Step 3j: Browser-server session linking

If `Frontend: yes` was detected, determine how the client generates and passes `sessionId`:

**Case A — App uses the Amplitude browser SDK** (`@amplitude/analytics-browser` in client deps or a `<script>` tag loading it): the SDK sets `x-amplitude-session-id` and `x-amplitude-device-id` headers automatically. Extract them on the server:

```typescript
const browserSessionId = req.headers.get('x-amplitude-session-id');
const deviceId = req.headers.get('x-amplitude-device-id');
const session = agent.session({ userId, browserSessionId, deviceId });
```

**Case B — App manages its own `sessionId` client-side** (the common case for apps without the Amplitude browser SDK): `sessionId` is typically generated in the browser and sent as a request body field or header. Verify the client code resets it correctly:

- `sessionId` must be conversation-scoped: generate a fresh `crypto.randomUUID()` when a new conversation starts
- Do not generate once at page load and persist indefinitely in `localStorage` — that reuses the same ID across all conversations and across page reloads
- Resuming an existing conversation: reuse the stored ID. Starting a new conversation: generate a new one

The most common vanilla-JS pattern is a module-level `stableId` that gets generated once and never reset. The fix requires three changes: make it mutable, add a reset helper, and call the helper on conversation start (Clear button, new-chat action, or first-message check):

```javascript
// BEFORE — generated once at page load, never reset
const SESSION_ID = crypto.randomUUID();

// AFTER — reset on new conversation
let SESSION_ID = crypto.randomUUID();

function newSessionId() {
  SESSION_ID = crypto.randomUUID();
  return SESSION_ID;
}

// Wire to Clear / New Conversation button:
clearBtn.addEventListener('click', () => {
  newSessionId();
  // ... clear message list, reset UI state
});

// Or: reset on first message if SESSION_ID predates instrumentation
if (isFirstMessage) newSessionId();
```

If you cannot inspect the client code, ask the developer: "How does the browser generate and store `sessionId`? Is it reset when a new conversation starts, or does it persist across page loads?"

**`userId`** is a stable, persisted user identity (how it's stored depends on the app) — it is correct to persist this across sessions.

### Step 3k: Framework-specific notes

**Next.js App Router**: Session wrapping goes inside each route handler. Add `@amplitude/ai` to `serverExternalPackages` in `next.config.ts`.

**Express/Fastify/Hono**: Use middleware:
```typescript
import { createAmplitudeAIMiddleware } from '@amplitude/ai';
app.use(createAmplitudeAIMiddleware({
  amplitudeAI: ai,
  userIdResolver: (req) => req.user?.id ?? null, // authenticated user, not a request header
}));
```
If other agent services call this one, add `acceptContext: true` (see "Agents in other processes").

### Step 3l: Voice agents

Skip this step unless the agent talks to users by voice (phone calls, or voice inside the app).

**Hosted voice platforms.** If the agent runs on Vapi, Retell AI, ElevenLabs Agents, or Bland AI, there is no model call to wrap. Stop here and follow the platform's pull-job guide: [`docs/integrations/vapi.md`](docs/integrations/vapi.md), [`docs/integrations/retell.md`](docs/integrations/retell.md), [`docs/integrations/elevenlabs.md`](docs/integrations/elevenlabs.md), [`docs/integrations/bland.md`](docs/integrations/bland.md).

**Your own voice loop.** Track each spoken turn as a normal user message or AI response, and add the voice properties with `voiceTurnProperties()`. Pass only what the voice stack reports; an option you leave out is omitted from the event, never sent as `false` or `0`.

```typescript
import { recordingAttachment, voiceTurnProperties } from '@amplitude/ai';

s.trackUserMessage(transcript, {
  eventProperties: voiceTurnProperties({
    direction: 'inbound', // 'inbound' | 'outbound' | 'in_app'
    speechDurationMs: 1800,
    transcriptConfidence: 0.94,
  }),
});
s.trackAiMessage(reply, model, provider, latencyMs, {
  eventProperties: voiceTurnProperties({
    direction: 'inbound',
    timeToFirstAudioMs: 700, // end of the caller's speech to the agent's first audible audio
    endOfTurnReason: 'completed', // completed | interrupted | silence | transferred | error
    sttMs: 310, // speech-to-text for the caller turn this reply answers
    llmTtftMs: 280, // model time to first token
    ttsTtfbMs: 110, // speech synthesizer time to first byte
    turnStartOffsetMs: 10600, // ms from the start of the call
    turnEndOffsetMs: 12900, // not before turnStartOffsetMs
    preReplySilenceMs: 700, // silence the caller heard before the reply
  }),
  // Last turn only: a link to the call recording.
  attachments: [recordingAttachment(recordingUrl)],
});
```

Stage latency (`sttMs`, `llmTtftMs`, `ttsTtfbMs`) splits time to first audio into speech-to-text, the model's first token, and the synthesizer's first byte; set them on the agent turn they delayed. `turnStartOffsetMs` / `turnEndOffsetMs` place a turn on the call timeline. `overlapMs` is how long a turn's speech overlapped the other side's previous turn; set it on the turn that started while the other side was still speaking. All are non-negative milliseconds and ship in every content mode.

**LiveKit Agents.** `attach` subscribes to the `AgentSession`'s `conversation_item_added` and tracks every user and assistant message with speech duration, offsets, pre-reply silence, overlap, time to first audio, stage latency, and barge-in. It does not import LiveKit:

```typescript
import { attach } from '@amplitude/ai/integrations/livekit'; // or attachLiveKit from '@amplitude/ai'

const agent = ai.agent('support-voice', { userId: productUserId, sessionId: ctx.room.name });
attach(session, agent, { model: 'gpt-4o-mini', provider: 'openai' }); // direction defaults to 'inbound'
```

**Pipecat.** `PipecatVoiceTracker` reads Pipecat frames (user and bot started / stopped speaking, transcription, TTS text, TTFB metrics, end and cancel) and tracks one user and one assistant turn per exchange; a caller who starts speaking over the bot ends the agent turn as interrupted by the user. Feed it each frame once, with `tracker.onFrame(frame)` or the `onPushFrame({ frame })` observer from `amplitudeObserver(tracker)`:

```typescript
import { PipecatVoiceTracker, amplitudeObserver } from '@amplitude/ai/integrations/pipecat';

const tracker = new PipecatVoiceTracker(agent, { direction: 'in_app', model: 'gpt-4o', provider: 'openai' });
const observer = amplitudeObserver(tracker);
```

**Amazon Nova Sonic.** `NovaSonicTurnMapper` reads Bedrock `InvokeModelWithBidirectionalStream` output events and returns voice turns like `RealtimeTurnMapper`; it keeps the `FINAL` assistant transcript and drops the `SPECULATIVE` preview:

```typescript
import { NovaSonicTurnMapper } from '@amplitude/ai';

const mapper = new NovaSonicTurnMapper({ direction: 'inbound' });
for (const turn of mapper.feed(event)) {
  if (turn.role === 'user') s.trackUserMessage(turn.text, { eventProperties: turn.eventProperties });
  else s.trackAiMessage(turn.text, 'amazon.nova-sonic-v1:0', 'bedrock', 0, { eventProperties: turn.eventProperties });
}
```

Send each turn through one path only: use one of these integrations or your own `voiceTurnProperties` calls, not both.

**OpenAI Realtime API.** `RealtimeTurnMapper` turns Realtime server events into voice turns with speech duration, time to first audio, and interruptions already set:

```typescript
import { RealtimeTurnMapper } from '@amplitude/ai';

const mapper = new RealtimeTurnMapper({ direction: 'in_app' });
ws.on('message', (data) => {
  for (const turn of mapper.feed(JSON.parse(String(data)))) {
    if (turn.role === 'user') {
      s.trackUserMessage(turn.text, { eventProperties: turn.eventProperties });
    } else {
      s.trackAiMessage(turn.text, turn.model ?? 'gpt-realtime', 'openai', 0, {
        eventProperties: turn.eventProperties,
      });
    }
  }
});
```

**Rules for voice:**
- **Never use a phone number as `userId` or `deviceId`.** When the caller is known, `userId` is the product's own customer id. `deviceId` is the customer's choice. A hash of the number is allowed, and no algorithm is required.
- **Recordings are links only.** `recordingAttachment(url)` sends the URL, never audio. The URL itself is sent only in `full` content mode; `metadata_only` sends `[Agent] Has Attachments` and the count. Amplitude never fetches it. A signed URL expires, and until then it grants access to the recording to anyone who has it.
- **Do not send call cost as `[Agent] Cost USD`.** A platform's per-call total (telephony, speech, model) is not a model cost, and Cost USD is summed across AI Responses.
- Amplitude rolls voice turns up into session properties on `[Agent] Session Record`, such as `[Agent] Voice Avg Time To First Audio Ms`, `[Agent] Voice User Interruption Count`, `[Agent] Voice Final End Of Turn Reason`, `[Agent] Voice Slowest Stage`, and `[Agent] Voice Long Silence Count`. Chat sessions omit them.

---

**Before moving to Phase 4**, confirm every REQUIRED item from the Phase 1 list was implemented. List which files were changed, which agents and providers are now tracked, and map each REQUIRED item to where it was implemented. If any REQUIRED item was not implemented, implement it now — do not enter Phase 4 with an open REQUIRED item.

---

### Step 3m: Coding agents

Skip this step unless Phase 1 found coding agents. There are two different jobs; do only the ones that apply.

**Agents you ship, built on an agent SDK.** If the app runs `@anthropic-ai/claude-agent-sdk` or `@openai/codex-sdk` for its own users, instrument it like any other agent: `ClaudeAgentSDKTracker` from `@amplitude/ai/integrations/claude-agent-sdk` (see "Claude Agent SDK" below) or `CodexSDKTracker` from `@amplitude/ai/integrations/codex-sdk` (see "Codex SDK" below), inside `ai.agent(...).session(...)`. These sessions belong to the app's end users.

**Coding agents your engineers run on this repo.** Claude Code, Codex, goose, Cursor, Gemini CLI and GitHub Copilot sessions, and the commits they make, can go to Agent Analytics so you can see which sessions ship code that merges, gets reverted or deploys. This does not touch application code:

1. Preview, then write the setup. `--dry-run` prints every file it would write and changes nothing:
   ```bash
   npx -y -p @amplitude/ai amplitude-ai coding-agents init --dry-run
   printf %s "$AMPLITUDE_AI_API_KEY" | npx -y -p @amplitude/ai amplitude-ai coding-agents init --api-key-stdin
   ```
   Pass `--harness claude-code|codex|goose|cursor|gemini|copilot` (repeatable) to limit it (with no `--harness`, Cursor, Gemini CLI and Copilot are included only when the repo has their files), `--privacy metadata` to send no prompt or response text (re-running without `--privacy` keeps the existing mode), `--region eu` for EU projects (re-running without it keeps the region already set up), and `--api-key-env NAME` when the key is in another variable. The key is read as `AMPLITUDE_AI_API_KEY`, falling back to `AMPLITUDE_API_KEY`. Never put it on the command line or in a committed file: init writes it only to gitignored files (`.claude/settings.local.json`, `.amplitude-ai/local.env`).
2. Init writes:
   - `.githooks/prepare-commit-msg` and `git config core.hooksPath .githooks` (plus a `package.json` `prepare` script that sets it on install), which add `Agent-Session-Id` and `Agent-Name` trailers to commits an agent makes, plus `Agent-Trigger` when the session's trigger is known (`AMPLITUDE_SESSION_TRIGGER` from the environment or `.amplitude-ai/local.env`, else `ci` in CI, else for Codex the rollout's `source`), the same value as `[Agent] Session Trigger`. Human commits are untouched. If the repo already has a hook manager (husky, another `core.hooksPath`), init leaves it alone, reports a `conflict` and exits 1; add the trailer lines to the existing hook instead. An unmodified hook from an earlier release is upgraded in place.
   - `.github/workflows/agent-outcomes.yml`, which sends each code outcome as an `[Agent] Score` on the session that wrote the commit (Evaluation Source `outcome`, timed at the commit's author date): `commit_merged`, `commit_reverted`, `deploy_succeeded` and `deploy_failed` per commit, and for each session in a merged PR `ci_passed_first_run`, `review_rounds`, `review_count`, `changes_requested_count`, `hours_open` and `hours_to_first_review`, each with `agent_trigger` and `agent_setup_version`. Only commits with an `Agent-Session-Id` trailer are scored, so Gemini CLI, Copilot and Buzz sessions get none. Don't add product events for outcomes. Tell the developer to add the `AMPLITUDE_API_KEY` repository secret; the workflow does nothing without it.
   - Session events carry `[Agent] Session Trigger`: `interactive`, `headless`, `ci`, `scheduled` or `event`, omitted when the harness can't tell. CI runs are `ci` on their own. Where an agent runs on a schedule or from a webhook, set `AMPLITUDE_SESSION_TRIGGER=scheduled` or `event` in that job's environment; it also sets the commit trailer. Codex and Cursor events also carry `[Agent] Root Agent Name` and `[Agent] Agent Chain Depth` (1 for the root, more for a subagent).
   - Claude Code: OpenTelemetry settings in `.claude/settings.json`. Codex: a `Stop` hook in `.codex/hooks.json` running `amplitude-ai hook codex`, which each developer approves once with `/hooks`. goose: a printed `goose()` function that scopes telemetry to each run. Cursor: agent hooks in `.cursor/hooks.json` running `amplitude-ai hook cursor`, which spools each event locally and sends the conversation when the agent stops; add `@amplitude/ai` as a dev dependency first so the hooks skip `npx`. Gemini CLI: a `telemetry` block in `.gemini/settings.json`, with the key header in `.amplitude-ai/local.env`; the developer starts `gemini` from a shell that loads it and trusts the folder. Copilot: a `copilot()` shell function for the CLI (it scopes the OpenTelemetry variables to Copilot runs) and the VS Code user settings, printed rather than written.
3. Run `npx -y -p @amplitude/ai amplitude-ai coding-agents doctor` and fix every failure it reports.
   - Commit `.amplitude-ai-settings.json` with the Codex and Cursor hooks to share the content mode and region. Keep `.amplitude-ai/local.env` gitignored.

4. Point the developer at `docs/integrations/claude-code.md`, `codex.md`, `goose.md`, `cursor.md`, `gemini-cli.md` and `copilot.md` for the content gates and verification, and at `docs/integrations/recipes/code-outcomes.md` for the commit evaluators and the session-to-commit join.

### Agents in other processes

If agents call each other over A2A, the Agent Client Protocol (ACP) or HTTP, including agents another company runs, send agent context with the call and pass what arrives to `session({ context })`. The wire format and signing match the Python SDK, so Node and Python agents interoperate. Spec: https://amplitude.com/docs/amplitude-ai/agent-analytics/agent-context-v1.

```typescript
import {
  extractA2aMetadata, injectA2aMetadata, injectA2aResponseMetadata, contextProperties,
} from '@amplitude/ai';

// Caller, inside session.run(). The end-user ID is not sent by default.
message.metadata = injectA2aMetadata(message.metadata);
const reply = await client.sendMessage({ message });
s.trackToolCall('call_seller', latencyMs, true, { peer: extractA2aMetadata(reply.metadata, { expectedDirection: 'response' }) });

// Receiver
const session = agent.session({ context: extractA2aMetadata(message.metadata, { expectedDirection: 'request' }) });
await session.run(async () => {
  const result = await handle(message);
  return { ...result, metadata: injectA2aResponseMetadata(result.metadata) };
});
```

Rules for the coding agent:

- **Pass the context, never its fields.** Write `agent.session({ context })`. Do not copy `sessionId`, `userId` or `parentAgentId` from an extracted context, request body or header into session options; the SDK only adopts them from a context it trusts.
- **Trust comes from a signature.** Set the same `AMPLITUDE_AI_CONTEXT_KEYS` (a JSON object of key ID to secret, each secret at least 32 bytes) on both sides, from a secret manager. With a valid signature the receiver joins the caller's session, user, parent agent and trace. Without one, or with a bad, expired or unknown-key signature, the receiver starts its own session and trace and records the caller as `[Agent] Peer Agent ID`, `[Agent] Peer Session ID` and `[Agent] Peer Trace ID`. Never log or commit the keys.
- **Every event in the session carries** `[Agent] Context Trust` (`trusted`, `untrusted` or `none`), `[Agent] Context Verify Result`, `[Agent] Actor Type` (`agent` or `human`; A2A is always `agent`) and `[Agent] Identity Type`. `[Agent] Message Source` is unchanged: `agent` only for a trusted delegation.
- **Identity.** A2A and ACP send no user ID by default. `identity: 'pairwise'` with `recipient` (the peer's AgentCard URL or agent ID) sends a stable per-recipient pseudonym and needs `AMPLITUDE_AI_PAIRWISE_SALTS`; `identity: 'raw'` sends the user ID and requires a signing key.
- **Replies link both ways.** The receiver returns its context with `injectA2aResponseMetadata`, `injectAcpResultMeta` or `injectResponseHeaders`. The caller attaches it to that one call with `trackToolCall(..., { peer })` or `peerProperties(extracted)`, which is safe when one agent fans out to several peers at once.
- **Business events.** Spread `contextProperties()` into product events tracked with the Amplitude SDK, for example `amplitude.track('Checkout Completed', { orderId, ...contextProperties() })`, so outcomes join the agent session. It returns `{}` outside a session and never includes the user ID. For an outcome tracked later or in another service, use `contextProperties({ context: extracted })`.
- **Signed binding.** After updating both peers, send with `bindContext: true` and the peer's exact `recipient`. Receive with a policy naming its own `recipient` and `requireBinding: true`, and specify the expected direction. An unbound signature can be presented to any key holder until it expires. For a peer outside the trust boundary, pass a policy without signing keys and pass `identity: 'none'`.
- **ACP and HTTP.** ACP uses `injectAcpMeta` / `extractAcpMeta` on `params._meta`. HTTP uses `injectContext` / `extractContext`, or `createAmplitudeAIMiddleware({ ..., acceptContext: true })`. By default, `extractContext` treats unsigned HTTP headers as untrusted peer context. Configure signing keys on both services to join sessions, or explicitly set `acceptUnsignedHttp: true` on trusted internal routes. The middleware never adopts unsigned headers.
- **Browsers and mobile apps** can't hold a key: their backend mints a signed context with `mintContext({ sessionId, userId })` and the client forwards it unchanged.
- **Advertise it.** An A2A server adds the optional (`required: false`) extension to its AgentCard with `declareA2aExtension(agentCard)`.
- Provider wrappers' `propagateContext` headers to LLM providers are never signed and never carry the user ID.

## Phase 4: Verify

> **Do not report instrumentation as complete until you have executed Steps 4b, 4c, and 4d and all checks pass.** Wiring the code is not done — verification is part of the task.

### Step 4a: Create verification test

**File naming:** Use `__amplitude_verify__.test.ts` for TypeScript projects. For pure JS ESM projects (`"type": "module"` in `package.json` with no TypeScript), use `__amplitude_verify__.test.mjs` instead.

Create the verify file that verifies:
- Each agent emits `[Agent] User Message` with correct `[Agent] Agent ID`
- Sessions are properly closed (`assertSessionClosed`)
- Multi-agent delegation preserves session ID across `runAs`
- **Data quality gate** — every `[Agent] AI Response` has the seven fields Agent Analytics needs

**Replace the placeholder names below** (`'test-agent'`, `'u1'`, `'s1'`) with the actual agent IDs, a representative user ID, and a test session ID from your Phase 2 discovery. The test must verify the specific agents you instrumented — a test using wrong agent names passes even if the real agents have no events.

```typescript
import { AIConfig, tool } from '@amplitude/ai';
import { MockAmplitudeAI } from '@amplitude/ai/testing';

// Use actual agent ID from Phase 2, not 'test-agent'
const mock = new MockAmplitudeAI(new AIConfig({ contentMode: 'full' }));
const agent = mock.agent('chat-handler', { userId: 'u1' });  // replace 'chat-handler' with your agent ID

await agent.session({ sessionId: 's1' }).run(async (s) => {
  s.trackUserMessage('hello');
  s.trackAiMessage('response', 'gpt-4o-mini', 'openai', 150);
});

mock.assertEventTracked('[Agent] User Message', { userId: 'u1' });
mock.assertSessionClosed('s1');

// For multi-agent: verify child agent events
mock.eventsForAgent('child-agent-id');  // filter by agent

// Data quality gate — catch silent instrumentation gaps that produce
// broken dashboards without throwing any errors at runtime.
// Import SDK constants so typos are caught at compile time, not silently at runtime.
import {
  PROP_SESSION_ID, PROP_MODEL_NAME, PROP_PROVIDER, PROP_LATENCY_MS,
  PROP_INPUT_TOKENS, PROP_OUTPUT_TOKENS, PROP_COST_USD,
} from '@amplitude/ai';

const aiEvents = mock.getEvents('[Agent] AI Response');
for (const e of aiEvents) {
  const p = e.event_properties ?? {};
  // Identity: at least one of userId or deviceId must be set
  expect(e.user_id || e.device_id).toBeTruthy();
  // Session grouping
  expect(p[PROP_SESSION_ID]).toBeTruthy();
  // Model must be a canonical provider ID (e.g. "claude-sonnet-4-20250514",
  // not a gateway alias like "claude-sonnet-4-6") for cost calculation
  expect(p[PROP_MODEL_NAME]).toBeTruthy();
  // Provider
  expect(p[PROP_PROVIDER]).toBeTruthy();
  // Latency
  expect(p[PROP_LATENCY_MS]).toBeGreaterThan(0);
  // Tokens — needed for token analytics and cost estimation
  expect(p[PROP_INPUT_TOKENS]).toBeGreaterThan(0);
  expect(p[PROP_OUTPUT_TOKENS]).toBeGreaterThan(0);
  // Cost — if missing, the model name is likely not in genai-prices.
  // Fix: use the canonical model ID or set totalCostUsd explicitly.
  expect(p[PROP_COST_USD]).toBeDefined();
}
```

### Step 4b: Run verification

```bash
npx vitest run __amplitude_verify__.test.ts   # TypeScript projects
npx vitest run __amplitude_verify__.test.mjs  # pure JS ESM projects
```

If `vitest` is not in the project's dependencies, use Node's built-in test runner as a fallback:

```bash
node --test __amplitude_verify__.test.mjs
```

> **If the verify test imports from the app** (e.g. a helper or tool function from `server.mjs`), that import pulls in the bootstrap file, which initializes `AmplitudeAI` at module load time and throws `ConfigurationError` immediately if `AMPLITUDE_AI_API_KEY` is not in the shell. Add `--env-file` to load it:
> ```bash
> node --env-file=.env --test __amplitude_verify__.test.mjs
> ```

### Step 4c: Run doctor

```bash
npx -y -p @amplitude/ai amplitude-ai doctor
```

If the project uses a different env var for the Amplitude API key (detected in Phase 1 Step 5), pass it with `--key-env` so doctor validates the correct variable:

```bash
npx -y -p @amplitude/ai amplitude-ai doctor --key-env AMPLITUDE_API_KEY
```

If the key lives in a `.env` file rather than the shell environment, let Node load it (Node 20.6+) instead of sourcing the file into your shell:

```bash
node --env-file=.env node_modules/@amplitude/ai/bin/amplitude-ai.mjs doctor --key-env AMPLITUDE_API_KEY
```

All doctor failures are mandatory to resolve before proceeding. **Exception:** if your Phase 1 list included `REQUIRED: Local LLM`, doctor will report `provider_dependency` — this is expected and not a failure. Ignore that check only; all other doctor checks still apply.

### Step 4c-2: Check coding agents (Step 3m only)

Run `npx -y -p @amplitude/ai amplitude-ai coding-agents doctor --json` and confirm every check passes. For Codex, pipe a recorded hook input to `amplitude-ai hook codex --dry-run` to see the events without sending them. For Cursor, set `AMPLITUDE_AI_HOOK_DRY_RUN=1` in `.amplitude-ai/local.env` and the hook writes the events to Cursor's hook output instead of sending them; commits from a Cursor agent carry `Agent-Session-Id` and `Agent-Name: cursor`. Make one commit from an agent session and confirm `git log -1` shows the `Agent-Session-Id` trailer, and `Agent-Trigger` when `AMPLITUDE_SESSION_TRIGGER` is set, the commit runs in CI, or it's a Codex session. Copilot CLI commits carry `Agent-Name: copilot` and its `COPILOT_AGENT_SESSION_ID`, and goose commits need goose v1.44.0 or later. Gemini CLI turns git hooks off, so its commits are stamped by the `amplitude-ai-session` `BeforeTool` hook in `.gemini/settings.json`, which adds `--trailer` flags to `git commit` (git 2.32 or later). On a branch like `fix/AA-123-retry`, agent commits also carry `Agent-Task: AA-123` and `Agent-Task-Type: fix`.

### Step 4d: Run project checks

```bash
npx --no -- tsc --noEmit    # TypeScript compiles (project-local typescript; never installs the unrelated `tsc` package)
npm test            # Existing tests still pass
```

> **Transport noise in test output:** Running the existing test suite with a live `AMPLITUDE_AI_API_KEY` in the environment causes `Amplitude Logger [Error]: invalid: ...` spam in stderr — test user IDs like `"test-user"` or `"smoke-test-user"` are rejected by the Amplitude transport because they don't match real user records. Tests still pass. This is expected and not a failure; it is not a sign of broken instrumentation. To suppress it, unset the key before running the suite: `AMPLITUDE_AI_API_KEY= npm test`.

### Step 4d-live: Send a real test event

Start the app locally and hit at least one instrumented endpoint to confirm events reach the Amplitude transport (HTTP 200, no flush errors). This proves the live pipeline works, not just the mock:

```bash
# Start the app — load .env if keys live there (plain Node does not load .env automatically)
node --env-file=.env server.js &   # Node 20+; or: node -r dotenv/config server.js &

# Hit the instrumented endpoint
curl -s -o /dev/null -w "%{http_code}" -X POST http://localhost:3000/chat \
  -H "Content-Type: application/json" \
  -d '{"message": "hello", "userId": "smoke-test-user", "sessionId": "smoke-test-session"}'

# Expected: 200.
```

After the request completes, open **Amplitude > Agent Analytics > Sessions** and verify the session appears with the correct `userId`, `agentId`, and event sequence (User Message → AI Response, plus Session End if your code sends one). This is the behavioral confirmation — HTTP 200 only proves the transport accepted the request, not that events were recorded.

If the session does not appear within 60 seconds:
- **Server-side apps:** most common cause is a missing `await ai.flush()` — non-serverless runtimes queue events in memory and never send them without an explicit flush.
- **Browser-fronted apps:** use an incognito window for this test (see Step 3d client sessionId note). Incognito starts with empty storage — if the session appears there but not your normal browser, the cause is a stale `sessionId` in `localStorage`.

If the app uses a different framework or endpoint shape, adapt the curl accordingly. The goal is one real request that exercises the session context and provider wrapper.

### Step 4e: Show confidence report

```
Verification complete:
  Doctor checks:        6/6 passed
  Event sequence test:  PASSED (N events captured)
  Data quality gate:    8/8 fields verified
    Identity (userId/deviceId):  ✓ set
    Session ID:                  ✓ set
    Model:                       ✓ "gpt-4o-mini" (recognized by genai-prices)
    Provider:                    ✓ "openai"
    Latency:                     ✓ 150ms
    Tokens:                      ✓ in=42, out=96
    Cost:                        ✓ $0.0023
    Message content:             ✓ present on user and AI messages
  TypeScript check:     PASSED
  Existing tests:       PASSED

  Content mode: full (PII redacted)

Next steps:
  1. Set AMPLITUDE_AI_API_KEY in your environment
  2. Keep __amplitude_verify__.test.ts for CI regression testing
  3. Deploy and verify live events in Amplitude
```

> **If any data quality field fails:** `cost = $0` usually means the model name is not in genai-prices — use the canonical provider model ID (e.g. `claude-sonnet-4-20250514`, not `claude-sonnet-4-6`) or set `totalCostUsd` explicitly. `tokens = 0` means `usage` was not extracted from the LLM response. `identity missing` means neither `userId` nor `deviceId` was set on the tracking call. `message content missing` means the text argument was empty at the call site — an empty string is dropped rather than sent, so the events look structurally perfect and carry nothing to read.

### Step 4f: Remediation loop

If any fill rate is below 100% or any data quality gate fails,
diagnose and fix before proceeding to Phase 5.

Common issues and fixes:

| Fill rate gap | What breaks in Agent Analytics | Fix |
|---|---|---|
| userId: 0% | Can't create cohorts or link to User Activity | Find where user identity is available in the request (auth token, header, session cookie) and pass it to `agent.session({ userId })` |
| Session ID: 0% | Sessions page empty, signals don't run | Wrap the route handler in `agent.session({ sessionId })`. Use the app's existing conversation/thread/ticket ID. |
| Agent ID: 0% | Agent filter on Monitor doesn't work | Create a named agent with `ai.agent('name')` and use it for sessions |
| Session End missing | Signals and the Session Record wait for the idle close instead of an explicit close | Expected when the app has no real end: the idle timeout closes the session. Where the app defines the end (user closes the chat, ticket resolved), call `agent.trackSessionEnd({ sessionId })` there. For a one-shot job, `agent.session({ sessionId, trackSessionEnd: true })` closes it when `run()` exits. |
| Cost USD: 0% | Monitor cost coverage is incomplete | Use canonical provider model ID (e.g., `'gpt-4o'` not `'my-gateway/gpt4'`), or set `totalCostUsd` explicitly |
| Tokens: 0% | Token consumption charts empty | For manual `trackAiMessage`: pass `inputTokens`/`outputTokens` from the `response.usage` object. For provider wrappers: verify the response has a `.usage` field. |
| Latency: 0% | Latency trend charts empty | Wrap the LLM call in `performance.now()` and pass `latencyMs` |
| Content empty, mode is `full` | Thread tab empty; task-completion and response-quality signals are not scored at all | The text argument is empty at the call site. An empty string is dropped, not sent, so nothing else looks wrong — log the value you pass to `trackUserMessage()`/`trackAiMessage()` and confirm it is populated before the call. For streamed responses, confirm the stream is drained before you record the text. |
| Content empty, mode is `metadata_only`/`customer_enriched` | Thread tab empty; content-based signals not scored. Structural signals (data quality, cost, latency) still work | Expected — content is stripped by design. Switch to `contentMode: 'full'` with `redactPii: true` only if you want LLM-judged quality signals. |

After each fix:
  1. Update the verify test if needed
  2. Re-run: `npx vitest run __amplitude_verify__.test.ts`
  3. Check `mock.summary()` — all fill rates should be 100%
  4. Repeat until "Ready to deploy"

Do NOT proceed to Phase 5 with any data quality gate failing.

**PAUSE.** Show the developer the full verification results (doctor checks, test results, data quality gate, live session confirmation). Ask for their go-ahead before creating any branch or PR. Only proceed to Phase 5 once they confirm.

> **Checklist before telling the user instrumentation is complete:**
> - [ ] Step 4b: verification test ran and passed
> - [ ] Step 4c: `npx -y -p @amplitude/ai amplitude-ai doctor` ran and all checks passed (or failing checks are explicitly explained)
> - [ ] Step 4d: TypeScript and existing tests still pass
> - [ ] Step 4d-live: real request sent to the app, session visible in Agent Analytics within ~60 seconds
> - [ ] `await ai.flush()` is called after each `session.run()` in long-lived servers (Express, Fastify, plain Node `http`) — not needed for serverless/short-lived processes
> - [ ] `ai` and `agent` are module-level singletons, not re-created per request
>
> Do not report "instrumentation is complete" until all items are checked off.

---

## Phase 5: Ship

### Step 5a: Create branch and PR

Create a branch for the instrumentation changes:

  Branch name: `feat/amplitude-ai-instrumentation`

PR title: `Add Amplitude AI agent analytics instrumentation`

PR body should include:
  - Summary: which agents, providers, and tools were instrumented
  - The fill rate report from `mock.summary()` (paste the output)
  - Content mode and privacy configuration chosen
  - Checklist:
    - [ ] `@amplitude/ai` added to dependencies
    - [ ] `AMPLITUDE_AI_API_KEY` added to secrets/env management
       (not committed to source)
    - [ ] `__amplitude_verify__.test.ts` passes locally
    - [ ] Existing tests still pass
    - [ ] No `.env` files or API keys committed
    - [ ] `.gitignore` includes `.env`
    - [ ] Non-serverless runtime: `await ai.flush()` called in `try/finally` after each `session.run()`
    - [ ] Agent defined at module level (not inside request handler)
    - [ ] (Local LLM only) `totalCostUsd: 0` passed on every `trackAiMessage` call
    - [ ] (Frontend: yes only) `sessionId` reset on new conversation — not persisted indefinitely in `localStorage`
    - [ ] (Coding agents only) `coding-agents doctor` passes; `.claude/settings.local.json` and `.amplitude-ai/local.env` are gitignored. Commit `.amplitude-ai-settings.json` when using Codex or Cursor
    - [ ] (Coding agents only) `AMPLITUDE_API_KEY` repository secret added for `agent-outcomes.yml`

### Step 5b: Reviewer guide

Include in the PR description — what the reviewer should check:

  1. Are `userId` and `sessionId` sourced from real request data
     (not hardcoded test values)?
  2. Is `contentMode` appropriate for the data sensitivity?
     (`'full'` + `redactPii: true` for most; `'metadata_only'` for regulated data)
  3. Are agent names descriptive? (They appear in dashboards and
     the Application Registry.)
  4. Does the verify test cover the main user-facing code paths?
  5. Are existing tests unbroken?
  6. Is `AMPLITUDE_AI_API_KEY` managed through the team's secrets
     system (not `.env` committed to git)?

### Step 5c: Post-deploy verification

After the PR is merged and deployed:

  1. Make 2-3 real requests to the instrumented endpoints
  2. Open Amplitude > Agent Analytics > Sessions
  3. Verify you see sessions with the correct:
     - `userId` (matches your test user)
     - `agentId` (matches what you configured)
     - Event sequence: User Message > AI Response, with the same Session ID on every turn (Session End only where your app calls `trackSessionEnd()`)
  4. Check AI Response events include `[Agent] Cost USD` when pricing is available
     (if cost is missing, the model name may not be recognized —
     see Step 4f remediation table)
  5. If the app has multi-agent delegation, verify child agent
     events share the parent's `sessionId`

### Step 5d: Things to try in Agent Analytics

  1. **Monitor** — landing page. Check agent health: session volume,
     cost and latency trends, always-on signal results.
     Filter by agent to compare agents side by side.

  2. **Sessions** — browse every agent session. Filter by date, agent,
     evaluator result, error type, or topic. Search interaction
     content to find specific conversations.

  3. **Inspect a session** — open any session to see:
     - Thread: the full conversation (user messages + AI responses)
     - Turns: turn-by-turn breakdown with nested tool calls and spans
     - Evaluators: pass/fail results from always-on signals
     - Info: metadata (model, cost, tokens, latency)

  4. **Check always-on signals** — Amplitude runs these automatically on
     every closed session (no configuration needed):
     - Task completion
     - Response quality
     - User friction
     - Negative feedback
     - User intent
     - Session safety
     - Data quality check (code-based, not LLM)

  5. **Create a cohort** — filter sessions (e.g., "failed task completion")
     → create a cohort → use it in any Amplitude chart (funnel,
     retention, segmentation). This is the core differentiator:
     connect agent quality to product outcomes.

  6. (Optional) **Create a custom evaluator** — define a judge prompt and
     pass criteria for product-specific quality checks.

  7. (Optional) **Set up Session Replay linking** — add `browserSessionId`
     + `deviceId` from your frontend for one-click navigation from
     AI session to browser replay.

  8. (If you passed `experiments`) **Compare arms** — open any chart on
     `[Agent]` events (cost, abandonment, evaluator pass rate), group by
     `[Agent] Experiments`, or filter it with "contains key:variant" to
     keep one arm in view. Quality Score by arm reads the same property.

---

## API Quick Reference

### Core Classes

| API | What it does |
|-----|-------------|
| `new AmplitudeAI({ apiKey, config? })` | Initialize SDK |
| `new AIConfig({ contentMode?, redactPii?, customRedactionPatterns?, customRedactionFn?, dryRun?, reviewMode?, validate?, onEventCallback?, propagateContext?, debug? })` — `contentMode`: `'full'` (text + PII redaction) \| `'metadata_only'` (tokens/latency/cost, no text) \| `'customer_enriched'` (no text by default, customer sends enriched summaries via `trackSessionEnrichment`). `dryRun`: emit no events (safe for testing the instrumentation path). `reviewMode`: capture complete post-redaction events in sanitized pre-transport request previews without sending them. `validate`: surface schema violations before sending. `onEventCallback(event, statusCode, message)`: fired per tracked event, useful for debugging or secondary sinks. `propagateContext`: auto-propagate session context across async boundaries. | Privacy/debug config |
| `ai.agent(agentId, opts?)` — `opts`: `{ description?, context?, userId?, env?, agentVersion? }`. `env` tags events with deployment environment (e.g. `'staging'`, `'production'`). `agentVersion` versions the agent for A/B comparison in dashboards. | Create bound agent |
| `agent.child(agentId, opts?)` — `opts`: `{ description?, context?, experiments? }` | Create child agent (inherits the parent's experiments) |
| `agent.session(opts?)` — `opts`: `{ userId?, deviceId?, sessionId?, browserSessionId?, idleTimeoutMinutes?, autoFlush?, experiments? }`. `experiments: [{ key, variant, provider?, unit? }]` stamps `[Agent] Experiment*` on every event in the session. `idleTimeoutMinutes` defaults to 30; pass `-1` to disable. `autoFlush` auto-detects serverless (Vercel, Lambda, Netlify, GCP Cloud Functions, Azure Functions, Cloudflare Pages Functions). | Create session |
| `session.run(fn)` | Execute with session context (auto-flushes in serverless) |
| `s.runAs(childAgent, fn)` | Delegate to child agent |
| `s.addExperiments(experiments)` / `addExperiments(experiments)` | Record an assignment learned inside the session; later events carry it |
| `experimentsFromAmplitude(variants, { keys?, unit?, includeDefaults? })` | `experiments` entries from an Amplitude Experiment result (`provider: 'amplitude'`) |
| `new AmplitudeAIHook({ unit?, provider?, flags?, includeDefaults?, variantOf? })` from `@amplitude/ai/openfeature` | OpenFeature hook: records every flag evaluated inside a session as an experiment |
| `ai.flush()` | Flush queued events — required after each session in long-lived servers. Always use `try/finally`: `try { await session.run(...) } finally { await ai.flush() }` — without `finally`, a thrown error inside `session.run()` skips the flush and silently drops all events from that session. |

### Tracking Methods (on session `s`)

| Method | Event Emitted |
|--------|--------------|
| `s.trackUserMessage(content, opts?)` — `opts`: `{ context?, attachments?, isRegeneration?, isEdit?, editedMessageId?, labels? }` | `[Agent] User Message` |
| `s.trackAiMessage(content, model, provider, latencyMs, opts?)` — `opts`: `{ inputTokens?, outputTokens?, totalTokens?, totalCostUsd?, cacheReadTokens?, cacheCreationInputTokens?, modelTier?, wasCopied?, wasCached?, isError?, errorMessage?, attachments?, context? }`. `modelTier`: `'fast'` \| `'standard'` \| `'reasoning'`. | `[Agent] AI Response` |
| `s.trackToolCall(toolName, latencyMs, success, opts?)` — `opts`: `{ input?, output?, errorMessage?, errorType?, context? }`. Field names are `input`/`output` (not `toolInput`/`toolOutput`, which TypeScript rejects and JavaScript silently drops). Use directly for synchronous tools; `tool()` HOF is async-only. | `[Agent] Tool Call` |
| `s.trackConversation({ amplitude, userId, sessionId, agentId, messages })` — `messages`: `{ role: 'user'\|'assistant'\|'system', content, model?, provider?, latency_ms? }[]`. Convenience method for batch/replay: processes the array and emits the correct event sequence in one call. Useful for apps that reconstruct conversation history from logs. | `[Agent] User Message` + `[Agent] AI Response` sequence |
| `agent.trackSessionEnd({ sessionId, abandonmentTurn? })` — call it only where your app defines the end. `abandonmentTurn`: the turn index at which the user abandoned the session — used for drop-off analysis. | `[Agent] Session End` |
| `s.score(name, value, targetId)` | `[Agent] Score` |

### Higher-Order Functions

| HOF | Event Emitted | Usage |
|-----|--------------|-------|
| `tool(fn, { name })` | `[Agent] Tool Call` | Wrap tool functions |
| `observe(fn, { name })` | `[Agent] Span` | Wrap any function for observability |

### Provider Wrappers

All imported from `@amplitude/ai`:

| Provider | Constructor |
|----------|------------|
| OpenAI | `new OpenAI({ apiKey, amplitude: ai })` |
| Anthropic | `new Anthropic({ apiKey, amplitude: ai })` |
| Gemini (`@google/generative-ai`) | `new Gemini({ apiKey, amplitude: ai })` |
| Google Gen AI (`@google/genai`) | `new GoogleGenAI({ apiKey, amplitude: ai })` |
| AzureOpenAI | `new AzureOpenAI({ apiKey, amplitude: ai })` |
| Bedrock | `new Bedrock({ amplitude: ai, client })` |
| Mistral | `new Mistral({ apiKey, amplitude: ai })` |

### Other APIs

| API | Usage |
|-----|-------|
| `patch({ amplitudeAI: ai })` / `unpatch()` | Zero-code instrumentation (also auto-extracts `[Agent] Tool Call` from message arrays — see below) |
| `wrap(client, ai)` | Wrap existing provider client (OpenAI, Azure OpenAI, Anthropic, Gemini, Google Gen AI, Bedrock, Mistral) |
| `injectContext()` / `extractContext(headers)` | Cross-service propagation |
| `injectA2aMetadata` / `extractA2aMetadata`, `injectAcpMeta` / `extractAcpMeta` | Agent context over A2A and ACP; pass the result to `session({ context })` |
| `injectA2aResponseMetadata` / `injectAcpResultMeta` / `injectResponseHeaders` | Return this agent's context in a response |
| `peerProperties(extracted)` / `trackToolCall(..., { peer })` | Link one outbound call to the peer that answered |
| `contextProperties()` | Agent session IDs for business events (never the user ID) |
| `mintContext({ sessionId, userId })` | Signed context minted by a backend for a browser or mobile client |
| `createAmplitudeAIMiddleware(opts)` | Express/Fastify/Hono middleware (`acceptContext: true` for agent callers) |
| `MockAmplitudeAI` (from `@amplitude/ai/testing`) | Deterministic test double |
| `ClaudeAgentSDKTracker` (from `@amplitude/ai/integrations/claude-agent-sdk`) | PreToolUse/PostToolUse hooks + message processing for Claude Agent SDK |

**Automatic tool call extraction via `patch()`:** When using `patch()`, the SDK automatically extracts `[Agent] Tool Call` events from LLM message arrays — no manual `trackToolCall()` needed. It detects tool calls for OpenAI Chat Completions (`role: "assistant"` with `tool_calls` + `role: "tool"` results), OpenAI Responses API (`type: "function_call"` / `type: "function_call_output"`), and Anthropic Messages (`type: "tool_use"` / `type: "tool_result"` blocks). Extracted tool calls are emitted with `latencyMs: 0` since execution timing isn't available through message inspection. For real tool latency, use `tool()` HOF, `trackToolCall()`, or the `ClaudeAgentSDKTracker` hooks.

---

## Local / On-Device LLMs

For local models (`node-llama-cpp`, `ollama`, LM Studio, or any `localhost` inference server), no `@amplitude/ai` provider wrapper exists. Use manual tracking throughout:

```typescript
await agent.session({ userId, sessionId }).run(async (s) => {
  s.trackUserMessage(userInput);

  // Optional: track preprocessing steps (e.g. context retrieval, prompt construction)
  const toolStart = Date.now();
  const context = await inspectMessage(userInput);   // any sync/async preprocessing step
  s.trackToolCall('inspect_message', Date.now() - toolStart, true, {
    input: { message: userInput },
    output: { context },
  });

  const start = Date.now();
  const response = await localModel.complete(prompt);   // your local inference call
  const latencyMs = Date.now() - start;

  s.trackAiMessage(response.text, 'llama-3.2-3b', 'local', latencyMs, {
    inputTokens: response.usage?.inputTokens,   // if the runtime exposes it
    outputTokens: response.usage?.outputTokens,
    totalCostUsd: 0,  // required — local models have no cost; 0 suppresses the data quality gate failure
  });
});
```

**Doctor false positive:** Running `npx -y -p @amplitude/ai amplitude-ai doctor` against a local-LLM project will report `provider_dependency` because no recognized provider wrapper is detected. This is expected — the instrumentation is correct. Ignore that check; all other doctor checks still apply.

**Cost tracking:** Cost is structurally impossible for local models — there is no pricing API. Always pass `totalCostUsd: 0` explicitly; omitting it will fail the Phase 4 data quality cost check silently. Do not treat a `$0` cost as a bug — it is the correct suppression value for local inference.

**Token counts:** Expose if available from the runtime. If not, omit — `inputTokens`/`outputTokens` are optional and their absence degrades token analytics but does not break sessions.

---

## Works with

OpenAI-compatible gateways and OTEL partners that `@amplitude/ai` already supports without a special SDK build.

### Decision: gateway-only vs SDK-through

| Path | When to use | What you get |
| --- | --- | --- |
| **SDK-through** | Your app constructs an OpenAI-compatible client (or uses an `@amplitude/ai` provider wrapper) | Full `[Agent]` taxonomy, sessions, tools, scores, cache-aware cost when the **canonical** model id is known |
| **Gateway-only (OTLP)** | The gateway emits GenAI spans and you cannot instrument the app | Model / tokens / cost / latency when the exporter maps spans; thinner coverage than SDK-through |

Prefer **SDK-through** whenever you control the call site. Use gateway-only OTLP as a bridge for partners that already export GenAI spans (LiteLLM) or as a future OpenRouter webhook path. Python Strands exports native OTLP/HTTP: read `node_modules/@amplitude/ai/docs/integrations/strands.md`. Google ADK, the Vercel AI SDK, Pydantic AI, Mastra, the Microsoft Agent Framework, OpenInference, and Amazon Bedrock AgentCore do the same: `google-adk.md`, `vercel-ai-sdk.md`, `pydantic-ai.md`, `mastra.md`, `microsoft-agent-framework.md`, `openinference.md`, and `amazon-bedrock-agentcore.md` in that directory. When the app already runs this SDK, `AmplitudeAgentExporter` / `enableOtel()` can map those spans in process. Two model providers export spans too: the Claude API sends Messages API and Claude Managed Agents traces from a Claude Console destination (`claude-platform.md`), and the Python Google Gen AI SDK exports through `opentelemetry-instrumentation-google-genai` (`google-genai.md`). When your code makes the call, the provider wrapper (`wrap()`) records the same turns with cost; use one path per call, not both.

### Recipes and partner notes

Base URLs and `gateway` tags for Fireworks, OpenRouter, LiteLLM, and Requesty, the model ID rule, router pricing, and OTLP attributes for partners that export spans (LiteLLM) are in one place: read `node_modules/@amplitude/ai/docs/integrations/routers.md` (shipped in the package). Strands is in `node_modules/@amplitude/ai/docs/integrations/strands.md`.

### `ingestion_path` convention

Use existing `[Agent] Context` (no new schema fields):

```typescript
context: { ingestion_path: 'gateway', gateway: 'openrouter' } // or fireworks | litellm | requesty
```

Segment dashboards on `ingestion_path` / `gateway` to separate direct-provider traffic from gateway traffic.

---

## Ecosystem-Specific Guidance

### LangChain / LangGraph
- Use `AmplitudeCallbackHandler` — duck-typed compatible with LangChain callbacks (no hard `@langchain/core` dependency). Pass it in `callbacks`. Inside `session.runAs()`, callbacks inherit the child agent and parent agent and do not record the delegated prompt as an end-user turn.
- Chat models invoke `handleChatModelStart` (tracks `[Agent] User Message`); legacy LLMs use `handleLLMStart`. Both paths feed `handleLLMEnd` / tool callbacks.
- Pass `privacyConfig` on the handler so AI responses and tool calls sanitize consistently.
- LangGraph graph orchestration events (node transitions, checkpoints) are not yet instrumented

### Vercel AI SDK
- Provider wrappers instrument the underlying SDK (`openai`), not the Vercel abstraction
- If only `@ai-sdk/openai` is present (no direct `openai`), recommend `patch()` or adding `openai` as a direct dep
- For streaming responses (`streamText`, `streamObject`), see the **Streaming Patterns** section in README.md — use explicit `trackAiMessage` in `onFinish` + `await ai.flush()` instead of `session.run()`

### Edge Runtime / Cloudflare Workers

**CRITICAL:** `@amplitude/ai` (including subpath imports like `@amplitude/ai/client`) **cannot be bundled into a Cloudflare Worker**. The SDK transitively depends on `node:async_hooks`, `node:module`, and `node:crypto`, which cause Cloudflare Workers Builds to reject the upload — even with `nodejs_compat` / `nodejs_compat_v2` enabled. `@amplitude/analytics-node` also cannot run in Workers (depends on Node.js `http`).

The only safe import is `import type { ... } from '@amplitude/ai/types'` (erased at compile time).

**Solution: SDK-free tracking with `FetchAmplitudeClient`**

Create a lightweight `fetch`-based transport and construct `[Agent]` events directly:

```typescript
import type { AmplitudeClientLike, AmplitudeEvent } from '@amplitude/ai/types';

class FetchAmplitudeClient implements AmplitudeClientLike {
  private _apiKey: string;
  private _buffer: AmplitudeEvent[] = [];

  constructor(apiKey: string) { this._apiKey = apiKey; }

  track(event: AmplitudeEvent): void { this._buffer.push(event); }

  async flush(): Promise<void> {
    if (!this._buffer.length) return;
    const events = this._buffer.splice(0);
    try {
      const resp = await fetch('https://api2.amplitude.com/2/httpapi', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: this._apiKey, events }),
      });
      if (!resp.ok) console.error(`[Amplitude] Flush failed: ${resp.status}`);
    } catch (err) {
      console.error(`[Amplitude] Flush error: ${(err as Error).message}`);
    }
  }
}
```

**Usage in a Worker request handler:**

```typescript
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (env.AMPLITUDE_TRACKING_DISABLED) return handleRequest(request, env);

    // Create per-request — Workers don't have persistent singletons
    const transport = new FetchAmplitudeClient(env.AMPLITUDE_API_KEY);

    // Construct [Agent] events directly — do NOT use AmplitudeAI or AIConfig.
    // IMPORTANT: Use `$llm_message: { text }` for message content — this is the
    // property the ingestion pipeline reads for conversation text. `[Agent] Session ID`
    // and `[Agent] Agent ID` are standard metadata properties.
    transport.track({
      event_type: '[Agent] User Message',
      user_id: userId,
      event_properties: {
        '[Agent] Session ID': sessionId,
        '[Agent] Agent ID': 'my-agent',
        '$llm_message': { text: content },
      },
    });

    // After LLM call completes:
    transport.track({
      event_type: '[Agent] AI Response',
      user_id: userId,
      event_properties: {
        '[Agent] Session ID': sessionId,
        '[Agent] Agent ID': 'my-agent',
        '[Agent] Model Name': model,
        '[Agent] Provider': 'anthropic',
        '[Agent] Latency Ms': latencyMs,
        '$llm_message': { text: responseText },
      },
    });

    // Non-blocking flush — ensures events send before isolate terminates
    ctx.waitUntil(transport.flush());
    return new Response('ok');
  }
};
```

**Hybrid architecture:** If your project has both a Node.js server and a Worker entry point, use the full `@amplitude/ai` SDK on the server side and the SDK-free `FetchAmplitudeClient` pattern on the Worker side. See the [design-agent](https://github.com/amplitude/design-agent) for a working example of this split (`src/amplitude.ts` for server, `src/amplitude-worker.ts` + `src/amplitude-transport.ts` for Worker).

**Key points:**
- **Do NOT import `AmplitudeAI`, `AIConfig`, or any runtime export from `@amplitude/ai` in Worker code** — they pull in `node:async_hooks` / `node:module` which break Workers Builds
- `import type { ... } from '@amplitude/ai/types'` is safe (erased at compile time)
- Create `FetchAmplitudeClient` **per request** to avoid buffer leakage between requests
- Error handling: log and drop (never block the request for telemetry)
- For `insert_id` dedup, use `crypto.randomUUID()` (available via Workers' Web Crypto API)
- Add `AMPLITUDE_TRACKING_DISABLED` env var as a kill switch for production safety
- Use `[Agent]`-prefixed event types and properties to ensure events appear in Agent Analytics dashboards

### OpenAI Assistants API
- Provider wrappers do NOT auto-instrument the Assistants API (async/polling-based)
- Use manual tracking: `trackUserMessage()` when creating a message, `trackAiMessage()` when polling

### Anthropic Managed Agents
- Provider wrappers do NOT work — LLM calls happen in Anthropic's cloud, not your code
- **`ManagedAgentTracker` limitation:** The tracker expects simplified event types (`message`, `tool_use`) but `client.beta.sessions.events.list()` returns prefixed types. **Use manual tracking** until the tracker is updated.
- **Event type mapping** from Anthropic's `events.list()` to SDK methods:
  - `user.message` → `trackUserMessage(textContent)` — track when sending, not when polling
  - `agent.message` → `trackAiMessage(textContent, model, 'anthropic', latencyMs)`
  - `agent.tool_use` / `agent.mcp_tool_use` / `agent.custom_tool_use` → `trackToolCall(toolName, latencyMs, success)`
  - `agent.tool_result` / `agent.mcp_tool_result` → skip (latency captured at tool_use time via pending map)
  - `session.status_*` → no tracking (use `session.status_running` timestamp for latency calculation)
  - `session.error` → `trackAiMessage(errorMsg, model, 'anthropic', latencyMs, { isError: true })`
- **Event deduplication** — polling returns all events including previously seen ones. Maintain a `seenIds` Set:
  ```typescript
  const seenIds = new Set<string>(savedState.seenIds);
  for (const event of response.data) {
    if (seenIds.has(event.id)) continue;
    seenIds.add(event.id);
    // ... track event ...
  }
  ```
- **Latency measurement** — track wall-clock time between `session.status_running` and the event's `processed_at`, not poll round-trip
- **Cost/token limitation** — `events.list()` does NOT include `usage` or token counts. Cost tracking requires the Anthropic Admin API (separate endpoint)
- **Console OTLP alternative** — a Custom OTLP destination in the Claude Console sends the session's turns, tool uses, and token counts for each model request, with no polling code (no cost). See `docs/integrations/claude-platform.md`. Pick it or manual tracking for a workspace, never both
- See Step 3f and `examples/anthropic-managed-agents-example.ts` for the basic pattern

### Claude Agent SDK
- Use `ClaudeAgentSDKTracker` from `@amplitude/ai/integrations/claude-agent-sdk`
- **Essential fields** — two fields are required for events to be useful in Amplitude:
  - **`agentId`** (on `ai.agent()`) — identifies *which* AI feature produced the events. Without it, all events are lumped together with no way to filter by feature. This is the key the LLM Usage Application Registry maps to.
  - **`userId` + `sessionId`** (on `agent.session()`) — ties all events into a single user conversation, powering funnels, retention, and conversation views. `[Agent] Session End` is sent only when the app calls `trackSessionEnd()`; otherwise the idle timeout closes the session.
- `tracker.hooks(session)` returns `PreToolUse`/`PostToolUse` hooks for `ClaudeAgentOptions` — tracks tool execution with precise latency
- `tracker.process(session, message)` processes messages from `query()` stream to track AI responses and user messages

```typescript
import { AmplitudeAI } from '@amplitude/ai';
import { ClaudeAgentSDKTracker } from '@amplitude/ai/integrations/claude-agent-sdk';

const ai = new AmplitudeAI({ apiKey: process.env.AMPLITUDE_AI_API_KEY! });
// agentId identifies which AI feature this is — maps to the LLM Usage Application Registry
const agent = ai.agent({ agentId: 'code-reviewer' });
const tracker = new ClaudeAgentSDKTracker();

// userId + sessionId bind all events to this user's conversation
await agent.session({ userId: 'u1', sessionId: 'sess-abc' }).run(async (s) => {
  for await (const message of query({
    prompt: 'Analyze this codebase',
    options: { hooks: tracker.hooks(s) },
  })) {
    tracker.process(s, message);
  }
});
```

---

### Codex SDK
- Use `CodexSDKTracker` from `@amplitude/ai/integrations/codex-sdk` for agents built on `@openai/codex-sdk` (or `codex exec --json`)
- `tracker.track(session, events, input)` wraps the `runStreamed` event stream and yields every event unchanged
- One tracker can serve many sessions (state is kept per session); call `tracker.endSession(session)` when a session is done, so its last reply is flushed and its state released
- The session ID defaults to the Codex thread ID (`sessionId: 'thread'`), so it matches `CODEX_THREAD_ID` in commit trailers
- Codex events don't carry the model: pass `model` from your `ThreadOptions`. Cost is never invented
- `sessionTrigger` (`interactive`, `headless`, `ci`, `scheduled`, `event`) sets `[Agent] Session Trigger` on every event; it defaults to `AMPLITUDE_SESSION_TRIGGER`, then `ci` under CI, and is omitted otherwise. `ClaudeAgentSDKTracker` takes the same option

```typescript
import { Codex } from '@openai/codex-sdk';
import { AmplitudeAI } from '@amplitude/ai';
import { CodexSDKTracker } from '@amplitude/ai/integrations/codex-sdk';

const ai = new AmplitudeAI({ apiKey: process.env.AMPLITUDE_AI_API_KEY! });
const threadOptions = { model: 'gpt-5.5' };
const thread = new Codex().startThread(threadOptions);
const tracker = new CodexSDKTracker({ model: threadOptions.model });

const session = ai.agent('release-bot', { userId }).session();
const input = 'Fix the failing test';
const { events } = await thread.runStreamed(input);
for await (const event of tracker.track(session, events, input)) {
  // your own handling of each event
}
tracker.endSession(session);
```

---

## Safety Rules

- **Never modify unrelated files.** Only touch files with LLM call sites and the bootstrap file.
- **Never duplicate instrumentation.** Check for existing `patch()` or wrapper calls before adding new ones.
- **Route events by kind, not by convenience.** Agent telemetry must go through the AI SDK's `track*` methods (`trackUserMessage`, `trackAiMessage`, `trackToolCall`, `trackSpan`, etc.) — the base `@amplitude/analytics-node` SDK's `track()` does not attach `[Agent]` event types or session metadata, so agent telemetry sent that way will not appear in Agent Analytics dashboards. Use `trackSpan()` for any custom *agent* event not covered by the other `track*` methods. The base SDK's `track()` is correct in exactly one case: genuine **business/product events** (e.g. `Product Added`) emitted for cross-journey attribution, which must stay non-`[Agent]` so they join the standard web/mobile taxonomy (see Step 3e). Never send those through `track*`.
- **Three mandatory pauses:** after Phase 1 (detection confirmed), after Phase 2 (plan confirmed before writing any code), and after Phase 4 (verification results shown before creating any PR). Do not advance past any of these without explicit developer confirmation.
- **Prefer additive changes.** Add imports and wrappers rather than rewriting entire files.
- **Keep content mode explicit.** Default is `full` + `redactPii: true`. Never silently downgrade.
- **Preserve existing tests.** Instrumentation must not break the test suite.
- **Idempotent.** Running this twice should not double-instrument. Detect existing instrumentation and skip.
