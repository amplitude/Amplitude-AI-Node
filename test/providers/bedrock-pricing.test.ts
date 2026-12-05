import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROP_COST_USD, PROP_MODEL_NAME } from '../../src/core/constants.js';
import {
  _resetBedrockArnWarnings,
  bedrockPricingModelId,
  inferenceProfileArnWarning,
} from '../../src/providers/bedrock-pricing.js';

const mockSend = vi.fn();

vi.mock('../../src/utils/resolve-module.js', () => ({
  tryRequire: vi.fn((name: string) => {
    if (name === '@aws-sdk/client-bedrock-runtime') {
      return {
        ConverseCommand: class MockConverseCommand {
          constructor(public params: Record<string, unknown>) {}
        },
        ConverseStreamCommand: class MockConverseStreamCommand {
          constructor(public params: Record<string, unknown>) {}
        },
      };
    }
    return null;
  }),
}));

const APP_ARN = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123';
const BASE_MODEL = 'anthropic.claude-3-haiku-20240307-v1:0';
const RESPONSE = {
  output: { message: { content: [{ text: 'ok' }] } },
  usage: { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 },
  stopReason: 'end_turn',
};

describe('bedrockPricingModelId', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach((): void => {
    _resetBedrockArnWarnings();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach((): void => {
    warn.mockRestore();
  });

  it('returns a plain model ID unchanged', (): void => {
    expect(bedrockPricingModelId(BASE_MODEL)).toBe(BASE_MODEL);
    expect(warn).not.toHaveBeenCalled();
  });

  it('prices foundation-model and system inference profile ARNs by their model ID', (): void => {
    expect(
      bedrockPricingModelId(`arn:aws:bedrock:us-east-1::foundation-model/${BASE_MODEL}`),
    ).toBe(BASE_MODEL);
    expect(
      bedrockPricingModelId(
        `arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.${BASE_MODEL}`,
      ),
    ).toBe(`us.${BASE_MODEL}`);
    expect(warn).not.toHaveBeenCalled();
  });

  it('prefers the per-call override, then the alias', (): void => {
    expect(bedrockPricingModelId(APP_ARN, { [APP_ARN]: BASE_MODEL }, 'override-model')).toBe(
      'override-model',
    );
    expect(bedrockPricingModelId(APP_ARN, { [APP_ARN]: BASE_MODEL })).toBe(BASE_MODEL);
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns null and warns once per unaliased application profile ARN', (): void => {
    expect(bedrockPricingModelId(APP_ARN)).toBeNull();
    expect(bedrockPricingModelId(APP_ARN)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(`[amplitude-ai] ${inferenceProfileArnWarning(APP_ARN)}`);
    expect(inferenceProfileArnWarning(APP_ARN)).toBe(
      `Cost unavailable for Bedrock inference profile ARN ${APP_ARN}; set modelAliases={ [arn]: "<base model id>" } on Bedrock(...) or patch(...), or pass amplitudePricingModelId to a Bedrock(...) call`,
    );

    const other = `${APP_ARN}-other`;
    bedrockPricingModelId(other);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('caps the number of distinct ARNs it warns about', (): void => {
    for (let i = 0; i < 150; i++) bedrockPricingModelId(`${APP_ARN}-${i}`);
    expect(warn).toHaveBeenCalledTimes(100);
  });
});

describe('Bedrock modelAliases and amplitudePricingModelId', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach((): void => {
    _resetBedrockArnWarnings();
    mockSend.mockReset();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach((): void => {
    warn.mockRestore();
  });

  async function converse(
    options: Record<string, unknown>,
    request: Record<string, unknown>,
  ): Promise<{ props: Record<string, unknown>; sent: Record<string, unknown> }> {
    const { Bedrock } = await import('../../src/providers/bedrock.js');
    const amp = { track: vi.fn() };
    mockSend.mockResolvedValueOnce(RESPONSE);
    const provider = new Bedrock({ amplitude: amp, client: { send: mockSend }, ...options });
    await provider.converse({ messages: [{ role: 'user', content: [{ text: 'Hi' }] }], ...request });
    const event = amp.track.mock.calls[0]?.[0] as Record<string, unknown>;
    const command = mockSend.mock.calls[0]?.[0] as { params: Record<string, unknown> };
    return { props: event.event_properties as Record<string, unknown>, sent: command.params };
  }

  it('prices an aliased application profile ARN as the base model and keeps the ARN as the model name', async (): Promise<void> => {
    const { props } = await converse({ modelAliases: { [APP_ARN]: BASE_MODEL } }, { modelId: APP_ARN });
    expect(props[PROP_MODEL_NAME]).toBe(APP_ARN);
    expect(props[PROP_COST_USD]).toBeGreaterThan(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('records no cost and warns for an unaliased application profile ARN', async (): Promise<void> => {
    const { props } = await converse({}, { modelId: APP_ARN });
    expect(props[PROP_MODEL_NAME]).toBe(APP_ARN);
    expect(props[PROP_COST_USD]).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('uses amplitudePricingModelId for cost and never sends it to Bedrock', async (): Promise<void> => {
    const { props, sent } = await converse(
      {},
      { modelId: APP_ARN, amplitudePricingModelId: BASE_MODEL },
    );
    expect(props[PROP_MODEL_NAME]).toBe(APP_ARN);
    expect(props[PROP_COST_USD]).toBeGreaterThan(0);
    expect(sent).not.toHaveProperty('amplitudePricingModelId');
    expect(sent.modelId).toBe(APP_ARN);
    expect(warn).not.toHaveBeenCalled();
  });
});
