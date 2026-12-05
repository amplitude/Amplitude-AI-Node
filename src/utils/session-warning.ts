import { getLogger } from './logger.js';

export const GENERATED_SESSION_ID_WARNING =
  'No sessionId: generated a random one per call. Each call becomes its own session. Pass sessionId=<conversation id> or use agent.session(...). See https://amplitude.com/docs/amplitude-ai/agent-analytics/sessions';

export const QUIET_SESSION_WARNING_ENV = 'AMPLITUDE_AI_QUIET_SESSION_WARNING';

let _warnedGeneratedSessionId = false;

/**
 * Warn once per process that the SDK made up a session ID because it found
 * none, including for a nested `agent.session()` without a `sessionId`. Set
 * `AMPLITUDE_AI_QUIET_SESSION_WARNING=1` to silence it.
 */
export function warnGeneratedSessionId(): void {
  if (_warnedGeneratedSessionId) return;
  const quiet = typeof process !== 'undefined' ? process.env?.[QUIET_SESSION_WARNING_ENV] : undefined;
  if (['1', 'true', 'yes'].includes((quiet ?? '').trim().toLowerCase())) return;
  _warnedGeneratedSessionId = true;
  getLogger().warn(GENERATED_SESSION_ID_WARNING);
}

/** @internal Reset the one-time warning flag. For test isolation only. */
export function _resetGeneratedSessionIdWarning(): void {
  _warnedGeneratedSessionId = false;
}
