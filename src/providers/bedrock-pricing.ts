/**
 * Cost-lookup model IDs for Bedrock, kept apart from the provider wrapper so
 * `patch()` can use them without loading the AWS SDK module.
 */

import { getLogger } from '../utils/logger.js';

export function inferenceProfileArnWarning(arn: string): string {
  return `Cost unavailable for Bedrock inference profile ARN ${arn}; set modelAliases={ [arn]: "<base model id>" } on Bedrock(...) or patch(...), or pass amplitudePricingModelId to a Bedrock(...) call`;
}

// `arn:<partition>:bedrock:<region>:<account>:<resource type>/<resource id>`
const BEDROCK_ARN_RE = /^arn:aws[a-z-]*:bedrock:[^:]*:[^:]*:([a-z-]+)\/(.+)$/;
// Resource types whose ID is itself a priceable model ID (`us.anthropic.claude-...`).
const SELF_DESCRIBING_ARN_KINDS = new Set(['foundation-model', 'inference-profile']);
const MAX_ARN_WARNINGS = 100;
const _warnedArns = new Set<string>();

function _warnUnpricedArn(arn: string): void {
  if (_warnedArns.has(arn) || _warnedArns.size >= MAX_ARN_WARNINGS) return;
  _warnedArns.add(arn);
  getLogger().warn(inferenceProfileArnWarning(arn));
}

/** @internal Reset the once-per-ARN warnings. For test isolation only. */
export function _resetBedrockArnWarnings(): void {
  _warnedArns.clear();
}

/**
 * The resource ID of a Bedrock ARN and whether it is itself a priceable model
 * ID, or `null` when `modelId` is not a Bedrock ARN.
 */
export function parseBedrockArn(
  modelId: string,
): { resourceId: string; selfDescribing: boolean } | null {
  const match = BEDROCK_ARN_RE.exec(modelId);
  if (match == null) return null;
  return {
    resourceId: match[2] ?? '',
    selfDescribing: SELF_DESCRIBING_ARN_KINDS.has(match[1] ?? ''),
  };
}

/**
 * The model ID to look up the price for, or `null` when it cannot be priced.
 *
 * Order: the per-call `amplitudePricingModelId`, then `modelAliases`, then
 * `modelId` itself. Foundation-model and system inference profile ARNs carry
 * a model ID and are priced by it; any other ARN (an application inference
 * profile) needs an alias and warns once when it has none.
 */
export function bedrockPricingModelId(
  modelId: string,
  modelAliases?: Readonly<Record<string, string>> | null,
  override?: unknown,
): string | null {
  if (typeof override === 'string' && override) return override;
  const alias = modelAliases != null && Object.hasOwn(modelAliases, modelId) ? modelAliases[modelId] : undefined;
  if (alias) return alias;
  const arn = parseBedrockArn(modelId);
  if (arn == null) return modelId;
  if (arn.selfDescribing) return arn.resourceId || null;
  _warnUnpricedArn(modelId);
  return null;
}
