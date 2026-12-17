/**
 * Unified span → event mapper for Amplitude AI SDK.
 *
 * SpanEventMapper is the single place that decides which [Agent] event type
 * to emit and which properties to populate, regardless of how the span was
 * created (provider wrapper, @observe, external OTEL instrumentor, or manual span).
 */

import {
  agentContextPropertiesFromAttributes,
  sessionAgentContextProperties,
} from '../agent-context-properties.js';
import { getActiveContext, type SessionContext } from '../context.js';
import {
  PROP_AGENT_ID,
  PROP_AGENT_VERSION,
  PROP_COMPONENT_TYPE,
  PROP_CUSTOMER_ORG_ID,
  PROP_ENV,
  PROP_IDLE_TIMEOUT_MINUTES,
  PROP_PARENT_AGENT_ID,
  PROP_PARENT_SPAN_ID,
  PROP_PROMPT_ID,
  PROP_SPAN_ID,
  PROP_TOOL_OWNER,
  PROP_TOOL_TYPE,
  PROP_TAGS as CONST_PROP_TAGS,
  PROP_STACK_TRACE as CONST_PROP_STACK_TRACE,
  PROP_GIT_SHA as CONST_PROP_GIT_SHA,
  PROP_GIT_REF as CONST_PROP_GIT_REF,
  PROP_GIT_REPO as CONST_PROP_GIT_REPO,
  PROP_ERROR_SOURCE as CONST_PROP_ERROR_SOURCE,
  PROP_SPAN_KIND as CONST_PROP_SPAN_KIND,
} from '../core/constants.js';
import { experimentProperties } from '../core/experiments.js';
import { PrivacyConfig, redactPiiPatterns } from '../core/privacy.js';
import { getGitMetadata } from '../utils/git_metadata.js';
import {
  trackAiMessage,
  trackEmbedding,
  trackSessionEnd,
  trackSpan,
  trackToolCall,
  trackUserMessage,
} from '../core/tracking.js';
import type { AmplitudeClientLike } from '../types.js';
import { claimSpan } from './span-claims.js';
import { calculateCost } from '../utils/costs.js';
import { getLogger } from '../utils/logger.js';
import {
  AMP_AGENT_DESCRIPTION,
  AMP_AGENT_ID,
  AMP_AGENT_VERSION,
  AMP_CONTEXT,
  AMP_CUSTOMER_ORG_ID,
  AMP_ENV,
  AMP_ERROR_SOURCE,
  AMP_EVENT_TYPE,
  AMP_GIT_REF,
  AMP_GIT_REPO,
  AMP_GIT_SHA,
  AMP_INPUT_STATE,
  AMP_OUTPUT_STATE,
  AMP_MESSAGE_SOURCE,
  AMP_PARENT_AGENT_ID,
  AMP_SKIP_AUTO_USER_TRACKING,
  AMP_SPAN_KIND,
  AMP_STACK_TRACE,
  AMP_TAGS,
  AMP_TOOL_OWNER,
  AMP_TOOL_TYPE,
  EVENT_TYPE_AI_RESPONSE,
  EVENT_TYPE_EMBEDDING,
  EVENT_TYPE_SESSION_END,
  EVENT_TYPE_TOOL_CALL,
  EVENT_TYPE_USER_MESSAGE,
  GENAI_AGENT_ID,
  GENAI_AGENT_NAME,
  GENAI_EMBEDDING_DIMENSIONS,
  GENAI_ENDUSER_ID,
  GENAI_FINISH_REASONS,
  GENAI_INPUT_TOKENS,
  GENAI_OPERATION_NAME,
  GENAI_OUTPUT_TOKENS,
  GENAI_PROVIDER_NAME,
  GENAI_REASONING_OUTPUT_TOKENS,
  GENAI_REQUEST_MAX_TOKENS,
  GENAI_REQUEST_MODEL,
  GENAI_REQUEST_TEMPERATURE,
  GENAI_REQUEST_TOP_P,
  GENAI_RESPONSE_MODEL,
  GENAI_RESPONSE_ID,
  GENAI_USAGE_COST,
  GENAI_TOOL_NAME,
  OP_CREATE_AGENT,
  OP_EMBEDDINGS,
  OP_EXECUTE_TOOL,
  OP_INVOKE_AGENT,
  SPAN_KIND_AGENT,
  SPAN_KIND_LLM,
  SPAN_KIND_SESSION,
  SPAN_KIND_TOOL,
  STATSIG_CUSTOM_IDS,
  STATSIG_PROMPT_NAME,
  STATSIG_PROMPT_VERSION,
  STATSIG_PROMPT_VERSION_NAME,
  STATSIG_USER_ID,
  statsigSessionId,
} from './conventions.js';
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
} from './genai-spans.js';

const logger = getLogger();

const PROP_TAGS = CONST_PROP_TAGS;
const PROP_GIT_SHA = CONST_PROP_GIT_SHA;
const PROP_GIT_REF = CONST_PROP_GIT_REF;
const PROP_GIT_REPO = CONST_PROP_GIT_REPO;
const PROP_STACK_TRACE = CONST_PROP_STACK_TRACE;
const PROP_ERROR_SOURCE_PROP = CONST_PROP_ERROR_SOURCE;
const PROP_SPAN_KIND_PROP = CONST_PROP_SPAN_KIND;

export interface OtelSpanEvent {
  name?: string;
  attributes?: Record<string, unknown>;
}

export interface OtelSpan {
  name?: string;
  attributes?: Record<string, unknown>;
  startTime?: [number, number]; // hrtime tuple
  endTime?: [number, number];
  start_time?: number; // nanoseconds (alternate format)
  end_time?: number;
  startTimeUnixNano?: bigint | number;
  endTimeUnixNano?: bigint | number;
  status?: { code?: number; message?: string };
  context?: { trace_id?: number; span_id?: number; traceId?: string; spanId?: string };
  spanContext?: () => { traceId?: string; spanId?: string };
  parent?: { span_id?: number; spanId?: string };
  parentSpanId?: string;
  events?: OtelSpanEvent[];
  resource?: { attributes?: Record<string, unknown> };
  instrumentationScope?: { name?: string };
  instrumentationLibrary?: { name?: string };
}

/**
 * Which spans become events. `'genai'` (default) maps only spans carrying a
 * `gen_ai.*` or `amplitude.*` attribute; `'all'` also maps every other span
 * in the process (HTTP, DB, ...) as `[Agent] Span`.
 */
export type OtelSpanFilter = 'genai' | 'all';

export interface SpanEventMapperOptions {
  amplitude: AmplitudeClientLike;
  defaultUserId?: string | null;
  defaultDeviceId?: string | null;
  privacyConfig?: PrivacyConfig | null;
  otelSpanFilter?: OtelSpanFilter;
  /**
   * Maps a model ID the SDK cannot price, such as a Bedrock application
   * inference profile ARN, to the base model ID used for the cost lookup.
   * `[Agent] Model Name` keeps the span's ID.
   */
  modelAliases?: Readonly<Record<string, string>> | null;
  /**
   * Sets `[Agent] Session Idle Timeout Minutes` on every mapped event: the
   * session closes after this many idle minutes (`0`-`129600`), or `-1` to
   * close only on an explicit Session End.
   */
  idleTimeoutMinutes?: number | null;
}

export class SpanEventMapper {
  private readonly _amplitude: AmplitudeClientLike;
  private readonly _defaultUserId: string | null;
  private readonly _defaultDeviceId: string | null;
  private readonly _privacyConfig: PrivacyConfig;
  private readonly _spanFilter: OtelSpanFilter;
  private readonly _modelAliases: Readonly<Record<string, string>>;
  private readonly _idleTimeoutMinutes: number | null;
  private readonly _traceState = new TraceState();

  constructor(options: SpanEventMapperOptions) {
    this._amplitude = options.amplitude;
    this._defaultUserId = options.defaultUserId ?? null;
    this._defaultDeviceId = options.defaultDeviceId ?? null;
    this._modelAliases = { ...(options.modelAliases ?? {}) };
    this._idleTimeoutMinutes = validateIdleTimeout(options.idleTimeoutMinutes);
    // No config means no consent to capture content.
    this._spanFilter = options.otelSpanFilter === 'all' ? 'all' : 'genai';
    this._privacyConfig =
      options.privacyConfig ??
      new PrivacyConfig({ privacyMode: true, contentMode: 'metadata_only' });
  }

  mapAndTrack(span: OtelSpan): void {
    try {
      this._mapAndTrackInner(span);
    } catch (e) {
      logger.debug(`Failed to map OTEL span to Amplitude event: ${e}`);
    }
  }

  /**
   * Remember the conversation, user and agent a starting span carries.
   *
   * A parent span ends after its children, so its identity is captured at
   * start for children that carry none of their own.
   */
  observeStart(span: OtelSpan): void {
    try {
      this._traceState.noteIdentity(this._extractOtelTraceId(span), span.attributes ?? {});
    } catch (e) {
      logger.debug(`Failed to read OTEL span identity: ${e}`);
    }
  }

  private _mapAndTrackInner(span: OtelSpan): void {
    let attrs: Record<string, unknown> = { ...(span.attributes ?? {}) };
    if (
      this._spanFilter === 'genai' &&
      !Object.keys(attrs).some(
        (k) => k.startsWith('gen_ai.') || k.startsWith('amplitude.'),
      )
    ) {
      return;
    }
    attrs = withEventContent(span, attrs);
    const operation = String(attrs[GENAI_OPERATION_NAME] ?? '');
    const strands = isStrandsSpan(span);
    const otelTraceKey = this._extractOtelTraceId(span);
    // Cycle spans carry no model call of their own, and an agent span's
    // usage repeats its model spans', which already emitted.
    if (attrs[AMP_EVENT_TYPE] == null && attrs[AMP_SPAN_KIND] == null) {
      if (isEventLoopCycle(span, attrs)) return;
      if (
        AGENT_OPERATIONS.has(operation) &&
        (strands || this._traceState.hasModelSpan(otelTraceKey))
      ) {
        return;
      }
    }
    const ctx = getActiveContext();

    if (ctx?.trackerManaged) {
      logger.debug('Skipping span — trackerManaged context is active');
      return;
    }

    const [inheritedSession, inheritedUser, inheritedAgent] =
      this._traceState.identity(otelTraceKey);
    const userId = this._resolveUserId(attrs, ctx, inheritedUser);
    const deviceId = ctx?.deviceId ?? this._defaultDeviceId;
    if (!userId && !deviceId) {
      logger.warn('No user_id or device_id available, skipping span mapping');
      return;
    }
    if (
      !claimSpan(
        this._amplitude,
        this._extractOtelTraceId(span),
        this._extractOtelSpanId(span),
      )
    ) {
      return;
    }

    // A Statsig AI SDK span carries the conversation in statsig.custom_ids
    // rather than gen_ai.conversation.id.
    const [sessionId, sessionSource] = resolveSessionId(ctx?.sessionId, attrs, {
      extra: [['statsig', statsigSessionId(attrs[STATSIG_CUSTOM_IDS])]],
      inherited: inheritedSession,
    });
    if (strands && !sessionId && MODEL_OPERATIONS.has(operation)) {
      warnMissingStrandsSession(span);
    }
    let traceId = ctx?.traceId ?? null;
    if (!traceId) traceId = otelTraceKey;
    const turnId = ctx?.nextTurnId() ?? null;
    let agentId = ctx?.agentId ?? strOrNull(attrs[AMP_AGENT_ID]);
    let parentAgentId = ctx?.parentAgentId ?? strOrNull(attrs[AMP_PARENT_AGENT_ID]);
    const env =
      ctx?.env ?? strOrNull(attrs[AMP_ENV]) ?? deploymentEnvironment(span, attrs);
    const customerOrgId = ctx?.customerOrgId ?? strOrNull(attrs[AMP_CUSTOMER_ORG_ID]);
    // Span-level version first; a Statsig config version is a release, so the
    // Statsig AI SDK's prompt version attributes are the vendor fallback.
    const agentVersion =
      ctx?.agentVersion ??
      strOrNull(attrs[AMP_AGENT_VERSION]) ??
      strOrNull(attrs[STATSIG_PROMPT_VERSION]) ??
      strOrNull(attrs[STATSIG_PROMPT_VERSION_NAME]);
    const contextDict = ctx?.context ?? this._parseContextAttr(attrs[AMP_CONTEXT]);
    const groups = ctx?.groups ?? null;
    const description = ctx?.description ?? strOrNull(attrs[AMP_AGENT_DESCRIPTION]);

    // GenAI fields
    const model = String(attrs[GENAI_RESPONSE_MODEL] ?? attrs[GENAI_REQUEST_MODEL] ?? 'unknown');
    const provider = String(attrs[GENAI_PROVIDER_NAME] ?? (attrs['gen_ai.system'] as string | undefined) ?? 'unknown');
    const providerRequestId = strOrNull(attrs[GENAI_RESPONSE_ID]);
    const inputTokens = safeInt(attrs[GENAI_INPUT_TOKENS]);
    const outputTokens = safeInt(attrs[GENAI_OUTPUT_TOKENS]);
    const totalTokens = inputTokens != null || outputTokens != null
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : null;
    const [rawCacheRead, rawCacheCreation] = cacheTokens(attrs);
    const cacheReadInputTokens = safeInt(rawCacheRead);
    const cacheCreationInputTokens = safeInt(rawCacheCreation);
    const reasoningTokens = safeInt(attrs[GENAI_REASONING_OUTPUT_TOKENS]);
    const finishReasons = attrs[GENAI_FINISH_REASONS];
    const finishReason = Array.isArray(finishReasons) && finishReasons.length > 0
      ? String(finishReasons[0])
      : typeof finishReasons === 'string' ? finishReasons : null;
    const explicitType = strOrNull(attrs[AMP_EVENT_TYPE]);
    const isEmbedding =
      explicitType === EVENT_TYPE_EMBEDDING ||
      (explicitType == null && operation === OP_EMBEDDINGS);

    const latencyMs = this._computeLatencyMs(span);

    let costUsd = safeCostFloat(attrs[GENAI_USAGE_COST]);
    const pricingModel =
      costUsd == null && inputTokens != null && (outputTokens != null || isEmbedding)
        ? pricingModelId(model, this._modelAliases)
        : null;
    if (pricingModel && outputTokens != null) {
      try {
        costUsd = calculateCost({
          modelName: pricingModel,
          inputTokens: inputTokens ?? 0,
          outputTokens: outputTokens ?? 0,
          reasoningTokens: reasoningTokens ?? 0,
          cacheReadInputTokens: cacheReadInputTokens ?? 0,
          cacheCreationInputTokens: cacheCreationInputTokens ?? 0,
          defaultProvider: pricingProvider(provider, model),
        });
      } catch {
        // cost calculation best-effort
      }
    }

    const { isError, errorType, errorMessage } = extractSpanError(span, attrs, operation);
    const temperature = safeFloat(attrs[GENAI_REQUEST_TEMPERATURE]);
    const maxTokens = safeInt(attrs[GENAI_REQUEST_MAX_TOKENS]);
    const topP = safeFloat(attrs[GENAI_REQUEST_TOP_P]);

    const userContent = extractUserContent(attrs);
    const aiContent = extractAiContent(attrs);
    const systemPrompt = extractSystemPrompt(attrs);
    const skipAutoUser = (ctx?.skipAutoUserTracking ?? false) || Boolean(attrs[AMP_SKIP_AUTO_USER_TRACKING]);

    const otelAgentId = attrs[GENAI_AGENT_ID] || inheritedAgent;
    const otelAgentName = attrs[GENAI_AGENT_NAME];
    if (otelAgentId && !agentId) {
      agentId = String(otelAgentId);
    }
    const spanAgentId =
      strOrNull(attrs[GENAI_AGENT_ID]) ?? strOrNull(attrs[AMP_AGENT_ID]) ?? ctx?.agentId ?? null;
    if (!parentAgentId) {
      parentAgentId = this._traceState.inferredParentAgent(otelTraceKey, spanAgentId);
    }

    const extraProps = this._buildExtraProperties(attrs, {
      agentId,
      parentAgentId,
      env,
      customerOrgId,
      agentVersion,
      contextDict,
      otelAgentName: otelAgentName != null ? String(otelAgentName) : null,
      span,
      sessionContext: ctx,
    });
    if (sessionSource) extraProps[PROP_SESSION_ID_SOURCE] = sessionSource;
    if (this._idleTimeoutMinutes != null) {
      extraProps[PROP_IDLE_TIMEOUT_MINUTES] = this._idleTimeoutMinutes;
    }

    const shared = {
      amplitude: this._amplitude,
      userId: userId ?? undefined,
      deviceId: deviceId ?? undefined,
      sessionId: sessionId ?? undefined,
      traceId: traceId ?? '',
      agentId: agentId ?? undefined,
      parentAgentId: parentAgentId ?? undefined,
      customerOrgId: customerOrgId ?? undefined,
      agentVersion: agentVersion ?? undefined,
      description: description ?? undefined,
      context: contextDict ?? undefined,
      env: env ?? undefined,
      groups: groups ?? undefined,
      providerRequestId: providerRequestId ?? undefined,
      privacyConfig: this._privacyConfig,
    };

    // --- Routing priority ---
    // 1. amplitude.event.type explicit override
    if (explicitType) {
      this._routeExplicitType(explicitType, attrs, span, shared, extraProps, {
        model, provider, latencyMs, inputTokens, outputTokens, totalTokens,
        cacheReadInputTokens, cacheCreationInputTokens, reasoningTokens, costUsd, isError,
        errorMessage, errorType, finishReason, temperature, maxTokens, topP,
        userContent, aiContent, systemPrompt, turnId, skipAutoUser, pricingModel,
      });
      return;
    }

    // 2. gen_ai.operation.name → standard GenAI routing
    if (operation) {
      this._routeGenaiOperation(operation, attrs, span, shared, extraProps, {
        model, provider, latencyMs, inputTokens, outputTokens, totalTokens,
        cacheReadInputTokens, cacheCreationInputTokens, reasoningTokens, costUsd, isError,
        errorMessage, errorType, finishReason, temperature, maxTokens, topP,
        userContent, aiContent, systemPrompt, turnId, skipAutoUser, pricingModel,
        otelTraceKey,
      });
      return;
    }

    // 3. amplitude.span.kind → Amplitude-specific routing
    const spanKind = strOrNull(attrs[AMP_SPAN_KIND]);
    if (spanKind) {
      this._routeSpanKind(spanKind, attrs, span, shared, extraProps, {
        model, provider, latencyMs, inputTokens, outputTokens, totalTokens,
        cacheReadInputTokens, cacheCreationInputTokens, reasoningTokens, costUsd, isError,
        errorMessage, errorType, finishReason, temperature, maxTokens, topP,
        userContent, aiContent, systemPrompt, turnId, pricingModel,
      });
      return;
    }

    // 4. Fallback
    const hasGenai =
      Object.keys(attrs).some((k) => k.startsWith('gen_ai.')) && looksLikeModelCall(attrs);
    if (hasGenai) {
      trackAiMessage({
        ...shared,
        modelName: model,
        provider,
        responseContent: aiContent ?? '',
        latencyMs,
        turnId: turnId ?? 1,
        inputTokens,
        outputTokens,
        totalTokens,
        cacheReadInputTokens,
        cacheCreationInputTokens,
        reasoningTokens,
        totalCostUsd: costUsd,
        isError,
        errorMessage,
        errorType,
        finishReason,
        eventProperties: Object.keys(extraProps).length > 0 ? extraProps : undefined,
      });
    } else {
      const spanName = span.name ?? '';
      trackSpan({
        ...shared,
        spanName,
        latencyMs,
        isError,
        errorMessage,
        errorType,
        turnId,
        eventProperties: Object.keys(extraProps).length > 0 ? extraProps : undefined,
      });
    }
  }

  // ------------------------------------------------------------------
  // Routing: amplitude.event.type explicit override
  // ------------------------------------------------------------------

  private _routeExplicitType(
    eventType: string,
    attrs: Record<string, unknown>,
    span: OtelSpan,
    shared: Record<string, unknown>,
    extraProps: Record<string, unknown>,
    fields: RoutingFields & { errorType: string | null; skipAutoUser: boolean },
  ): void {
    const ep = Object.keys(extraProps).length > 0 ? extraProps : undefined;

    if (eventType === EVENT_TYPE_USER_MESSAGE) {
      if (!fields.skipAutoUser) {
        trackUserMessage({
          ...shared,
          messageContent: fields.userContent ?? '',
          turnId: fields.turnId ?? 1,
          messageSource: messageSourceFor(attrs, shared.parentAgentId),
          eventProperties: ep,
        } as never);
      }
    } else if (eventType === EVENT_TYPE_AI_RESPONSE) {
      trackAiMessage({
        ...shared, modelName: fields.model, provider: fields.provider,
        responseContent: fields.aiContent ?? '', latencyMs: fields.latencyMs,
        turnId: fields.turnId ?? 2, inputTokens: fields.inputTokens,
        outputTokens: fields.outputTokens, totalTokens: fields.totalTokens,
        cacheReadInputTokens: fields.cacheReadInputTokens,
        cacheCreationInputTokens: fields.cacheCreationInputTokens,
        reasoningTokens: fields.reasoningTokens,
        totalCostUsd: fields.costUsd, isError: fields.isError,
        errorMessage: fields.errorMessage, errorType: fields.errorType,
        finishReason: fields.finishReason,
        systemPrompt: fields.systemPrompt, temperature: fields.temperature,
        maxOutputTokens: fields.maxTokens, topP: fields.topP,
        eventProperties: ep,
      } as never);
    } else if (eventType === EVENT_TYPE_TOOL_CALL) {
      const toolName = String(attrs[GENAI_TOOL_NAME] ?? '') || span.name || 'unknown_tool';
      const [toolInput, toolOutput] = this._extractIoState(attrs);
      trackToolCall({
        ...shared, toolName,
        toolType: strOrNull(attrs[AMP_TOOL_TYPE]) ?? undefined,
        toolOwner: strOrNull(attrs[AMP_TOOL_OWNER]) ?? undefined,
        success: !fields.isError, latencyMs: fields.latencyMs,
        turnId: fields.turnId ?? 1, toolInput, toolOutput,
        errorMessage: fields.errorMessage, errorType: fields.errorType,
        eventProperties: ep,
      } as never);
    } else if (eventType === EVENT_TYPE_EMBEDDING) {
      const dimensions = safeInt(attrs[GENAI_EMBEDDING_DIMENSIONS]);
      trackEmbedding({
        ...shared, model: fields.model, provider: fields.provider,
        latencyMs: fields.latencyMs, inputTokens: fields.inputTokens,
        dimensions, totalCostUsd: resolveEmbeddingCostUsd(fields),
        eventProperties: ep,
      } as never);
    } else if (eventType === EVENT_TYPE_SESSION_END) {
      trackSessionEnd({ ...shared, turnId: fields.turnId, eventProperties: ep } as never);
    } else {
      const spanName = span.name ?? '';
      trackSpan({
        ...shared, spanName, latencyMs: fields.latencyMs,
        isError: fields.isError, errorMessage: fields.errorMessage,
        errorType: fields.errorType, turnId: fields.turnId,
        eventProperties: ep,
      } as never);
    }
  }

  // ------------------------------------------------------------------
  // Routing: gen_ai.operation.name
  // ------------------------------------------------------------------

  private _routeGenaiOperation(
    operation: string,
    attrs: Record<string, unknown>,
    span: OtelSpan,
    shared: Record<string, unknown>,
    extraProps: Record<string, unknown>,
    fields: RoutingFields & {
      errorType: string | null;
      skipAutoUser: boolean;
      otelTraceKey: string | null;
    },
  ): void {
    const ep = Object.keys(extraProps).length > 0 ? extraProps : undefined;

    if (MODEL_OPERATIONS.has(operation)) {
      // In a tool loop every model span repeats the history, so a user
      // message is sent once per trace.
      this._traceState.markModelSpan(fields.otelTraceKey);
      const ownAgentId =
        strOrNull(attrs[GENAI_AGENT_ID]) ??
        strOrNull(attrs[AMP_AGENT_ID]) ??
        getActiveContext()?.agentId ??
        null;
      const explicitUserSource = strOrNull(attrs[AMP_MESSAGE_SOURCE]) === 'user';
      const userContent =
        fields.userContent &&
        this._traceState.firstUserMessage(fields.otelTraceKey, fields.userContent, {
          agentId: ownAgentId,
          explicitUserSource,
        })
          ? fields.userContent
          : null;
      const emittedUser = Boolean(userContent && !fields.skipAutoUser);
      const userTurn = fields.turnId ?? 1;
      let aiTurn = fields.turnId ?? 2;
      if (emittedUser && fields.turnId != null) {
        const nxt = getActiveContext()?.nextTurnId();
        aiTurn = nxt ?? fields.turnId + 1;
      }
      if (emittedUser) {
        trackUserMessage({
          ...shared,
          messageContent: userContent,
          turnId: userTurn,
          messageSource: messageSourceFor(attrs, shared.parentAgentId),
          eventProperties: ep,
        } as never);
      }
      trackAiMessage({
        ...shared, modelName: fields.model, provider: fields.provider,
        responseContent: fields.aiContent ?? '', latencyMs: fields.latencyMs,
        turnId: aiTurn, inputTokens: fields.inputTokens,
        outputTokens: fields.outputTokens, totalTokens: fields.totalTokens,
        cacheReadInputTokens: fields.cacheReadInputTokens,
        cacheCreationInputTokens: fields.cacheCreationInputTokens,
        reasoningTokens: fields.reasoningTokens,
        totalCostUsd: fields.costUsd, isError: fields.isError,
        errorMessage: fields.errorMessage, errorType: fields.errorType,
        finishReason: fields.finishReason,
        systemPrompt: fields.systemPrompt, temperature: fields.temperature,
        maxOutputTokens: fields.maxTokens, topP: fields.topP,
        eventProperties: ep,
      } as never);
    } else if (operation === OP_EMBEDDINGS) {
      const dimensions = safeInt(attrs[GENAI_EMBEDDING_DIMENSIONS]);
      trackEmbedding({
        ...shared, model: fields.model, provider: fields.provider,
        latencyMs: fields.latencyMs, inputTokens: fields.inputTokens,
        dimensions, totalCostUsd: resolveEmbeddingCostUsd(fields),
        eventProperties: ep,
      } as never);
    } else if (operation === OP_EXECUTE_TOOL) {
      let toolName = String(attrs[GENAI_TOOL_NAME] ?? '');
      if (!toolName) {
        toolName = span.name ?? 'unknown_tool';
        if (toolName.startsWith('execute_tool ')) {
          toolName = toolName.slice('execute_tool '.length);
        }
      }
      const [toolInput, toolOutput] = toolIo(span, attrs);
      trackToolCall({
        ...shared, toolName, success: !fields.isError,
        latencyMs: fields.latencyMs, turnId: fields.turnId ?? 1,
        toolInput, toolOutput,
        errorMessage: fields.errorMessage, errorType: fields.errorType,
        eventProperties: ep,
      } as never);
    } else if (operation === OP_INVOKE_AGENT || operation === OP_CREATE_AGENT) {
      trackAiMessage({
        ...shared, modelName: fields.model, provider: fields.provider,
        responseContent: fields.aiContent ?? '', latencyMs: fields.latencyMs,
        turnId: fields.turnId ?? 1, inputTokens: fields.inputTokens,
        outputTokens: fields.outputTokens, totalTokens: fields.totalTokens,
        cacheReadInputTokens: fields.cacheReadInputTokens,
        cacheCreationInputTokens: fields.cacheCreationInputTokens,
        reasoningTokens: fields.reasoningTokens,
        totalCostUsd: fields.costUsd, isError: fields.isError,
        errorMessage: fields.errorMessage, errorType: fields.errorType,
        finishReason: fields.finishReason,
        systemPrompt: fields.systemPrompt, temperature: fields.temperature,
        maxOutputTokens: fields.maxTokens, topP: fields.topP,
        eventProperties: ep,
      } as never);
    } else if (!looksLikeModelCall(attrs)) {
      logger.debug(`GenAI operation ${operation} has no model, usage or output, emitting as Span`);
      trackSpan({
        ...shared, spanName: span.name ?? '', latencyMs: fields.latencyMs,
        isError: fields.isError, errorMessage: fields.errorMessage,
        errorType: fields.errorType, turnId: fields.turnId,
        parentSpanId: this._extractParentSpanId(span),
        eventProperties: ep,
      } as never);
    } else {
      trackAiMessage({
        ...shared, modelName: fields.model, provider: fields.provider,
        responseContent: fields.aiContent ?? '', latencyMs: fields.latencyMs,
        turnId: fields.turnId ?? 1, inputTokens: fields.inputTokens,
        outputTokens: fields.outputTokens, totalTokens: fields.totalTokens,
        cacheReadInputTokens: fields.cacheReadInputTokens,
        cacheCreationInputTokens: fields.cacheCreationInputTokens,
        reasoningTokens: fields.reasoningTokens,
        totalCostUsd: fields.costUsd, isError: fields.isError,
        errorMessage: fields.errorMessage, errorType: fields.errorType,
        finishReason: fields.finishReason,
        eventProperties: ep,
      } as never);
    }
  }

  // ------------------------------------------------------------------
  // Routing: amplitude.span.kind
  // ------------------------------------------------------------------

  private _routeSpanKind(
    spanKind: string,
    attrs: Record<string, unknown>,
    span: OtelSpan,
    shared: Record<string, unknown>,
    extraProps: Record<string, unknown>,
    fields: RoutingFields & { errorType: string | null; userContent: string | null },
  ): void {
    const [toolInput, toolOutput] = this._extractIoState(attrs);
    const spanName = span.name ?? '';
    const parentSpanId = this._extractParentSpanId(span);
    const ep = Object.keys(extraProps).length > 0 ? extraProps : undefined;

    if (spanKind === SPAN_KIND_TOOL) {
      const toolName = String(attrs[GENAI_TOOL_NAME] ?? '') || spanName || 'unknown_tool';
      if (extraProps[PROP_COMPONENT_TYPE] == null) extraProps[PROP_COMPONENT_TYPE] = 'tool';
      trackToolCall({
        ...shared, toolName,
        toolType: strOrNull(attrs[AMP_TOOL_TYPE]) ?? undefined,
        toolOwner: strOrNull(attrs[AMP_TOOL_OWNER]) ?? undefined,
        success: !fields.isError, latencyMs: fields.latencyMs,
        turnId: fields.turnId ?? 1, toolInput, toolOutput,
        errorMessage: fields.errorMessage, errorType: fields.errorType,
        eventProperties: Object.keys(extraProps).length > 0 ? extraProps : undefined,
      } as never);
    } else if (spanKind === SPAN_KIND_AGENT) {
      if (extraProps[PROP_COMPONENT_TYPE] == null) extraProps[PROP_COMPONENT_TYPE] = 'agent';
      trackSpan({
        ...shared, spanName, latencyMs: fields.latencyMs,
        isError: fields.isError, errorMessage: fields.errorMessage,
        errorType: fields.errorType, turnId: fields.turnId, parentSpanId,
        inputState: asStateRecord(toolInput), outputState: asStateRecord(toolOutput),
        eventProperties: Object.keys(extraProps).length > 0 ? extraProps : undefined,
      } as never);
    } else if (spanKind === SPAN_KIND_LLM) {
      trackAiMessage({
        ...shared, modelName: fields.model, provider: fields.provider,
        responseContent: fields.aiContent ?? '', latencyMs: fields.latencyMs,
        turnId: fields.turnId ?? 1, inputTokens: fields.inputTokens,
        outputTokens: fields.outputTokens, totalTokens: fields.totalTokens,
        cacheReadInputTokens: fields.cacheReadInputTokens,
        cacheCreationInputTokens: fields.cacheCreationInputTokens,
        reasoningTokens: fields.reasoningTokens,
        totalCostUsd: fields.costUsd, isError: fields.isError,
        errorMessage: fields.errorMessage, errorType: fields.errorType,
        finishReason: fields.finishReason,
        systemPrompt: fields.systemPrompt, temperature: fields.temperature,
        maxOutputTokens: fields.maxTokens, topP: fields.topP,
        eventProperties: ep,
      } as never);
    } else if (spanKind === SPAN_KIND_SESSION && spanName === 'session.end') {
      trackSessionEnd({ ...shared, turnId: fields.turnId, eventProperties: ep } as never);
    } else {
      if (extraProps[PROP_COMPONENT_TYPE] == null) extraProps[PROP_COMPONENT_TYPE] = 'span';
      trackSpan({
        ...shared, spanName, latencyMs: fields.latencyMs,
        isError: fields.isError, errorMessage: fields.errorMessage,
        errorType: fields.errorType, turnId: fields.turnId, parentSpanId,
        inputState: asStateRecord(toolInput), outputState: asStateRecord(toolOutput),
        eventProperties: Object.keys(extraProps).length > 0 ? extraProps : undefined,
      } as never);
    }
  }

  // ------------------------------------------------------------------
  // Extra event properties
  // ------------------------------------------------------------------

  private _buildExtraProperties(
    attrs: Record<string, unknown>,
    opts: {
      agentId: string | null;
      parentAgentId: string | null;
      env: string | null;
      customerOrgId: string | null;
      agentVersion: string | null;
      contextDict: Record<string, unknown> | null;
      otelAgentName: string | null;
      span: OtelSpan;
      sessionContext?: SessionContext | null;
    },
  ): Record<string, unknown> {
    const extra: Record<string, unknown> = {};

    if (opts.agentId) extra[PROP_AGENT_ID] = opts.agentId;
    if (opts.parentAgentId) extra[PROP_PARENT_AGENT_ID] = opts.parentAgentId;
    if (opts.env) extra[PROP_ENV] = opts.env;
    if (opts.customerOrgId) extra[PROP_CUSTOMER_ORG_ID] = opts.customerOrgId;
    if (opts.agentVersion) extra[PROP_AGENT_VERSION] = opts.agentVersion;
    if (opts.otelAgentName) extra['[Agent] Agent Name'] = opts.otelAgentName;
    const statsigPromptName = strOrNull(attrs[STATSIG_PROMPT_NAME]);
    if (statsigPromptName) extra[PROP_PROMPT_ID] = statsigPromptName;
    Object.assign(
      extra,
      opts.sessionContext?.contextTrust != null
        ? sessionAgentContextProperties(opts.sessionContext)
        : agentContextPropertiesFromAttributes(attrs),
    );

    const tags = attrs[AMP_TAGS];
    if (tags != null) {
      extra[PROP_TAGS] = typeof tags === 'string' ? tags : JSON.stringify(tags);
    } else if (opts.sessionContext?.tags != null && opts.sessionContext.tags.length > 0) {
      extra[PROP_TAGS] = JSON.stringify(opts.sessionContext.tags);
    }
    const experiments = opts.sessionContext?.experiments;
    if (experiments != null && experiments.length > 0) {
      Object.assign(extra, experimentProperties(experiments));
    }

    if (attrs[AMP_GIT_SHA]) {
      extra[PROP_GIT_SHA] = String(attrs[AMP_GIT_SHA]);
    }
    if (attrs[AMP_GIT_REF]) {
      extra[PROP_GIT_REF] = String(attrs[AMP_GIT_REF]);
    }
    if (attrs[AMP_GIT_REPO]) {
      extra[PROP_GIT_REPO] = String(attrs[AMP_GIT_REPO]);
    }
    if (!extra[PROP_GIT_SHA] || !extra[PROP_GIT_REF] || !extra[PROP_GIT_REPO]) {
      const gitMeta = getGitMetadata();
      if (!extra[PROP_GIT_SHA] && gitMeta.gitSha) extra[PROP_GIT_SHA] = gitMeta.gitSha;
      if (!extra[PROP_GIT_REF] && gitMeta.gitRef) extra[PROP_GIT_REF] = gitMeta.gitRef;
      if (!extra[PROP_GIT_REPO] && gitMeta.gitRepo) extra[PROP_GIT_REPO] = gitMeta.gitRepo;
    }
    // Stack traces quote exception messages, so they follow the same
    // contentMode gate and redaction as other content channels; exception
    // events are only read when captureStackTrace is on.
    const pc = this._privacyConfig;
    let stackTrace: unknown = attrs[AMP_STACK_TRACE];
    if (!stackTrace && pc.captureStackTrace === true && opts.span.events?.length) {
      const exceptionEvent = opts.span.events.find(
        (e) => e.name === 'exception',
      );
      stackTrace = exceptionEvent?.attributes?.['exception.stacktrace'];
    }
    if (stackTrace && isFullMode(pc)) {
      const st = String(stackTrace);
      extra[PROP_STACK_TRACE] = pc.applyCustomRedaction(
        pc.redactPii ? redactPiiPatterns(st) : st,
      );
    }
    if (attrs[AMP_ERROR_SOURCE]) extra[PROP_ERROR_SOURCE_PROP] = String(attrs[AMP_ERROR_SOURCE]);
    if (attrs[AMP_TOOL_TYPE]) extra[PROP_TOOL_TYPE] = String(attrs[AMP_TOOL_TYPE]);
    if (attrs[AMP_TOOL_OWNER]) extra[PROP_TOOL_OWNER] = String(attrs[AMP_TOOL_OWNER]);

    const ampSpanKind = attrs[AMP_SPAN_KIND];
    if (ampSpanKind) {
      extra[PROP_COMPONENT_TYPE] = String(ampSpanKind);
      extra[PROP_SPAN_KIND_PROP] = String(ampSpanKind);
    }

    const otelSpanId = this._extractOtelSpanId(opts.span);
    if (otelSpanId) extra[PROP_SPAN_ID] = otelSpanId;

    const otelParentSpanId = this._extractParentSpanId(opts.span);
    if (otelParentSpanId) extra[PROP_PARENT_SPAN_ID] = otelParentSpanId;

    return extra;
  }

  // ------------------------------------------------------------------
  // Content extraction helpers
  // ------------------------------------------------------------------

  private _extractIoState(attrs: Record<string, unknown>): [unknown, unknown] {
    const rawInput = attrs[AMP_INPUT_STATE];
    const rawOutput = attrs[AMP_OUTPUT_STATE];
    return [parseJsonOrPassthrough(rawInput), parseJsonOrPassthrough(rawOutput)];
  }

  // ------------------------------------------------------------------
  // Resolution helpers
  // ------------------------------------------------------------------

  private _resolveUserId(
    attrs: Record<string, unknown>,
    ctx: SessionContext | null,
    inherited: string | null,
  ): string | null {
    if (ctx?.userId) return ctx.userId;
    const enduser = attrs[GENAI_ENDUSER_ID];
    if (enduser) return String(enduser);
    const userAttr = strOrNull(attrs[USER_ID_ATTR]);
    if (userAttr) return userAttr;
    // A Statsig AI SDK span carries the user as statsig.user_id and no enduser.id.
    const statsigUser = strOrNull(attrs[STATSIG_USER_ID]);
    if (statsigUser) return statsigUser;
    return inherited ?? this._defaultUserId;
  }

  private _extractOtelTraceId(span: OtelSpan): string | null {
    if (typeof span.spanContext === 'function') {
      const ctx = span.spanContext();
      if (ctx?.traceId) return ctx.traceId;
    }
    const ctx = span.context;
    if (!ctx) return null;
    if (ctx.traceId) return ctx.traceId;
    const traceId = ctx.trace_id;
    if (traceId && typeof traceId === 'number' && traceId !== 0) {
      return traceId.toString(16).padStart(32, '0');
    }
    return null;
  }

  private _extractOtelSpanId(span: OtelSpan): string | null {
    if (typeof span.spanContext === 'function') {
      const ctx = span.spanContext();
      if (ctx?.spanId) return ctx.spanId;
    }
    const ctx = span.context;
    if (!ctx) return null;
    if (ctx.spanId) return ctx.spanId;
    const spanId = ctx.span_id;
    if (spanId && typeof spanId === 'number' && spanId !== 0) {
      return spanId.toString(16).padStart(16, '0');
    }
    return null;
  }

  private _extractParentSpanId(span: OtelSpan): string | null {
    if (span.parentSpanId) return span.parentSpanId;
    const parent = span.parent;
    if (!parent) return null;
    if (parent.spanId) return parent.spanId;
    const parentSpanId = parent.span_id;
    if (parentSpanId && typeof parentSpanId === 'number' && parentSpanId !== 0) {
      return parentSpanId.toString(16).padStart(16, '0');
    }
    return null;
  }

  private _computeLatencyMs(span: OtelSpan): number {
    // hrtime tuple format [seconds, nanoseconds]
    if (span.startTime && span.endTime) {
      const startNs = span.startTime[0] * 1_000_000_000 + span.startTime[1];
      const endNs = span.endTime[0] * 1_000_000_000 + span.endTime[1];
      return Math.round((endNs - startNs) / 1_000_000 * 100) / 100;
    }
    // BigInt/number nanoseconds
    if (span.startTimeUnixNano != null && span.endTimeUnixNano != null) {
      const start = Number(span.startTimeUnixNano);
      const end = Number(span.endTimeUnixNano);
      return Math.round((end - start) / 1_000_000 * 100) / 100;
    }
    // Nanosecond integers
    if (span.start_time != null && span.end_time != null) {
      return Math.round((span.end_time - span.start_time) / 1_000_000 * 100) / 100;
    }
    return 0;
  }

  private _parseContextAttr(value: unknown): Record<string, unknown> | null {
    if (value == null) return null;
    if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (typeof parsed === 'object' && parsed != null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // not JSON
      }
    }
    return null;
  }
}

// ------------------------------------------------------------------
// Module-level helpers
// ------------------------------------------------------------------

interface RoutingFields {
  model: string;
  provider: string;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  isError: boolean;
  errorMessage: string | null;
  finishReason: string | null;
  temperature: number | null;
  maxTokens: number | null;
  topP: number | null;
  userContent: string | null;
  aiContent: string | null;
  systemPrompt: string | null;
  turnId: number | null;
  pricingModel: string | null;
}

function messageSourceFor(attrs: Record<string, unknown>, parentAgentId: unknown): string {
  const explicit = strOrNull(attrs[AMP_MESSAGE_SOURCE]);
  if (explicit) return explicit;
  return parentAgentId ? 'agent' : 'user';
}

function strOrNull(value: unknown): string | null {
  if (value == null) return null;
  const s = String(value);
  return s || null;
}

function safeInt(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isNaN(n) ? null : Math.trunc(n);
}

function safeFloat(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isNaN(n) ? null : n;
}

function safeCostFloat(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim().length === 0) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function resolveEmbeddingCostUsd(fields: RoutingFields): number | null {
  if (fields.costUsd != null) return fields.costUsd;
  if (fields.inputTokens == null || fields.pricingModel == null) return null;
  try {
    return calculateCost({
      modelName: fields.pricingModel,
      inputTokens: fields.inputTokens,
      outputTokens: 0,
      defaultProvider: pricingProvider(fields.provider, fields.model),
    });
  } catch {
    return null;
  }
}

function parseJsonOrPassthrough(value: unknown): unknown {
  if (value == null) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

function asStateRecord(value: unknown): Record<string, unknown> | null {
  if (value == null) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value };
}

function isFullMode(pc: PrivacyConfig): boolean {
  return pc.contentMode === 'full' || (pc.contentMode == null && !pc.privacyMode);
}
