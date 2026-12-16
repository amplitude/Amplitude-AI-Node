/**
 * Google Gemini provider wrapper with automatic tracking.
 */

import type { PrivacyConfig } from '../core/privacy.js';
import type { AmplitudeOrAI, GeminiResponse } from '../types.js';
import { calculateCost } from '../utils/costs.js';
import { tryRequire } from '../utils/resolve-module.js';
import { StreamingAccumulator } from '../utils/streaming.js';
import { applySessionContext, BaseAIProvider, contextFields } from './base.js';
import {
  safeErrorMessage,
  safeTrack,
  warnTrackingFailure,
} from '../utils/logger.js';

const _resolved = tryRequire('@google/generative-ai');
export const GEMINI_AVAILABLE = _resolved != null;
const _GeminiModule: Record<string, unknown> | null = _resolved;

export { _GeminiModule };

export interface GeminiOptions {
  amplitude: AmplitudeOrAI;
  apiKey?: string;
  privacyConfig?: PrivacyConfig | null;
  /**
   * Adopt an already-constructed `GoogleGenerativeAI` client instead of
   * building a fresh one from `apiKey`. Used by `wrap()` so the caller's
   * configured client (custom transport, base URL, etc.) is preserved.
   */
  client?: unknown;
  /** Pass the `@google/generative-ai` module directly to bypass `tryRequire` (required in bundler environments). */
  geminiModule?: unknown;
}

export class Gemini extends BaseAIProvider {
  private _client: unknown;

  constructor(options: GeminiOptions) {
    super({
      amplitude: options.amplitude,
      privacyConfig: options.privacyConfig,
      providerName: 'gemini',
    });

    if (options.client != null) {
      this._client = options.client;
      return;
    }

    const mod =
      (options.geminiModule as Record<string, unknown> | null) ?? _GeminiModule;
    if (mod == null) {
      throw new Error(
        '@google/generative-ai package is required. Install it with: npm install @google/generative-ai — or pass the module directly via the geminiModule option.',
      );
    }

    const GoogleGenAI = mod.GoogleGenerativeAI as new (
      apiKey: string,
    ) => unknown;
    this._client = new GoogleGenAI(options.apiKey ?? '');
  }

  async generateContent(
    model: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const clientObj = this._client as Record<string, unknown>;
    const getModel = clientObj.getGenerativeModel as (
      opts: Record<string, unknown>,
    ) => Record<string, unknown>;
    const genModel = getModel.call(this._client, { model });
    const generateFn = genModel.generateContent as (
      ...args: unknown[]
    ) => Promise<unknown>;

    const startTime = performance.now();

    try {
      const response = await generateFn.call(genModel, params);
      safeTrack(() => {
        const latencyMs = performance.now() - startTime;

        const extracted = extractGeminiResponse(response);
        let costUsd: number | null = null;
        if (extracted.inputTokens != null && extracted.outputTokens != null) {
          try {
            costUsd = calculateCost({
              modelName: model,
              inputTokens: extracted.inputTokens,
              outputTokens: extracted.outputTokens,
              cacheReadInputTokens: extracted.cacheReadTokens ?? 0,
              defaultProvider: 'google',
            });
          } catch {
            // cost calculation is best-effort
          }
        }

        const ctx = applySessionContext();
        this._track({
          ...contextFields(ctx),
          modelName: model,
          provider: 'gemini',
          responseContent: extracted.text,
          latencyMs,
          inputTokens: extracted.inputTokens,
          outputTokens: extracted.outputTokens,
          totalTokens: extracted.totalTokens,
          cacheReadInputTokens: extracted.cacheReadTokens,
          totalCostUsd: costUsd,
          finishReason: extracted.finishReason,
          toolCalls: extracted.functionCalls?.length
            ? extracted.functionCalls
            : undefined,
          toolDefinitions: extractGeminiToolDefinitions(params),
          systemPrompt: extractGeminiSystemPrompt(params),
          temperature: extractGeminiTemperature(params),
          topP: extractGeminiTopP(params),
          maxOutputTokens: extractGeminiMaxOutputTokens(params),
          isStreaming: false,
          providerRequestId: extracted.responseId,
        });
      });
      return response;
    } catch (error) {
      const latencyMs = performance.now() - startTime;
      const ctx = applySessionContext();

      this._track({
        ...contextFields(ctx),
        modelName: model,
        provider: 'gemini',
        responseContent: '',
        latencyMs,
        isError: true,
        errorMessage: safeErrorMessage(error),
      });

      throw error;
    }
  }

  async generateContentStream(
    model: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const ctx = applySessionContext();
    const startTime = performance.now();
    try {
      const clientObj = this._client as Record<string, unknown>;
      const getModel = clientObj.getGenerativeModel as (
        opts: Record<string, unknown>,
      ) => Record<string, unknown>;
      const genModel = getModel.call(this._client, { model });
      const streamFn = genModel.generateContentStream as
        | ((...args: unknown[]) => Promise<unknown>)
        | undefined;
      if (typeof streamFn !== 'function') {
        throw new Error('Gemini SDK does not expose generateContentStream');
      }

      const response = await streamFn.call(genModel, params);
      const streamResponse = response as Record<string, unknown>;
      const stream = streamResponse.stream as
        | AsyncIterable<unknown>
        | undefined;
      const finalResponse = streamResponse.response as
        | Promise<unknown>
        | undefined;

      if (!_isAsyncIterable(stream)) {
        throw new Error('Gemini stream response is not AsyncIterable');
      }

      return {
        ...streamResponse,
        stream: this._wrapStream(model, params, stream, finalResponse, ctx),
      };
    } catch (error) {
      this._track({
        ...contextFields(ctx),
        modelName: model,
        provider: 'gemini',
        responseContent: '',
        latencyMs: performance.now() - startTime,
        isError: true,
        errorMessage: safeErrorMessage(error),
        isStreaming: true,
      });
      throw error;
    }
  }

  get client(): unknown {
    return this._client;
  }

  private async *_wrapStream(
    model: string,
    params: Record<string, unknown>,
    stream: AsyncIterable<unknown>,
    finalResponse: Promise<unknown> | undefined,
    ctx: ReturnType<typeof applySessionContext>,
  ): AsyncGenerator<unknown> {
    const accumulator = new StreamingAccumulator();
    let responseId: string | undefined;

    try {
      for await (const chunk of stream) {
        try {
          const extracted = extractGeminiResponse(chunk);
          responseId ??= extracted.responseId;
          if (extracted.text) accumulator.addContent(extracted.text);
          if (Array.isArray(extracted.functionCalls)) {
            for (const fc of extracted.functionCalls) accumulator.addToolCall(fc);
          }
          if (extracted.finishReason != null) {
            accumulator.finishReason = String(extracted.finishReason);
          }
          accumulator.setUsage({
            inputTokens: extracted.inputTokens,
            outputTokens: extracted.outputTokens,
            totalTokens: extracted.totalTokens,
            cacheReadTokens: extracted.cacheReadTokens,
          });
        } catch (trackingError) {
          warnTrackingFailure(trackingError);
        }
        yield chunk;
      }
    } catch (error) {
      accumulator.setError(
        safeErrorMessage(error),
      );
      throw error;
    } finally {
      try {
        if (finalResponse != null) {
          try {
            const extractedFinal = extractGeminiResponse(await finalResponse);
            responseId ??= extractedFinal.responseId;
            accumulator.setUsage({
              inputTokens: extractedFinal.inputTokens,
              outputTokens: extractedFinal.outputTokens,
              totalTokens: extractedFinal.totalTokens,
              cacheReadTokens: extractedFinal.cacheReadTokens,
            });
            if (extractedFinal.finishReason != null) {
              accumulator.finishReason = String(extractedFinal.finishReason);
            }
            if (
              Array.isArray(extractedFinal.functionCalls) &&
              accumulator.toolCalls.length === 0
            ) {
              for (const fc of extractedFinal.functionCalls) {
                accumulator.addToolCall(fc);
              }
            }
          } catch {
            // best-effort final response extraction
          }
        }

        const state = accumulator.getState();
        let costUsd: number | null = null;
        if (state.inputTokens != null && state.outputTokens != null) {
          try {
            costUsd = calculateCost({
              modelName: model,
              inputTokens: state.inputTokens,
              outputTokens: state.outputTokens,
              cacheReadInputTokens: state.cacheReadTokens ?? 0,
              defaultProvider: 'google',
            });
          } catch {
            // cost calculation is best-effort
          }
        }

        this._track({
          ...contextFields(ctx),
          modelName: model,
          provider: 'gemini',
          responseContent: state.content,
          latencyMs: accumulator.elapsedMs,
          inputTokens: state.inputTokens,
          outputTokens: state.outputTokens,
          totalTokens: state.totalTokens,
          cacheReadInputTokens: state.cacheReadTokens,
          totalCostUsd: costUsd,
          finishReason: state.finishReason,
          toolCalls: state.toolCalls.length > 0 ? state.toolCalls : undefined,
          toolDefinitions: extractGeminiToolDefinitions(params),
          systemPrompt: extractGeminiSystemPrompt(params),
          temperature: extractGeminiTemperature(params),
          topP: extractGeminiTopP(params),
          maxOutputTokens: extractGeminiMaxOutputTokens(params),
          providerTtfbMs: state.ttfbMs,
          isStreaming: true,
          isError: state.isError,
          errorMessage: state.errorMessage,
          providerRequestId: responseId,
        });
      } catch (trackingError) {
        warnTrackingFailure(trackingError);
      }
    }
  }
}

export function extractGeminiResponse(response: unknown): {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  finishReason?: string;
  functionCalls?: Array<Record<string, unknown>>;
  responseId?: string;
} {
  const resp = response as GeminiResponse;
  const respObj = resp.response ?? resp;
  const responseId =
    typeof respObj.responseId === 'string' && respObj.responseId.trim()
      ? respObj.responseId.trim()
      : undefined;
  let text = '';
  if (typeof respObj.text === 'function') {
    try {
      text = String(respObj.text());
    } catch {
      // text() throws when the response has no candidates (e.g. safety block)
    }
  }
  const usage = respObj.usageMetadata;

  const candidate = respObj.candidates?.[0];
  const finishReason = candidate?.finishReason;

  const parts = candidate?.content?.parts;
  const functionCalls = parts
    ?.filter((p) => p.functionCall != null)
    .map((p) => p.functionCall as Record<string, unknown>);

  return {
    text,
    // Gemini's promptTokenCount already includes cached tokens; cachedContentTokenCount
    // is a subset reported separately so the cache-read discount can be applied
    // (AA-151026 C2). Pass it through to calculateCost as cacheReadInputTokens.
    inputTokens: usage?.promptTokenCount,
    outputTokens: usage?.candidatesTokenCount,
    totalTokens: usage?.totalTokenCount,
    cacheReadTokens: usage?.cachedContentTokenCount,
    finishReason,
    functionCalls: functionCalls?.length ? functionCalls : undefined,
    responseId,
  };
}

function extractGeminiSystemPrompt(
  params: Record<string, unknown>,
): string | undefined {
  const config = params.generationConfig as Record<string, unknown> | undefined;
  const instruction = params.systemInstruction ?? config?.systemInstruction;
  if (typeof instruction === 'string') return instruction;
  if (instruction == null || typeof instruction !== 'object') return undefined;
  const { parts, text } = instruction as Record<string, unknown>;
  if (typeof text === 'string') return text;
  const entries = Array.isArray(instruction) ? instruction : parts;
  if (!Array.isArray(entries)) return undefined;
  const combined = entries.map((part: unknown) => {
    if (typeof part === 'string') return part;
    if (part == null || typeof part !== 'object') return '';
    const value = (part as Record<string, unknown>).text;
    return typeof value === 'string' ? value : '';
  }).join('');
  return combined || undefined;
}

function extractGeminiTemperature(
  params: Record<string, unknown>,
): number | undefined {
  return (params.generationConfig as Record<string, unknown> | undefined)
    ?.temperature as number | undefined;
}

function extractGeminiTopP(
  params: Record<string, unknown>,
): number | undefined {
  return (params.generationConfig as Record<string, unknown> | undefined)
    ?.topP as number | undefined;
}

function extractGeminiMaxOutputTokens(
  params: Record<string, unknown>,
): number | undefined {
  return (params.generationConfig as Record<string, unknown> | undefined)
    ?.maxOutputTokens as number | undefined;
}

function extractGeminiToolDefinitions(
  params: Record<string, unknown>,
): Array<Record<string, unknown>> | undefined {
  const tools = params.tools;
  return Array.isArray(tools) && tools.length > 0
    ? (tools as Array<Record<string, unknown>>)
    : undefined;
}

function _isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value != null &&
    typeof (value as Record<symbol, unknown>)[Symbol.asyncIterator] ===
      'function'
  );
}
