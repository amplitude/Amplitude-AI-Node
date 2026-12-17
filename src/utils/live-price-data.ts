import type { Provider } from '@pydantic/genai-prices';

const MAX_PRICE_DATA_BYTES = 2 * 1024 * 1024;
const MAX_MATCH_DEPTH = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function fetchLivePriceData(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok || !response.body) throw new Error('Price data unavailable');

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_PRICE_DATA_BYTES) throw new Error('Price data exceeds the download limit');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function visitMatch(value: unknown, regex: (pattern: string) => boolean, depth = 0): boolean {
  if (!isRecord(value) || depth >= MAX_MATCH_DEPTH) throw new Error('Invalid price match');
  const entries = Object.entries(value);
  const [entry] = entries;
  if (!entry || entries.length !== 1) throw new Error('Invalid price match');
  const [kind, pattern] = entry;
  if (kind === 'and' || kind === 'or') {
    if (!Array.isArray(pattern)) throw new Error('Invalid price match');
    return pattern.map((child) => visitMatch(child, regex, depth + 1)).every(Boolean);
  }
  if (typeof pattern !== 'string') throw new Error('Invalid price match');
  if (kind === 'regex') return regex(pattern);
  if (['contains', 'ends_with', 'equals', 'starts_with'].includes(kind)) return true;
  throw new Error('Unknown price match');
}

function visitProviderMatches(provider: Record<string, unknown>, regex: (pattern: string) => boolean): boolean {
  return [provider.model_match, provider.provider_match]
    .map((match) => match == null || visitMatch(match, regex)).every(Boolean);
}

function nonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validPrice(value: unknown): boolean {
  return nonNegative(value) || (
    isRecord(value) && nonNegative(value.base) && Array.isArray(value.tiers) &&
    value.tiers.every((tier: unknown) => isRecord(tier) && nonNegative(tier.start) && nonNegative(tier.price))
  );
}

function validPriceMap(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(validPrice);
}

function validPrices(value: unknown): boolean {
  return Array.isArray(value)
    ? value.length > 0 && value.every((entry: unknown) => isRecord(entry) && validPriceMap(entry.prices))
    : validPriceMap(value);
}

export function validateLivePriceData(data: unknown, bundled: Provider[]): Provider[] {
  if (!Array.isArray(data) || data.length === 0) throw new Error('Invalid provider catalog');
  const patterns = new Set<string>();
  const apiPatterns = new Set(bundled.map((provider) => provider.api_pattern));
  const bundledById = new Map(bundled.map((provider) => [provider.id, provider]));
  const addPattern = (pattern: string) => Boolean(patterns.add(pattern));
  for (const provider of bundled) {
    visitProviderMatches({ ...provider }, addPattern);
    for (const model of provider.models) visitMatch(model.match, addPattern);
  }

  const isBundledPattern = (pattern: string) => patterns.has(pattern);
  const catalog: Provider[] = [];
  const ids = new Set<string>();
  for (const entry of data as unknown[]) {
    if (
      !isRecord(entry) || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id) ||
      typeof entry.name !== 'string' || typeof entry.api_pattern !== 'string' || !Array.isArray(entry.models)
    ) {
      throw new Error('Invalid provider');
    }
    ids.add(entry.id);
    const original = bundledById.get(entry.id);
    const originals = new Map(original?.models.map((model) => [model.id, model]));
    const providerMatches = visitProviderMatches(entry, isBundledPattern);
    const models: Provider['models'] = [];
    for (const model of entry.models as unknown[]) {
      if (
        !isRecord(model) || typeof model.id !== 'string' || !model.id || !validPrices(model.prices) ||
        (model.price_variants !== undefined && (!Array.isArray(model.price_variants) ||
          !model.price_variants.every((variant: unknown) => isRecord(variant) && validPrices(variant.prices))))
      ) {
        throw new Error('Invalid model pricing');
      }
      if (visitMatch(model.match, isBundledPattern)) models.push(model as unknown as Provider['models'][number]);
      else {
        const fallback = originals.get(model.id);
        if (fallback) models.push(fallback);
      }
    }
    if (providerMatches && apiPatterns.has(entry.api_pattern)) {
      catalog.push({ ...entry, models } as unknown as Provider);
    } else if (original) {
      catalog.push(original);
    }
  }
  if (catalog.length === 0) throw new Error('No usable price data');
  return catalog;
}
