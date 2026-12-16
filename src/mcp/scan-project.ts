import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, basename, dirname, isAbsolute, parse, resolve, sep } from 'node:path';
import { type OutcomesWorkflowState, outcomesWorkflowState } from '../cli/outcomes-workflow.js';
import { EXPERIMENT_DEPS, type FlagCallSite, flagCallSites } from './experiment-deps.js';
import { analyzeFileInstrumentation, redactSecrets } from './validate-file.js';

const MAX_FLAG_READS = 50; // flag_call_sites entries reported per scan

export interface CodingAgentsScan {
  /** Harnesses with project config here: `claude-code`, `codex`, `goose`, `cursor`, `gemini`, `copilot`. */
  harnesses: string[];
  /** Agent SDK dependencies the app is built on. */
  agent_sdks: string[];
  has_claude_dir: boolean;
  has_codex_dir: boolean;
  has_goose_config: boolean;
  /** `.cursor/` or `.cursorrules` (Cursor). */
  has_cursor_config: boolean;
  /** `.gemini/` or `GEMINI.md` (Gemini CLI). */
  has_gemini_config: boolean;
  /** `.github/copilot-instructions.md` or `.github/hooks/` (GitHub Copilot). */
  has_copilot_config: boolean;
  has_claude_md: boolean;
  has_agents_md: boolean;
  has_github_workflows: boolean;
  /** Repo-relative path of an existing prepare-commit-msg hook, or null. */
  existing_prepare_commit_msg: string | null;
  /** True when `amplitude-ai coding-agents init` has already run. */
  has_amplitude_setup: boolean;
  /** `.github/workflows/agent-outcomes.yml` compared with the shipped template. */
  outcomes_workflow: OutcomesWorkflowState;
}

const CODING_AGENT_SDK_DEPS = ['@openai/codex-sdk', '@anthropic-ai/claude-agent-sdk'];
const OUTCOMES_WORKFLOW = '.github/workflows/agent-outcomes.yml';

function readGitHooksPath(rootPath: string): string | null {
  const config = readRegularFileCapped(join(rootPath, '.git', 'config'), 256 * 1024);
  const match = config ? /^\s*hooksPath\s*=\s*(.+?)\s*$/im.exec(config) : null;
  return match?.[1] ?? null;
}

export function scanCodingAgents(rootPath: string, allDeps: Set<string>): CodingAgentsScan {
  const has = (rel: string) => existsSync(join(rootPath, rel));
  const hasClaudeDir = has('.claude');
  const hasCodexDir = has('.codex');
  const hasGooseConfig = has('.goosehints') || has('.goose');
  const hasCursorConfig = has('.cursor') || has('.cursorrules');
  const hasGeminiConfig = has('.gemini') || has('GEMINI.md');
  const hasCopilotConfig = has('.github/copilot-instructions.md') || has('.github/hooks');
  const hasClaudeMd = has('CLAUDE.md');
  const hasAgentsMd = has('AGENTS.md');
  const harnesses: string[] = [];
  if (hasClaudeDir || hasClaudeMd) harnesses.push('claude-code');
  if (hasCodexDir) harnesses.push('codex');
  if (hasGooseConfig) harnesses.push('goose');
  if (hasCursorConfig) harnesses.push('cursor');
  if (hasGeminiConfig) harnesses.push('gemini');
  if (hasCopilotConfig) harnesses.push('copilot');

  const hooksPath = readGitHooksPath(rootPath);
  const hookCandidates = [
    ...(hooksPath && !hooksPath.startsWith('/') ? [`${hooksPath.replace(/\/$/, '')}/prepare-commit-msg`] : []),
    '.githooks/prepare-commit-msg',
    '.husky/prepare-commit-msg',
    '.git/hooks/prepare-commit-msg',
  ];
  const existingHook = hookCandidates.find((rel) => has(rel)) ?? null;
  const hookText = existingHook ? readRegularFileCapped(join(rootPath, existingHook), 64 * 1024) : null;
  const workflowText = has(OUTCOMES_WORKFLOW)
    ? readRegularFileCapped(join(rootPath, OUTCOMES_WORKFLOW), 256 * 1024)
    : null;

  return {
    harnesses,
    agent_sdks: CODING_AGENT_SDK_DEPS.filter((dep) => allDeps.has(dep)),
    has_claude_dir: hasClaudeDir,
    has_codex_dir: hasCodexDir,
    has_goose_config: hasGooseConfig,
    has_cursor_config: hasCursorConfig,
    has_gemini_config: hasGeminiConfig,
    has_copilot_config: hasCopilotConfig,
    has_claude_md: hasClaudeMd,
    has_agents_md: hasAgentsMd,
    has_github_workflows: has('.github/workflows'),
    existing_prepare_commit_msg: existingHook,
    has_amplitude_setup: has(OUTCOMES_WORKFLOW) || Boolean(hookText?.includes('Agent-Session-Id')),
    outcomes_workflow: has(OUTCOMES_WORKFLOW)
      ? workflowText === null
        ? 'customized'
        : outcomesWorkflowState(workflowText)
      : 'missing',
  };
}

export interface ScanResult {
  project_name: string | null;
  runtime: 'node';
  language: 'typescript' | 'javascript';
  framework: string | null;
  providers: string[];
  agent_frameworks: string[];
  package_manager: string | null;
  existing_instrumentation: {
    has_amplitude_ai: boolean;
    has_patch: boolean;
    has_wrappers: boolean;
    has_session_context: boolean;
  };
  agents: Array<{
    inferred_id: string;
    file: string;
    call_sites: number;
    is_instrumented: boolean;
    is_route_handler: boolean;
    inferred_description: string | null;
    call_site_details: Array<{
      line: number;
      provider: string;
      api: string;
      instrumented: boolean;
      containing_function: string | null;
      code_context: string;
    }>;
    tool_definitions: string[];
    function_definitions: string[];
  }>;
  total_call_sites: number;
  instrumented_call_sites: number;
  uninstrumented_call_sites: number;
  is_multi_agent: boolean;
  multi_agent_signals: string[];
  has_fan_out: boolean;
  has_streaming: boolean;
  has_vercel_ai_sdk: boolean;
  has_edge_runtime: boolean;
  has_assistants_api: boolean;
  has_langgraph: boolean;
  message_queue_deps: string[];
  has_frontend_deps: boolean;
  has_otel_deps: boolean;
  otel_packages: string[];
  /** Feature flag or experimentation SDKs in the dependencies. */
  experiment_packages: string[];
  /** Where the code reads a flag or experiment assignment (first 50). */
  flag_call_sites: FlagCallSite[];
  /** Coding agents used on this repo, and the outcome plumbing already present. */
  coding_agents: CodingAgentsScan;
  recommendations: string[];
  recommended_tier: 'quick_start' | 'standard' | 'advanced';
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx']);
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.next',
  '.git',
  '__tests__',
  'test',
]);
const MAX_DEPTH = 5;
export const MAX_SCAN_FILES = 5000;
export const MAX_SCAN_FILE_BYTES = 1_000_000;
const SKIP_FILE_RE = /\.d\.ts$|\.min\.[cm]?js$/;

const FRAMEWORK_DEPS: Array<[string, string]> = [
  ['next', 'nextjs'],
  ['express', 'express'],
  ['fastify', 'fastify'],
  ['hono', 'hono'],
  ['@remix-run/node', 'remix'],
];

const PROVIDER_DEPS = [
  'openai',
  '@anthropic-ai/sdk',
  '@google/generative-ai',
  '@google/genai',
  '@aws-sdk/client-bedrock-runtime',
  '@mistralai/mistralai',
  '@azure/openai',
  'cohere-ai',
];

const AGENT_FRAMEWORK_DEPS = [
  'langchain',
  '@langchain/core',
  'llamaindex',
  '@openai/agents',
  'crewai',
];

const MESSAGE_QUEUE_DEPS = [
  'bullmq',
  'bull',
  'ioredis',
  'amqplib',
  '@aws-sdk/client-sqs',
  'kafkajs',
  '@google-cloud/pubsub',
];

const FRONTEND_DEPS = [
  'react',
  'vue',
  'svelte',
  '@sveltejs/kit',
  'angular',
  '@angular/core',
];

const OTEL_DEPS = [
  '@opentelemetry/api',
  '@opentelemetry/sdk-trace-base',
  '@opentelemetry/sdk-trace-node',
  '@opentelemetry/exporter-trace-otlp-grpc',
  '@opentelemetry/exporter-trace-otlp-http',
  '@opentelemetry/exporter-trace-otlp-proto',
  '@opentelemetry/instrumentation',
  '@opentelemetry/auto-instrumentations-node',
  '@traceloop/node-server-sdk',
];

// Tightened to LLM-specific contexts: stream:true near model/messages, or Vercel AI SDK fns
const STREAMING_RE = /streamText\s*\(|useChat\s*\(|stream\s*:\s*true/;

const VERCEL_AI_SDK_DEPS = ['ai', '@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/google', '@ai-sdk/mistral'];
const VERCEL_AI_SDK_RE = /\b(?:streamText|generateText|streamObject|generateObject|useChat|useCompletion|useAssistant)\s*\(/;

const EDGE_RUNTIME_RE = /runtime\s*=\s*['"]edge['"]/;

const ASSISTANTS_API_RE = /\.beta\.(?:threads|assistants)\./;

const LANGGRAPH_DEPS = ['@langchain/langgraph'];

const MULTI_AGENT_CODE_RE = /\.child\s*\(|\.runAs\s*\(|\.runAsSync\s*\(/;

const ROUTE_HANDLER_RE =
  /export\s+async\s+function\s+(?:POST|GET|PUT|DELETE)\b|app\.\s*(?:get|post|put|delete)\s*\(|router\./;

export function isPathInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Resolve `rootPath` for scanning. Returns the real path when it lies inside
 * one of `allowedRoots` (each resolved with realpath), otherwise null.
 */
export function resolveScanRoot(rootPath: string, allowedRoots: string[]): string | null {
  if (!rootPath) return null;
  const real = realpathOrNull(resolve(rootPath));
  if (!real) return null;
  for (const allowed of allowedRoots) {
    const realAllowed = realpathOrNull(resolve(allowed));
    if (realAllowed && isPathInside(real, realAllowed)) return real;
  }
  return null;
}

/**
 * Read a regular file through one descriptor so the type and size checks
 * apply to the bytes actually read. Returns null for non-files, files over
 * `maxBytes`, and symlinks at the final path component.
 */
export function readRegularFileCapped(path: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * True for roots too broad to scan: the filesystem root and any directory
 * that contains the user's home directory (e.g. `/Users`, `/home`).
 */
export function isBroadScanRoot(root: string): boolean {
  const real = realpathOrNull(resolve(root));
  if (!real) return false;
  if (real === parse(real).root) return true;
  const home = realpathOrNull(homedir());
  return home != null && home !== real && isPathInside(home, real);
}

/**
 * Roots a scan may target when the MCP client does not provide any: the
 * server's working directory, unless that is the filesystem root or home.
 */
export function defaultScanRoots(cwd: string = process.cwd()): string[] {
  const real = realpathOrNull(cwd);
  if (!real) return [];
  const home = realpathOrNull(homedir());
  if (real === parse(real).root || real === home) return [];
  return [real];
}

/**
 * Walks `dir` without following directory symlinks. File symlinks are only
 * included when their target stays inside `realRoot`.
 */
function collectSourceFiles(
  dir: string,
  realRoot: string,
  depth: number,
  visited: Set<string>,
  budget: { files: number },
): string[] {
  if (depth > MAX_DEPTH || budget.files >= MAX_SCAN_FILES) return [];
  const realDir = realpathOrNull(dir);
  if (!realDir || visited.has(realDir) || !isPathInside(realDir, realRoot)) return [];
  visited.add(realDir);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const files: string[] = [];
  const take = (path: string, size: number): void => {
    if (size > MAX_SCAN_FILE_BYTES || budget.files >= MAX_SCAN_FILES) return;
    budget.files++;
    files.push(path);
  };
  for (const entry of entries) {
    if (budget.files >= MAX_SCAN_FILES) break;
    if (SKIP_DIRS.has(entry) || SKIP_FILE_RE.test(entry)) continue;
    const fullPath = join(dir, entry);
    let stat: ReturnType<typeof lstatSync> | undefined;
    try {
      stat = lstatSync(fullPath);
    } catch {
      continue;
    }
    const ext = entry.slice(entry.lastIndexOf('.'));
    if (stat.isSymbolicLink()) {
      if (!SOURCE_EXTENSIONS.has(ext)) continue;
      const target = realpathOrNull(fullPath);
      if (!target || !isPathInside(target, realRoot)) continue;
      try {
        const targetStat = statSync(target);
        if (targetStat.isFile()) take(target, targetStat.size);
      } catch {
        // dangling or unreadable
      }
    } else if (stat.isDirectory()) {
      files.push(...collectSourceFiles(fullPath, realRoot, depth + 1, visited, budget));
    } else if (stat.isFile() && SOURCE_EXTENSIONS.has(ext)) {
      take(fullPath, stat.size);
    }
  }
  return files;
}

function inferAgentId(filePath: string): string {
  const base = basename(filePath).replace(/\.[^.]+$/, '');
  let id = base;
  if (base === 'route' || base === 'index') {
    id = basename(dirname(filePath)) || base;
  }
  // Ids flow into instrument_file's generated code; keep them to a safe charset.
  const safe = id.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128);
  return safe || 'agent';
}

function inferDescription(
  filePath: string,
  isRouteHandler: boolean,
): string | null {
  const agentId = inferAgentId(filePath);
  if (isRouteHandler) {
    return `Route handler agent: ${agentId}`;
  }
  if (/agent|worker|service/i.test(filePath)) {
    return `Background agent: ${agentId}`;
  }
  return null;
}

function readPackageJson(
  rootPath: string,
): {
  name: string | null;
  allDeps: Set<string>;
} {
  const pkgPath = join(rootPath, 'package.json');
  const realPkg = realpathOrNull(pkgPath);
  if (!realPkg || !isPathInside(realPkg, rootPath)) {
    return { name: null, allDeps: new Set() };
  }
  try {
    const raw = readRegularFileCapped(realPkg, MAX_SCAN_FILE_BYTES);
    if (raw == null) return { name: null, allDeps: new Set() };
    const pkg = JSON.parse(raw) as Record<string, unknown>;
    const name = typeof pkg.name === 'string' ? pkg.name : null;
    const deps = (pkg.dependencies ?? {}) as Record<string, string>;
    const devDeps = (pkg.devDependencies ?? {}) as Record<string, string>;
    const allDeps = new Set([...Object.keys(deps), ...Object.keys(devDeps)]);
    return { name, allDeps };
  } catch {
    return { name: null, allDeps: new Set() };
  }
}

export function scanProject(requestedRoot: string): ScanResult {
  const rootPath = realpathOrNull(resolve(requestedRoot)) ?? resolve(requestedRoot);
  const { name: projectName, allDeps } = readPackageJson(rootPath);

  // Detect framework
  let framework: string | null = null;
  for (const [dep, label] of FRAMEWORK_DEPS) {
    if (allDeps.has(dep)) {
      framework = label;
      break;
    }
  }

  // Detect LLM providers
  const providers = PROVIDER_DEPS.filter((dep) => allDeps.has(dep));

  // Detect agent frameworks
  const agentFrameworks = AGENT_FRAMEWORK_DEPS.filter((dep) =>
    allDeps.has(dep),
  );

  // Detect package manager
  let packageManager: string | null = null;
  if (existsSync(join(rootPath, 'pnpm-lock.yaml'))) {
    packageManager = 'pnpm';
  } else if (existsSync(join(rootPath, 'yarn.lock'))) {
    packageManager = 'yarn';
  } else if (existsSync(join(rootPath, 'package-lock.json'))) {
    packageManager = 'npm';
  }

  // Detect TypeScript
  const isTypeScript = existsSync(join(rootPath, 'tsconfig.json'));

  // Detect existing Amplitude instrumentation from deps
  const hasAmplitudeAiDep = allDeps.has('@amplitude/ai');

  // Walk source files and analyze
  const sourceFiles = [...new Set(collectSourceFiles(rootPath, rootPath, 0, new Set(), { files: 0 }))];

  let totalCallSites = 0;
  let instrumentedCallSites = 0;
  let uninstrumentedCallSites = 0;
  let globalHasPatch = false;
  let globalHasSessionContext = false;
  let globalHasAmplitudeImport = hasAmplitudeAiDep;
  let hasStreaming = false;
  let hasVercelAiSdkUsage = false;
  let hasEdgeRuntime = false;
  let hasAssistantsApi = false;
  let hasMultiAgentCodePatterns = false;

  // Per-provider tracking: which providers have wrappers globally
  const globalWrappedProviders = new Set<string>();

  const CONSTRUCTOR_TO_PROVIDER: Record<string, string> = {
    OpenAI: 'openai', Anthropic: 'anthropic', Gemini: 'gemini',
    GoogleGenerativeAI: 'gemini', GoogleGenAI: 'gemini',
    AzureOpenAI: 'azure-openai', Bedrock: 'bedrock',
    Mistral: 'mistral', CohereClient: 'cohere',
  };

  const agents: ScanResult['agents'] = [];
  const filesWithCallSites = new Set<string>();
  const providerImportsPerFile = new Map<string, Set<string>>();
  const flagReads: FlagCallSite[] = [];

  for (const filePath of sourceFiles) {
    const content = readRegularFileCapped(filePath, MAX_SCAN_FILE_BYTES);
    if (content == null) continue;

    if (flagReads.length < MAX_FLAG_READS) {
      flagReads.push(
        ...flagCallSites(content, relative(rootPath, filePath), redactSecrets).slice(
          0,
          MAX_FLAG_READS - flagReads.length,
        ),
      );
    }

    const analysis = analyzeFileInstrumentation(content);
    if (analysis.has_amplitude_import) globalHasAmplitudeImport = true;
    if (analysis.has_session_context) globalHasSessionContext = true;

    if (/\bpatch\s*\(\s*\{/.test(content)) globalHasPatch = true;
    // Only flag streaming if the file also has LLM call sites (two-pass approach)
    if (STREAMING_RE.test(content) && analysis.total_call_sites > 0) hasStreaming = true;
    if (VERCEL_AI_SDK_RE.test(content)) hasVercelAiSdkUsage = true;
    if (EDGE_RUNTIME_RE.test(content)) hasEdgeRuntime = true;
    if (ASSISTANTS_API_RE.test(content)) hasAssistantsApi = true;
    if (MULTI_AGENT_CODE_RE.test(content)) hasMultiAgentCodePatterns = true;

    // Track wrapped providers: detect which specific provider is wrapped
    if (analysis.has_amplitude_import || /\bamplitude\s*:/.test(content)) {
      const constructorRe = /new\s+(OpenAI|Anthropic|Gemini|AzureOpenAI|Bedrock|Mistral|GoogleGenerativeAI|GoogleGenAI|CohereClient)\s*\(/g;
      for (const m of content.matchAll(constructorRe)) {
        const ctorName = m[1] ?? '';
        const provLabel = CONSTRUCTOR_TO_PROVIDER[ctorName];
        if (provLabel && /\bamplitude\s*:/.test(content)) {
          globalWrappedProviders.add(provLabel);
        }
      }
      if (/\.wrap\s*\(/.test(content)) {
        // wrap() can wrap any provider; attribute based on which providers are in this file
        for (const site of analysis.call_sites) {
          globalWrappedProviders.add(site.provider);
        }
      }
    }

    // Track provider imports per file for multi-agent signal
    const fileProviders = new Set<string>();
    for (const site of analysis.call_sites) {
      fileProviders.add(site.provider);
    }
    if (fileProviders.size > 0) {
      const relPath = relative(rootPath, filePath);
      providerImportsPerFile.set(relPath, fileProviders);
    }

    if (analysis.total_call_sites > 0) {
      const relPath = relative(rootPath, filePath);
      filesWithCallSites.add(relPath);

      totalCallSites += analysis.total_call_sites;
      instrumentedCallSites += analysis.instrumented;
      uninstrumentedCallSites += analysis.uninstrumented;

      const isRouteHandler = ROUTE_HANDLER_RE.test(content);
      const inferredId = inferAgentId(filePath);
      const allInstrumented = analysis.uninstrumented === 0;

      agents.push({
        inferred_id: inferredId,
        file: relPath,
        call_sites: analysis.total_call_sites,
        is_instrumented: allInstrumented,
        is_route_handler: isRouteHandler,
        inferred_description: inferDescription(filePath, isRouteHandler),
        call_site_details: analysis.call_sites.map((cs) => ({
          line: cs.line,
          provider: cs.provider,
          api: cs.api,
          instrumented: cs.instrumented,
          containing_function: cs.containing_function,
          code_context: cs.code_context,
        })),
        tool_definitions: analysis.tool_definitions,
        function_definitions: analysis.function_definitions,
      });
    }
  }

  const globalHasWrappers = globalWrappedProviders.size > 0;

  // Cross-file wrapper propagation (per-provider): only upgrade an agent's
  // instrumentation status if ALL of its call-site providers are wrapped globally.
  if (globalHasWrappers && globalHasAmplitudeImport) {
    for (const agent of agents) {
      if (!agent.is_instrumented) {
        const agentProviders = new Set(agent.call_site_details.map((cs) => cs.provider));
        const allCovered = [...agentProviders].every((p) => globalWrappedProviders.has(p));
        if (allCovered) {
          agent.is_instrumented = true;
          const delta = agent.call_sites;
          uninstrumentedCallSites -= delta;
          instrumentedCallSites += delta;
        }
      }
    }
  }

  // Multi-agent signals: collect raw evidence for AI skill to reason over.
  // is_multi_agent is conservative — only set when SDK delegation APIs are found.
  // The AI skill uses multi_agent_signals to perform the real semantic determination.
  const multiAgentSignals: string[] = [];

  const multipleFilesWithCalls = filesWithCallSites.size > 1;
  if (multipleFilesWithCalls) {
    multiAgentSignals.push(
      `LLM call sites found in ${filesWithCallSites.size} separate files: ${[...filesWithCallSites].join(', ')}`,
    );
  }

  if (agentFrameworks.length > 0) {
    multiAgentSignals.push(`Agent framework dependencies detected: ${agentFrameworks.join(', ')}`);
  }

  const allProviders = new Set<string>();
  for (const provSet of providerImportsPerFile.values()) {
    for (const p of provSet) allProviders.add(p);
  }
  if (allProviders.size > 1) {
    multiAgentSignals.push(`Multiple LLM providers in use: ${[...allProviders].join(', ')}`);
  }

  // Check if any file's tool_definitions reference functions that also contain LLM calls
  for (const agent of agents) {
    const toolNames = agent.tool_definitions;
    const callFunctions = agent.call_site_details
      .map((cs) => cs.containing_function)
      .filter(Boolean) as string[];
    const overlapping = toolNames.filter((t) => callFunctions.includes(t));
    if (overlapping.length > 0) {
      multiAgentSignals.push(
        `File ${agent.file}: tool definitions ${overlapping.join(', ')} also contain LLM calls — possible delegation-as-tools pattern`,
      );
    }
  }

  if (hasMultiAgentCodePatterns) {
    multiAgentSignals.push(
      'Amplitude AI SDK delegation APIs detected: .child() or .runAs() — multi-agent confirmed',
    );
  }

  // is_multi_agent is true only when SDK APIs are found; broader signals are in multi_agent_signals
  const isMultiAgent = hasMultiAgentCodePatterns;

  // Message queue deps (cross-service signal)
  const messageQueueDeps = MESSAGE_QUEUE_DEPS.filter((dep) =>
    allDeps.has(dep),
  );

  // Frontend deps (browser-server linking signal)
  const hasFrontendDeps = FRONTEND_DEPS.some((dep) => allDeps.has(dep));

  // OTEL deps
  const otelPackages = OTEL_DEPS.filter((dep) => allDeps.has(dep));
  const hasOtelDeps = otelPackages.length > 0;

  // Vercel AI SDK detection (dep-level)
  const hasVercelAiSdk = VERCEL_AI_SDK_DEPS.some((dep) => allDeps.has(dep)) || hasVercelAiSdkUsage;

  // LangGraph detection
  const hasLanggraph = LANGGRAPH_DEPS.some((dep) => allDeps.has(dep));

  // Recommended tier: always default to advanced for maximum instrumentation.
  // Lower tiers exist as fallbacks, not as recommended starting points.
  const recommendedTier: ScanResult['recommended_tier'] = 'advanced';

  // Contextual recommendations
  const recommendations: string[] = [];
  if (hasStreaming) {
    recommendations.push(
      'Streaming detected: keep sessions open until stream is fully consumed. ' +
      'Use session.run() with an awaited stream, not a fire-and-forget pattern.',
    );
  }
  const experimentPackages = EXPERIMENT_DEPS.filter((dep) => allDeps.has(dep));
  if (experimentPackages.length > 0 || flagReads.length > 0) {
    const detected =
      experimentPackages.length > 0
        ? `Feature flag or experiment SDKs detected (${experimentPackages.join(', ')})`
        : 'Feature flag reads detected';
    let where = '';
    if (flagReads.length > 0) {
      const shown = flagReads
        .slice(0, 5)
        .map((site) => `${site.file}:${site.line}`)
        .join(', ');
      const more = flagReads.length > 5 ? ` and ${flagReads.length - 5} more` : '';
      where = ` Flag reads at ${shown}${more}; the variants that change agent behavior belong in experiments.`;
    }
    recommendations.push(
      `${detected}: where the app reads a variant that changes agent behavior, pass it as \`experiments: [{ key, variant, provider }]\` on ai.agent(), agent.session() or one track call (or experimentsFromAmplitude(..., { keys: [...] }) / new AmplitudeAIHook({ flags: [...] }) for the experiment flags only), so [Agent] Experiments can split any chart by arm. See "Experiments" in amplitude-ai.md.${where}`,
    );
  }
  if (messageQueueDeps.length > 0) {
    recommendations.push(
      `Message queue deps detected (${messageQueueDeps.join(', ')}): use injectContext() on the producer and pass extractContext(message.headers) to session({ context }) on the consumer to correlate events across services. Set AMPLITUDE_AI_CONTEXT_KEYS on both sides so the consumer joins the producer's session; unsigned HTTP context requires an explicit acceptUnsignedHttp opt-in to join sessions.`,
    );
  }
  if (hasFrontendDeps) {
    recommendations.push(
      'Frontend framework detected alongside backend: pass browserSessionId and deviceId ' +
      'from frontend request headers to agent.session() for session replay linking.',
    );
  }
  if (hasVercelAiSdk) {
    recommendations.push(
      'Vercel AI SDK detected. Provider wrappers instrument the underlying provider SDK (openai, ' +
      '@anthropic-ai/sdk), not the Vercel AI SDK abstraction layer (streamText, generateText). ' +
      'If you also have the underlying provider as a direct dependency, wrappers will work because ' +
      'Vercel AI SDK delegates to them internally. Otherwise, use Tier 1 (patch) which intercepts ' +
      'at the transport level, or add the underlying provider SDK as a direct dependency.',
    );
  }
  if (hasEdgeRuntime) {
    recommendations.push(
      'Edge Runtime detected. session.run() relies on AsyncLocalStorage which may not be available ' +
      'in Edge Runtime or Cloudflare Workers. Use explicit context passing instead of session.run(): ' +
      'call agent.trackUserMessage() and agent.trackAiMessage() directly with sessionId parameter.',
    );
  }
  if (hasAssistantsApi) {
    recommendations.push(
      'OpenAI Assistants API detected (client.beta.threads/assistants). Provider wrappers do not ' +
      'auto-instrument the Assistants API. Use manual tracking with trackUserMessage/trackAiMessage, ' +
      'or migrate to the OpenAI Agents SDK which supports AmplitudeTracingProcessor.',
    );
  }
  if (hasLanggraph) {
    recommendations.push(
      'LangGraph detected. LLM calls within LangGraph are captured via the LangChain ' +
      'AmplitudeCallbackHandler, but graph orchestration events (node transitions, checkpoints, ' +
      'human-in-the-loop) are not yet instrumented.',
    );
  }

  if (hasOtelDeps) {
      recommendations.push(
        `OpenTelemetry dependencies detected (${otelPackages.join(', ')}). Consider calling \`ai.enableOtel()\` after initializing AmplitudeAI to route all instrumentation through OTEL spans. The AmplitudeEventSpanProcessor maps GenAI semantic convention spans into [Agent] events automatically. Use \`observe({ type: "agent" })\` on orchestration functions to capture delegation latency and errors as real OTEL spans.`,
      );
  }

  if (globalHasAmplitudeImport && globalHasWrappers && globalHasSessionContext) {
    recommendations.push(
      'Project already has @amplitude/ai instrumentation with wrappers and session context. ' +
      'No re-instrumentation needed. Consider upgrading contentMode tiers, adding scoring, ' +
      'or expanding multi-agent coverage if applicable.',
    );
  }

  // Fan-out LLM detection: ≥2 LLM call sites within the same function
  // suggests a parallel/fan-out pattern that needs runAs delegation.
  let hasFanOut = false;
  for (const agent of agents) {
    const fnCounts = new Map<string, number>();
    for (const cs of agent.call_site_details) {
      const fn = cs.containing_function;
      if (fn) {
        fnCounts.set(fn, (fnCounts.get(fn) ?? 0) + 1);
      }
    }
    const fanOutFns = [...fnCounts.entries()]
      .filter(([, count]) => count >= 2)
      .map(([fn]) => fn);
    if (fanOutFns.length > 0) {
      hasFanOut = true;
      multiAgentSignals.push(
        `File ${agent.file}: fan-out pattern detected — multiple LLM call sites in function(s): ${fanOutFns.join(', ')}. Use runAs() to delegate each parallel call to a child agent.`,
      );
    }
  }

  const codingAgents = scanCodingAgents(rootPath, allDeps);
  if (codingAgents.agent_sdks.length > 0) {
    recommendations.push(
      `Agent SDK detected (${codingAgents.agent_sdks.join(', ')}): use CodexSDKTracker from @amplitude/ai/integrations/codex-sdk or ClaudeAgentSDKTracker from @amplitude/ai/integrations/claude-agent-sdk inside agent.session(). See "Coding agents" in amplitude-ai.md.`,
    );
  }
  if (codingAgents.harnesses.length > 0 && !codingAgents.has_amplitude_setup) {
    const merge = codingAgents.existing_prepare_commit_msg
      ? ` An existing ${codingAgents.existing_prepare_commit_msg} was found: add the Agent-Session-Id, Agent-Name and Agent-Trigger trailer lines to it instead of replacing it.`
      : '';
    recommendations.push(
      `Coding agents configured (${codingAgents.harnesses.join(', ')}): run \`npx -y -p @amplitude/ai amplitude-ai coding-agents init --dry-run\`, then without --dry-run, to send their sessions and stamp agent commits for merge, revert and deploy outcomes.${merge} Agents run on a schedule or from a webhook: set AMPLITUDE_SESSION_TRIGGER=scheduled or event in that job so sessions carry [Agent] Session Trigger and commits the Agent-Trigger trailer. See "Coding agents" in amplitude-ai.md.`,
    );
  }
  if (codingAgents.outcomes_workflow === 'outdated') {
    recommendations.push(
      '.github/workflows/agent-outcomes.yml is an earlier shipped version: re-run `npx -y -p @amplitude/ai amplitude-ai coding-agents init` to upgrade it (sends each outcome as an [Agent] Score on the session that wrote the commit).',
    );
  }

  if (hasFanOut) {
    recommendations.push(
      'Fan-out LLM pattern detected: one function dispatches multiple LLM calls in parallel. ' +
      'Use session.runAs(child, fn) for each sub-call so they share the parent traceId without ' +
      'emitting duplicate user messages. See Step 3g-b in the instrumentation guide (amplitude-ai.md).',
    );
  }

  return {
    project_name: projectName,
    runtime: 'node',
    language: isTypeScript ? 'typescript' : 'javascript',
    framework,
    providers,
    agent_frameworks: agentFrameworks,
    package_manager: packageManager,
    existing_instrumentation: {
      has_amplitude_ai: globalHasAmplitudeImport,
      has_patch: globalHasPatch,
      has_wrappers: globalHasWrappers,
      has_session_context: globalHasSessionContext,
    },
    agents,
    total_call_sites: totalCallSites,
    instrumented_call_sites: instrumentedCallSites,
    uninstrumented_call_sites: uninstrumentedCallSites,
    is_multi_agent: isMultiAgent,
    multi_agent_signals: multiAgentSignals,
    has_fan_out: hasFanOut,
    has_streaming: hasStreaming,
    has_vercel_ai_sdk: hasVercelAiSdk,
    has_edge_runtime: hasEdgeRuntime,
    has_assistants_api: hasAssistantsApi,
    has_langgraph: hasLanggraph,
    message_queue_deps: messageQueueDeps,
    has_frontend_deps: hasFrontendDeps,
    has_otel_deps: hasOtelDeps,
    otel_packages: otelPackages,
    experiment_packages: experimentPackages,
    flag_call_sites: flagReads,
    coding_agents: codingAgents,
    recommendations,
    recommended_tier: recommendedTier,
  };
}
