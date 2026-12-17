/**
 * OpenTelemetry integration — maps GenAI OTEL spans to Amplitude events.
 *
 * Provides AmplitudeAgentExporter (SpanExporter) that converts
 * OpenTelemetry spans with GenAI semantic conventions into
 * Amplitude [Agent] events.
 */

import { randomUUID } from 'node:crypto';
import type { AmplitudeAI } from '../client.js';
import {
  PROP_IDLE_TIMEOUT_MINUTES,
  PROP_PARENT_AGENT_ID,
  PROP_PARENT_SPAN_ID,
} from '../core/constants.js';
import type { PrivacyConfig } from '../core/privacy.js';
import {
  AMP_MESSAGE_SOURCE,
  AMP_PARENT_AGENT_ID,
  GENAI_REASONING_OUTPUT_TOKENS,
  GENAI_USAGE_COST,
} from '../otel/conventions.js';
import {
  AGENT_OPERATIONS,
  MODEL_OPERATIONS,
  PROP_SESSION_ID_SOURCE,
  TraceState,
  USER_ID_ATTR,
  cacheTokens,
  deploymentEnvironment,
  extractAiContent,
  extractSpanError,
  extractSystemPrompt,
  extractUserContent,
  isEventLoopCycle,
  isStrandsSpan,
  looksLikeModelCall,
  pricingModelId,
  pricingProvider,
  resolveSessionId,
  toolIo,
  validateIdleTimeout,
  warnMissingStrandsSession,
  withEventContent,
} from '../otel/genai-spans.js';
import { claimSpan } from '../otel/span-claims.js';
import { calculateCost } from '../utils/costs.js';

const TOOL_OPERATIONS: ReadonlySet<string> = new Set(['tool', 'tool_call', 'execute_tool']);
const EMBEDDING_OPERATIONS: ReadonlySet<string> = new Set(['embedding', 'embeddings']);
const KNOWN_OPERATIONS: ReadonlySet<string> = new Set([
  ...MODEL_OPERATIONS,
  ...AGENT_OPERATIONS,
  ...TOOL_OPERATIONS,
  ...EMBEDDING_OPERATIONS,
]);

export interface ExporterOptions {
  amplitudeAI: AmplitudeAI;
  /**
   * User ID for spans without an `amplitude.user_id`, `enduser.id` or
   * `user.id` attribute, on the span or another span of its trace in the
   * same export batch. When unset, such spans are sent with an anonymous
   * device ID derived from the span's trace ID (one per trace), never a
   * shared constant.
   */
  defaultUserId?: string;
  privacyConfig?: PrivacyConfig | null;
  /**
   * If set, only process spans whose instrumentation scope name is in this set.
   * By default any span with `gen_ai.*` attributes is processed.
   */
  allowedScopes?: ReadonlySet<string> | string[] | null;
  /** Instrumentation scope names to ignore (e.g. `['fastapi', 'sqlalchemy']`). */
  blockedScopes?: ReadonlySet<string> | string[] | null;
  /**
   * Maps a model ID the SDK cannot price, such as a Bedrock application
   * inference profile ARN, to the base model ID used for the cost lookup.
   * `[Agent] Model Name` keeps the ID on the span.
   */
  modelAliases?: Readonly<Record<string, string>> | null;
  /**
   * Sets `[Agent] Session Idle Timeout Minutes` on every event: the session
   * closes after this many idle minutes (`0`-`129600`), or `-1` to close
   * only on an explicit Session End.
   */
  idleTimeoutMinutes?: number | null;
}

interface OTELSpan {
  name: string;
  kind?: number;
  attributes?: Record<string, unknown>;
  startTimeUnixNano?: bigint | number;
  endTimeUnixNano?: bigint | number;
  status?: { code?: number; message?: string };
  parentSpanId?: string;
  spanContext?: () => { traceId: string; spanId: string };
  instrumentationScope?: { name?: string };
  instrumentationLibrary?: { name?: string };
  events?: Array<{ name?: string; attributes?: Record<string, unknown> }>;
  resource?: { attributes?: Record<string, unknown> };
}

export class AmplitudeAgentExporter {
  private _ai: AmplitudeAI;
  private _defaultUserId: string | null;
  private _privacyConfig: PrivacyConfig | null;
  private _allowedScopes: Set<string> | null;
  private _blockedScopes: Set<string>;
  private _modelAliases: Readonly<Record<string, string>>;
  private _idleTimeoutMinutes: number | null;
  private _traceState = new TraceState();

  constructor(options: ExporterOptions) {
    this._ai = options.amplitudeAI;
    this._defaultUserId = options.defaultUserId ?? null;
    this._privacyConfig = options.privacyConfig ?? null;
    this._allowedScopes =
      options.allowedScopes == null
        ? null
        : new Set(
            options.allowedScopes instanceof Set
              ? options.allowedScopes
              : options.allowedScopes,
          );
    this._blockedScopes = new Set(
      options.blockedScopes == null
        ? []
        : options.blockedScopes instanceof Set
          ? options.blockedScopes
          : options.blockedScopes,
    );
    this._modelAliases = { ...(options.modelAliases ?? {}) };
    this._idleTimeoutMinutes = validateIdleTimeout(options.idleTimeoutMinutes);
  }

  export(
    spans: OTELSpan[],
    resultCallback: (result: { code: number }) => void,
  ): void {
    // Children end before their parent, so a parent that carries the
    // conversation and user is seen first only when it shares the batch.
    for (const span of spans) {
      try {
        this._traceState.noteIdentity(span.spanContext?.().traceId, span.attributes ?? {});
      } catch {
        // identity is best-effort
      }
    }
    for (const span of spans) {
      try {
        if (!this._shouldProcess(span)) continue;
        this._processSpan(span);
      } catch {
        // Skip individual span failures
      }
    }
    resultCallback({ code: 0 });
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    this._ai.flush();
    return Promise.resolve();
  }

  private _shouldProcess(span: OTELSpan): boolean {
    const scopeName =
      span.instrumentationScope?.name ??
      span.instrumentationLibrary?.name ??
      '';

    if (scopeName && this._blockedScopes.has(scopeName)) {
      return false;
    }
    if (this._allowedScopes != null) {
      if (!scopeName || !this._allowedScopes.has(scopeName)) {
        return false;
      }
    }

    const attrs = span.attributes ?? {};
    return Object.keys(attrs).some((k) => k.startsWith('gen_ai.'));
  }

  private _processSpan(span: OTELSpan): void {
    const attrs = withEventContent(span, { ...(span.attributes ?? {}) });
    const providerName =
      (attrs['gen_ai.provider.name'] as string | undefined) ??
      (attrs['gen_ai.system'] as string | undefined);

    if (!providerName) return; // Not a GenAI span

    const operation = String(
      attrs['gen_ai.operation.name'] ?? attrs['gen_ai.operation'] ?? '',
    );
    const strands = isStrandsSpan(span);
    const spanCtx = span.spanContext?.();
    const otelTraceKey = spanCtx?.traceId || null;

    // Cycle spans and spans with no model call carry nothing to emit, and an
    // agent span's usage repeats its model spans', which already emitted.
    if (isEventLoopCycle(span, attrs)) return;
    if (
      AGENT_OPERATIONS.has(operation) &&
      (strands || this._traceState.hasModelSpan(otelTraceKey))
    ) {
      return;
    }
    if (!KNOWN_OPERATIONS.has(operation) && !looksLikeModelCall(attrs)) return;

    const startNanos = Number(span.startTimeUnixNano ?? 0);
    const endNanos = Number(span.endTimeUnixNano ?? 0);
    const latencyMs = (endNanos - startNanos) / 1_000_000;
    const { isError, errorType, errorMessage } = extractSpanError(span, attrs, operation);
    if (!claimSpan(this._ai.amplitude, spanCtx?.traceId, spanCtx?.spanId)) {
      return;
    }
    const [inheritedSession, inheritedUser, inheritedAgent] =
      this._traceState.identity(otelTraceKey);
    // Spans are exported in batches outside any request context, so identity
    // comes from span attributes. Without them, fall back to an anonymous
    // identity scoped to the span's trace rather than a constant shared ID.
    const runKey = spanCtx?.traceId || randomUUID();
    const userId =
      _normalizeOtelString(attrs['amplitude.user_id']) ??
      _normalizeOtelString(attrs['enduser.id']) ??
      _normalizeOtelString(attrs[USER_ID_ATTR]) ??
      inheritedUser ??
      this._defaultUserId ??
      undefined;
    const deviceId =
      _normalizeOtelString(attrs['amplitude.device_id']) ??
      (userId == null ? `otel-${runKey}` : undefined);
    const [resolvedSessionId, sessionSource] = resolveSessionId(
      _normalizeOtelString(attrs['amplitude.session_id']),
      attrs,
      { inherited: inheritedSession },
    );
    if (strands && !resolvedSessionId && MODEL_OPERATIONS.has(operation)) {
      warnMissingStrandsSession(span);
    }
    const sessionId = resolvedSessionId ?? `otel-${runKey}`;
    const ownAgentId = _normalizeOtelString(attrs['gen_ai.agent.id']);
    const agentId = ownAgentId ?? inheritedAgent ?? undefined;
    const parentAgentId =
      _normalizeOtelString(attrs[AMP_PARENT_AGENT_ID]) ??
      this._traceState.inferredParentAgent(otelTraceKey, agentId) ??
      undefined;
    const env = deploymentEnvironment(span, attrs) ?? undefined;
    const eventProperties: Record<string, unknown> = {};
    if (sessionSource) eventProperties[PROP_SESSION_ID_SOURCE] = sessionSource;
    if (parentAgentId) eventProperties[PROP_PARENT_AGENT_ID] = parentAgentId;
    if (span.parentSpanId) eventProperties[PROP_PARENT_SPAN_ID] = span.parentSpanId;
    if (this._idleTimeoutMinutes != null) {
      eventProperties[PROP_IDLE_TIMEOUT_MINUTES] = this._idleTimeoutMinutes;
    }
    const identity = {
      userId,
      deviceId,
      sessionId,
      traceId: spanCtx?.traceId,
      agentId,
      parentAgentId,
      env,
      eventProperties: Object.keys(eventProperties).length > 0 ? eventProperties : undefined,
      privacyConfig: this._privacyConfig,
    };

    // Prefer response.model (actual versioned model) over request.model
    const modelName = String(
      attrs['gen_ai.response.model'] ??
        attrs['gen_ai.request.model'] ??
        'unknown',
    );
    const authoritativeCostUsd = _toOtelCost(attrs[GENAI_USAGE_COST]);
    const inputTokens = _toOtelNumber(attrs['gen_ai.usage.input_tokens']);
    const outputTokens = _toOtelNumber(attrs['gen_ai.usage.output_tokens']);
    const isEmbedding = EMBEDDING_OPERATIONS.has(operation);
    const pricingModel =
      authoritativeCostUsd == null &&
      modelName !== 'unknown' &&
      inputTokens != null &&
      (outputTokens != null || isEmbedding)
        ? pricingModelId(modelName, this._modelAliases)
        : null;
    const defaultProvider = pricingProvider(providerName, modelName);

    if (TOOL_OPERATIONS.has(operation)) {
      const [toolInput, toolOutput] = toolIo(span, attrs);
      this._ai.trackToolCall({
        ...identity,
        toolName: String(attrs['gen_ai.tool.name'] ?? span.name ?? 'tool'),
        latencyMs,
        success: !isError,
        input:
          attrs['gen_ai.tool.arguments'] ??
          attrs['gen_ai.request.prompt'] ??
          toolInput ??
          undefined,
        output: attrs['gen_ai.response.text'] ?? toolOutput ?? undefined,
        errorMessage: errorMessage ?? undefined,
        errorType: errorType ?? undefined,
      });
      return;
    }

    if (isEmbedding) {
      let embeddingCostUsd = authoritativeCostUsd;
      if (embeddingCostUsd == null && pricingModel != null && pricingModel !== modelName) {
        try {
          embeddingCostUsd =
            calculateCost({
              modelName: pricingModel,
              inputTokens: inputTokens ?? 0,
              outputTokens: 0,
              defaultProvider,
            }) ?? undefined;
        } catch {
          // cost calculation is best-effort
        }
      }
      this._ai.trackEmbedding({
        ...identity,
        model: modelName,
        provider: providerName,
        latencyMs,
        inputTokens,
        dimensions:
          (attrs['gen_ai.embedding.vector_size'] as number | undefined) ??
          (attrs['gen_ai.response.embedding_dimensions'] as
            | number
            | undefined) ??
          (attrs['gen_ai.embeddings.dimension.count'] as number | undefined),
        totalCostUsd: embeddingCostUsd,
      });
      return;
    }

    if (MODEL_OPERATIONS.has(operation) || operation === '') {
      // In a tool loop every model span repeats the history, so a user
      // message is sent once per trace.
      this._traceState.markModelSpan(otelTraceKey);
      const userContent = extractUserContent(attrs);
      const explicitMsgSource = _normalizeOtelString(attrs[AMP_MESSAGE_SOURCE]);
      const explicitUserSource = explicitMsgSource === 'user';
      if (
        userContent &&
        this._traceState.firstUserMessage(otelTraceKey, userContent, {
          agentId: ownAgentId,
          explicitUserSource,
        })
      ) {
        const userEventProps =
          explicitMsgSource != null
            ? { ...identity.eventProperties, '[Agent] Message Source': explicitMsgSource }
            : identity.eventProperties;
        this._ai.trackUserMessage({
          ...identity,
          eventProperties: userEventProps,
          content: userContent,
        });
      }
    }

    const totalTokens =
      inputTokens != null || outputTokens != null
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : undefined;
    const [rawCacheRead, rawCacheCreation] = cacheTokens(attrs);
    const cacheReadTokens = _toOtelNumber(rawCacheRead);
    const cacheCreationTokens = _toOtelNumber(rawCacheCreation);
    const reasoningTokens = _toOtelNumber(
      attrs[GENAI_REASONING_OUTPUT_TOKENS],
    );

    let costUsd = authoritativeCostUsd;
    if (costUsd == null && pricingModel != null && outputTokens != null) {
      try {
        const computed = calculateCost({
          modelName: pricingModel,
          inputTokens: inputTokens ?? 0,
          outputTokens,
          reasoningTokens: reasoningTokens ?? 0,
          cacheReadInputTokens: cacheReadTokens ?? 0,
          cacheCreationInputTokens: cacheCreationTokens ?? 0,
          defaultProvider,
        });
        if (computed != null) costUsd = computed;
      } catch {
        // cost calculation is best-effort
      }
    }

    this._ai.trackAiMessage({
      ...identity,
      content: String(attrs['gen_ai.response.text'] ?? extractAiContent(attrs) ?? ''),
      model: modelName,
      provider: providerName,
      latencyMs,
      inputTokens,
      outputTokens,
      totalTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheCreationTokens,
      totalCostUsd: costUsd,
      finishReason: _normalizeFinishReason(
        attrs['gen_ai.response.finish_reasons'],
      ),
      isError,
      errorMessage: errorMessage ?? undefined,
      errorType: errorType ?? undefined,
      systemPrompt: extractSystemPrompt(attrs),
      temperature: _toOtelNumber(attrs['gen_ai.request.temperature']),
      maxOutputTokens: _toOtelNumber(attrs['gen_ai.request.max_tokens']),
      topP: _toOtelNumber(attrs['gen_ai.request.top_p']),
    });
  }
}

export const AmplitudeGenAIExporter = AmplitudeAgentExporter;
export const AmplitudeSpanExporter = AmplitudeAgentExporter;

function _normalizeFinishReason(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value[0];
    return typeof first === 'string' ? first : undefined;
  }
  return undefined;
}

function _toOtelNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}

function _toOtelCost(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function _normalizeOtelString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}
