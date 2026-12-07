# Google Gen AI SDK + Amplitude Agent Analytics

**The OpenTelemetry instrumentor for the Python Google Gen AI SDK, `opentelemetry-instrumentation-google-genai`, emits OpenTelemetry GenAI spans for Gemini Developer API and Vertex AI calls. Point the exporter at Amplitude. No Amplitude SDK is required in the agent process.**

Last verified: 2026-12-07, against `opentelemetry-instrumentation-google-genai==1.3b0` with `google-genai==2.34.0`. The capture ran this page's setup against a local stand-in for the Gemini and Vertex AI REST APIs, exported OTLP/HTTP protobuf, and ran the spans through Amplitude's OTLP translator.

**Provenance.** Environment variables, span names, and attribute names come from the source of `opentelemetry-instrumentation-google-genai` 1.3b0 and `opentelemetry-util-genai` 1.3b0, and from that capture: `models.generate_content` with and without automatic function calling, a two-turn chat with a tool, Vertex AI, and `NO_CONTENT`.

Amplitude reads the span attributes below and turns one conversation into `[Agent] User Message`, `[Agent] Tool Call`, and `[Agent] AI Response` events joined to the same session and user as the rest of product analytics. Scrub content before it leaves your infrastructure. See [privacy.md](./privacy.md). Amplitude does not scrub after receipt.

This is the OpenTelemetry instrumentor. The OpenInference instrumentor for the same SDK, `openinference-instrumentation-google-genai`, is in [openinference.md](./openinference.md). Pick one. Google ADK agents follow [google-adk.md](./google-adk.md).

## Install

```bash
pip install 'google-genai==2.34.0' 'opentelemetry-instrumentation-google-genai==1.3b0' opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
```

`opentelemetry-instrumentation-google-genai` 1.3b0 instruments `google-genai>=1.32.0,<3`. With `google-genai` 3.x installed it logs that nothing can be instrumented and emits no spans. Keep `google-genai` below 3 until the instrumentor supports it.

## Export to Amplitude

```bash
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://api.amplitude.com/otlp/v1/traces
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20<project API key>"
OTEL_SERVICE_NAME=order-support
OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental
OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY
```

EU data residency: `https://api.eu.amplitude.com/otlp/v1/traces`.

`%20` is the space inside the header value (`Bearer <key>`). Leave `Authorization=` as written. Do not percent-encode the header name or the `=`.

gRPC is not accepted. Use HTTP with protobuf. Amplitude also accepts OTLP/HTTP JSON. Amplitude reads message content from span attributes, not from span events, and the Amplitude logs endpoint drops this instrumentor's `gen_ai.client.inference.operation.details` log event.

`OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental` selects the current GenAI conventions (`gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.provider.name`). Version 1.3b0 emits them whether or not the variable is set, and the capture was the same both ways. Keep it set so an older release does not fall back to the legacy attributes.

`SPAN_ONLY` puts prompts and replies on span attributes. `EVENT_ONLY` puts them on that log event, which Amplitude drops. `SPAN_AND_EVENT` writes them to both. The default, `NO_CONTENT`, sends no message text. With `NO_CONTENT`, this capture kept the session, user, agent, model, both token counts, and the tool name. The message text, the tool arguments, and the tool result were absent.

## Identity on every span

The instrumentor does not write `user.id`. It writes `gen_ai.conversation.id` only from an id that an enclosing GenAI invocation puts on the OpenTelemetry context, and plain `client.models.generate_content` calls have none. A span processor sets `gen_ai.conversation.id`, `user.id`, and `gen_ai.agent.id` on every span, including the tool span, before the span is exported.

```python
import contextvars
import os

os.environ["OTEL_SEMCONV_STABILITY_OPT_IN"] = "gen_ai_latest_experimental"
os.environ["OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT"] = "SPAN_ONLY"

from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import SpanProcessor, TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

conversation_id = contextvars.ContextVar("conversation_id", default=None)
user_id = contextvars.ContextVar("user_id", default=None)

class IdentityProcessor(SpanProcessor):
    def on_start(self, span, parent_context=None):
        if not span.is_recording():
            return
        span.set_attribute("gen_ai.agent.id", "order-support")
        if conversation_id.get():
            span.set_attribute("gen_ai.conversation.id", conversation_id.get())
        if user_id.get():
            span.set_attribute("user.id", user_id.get())

    def on_end(self, span):
        return None

    def shutdown(self):
        return None

    def force_flush(self, timeout_millis=30000):
        return True

provider = TracerProvider(resource=Resource.create({"service.name": "order-support"}))
provider.add_span_processor(IdentityProcessor())
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
trace.set_tracer_provider(provider)

from opentelemetry.instrumentation.google_genai import GoogleGenAiSdkInstrumentor

GoogleGenAiSdkInstrumentor().instrument()
```

The class is `GoogleGenAiSdkInstrumentor`. `GoogleGenAIInstrumentor` is the OpenInference class. Register the tracer provider and call `instrument()` before the first `generate_content` call.

The request handler sets both context variables before the model call, and keeps one conversation id for the whole conversation:

```python
from google import genai

def lookup_order(order_id: str) -> str:
    """Look up an order's delivery date."""
    return "Thursday"

client = genai.Client()

conversation_id.set("conv_1")
user_id.set("user_12345")
client.models.generate_content(
    model="gemini-2.5-flash",
    contents="Where is order A1?",
    config={"tools": [lookup_order]},
)
```

| Attribute | Required value |
|---|---|
| `gen_ai.conversation.id` | Your conversation, thread, or ticket id. The same value on every turn. A missing conversation id makes each trace its own session. |
| `user.id` | The user id product analytics already uses. A missing user is stored as `unknown`. |
| `gen_ai.agent.id` | A stable name for this agent. `gen_ai.agent.name` is not read. |

`OTEL_SERVICE_NAME` is the agent id Amplitude uses when a span has no `gen_ai.agent.id`.

## What the instrumentor produces

| Call | Span name | `gen_ai.operation.name` | What this capture showed |
|---|---|---|---|
| `models.generate_content`, `models.generate_content_stream` | `generate_content <model>` | `generate_content` | Model, both token counts, `gen_ai.input.messages`, `gen_ai.output.messages`, finish reason |
| A Python function passed in `tools` to `models.generate_content`, run by automatic function calling | `execute_tool <name>` | `execute_tool` | `gen_ai.tool.name`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`, `gen_ai.tool.description` |
| `chats.send_message` | `generate_content <model>`, one per model request | `generate_content` | One span for the function-call request and one for the final reply. No `execute_tool` span |

With `models.generate_content`, one `generate_content` span covers the automatic function calling loop: its input is the user message and its output is the final reply. The function it runs is a child `execute_tool` span, which becomes `[Agent] Tool Call`.

With `chats.send_message`, the instrumentor does not wrap the function, so no `[Agent] Tool Call` is recorded. Each model request is its own span: the model's function call is a `tool_call` part in the first span's `gen_ai.output.messages`, and that `[Agent] AI Response` has no text. The same applies to a function that your code runs itself, declared with `types.FunctionDeclaration`.

`google-genai` logs that automatic function calling through `models.generate_content` is not recommended and points to `chats.send_message`. Only the `models.generate_content` path produces a tool span with 1.3b0. Pick the path by which one your agent needs, and expect no `[Agent] Tool Call` events on the chat path.

`gen_ai.provider.name` is `gemini` for the Gemini Developer API and `vertex_ai` when the client uses Vertex AI (`vertexai=True` or `GOOGLE_GENAI_USE_VERTEXAI`).

When a request carries earlier turns, from `chats.send_message` or from history in `contents`, `gen_ai.input.messages` holds the first user message, the first reply, and the new user message. Amplitude emits a User Message only for user-role parts after the last assistant message, so the first question is not recorded again.

## What arrives in Amplitude

| Span | `gen_ai.operation.name` | Amplitude event |
|---|---|---|
| Model call | `generate_content` | `[Agent] AI Response`, plus an `[Agent] User Message` for each new user-role message |
| Tool | `execute_tool` | `[Agent] Tool Call` |

Message text is a JSON string of `{role, parts: [{type, content}]}`. Tool output is `[Agent] Tool Output`, not a chat message.

Model and both token counts come from `gen_ai.response.model` or `gen_ai.request.model`, `gen_ai.usage.input_tokens`, and `gen_ai.usage.output_tokens`. Cost is recorded only when the span includes `gen_ai.usage.cost`. The instrumentor does not write that attribute.

## When the session is ready for enrichment

`[Agent] Session End` is optional and recommended. A native OpenTelemetry export does not send it. Amplitude closes the session with its lifecycle rules: 30 minutes without a qualifying agent event by default, and 24 hours from the session start when no per-session override is set. The first close is the one that counts. Enrichment, including the Session Record and content-based signals, runs once after that close. The record typically arrives 15–20 minutes after the ingestion batch processes the close, and can take longer during a backlog. Events that arrive after the close are stored and do not recompute that record.

When you know the unit of work is finished, you can also send one `[Agent] Session End` over the HTTP API. Use the same session id as `[Agent] Session ID`. A pure OpenTelemetry export uses the server defaults. The OpenTelemetry translator does not read an idle-timeout attribute from a span. To change the idle window, send the HTTP `[Agent] Context` key `idle_timeout_minutes`, or set `[Agent] Session Idle Timeout Minutes` on the Session End event. The values and the tradeoffs are in [How sessions close](https://amplitude.com/docs/amplitude-ai/agent-analytics/sessions#how-sessions-close).

## Privacy

With `SPAN_ONLY`, the instrumentor writes prompt and reply text, tool arguments, and tool results on span attributes. That is instrumentor content capture. It is not Amplitude scrubbing.

Scrub content before export reaches Amplitude. See [privacy.md](./privacy.md).

## Example spans

One model span and one tool span from a single turn, in the shape this capture produced. Both carry the same session, user, and agent. This fixture has no project API key. Its timestamps are illustrative; use current timestamps for a live ingestion check.

### Example: one model span and one tool span

```json
{
  "resourceSpans": [
    {
      "resource": {
        "attributes": [
          { "key": "service.name", "value": { "stringValue": "order-support" } }
        ]
      },
      "scopeSpans": [
        {
          "scope": { "name": "opentelemetry.instrumentation.google_genai", "version": "1.3b0" },
          "spans": [
            {
              "name": "generate_content gemini-2.5-flash",
              "traceId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "spanId": "aaaaaaaaaaaaaaaa",
              "startTimeUnixNano": "1791972000000000000",
              "endTimeUnixNano": "1791972002000000000",
              "attributes": [
                { "key": "gen_ai.conversation.id", "value": { "stringValue": "conv_1" } },
                { "key": "user.id", "value": { "stringValue": "user_12345" } },
                { "key": "gen_ai.agent.id", "value": { "stringValue": "order-support" } },
                { "key": "gen_ai.operation.name", "value": { "stringValue": "generate_content" } },
                { "key": "gen_ai.provider.name", "value": { "stringValue": "gemini" } },
                { "key": "gen_ai.request.model", "value": { "stringValue": "gemini-2.5-flash" } },
                { "key": "gen_ai.response.model", "value": { "stringValue": "gemini-2.5-flash" } },
                { "key": "gen_ai.usage.input_tokens", "value": { "intValue": "20" } },
                { "key": "gen_ai.usage.output_tokens", "value": { "intValue": "8" } },
                {
                  "key": "gen_ai.input.messages",
                  "value": {
                    "stringValue": "[{\"role\":\"user\",\"parts\":[{\"content\":\"Where is order A1?\",\"type\":\"text\"}],\"name\":null}]"
                  }
                },
                {
                  "key": "gen_ai.output.messages",
                  "value": {
                    "stringValue": "[{\"role\":\"assistant\",\"parts\":[{\"content\":\"It arrives Thursday.\",\"type\":\"text\"}],\"finish_reason\":\"stop\",\"name\":null}]"
                  }
                }
              ]
            },
            {
              "name": "execute_tool lookup_order",
              "traceId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "spanId": "bbbbbbbbbbbbbbbb",
              "parentSpanId": "aaaaaaaaaaaaaaaa",
              "startTimeUnixNano": "1791972000500000000",
              "endTimeUnixNano": "1791972001000000000",
              "attributes": [
                { "key": "gen_ai.conversation.id", "value": { "stringValue": "conv_1" } },
                { "key": "user.id", "value": { "stringValue": "user_12345" } },
                { "key": "gen_ai.agent.id", "value": { "stringValue": "order-support" } },
                { "key": "gen_ai.operation.name", "value": { "stringValue": "execute_tool" } },
                { "key": "gen_ai.tool.name", "value": { "stringValue": "lookup_order" } },
                { "key": "gen_ai.tool.description", "value": { "stringValue": "Look up an order by id." } },
                {
                  "key": "gen_ai.tool.call.arguments",
                  "value": { "stringValue": "{\"order_id\":\"A1\"}" }
                },
                {
                  "key": "gen_ai.tool.call.result",
                  "value": { "stringValue": "{\"status\":\"shipped\"}" }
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

## Part 2: Coding agent procedure

1. Pin `google-genai==2.34.0` and `opentelemetry-instrumentation-google-genai==1.3b0`. Keep `google-genai` below 3.
2. Set the environment block above. Use the project API key in `Authorization`, with `%20` between `Bearer` and the key.
3. Register the tracer provider with the identity processor, then call `GoogleGenAiSdkInstrumentor().instrument()`, before the first model call. Use `http/protobuf`.
4. Keep one conversation id for the conversation. That id is `gen_ai.conversation.id`.
5. Scrub content before export. Follow [privacy.md](./privacy.md).
6. Run two turns with the same conversation id, one of them a `models.generate_content` call whose function runs by automatic function calling, and confirm the checklist below.

## Verify in Live Events

Send two turns of one conversation, with the same `gen_ai.conversation.id`, through one Amplitude project.

In Live Events:

- Session ID is `gen_ai.conversation.id`, not a trace id.
- User ID is the product-analytics user, not `unknown`.
- Agent ID is `gen_ai.agent.id`.
- The tool turn shows User Message text, Tool Call name and arguments, and AI Response text. On the `chats.send_message` path there is no Tool Call. With `NO_CONTENT`, the session, user, agent, model, token counts, and tool name still arrive, and the message text and tool arguments do not.
- The AI Response has the model name and both token counts.
- The second turn does not duplicate the first user message.

## When you control the call site

The SDK wraps the same client in process. Python: `wrap(genai.Client(), amplitude=ai)` from `amplitude_ai` inside `ai.agent("order-support", user_id=user_id).session(session_id=conversation_id)`. This instrumentor is Python only, and OpenTelemetry publishes no Node instrumentor for `@google/genai`. Node: `wrap(new GoogleGenAI({ apiKey }), ai)` or `new GoogleGenAI({ apiKey, amplitude: ai })` from `@amplitude/ai` for `@google/genai`. The wrapper records the same turns and also computes cost from the model and token counts. Use one path for a given call, not both, or each turn is recorded twice.

If the agent process already uses the Amplitude AI SDK, `AmplitudeAgentExporter` / `enableOtel()` can map these spans to `[Agent]` events in that process. Native OTLP above is the path when the SDK is not loaded. SDK `redactPii` applies only on the in-process path.
