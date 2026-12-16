import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PrivacyConfig } from '../../src/core/privacy.js';
import { extractSpanError, pricingProvider } from '../../src/otel/genai-spans.js';
import { SpanEventMapper, type OtelSpan } from '../../src/otel/mapper.js';
import { calculateCost } from '../../src/utils/costs.js';
import {
  AMP_EVENT_TYPE,
  AMP_MESSAGE_SOURCE,
  AMP_PARENT_AGENT_ID,
  AMP_SPAN_KIND,
  AMP_TOOL_TYPE,
  AMP_TOOL_OWNER,
  AMP_INPUT_STATE,
  AMP_GIT_SHA,
  AMP_TAGS,
  AMP_SKIP_AUTO_USER_TRACKING,
  GENAI_ERROR_TYPE,
  GENAI_OPERATION_NAME,
  GENAI_PROVIDER_NAME,
  GENAI_REQUEST_MODEL,
  GENAI_RESPONSE_ID,
  GENAI_RESPONSE_MODEL,
  GENAI_INPUT_TOKENS,
  GENAI_OUTPUT_TOKENS,
  GENAI_CACHE_READ_INPUT_TOKENS,
  GENAI_CACHE_CREATION_INPUT_TOKENS,
  GENAI_REASONING_OUTPUT_TOKENS,
  GENAI_USAGE_COST,
  GENAI_TOOL_NAME,
  GENAI_TOOL_STATUS,
  GENAI_INPUT_MESSAGES,
  GENAI_OUTPUT_MESSAGES,
  GENAI_EMBEDDING_DIMENSIONS,
  GENAI_ENDUSER_ID,
  EVENT_TYPE_AI_RESPONSE,
  EVENT_TYPE_TOOL_CALL,
  EVENT_TYPE_USER_MESSAGE,
  EVENT_TYPE_EMBEDDING,
  EVENT_TYPE_SESSION_END,
  EVENT_TYPE_SPAN,
  SPAN_KIND_TOOL,
  SPAN_KIND_AGENT,
  SPAN_KIND_LLM,
  SPAN_KIND_SESSION,
  OP_CHAT,
  OP_EMBEDDINGS,
  OP_EXECUTE_TOOL,
  OP_INVOKE_AGENT,
} from '../../src/otel/conventions.js';

function createMockAmplitude(): { track: ReturnType<typeof vi.fn>; flush: ReturnType<typeof vi.fn> } {
  return { track: vi.fn(), flush: vi.fn() };
}

function makeSpan(attrs: Record<string, unknown> = {}, name = 'test-span'): OtelSpan {
  return {
    name,
    attributes: attrs,
    startTime: [1000, 0],
    endTime: [1000, 150_000_000], // 150ms
    spanContext: () => ({ traceId: 'trace-abc', spanId: 'span-123' }),
  };
}

describe('SpanEventMapper', () => {
  let amplitude: ReturnType<typeof createMockAmplitude>;
  let mapper: SpanEventMapper;

  beforeEach(() => {
    amplitude = createMockAmplitude();
    mapper = new SpanEventMapper({
      amplitude: amplitude as never,
      defaultUserId: 'default-user',
    });
  });

  // --- Priority 1: Explicit type routing ---

  it('routes explicit type: user_message', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_USER_MESSAGE,
      [GENAI_INPUT_MESSAGES]: JSON.stringify([{ role: 'user', content: 'hello' }]),
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalled();
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] User Message');
    expect(event?.event_properties?.['[Agent] Message Source']).toBe('user');
  });

  it('explicit user span with a parent agent is an agent turn', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_USER_MESSAGE,
      [AMP_PARENT_AGENT_ID]: 'orchestrator',
      [GENAI_INPUT_MESSAGES]: JSON.stringify([{ role: 'user', content: 'hello' }]),
    });
    mapper.mapAndTrack(span);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_properties?.['[Agent] Message Source']).toBe('agent');
    expect(event?.event_properties?.['[Agent] Parent Agent ID']).toBe('orchestrator');
  });

  it('explicit amplitude.message.source wins over parent inference', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_USER_MESSAGE,
      [AMP_PARENT_AGENT_ID]: 'orchestrator',
      [AMP_MESSAGE_SOURCE]: 'user',
      [GENAI_INPUT_MESSAGES]: JSON.stringify([{ role: 'user', content: 'hello' }]),
    });
    mapper.mapAndTrack(span);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_properties?.['[Agent] Message Source']).toBe('user');
  });

  it('routes explicit type: ai_response', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_AI_RESPONSE,
      [GENAI_RESPONSE_MODEL]: 'gpt-4',
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_OUTPUT_MESSAGES]: JSON.stringify([{ role: 'assistant', content: 'hi' }]),
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalled();
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] AI Response');
  });

  it('routes explicit type: tool_call', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_TOOL_CALL,
      [GENAI_TOOL_NAME]: 'search',
    }, 'execute_tool search');
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalled();
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Tool Call');
  });

  it('routes explicit type: embedding', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_EMBEDDING,
      [GENAI_RESPONSE_MODEL]: 'text-embedding-3-small',
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_INPUT_TOKENS]: 1_000,
      [GENAI_EMBEDDING_DIMENSIONS]: 1536,
      [GENAI_USAGE_COST]: 0.42,
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalled();
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Embedding');
    expect(event?.event_properties?.['[Agent] Cost USD']).toBe(0.42);
  });

  it('routes explicit type: session_end', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_SESSION_END,
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalled();
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Session End');
  });

  it('routes explicit type: span (generic)', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_SPAN,
    }, 'my-custom-span');
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalled();
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Span');
  });

  // --- Priority 2: GenAI operation routing ---

  it('routes genai operation: chat → AI Response + User Message', () => {
    const span = makeSpan({
      [GENAI_OPERATION_NAME]: OP_CHAT,
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_RESPONSE_MODEL]: 'gpt-4',
      [GENAI_INPUT_TOKENS]: 100,
      [GENAI_OUTPUT_TOKENS]: 50,
      [GENAI_INPUT_MESSAGES]: JSON.stringify([{ role: 'user', content: 'hello' }]),
      [GENAI_OUTPUT_MESSAGES]: JSON.stringify([{ role: 'assistant', content: 'hi' }]),
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(2);
    const types = amplitude.track.mock.calls.map((c: unknown[]) => (c[0] as Record<string, unknown>)?.event_type);
    expect(types).toContain('[Agent] User Message');
    expect(types).toContain('[Agent] AI Response');
  });

  it('maps gen_ai.response.id only onto the AI response', () => {
    const span = makeSpan({
      [GENAI_OPERATION_NAME]: OP_CHAT,
      [GENAI_PROVIDER_NAME]: 'fireworks',
      [GENAI_RESPONSE_MODEL]: 'accounts/fireworks/models/kimi-k3',
      [GENAI_RESPONSE_ID]: 'fw-otel-123',
      [GENAI_INPUT_MESSAGES]: JSON.stringify([
        { role: 'user', content: 'hello' },
      ]),
      [GENAI_OUTPUT_MESSAGES]: JSON.stringify([
        { role: 'assistant', content: 'hi' },
      ]),
    });

    mapper.mapAndTrack(span);

    const events = amplitude.track.mock.calls.map((call) => call[0]);
    const aiEvent = events.find(
      (event) => event?.event_type === '[Agent] AI Response',
    );
    const userEvent = events.find(
      (event) => event?.event_type === '[Agent] User Message',
    );
    expect(
      aiEvent?.event_properties?.['[Agent] Provider Request ID'],
    ).toBe('fw-otel-123');
    expect(userEvent?.event_properties).not.toHaveProperty(
      '[Agent] Provider Request ID',
    );
  });

  it('preserves complete usage and prefers authoritative cost', () => {
    const span = makeSpan({
      [GENAI_OPERATION_NAME]: OP_CHAT,
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_RESPONSE_MODEL]: 'gpt-4o',
      [GENAI_INPUT_TOKENS]: 1_000,
      [GENAI_OUTPUT_TOKENS]: 200,
      [GENAI_CACHE_READ_INPUT_TOKENS]: 400,
      [GENAI_CACHE_CREATION_INPUT_TOKENS]: 50,
      [GENAI_REASONING_OUTPUT_TOKENS]: 75,
      [GENAI_USAGE_COST]: 0.123456,
    });

    mapper.mapAndTrack(span);

    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_properties).toMatchObject({
      '[Agent] Input Tokens': 1_000,
      '[Agent] Output Tokens': 200,
      '[Agent] Cache Read Tokens': 400,
      '[Agent] Cache Creation Tokens': 50,
      '[Agent] Reasoning Tokens': 75,
      '[Agent] Cost USD': 0.123456,
    });
  });

  it.each([
    ['blank string', ''],
    ['whitespace string', '   '],
    ['boolean', false],
    ['negative number', -0.1],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
  ])('falls back from invalid authoritative cost: %s', (_label, invalidCost) => {
    const span = makeSpan({
      [GENAI_OPERATION_NAME]: OP_CHAT,
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_RESPONSE_MODEL]: 'gpt-4o',
      [GENAI_INPUT_TOKENS]: 1_000,
      [GENAI_OUTPUT_TOKENS]: 200,
      [GENAI_USAGE_COST]: invalidCost,
    });

    mapper.mapAndTrack(span);

    const event = amplitude.track.mock.calls[0]?.[0];
    const cost = event?.event_properties?.['[Agent] Cost USD'];
    expect(cost).toEqual(expect.any(Number));
    expect(Number.isFinite(cost)).toBe(true);
    expect(cost).toBeGreaterThan(0);
  });

  it('leaves partial token usage unpriced', () => {
    const span = makeSpan({
      [GENAI_OPERATION_NAME]: OP_CHAT,
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_RESPONSE_MODEL]: 'gpt-4o',
      [GENAI_INPUT_TOKENS]: 1_000,
    });

    mapper.mapAndTrack(span);

    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_properties).not.toHaveProperty('[Agent] Cost USD');
  });

  it('routes genai operation: embeddings → Embedding', () => {
    const span = makeSpan({
      [GENAI_OPERATION_NAME]: OP_EMBEDDINGS,
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_RESPONSE_MODEL]: 'text-embedding-3-small',
      [GENAI_INPUT_TOKENS]: 50,
      [GENAI_EMBEDDING_DIMENSIONS]: 1536,
      [GENAI_USAGE_COST]: 0.25,
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(1);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Embedding');
    expect(event?.event_properties?.['[Agent] Cost USD']).toBe(0.25);
  });

  it('calculates embedding cost from input-only usage', () => {
    const span = makeSpan({
      [GENAI_OPERATION_NAME]: OP_EMBEDDINGS,
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_RESPONSE_MODEL]: 'text-embedding-3-small',
      [GENAI_INPUT_TOKENS]: 1_000,
    });

    mapper.mapAndTrack(span);

    const event = amplitude.track.mock.calls[0]?.[0];
    const cost = event?.event_properties?.['[Agent] Cost USD'];
    expect(cost).toEqual(expect.any(Number));
    expect(cost).toBeGreaterThan(0);
  });

  it('routes genai operation: execute_tool → Tool Call', () => {
    const span = makeSpan({
      [GENAI_OPERATION_NAME]: OP_EXECUTE_TOOL,
      [GENAI_TOOL_NAME]: 'calculator',
    }, 'execute_tool calculator');
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(1);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Tool Call');
  });

  it('routes genai operation: invoke_agent → AI Response', () => {
    const span = makeSpan({
      [GENAI_OPERATION_NAME]: OP_INVOKE_AGENT,
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_RESPONSE_MODEL]: 'gpt-4',
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(1);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] AI Response');
  });

  // --- Priority 3: Span kind routing ---

  it('routes span kind: tool → Tool Call', () => {
    const span = makeSpan({
      [AMP_SPAN_KIND]: SPAN_KIND_TOOL,
      [GENAI_TOOL_NAME]: 'search',
      [AMP_TOOL_TYPE]: 'mcp',
      [AMP_TOOL_OWNER]: 'system',
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(1);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Tool Call');
    expect(event?.event_properties?.['[Agent] Tool Type']).toBe('mcp');
  });

  it('routes span kind: agent → Span with component_type=agent', () => {
    const span = makeSpan({
      [AMP_SPAN_KIND]: SPAN_KIND_AGENT,
      [AMP_INPUT_STATE]: JSON.stringify({ query: 'test' }),
    }, 'orchestrator');
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(1);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Span');
    expect(event?.event_properties?.['[Agent] Component Type']).toBe('agent');
  });

  it('routes span kind: llm → AI Response', () => {
    const span = makeSpan({
      [AMP_SPAN_KIND]: SPAN_KIND_LLM,
      [GENAI_RESPONSE_MODEL]: 'claude-3',
      [GENAI_PROVIDER_NAME]: 'anthropic',
      [GENAI_INPUT_TOKENS]: 200,
      [GENAI_OUTPUT_TOKENS]: 100,
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(1);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] AI Response');
  });

  it('routes span kind: session + name=session.end → Session End', () => {
    const span = makeSpan({
      [AMP_SPAN_KIND]: SPAN_KIND_SESSION,
    }, 'session.end');
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(1);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Session End');
  });

  // --- Priority 4: Fallback ---

  it('fallback: span with gen_ai.* attrs → AI Response', () => {
    const span = makeSpan({
      [GENAI_PROVIDER_NAME]: 'openai',
      [GENAI_RESPONSE_MODEL]: 'gpt-4',
      [GENAI_INPUT_TOKENS]: 10,
      [GENAI_OUTPUT_TOKENS]: 20,
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(1);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] AI Response');
  });

  it("fallback with otelSpanFilter 'all': span without gen_ai.* attrs → generic Span", () => {
    const allMapper = new SpanEventMapper({
      amplitude: amplitude as never,
      defaultUserId: 'default-user',
      otelSpanFilter: 'all',
    });
    const span = makeSpan({ 'custom.attr': 'value' }, 'my-operation');
    allMapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalledTimes(1);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_type).toBe('[Agent] Span');
  });

  it('AA-152528 M21: default filter skips spans without gen_ai.*/amplitude.* attrs', () => {
    mapper.mapAndTrack(
      makeSpan({ 'http.url': '/users/bob@example.com' }, 'GET /users/bob@example.com'),
    );
    expect(amplitude.track).not.toHaveBeenCalled();
  });

  it('AA-152528 M21: default filter keeps amplitude.* spans', () => {
    mapper.mapAndTrack(makeSpan({ 'amplitude.span.kind': 'span' }, 'step'));
    expect(amplitude.track).toHaveBeenCalledTimes(1);
  });

  // --- Deduplication ---

  it('skips span when no user_id or device_id available', () => {
    const noIdMapper = new SpanEventMapper({ amplitude: amplitude as never });
    const span = makeSpan({ [GENAI_PROVIDER_NAME]: 'openai' });
    noIdMapper.mapAndTrack(span);
    expect(amplitude.track).not.toHaveBeenCalled();
  });

  // --- Identity resolution ---

  it('resolves user_id from enduser.id attribute', () => {
    const noDefaultMapper = new SpanEventMapper({
      amplitude: amplitude as never,
    });
    const span = makeSpan({
      [GENAI_ENDUSER_ID]: 'attr-user',
      [AMP_EVENT_TYPE]: EVENT_TYPE_SPAN,
    });
    noDefaultMapper.mapAndTrack(span);
    expect(amplitude.track).toHaveBeenCalled();
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.user_id).toBe('attr-user');
  });

  // --- Extension properties ---

  it('includes git metadata in extra properties', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_SPAN,
      [AMP_GIT_SHA]: 'abc123',
    });
    mapper.mapAndTrack(span);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_properties?.['[Agent] Git SHA']).toBe('abc123');
  });

  it('includes tags in extra properties', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_SPAN,
      [AMP_TAGS]: JSON.stringify(['tag1', 'tag2']),
    });
    mapper.mapAndTrack(span);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_properties?.['[Agent] Tags']).toBe(JSON.stringify(['tag1', 'tag2']));
  });

  // --- Skip auto user tracking ---

  it('skips user message when AMP_SKIP_AUTO_USER_TRACKING is set', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: EVENT_TYPE_USER_MESSAGE,
      [AMP_SKIP_AUTO_USER_TRACKING]: true,
      [GENAI_INPUT_MESSAGES]: JSON.stringify([{ role: 'user', content: 'hello' }]),
    });
    mapper.mapAndTrack(span);
    expect(amplitude.track).not.toHaveBeenCalled();
  });

  // --- Error handling ---

  it('does not throw when span has invalid attributes', () => {
    const span = makeSpan({
      [AMP_EVENT_TYPE]: 'unknown_type_xyz',
    });
    expect(() => mapper.mapAndTrack(span)).not.toThrow();
    expect(amplitude.track).toHaveBeenCalled();
  });

  // --- Latency computation ---

  it('computes latency from hrtime tuple', () => {
    const span: OtelSpan = {
      name: 'test',
      attributes: { [AMP_EVENT_TYPE]: EVENT_TYPE_SPAN },
      startTime: [10, 0],
      endTime: [10, 250_000_000], // 250ms
      spanContext: () => ({ traceId: 't', spanId: 's' }),
    };
    mapper.mapAndTrack(span);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_properties?.['[Agent] Latency Ms']).toBe(250);
  });

  it('computes latency from bigint nanos', () => {
    const span: OtelSpan = {
      name: 'test',
      attributes: { [AMP_EVENT_TYPE]: EVENT_TYPE_SPAN },
      startTimeUnixNano: 1_000_000_000_000_000n,
      endTimeUnixNano: 1_000_000_200_000_000n, // 200ms
      spanContext: () => ({ traceId: 't', spanId: 's' }),
    };
    mapper.mapAndTrack(span);
    const event = amplitude.track.mock.calls[0]?.[0];
    expect(event?.event_properties?.['[Agent] Latency Ms']).toBe(200);
  });

  // --- Strands tool errors and framework provider pricing ---

  describe('Strands tool errors and framework provider pricing', () => {
    const ARN =
      'arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/fixtureprofile';

    it.each([
      ['strands-agents', 'amazon.nova-micro-v1:0', 'aws.bedrock'],
      ['strands-agents', 'us.anthropic.claude-sonnet-5-v1:0', 'aws.bedrock'],
      ['strands-agents', ARN, 'aws.bedrock'],
      ['STRANDS-AGENTS', 'amazon.nova-micro-v1:0', 'aws.bedrock'],
      ['unknown', ARN, 'aws.bedrock'],
      ['strands-agents', 'claude-sonnet-5', undefined],
      ['unknown', 'gpt-4o', undefined],
      [null, 'gpt-4o', undefined],
      [undefined, 'gpt-4o', undefined],
      ['openai', 'gpt-4o', 'openai'],
      ['bedrock', 'anthropic.claude-sonnet-4-6', 'bedrock'],
      ['aws.bedrock', ARN, 'aws.bedrock'],
    ])('pricingProvider(%s, %s) -> %s', (provider, model, expected) => {
      expect(pricingProvider(provider, model)).toBe(expected);
    });

    it('prices bare Bedrock model ID under strands-agents at Bedrock rates (no mocks)', () => {
      const cost = calculateCost({
        modelName: 'amazon.nova-micro-v1:0',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        defaultProvider: pricingProvider('strands-agents', 'amazon.nova-micro-v1:0'),
      });
      expect(cost).not.toBeNull();
      expect(cost!).toBeGreaterThan(0);

      expect(
        calculateCost({
          modelName: 'amazon.nova-micro-v1:0',
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          defaultProvider: 'strands-agents',
        }),
      ).toBeNull();
    });

    it('maps strands-agents chat span with bare Bedrock model ID to positive cost', () => {
      const span = makeSpan(
        {
          [GENAI_OPERATION_NAME]: OP_CHAT,
          [GENAI_PROVIDER_NAME]: 'strands-agents',
          [GENAI_REQUEST_MODEL]: 'amazon.nova-micro-v1:0',
          [GENAI_INPUT_TOKENS]: 100_000,
          [GENAI_OUTPUT_TOKENS]: 10_000,
        },
        'chat',
      );
      mapper.mapAndTrack(span);
      const event = amplitude.track.mock.calls[0]?.[0];
      expect(event?.event_type).toBe('[Agent] AI Response');
      expect(event?.event_properties?.['[Agent] Cost USD']).toBeGreaterThan(0);
    });

    it('maps strands-agents chat span with unaliased profile ARN to no cost', () => {
      const span = makeSpan(
        {
          [GENAI_OPERATION_NAME]: OP_CHAT,
          [GENAI_PROVIDER_NAME]: 'strands-agents',
          [GENAI_REQUEST_MODEL]: ARN,
          [GENAI_INPUT_TOKENS]: 100_000,
          [GENAI_OUTPUT_TOKENS]: 10_000,
        },
        'chat',
      );
      mapper.mapAndTrack(span);
      const event = amplitude.track.mock.calls[0]?.[0];
      expect(event?.event_type).toBe('[Agent] AI Response');
      expect(event?.event_properties?.['[Agent] Cost USD']).toBeUndefined();
    });

    it('marks execute_tool span failed when gen_ai.tool.status is error without error.type', () => {
      const fullMapper = new SpanEventMapper({
        amplitude: amplitude as never,
        defaultUserId: 'default-user',
        privacyConfig: new PrivacyConfig({ contentMode: 'full', redactPii: false }),
      });
      const span: OtelSpan = {
        ...makeSpan(
          {
            [GENAI_OPERATION_NAME]: OP_EXECUTE_TOOL,
            [GENAI_TOOL_NAME]: 'get_balance',
            [GENAI_TOOL_STATUS]: 'error',
          },
          'execute_tool get_balance',
        ),
        status: { code: 2, message: 'Tool failed: missing account_id' },
      };
      fullMapper.mapAndTrack(span);
      const event = amplitude.track.mock.calls[0]?.[0];
      expect(event?.event_type).toBe('[Agent] Tool Call');
      expect(event?.event_properties?.['[Agent] Tool Success']).toBe(false);
      expect(event?.event_properties?.['[Agent] Error Message']).toBe(
        'Tool failed: missing account_id',
      );
      expect(event?.event_properties?.['[Agent] Error Type']).toBeUndefined();
    });

    it('marks execute_tool span failed from gen_ai.tool.status=error alone', () => {
      const span = makeSpan(
        {
          [GENAI_OPERATION_NAME]: OP_EXECUTE_TOOL,
          [GENAI_TOOL_NAME]: 'get_balance',
          [GENAI_TOOL_STATUS]: 'error',
        },
        'execute_tool get_balance',
      );
      mapper.mapAndTrack(span);
      const event = amplitude.track.mock.calls[0]?.[0];
      expect(event?.event_type).toBe('[Agent] Tool Call');
      expect(event?.event_properties?.['[Agent] Tool Success']).toBe(false);
    });

    it('treats gen_ai.tool.status=success as successful', () => {
      const span = makeSpan(
        {
          [GENAI_OPERATION_NAME]: OP_EXECUTE_TOOL,
          [GENAI_TOOL_NAME]: 'get_balance',
          [GENAI_TOOL_STATUS]: 'success',
        },
        'execute_tool get_balance',
      );
      mapper.mapAndTrack(span);
      const event = amplitude.track.mock.calls[0]?.[0];
      expect(event?.event_type).toBe('[Agent] Tool Call');
      expect(event?.event_properties?.['[Agent] Tool Success']).toBe(true);
    });

    it('marks chat span failed on ERROR status without error.type and passes errorType when set', () => {
      const fullMapper = new SpanEventMapper({
        amplitude: amplitude as never,
        defaultUserId: 'default-user',
        privacyConfig: new PrivacyConfig({ contentMode: 'full', redactPii: false }),
      });
      const span: OtelSpan = {
        ...makeSpan(
          {
            [GENAI_OPERATION_NAME]: OP_CHAT,
            [GENAI_REQUEST_MODEL]: 'gpt-4o',
            [GENAI_ERROR_TYPE]: 'RateLimitError',
          },
          'chat',
        ),
        status: { code: 2, message: 'Throttled' },
      };
      fullMapper.mapAndTrack(span);
      const event = amplitude.track.mock.calls[0]?.[0];
      expect(event?.event_type).toBe('[Agent] AI Response');
      expect(event?.event_properties?.['[Agent] Is Error']).toBe(true);
      expect(event?.event_properties?.['[Agent] Error Message']).toBe('Throttled');
      expect(event?.event_properties?.['[Agent] Error Type']).toBe('RateLimitError');
    });

    it('extractSpanError falls back to last exception event and ignores non-string values', () => {
      const result = extractSpanError(
        {
          status: { code: 2, message: 123 as unknown as string },
          events: [
            { name: 'exception', attributes: { 'exception.message': 'first' } },
            { name: 'exception', attributes: { 'exception.message': 'second' } },
            { name: 'exception', attributes: { 'exception.message': { bad: true } } },
          ],
        },
        {},
        OP_CHAT,
      );
      expect(result).toEqual({
        isError: true,
        errorType: null,
        errorMessage: 'second',
      });
    });
  });
});
