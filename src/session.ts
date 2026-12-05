/**
 * Session context manager using Node.js AsyncLocalStorage.
 *
 * Use `.run()` to execute code within session context. `[Agent] Session End`
 * is an explicit app event: `run()` does not send it unless you opt in with
 * `trackSessionEnd: true` or attached enrichments with `setEnrichments()`.
 * Open-ended sessions close on the idle timeout.
 *
 * @example
 * ```typescript
 * const session = agent.session({ sessionId: conversationId });
 * await session.run(async (s) => {
 *   s.trackUserMessage('What is retention?');
 *   s.trackAiMessage('Retention is...', 'gpt-4', 'openai', 200);
 * });
 * ```
 */

import { randomUUID } from 'node:crypto';
import type { AgentContext, ContextPolicy } from './agent-context.js';
import {
  AGENT_CONTEXT_PROPERTIES,
  type InboundContext,
  resolveInboundContext,
  sessionAgentContextProperties,
} from './agent-context-properties.js';
import type {
  AiMessageOpts,
  BoundAgent,
  EmbeddingOpts,
  ScoreOpts,
  SessionEndOpts,
  SpanOpts,
  ToolCallOpts,
  UserMessageOpts,
} from './bound-agent.js';
import {
  _sessionStorage,
  getActiveContext,
  SessionContext,
  type SessionContextOptions,
} from './context.js';
import {
  DEFAULT_FLUSH_TIMEOUT_MS,
  normalizeFlushTimeoutMs,
} from './config.js';
import type { SessionEnrichments } from './core/enrichments.js';
import {
  chainLevels,
  type Experiment,
  type ExperimentInput,
  mergeExperiments,
} from './core/experiments.js';
import type { PrivacyConfig } from './core/privacy.js';
import { PROP_SESSION_REPLAY_ID } from './core/tracking.js';
import { isServerless } from './serverless.js';
import { getLogger } from './utils/logger.js';
import { warnGeneratedSessionId } from './utils/session-warning.js';

let _warnedRunSyncAutoFlush = false;
function _warnRunSyncAutoFlush(): void {
  if (_warnedRunSyncAutoFlush) return;
  _warnedRunSyncAutoFlush = true;
  getLogger().warn(
    'runSync() cannot flush asynchronously — autoFlush has no effect. ' +
      'Use session.run() (async) or call `await ai.flush()` after runSync().',
  );
}

/** @internal Reset the one-time warning flag. For test isolation only. */
export function _resetRunSyncWarning(): void {
  _warnedRunSyncAutoFlush = false;
}

function _sameExperiment(a: Experiment, b: Experiment): boolean {
  return a.key === b.key && a.variant === b.variant && a.unit === b.unit && a.provider === b.provider;
}

export interface SessionOptions {
  sessionId?: string | null;
  /**
   * Idle-timeout hint for the enrichment pipeline (minutes). Defaults to the
   * pipeline default (~30 min); positive values are honored up to 90 days
   * (129600, values above are clamped). `-1` means "rely on an explicit
   * `[Agent] Session End`" — the session is enriched early on an explicit end,
   * with a 90-day inactivity backstop so it never leaks open forever. See
   * {@link BoundAgent.session}.
   */
  idleTimeoutMinutes?: number | null;
  userId?: string | null;
  deviceId?: string | null;
  browserSessionId?: string | null;
  /**
   * User-defined tags for filtering/segmentation.
   */
  tags?: string[] | null;
  /**
   * Experiment assignment for this session, the same shape as the agent's
   * `experiments`. Overrides the agent's entries with the same key; a
   * `track*` call's `experiments` override these.
   */
  experiments?: ExperimentInput[] | null;
  /**
   * Automatically flush pending events when `run()` completes.
   *
   * - `true`  — always flush (recommended for serverless)
   * - `false` — never flush (for long-running servers where the periodic timer handles it)
   * - `undefined` (default) — auto-detect: flush if a serverless environment is detected
   */
  autoFlush?: boolean;
  /**
   * Maximum time (ms) `run()` waits for the automatic flush before resolving.
   * Defaults to the `AIConfig.flushTimeoutMs` of the owning `AmplitudeAI`
   * (3000 ms unless configured). The flush continues in the background after
   * the timeout.
   */
  flushTimeoutMs?: number;
  /**
   * Emit `[Agent] Session End` when `run()` finishes.
   *
   * - `undefined` (default) — emit only if `setEnrichments()` was called,
   *   so the enrichments are delivered
   * - `true` — always emit, for a one-shot job whose `run()` is the whole session
   * - `false` — never emit, even with enrichments
   *
   * Otherwise end the session where your app defines the end with
   * `agent.trackSessionEnd({ sessionId })`, or let the idle timeout close it.
   */
  trackSessionEnd?: boolean;
  /**
   * The inbound context from `extractA2aMetadata`, `extractAcpMeta` or
   * `extractContext`. A trusted context adopts the caller's session, user,
   * parent agent and trace ID. An untrusted one starts a fresh session and
   * records the caller as `[Agent] Peer Agent ID`, `Peer Session ID` and
   * `Peer Trace ID`. Every event also carries `[Agent] Context Trust`,
   * `Context Verify Result`, `Actor Type` and `Identity Type`. Explicit
   * `sessionId` / `userId` options win.
   */
  context?: AgentContext | null;
}

export class Session {
  readonly sessionId: string;
  traceId: string | null = null;
  readonly idleTimeoutMinutes: number | null;
  readonly userId: string | null;
  readonly deviceId: string | null;
  readonly browserSessionId: string | null;
  readonly tags: string[] | null;
  readonly autoFlush: boolean;
  readonly flushTimeoutMs: number | null;
  readonly trackSessionEnd: boolean;
  /** @internal Set by `runAs()` to suppress auto user-message tracking in delegation contexts. */
  _skipAutoUserTracking = false;
  private _agent: BoundAgent;
  private _enrichments: SessionEnrichments | null = null;
  private readonly _suppressSessionEnd: boolean;
  private readonly _generatedSessionId: boolean;
  private _sessionReplayId: string | null;
  // `runAs` children share the root session's experiments: the root owns
  // `_experiments`; children read through `_root()` and are listed in
  // `_children` while their delegation is open. `_contexts` holds the live
  // contexts of this session so `addExperiments()` can refresh them.
  private _experiments: Experiment[];
  private _parent: Session | null = null;
  private readonly _children = new Set<Session>();
  private readonly _contexts = new Set<SessionContext>();
  /** @internal The resolved inbound agent context, if `context` was passed. */
  _inbound: InboundContext | null;
  private _parentAgentId: string | null;

  constructor(agent: BoundAgent, opts: SessionOptions = {}) {
    let inbound = resolveInboundContext(opts.context);
    // An explicit session leaves the caller's session, so its trace is linked as a peer, not shared:
    // two sessions on one trace merge into one trace row.
    if (inbound?.sessionId != null && opts.sessionId && opts.sessionId !== inbound.sessionId) {
      inbound = {
        ...inbound,
        traceId: null,
        peerSessionId: inbound.peerSessionId ?? inbound.sessionId,
        peerTraceId: inbound.peerTraceId ?? inbound.traceId,
      };
    }
    this._inbound = inbound;
    this._parentAgentId = inbound?.parentAgentId ?? null;
    if (inbound?.traceId) this.traceId = inbound.traceId;
    const sessionId = opts.sessionId ?? inbound?.sessionId;
    this._generatedSessionId = sessionId == null;
    this.sessionId = sessionId ?? randomUUID();
    this.idleTimeoutMinutes = opts.idleTimeoutMinutes ?? null;
    this.userId = opts.userId ?? inbound?.userId ?? null;
    this.deviceId =
      opts.deviceId ?? (agent._defaults.deviceId as string | null);
    this.browserSessionId =
      opts.browserSessionId ??
      (agent._defaults.browserSessionId as string | null);
    this.tags = opts.tags ?? null;
    this._experiments = mergeExperiments(opts.experiments);
    this.autoFlush = opts.autoFlush ?? isServerless();
    this.flushTimeoutMs = normalizeFlushTimeoutMs(opts.flushTimeoutMs);
    this.trackSessionEnd = opts.trackSessionEnd ?? false;
    this._suppressSessionEnd = opts.trackSessionEnd === false;
    this._agent = agent;
    this._sessionReplayId =
      this.deviceId && this.browserSessionId
        ? `${this.deviceId}/${this.browserSessionId}`
        : null;
  }

  private _buildSessionContext(): SessionContext {
    const defaults = this._agent._defaults;
    const ai = this._agent._ai;
    const sid = this.sessionId;
    const experiments = mergeExperiments(
      defaults.experiments as Experiment[] | undefined,
      this._root()._experiments,
    );

    const ctx = new SessionContext({
      sessionId: sid,
      traceId: this.traceId,
      userId: (this.userId ?? defaults.userId) as string | null,
      agentId: defaults.agentId as string | null,
      parentAgentId: this._parentAgentId ?? (defaults.parentAgentId as string | null),
      env: defaults.env as string | null,
      customerOrgId: defaults.customerOrgId as string | null,
      agentVersion: defaults.agentVersion as string | null,
      description: defaults.description as string | null,
      context: defaults.context as Record<string, unknown> | null,
      groups: defaults.groups as Record<string, unknown> | null,
      tags: this.tags,
      experiments: experiments.length > 0 ? experiments : null,
      idleTimeoutMinutes: this.idleTimeoutMinutes,
      deviceId: this.deviceId ?? (defaults.deviceId as string | null),
      browserSessionId:
        this.browserSessionId ?? (defaults.browserSessionId as string | null),
      nextTurnIdFn: () => ai._nextTurnId(sid),
      amplitude: ai.amplitude,
      privacyConfig:
        (ai as unknown as { _privacyConfig?: PrivacyConfig | null })
          ._privacyConfig ?? null,
      skipAutoUserTracking: this._skipAutoUserTracking,
      contextPolicy:
        (ai as { config?: { contextPolicy?: ContextPolicy | null } }).config
          ?.contextPolicy ?? null,
      ...this._inboundFields(),
    });
    ctx._session = this;
    ctx.sessionExperiments = [...this._root()._experiments];
    return ctx;
  }

  private _inboundFields(): Pick<
    SessionContextOptions,
    'peerAgentId' | 'peerSessionId' | 'peerTraceId' | 'contextTrust' | 'verifyResult' | 'actorType' | 'identityType'
  > {
    const inbound = this._inbound;
    if (inbound == null) return {};
    return {
      peerAgentId: inbound.peerAgentId,
      peerSessionId: inbound.peerSessionId,
      peerTraceId: inbound.peerTraceId,
      contextTrust: inbound.contextTrust,
      verifyResult: inbound.verifyResult,
      actorType: inbound.actorType,
      identityType: inbound.identityType,
    };
  }

  /**
   * The session that owns the experiment list: this one, or the ancestor a
   * `runAs` chain started from.
   */
  private _root(): Session {
    return this._parent == null ? this : this._parent._root();
  }

  /**
   * Record more `experiments` on this session after it was created.
   *
   * For assignments the code learns inside the session: a flag read on the
   * first turn, a hook such as the OpenFeature `AmplitudeAIHook`, or an
   * experiment chosen by the agent itself. Entries merge with session
   * precedence (a later entry replaces an earlier one with the same key), so
   * events tracked from this point on carry them, through this session, a
   * provider wrapper, `tool()` or a `runAs` child. Adding from a `runAs`
   * child records on the root session, so the parent's later events and
   * `[Agent] Session End` carry the entries as well as the child's.
   */
  addExperiments(experiments: ExperimentInput[] | null | undefined): void {
    const root = this._root();
    const merged = mergeExperiments(root._experiments, experiments);
    if (
      merged.length === root._experiments.length &&
      merged.every((entry, i) => _sameExperiment(entry, root._experiments[i] as Experiment))
    ) {
      return;
    }
    root._experiments = merged;
    root._refreshExperiments();
  }

  /**
   * Push the root experiment list into every live context of this session
   * and its open `runAs` children, each merged over its own agent's defaults.
   */
  private _refreshExperiments(): void {
    const experiments = this._root()._experiments;
    const agentDefaults = this._agent._defaults.experiments as Experiment[] | undefined;
    for (const ctx of this._contexts) {
      const merged = mergeExperiments(agentDefaults, experiments);
      ctx.experiments = merged.length > 0 ? merged : null;
      ctx.sessionExperiments = [...experiments];
    }
    for (const child of this._children) child._refreshExperiments();
  }

  newTrace(): string {
    this.traceId = randomUUID();
    const ctx = getActiveContext();
    if (ctx != null) {
      ctx.traceId = this.traceId;
    }
    return this.traceId;
  }

  /**
   * Attach end-of-session enrichments. `run()` / `runSync()` then send
   * `[Agent] Session End` carrying them on exit, unless the session was
   * opened with `trackSessionEnd: false`.
   */
  setEnrichments(enrichments: SessionEnrichments): void {
    this._enrichments = enrichments;
  }

  /**
   * Run a callback within this session context.
   * This is the Node.js equivalent of Python's `with session as s:` block.
   *
   * When {@link autoFlush} is `true` (default in serverless environments),
   * all pending events are flushed before the promise resolves. This
   * prevents event loss when the serverless runtime freezes or terminates
   * after the handler returns.
   */
  async run<T>(fn: (session: Session) => T | Promise<T>): Promise<T> {
    this._warnIfGeneratedSessionId();
    if (this.traceId == null) this.traceId = randomUUID();
    const ctx = this._buildSessionContext();
    this._contexts.add(ctx);
    try {
      const result = await _sessionStorage.run(ctx, () => fn(this));
      return result;
    } finally {
      this._contexts.delete(ctx);
      if (this._shouldEndOnExit()) this._autoEnd();
      if (this.autoFlush) {
        await this._flush();
      }
    }
  }

  /**
   * Synchronous version of run() for non-async code.
   *
   * Note: `autoFlush` has no effect here because `runSync` cannot await
   * the asynchronous flush.  Use `session.run()` (async) or call
   * `await ai.flush()` manually after `runSync` returns.
   */
  runSync<T>(fn: (session: Session) => T): T {
    if (this.autoFlush) {
      _warnRunSyncAutoFlush();
    }
    this._warnIfGeneratedSessionId();
    if (this.traceId == null) this.traceId = randomUUID();
    const ctx = this._buildSessionContext();
    this._contexts.add(ctx);
    try {
      return _sessionStorage.run(ctx, () => fn(this));
    } finally {
      this._contexts.delete(ctx);
      if (this._shouldEndOnExit()) this._autoEnd();
    }
  }

  private _childSession(childAgent: BoundAgent): Session {
    const childSession = new Session(childAgent, {
      sessionId: this.sessionId,
      userId: this.userId,
      deviceId: this.deviceId,
      browserSessionId: this.browserSessionId,
      tags: this.tags,
      trackSessionEnd: false,
    });
    childSession.traceId = this.traceId;
    childSession._inbound = this._inbound;
    childSession._skipAutoUserTracking = true;
    childSession._parent = this;
    this._children.add(childSession);
    return childSession;
  }

  /**
   * Run a callback as a child agent within this session.
   *
   * Provider wrappers automatically pick up the child agent's identity
   * (`agentId`, `parentAgentId`) while sharing this session's `sessionId`,
   * `traceId`, and turn counter. No `[Agent] Session End` is emitted.
   *
   * @example
   * ```typescript
   * const child = parentAgent.child('researcher');
   * await session.run(async (s) => {
   *   const result = await s.runAs(child, async (cs) => {
   *     // provider wrappers see agentId='researcher'
   *     return openai.chat.completions.create({ ... });
   *   });
   * });
   * ```
   */
  async runAs<T>(
    childAgent: BoundAgent,
    fn: (session: Session) => T | Promise<T>,
  ): Promise<T> {
    const childSession = this._childSession(childAgent);
    const ctx = childSession._buildSessionContext();
    childSession._contexts.add(ctx);
    try {
      return await _sessionStorage.run(ctx, () => fn(childSession));
    } finally {
      childSession._contexts.delete(ctx);
      this._children.delete(childSession);
    }
  }

  /**
   * Synchronous version of {@link runAs}.
   */
  runAsSync<T>(
    childAgent: BoundAgent,
    fn: (session: Session) => T,
  ): T {
    const childSession = this._childSession(childAgent);
    const ctx = childSession._buildSessionContext();
    childSession._contexts.add(ctx);
    try {
      return _sessionStorage.run(ctx, () => fn(childSession));
    } finally {
      childSession._contexts.delete(ctx);
      this._children.delete(childSession);
    }
  }

  private _shouldEndOnExit(): boolean {
    if (this._suppressSessionEnd) return false;
    return this.trackSessionEnd || this._enrichments != null;
  }

  private _autoEnd(): void {
    try {
      const endOpts: SessionEndOpts = {
        sessionId: this.sessionId,
        enrichments: this._enrichments,
        idleTimeoutMinutes: this.idleTimeoutMinutes,
      };
      if (this.userId != null) endOpts.userId = this.userId;
      if (this.deviceId != null) endOpts.deviceId = this.deviceId;
      this._agent.trackSessionEnd(this._inject(endOpts));
    } catch (e) {
      getLogger().debug(`Failed to auto-end session ${this.sessionId}: ${e}`);
    }
  }

  private _effectiveFlushTimeoutMs(): number {
    if (this.flushTimeoutMs != null) return this.flushTimeoutMs;
    const configured = (
      this._agent._ai as { config?: { flushTimeoutMs?: unknown } } | undefined
    )?.config?.flushTimeoutMs;
    return normalizeFlushTimeoutMs(configured) ?? DEFAULT_FLUSH_TIMEOUT_MS;
  }

  private async _flush(): Promise<void> {
    try {
      const result = this._agent.flush() as
        | { promise?: Promise<unknown> }
        | Promise<unknown>
        | null
        | undefined;
      if (result != null) {
        // @amplitude/analytics-node returns { promise: Promise } rather than
        // a direct thenable.  Detect both shapes.
        const awaitable =
          typeof (result as { promise?: unknown }).promise === 'object'
            ? (result as { promise: Promise<unknown> }).promise
            : typeof (result as Promise<unknown>).then === 'function'
              ? result
              : null;
        if (awaitable != null) {
          await this._awaitWithTimeout(awaitable as Promise<unknown>);
        }
      }
    } catch (e) {
      getLogger().warn(
        `Failed to flush after session.run() (${e instanceof Error ? e.name : typeof e}).`,
      );
    }
  }

  private async _awaitWithTimeout(awaitable: Promise<unknown>): Promise<void> {
    const timeoutMs = this._effectiveFlushTimeoutMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      const outcome = await Promise.race([
        Promise.resolve(awaitable).then(() => 'done' as const),
        timedOut,
      ]);
      if (outcome === 'timeout') {
        // Keep a late rejection from surfacing as unhandled.
        Promise.resolve(awaitable).catch(() => {});
        getLogger().warn(
          `Flush after session.run() did not complete within ${timeoutMs}ms; continuing without waiting. Pending events may be delivered later or lost if the process exits. Adjust with AIConfig.flushTimeoutMs.`,
        );
      }
    } finally {
      if (timer != null) clearTimeout(timer);
    }
  }

  private _warnIfGeneratedSessionId(): void {
    if (!this._generatedSessionId) return;
    const identity = this.userId ?? this.deviceId ?? this._agent._defaults.userId;
    if (identity != null) warnGeneratedSessionId();
  }

  private _inject<T extends Record<string, unknown>>(kwargs: T): T {
    const merged = { ...kwargs } as Record<string, unknown>;
    if (merged.sessionId == null) merged.sessionId = this.sessionId;
    if (this._generatedSessionId && merged.sessionId === this.sessionId) warnGeneratedSessionId();
    if (this.traceId != null && merged.traceId == null)
      merged.traceId = this.traceId;
    if (this.userId != null && merged.userId == null)
      merged.userId = this.userId;
    if (this.deviceId != null && merged.deviceId == null)
      merged.deviceId = this.deviceId;
    if (this.browserSessionId != null && merged.browserSessionId == null)
      merged.browserSessionId = this.browserSessionId;
    if (this._parentAgentId != null && merged.parentAgentId == null)
      merged.parentAgentId = this._parentAgentId;
    const inboundProps =
      this._inbound != null && merged.sessionId === this.sessionId && merged.peer == null
        ? sessionAgentContextProperties(this._inboundFields())
        : null;
    if (this._sessionReplayId != null || this.tags != null || inboundProps != null) {
      const existingEp = merged.eventProperties as
        | Record<string, unknown>
        | undefined;
      const ep = existingEp != null ? { ...existingEp } : {};
      if (inboundProps != null && !AGENT_CONTEXT_PROPERTIES.some((key) => key in ep)) {
        Object.assign(ep, inboundProps);
      }
      if (this._sessionReplayId != null && !(PROP_SESSION_REPLAY_ID in ep)) {
        ep[PROP_SESSION_REPLAY_ID] = this._sessionReplayId;
      }
      if (this.tags != null && !('[Agent] Tags' in ep)) {
        ep['[Agent] Tags'] = JSON.stringify(this.tags);
      }
      merged.eventProperties = ep;
    }
    const experiments = this._root()._experiments;
    if (experiments.length > 0) {
      merged.experiments = chainLevels(experiments, merged.experiments);
    }
    return merged as T;
  }

  trackUserMessage(content: string, opts: UserMessageOpts = {}): string {
    // Stamp the session's idle-timeout hint on this (usually first) event so
    // the enrichment pipeline learns it before any idle/max-duration close
    // could fire. An explicit opt on the call still wins.
    const merged = this._inject(opts);
    if (this.idleTimeoutMinutes != null && merged.idleTimeoutMinutes == null) {
      merged.idleTimeoutMinutes = this.idleTimeoutMinutes;
    }
    return this._agent.trackUserMessage(content, merged);
  }

  trackAiMessage(
    content: string,
    model: string,
    provider: string,
    latencyMs: number,
    opts: AiMessageOpts = {},
  ): string {
    return this._agent.trackAiMessage(
      content,
      model,
      provider,
      latencyMs,
      this._inject(opts),
    );
  }

  trackRunCost(
    totalCostUsd: number,
    inputTokens: number,
    outputTokens: number,
    model: string,
    provider: string,
    opts: Parameters<BoundAgent['trackRunCost']>[5] = {},
  ): string {
    return this._agent.trackRunCost(
      totalCostUsd,
      inputTokens,
      outputTokens,
      model,
      provider,
      this._inject(opts),
    );
  }

  trackToolCall(
    toolName: string,
    latencyMs: number,
    success: boolean,
    opts: ToolCallOpts = {},
  ): string {
    return this._agent.trackToolCall(
      toolName,
      latencyMs,
      success,
      this._inject(opts),
    );
  }

  trackEmbedding(
    model: string,
    provider: string,
    latencyMs: number,
    opts: EmbeddingOpts = {},
  ): string {
    return this._agent.trackEmbedding(
      model,
      provider,
      latencyMs,
      this._inject(opts),
    );
  }

  trackSpan(spanName: string, latencyMs: number, opts: SpanOpts = {}): string {
    return this._agent.trackSpan(spanName, latencyMs, this._inject(opts));
  }

  score(
    name: string,
    value: number,
    targetId: string,
    opts: ScoreOpts = {},
  ): void {
    this._agent.score(name, value, targetId, this._inject(opts));
  }
}
