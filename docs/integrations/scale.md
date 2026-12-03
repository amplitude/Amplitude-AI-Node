# Scale + Amplitude Agent Analytics: conversation ingestion

**Amplitude Agent Analytics can ingest conversations from Scale GenAI Platform applications over the Amplitude HTTP API, with no SDK required.**

Last verified: 2026-12-02, against Scale's public API reference only. This is an Amplitude-authored guide. Scale is a trademark of its owner; this guide is not affiliated with or endorsed by Scale. Corrections are welcome as a pull request.

**Provenance of Scale details.** This guide was written from Scale's public API reference and was not checked against a live Scale deployment. It rests on these pages:

- [List Application Threads](https://docs.gp.scale.com/reference/v4/applications/list-application-threads): the threads endpoint, `include_archived`, and the `ChatThreadResponse` fields.
- [Get Thread Messages](https://docs.gp.scale.com/reference/v4/chatthreads/get-thread-messages): the messages endpoint, `fetch_spans`, `fetch_by_account`, and the `ChatThreadHistory`, `ApplicationInteractionResponse`, and feedback shapes.
- [Export spans](https://docs.gp.scale.com/reference/v5/spans/export-spans): the tracing export. This guide does not use it; it is listed only as an alternative for accounts on the tracing service.

Treat every Scale field name below as a starting point, and confirm it against a real response in Phase 2. `input` and `output` are free-form objects, so the keys that hold the text are yours to name.

---

## Part 1: Overview

### What this is

Scale runs your customer-facing agent. Amplitude Agent Analytics measures whether those conversations worked for the user and what they did for your business. This guide is the recipe for getting Scale conversations into Agent Analytics: a scheduled job, running in your infrastructure, that lists an application's threads, reads each thread's interactions, turns them into `[Agent]` events, and posts them to the Amplitude HTTP API.

```text
scheduled job (for example, hourly)
  -> GET /v4/applications/{application_variant_id}/threads   threads of one application variant
  -> GET /v4/threads/{thread_id}/messages?fetch_spans=true   one thread's interactions, with spans
  -> normalizeScaleThread(history)   Scale fields -> one neutral conversation shape
  -> toAgentEvents(conv)             neutral shape -> [Agent] events
  -> send(events)                    POST https://api2.amplitude.com/2/httpapi
  -> Agent Analytics sessions, turns, feedback, enrichment
```

### What you get

- Every thread as an Agent Analytics session, turn by turn, in the session viewer.
- Automatic quality signals on every closed session: task completion, response quality, user friction, and more.
- Agent sessions joined to your product analytics through the same user ID.
- Filters on any `thread_metadata` key you allow, plus the platform.

Token and cost data are not in the documented message shape, so those fields stay empty rather than estimated. The model name comes from `models` when it is present and confirmed in Phase 2.

### What you need before starting

1. An Amplitude project and its API key.
2. A Scale API key that can read the application's threads and messages, and the application variant ID.
3. A decision on which field identifies the user. It must match the `user_id` your product analytics already uses.
4. Access from the environment where the job runs to Scale's API. If you cannot call it, read [If you cannot call Scale's API](#if-you-cannot-call-scales-api) first.

### Effort

Typically a few days of engineering once a real thread history is in hand: the job, the mapping, and verification in Amplitude. The coding agent procedure below does most of the work.

### If you cannot call Scale's API

Some teams cannot read threads through Scale's API: the application runs on Scale, but the key or the network path is not available to the team that owns the conversations. Do not guess a workaround. Ask whether the conversations already exist somewhere you can read them:

- **Your own server-side logs.** A small job, written in the language your service already runs (for example, Java), reads finished conversations from your logs, maps them to the same `[Agent]` events, and posts them to the HTTP API. The event contract, the rules, and the redaction steps below are the spec for that job. The forwarder core is TypeScript, so port it faithfully. For the wire format, see [Send agent events without the AI SDK](https://amplitude.com/docs/amplitude-ai/agent-analytics/instrument-http-api).
- **A warehouse.** If the logs land in Snowflake, BigQuery, or Databricks, [warehouse import](https://amplitude.com/docs/amplitude-ai/agent-analytics/integrations/warehouse-import) reads a SQL view on a schedule and needs no job.

Either way, check a dry run with `check-agent-events.mjs` before anything is sent (Phase 4), and scrub personal data before it leaves your infrastructure (see Privacy).

---

## Part 2: Coding agent procedure

**If you are a coding agent, start here and follow the phases in order.** Everything you need is on this page. You do not need the Amplitude SDK. Use the exact property strings shown; they are case- and space-sensitive.

### Do not guess

Stop and ask the user for these. Never infer them from field names:

1. **The user identity field.** Whether the thread creator (`created_by_user_id`, when `created_by_identity_type` is `user`) is the user ID their product analytics uses, or which `thread_metadata` key holds it. If neither, ask how to map it. Threads created by a `service_account` have no person; ask whether to skip them (the default) or send them under a device ID.
2. **The agent ID.** The name to report as `[Agent] Agent ID`. Default suggestion: the application variant's name as the team refers to it.
3. **The keys that hold the text.** Which key in `entry.input` holds the user's message, and which key in `entry.output` holds the reply. Read one real interaction and name them. Never infer them from field names.
4. **What a session is.** A thread is the default. An assistant that keeps no memory between chats may hold one chat per thread, or several. Ask which one the thread is.
5. **What the user saw at each kind of agent step.** For every kind of step in the payload: did the user see text, a UI component (card, form, quick replies), or nothing (a routing or handoff step)? Text becomes an AI Response. A component becomes a span on the reply it came with. A step the user never saw becomes a span, never an empty AI Response.

### Phase 1: Detect

Find out and print:

- Whether this environment can reach Scale's API, the base URL for the deployment (`SCALE_BASE_URL`, default `https://api.egp.scale.com`), and the header that carries the key. This guide sends `x-api-key`, the header Scale's tracing endpoint uses; confirm it for your deployment.
- The application variant ID to forward (`SCALE_APPLICATION_VARIANT_ID`), and whether its threads are created by users or by service accounts.
- Whether the messages call needs `fetch_by_account`. The reference documents the parameter. Set `SCALE_FETCH_BY_ACCOUNT=true` only if Phase 2 shows the default returns no messages for threads your key can see.
- Whether the Amplitude and Scale API keys are available as configuration (never hard-code them).
- Whether the user is on Amplitude's EU data center. If so, set `AMPLITUDE_ENDPOINT=https://api.eu.amplitude.com/2/httpapi`.
- Whether any user IDs are shorter than 5 characters. If so, set `AMPLITUDE_MIN_ID_LENGTH`; otherwise Amplitude rejects those conversations.
- Whether a real thread history is available, or you may call the threads endpoint once and one thread's messages once, with a narrow scope.
- The runtime and the scheduler the job will run under.

**PAUSE.** Show the findings and ask the user to confirm them, plus the five do-not-guess answers. If no real history can be read, stop here and give the user the list under "What you need before starting". Do not proceed on an assumed schema.

### Phase 2: Map

Read one real thread history. Compare it to the shape in the Scale adapter and adjust the adapter where they differ:

- **Threads and `updated_at`.** Each thread has `updated_at`. Confirm it advances when a new interaction is added to the thread, by comparing two list responses taken before and after one test interaction. If it does not, the job cannot see new messages: stop and tell the user.
- **Pagination.** The reference pages checked for this guide list no cursor or page parameter on the threads or messages endpoints. If a response carries a cursor, a next-page field, or a total larger than the items returned, stop and tell the user before forwarding anything.
- **Interactions.** Each `messages[].entry` is one exchange with `start_timestamp` and `duration_ms`. Confirm that the list is in order and that each interaction has a user input and a reply.
- **Text keys.** Set `userTextOf` and `replyTextOf` to the keys you named in Do-not-guess answer 3. Check them on a thread where both the user's words and the reply are visible.
- **Spans.** Confirm what `spans` holds when `fetch_spans=true`. Map UI components and invisible steps through `spansOf`, or leave it unset if none apply. Never emit an assistant message with neither text nor spans.
- **Feedback.** Confirm the shape of `feedback` and map ratings through `scoresOf`. Leave it unset if no rating is recorded.
- **Models.** `models` is documented as an array of strings. Use its first entry as the model name only if it names the model that produced the reply.
- **Timestamps.** Documented as ISO 8601 `date-time`. The adapter assumes UTC when there is no zone. Confirm.
- **Context.** `thread_metadata` keys become context only when the user lists them in `contextMetadataKeys`. Metadata often contains personal data such as an email address; leave those keys out.

**PAUSE.** Show the user the normalized output for one real thread.

### Phase 3: Implement

Copy the forwarder core below verbatim into `amplitude-agent-forwarder.ts` (or port it faithfully to the host language). Add the Scale adapter below it, fill in the mapping from Phase 2, then schedule `syncScale` to run periodically, persisting the watermark it returns between runs. Configuration comes from the environment: `SCALE_API_KEY`, `SCALE_APPLICATION_VARIANT_ID`, `AMPLITUDE_API_KEY`, `AMPLITUDE_ENDPOINT` (set it to `https://api.eu.amplitude.com/2/httpapi` on the EU data center), and `AMPLITUDE_MIN_ID_LENGTH` (only if user IDs are shorter than 5 characters). Optionally, set `SCALE_BASE_URL` and `SCALE_FETCH_BY_ACCOUNT`. `AMPLITUDE_DRY_RUN=1` prints events instead of sending them; a dry run returns the watermark it was given, so it never moves the persisted watermark. Without `AMPLITUDE_API_KEY` and outside a dry run, the sync throws before reading anything.

### Phase 4: Verify

1. Run the dry run over one thread and show the user the exact events. Save them as JSON and run Amplitude's checker: `npm install --no-save --ignore-scripts @amplitude/ai && node node_modules/@amplitude/ai/docs/integrations/check-agent-events.mjs events.json` (the checker ships in the npm package; do not download it from GitHub).
2. Send a few real threads. A `200` response only confirms receipt; it is returned before Agent Analytics processes the events, so it cannot tell you whether they grouped correctly.
3. Ask the user to check in Amplitude (Live Events, then the Agent Analytics session viewer):
   - each thread is one session
   - the Trace tab shows exactly one "Turn" card per exchange, and messages are in order
   - message text renders in the thread view, and no reply bubble is empty
   - UI components appear as spans in the Trace tab, inside the turn of the reply they came with
   - the user is the real user, not `unknown`
   - ratings appear as scores, and context keys appear in the session filters
4. Run the same window again and confirm nothing duplicates.

### Phase 5: Ship

- Respect Scale's rate limits. The public pages checked for this guide do not state them, so confirm them in Phase 1. The adapter retries `429` and `5xx` responses up to six attempts with exponential backoff, and it does not pace requests.
- The threads endpoint returns every thread on each run. Count the threads in Phase 1 and time one run. If the count grows large enough that a run approaches the schedule interval, ask Scale about a narrower listing before you lengthen the interval.
- Watch the warning line each run prints: it counts threads skipped for no user ID, threads with no messages, and threads that failed, and each failure is logged with its thread ID.
- For backfill, set the first watermark to the earliest date wanted and let the job pick up threads from there (see Backfill).
- Optionally register the `[Agent]` event schema in the Amplitude data catalog: `npx -y -p @amplitude/ai amplitude-ai-register-catalog > register.sh` writes the Taxonomy API calls to a script; review it, then run it with `AMPLITUDE_API_KEY` and `AMPLITUDE_SECRET_KEY` exported.

---

## Reference

### Rules

Each of these is something a real integration got wrong. The forwarder core implements all of them; keep them if you port it.

1. **Send user identity on every event.** Without `user_id` or `device_id`, the session lands under `unknown` and cannot join to product analytics.
2. **Always set `[Agent] Agent ID`.** Without it the HTTP API still returns `200`, but the event never appears in Agent Analytics.
3. **One `[Agent] Trace ID` per exchange.** A new Trace ID for each user round trip, on the user message, every tool call, and the AI response. The session viewer draws one turn per Trace ID and counts turns by Trace ID: reusing one merges exchanges, minting one per event splits them. Session End carries the final exchange's Trace ID.
4. **`[Agent] Turn ID` orders messages.** An integer that increases by one per message within the session (user message, each tool call, AI response, next user message), derived from the message's position in the transcript. A span shares the Turn ID of the reply it belongs to.
5. **Deterministic event IDs.** `[Agent] Message ID` on messages and `[Agent] Invocation ID` on tool calls, derived from the vendor's IDs and scoped by conversation ID, with the same value as the top-level `insert_id`. Never a fresh UUID per send, or retries and re-imports create duplicate rows.
6. **Real timestamps.** Top-level `time` in epoch milliseconds from the transcript. Without it, everything lands at import time.
7. **Close sessions with `[Agent] Session End`** once the conversation is finished, sent last. Otherwise the server closes the session after 30 idle minutes.
8. **Filterable dimensions go in `[Agent] Context`**, as a JSON string with one key per dimension, on every event. Not `[Agent] Tags`, which is not read on ingest.
9. **`$llm_message` is an object: `{ "text": "..." }`.** A plain string is ignored and the thread view shows no content.
10. **Never leave an AI Response empty.** An empty reply scores as an incomplete or abandoned turn, and the session viewer shows no bubble. When the agent showed a UI component instead of text, the core sends `[Displayed: <component name>]` as the reply and the component itself as an `[Agent] Span`. A step the user never saw, such as routing or a handoff, is a span, not an AI Response.
11. **Cost and tokens only on AI Response, and only if the platform provides them.** The server sums cost across events, so cost elsewhere inflates totals. Amplitude does not compute cost for events sent directly.
12. **Do not build your own short idle timer.** Rotating session IDs after quiet periods splits one conversation into several sessions. For long-lived conversations, add `idle_timeout_minutes` inside the `[Agent] Context` JSON.

### Event contract

| Event | Sent for | Properties beyond the common set |
|---|---|---|
| `[Agent] User Message` | Each end-user message | `[Agent] Trace ID`, `[Agent] Turn ID`, `[Agent] Message ID`, `[Agent] Component Type` = `user_input`, `$llm_message` |
| `[Agent] Tool Call` | Each tool or action call, if available | `[Agent] Trace ID`, `[Agent] Turn ID`, `[Agent] Invocation ID`, `[Agent] Tool Name`, `[Agent] Tool Success`, `[Agent] Is Error`, `[Agent] Component Type` = `tool`; optional `[Agent] Latency Ms`, `[Agent] Parent Message ID`, `[Agent] Tool Input`, `[Agent] Tool Output` |
| `[Agent] AI Response` | Each agent reply | `[Agent] Trace ID`, `[Agent] Turn ID`, `[Agent] Message ID`, `[Agent] Component Type` = `llm`, `[Agent] Is Error`, `$llm_message`; optional `[Agent] Model Name`, `[Agent] Provider`, `[Agent] Input Tokens`, `[Agent] Output Tokens`, `[Agent] Cost USD` |
| `[Agent] Span` | Each UI component shown with a reply, and each internal step the user never saw | `[Agent] Trace ID` and `[Agent] Turn ID` of its reply, `[Agent] Span ID`, `[Agent] Span Name`, `[Agent] Is Error`; optional `[Agent] Latency Ms`, `[Agent] Input State` (what was rendered), `[Agent] Output State` (what the user did) |
| `[Agent] Score` | CSAT or another post-conversation rating | `[Agent] Score Name`, `[Agent] Score Value`, `[Agent] Target ID` (the session ID), `[Agent] Target Type` = `session`, `[Agent] Evaluation Source`; optional `[Agent] Comment` |
| `[Agent] Session End` | Once, last, when the conversation is finished | `[Agent] Trace ID` of the final exchange |

Common set, on every event: top-level `user_id` and/or `device_id`, `time`, `insert_id`; properties `[Agent] Session ID`, `[Agent] Agent ID`, `[Agent] Runtime` = `custom`, `[Agent] SDK Version`, `[Agent] Ingestion Path` = `http_forwarder`, `[Agent] Source` = `scale`, `[Agent] Content Mode` (`full` or `metadata_only`), and `[Agent] Context` when you have dimensions.

**Experiments.** If the conversation ran under an A/B test or feature flag variant and it is recorded in a conversation field in your Decagon export (ask the user which one), or your app's flag client assigned it when the conversation started, set `experiments: [{ key, variant, provider }]` on the normalized conversation. Every event then carries `[Agent] Experiments`, an array of `key:variant` strings that splits any chart by arm, and, for exactly one experiment, `[Agent] Experiment Key`, `Variant`, `Unit` (`agent_session` unless you set `unit`) and `Provider`. Key, variant and provider are trimmed and 1 to 256 characters; keys can't contain `:`; at most 32 are sent; invalid entries are dropped. Don't put the variant in `[Agent] Context`. If nothing records it, leave `experiments` unset. Neither the forwarder nor the SDK sends an exposure event; the flag tool keeps doing that.

Do not send `[Agent] Session Record` or `[Agent] Evaluator Result`; Amplitude generates them after the session closes.
### Example: one thread history

An invented `ChatThreadHistory` response with one thread and two exchanges, in the documented shape. Every key follows Scale's public reference; confirm each one against a real response in Phase 2.

```json
{
  "thread": {
    "id": "thr_7f3c2a91",
    "title": "Refund for a duplicate charge",
    "application_variant_id": "var_4b19e0d2",
    "thread_metadata": { "plan_tier": "pro", "email": "someone@example.com" },
    "created_by_user_id": "user_48213",
    "created_by_identity_type": "user",
    "created_at": "2026-09-01T17:00:00Z",
    "updated_at": "2026-09-01T17:00:31Z",
    "archived_at": null
  },
  "messages": [
    {
      "entry": {
        "id": "int_01",
        "input": { "text": "I was charged twice for my subscription." },
        "output": { "text": "I found the duplicate charge and refunded it." },
        "start_timestamp": "2026-09-01T17:00:00Z",
        "duration_ms": 4000,
        "models": ["example-model"]
      },
      "spans": [],
      "feedback": null
    },
    {
      "entry": {
        "id": "int_02",
        "input": { "text": "Thanks!" },
        "output": { "text": "Happy to help. Anything else?" },
        "start_timestamp": "2026-09-01T17:00:30Z",
        "duration_ms": 1000,
        "models": ["example-model"]
      },
      "spans": [],
      "feedback": null
    }
  ]
}
```

### Example: one complete session

The events the adapter and forwarder core produce from the thread history above, with `agentId: 'billing-support'`, the default user resolver (the thread creator, when it is a `user`), and `contextMetadataKeys: ['plan_tier']`. The email in `thread_metadata` is not an allowed key, so it is not sent. This is the body's `events` array; the request is `{ "api_key": "...", "events": [...] }`.

```json
[
  {
    "event_type": "[Agent] User Message",
    "user_id": "user_48213",
    "time": 1788282000000,
    "insert_id": "thr_7f3c2a91:int_01:user",
    "event_properties": {
      "[Agent] Session ID": "thr_7f3c2a91",
      "[Agent] Agent ID": "billing-support",
      "[Agent] Runtime": "custom",
      "[Agent] SDK Version": "http-forwarder/1.0",
      "[Agent] Ingestion Path": "http_forwarder",
      "[Agent] Source": "scale",
      "[Agent] Content Mode": "full",
      "[Agent] Context": "{\"platform\":\"scale\",\"plan_tier\":\"pro\"}",
      "[Agent] Trace ID": "thr_7f3c2a91:trace-1",
      "[Agent] Turn ID": 1,
      "[Agent] Message ID": "thr_7f3c2a91:int_01:user",
      "[Agent] Component Type": "user_input",
      "$llm_message": {
        "text": "I was charged twice for my subscription."
      }
    }
  },
  {
    "event_type": "[Agent] AI Response",
    "user_id": "user_48213",
    "time": 1788282004000,
    "insert_id": "thr_7f3c2a91:int_01:reply",
    "event_properties": {
      "[Agent] Session ID": "thr_7f3c2a91",
      "[Agent] Agent ID": "billing-support",
      "[Agent] Runtime": "custom",
      "[Agent] SDK Version": "http-forwarder/1.0",
      "[Agent] Ingestion Path": "http_forwarder",
      "[Agent] Source": "scale",
      "[Agent] Content Mode": "full",
      "[Agent] Context": "{\"platform\":\"scale\",\"plan_tier\":\"pro\"}",
      "[Agent] Trace ID": "thr_7f3c2a91:trace-1",
      "[Agent] Turn ID": 2,
      "[Agent] Message ID": "thr_7f3c2a91:int_01:reply",
      "[Agent] Component Type": "llm",
      "[Agent] Is Error": false,
      "[Agent] Model Name": "example-model",
      "$llm_message": {
        "text": "I found the duplicate charge and refunded it."
      }
    }
  },
  {
    "event_type": "[Agent] User Message",
    "user_id": "user_48213",
    "time": 1788282030000,
    "insert_id": "thr_7f3c2a91:int_02:user",
    "event_properties": {
      "[Agent] Session ID": "thr_7f3c2a91",
      "[Agent] Agent ID": "billing-support",
      "[Agent] Runtime": "custom",
      "[Agent] SDK Version": "http-forwarder/1.0",
      "[Agent] Ingestion Path": "http_forwarder",
      "[Agent] Source": "scale",
      "[Agent] Content Mode": "full",
      "[Agent] Context": "{\"platform\":\"scale\",\"plan_tier\":\"pro\"}",
      "[Agent] Trace ID": "thr_7f3c2a91:trace-2",
      "[Agent] Turn ID": 3,
      "[Agent] Message ID": "thr_7f3c2a91:int_02:user",
      "[Agent] Component Type": "user_input",
      "$llm_message": {
        "text": "Thanks!"
      }
    }
  },
  {
    "event_type": "[Agent] AI Response",
    "user_id": "user_48213",
    "time": 1788282031000,
    "insert_id": "thr_7f3c2a91:int_02:reply",
    "event_properties": {
      "[Agent] Session ID": "thr_7f3c2a91",
      "[Agent] Agent ID": "billing-support",
      "[Agent] Runtime": "custom",
      "[Agent] SDK Version": "http-forwarder/1.0",
      "[Agent] Ingestion Path": "http_forwarder",
      "[Agent] Source": "scale",
      "[Agent] Content Mode": "full",
      "[Agent] Context": "{\"platform\":\"scale\",\"plan_tier\":\"pro\"}",
      "[Agent] Trace ID": "thr_7f3c2a91:trace-2",
      "[Agent] Turn ID": 4,
      "[Agent] Message ID": "thr_7f3c2a91:int_02:reply",
      "[Agent] Component Type": "llm",
      "[Agent] Is Error": false,
      "[Agent] Model Name": "example-model",
      "$llm_message": {
        "text": "Happy to help. Anything else?"
      }
    }
  },
  {
    "event_type": "[Agent] Session End",
    "user_id": "user_48213",
    "time": 1788282031000,
    "insert_id": "thr_7f3c2a91:session-end",
    "event_properties": {
      "[Agent] Session ID": "thr_7f3c2a91",
      "[Agent] Agent ID": "billing-support",
      "[Agent] Runtime": "custom",
      "[Agent] SDK Version": "http-forwarder/1.0",
      "[Agent] Ingestion Path": "http_forwarder",
      "[Agent] Source": "scale",
      "[Agent] Content Mode": "full",
      "[Agent] Context": "{\"platform\":\"scale\",\"plan_tier\":\"pro\"}",
      "[Agent] Trace ID": "thr_7f3c2a91:trace-2"
    }
  }
]
```

### Forwarder core

Copy verbatim. Identical on every Amplitude integration page.

Raw HTML in tool or span content is producer-owned. This forwarder applies only its existing `contentMode` and optional `redact` callback; it does not inspect rendered HTML, require an SDK helper, or omit HTML artifacts automatically. Apply your source policy before forwarding, and keep the artifact envelope and event IDs intact. See [raw HTML content](./privacy.md#raw-html-content).

<!-- forwarder-core:start -->
```ts
// amplitude-agent-forwarder.ts — platform-neutral core. Identical on every
// integration page; only the normalize function differs per platform.

export interface ForwarderToolCall {
  /** Vendor's ID for this tool or action call. Must be stable across exports. */
  id: string;
  name: string;
  /** Epoch milliseconds. */
  timestamp: number;
  input?: unknown;
  output?: unknown;
  success?: boolean;
  latencyMs?: number;
}

export interface ForwarderSpan {
  /** Stable ID for this component or step, unique within the conversation. */
  id: string;
  /** Component or step name, for example `order-status-card`. Becomes [Agent] Span Name. */
  name: string;
  /** Epoch milliseconds. */
  timestamp: number;
  /** What was rendered or passed in. */
  input?: unknown;
  /** What the user did with it, or what the step returned. */
  output?: unknown;
  latencyMs?: number;
}

export interface ForwarderMessage {
  /** Vendor's message ID, or a stable position such as `m0`, `m1`. Never a fresh UUID. */
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** Epoch milliseconds. */
  timestamp: number;
  /** Tool calls the agent made before this assistant reply, in execution order. */
  toolCalls?: ForwarderToolCall[];
  /**
   * UI components shown with this reply, and internal steps the user never saw
   * (routing, handoff). Emitted as [Agent] Span after the reply. If `text` is
   * empty, the reply is sent as `[Displayed: <first span name>]`.
   */
  spans?: ForwarderSpan[];
  /** Only if the platform exposes them. Never estimate. */
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface ForwarderScore {
  /** For example `csat`. One score per name per conversation. */
  name: string;
  value: number;
  /** Epoch milliseconds. */
  timestamp: number;
  source?: 'user' | 'ai' | 'reviewer';
  comment?: string;
}

/** An experiment or feature flag assignment the conversation ran under. */
export interface ForwarderExperiment {
  key: string;
  variant: string;
  /** Experimentation tool, such as 'amplitude', 'statsig' or 'launchdarkly'. */
  provider?: string;
  /** What was randomized. Defaults to 'agent_session'. */
  unit?: 'agent_session' | 'turn' | 'span';
}

export interface NormalizedConversation {
  /** Becomes [Agent] Session ID. Stable for the life of the conversation. */
  conversationId: string;
  /** Becomes [Agent] Agent ID. Events without it never appear in Agent Analytics. */
  agentId: string;
  /** The same user ID your product analytics uses. At least one of userId / deviceId. */
  userId?: string;
  deviceId?: string;
  /** Filterable dimensions, one key per dimension. Becomes [Agent] Context. */
  context?: Record<string, string | number | boolean>;
  /** Becomes [Agent] Experiments and, for exactly one, [Agent] Experiment Key / Variant / Unit / Provider. */
  experiments?: ForwarderExperiment[];
  messages: ForwarderMessage[];
  scores?: ForwarderScore[];
  /** Epoch milliseconds. Set only once the conversation is finished; emits Session End. */
  endedAt?: number;
}

export interface AgentEvent {
  event_type: string;
  user_id?: string;
  device_id?: string;
  time: number;
  insert_id: string;
  event_properties: Record<string, unknown>;
}

export interface ToAgentEventsOptions {
  /** `metadata_only` sends no message text, tool input/output, or comments. */
  contentMode?: 'full' | 'metadata_only';
  /** Runs on every piece of content before it leaves your infrastructure. */
  redact?: (text: string) => string;
  /** Platform that produced the conversation. Becomes [Agent] Source. */
  source?: string;
}

export const FORWARDER_VERSION = 'http-forwarder/1.0';

// ASCII whitespace only, matching the Amplitude SDKs.
const FIELD_TRIM = /^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g;

const EXPERIMENT_UNITS = ['agent_session', 'turn', 'span'];

function experimentField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(FIELD_TRIM, '');
  const length = [...trimmed].length;
  return length > 0 && length <= 256 ? trimmed : undefined;
}

/**
 * [Agent] Experiment properties, with the SDKs' rules: an entry needs a key
 * (no ':') and a variant of 1 to 256 characters, a later entry with the same
 * key wins, and at most 32 are sent. Invalid entries are dropped.
 */
export function experimentProperties(experiments: unknown): Record<string, unknown> {
  if (!Array.isArray(experiments)) return {};
  const byKey = new Map<string, { key: string; variant: string; unit: string; provider?: string }>();
  for (const raw of experiments) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const { key: rawKey, variant: rawVariant, unit, provider: rawProvider } = raw as Record<string, unknown>;
    const key = experimentField(rawKey);
    const variant = experimentField(rawVariant);
    if (key === undefined || key.includes(':') || variant === undefined) continue;
    const provider = experimentField(rawProvider);
    byKey.set(key, {
      key,
      variant,
      unit: EXPERIMENT_UNITS.includes(unit as string) ? (unit as string) : 'agent_session',
      ...(provider !== undefined ? { provider } : {}),
    });
  }
  const entries = [...byKey.values()].slice(0, 32);
  if (entries.length === 0) return {};
  const only = entries.length === 1 ? entries[0] : undefined;
  return {
    '[Agent] Experiments': entries.map((e) => `${e.key}:${e.variant}`),
    ...(only
      ? {
          '[Agent] Experiment Key': only.key,
          '[Agent] Experiment Variant': only.variant,
          '[Agent] Experiment Unit': only.unit,
          ...(only.provider !== undefined ? { '[Agent] Experiment Provider': only.provider } : {}),
        }
      : {}),
  };
}

export function toAgentEvents(
  conversation: NormalizedConversation,
  options: ToAgentEventsOptions = {},
): AgentEvent[] {
  if (!conversation.conversationId) throw new Error('conversationId is required');
  if (!conversation.agentId) throw new Error('agentId is required');
  if (!conversation.userId && !conversation.deviceId) {
    throw new Error('userId or deviceId is required');
  }

  const full = (options.contentMode ?? 'full') === 'full';
  const redact = options.redact ?? ((text: string) => text);
  const serialize = (value: unknown) =>
    redact(typeof value === 'string' ? value : JSON.stringify(value));
  const scoped = (id: string) => `${conversation.conversationId}:${id}`;
  const experiments = experimentProperties(conversation.experiments);

  const event = (
    eventType: string,
    time: number,
    insertId: string,
    properties: Record<string, unknown>,
  ): AgentEvent => ({
    event_type: eventType,
    ...(conversation.userId ? { user_id: conversation.userId } : {}),
    ...(conversation.deviceId ? { device_id: conversation.deviceId } : {}),
    time,
    insert_id: insertId,
    event_properties: {
      '[Agent] Session ID': conversation.conversationId,
      '[Agent] Agent ID': conversation.agentId,
      '[Agent] Runtime': 'custom',
      '[Agent] SDK Version': FORWARDER_VERSION,
      '[Agent] Ingestion Path': 'http_forwarder',
      '[Agent] Source': options.source ?? 'custom',
      '[Agent] Content Mode': options.contentMode ?? 'full',
      ...(conversation.context
        ? { '[Agent] Context': JSON.stringify(conversation.context) }
        : {}),
      ...experiments,
      ...properties,
    },
  });

  const messages = [...conversation.messages].sort((a, b) => a.timestamp - b.timestamp);
  const events: AgentEvent[] = [];
  let exchange = 0;
  let exchangeHasReply = false;
  let turnId = 0;
  let traceId = '';
  let userMessageId: string | undefined;

  for (const message of messages) {
    const startsExchange =
      exchange === 0 || (message.role === 'user' && exchangeHasReply);
    if (startsExchange) {
      exchange += 1;
      exchangeHasReply = false;
      traceId = scoped(`trace-${exchange}`);
      userMessageId = undefined;
    }

    if (message.role === 'user') {
      userMessageId = scoped(message.id);
      turnId += 1;
      events.push(
        event('[Agent] User Message', message.timestamp, userMessageId, {
          '[Agent] Trace ID': traceId,
          '[Agent] Turn ID': turnId,
          '[Agent] Message ID': userMessageId,
          '[Agent] Component Type': 'user_input',
          ...(full ? { $llm_message: { text: redact(message.text) } } : {}),
        }),
      );
      continue;
    }

    exchangeHasReply = true;
    for (const tool of message.toolCalls ?? []) {
      const invocationId = scoped(tool.id);
      turnId += 1;
      events.push(
        event('[Agent] Tool Call', tool.timestamp, invocationId, {
          '[Agent] Trace ID': traceId,
          '[Agent] Turn ID': turnId,
          '[Agent] Invocation ID': invocationId,
          '[Agent] Tool Name': tool.name,
          '[Agent] Tool Success': tool.success ?? true,
          '[Agent] Is Error': tool.success === false,
          '[Agent] Component Type': 'tool',
          ...(tool.latencyMs !== undefined ? { '[Agent] Latency Ms': tool.latencyMs } : {}),
          ...(userMessageId ? { '[Agent] Parent Message ID': userMessageId } : {}),
          ...(full && tool.input !== undefined
            ? { '[Agent] Tool Input': serialize(tool.input) }
            : {}),
          ...(full && tool.output !== undefined
            ? { '[Agent] Tool Output': serialize(tool.output) }
            : {}),
        }),
      );
    }

    const messageId = scoped(message.id);
    const text =
      message.text || (message.spans?.[0] ? `[Displayed: ${message.spans[0].name}]` : '');
    turnId += 1;
    events.push(
      event('[Agent] AI Response', message.timestamp, messageId, {
        '[Agent] Trace ID': traceId,
        '[Agent] Turn ID': turnId,
        '[Agent] Message ID': messageId,
        '[Agent] Component Type': 'llm',
        '[Agent] Is Error': false,
        ...(message.model ? { '[Agent] Model Name': message.model } : {}),
        ...(message.provider ? { '[Agent] Provider': message.provider } : {}),
        ...(message.inputTokens !== undefined
          ? { '[Agent] Input Tokens': message.inputTokens }
          : {}),
        ...(message.outputTokens !== undefined
          ? { '[Agent] Output Tokens': message.outputTokens }
          : {}),
        ...(message.costUsd !== undefined ? { '[Agent] Cost USD': message.costUsd } : {}),
        ...(full && text ? { $llm_message: { text: redact(text) } } : {}),
      }),
    );

    for (const span of message.spans ?? []) {
      const spanId = scoped(span.id);
      events.push(
        event('[Agent] Span', span.timestamp, spanId, {
          '[Agent] Trace ID': traceId,
          '[Agent] Turn ID': turnId,
          '[Agent] Span ID': spanId,
          '[Agent] Span Name': span.name,
          '[Agent] Is Error': false,
          ...(span.latencyMs !== undefined ? { '[Agent] Latency Ms': span.latencyMs } : {}),
          ...(full && span.input !== undefined
            ? { '[Agent] Input State': serialize(span.input) }
            : {}),
          ...(full && span.output !== undefined
            ? { '[Agent] Output State': serialize(span.output) }
            : {}),
        }),
      );
    }
  }

  if (events.length === 0) return events;

  for (const score of conversation.scores ?? []) {
    events.push(
      event('[Agent] Score', score.timestamp, scoped(`score-${score.name}`), {
        '[Agent] Trace ID': traceId,
        '[Agent] Score Name': score.name,
        '[Agent] Score Value': score.value,
        '[Agent] Target ID': conversation.conversationId,
        '[Agent] Target Type': 'session',
        '[Agent] Evaluation Source': score.source ?? 'user',
        ...(full && score.comment ? { '[Agent] Comment': redact(score.comment) } : {}),
      }),
    );
  }

  if (conversation.endedAt !== undefined) {
    events.push(
      event('[Agent] Session End', conversation.endedAt, scoped('session-end'), {
        '[Agent] Trace ID': traceId,
      }),
    );
  }

  return events;
}

export interface SendOptions {
  apiKey: string;
  /** EU data residency: https://api.eu.amplitude.com/2/httpapi */
  endpoint?: string;
  /** Set if your user IDs are shorter than 5 characters. */
  minIdLength?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export const MAX_EVENTS_PER_REQUEST = 2000;

/** Sends events in order. Send one whole conversation per call. */
export async function send(events: AgentEvent[], options: SendOptions): Promise<void> {
  for (let i = 0; i < events.length; i += MAX_EVENTS_PER_REQUEST) {
    await postBatch(events.slice(i, i + MAX_EVENTS_PER_REQUEST), options, 0);
  }
}

async function postBatch(
  batch: AgentEvent[],
  options: SendOptions,
  attempt: number,
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxRetries = options.maxRetries ?? 5;
  const retry = async () => {
    await sleep(Math.min(30_000, 1000 * 2 ** attempt));
    await postBatch(batch, options, attempt + 1);
  };

  let response: Response;
  try {
    response = await fetchImpl(options.endpoint ?? 'https://api2.amplitude.com/2/httpapi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: '*/*' },
      body: JSON.stringify({
        api_key: options.apiKey,
        events: batch,
        ...(options.minIdLength ? { options: { min_id_length: options.minIdLength } } : {}),
      }),
    });
  } catch (error) {
    if (attempt < maxRetries) return retry();
    throw error;
  }

  if (response.ok) return;
  if (response.status === 413 && batch.length > 1) {
    const half = Math.ceil(batch.length / 2);
    await postBatch(batch.slice(0, half), options, 0);
    await postBatch(batch.slice(half), options, 0);
    return;
  }
  if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
    return retry();
  }
  throw new Error(`Amplitude HTTP API returned ${response.status}: ${await response.text()}`);
}
```
<!-- forwarder-core:end -->

### Scale adapter

Field names follow Scale's public EGP API V4 reference: `ChatThreadResponse`, `ChatThreadHistory`, and `ApplicationInteractionResponse`. `input` and `output` are free-form objects, so the mapping callbacks name the keys that hold the text. Confirm every field against a real response in Phase 2. The job refuses to start while `agentId` is still a `TODO`, or while the default `userTextOf` and `replyTextOf` are still in place.

```ts
import {
  send,
  toAgentEvents,
  type AgentEvent,
  type ForwarderMessage,
  type ForwarderScore,
  type ForwarderSpan,
  type NormalizedConversation,
} from './amplitude-agent-forwarder';
import { redactAgentContent } from './redact-pii.mjs';

export interface ScaleThread {
  id: string;
  title?: string;
  application_variant_id: string;
  thread_metadata?: Record<string, unknown> | null;
  created_by_user_id?: string;
  /** `user` or `service_account`. Only a `user` creator is a person. */
  created_by_identity_type?: 'user' | 'service_account';
  created_at: string;
  /** ISO 8601. Advances when the thread receives new interactions (confirm in Phase 2). */
  updated_at: string;
  archived_at?: string | null;
}

export interface ScaleInteraction {
  id: string;
  /** Free-form. The user's message is under a key you name in `userTextOf`. */
  input: Record<string, unknown>;
  /** Free-form. The reply is under a key you name in `replyTextOf`. */
  output: Record<string, unknown>;
  /** ISO 8601. */
  start_timestamp: string;
  duration_ms?: number;
  models?: string[] | null;
}

export interface ScaleMessage {
  entry: ScaleInteraction;
  /** Present with `fetch_spans=true`. Shape confirmed in Phase 2. */
  spans?: unknown[] | null;
  /** Shape confirmed in Phase 2. Read it in `scoresOf`. */
  feedback?: unknown;
}

export interface ScaleThreadHistory {
  thread: ScaleThread;
  messages: ScaleMessage[];
}

export interface ScaleMappingOptions {
  /** Becomes [Agent] Agent ID. Replace the TODO before the first run. */
  agentId: string;
  /** The Scale application variant whose threads this job forwards. */
  applicationVariantId: string;
  /** The user's message text from `entry.input`. Confirm the key in Phase 2. */
  userTextOf: (input: Record<string, unknown>) => string | undefined;
  /** The reply text from `entry.output`. Confirm the key in Phase 2. */
  replyTextOf: (output: Record<string, unknown>) => string | undefined;
  /** Must return the user ID your product analytics uses. Defaults to the thread creator when it is a user. */
  resolveUserId?: (thread: ScaleThread) => string | undefined;
  /** Only if you chose to send unidentified threads; they will not join to product analytics. */
  resolveDeviceId?: (thread: ScaleThread) => string | undefined;
  /** `thread_metadata` keys that are safe, non-personal filter dimensions. */
  contextMetadataKeys?: string[];
  /** UI components shown with a reply, and steps the user never saw. Optional; confirm in Phase 2. */
  spansOf?: (message: ScaleMessage) => ForwarderSpan[];
  /** Ratings from `feedback`. Optional; confirm in Phase 2. */
  scoresOf?: (history: ScaleThreadHistory) => ForwarderScore[];
}

/**
 * Epoch milliseconds from an ISO 8601 timestamp. No zone means UTC, so a local-time
 * parse cannot shift events by hours. Confirm the zone in Phase 2.
 */
export function parseScaleTime(value: string): number {
  const match = value
    .trim()
    .match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!match) throw new Error(`Unparseable Scale timestamp: ${value}`);
  const [, clock, fraction = '', zone = 'Z'] = match;
  const millis = fraction ? `.${fraction.slice(1, 4).padEnd(3, '0')}` : '';
  const offset = zone.toUpperCase() === 'Z' ? 'Z' : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const ms = Date.parse(`${clock}${millis}${offset}`);
  if (Number.isNaN(ms)) throw new Error(`Unparseable Scale timestamp: ${value}`);
  return ms;
}

/** Only threads untouched for this long are treated as finished. */
const SETTLE_SECONDS = 2 * 60 * 60;
/** Each run starts this far before the last watermark, so a thread updated on the boundary is not missed. Dedupe absorbs the overlap. */
const OVERLAP_SECONDS = 1;
const MAX_ATTEMPTS = 6;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ScaleHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One GET with the API key header. Retries 429, 5xx, and network errors with exponential backoff. */
async function scaleGet(path: string, query: Record<string, string>, apiKey: string): Promise<unknown> {
  // SCALE_BASE_URL is the origin only, for example https://api.egp.scale.com.
  const url = new URL(path, process.env.SCALE_BASE_URL || 'https://api.egp.scale.com');
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  for (let attempt = 1; ; attempt += 1) {
    const backoff = Math.min(60_000, 1000 * 2 ** (attempt - 1));
    let response: Response;
    try {
      response = await fetch(url, { headers: { 'x-api-key': apiKey, Accept: 'application/json' } });
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw error;
      await sleep(backoff);
      continue;
    }
    if ((response.status === 429 || response.status >= 500) && attempt < MAX_ATTEMPTS) {
      await sleep(backoff);
      continue;
    }
    if (!response.ok) {
      throw new ScaleHttpError(response.status, `Scale returned ${response.status} for ${path}: ${await response.text()}`);
    }
    return response.json();
  }
}

/** Every thread of the application, archived ones included. Scale documents no time filter, so the job filters. */
export async function listScaleThreads(apiKey: string, applicationVariantId: string): Promise<ScaleThread[]> {
  const body = await scaleGet(
    `/v4/applications/${encodeURIComponent(applicationVariantId)}/threads`,
    { include_archived: 'true' },
    apiKey,
  );
  if (!Array.isArray(body)) throw new Error('Scale thread list was not an array; check the endpoint (Phase 2).');
  return body as ScaleThread[];
}

export async function getScaleHistory(apiKey: string, threadId: string, fetchByAccount: boolean): Promise<ScaleThreadHistory> {
  const body = await scaleGet(
    `/v4/threads/${encodeURIComponent(threadId)}/messages`,
    { fetch_spans: 'true', fetch_by_account: String(fetchByAccount) },
    apiKey,
  );
  return body as ScaleThreadHistory;
}

/** Only a `user` creator carries a person's ID. Service-account threads are skipped and counted. */
const defaultUserId = (thread: ScaleThread) =>
  thread.created_by_identity_type === 'user' ? thread.created_by_user_id : undefined;

export function normalizeScaleThread(history: ScaleThreadHistory, options: ScaleMappingOptions): NormalizedConversation {
  const { thread } = history;
  const messages: ForwarderMessage[] = [];
  for (const message of history.messages ?? []) {
    const { entry } = message;
    const start = parseScaleTime(entry.start_timestamp);
    const userText = options.userTextOf(entry.input)?.trim();
    const replyText = options.replyTextOf(entry.output)?.trim() ?? '';
    const spans = options.spansOf?.(message) ?? [];
    // Nothing from the user and nothing the user saw: no exchange to send.
    if (userText) messages.push({ id: `${entry.id}:user`, role: 'user', text: userText, timestamp: start });
    if (replyText || spans.length) {
      messages.push({
        id: `${entry.id}:reply`,
        role: 'assistant',
        text: replyText,
        // The reply lands after the interaction starts; the core orders by timestamp within the turn.
        timestamp: start + (entry.duration_ms ?? 0),
        spans,
        model: entry.models?.[0],
      });
    }
  }

  const context: Record<string, string | number | boolean> = { platform: 'scale' };
  for (const key of options.contextMetadataKeys ?? []) {
    if (key === 'platform') continue;
    const value = thread.thread_metadata?.[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') context[key] = value;
  }

  // The job forwards only threads idle for the settle window, so each one is treated as finished and gets Session End.
  const endedAt = messages.length
    ? Math.max(...messages.map((message) => message.timestamp))
    : parseScaleTime(thread.updated_at);

  return {
    conversationId: thread.id,
    agentId: options.agentId,
    userId: (options.resolveUserId ?? defaultUserId)(thread) || undefined,
    deviceId: options.resolveDeviceId?.(thread) || undefined,
    context,
    messages,
    scores: options.scoresOf?.(history),
    endedAt,
  };
}

const redact = redactAgentContent;

/** Replace these before the first run. The sync refuses to start while they are still the defaults. */
const MAPPING: ScaleMappingOptions = {
  agentId: 'TODO-confirmed-agent-id',
  applicationVariantId: process.env.SCALE_APPLICATION_VARIANT_ID ?? '',
  userTextOf: () => {
    throw new Error('Confirm the input key for the user message in Phase 2, then replace userTextOf.');
  },
  replyTextOf: () => {
    throw new Error('Confirm the output key for the reply in Phase 2, then replace replyTextOf.');
  },
};

/** Fails loudly at startup, so a default mapping never turns into silently skipped threads. */
function assertMappingReady(mapping: ScaleMappingOptions): void {
  if (mapping.agentId.startsWith('TODO')) throw new Error('Set agentId in the mapping (Phase 2) before running the sync.');
  if (!mapping.applicationVariantId) throw new Error('Set SCALE_APPLICATION_VARIANT_ID or applicationVariantId.');
  if (mapping.userTextOf === MAPPING.userTextOf || mapping.replyTextOf === MAPPING.replyTextOf) {
    throw new Error('Replace userTextOf and replyTextOf with the keys confirmed in Phase 2.');
  }
}

type Outcome = 'sent' | 'no_identity' | 'empty' | 'failed';

const amplitude = () => ({
  apiKey: process.env.AMPLITUDE_API_KEY ?? '',
  /** EU data residency: https://api.eu.amplitude.com/2/httpapi */
  endpoint: process.env.AMPLITUDE_ENDPOINT || undefined,
  /** Set if your user IDs are shorter than 5 characters. */
  minIdLength: Number(process.env.AMPLITUDE_MIN_ID_LENGTH) || undefined,
});

/**
 * A 400 means this thread's payload is bad: skip the thread and move on. Anything else (an outage, a 401 for a
 * wrong or revoked key, a 403) stops the run without advancing the watermark, so nothing is dropped silently.
 */
const isPermanent = (error: unknown) =>
  /Amplitude HTTP API returned 400\b/.test(error instanceof Error ? error.message : '');

async function forward(history: ScaleThreadHistory, mapping: ScaleMappingOptions): Promise<Outcome> {
  let events: AgentEvent[];
  try {
    const conversation = normalizeScaleThread(history, mapping);
    if (!conversation.userId && !conversation.deviceId) return 'no_identity';
    events = toAgentEvents(conversation, { redact, source: 'scale' });
  } catch (error) {
    console.error(`Thread ${history.thread?.id} could not be mapped:`, error);
    return 'failed';
  }
  if (events.length === 0) return 'empty';
  if (process.env.AMPLITUDE_DRY_RUN) {
    console.log(JSON.stringify(events, null, 2));
    return 'sent';
  }
  try {
    await send(events, amplitude());
  } catch (error) {
    if (!isPermanent(error)) throw error;
    console.error(`Thread ${history.thread.id} was rejected by Amplitude:`, error);
    return 'failed';
  }
  return 'sent';
}

/**
 * Forwards threads last updated after `watermark` (epoch seconds) and older than the settle
 * window. Returns the next watermark: the latest `updated_at` among the threads it handled.
 * A dry run returns `watermark` unchanged, so persisting it skips nothing. An outage throws
 * before the return, so the persisted watermark stays where it was and the next run retries.
 */
export async function syncScale(watermark: number, mapping: ScaleMappingOptions = MAPPING): Promise<number> {
  const dryRun = Boolean(process.env.AMPLITUDE_DRY_RUN);
  if (!dryRun && !process.env.AMPLITUDE_API_KEY) {
    throw new Error('Set AMPLITUDE_API_KEY, or AMPLITUDE_DRY_RUN=1 to print events instead.');
  }
  const apiKey = process.env.SCALE_API_KEY;
  if (!apiKey) throw new Error('Set SCALE_API_KEY.');
  assertMappingReady(mapping);

  const cutoff = Math.floor(Date.now() / 1000) - SETTLE_SECONDS;
  const due = (await listScaleThreads(apiKey, mapping.applicationVariantId))
    .map((thread) => ({ thread, updated: Math.floor(parseScaleTime(thread.updated_at) / 1000) }))
    .filter(({ updated }) => updated >= watermark - OVERLAP_SECONDS && updated <= cutoff)
    .sort((a, b) => a.updated - b.updated);

  const fetchByAccount = process.env.SCALE_FETCH_BY_ACCOUNT === 'true';
  const counts = { sent: 0, no_identity: 0, empty: 0, failed: 0 };
  let next = watermark;
  for (const { thread, updated } of due) {
    let history: ScaleThreadHistory;
    try {
      history = await getScaleHistory(apiKey, thread.id, fetchByAccount);
    } catch (error) {
      // A thread Scale can no longer return is skipped. Any other error stops the run.
      if (!(error instanceof ScaleHttpError && error.status === 404)) throw error;
      console.error(`Thread ${thread.id} could not be retrieved:`, error);
      counts.failed += 1;
      next = Math.max(next, updated);
      continue;
    }
    counts[await forward(history, mapping)] += 1;
    next = Math.max(next, updated);
  }
  if (counts.no_identity || counts.empty || counts.failed) {
    console.warn(
      `Skipped ${counts.no_identity} threads without a user ID, ${counts.empty} with no messages to send, and ${counts.failed} that failed (logged above)`,
    );
  }
  return dryRun ? watermark : next;
}
```

### Privacy

On the HTTP path you own redaction, and it must run before sending. Amplitude does not scrub content after it arrives. Patterns and the metadata-only and callback choices are in [privacy.md](./privacy.md); this guide passes [redact-pii.mjs](./redact-pii.mjs) as `redact`. Content travels in four places; gate all of them, not just message text:

- `$llm_message.text` on User Message and AI Response
- `[Agent] Tool Input` and `[Agent] Tool Output` on Tool Call
- `[Agent] Comment` on Score
- `[Agent] System Prompt` on AI Response (the core never sends it)

The core's `redact` option runs on all of these. `contentMode: 'metadata_only'` sends none of them; sessions, turns, timing, CSAT, and user joins still work, but content-based quality signals will be weaker.

Keep personal data such as emails out of `[Agent] Context`; it is a filterable dimension, not a content field. That is why the adapter only copies metadata keys you list.

### HTTP API behavior

- Endpoint: `https://api2.amplitude.com/2/httpapi` (EU: `https://api.eu.amplitude.com/2/httpapi`). Batch API and S3 import accept the same events and are processed identically.
- Up to 2,000 events and 20 MB per request.
- `200` body: `{"code":200,"events_ingested":N,"payload_size_bytes":B,"server_upload_time":T}`. Receipt only.
- `400`: `error`, plus `missing_field` or `events_with_invalid_fields` naming the problem. Fix the payload; do not retry.
- `413`: too many events or too large. Split the batch.
- `429`: throttled. Back off and resend the same events; deterministic IDs make that safe.
- User and device IDs must be at least 5 characters unless you pass `minIdLength`.
- Re-sending a conversation never duplicates it in Agent Analytics. Amplitude's event-level `insert_id` dedupe covers 7 days, so avoid re-sending conversations older than that, or raw-event charts may count them twice.

### Backfill

Historical `time` values are kept as sent, with no age limit. For a backfill, start with a watermark at the earliest date wanted; the job picks up threads updated from that point. Each conversation is forwarded whole, in order, with Session End last. Do not trickle old turns in over time: a session closes after 30 idle minutes or 24 hours, a Session End that arrives after an automatic close is ignored, and events that arrive after close are stored but never reach enrichment.

### Troubleshooting

| Symptom | Cause |
|---|---|
| Nothing appears, despite `200` | Missing `[Agent] Agent ID`; `agentId` still starts with `TODO` (the job refuses to start in that case) |
| User shows as `unknown`, or threads are skipped as "without a user ID" | The thread creator is a `service_account`, or `resolveUserId` returns nothing; set `resolveDeviceId` only if you accept unjoined sessions |
| Whole session shows as one turn | `[Agent] Trace ID` missing or reused across exchanges |
| One exchange split into several turns | A new Trace ID per event instead of per exchange |
| Messages out of order | `[Agent] Turn ID` missing, repeated, or not increasing per message |
| Session end filed under the first turn | Session End missing the final Trace ID |
| Duplicate messages after a retry or re-import | Message ID, Invocation ID, or `insert_id` missing or regenerated per send |
| Everything landed at import time | No top-level `time` |
| Messages show no text, or replies are empty | `userTextOf` or `replyTextOf` returns nothing for the real keys; check them against a real `entry` (Phase 2) |
| Filters missing a dimension | The key is not in `contextMetadataKeys`, or its value is an object or array in `thread_metadata` (only strings, numbers, and booleans are copied) |
| Thread missing from a run | It was updated less than 2 hours ago; the settle window holds it until the next run |
| Late messages missing from signals | The thread got new messages after an earlier run had already sent its Session End; those turns arrive after the session closed and do not reach enrichment (see Backfill) |
| Run stops with `Scale returned 401` or `403` | Wrong key, or the key cannot read this application; check the header and `SCALE_APPLICATION_VARIANT_ID` (Phase 1) |
| Run stops with `Scale thread list was not an array` | The threads endpoint returned something other than a list; check the response shape before forwarding (Phase 2) |
| Thread logged as `Scale returned 404` | Scale no longer returns the thread; the run counts it as failed and moves on |
| Thread logged as rejected by Amplitude (`400`) | That thread's payload is invalid; it is counted as failed and skipped. Read the `events_with_invalid_fields` detail in the log |
| Run stops with `Amplitude HTTP API returned 401` or `403` | The Amplitude key is wrong or lacks access; fix the key and re-run, since the watermark did not move |
| A thread logged as `could not be mapped` | Usually a timestamp `parseScaleTime` cannot read; the run skips it and continues |
| `Replace userTextOf and replyTextOf` at startup | The mapping still uses the defaults (Phase 2) |
| `Set AMPLITUDE_API_KEY` | No Amplitude key and no `AMPLITUDE_DRY_RUN`; the sync refuses to run rather than drop events |
| Times off by hours | Scale timestamps are not UTC for your deployment; adjust `parseScaleTime` |
| `400` about ID length | User or device ID shorter than 5 characters; set `AMPLITUDE_MIN_ID_LENGTH` |
| A changed rating never updates | The score's `insert_id` is fixed per thread, so a re-sent rating is deduplicated |

### More

- [Send agent events without the AI SDK](https://amplitude.com/docs/amplitude-ai/agent-analytics/setup) (Amplitude docs)
- [Agent Analytics taxonomy](https://amplitude.com/docs/amplitude-ai/agent-analytics/taxonomy)
- Scale's [threads reference](https://docs.gp.scale.com/reference/v4/applications/list-application-threads) and [messages reference](https://docs.gp.scale.com/reference/v4/chatthreads/get-thread-messages) (the primary sources for this guide)
- [Other supported platforms](./README.md)
