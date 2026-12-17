/**
 * HTTP middleware for automatic session tracking in Express/Koa/Hono apps.
 *
 * Port of the Python ASGI middleware (AmplitudeAIMiddleware).
 * For Express-like frameworks, use createAmplitudeAIMiddleware().
 */

import { randomUUID } from 'node:crypto';
import type { AmplitudeAI } from './client.js';
import { resolveInboundContext, sessionAgentContextProperties } from './agent-context-properties.js';
import { runWithContext, SessionContext } from './context.js';
import { _headerRecord, extractContext, type HeadersLike, normalizeTraceId, parseTraceparent } from './propagation.js';
import { getLogger } from './utils/logger.js';
import { warnGeneratedSessionId } from './utils/session-warning.js';

/** A static value or a `(req) => value` resolver for per-request values. */
type ValueOrResolver<T> = T | ((req: unknown) => T | null) | null;

export interface MiddlewareOptions {
  amplitudeAI: AmplitudeAI;
  /**
   * Return the authenticated end user for this request (e.g. from your auth
   * middleware's session or a verified token), or `null` for anonymous
   * requests. Do not read it from a request header the client controls:
   * any caller could then send events as any user.
   */
  userIdResolver: (req: unknown) => string | null;
  /**
   * Optional device / anonymous ID for the request (e.g. an Amplitude
   * `device_id` your frontend sends). Lets anonymous traffic be tracked when
   * there is no user ID.
   */
  deviceIdResolver?: (req: unknown) => string | null;
  /**
   * Return the conversation ID your app already has for this request, the
   * same on every turn. Without it every request gets a random session ID and
   * becomes its own session.
   */
  sessionIdResolver?: (req: unknown) => string | null;
  agentId?: string | null;
  env?: string | null;
  /** Agent code version applied to every request's session. */
  agentVersion?: string | null;
  /** End-customer org for multi-tenant platforms (static or per-request). */
  customerOrgId?: ValueOrResolver<string>;
  /** Segmentation context dict (static or per-request). */
  context?: ValueOrResolver<Record<string, unknown>>;
  /** Group-analytics dict (static or per-request). */
  groups?: ValueOrResolver<Record<string, unknown>>;
  /**
   * Send `[Agent] Session End` after every response. Default `false`:
   * Session End is an explicit app event, so a conversation that spans
   * requests closes on the idle timeout or when the app calls
   * `trackSessionEnd()`. Set `true` only when each request is a whole session.
   */
  trackSessionEvents?: boolean;
  flushOnResponse?: boolean;
  /**
   * Read the inbound `x-amplitude-*` context headers with the same trust
   * rules as `session({ context })`. A signed context that verifies adopts the
   * caller's session (over `sessionIdResolver`), parent agent, trace and, when
   * `userIdResolver` returns `null`, user; anything else is recorded as peer
   * properties and the request keeps its own session and trace. Unsigned
   * headers are never adopted here.
   * Default `false`: only the trace ID is read, as before.
   */
  acceptContext?: boolean;
}

function resolveOption<T>(value: ValueOrResolver<T>, req: unknown): T | null {
  if (typeof value === 'function') {
    return (value as (req: unknown) => T | null)(req) ?? null;
  }
  return value ?? null;
}

interface ExpressLikeRequest {
  headers: Record<string, string | string[] | undefined> | HeadersLike;
}

interface ExpressLikeResponse {
  on: (event: string, callback: () => void) => void;
}

/**
 * Creates Express-compatible middleware.
 *
 * Usage (mount after your authentication middleware):
 *   app.use(createAmplitudeAIMiddleware({
 *     amplitudeAI: ai,
 *     userIdResolver: (req) => req.user?.id ?? null,
 *   }));
 *
 * `userIdResolver` must return the authenticated principal, not a value read
 * from a client-supplied header. The trace ID is taken from a valid W3C
 * `traceparent` or a short `x-trace-id` token (letters, digits, `._:-`, up to
 * 64 chars); anything else is ignored and a fresh trace ID is generated.
 */
export function createAmplitudeAIMiddleware(options: MiddlewareOptions) {
  const {
    amplitudeAI,
    userIdResolver,
    deviceIdResolver = null,
    sessionIdResolver = null,
    agentId = null,
    env = null,
    agentVersion = null,
    customerOrgId = null,
    context = null,
    groups = null,
    trackSessionEvents = false,
    flushOnResponse = true,
    acceptContext = false,
  } = options;
  const logger = getLogger(amplitudeAI.amplitude);
  const contextPolicy = amplitudeAI.config?.contextPolicy ?? null;

  return (
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next: () => void,
  ): void => {
    const headers = _headerRecord(req.headers) ?? {};
    const inbound = acceptContext
      ? resolveInboundContext(
          extractContext(headers, { policy: contextPolicy, acceptUnsignedHttp: false, expectedDirection: 'request' }),
        )
      : null;
    const userId = userIdResolver(req) ?? inbound?.userId ?? null;
    const deviceId = deviceIdResolver?.(req) ?? null;
    const resolvedSessionId = inbound?.sessionId || sessionIdResolver?.(req) || null;
    if (resolvedSessionId == null && (userId != null || deviceId != null)) {
      warnGeneratedSessionId();
    }
    const sessionId = resolvedSessionId ?? randomUUID();
    const parentAgentId = inbound?.parentAgentId ?? null;

    const traceId =
      inbound != null && inbound.verifyResult != null
        ? (inbound.traceId ?? randomUUID())
        : (normalizeTraceId(headers['x-trace-id']) ??
          parseTraceparent(headers.traceparent) ??
          randomUUID());
    const inboundFields =
      inbound != null
        ? {
            peerAgentId: inbound.peerAgentId,
            peerSessionId: inbound.peerSessionId,
            peerTraceId: inbound.peerTraceId,
            contextTrust: inbound.contextTrust,
            verifyResult: inbound.verifyResult,
            actorType: inbound.actorType,
            identityType: inbound.identityType,
          }
        : {};

    const resolvedCustomerOrgId = resolveOption(customerOrgId, req);
    const resolvedContext = resolveOption(context, req);
    const resolvedGroups = resolveOption(groups, req);

    const ctx = new SessionContext({
      sessionId,
      traceId,
      userId,
      deviceId,
      agentId,
      parentAgentId,
      env,
      agentVersion,
      customerOrgId: resolvedCustomerOrgId,
      context: resolvedContext,
      groups: resolvedGroups,
      nextTurnIdFn: () => amplitudeAI._nextTurnId(sessionId),
      amplitude: amplitudeAI.amplitude,
      contextPolicy,
      ...inboundFields,
    });
    const sessionEndProperties = inbound != null ? sessionAgentContextProperties(inboundFields) : null;

    runWithContext(ctx, () => {
      res.on('finish', () => {
        if (trackSessionEvents && (userId != null || deviceId != null)) {
          try {
            amplitudeAI.trackSessionEnd({
              userId: userId ?? undefined,
              deviceId,
              sessionId,
              traceId,
              env,
              agentId,
              agentVersion,
              customerOrgId: resolvedCustomerOrgId,
              context: resolvedContext,
              groups: resolvedGroups,
              ...(inbound != null ? { parentAgentId, eventProperties: sessionEndProperties } : {}),
            });
          } catch (error) {
            logger.warn(
              `Failed to track session end in middleware: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }

        if (flushOnResponse) {
          try {
            amplitudeAI.flush();
          } catch (error) {
            logger.warn(
              `Failed to flush events in middleware: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      });

      next();
    });
  };
}
