/**
 * Span handling shared by `AmplitudeAgentExporter` and `SpanEventMapper`.
 *
 * Covers what both inbound OTEL paths need beyond plain span attributes:
 * content recorded as span events, per-trace state (identity inherited from
 * other spans, model-span and user-message dedupe), the session ID source,
 * `deployment.environment`, and pricing aliases for Bedrock ARNs.
 */

import { createHash } from 'node:crypto';
import { parseBedrockArn } from '../providers/bedrock-pricing.js';
import { BEDROCK_MODEL_ID_RE } from '../utils/costs.js';
import { getLogger } from '../utils/logger.js';
import {
  GENAI_CACHE_CREATION_INPUT_TOKENS,
  GENAI_CACHE_READ_INPUT_TOKENS,
  GENAI_CONVERSATION_ID,
  GENAI_ENDUSER_ID,
  GENAI_ERROR_TYPE,
  GENAI_INPUT_MESSAGES,
  GENAI_OUTPUT_MESSAGES,
  GENAI_SYSTEM_INSTRUCTIONS,
  GENAI_TOOL_STATUS,
  OP_CHAT,
  OP_CREATE_AGENT,
  OP_EXECUTE_TOOL,
  OP_GENERATE_CONTENT,
  OP_INVOKE_AGENT,
  OP_TEXT_COMPLETION,
} from './conventions.js';

export const STRANDS_SCOPE = 'strands.telemetry.tracer';
export const OP_EVENT_LOOP_CYCLE = 'execute_event_loop_cycle';
export const MODEL_OPERATIONS: ReadonlySet<string> = new Set([
  OP_CHAT,
  OP_TEXT_COMPLETION,
  OP_GENERATE_CONTENT,
]);
export const AGENT_OPERATIONS: ReadonlySet<string> = new Set([OP_INVOKE_AGENT, OP_CREATE_AGENT]);

export const SESSION_ID_ATTR = 'session.id';
export const USER_ID_ATTR = 'user.id';
const AGENT_ID_ATTR = 'gen_ai.agent.id';
const TOOL_CALL_ARGUMENTS = 'gen_ai.tool.call.arguments';
const TOOL_CALL_RESULT = 'gen_ai.tool.call.result';
const DEPLOYMENT_ENVIRONMENT_ATTRS = ['deployment.environment.name', 'deployment.environment'];

export const PROP_SESSION_ID_SOURCE = '[Agent] Session ID Source';

export type SessionIdSource =
  | 'context'
  | 'gen_ai.conversation.id'
  | 'session.id'
  | 'statsig'
  | 'trace';

const DEPRECATED_CACHE_READ_INPUT_TOKENS = 'gen_ai.usage.cache_read_input_tokens';
const DEPRECATED_CACHE_WRITE_INPUT_TOKENS = 'gen_ai.usage.cache_write_input_tokens';

const EVENT_OPERATION_DETAILS = 'gen_ai.client.inference.operation.details';
const EVENT_CHOICE = 'gen_ai.choice';
const EVENT_SYSTEM_MESSAGE = 'gen_ai.system.message';
const EVENT_TOOL_MESSAGE = 'gen_ai.tool.message';
const MESSAGE_EVENT_ROLES: Readonly<Record<string, string>> = {
  'gen_ai.user.message': 'user',
  'gen_ai.assistant.message': 'assistant',
  [EVENT_TOOL_MESSAGE]: 'tool',
};
const MODEL_CALL_KEYS = [
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.cost',
  'gen_ai.request.model',
  'gen_ai.response.model',
  GENAI_OUTPUT_MESSAGES,
];

const MAX_TRACES = 4096;
const MAX_WARNINGS = 100;
const IDLE_TIMEOUT_MAX_MINUTES = 129600;

/** The span fields these helpers read; both inbound paths' span shapes satisfy it. */
export interface GenAiSpanLike {
  name?: string;
  status?: {
    code?: number;
    message?: string;
    status_code?: number;
    description?: string;
  };
  events?: ReadonlyArray<{ name?: string; attributes?: Record<string, unknown> }>;
  resource?: { attributes?: Record<string, unknown> };
  instrumentationScope?: { name?: string };
  instrumentationLibrary?: { name?: string };
}

type Attrs = Readonly<Record<string, unknown>>;

export function scopeName(span: GenAiSpanLike): string {
  return span.instrumentationScope?.name ?? span.instrumentationLibrary?.name ?? '';
}

export function isStrandsSpan(span: GenAiSpanLike): boolean {
  return scopeName(span) === STRANDS_SCOPE;
}

/** A Strands event-loop cycle span; older Strands releases set no operation name on it. */
export function isEventLoopCycle(span: GenAiSpanLike, attrs: Attrs): boolean {
  return (
    attrs['gen_ai.operation.name'] === OP_EVENT_LOOP_CYCLE ||
    'event_loop.cycle_id' in attrs ||
    span.name === OP_EVENT_LOOP_CYCLE
  );
}

/** Raw `[cache read, cache creation]` input tokens, including the pre-semconv names. */
export function cacheTokens(attrs: Attrs): [unknown, unknown] {
  return [
    attrs[GENAI_CACHE_READ_INPUT_TOKENS] ?? attrs[DEPRECATED_CACHE_READ_INPUT_TOKENS],
    attrs[GENAI_CACHE_CREATION_INPUT_TOKENS] ?? attrs[DEPRECATED_CACHE_WRITE_INPUT_TOKENS],
  ];
}

/** True when the span names a model or carries usage or output. */
export function looksLikeModelCall(attrs: Attrs): boolean {
  return MODEL_CALL_KEYS.some((k) => attrs[k] != null);
}

export function validateIdleTimeout(value: number | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError('idleTimeoutMinutes must be an integer');
  }
  if (value !== -1 && (value < 0 || value > IDLE_TIMEOUT_MAX_MINUTES)) {
    throw new RangeError(
      `idleTimeoutMinutes must be -1 or between 0 and ${IDLE_TIMEOUT_MAX_MINUTES}`,
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// Content recorded as span events
// ---------------------------------------------------------------------------

/**
 * Return `attrs` with input, output and system messages filled in from span
 * events.
 *
 * Span attributes win. Two event layouts are read: the latest GenAI
 * conventions (`gen_ai.client.inference.operation.details` carrying
 * `gen_ai.input.messages` / `gen_ai.output.messages`) and the v1.36
 * per-message events (`gen_ai.user.message`, `gen_ai.choice`, ...) whose
 * `content` / `message` is a JSON list of content blocks.
 */
export function withEventContent(
  span: GenAiSpanLike,
  attrs: Record<string, unknown>,
): Record<string, unknown> {
  const events = span.events ?? [];
  if (events.length === 0) return attrs;
  const merged: Record<string, unknown> = { ...attrs };
  const setDefault = (key: string, value: unknown): void => {
    if (merged[key] == null) merged[key] = value;
  };
  const legacyInput: Array<Record<string, unknown>> = [];
  const legacyOutput: Array<Record<string, unknown>> = [];
  for (const event of events) {
    const name = event.name ?? '';
    const eventAttrs = event.attributes ?? {};
    if (name === EVENT_OPERATION_DETAILS) {
      for (const key of [GENAI_INPUT_MESSAGES, GENAI_OUTPUT_MESSAGES, GENAI_SYSTEM_INSTRUCTIONS]) {
        if (eventAttrs[key] != null) setDefault(key, eventAttrs[key]);
      }
    } else if (Object.hasOwn(MESSAGE_EVENT_ROLES, name)) {
      legacyInput.push({ role: MESSAGE_EVENT_ROLES[name], content: blocksText(eventAttrs.content) });
    } else if (name === EVENT_SYSTEM_MESSAGE) {
      const text = blocksText(eventAttrs.content);
      if (text) setDefault(GENAI_SYSTEM_INSTRUCTIONS, text);
    } else if (name === EVENT_CHOICE) {
      legacyOutput.push({ role: 'assistant', content: blocksText(eventAttrs.message) });
    }
  }
  if (legacyInput.length > 0) setDefault(GENAI_INPUT_MESSAGES, legacyInput);
  if (legacyOutput.length > 0) setDefault(GENAI_OUTPUT_MESSAGES, legacyOutput);
  return merged;
}

/** Tool input and output from attributes, falling back to span events. */
export function toolIo(span: GenAiSpanLike, attrs: Attrs): [unknown, unknown] {
  let toolInput: unknown = attrs[TOOL_CALL_ARGUMENTS];
  let toolOutput: unknown = attrs[TOOL_CALL_RESULT];
  toolInput ??= toolPart(attrs[GENAI_INPUT_MESSAGES], 'tool_call', 'arguments');
  toolOutput ??= toolPart(attrs[GENAI_OUTPUT_MESSAGES], 'tool_call_response', 'response');
  for (const event of span.events ?? []) {
    const name = event.name ?? '';
    const eventAttrs = event.attributes ?? {};
    if (name === EVENT_TOOL_MESSAGE && toolInput == null) {
      toolInput = eventAttrs.content;
    } else if (name === EVENT_CHOICE && toolOutput == null) {
      toolOutput = eventAttrs.message;
    } else if (name === EVENT_OPERATION_DETAILS) {
      toolInput ??= toolPart(eventAttrs[GENAI_INPUT_MESSAGES], 'tool_call', 'arguments');
      toolOutput ??= toolPart(eventAttrs[GENAI_OUTPUT_MESSAGES], 'tool_call_response', 'response');
    }
  }
  return [parseJson(toolInput) ?? null, parseJson(toolOutput) ?? null];
}

function toolPart(raw: unknown, partType: string, field: string): unknown {
  const messages = parseJson(raw);
  if (!Array.isArray(messages)) return undefined;
  for (const message of messages) {
    const parts = isRecord(message) ? message.parts : undefined;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (isRecord(part) && part.type === partType && field in part) return part[field];
    }
  }
  return undefined;
}

/** Text of a serialized content-block list such as `[{"text": "hi"}]`. */
function blocksText(raw: unknown): string | null {
  const value = parseJson(raw);
  if (typeof value === 'string') return value || null;
  if (!Array.isArray(value)) return null;
  const texts = value
    .filter((b): b is Record<string, unknown> => isRecord(b) && typeof b.text === 'string' && b.text !== '')
    .map((b) => b.text as string);
  return texts.length > 0 ? texts.join('\n') : null;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value != null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Message text
// ---------------------------------------------------------------------------

function parseJsonArray(value: unknown): unknown[] | null {
  const parsed = parseJson(value);
  return Array.isArray(parsed) ? parsed : null;
}

export function extractTextFromParts(msg: Record<string, unknown>): string | null {
  const content = msg.content;
  if (typeof content === 'string') return content;
  const parts = msg.parts;
  if (!Array.isArray(parts)) return null;
  const textParts: string[] = [];
  for (const part of parts) {
    if (isRecord(part) && part.type === 'text') {
      const text = part.content;
      if (text) textParts.push(String(text));
    }
  }
  return textParts.length > 0 ? textParts.join('\n') : null;
}

/** The last user message with text; a tool result can also have role `user`. */
export function extractUserContent(attrs: Attrs): string | null {
  const messages = parseJsonArray(attrs[GENAI_INPUT_MESSAGES]);
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (isRecord(msg) && msg.role === 'user') {
      const text = extractTextFromParts(msg);
      if (text) return text;
    }
  }
  return null;
}

export function extractAiContent(attrs: Attrs): string | null {
  const messages = parseJsonArray(attrs[GENAI_OUTPUT_MESSAGES]);
  const first = messages?.[0];
  return isRecord(first) ? extractTextFromParts(first) : null;
}

export function extractSystemPrompt(attrs: Attrs): string | null {
  const rawAttr: unknown = attrs[GENAI_SYSTEM_INSTRUCTIONS];
  if (rawAttr == null) return null;
  let items: unknown[];
  if (typeof rawAttr === 'string') {
    try {
      const parsed: unknown = JSON.parse(rawAttr);
      if (!Array.isArray(parsed)) return rawAttr;
      items = parsed;
    } catch {
      return rawAttr;
    }
  } else if (Array.isArray(rawAttr)) {
    items = rawAttr;
  } else {
    return null;
  }
  const parts: string[] = [];
  for (const item of items) {
    if (isRecord(item) && 'content' in item) {
      if (item.content) parts.push(String(item.content));
    } else if (typeof item === 'string') {
      parts.push(item);
    }
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

function str(value: unknown): string | null {
  if (value == null) return null;
  const s = String(value);
  return s || null;
}

/** `[sessionId, userId, agentId]` carried by the span's own attributes. */
export function spanIdentity(attrs: Attrs): [string | null, string | null, string | null] {
  return [
    str(attrs[GENAI_CONVERSATION_ID]) ?? str(attrs[SESSION_ID_ATTR]),
    str(attrs[GENAI_ENDUSER_ID]) ?? str(attrs[USER_ID_ATTR]),
    str(attrs[AGENT_ID_ATTR]),
  ];
}

const _warnedOverrides = new Set<string>();
const _warnedStrandsScopes = new Set<string>();
const _warnedArns = new Set<string>();

/** @internal Reset the once-only warnings. For test isolation only. */
export function _resetGenAiSpanWarnings(): void {
  _warnedOverrides.clear();
  _warnedStrandsScopes.clear();
  _warnedArns.clear();
}

/**
 * Return `[sessionId, source]`.
 *
 * Order: the SDK session, `gen_ai.conversation.id`, `session.id`, any
 * `extra` `[source, value]` pairs, then an ID inherited from another span of
 * the same trace. Warns once per pair when the SDK session overrides a
 * different `gen_ai.conversation.id`.
 */
export function resolveSessionId(
  ctxSessionId: string | null | undefined,
  attrs: Attrs,
  options: {
    extra?: ReadonlyArray<readonly [SessionIdSource, string | null | undefined]>;
    inherited?: string | null;
  } = {},
): [string | null, SessionIdSource | null] {
  const conversationId = str(attrs[GENAI_CONVERSATION_ID]);
  if (ctxSessionId) {
    if (conversationId && conversationId !== ctxSessionId) {
      warnOverride(ctxSessionId, conversationId);
    }
    return [ctxSessionId, 'context'];
  }
  if (conversationId) return [conversationId, 'gen_ai.conversation.id'];
  const sessionAttr = str(attrs[SESSION_ID_ATTR]);
  if (sessionAttr) return [sessionAttr, 'session.id'];
  for (const [source, value] of options.extra ?? []) {
    if (value) return [value, source];
  }
  if (options.inherited) return [options.inherited, 'trace'];
  return [null, null];
}

function warnOverride(ctxSessionId: string, conversationId: string): void {
  const key = JSON.stringify([ctxSessionId, conversationId]);
  if (_warnedOverrides.has(key) || _warnedOverrides.size >= MAX_WARNINGS) return;
  _warnedOverrides.add(key);
  getLogger().warn(
    `An SDK session (${ctxSessionId}) overrides the span's gen_ai.conversation.id (${conversationId}); events use the SDK session ID. Open the session with sessionId=<conversation id> or drop it so the span's ID is used.`,
  );
}

export function warnMissingStrandsSession(span: GenAiSpanLike): void {
  const name = scopeName(span);
  if (_warnedStrandsScopes.has(name)) return;
  _warnedStrandsScopes.add(name);
  getLogger().warn(
    'Strands span has no gen_ai.conversation.id; each request becomes its own session. Set ' +
      "trace_attributes={'gen_ai.conversation.id': <conversation id>} on the Agent " +
      '(Strands 1.19+ copies it to every span).',
  );
}

export function deploymentEnvironment(span: GenAiSpanLike, attrs: Attrs): string | null {
  for (const source of [attrs, span.resource?.attributes ?? {}]) {
    for (const key of DEPLOYMENT_ENVIRONMENT_ATTRS) {
      const value = str(source[key]);
      if (value) return value;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Per-trace state
// ---------------------------------------------------------------------------

const UNSET = Symbol('UNSET');

interface TraceEntry {
  sessionId: string | null;
  userId: string | null;
  agentId: string | null;
  modelSpan: boolean;
  users: Set<string>;
  rootAgentId: string | null | typeof UNSET;
}

/** Bounded per-trace memory shared across spans of one trace. */
export class TraceState {
  private readonly _max: number;
  private readonly _traces = new Map<string, TraceEntry>();

  constructor(maxTraces: number = MAX_TRACES) {
    this._max = maxTraces;
  }

  private _entry(traceId: string): TraceEntry {
    let entry = this._traces.get(traceId);
    if (entry == null) {
      entry = {
        sessionId: null,
        userId: null,
        agentId: null,
        modelSpan: false,
        users: new Set(),
        rootAgentId: UNSET,
      };
      this._traces.set(traceId, entry);
      while (this._traces.size > this._max) {
        const oldest = this._traces.keys().next().value;
        if (oldest === undefined) break;
        this._traces.delete(oldest);
      }
    } else {
      this._traces.delete(traceId);
      this._traces.set(traceId, entry);
    }
    return entry;
  }

  noteIdentity(traceId: string | null | undefined, attrs: Attrs): void {
    if (!traceId) return;
    const [sessionId, userId, agentId] = spanIdentity(attrs);
    if (!(sessionId || userId || agentId)) return;
    const entry = this._entry(traceId);
    entry.sessionId ??= sessionId;
    entry.userId ??= userId;
    entry.agentId ??= agentId;
  }

  identity(traceId: string | null | undefined): [string | null, string | null, string | null] {
    const entry = traceId ? this._traces.get(traceId) : undefined;
    if (entry == null) return [null, null, null];
    return [entry.sessionId, entry.userId, entry.agentId];
  }

  markModelSpan(traceId: string | null | undefined): void {
    if (traceId) this._entry(traceId).modelSpan = true;
  }

  hasModelSpan(traceId: string | null | undefined): boolean {
    return Boolean(traceId && this._traces.get(traceId)?.modelSpan);
  }

  /**
   * True when `text` should emit a user message in this trace.
   *
   * The first agent to emit a user message in a trace becomes the trace's root
   * agent. Subsequent model spans from a different agent in the same trace are
   * suppressed unless `explicitUserSource` is true, while the root agent keeps
   * text-hash deduplication across tool loops.
   */
  firstUserMessage(
    traceId: string | null | undefined,
    text: string,
    opts?: { agentId?: string | null; explicitUserSource?: boolean },
  ): boolean {
    if (!traceId) return true;
    const digest = createHash('sha256').update(text, 'utf8').digest('hex');
    const entry = this._entry(traceId);
    const agentId = opts?.agentId ?? null;
    if (entry.rootAgentId === UNSET) {
      entry.rootAgentId = agentId;
    } else if (!opts?.explicitUserSource && agentId !== entry.rootAgentId) {
      return false;
    }
    if (entry.users.has(digest)) return false;
    entry.users.add(digest);
    return true;
  }

  /** Return the trace's root agent id when `agentId` belongs to a different sub-agent. */
  inferredParentAgent(
    traceId: string | null | undefined,
    agentId: string | null | undefined,
  ): string | null {
    if (!traceId || !agentId) return null;
    const entry = this._traces.get(traceId);
    if (entry == null) return null;
    const root = entry.rootAgentId === UNSET ? entry.agentId : entry.rootAgentId;
    if (typeof root === 'string' && root && root !== agentId) {
      return root;
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pricing aliases
// ---------------------------------------------------------------------------

/**
 * The model ID to price, or `null` when an ARN cannot be priced.
 *
 * `modelAliases` wins. Foundation-model and system inference profile ARNs
 * are priced by the model ID they carry; any other ARN warns once.
 */
export function pricingModelId(
  model: string,
  aliases: Readonly<Record<string, string>> | null | undefined,
): string | null {
  const alias = aliases != null && Object.hasOwn(aliases, model) ? aliases[model] : undefined;
  if (alias) return alias;
  const arn = parseBedrockArn(model);
  if (arn == null) return model;
  if (arn.selfDescribing) return arn.resourceId || null;
  if (_warnedArns.has(model) || _warnedArns.size >= MAX_WARNINGS) return null;
  _warnedArns.add(model);
  getLogger().warn(
    `Cost unavailable for Bedrock inference profile ARN ${model}; set modelAliases={ [arn]: "<base model id>" } on AmplitudeAgentExporter(...) or enableOtel(...)`,
  );
  return null;
}

// Framework names that instrumentation such as Strands writes to gen_ai.provider.name.
// They name the framework, not the model host, so they cannot scope a price.
const NON_MODEL_PROVIDERS: ReadonlySet<string> = new Set(['unknown', 'strands-agents']);

function isBedrockModel(model: string | null | undefined): boolean {
  if (!model) return false;
  return parseBedrockArn(model) != null || BEDROCK_MODEL_ID_RE.test(model);
}

/**
 * The `defaultProvider` to price `rawModel` with.
 *
 * `provider` is kept when it names a model host. `aws.bedrock` (the OTel name
 * for Bedrock) maps to `bedrock`, which genai-prices resolves to `aws`. A
 * framework name or `unknown` becomes `'bedrock'` for a Bedrock model, so
 * Bedrock rates apply. Other models get `undefined`, as before.
 */
export function pricingProvider(
  provider: string | null | undefined,
  rawModel: string | null | undefined,
): string | undefined {
  if (provider && !NON_MODEL_PROVIDERS.has(provider.toLowerCase())) {
    return provider.toLowerCase() === 'aws.bedrock' ? 'bedrock' : provider;
  }
  return isBedrockModel(rawModel) ? 'bedrock' : undefined;
}

// ---------------------------------------------------------------------------
// Error detection
// ---------------------------------------------------------------------------

const OTEL_STATUS_CODE_ERROR = 2;

/**
 * The span status message/description, else the last exception event message.
 *
 * Only real strings count, so non-string values are ignored.
 */
export function extractErrorMessage(span: GenAiSpanLike): string | null {
  const status = span.status;
  if (status) {
    if (typeof status.message === 'string' && status.message.length > 0) {
      return status.message;
    }
    if (typeof status.description === 'string' && status.description.length > 0) {
      return status.description;
    }
  }
  const events = span.events ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i];
    if (evt?.name === 'exception') {
      const msg = evt.attributes?.['exception.message'];
      if (typeof msg === 'string' && msg.length > 0) {
        return msg;
      }
    }
  }
  return null;
}

function hasErrorStatus(span: GenAiSpanLike): boolean {
  return (
    span.status?.code === OTEL_STATUS_CODE_ERROR ||
    span.status?.status_code === OTEL_STATUS_CODE_ERROR
  );
}

export interface SpanErrorInfo {
  isError: boolean;
  errorType: string | null;
  errorMessage: string | null;
}

/**
 * Whether a GenAI span failed, with its `error.type` and message.
 *
 * A span fails when it has `error.type`, an OTel ERROR status, or, on
 * `execute_tool` spans, `gen_ai.tool.status == "error"`. Strands sets
 * ERROR status without `error.type` when a tool returns an error result.
 */
export function extractSpanError(
  span: GenAiSpanLike,
  attrs: Attrs,
  operation: string | null | undefined,
): SpanErrorInfo {
  const rawType = attrs[GENAI_ERROR_TYPE];
  const errorType = rawType ? String(rawType) : null;
  const toolFailed =
    operation === OP_EXECUTE_TOOL &&
    String(attrs[GENAI_TOOL_STATUS] ?? '').toLowerCase() === 'error';
  if (errorType == null && !toolFailed && !hasErrorStatus(span)) {
    return { isError: false, errorType: null, errorMessage: null };
  }
  return {
    isError: true,
    errorType,
    errorMessage: extractErrorMessage(span) ?? errorType,
  };
}
