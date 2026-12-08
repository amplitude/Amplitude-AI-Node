/**
 * Real Strands spans through both inbound OTEL paths.
 *
 * Fixtures under `test/fixtures/strands` were recorded by
 * `record_strands_spans.py`: three requests on one conversation, each a tool
 * call then an answer, from Strands 1.18 (trace attributes on the agent span
 * only), 1.35 and 1.69, in the default (span events), latest-conventions and
 * attributes-only modes.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AmplitudeAI } from '../../src/client.js';
import {
  EVENT_AI_RESPONSE,
  EVENT_TOOL_CALL,
  EVENT_USER_MESSAGE,
  PROP_AGENT_ID,
  PROP_CACHE_READ_TOKENS,
  PROP_COST_USD,
  PROP_ENV,
  PROP_IDLE_TIMEOUT_MINUTES,
  PROP_INPUT_TOKENS,
  PROP_OUTPUT_TOKENS,
  PROP_SESSION_ID,
  PROP_SYSTEM_PROMPT,
  PROP_TOOL_INPUT,
  PROP_TOOL_OUTPUT,
} from '../../src/core/constants.js';
import { PrivacyConfig } from '../../src/core/privacy.js';
import { AmplitudeAgentExporter } from '../../src/integrations/opentelemetry.js';
import {
  PROP_SESSION_ID_SOURCE,
  _resetGenAiSpanWarnings,
} from '../../src/otel/genai-spans.js';
import { SpanEventMapper } from '../../src/otel/mapper.js';
import { AmplitudeEventSpanProcessor } from '../../src/otel/processor.js';

const FIXTURES = join(__dirname, '..', 'fixtures', 'strands');
const ALL_FIXTURES = readdirSync(FIXTURES)
  .filter((f) => /^strands_.*\.json$/.test(f))
  .sort();
const PROFILE_ARN =
  'arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/fixtureprofile';
const ALIASES = { [PROFILE_ARN]: 'us.anthropic.claude-sonnet-4-20250514-v1:0' };
const USER_MESSAGES = ['What is my balance?', 'And savings?', 'Thanks'];

interface RawSpan {
  name: string;
  scope: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  start_time: string;
  end_time: string;
  status_code: number;
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
  resource: Record<string, unknown>;
}

interface FixtureSpan {
  name: string;
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
  resource: { attributes: Record<string, unknown> };
  instrumentationScope: { name: string };
  status: { code: number };
  spanContext: () => { traceId: string; spanId: string };
  parentSpanId?: string;
  startTimeUnixNano: bigint;
  endTimeUnixNano: bigint;
}

interface TrackedEvent {
  event_type: string;
  user_id?: string;
  event_properties: Record<string, unknown>;
}

function hex(id: string, width: number): string {
  return BigInt(id).toString(16).padStart(width, '0');
}

function load(name: string): FixtureSpan[] {
  // IDs and nanosecond times exceed Number precision; read them as strings.
  const text = readFileSync(join(FIXTURES, name), 'utf8').replace(
    /"(trace_id|span_id|parent_span_id|start_time|end_time)": (\d+)/g,
    '"$1": "$2"',
  );
  return (JSON.parse(text) as RawSpan[]).map((raw) => {
    const traceId = hex(raw.trace_id, 32);
    const spanId = hex(raw.span_id, 16);
    return {
      name: raw.name,
      attributes: raw.attributes,
      events: raw.events,
      resource: { attributes: raw.resource },
      instrumentationScope: { name: raw.scope },
      status: { code: raw.status_code },
      spanContext: () => ({ traceId, spanId }),
      parentSpanId: raw.parent_span_id ? hex(raw.parent_span_id, 16) : undefined,
      startTimeUnixNano: BigInt(raw.start_time),
      endTimeUnixNano: BigInt(raw.end_time),
    };
  });
}

function full(): PrivacyConfig {
  return new PrivacyConfig({ contentMode: 'full', redactPii: false });
}

interface RunOptions {
  modelAliases?: Record<string, string>;
  idleTimeoutMinutes?: number;
  privacyConfig?: PrivacyConfig;
  defaultUserId?: string;
  batch?: boolean;
}

function newClient(): { ai: AmplitudeAI; events: TrackedEvent[] } {
  const events: TrackedEvent[] = [];
  const track = vi.fn((e: TrackedEvent) => events.push(e));
  return { ai: new AmplitudeAI({ amplitude: { track, flush: vi.fn() } }), events };
}

function runExporter(name: string, opts: RunOptions = {}): TrackedEvent[] {
  const { ai, events } = newClient();
  const exporter = new AmplitudeAgentExporter({
    amplitudeAI: ai,
    privacyConfig: opts.privacyConfig ?? full(),
    defaultUserId: opts.defaultUserId,
    modelAliases: opts.modelAliases,
    idleTimeoutMinutes: opts.idleTimeoutMinutes,
  });
  const spans = load(name);
  if (opts.batch === false) {
    for (const span of spans) exporter.export([span as never], () => {});
  } else {
    exporter.export(spans as never, () => {});
  }
  return events;
}

/** Replay starts and ends in time order, as the span processor sees them. */
function runMapper(name: string, opts: RunOptions = {}): TrackedEvent[] {
  const { ai, events } = newClient();
  const mapper = new SpanEventMapper({
    amplitude: ai.amplitude,
    privacyConfig: opts.privacyConfig ?? full(),
    defaultUserId: opts.defaultUserId,
    modelAliases: opts.modelAliases,
    idleTimeoutMinutes: opts.idleTimeoutMinutes,
  });
  const processor = new AmplitudeEventSpanProcessor(mapper);
  const timeline: Array<[bigint, number, FixtureSpan]> = [];
  for (const span of load(name)) {
    timeline.push([span.startTimeUnixNano, 0, span]);
    timeline.push([span.endTimeUnixNano, 1, span]);
  }
  timeline.sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] < b[0] ? -1 : 1));
  for (const [, isEnd, span] of timeline) {
    if (isEnd) processor.onEnd(span as never);
    else processor.onStart(span as never);
  }
  return events;
}

const RUNNERS = { exporter: runExporter, mapper: runMapper } as const;
const PATHS = Object.keys(RUNNERS) as Array<keyof typeof RUNNERS>;

function byType(events: TrackedEvent[], eventType: string): TrackedEvent[] {
  return events.filter((e) => e.event_type === eventType);
}

function text(event: TrackedEvent): string | undefined {
  const message = event.event_properties.$llm_message as { text?: string } | undefined;
  return message?.text;
}

beforeEach(() => {
  _resetGenAiSpanWarnings();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(PATHS)('Strands fixtures through the %s', (path) => {
  const run = RUNNERS[path];

  describe.each(ALL_FIXTURES)('%s', (fixture) => {
    it('sends one user message per request', () => {
      const users = byType(run(fixture, { modelAliases: ALIASES }), EVENT_USER_MESSAGE);
      expect(users.map(text)).toEqual(USER_MESSAGES);
    });

    it('sends one AI response per model call and no agent double count', () => {
      const events = run(fixture, { modelAliases: ALIASES });
      const responses = byType(events, EVENT_AI_RESPONSE);
      expect(responses).toHaveLength(6);
      const sum = (prop: string): number =>
        responses.reduce((acc, e) => acc + Number(e.event_properties[prop]), 0);
      expect(sum(PROP_INPUT_TOKENS)).toBe(1000 * (1 + 2 + 3 + 4 + 5 + 6));
      expect(sum(PROP_OUTPUT_TOKENS)).toBe(6 * 50);
      expect(responses.every((e) => e.event_properties[PROP_CACHE_READ_TOKENS] === 200)).toBe(
        true,
      );
      expect(events).toHaveLength(3 + 6 + 3);
    });

    it('carries the conversation, user, agent and environment on every event', () => {
      for (const event of run(fixture, { modelAliases: ALIASES })) {
        expect(event.user_id).toBe('user-fixture-1');
        expect(event.event_properties[PROP_SESSION_ID]).toBe('conv-fixture-1');
        expect(event.event_properties[PROP_AGENT_ID]).toBe('orchestrator');
        expect(event.event_properties[PROP_ENV]).toBe('staging');
        expect(['gen_ai.conversation.id', 'trace']).toContain(
          event.event_properties[PROP_SESSION_ID_SOURCE],
        );
      }
    });

    it('records tool input and output', () => {
      const tools = byType(run(fixture, { modelAliases: ALIASES }), EVENT_TOOL_CALL);
      expect(tools).toHaveLength(3);
      for (const event of tools) {
        expect(JSON.stringify(event.event_properties[PROP_TOOL_INPUT])).toContain('checking');
        expect(JSON.stringify(event.event_properties[PROP_TOOL_OUTPUT])).toContain('$42.00');
      }
    });

    it('records the answer text', () => {
      const texts = byType(run(fixture, { modelAliases: ALIASES }), EVENT_AI_RESPONSE)
        .map(text)
        .filter((t): t is string => Boolean(t))
        .map((t) => t.trim());
      expect(texts).toEqual(['Answer 2', 'Answer 4', 'Answer 6']);
    });

    it('prices every model call through the alias', () => {
      const responses = byType(run(fixture, { modelAliases: ALIASES }), EVENT_AI_RESPONSE);
      expect(responses.every((e) => Number(e.event_properties[PROP_COST_USD]) > 0)).toBe(true);
    });

    it('sets the idle timeout on every event', () => {
      const events = run(fixture, { modelAliases: ALIASES, idleTimeoutMinutes: 1440 });
      expect(new Set(events.map((e) => e.event_properties[PROP_IDLE_TIMEOUT_MINUTES]))).toEqual(
        new Set([1440]),
      );
    });
  });

  it('records no cost for an unmapped ARN and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const responses = byType(run('strands_1.69.0_default.json'), EVENT_AI_RESPONSE);
    expect(responses.some((e) => e.event_properties[PROP_COST_USD] != null)).toBe(false);
    const arnWarnings = warn.mock.calls.filter(
      ([msg]) => String(msg).includes('Cost unavailable') && String(msg).includes(PROFILE_ARN),
    );
    expect(arnWarnings).toHaveLength(1);
  });

  it('drops span-event content in metadata_only mode', () => {
    const events = run('strands_1.69.0_default.json', {
      privacyConfig: new PrivacyConfig({ contentMode: 'metadata_only' }),
    });
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.event_properties).not.toHaveProperty('$llm_message');
      expect(event.event_properties).not.toHaveProperty(PROP_TOOL_INPUT);
      expect(event.event_properties).not.toHaveProperty(PROP_TOOL_OUTPUT);
      expect(event.event_properties).not.toHaveProperty(PROP_SYSTEM_PROMPT);
    }
  });

  it.each([1.5, -2, 129601])('rejects idleTimeoutMinutes=%s', (value) => {
    expect(() => run('strands_1.69.0_default.json', { idleTimeoutMinutes: value })).toThrow(
      /idleTimeoutMinutes/,
    );
  });
});

describe('Strands 1.18 spans exported one at a time', () => {
  it('warns that the model spans have no conversation ID', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events = runExporter('strands_1.18.0_default.json', {
      batch: false,
      defaultUserId: 'fallback-user',
    });
    expect(
      warn.mock.calls.some(([msg]) => String(msg).includes('has no gen_ai.conversation.id')),
    ).toBe(true);
    expect(
      byType(events, EVENT_AI_RESPONSE).some(
        (e) => e.event_properties[PROP_SESSION_ID] === 'conv-fixture-1',
      ),
    ).toBe(false);
  });
});

describe('an SDK session ID that differs from gen_ai.conversation.id', () => {
  it('wins and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ai, events } = newClient();
    const exporter = new AmplitudeAgentExporter({ amplitudeAI: ai, privacyConfig: full() });
    const spans = load('strands_1.69.0_attributes.json');
    for (const span of spans) span.attributes['amplitude.session_id'] = 'sdk-session';
    exporter.export(spans as never, () => {});
    expect(new Set(events.map((e) => e.event_properties[PROP_SESSION_ID]))).toEqual(
      new Set(['sdk-session']),
    );
    expect(new Set(events.map((e) => e.event_properties[PROP_SESSION_ID_SOURCE]))).toEqual(
      new Set(['context']),
    );
    expect(
      warn.mock.calls.filter(([msg]) => String(msg).includes("overrides the span's gen_ai.conversation.id")),
    ).toHaveLength(1);
  });
});
