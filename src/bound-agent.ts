/**
 * BoundAgent — agent with pre-bound defaults for tracking context fields.
 *
 * Created via `ai.agent(agentId, opts)`. All tracking calls
 * automatically inherit agentId, userId, env, and other defaults.
 */

import type { AgentContext } from './agent-context.js';
import type { AmplitudeAI, FlushOptions } from './client.js';
import { getActiveContext } from './context.js';
import type { SessionEnrichments } from './core/enrichments.js';
import {
  type Experiment,
  type ExperimentInput,
  type ExperimentOpts,
  mergeExperiments,
  withExperiments,
} from './core/experiments.js';
import { PROP_SESSION_REPLAY_ID } from './core/tracking.js';
import { Session } from './session.js';

export type UserMessageOpts = Partial<
  Omit<Parameters<AmplitudeAI['trackUserMessage']>[0], 'content'>
> & ExperimentOpts;

export type AiMessageOpts = Partial<
  Omit<
    Parameters<AmplitudeAI['trackAiMessage']>[0],
    'content' | 'model' | 'provider' | 'latencyMs'
  >
> & ExperimentOpts;

export type ToolCallOpts = Partial<
  Omit<
    Parameters<AmplitudeAI['trackToolCall']>[0],
    'toolName' | 'latencyMs' | 'success'
  >
> & ExperimentOpts;

export type EmbeddingOpts = Partial<
  Omit<
    Parameters<AmplitudeAI['trackEmbedding']>[0],
    'model' | 'provider' | 'latencyMs'
  >
> & ExperimentOpts;

export type SpanOpts = Partial<
  Omit<Parameters<AmplitudeAI['trackSpan']>[0], 'spanName' | 'latencyMs'>
> & ExperimentOpts;

export type SessionEndOpts = Partial<
  Parameters<AmplitudeAI['trackSessionEnd']>[0]
> & ExperimentOpts;

export type SessionEnrichmentOpts = Partial<
  Omit<Parameters<AmplitudeAI['trackSessionEnrichment']>[0], 'enrichments'>
> & ExperimentOpts;

export type ScoreOpts = Partial<
  Omit<Parameters<AmplitudeAI['score']>[0], 'name' | 'value' | 'targetId'>
> & ExperimentOpts;

const CONTEXT_FIELDS = [
  'userId',
  'deviceId',
  'agentId',
  'parentAgentId',
  'customerOrgId',
  'agentVersion',
  'description',
  'context',
  'env',
  'sessionId',
  'traceId',
  'groups',
] as const;

export interface AgentOptions {
  userId?: string | null;
  parentAgentId?: string | null;
  customerOrgId?: string | null;
  agentVersion?: string | null;
  description?: string | null;
  context?: Record<string, unknown> | null;
  env?: string | null;
  sessionId?: string | null;
  traceId?: string | null;
  groups?: Record<string, unknown> | null;
  deviceId?: string | null;
  browserSessionId?: string | null;
  /**
   * Experiment assignment, `[{ key, variant, provider?, unit? }]`; `unit` is
   * `'agent_session'` (default), `'turn'` or `'span'`. Every event carries
   * `[Agent] Experiments` (`"key:variant"` strings) and, when exactly one
   * experiment applies, `[Agent] Experiment Key`, `Variant`, `Unit` and
   * `Provider`. `session({ experiments })` and `experiments` on a `track*`
   * call override entries with the same key; `child()` agents inherit them.
   * Invalid entries are dropped with a debug log; at most 32 apply to an event.
   */
  experiments?: ExperimentInput[] | null;
}

export class BoundAgent {
  readonly _ai: AmplitudeAI;
  readonly _defaults: Record<string, unknown>;

  constructor(
    ai: AmplitudeAI,
    opts: AgentOptions & { agentId: string },
  ) {
    this._ai = ai;
    this._defaults = {
      userId: opts.userId ?? null,
      agentId: opts.agentId,
      parentAgentId: opts.parentAgentId ?? null,
      customerOrgId: opts.customerOrgId ?? null,
      agentVersion: opts.agentVersion ?? null,
      description: opts.description ?? null,
      context: opts.context ?? null,
      env: opts.env ?? null,
      sessionId: opts.sessionId ?? null,
      traceId: opts.traceId ?? null,
      groups: opts.groups ?? null,
      deviceId: opts.deviceId ?? null,
      browserSessionId: opts.browserSessionId ?? null,
      // Not in CONTEXT_FIELDS: _merge turns it into event properties.
      experiments: mergeExperiments(opts.experiments),
    };
  }

  get agentId(): string {
    return String(this._defaults.agentId);
  }

  get ai(): AmplitudeAI {
    return this._ai;
  }

  child(agentId: string, overrides: AgentOptions = {}): BoundAgent {
    const inherited: Record<string, unknown> = {
      userId: this._defaults.userId,
      env: this._defaults.env,
      customerOrgId: this._defaults.customerOrgId,
      agentVersion: this._defaults.agentVersion,
      sessionId: this._defaults.sessionId,
      traceId: this._defaults.traceId,
      groups: this._defaults.groups,
      deviceId: this._defaults.deviceId,
      browserSessionId: this._defaults.browserSessionId,
    };

    const parentCtx = this._defaults.context as Record<string, unknown> | null;
    const childCtx = overrides.context ?? null;
    const overrideEntries = Object.entries(overrides).filter(
      ([k]) => k !== 'context' && k !== 'experiments',
    );
    inherited.experiments = mergeExperiments(
      this._defaults.experiments,
      overrides.experiments,
    );
    if (parentCtx || childCtx) {
      const merged = { ...(parentCtx ?? {}) };
      if (childCtx) Object.assign(merged, childCtx);
      inherited.context = merged;
    }

    for (const [k, v] of overrideEntries) {
      if (v != null) inherited[k] = v;
    }

    const { parentAgentId: inheritedParentAgentId, ...inheritedWithoutParent } =
      inherited;
    const explicitParent =
      (inheritedParentAgentId as string | null) ??
      (this._defaults.agentId as string);

    return new BoundAgent(this._ai, {
      agentId,
      parentAgentId: explicitParent,
      ...(inheritedWithoutParent as Omit<AgentOptions, 'parentAgentId'>),
    });
  }

  private _merge<T extends Record<string, unknown>>(
    kwargs: T,
    fields: readonly string[] = CONTEXT_FIELDS,
  ): T {
    const { experiments: callExperiments, ...rest } = kwargs as Record<string, unknown>;
    const merged = rest;
    for (const field of fields) {
      if (merged[field] == null && this._defaults[field] != null) {
        merged[field] = this._defaults[field];
      }
    }
    // An agent bound to the active session (same sessionId) tracks with the
    // session's experiments, which `addExperiments()` may have grown since
    // the call-level chain was built; tracks without that id are not the
    // session's and are left alone. The session's own list, not the active
    // context's merged one: during `runAs` the active context is the child's
    // and carries the child agent's defaults, which are not the parent's.
    const ctx = getActiveContext();
    let sessionExperiments: Experiment[] | null = null;
    if (ctx != null && merged.sessionId === ctx.sessionId) {
      const list = ctx.sessionExperiments ?? ctx.experiments;
      sessionExperiments = list != null && list.length > 0 ? list : null;
    }
    const experiments = mergeExperiments(
      this._defaults.experiments as Experiment[],
      sessionExperiments,
      callExperiments,
    );
    if (experiments.length > 0) {
      merged.eventProperties = withExperiments(
        merged.eventProperties as Record<string, unknown> | null | undefined,
        experiments,
      );
    }
    if (merged.browserSessionId == null && this._defaults.browserSessionId != null) {
      merged.browserSessionId = this._defaults.browserSessionId;
    }
    const deviceId = this._defaults.deviceId as string | null;
    const browserSessionId = this._defaults.browserSessionId as string | null;
    if (deviceId && browserSessionId) {
      const existingEp = merged.eventProperties as
        | Record<string, unknown>
        | undefined;
      const ep = existingEp != null ? { ...existingEp } : {};
      if (!(PROP_SESSION_REPLAY_ID in ep)) {
        ep[PROP_SESSION_REPLAY_ID] = `${deviceId}/${browserSessionId}`;
        merged.eventProperties = ep;
      }
    }
    return merged as T;
  }

  trackUserMessage(content: string, opts: UserMessageOpts = {}): string {
    return this._ai.trackUserMessage({
      ...this._merge(opts),
      content,
    } as Parameters<AmplitudeAI['trackUserMessage']>[0]);
  }

  trackAiMessage(
    content: string,
    model: string,
    provider: string,
    latencyMs: number,
    opts: AiMessageOpts = {},
  ): string {
    return this._ai.trackAiMessage({
      ...this._merge(opts),
      content,
      model,
      provider,
      latencyMs,
    } as Parameters<AmplitudeAI['trackAiMessage']>[0]);
  }

  trackRunCost(
    totalCostUsd: number,
    inputTokens: number,
    outputTokens: number,
    model: string,
    provider: string,
    opts: Omit<
      Parameters<AmplitudeAI['trackRunCost']>[0],
      'totalCostUsd' | 'inputTokens' | 'outputTokens' | 'model' | 'provider'
    > = {},
  ): string {
    return this._ai.trackRunCost({
      ...this._merge(opts),
      totalCostUsd,
      inputTokens,
      outputTokens,
      model,
      provider,
    });
  }

  trackToolCall(
    toolName: string,
    latencyMs: number,
    success: boolean,
    opts: ToolCallOpts = {},
  ): string {
    return this._ai.trackToolCall({
      ...this._merge(opts),
      toolName,
      latencyMs,
      success,
    } as Parameters<AmplitudeAI['trackToolCall']>[0]);
  }

  trackEmbedding(
    model: string,
    provider: string,
    latencyMs: number,
    opts: EmbeddingOpts = {},
  ): string {
    return this._ai.trackEmbedding({
      ...this._merge(opts),
      model,
      provider,
      latencyMs,
    } as Parameters<AmplitudeAI['trackEmbedding']>[0]);
  }

  trackSpan(spanName: string, latencyMs: number, opts: SpanOpts = {}): string {
    return this._ai.trackSpan({
      ...this._merge(opts),
      spanName,
      latencyMs,
    } as Parameters<AmplitudeAI['trackSpan']>[0]);
  }

  trackSessionEnd(opts: SessionEndOpts = {}): void {
    this._ai.trackSessionEnd(
      this._merge(opts) as Parameters<AmplitudeAI['trackSessionEnd']>[0],
    );
  }

  trackSessionEnrichment(
    enrichments: SessionEnrichments,
    opts: SessionEnrichmentOpts = {},
  ): void {
    this._ai.trackSessionEnrichment({
      ...this._merge(opts),
      enrichments,
    } as Parameters<AmplitudeAI['trackSessionEnrichment']>[0]);
  }

  score(
    name: string,
    value: number,
    targetId: string,
    opts: ScoreOpts = {},
  ): void {
    this._ai.score({
      ...this._merge(opts),
      name,
      value,
      targetId,
    } as Parameters<AmplitudeAI['score']>[0]);
  }

  /**
   * Create a {@link Session}.
   *
   * `idleTimeoutMinutes` hints to the enrichment pipeline how long to wait
   * before considering the session idle. Defaults to the pipeline default
   * (~30 min). Positive values up to 90 days (129600) are honored; larger
   * values are clamped to 90 days. Set to `-1` when you intend to end the
   * session explicitly: it is enriched early when an explicit
   * `[Agent] Session End` is emitted (`trackSessionEnd()`), and otherwise
   * auto-closes after a 90-day inactivity backstop — so a session that is never
   * explicitly ended still flushes eventually rather than leaking open.
   *
   * @throws {RangeError} if `idleTimeoutMinutes` is a negative value other than
   *   the `-1` sentinel.
   */
  session(
    opts: {
      sessionId?: string | null;
      idleTimeoutMinutes?: number | null;
      userId?: string | null;
      deviceId?: string | null;
      browserSessionId?: string | null;
      autoFlush?: boolean;
      tags?: string[] | null;
      experiments?: ExperimentInput[] | null;
      /**
       * Emit `[Agent] Session End` when `run()` finishes. Off by default:
       * Session End is an explicit app event, so a session that spans many
       * `run()` calls closes on the idle timeout or when you call
       * `trackSessionEnd({ sessionId })`. `run()` still sends it when
       * `setEnrichments()` was called. Pass `true` for a one-shot job; pass
       * `false` to suppress it even with enrichments.
       */
      trackSessionEnd?: boolean;
      /**
       * The inbound context from an `extract*` helper. Trusted context adopts
       * the caller's session, user, parent agent and trace; untrusted context
       * is recorded as peer properties only.
       */
      context?: AgentContext | null;
    } = {},
  ): Session {
    if (opts.idleTimeoutMinutes != null && opts.idleTimeoutMinutes < -1) {
      throw new RangeError(
        `idleTimeoutMinutes must be >= 0, or -1 to rely on an explicit session end; got ${opts.idleTimeoutMinutes}`,
      );
    }
    return new Session(this, opts);
  }

  flush(options?: FlushOptions): unknown {
    return this._ai.flush(options);
  }

  shutdown(): void {
    this._ai.shutdown();
  }
}
