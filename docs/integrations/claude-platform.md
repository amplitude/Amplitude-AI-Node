# Claude Platform + Amplitude Agent Analytics

**The Claude API can send OpenTelemetry traces of your Messages API requests and Claude Managed Agents sessions straight from Anthropic to Amplitude. Add Amplitude as a Custom destination in the Claude Console. No code runs in the agent, and no Amplitude SDK is required.**

Last verified: pending live capture. Pinned to the Claude API OpenTelemetry beta (`telemetry-destinations-2026-08-11`), whose spans follow the GenAI semantic conventions at commit `e57c543b`. This is an Amplitude-authored guide; Claude is a trademark of Anthropic, which does not endorse it. Corrections are welcome as a pull request.

**Provenance.** Console fields, delivery rules, span names, and attributes come from Anthropic's [Set up OpenTelemetry with the Claude API](https://platform.claude.com/docs/en/manage-claude/opentelemetry/api), [Anthropic SDK](https://platform.claude.com/docs/en/manage-claude/opentelemetry/sdk), and [span reference](https://platform.claude.com/docs/en/api/opentelemetry/spans) pages, read on 2026-12-07. How Amplitude maps the spans comes from the OTLP receiver's source. The `baggage` snippets were run against a local server with `anthropic` 2.18.0 (Python) and `@anthropic-ai/sdk` 1.18.0 (TypeScript). No span from a live destination has been checked in Amplitude yet; Live Events confirms it.

Amplitude turns the API's spans into `[Agent] User Message`, `[Agent] Tool Call`, and `[Agent] AI Response` events for your end users, next to their product events. OpenTelemetry export is a beta Anthropic feature, and Anthropic says span names and attributes can change during the beta.

| Claude product | Session in Amplitude | User | Fidelity |
|---|---|---|---|
| Claude Managed Agents | The Managed Agents session (`anthropic.session.id`) | `baggage: user.id=<id>` on the request that starts each turn | Turns, tool calls, model and token counts per model request |
| Messages API | One session per request. The API's spans carry no conversation id | `baggage: user.id=<id>` on each request | One turn per request. For whole conversations, see [When you control the call site](#when-you-control-the-call-site) |

## Add the destination

You need the admin role in the Claude Console organization. Anthropic accepts OTLP over HTTP with protobuf at an HTTPS URL, and so does Amplitude.

1. In the Console, open [Settings > OpenTelemetry](https://platform.claude.com/settings/opentelemetry) and click **Add destination**.
2. Fill in the destination:

| Field | Value |
|---|---|
| **Provider** | **Custom** |
| **Name** | Optional, for example `Amplitude Agent Analytics` |
| **OTLP endpoint URL** | `https://api.amplitude.com/otlp`. EU data residency: `https://api.eu.amplitude.com/otlp`. Don't add `/v1/traces`: the API appends it |
| **Request headers** | `Authorization` = `Bearer <project API key>`, with a space after `Bearer`. The Console doesn't show the value again after you save |
| **Content mode** | **Full content** to get message text and tool arguments. **Metadata only** sends identifiers, timing, token counts, and tool names. See [Privacy](#privacy) |
| **Workspaces** | The workspaces whose spans go to Amplitude: **All**, **Selected**, or **All except**. See [Send each request one way](#send-each-request-one-way) |
| **OTLP traces endpoint URL** (Advanced) | Leave empty |
| **Maximum content size in MB** (Advanced) | Leave the default. See [Privacy](#privacy) |

3. Click **Add destination**.

The same destination can be created with the Admin API:

```bash
curl --fail-with-body -sS "https://api.anthropic.com/v1/organizations/telemetry_destinations" \
  -H "x-api-key: $ANTHROPIC_ADMIN_API_KEY" \
  -H "anthropic-version: 2026-10-21" \
  -H "anthropic-beta: telemetry-destinations-2026-08-11" \
  -H "content-type: application/json" \
  -d '{
    "endpoint_url": "https://api.amplitude.com/otlp",
    "headers": {"authorization": "Bearer '"$AMPLITUDE_AI_API_KEY"'"},
    "traces": {"content_mode": "content"},
    "workspaces": {"type": "all"}
  }'
```

`ANTHROPIC_ADMIN_API_KEY` holds an Admin API key, and `AMPLITUDE_AI_API_KEY` the Amplitude project API key. `content_mode` is `content` (Full content) or `metadata_only`. On Claude Platform on AWS, sign in to the Console through the AWS Console, or send the Admin API request to your Region's endpoint as Anthropic's guide describes.

### Don't verify with Test

**Test** in the destination's **More actions** menu sends one `anthropic.test` span. Amplitude answers it with `200` and drops it, so the Console reports the delivery and Live Events shows nothing. To verify, send a real request in a workspace the destination covers (see [Verify in Live Events](#verify-in-live-events)), then check that the **Delivery** column on the OpenTelemetry settings page shows **Healthy**.

If it shows **Failing**, hover over it. A `401` or `403` is a wrong `Authorization` value. A `404` is a wrong path, usually `/v1/traces` added to the endpoint URL. A destination that fails for 24 hours is disabled; fix it, then click **Enable**.

## Identify your end users

The API copies a `user.id` entry from the request's W3C `baggage` header onto the request's span and every span under it, including the Managed Agents turns that the request starts. Amplitude uses it as the user id. Without it, events are stored under the user `unknown`.

Send the id that product analytics already uses. Use an opaque id: the API drops any `user.id` that contains an email address. Percent-encode the value.

Python, with the `anthropic` SDK:

```python
from urllib.parse import quote

user_baggage = {"baggage": f"user.id={quote(user_id, safe='')}"}

client.messages.create(
    model="claude-sonnet-5-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Where is order A1?"}],
    extra_headers=user_baggage,
)

client.beta.sessions.events.send(
    session_id,
    events=[{"type": "user.message", "content": [{"type": "text", "text": "Where is order A1?"}]}],
    extra_headers=user_baggage,
)
```

TypeScript, with `@anthropic-ai/sdk`:

```typescript
const userBaggage = { headers: { baggage: `user.id=${encodeURIComponent(userId)}` } };

await client.messages.create(
  { model: 'claude-sonnet-5-5', max_tokens: 1024, messages: [{ role: 'user', content: 'Where is order A1?' }] },
  userBaggage,
);

await client.beta.sessions.events.send(
  sessionId,
  { events: [{ type: 'user.message', content: [{ type: 'text', text: 'Where is order A1?' }] }] },
  userBaggage,
);
```

If the app already uses OpenTelemetry, setting `user.id` as OpenTelemetry baggage (`baggage.set_baggage("user.id", user_id)` in Python, `propagation.setBaggage(...)` in TypeScript) works too: the Anthropic SDK sends the current baggage with each request through the app's propagator. Python's default propagator includes baggage. In Node, register a `CompositePropagator` with `W3CBaggagePropagator`. Use one of the two ways, not both.

On Managed Agents, send the header on `sessions.create` when it has `initial_events`, on every `sessions.events.send`, and on a `sessions.update` that resumes a turn. A turn that starts without a request, for example after a workflow run ends, has no `user.id`.

## Sessions

**Managed Agents.** Amplitude uses `anthropic.session.id` as `[Agent] Session ID` for these spans, so one Managed Agents session is one Amplitude session across all of its threads and traces. When a span's `gen_ai.conversation.id` (the session thread) differs from the session id, Amplitude keeps it on the event as `gen_ai.conversation.id`. Each `anthropic.session.turn` span carries the Anthropic agent's id in `gen_ai.agent.id`, which becomes `[Agent] Agent ID`. Model-request and tool spans carry no agent id.

**Messages API.** The API's spans for a Messages API request have no session or conversation id, and the API copies only `user.id` from baggage. Amplitude falls back to the trace id, so each request is its own single-turn session. Messages API spans also carry no agent id, so Amplitude uses the resource `service.name`, `claude-platform`, as `[Agent] Agent ID`. Managed Agents model request and tool spans carry no `gen_ai.agent.id` and can arrive before their turn, so Amplitude gives them `project-<project ID>`. The session's agent becomes the turn's `gen_ai.agent.id` once the turn arrives; those events keep the placeholder as their own `[Agent] Agent ID`.

## What arrives in Amplitude

| Span | Amplitude event |
|---|---|
| `anthropic.messages.create` (Messages API, `chat`) | `[Agent] AI Response` with the model, both token counts, and the stop reason, plus an `[Agent] User Message` for each new user-role message |
| `anthropic.model_request` under a Messages API request | `[Agent] Span`, without token counts; the parent request holds them |
| `anthropic.session.turn` with message text (Full content) | `[Agent] User Message` for the turn's new input and `[Agent] AI Response` for its output, without token counts |
| `anthropic.session.turn` without message text (Metadata only) | `[Agent] Span` |
| `anthropic.model_request` in a Managed Agents session (`chat`) | `[Agent] Span` with the model and both token counts, the only usage record for the turn |
| `anthropic.tool_use <tool>`, `anthropic.mcp_tool_use <tool>` (`execute_tool`) | `[Agent] Tool Call` with `gen_ai.tool.name`, the arguments, and the result from `anthropic.tool_result.content` |
| `anthropic.test` | Dropped |
| Other `anthropic.*` spans: Sessions API requests, compactions, outcome evaluations | `[Agent] Span` |

Message text is a JSON string of `{role, parts: [{type, content}]}`. On a Messages API request, `gen_ai.input.messages` is the whole conversation so far. Amplitude emits a User Message only for user-role parts after the last assistant message.

The API emits no tool span for a custom tool that your application runs; that call is a `tool_call` part in the output messages. Server tools, MCP connector tools, and Managed Agents toolset tools have tool spans.

**Cost.** These spans have token counts and no cost. Amplitude records cost only from `gen_ai.usage.cost`, which the API does not write, so `[Agent] Cost USD` stays empty on this path. Chart token counts instead, or use the SDK wrapper below, which prices each call.

Delivery is at least once. Amplitude derives each event's id from the trace id and span id, so a span delivered twice is stored once.

## Send each request one way

Amplitude does not join spans from different exporters. If the same request reaches one Amplitude project twice, every turn and every token is recorded twice. That happens when:

- The Anthropic SDK's own OpenTelemetry tracing also exports to Amplitude. Its `anthropic.messages.create` span (kind `CLIENT`) and the API's span (kind `SERVER`) both become AI Responses. Send SDK spans to another backend, or don't send API spans.
- The app also wraps the Anthropic client with the Amplitude SDK (`wrap()`, `new Anthropic({ amplitude })`, `ManagedAgentTracker`, or manual tracking).

Use **Workspaces** to keep them apart: cover only the workspaces whose traffic isn't already instrumented, or choose **All except** and list the ones that are.

## When the session is ready for enrichment

`[Agent] Session End` is optional and recommended. A Console export does not send it. Amplitude closes the session with its lifecycle rules: 30 minutes without a qualifying agent event by default, and 24 hours from the session start when no per-session override is set. The first close is the one that counts. Enrichment, including the Session Record and content-based signals, runs once after that close. The record typically arrives 15–20 minutes after the ingestion batch processes the close, and can take longer during a backlog. Events that arrive after the close are stored and do not recompute that record.

When you know the unit of work is finished, you can also send one `[Agent] Session End` over the HTTP API. Use the same session id as `[Agent] Session ID`: the Managed Agents session id. A pure Console export uses the server defaults. The OpenTelemetry translator does not read an idle-timeout attribute from a span. To change the idle window, send the HTTP `[Agent] Context` key `idle_timeout_minutes`, or set `[Agent] Session Idle Timeout Minutes` on the Session End event. The values and the tradeoffs are in [How sessions close](https://amplitude.com/docs/amplitude-ai/agent-analytics/sessions#how-sessions-close).

## Privacy

With **Full content**, Anthropic sends prompts, system prompts, replies, tool arguments, and tool results on span attributes. That is Anthropic content capture. It is not Amplitude scrubbing, and nothing in your infrastructure sees the spans before Amplitude does. If message text must not leave Anthropic, use **Metadata only**: the session, user, agent, model, token counts, and tool names still arrive, and message text and tool arguments do not. Organizations with a HIPAA, FERPA, or K-12 data-handling restriction with Anthropic export metadata only whatever the content mode.

With Full content, the API shortens each span's content to the destination's maximum (0.75 MB by default) and sets `anthropic.content.truncated` to `true`. Amplitude caps each export request after decompression and answers `413` above it, so don't raise the maximum.

After delivery, the data is held by Amplitude under your Amplitude project's retention and access controls. See [privacy.md](./privacy.md) for the paths that scrub before export.

## Example spans

One Managed Agents turn with its model request and a tool use, as the API sends them with Full content. All three carry the same session and user. This fixture has no project API key. Its ids and timestamps are illustrative; use current timestamps for a live ingestion check.

### Example: one turn, one model request, and one tool use

```json
{
  "resourceSpans": [
    {
      "resource": {
        "attributes": [
          { "key": "service.name", "value": { "stringValue": "claude-platform" } }
        ]
      },
      "scopeSpans": [
        {
          "scope": { "name": "com.anthropic.claude-platform" },
          "spans": [
            {
              "name": "anthropic.session.turn",
              "kind": 1,
              "traceId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "spanId": "aaaaaaaaaaaaaaaa",
              "startTimeUnixNano": "1791972000000000000",
              "endTimeUnixNano": "1791972006000000000",
              "attributes": [
                { "key": "gen_ai.provider.name", "value": { "stringValue": "anthropic" } },
                { "key": "gen_ai.operation.name", "value": { "stringValue": "invoke_agent" } },
                { "key": "anthropic.session.id", "value": { "stringValue": "session_1" } },
                { "key": "gen_ai.conversation.id", "value": { "stringValue": "thread_1" } },
                { "key": "user.id", "value": { "stringValue": "user_12345" } },
                { "key": "gen_ai.agent.id", "value": { "stringValue": "agent_1" } },
                { "key": "gen_ai.agent.name", "value": { "stringValue": "Order support" } },
                { "key": "gen_ai.request.model", "value": { "stringValue": "claude-sonnet-5-5" } },
                { "key": "anthropic.session.turn.stop_reason", "value": { "stringValue": "end_turn" } },
                {
                  "key": "gen_ai.input.messages",
                  "value": {
                    "stringValue": "[{\"role\":\"user\",\"parts\":[{\"type\":\"text\",\"content\":\"Where is order A1?\"}]}]"
                  }
                },
                {
                  "key": "gen_ai.output.messages",
                  "value": {
                    "stringValue": "[{\"role\":\"assistant\",\"parts\":[{\"type\":\"tool_call\",\"id\":\"event_1\",\"name\":\"lookup_order\",\"arguments\":{\"order_id\":\"A1\"}},{\"type\":\"text\",\"content\":\"It arrives Thursday.\"}]}]"
                  }
                }
              ]
            },
            {
              "name": "anthropic.model_request",
              "kind": 1,
              "traceId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "spanId": "bbbbbbbbbbbbbbbb",
              "parentSpanId": "aaaaaaaaaaaaaaaa",
              "startTimeUnixNano": "1791972000100000000",
              "endTimeUnixNano": "1791972002000000000",
              "attributes": [
                { "key": "gen_ai.provider.name", "value": { "stringValue": "anthropic" } },
                { "key": "gen_ai.operation.name", "value": { "stringValue": "chat" } },
                { "key": "anthropic.session.id", "value": { "stringValue": "session_1" } },
                { "key": "gen_ai.conversation.id", "value": { "stringValue": "thread_1" } },
                { "key": "user.id", "value": { "stringValue": "user_12345" } },
                { "key": "gen_ai.request.model", "value": { "stringValue": "claude-sonnet-5-5" } },
                { "key": "gen_ai.usage.input_tokens", "value": { "intValue": "20" } },
                { "key": "gen_ai.usage.output_tokens", "value": { "intValue": "8" } }
              ]
            },
            {
              "name": "anthropic.tool_use lookup_order",
              "kind": 1,
              "traceId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "spanId": "cccccccccccccccc",
              "parentSpanId": "aaaaaaaaaaaaaaaa",
              "startTimeUnixNano": "1791972002100000000",
              "endTimeUnixNano": "1791972003000000000",
              "attributes": [
                { "key": "gen_ai.provider.name", "value": { "stringValue": "anthropic" } },
                { "key": "gen_ai.operation.name", "value": { "stringValue": "execute_tool" } },
                { "key": "anthropic.session.id", "value": { "stringValue": "session_1" } },
                { "key": "gen_ai.conversation.id", "value": { "stringValue": "thread_1" } },
                { "key": "user.id", "value": { "stringValue": "user_12345" } },
                { "key": "gen_ai.tool.name", "value": { "stringValue": "lookup_order" } },
                { "key": "gen_ai.tool.call.id", "value": { "stringValue": "event_1" } },
                {
                  "key": "gen_ai.tool.call.arguments",
                  "value": { "stringValue": "{\"order_id\":\"A1\"}" }
                },
                {
                  "key": "anthropic.tool_result.content",
                  "value": { "stringValue": "[{\"type\":\"text\",\"text\":\"{\\\"status\\\":\\\"shipped\\\"}\"}]" }
                }
              ]
            }
          ]
        }
      ]
    }
  ]
}
```

In Amplitude this is one User Message ("Where is order A1?") and one AI Response ("It arrives Thursday.") from the turn, an `[Agent] Span` with 20 input and 8 output tokens from the model request, and one Tool Call, all with `[Agent] Session ID` `session_1` and user `user_12345`.

## Part 2: Coding agent procedure

1. Ask the person for the Amplitude project API key, the region (US or EU), the content mode, and which Claude Console workspaces to cover. Adding the destination needs a Console admin; you can draft the Admin API request above for them.
2. Find every place the app calls the Claude API. Add `baggage: user.id=<id>` to each Messages API request and to each Managed Agents `sessions.create` with `initial_events`, `sessions.events.send`, and resuming `sessions.update`, using the product-analytics user id, percent-encoded.
3. Check that those requests aren't already recorded in Amplitude through `wrap()`, `new Anthropic({ amplitude })`, `ManagedAgentTracker`, manual tracking, or Anthropic SDK spans exported to Amplitude. If some are, exclude their workspaces from the destination or remove the other path.
4. Have the admin add the destination: endpoint `https://api.amplitude.com/otlp` (EU `https://api.eu.amplitude.com/otlp`), no `/v1/traces`, header `Authorization: Bearer <project API key>`.
5. Send a real request with the baggage header in a covered workspace, not **Test**, and confirm the checklist below.

## Verify in Live Events

Send a real request in a workspace the destination covers, with the `baggage` header. For Managed Agents, send two user messages to the same session. The Console playground sends real requests too, but without your baggage header, so its events are under `unknown`.

In Live Events, within a few minutes:

- Managed Agents: Session ID is the Managed Agents session id, the same on both turns. Messages API: each request has its own Session ID.
- User ID is the product-analytics user, not `unknown`.
- Managed Agents: Agent ID is the Anthropic agent id on the turn's User Message and AI Response. Messages API: Agent ID is `claude-platform`.
- With Full content, the turn shows User Message and AI Response text, and a tool use shows a Tool Call name and arguments. With Metadata only, the turn is an `[Agent] Span`, and the model, token counts, and tool name still arrive.
- Token counts are on the AI Response for a Messages API request, and on the model request's `[Agent] Span` for a Managed Agents turn.
- Nothing appears twice. A doubled AI Response means the request is also exported another way.

The **Delivery** column on the Console's OpenTelemetry settings page shows **Healthy**.

## When you control the call site

For Messages API requests your code sends, the SDK wrapper records whole conversations, users, and cost in process. Node: `wrap(new Anthropic(), ai)` or `new Anthropic({ amplitude: ai })` from `@amplitude/ai`, inside `ai.agent('order-support').session({ sessionId, userId }).run(...)`. Python: `wrap(anthropic.Anthropic(), amplitude=ai)` from `amplitude_ai`, inside `ai.agent("order-support", user_id=user_id).session(session_id=conversation_id)`. Every turn of a conversation then shares one session, and each AI Response has a cost.

For Managed Agents, the model loop runs at Anthropic, so the wrapper sees nothing. The SDK path is manual tracking from the session's events ("Step 3f" in [amplitude-ai.md](../../amplitude-ai.md)), and `events.list()` has no token counts. The Console export above has token counts for each model request, so it is the better path for Managed Agents.

Choose one path for each request. Don't export the same requests through both. See [Send each request one way](#send-each-request-one-way).
