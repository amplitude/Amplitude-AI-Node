/**
 * OTEL SpanProcessor that routes completed spans through SpanEventMapper.
 *
 * Register this processor on a TracerProvider to automatically convert
 * every span into the appropriate [Agent] event(s).
 */

import { getLogger } from '../utils/logger.js';
import type { OtelSpan } from './mapper.js';

const logger = getLogger();

export interface SpanProcessor {
  onStart(span: OtelSpan, parentContext?: unknown): void;
  onEnd(span: OtelSpan): void;
  shutdown(): Promise<void>;
  forceFlush(timeoutMillis?: number): Promise<void>;
}

export interface SpanMapperLike {
  mapAndTrack(span: OtelSpan): void;
  observeStart?(span: OtelSpan): void;
}

export class AmplitudeEventSpanProcessor implements SpanProcessor {
  private readonly _mapper: SpanMapperLike;

  constructor(mapper: SpanMapperLike) {
    this._mapper = mapper;
  }

  onStart(span: OtelSpan, _parentContext?: unknown): void {
    // Mapping happens at span end; identity is noted now.
    try {
      this._mapper.observeStart?.(span);
    } catch (e) {
      logger.debug(`Failed to observe span start: ${e}`);
    }
  }

  onEnd(span: OtelSpan): void {
    try {
      this._mapper.mapAndTrack(span);
    } catch (e) {
      logger.debug(`Failed to map span to Amplitude event: ${e}`);
    }
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(_timeoutMillis?: number): Promise<void> {
    return Promise.resolve();
  }
}
