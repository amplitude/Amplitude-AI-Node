"""Record real Strands spans for a 3-request chat with a tool loop, using a scripted model.

Run in a venv with ``strands-agents==<version>`` and ``opentelemetry-sdk``::

    OTEL_SEMCONV_STABILITY_OPT_IN= python record_strands_spans.py strands_<version>_default.json
    OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental \
        python record_strands_spans.py strands_<version>_latest.json
    OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental,gen_ai_span_attributes_only \
        python record_strands_spans.py strands_<version>_attributes.json
"""

import json
import sys
from typing import Any

from opentelemetry import trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

exporter = InMemorySpanExporter()
provider = TracerProvider(
    resource=Resource.create({"service.name": "fixture-agent", "deployment.environment": "staging"})
)
provider.add_span_processor(SimpleSpanProcessor(exporter))
trace.set_tracer_provider(provider)

from strands import Agent, tool  # noqa: E402
from strands.models.model import Model  # noqa: E402

MODEL_ID = "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/fixtureprofile"


@tool
def get_balance(account: str) -> str:
    """Look up an account balance."""
    return f"{account}: $42.00"


class ScriptedModel(Model):
    def __init__(self) -> None:
        self.config = {"model_id": MODEL_ID}
        self.calls = 0

    def update_config(self, **model_config: Any) -> None:
        self.config.update(model_config)

    def get_config(self) -> Any:
        return self.config

    async def structured_output(self, *args: Any, **kwargs: Any):  # pragma: no cover
        raise NotImplementedError
        yield

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self.calls += 1
        last = messages[-1]
        has_tool_result = any("toolResult" in b for b in last.get("content", []))
        yield {"messageStart": {"role": "assistant"}}
        if not has_tool_result:
            yield {
                "contentBlockStart": {"start": {"toolUse": {"toolUseId": f"tool-{self.calls}", "name": "get_balance"}}}
            }
            yield {"contentBlockDelta": {"delta": {"toolUse": {"input": json.dumps({"account": "checking"})}}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "tool_use"}}
        else:
            yield {"contentBlockDelta": {"delta": {"text": f"Answer {self.calls}"}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "end_turn"}}
        yield {
            "metadata": {
                "usage": {
                    "inputTokens": 1000 * self.calls,
                    "outputTokens": 50,
                    "totalTokens": 1000 * self.calls + 50,
                    "cacheReadInputTokens": 200,
                    "cacheWriteInputTokens": 0,
                },
                "metrics": {"latencyMs": 5},
            }
        }


agent = Agent(
    model=ScriptedModel(),
    tools=[get_balance],
    system_prompt="You are a fixture agent.",
    name="fixture_agent",
    agent_id="fixture-agent-id",
    trace_attributes={
        "gen_ai.conversation.id": "conv-fixture-1",
        "enduser.id": "user-fixture-1",
        "gen_ai.agent.id": "orchestrator",
    },
    callback_handler=None,
)
for prompt in ("What is my balance?", "And savings?", "Thanks"):
    agent(prompt)


def _value(v: Any) -> Any:
    return list(v) if isinstance(v, tuple) else v


spans = []
for s in exporter.get_finished_spans():
    spans.append(
        {
            "name": s.name,
            "scope": s.instrumentation_scope.name if s.instrumentation_scope else None,
            "trace_id": s.context.trace_id,
            "span_id": s.context.span_id,
            "parent_span_id": s.parent.span_id if s.parent else None,
            "start_time": s.start_time,
            "end_time": s.end_time,
            "status_code": s.status.status_code.value,
            "attributes": {k: _value(v) for k, v in (s.attributes or {}).items()},
            "events": [
                {"name": e.name, "attributes": {k: _value(v) for k, v in (e.attributes or {}).items()}}
                for e in s.events
            ],
            "resource": {k: _value(v) for k, v in s.resource.attributes.items()},
        }
    )
with open(sys.argv[1], "w") as f:
    json.dump(spans, f, indent=1, sort_keys=True)
print(f"{len(spans)} spans -> {sys.argv[1]}")
