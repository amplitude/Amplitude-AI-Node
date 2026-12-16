import { setImmediate } from 'node:timers/promises';
import { updatePrices, waitForUpdate } from '@pydantic/genai-prices';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchLivePriceData, validateLivePriceData } from '../../src/utils/live-price-data.js';

const knownModel = { modelName: 'gpt-4o', defaultProvider: 'openai', inputTokens: 1_000_000, outputTokens: 0 };
const bundled = await waitForUpdate();
if (!bundled) throw new Error('No bundled pricing');
const openai = bundled.find((provider) => provider.id === 'openai');
if (!openai) throw new Error('No bundled OpenAI pricing');
const addedModel = { id: 'test-addition', match: { equals: 'test-addition' }, prices: { input_mtok: 2 } };

let installed: typeof bundled | null;
beforeAll(async () => { installed = await waitForUpdate(); });
afterEach(async () => {
  updatePrices(({ setProviderData }) => setProviderData(installed));
  await waitForUpdate();
  vi.unstubAllGlobals();
});

async function runUpdate(data: unknown) {
  vi.resetModules();
  const sdk = await import('../../src/utils/costs.js');
  let bodyRead!: () => void;
  const bodyDone = new Promise<void>((resolve) => { bodyRead = resolve; });
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(data)));
      controller.close();
      bodyRead();
    },
  });
  const fetch = vi.fn().mockResolvedValue(new Response(body));
  vi.stubGlobal('fetch', fetch);
  const before = sdk.calculateCost(knownModel);
  sdk.enableLivePriceUpdates();
  await bodyDone;
  await setImmediate();
  expect(fetch).toHaveBeenCalledOnce();
  return { sdk, before };
}

describe('live price data', () => {
  it('keeps the previous price when a conditional or variant price is invalid', async () => {
    const model = {
      ...addedModel,
      price_variants: [{ prices: [{ prices: { input_mtok: { base: 1, tiers: [{ start: 100, price: -1 }] } } }] }],
    };
    const { sdk, before } = await runUpdate([{ ...openai, models: [model] }]);
    expect(before).toBeGreaterThan(0);
    expect(sdk.calculateCost(knownModel)).toBe(before);
  });

  it('loads an exact new match while keeping the bundled model for unsupported matches', async () => {
    const existing = openai.models.find((model) => model.id === 'gpt-4o')!;
    const models = [
      { ...existing, match: { and: [{ equals: existing.id }, { regex: 'unused-catalog-pattern' }] } },
      addedModel,
    ];
    const { sdk, before } = await runUpdate([{ ...openai, models }]);
    expect(sdk.calculateCost(knownModel)).toBe(before);
    expect(sdk.calculateCost({ ...knownModel, modelName: addedModel.id })).toBe(2);
  });

  it('rejects invalid top-level data and oversized downloads', async () => {
    expect(() => validateLivePriceData({ providers: [] }, bundled)).toThrow('Invalid provider catalog');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(' '.repeat(2 * 1024 * 1024 + 1))));
    await expect(fetchLivePriceData('https://example.test/prices')).rejects.toThrow('download limit');
  });
});
