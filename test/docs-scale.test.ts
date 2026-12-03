import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkAgentEvents } from '../docs/integrations/check-agent-events.mjs';
import { redactAgentContent } from '../docs/integrations/redact-pii.mjs';

const DOCS_DIR = resolve(__dirname, '../docs/integrations');
const CORE_START = '<!-- forwarder-core:start -->';
const CORE_END = '<!-- forwarder-core:end -->';

type AgentEvent = {
  event_type: string;
  user_id?: string;
  device_id?: string;
  time: number;
  insert_id: string;
  event_properties: Record<string, unknown>;
};

const readPage = (name: string) => readFileSync(join(DOCS_DIR, name), 'utf8');

function extractCore(page: string): string {
  const start = page.indexOf(CORE_START);
  const end = page.indexOf(CORE_END);
  const match = page
    .slice(start + CORE_START.length, end)
    .trim()
    .match(/^```\w*\n([\s\S]*?)\n```$/);
  if (!match?.[1]) throw new Error('forwarder core markers missing');
  return match[1];
}

function extractFencedBlockAfter(page: string, heading: string, lang: string): string {
  const at = page.indexOf(heading);
  if (at === -1) throw new Error(`heading not found: ${heading}`);
  const open = page.indexOf(`\`\`\`${lang}\n`, at);
  const close = page.indexOf('\n```', open + lang.length + 4);
  return page.slice(open + lang.length + 4, close);
}

function typeCheck(files: string[]): string[] {
  const program = ts.createProgram(files, {
    strict: true,
    noUncheckedIndexedAccess: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts', 'lib.dom.asynciterable.d.ts'],
    types: [],
    noEmit: true,
    skipLibCheck: true,
    allowJs: true,
  });
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

function transpileTo(dir: string, name: string, source: string): string {
  const js = ts
    .transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
    .outputText.replace(/from '\.\/amplitude-agent-forwarder'/g, "from './amplitude-agent-forwarder.mjs'");
  const path = join(dir, `${name}.mjs`);
  writeFileSync(path, js);
  return path;
}

const unsetEnv = (...keys: string[]) => {
  process.env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !keys.includes(key)));
};

const HOUR_MS = 60 * 60 * 1000;
const AMPLITUDE_HOST = 'api2.amplitude.com';
const VARIANT = 'var_4b19e0d2';

const iso = (ms: number) => new Date(ms).toISOString();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// biome-ignore lint/suspicious/noExplicitAny: dynamically imported doc snippets
type Adapter = any;

describe('Scale integration guide adapter', () => {
  let dir: string;
  // biome-ignore lint/suspicious/noExplicitAny: dynamically imported doc snippets
  let core: any;
  let scale: Adapter;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aa-docs-scale-'));
    const page = readPage('scale.md');
    const coreSource = extractCore(page);
    const scaleSource = extractFencedBlockAfter(page, '### Scale adapter', 'ts');
    writeFileSync(join(dir, 'amplitude-agent-forwarder.ts'), coreSource);
    writeFileSync(join(dir, 'scale.ts'), scaleSource);
    writeFileSync(join(dir, 'redact-pii.mjs'), readFileSync(join(DOCS_DIR, 'redact-pii.mjs')));
    writeFileSync(join(dir, 'env.d.ts'), 'declare const process: { env: Record<string, string | undefined> };\n');
    expect(typeCheck(['amplitude-agent-forwarder.ts', 'scale.ts', 'env.d.ts'].map((f) => join(dir, f)))).toEqual([]);
    core = await import(pathToFileURL(transpileTo(dir, 'amplitude-agent-forwarder', coreSource)).href);
    scale = await import(pathToFileURL(transpileTo(dir, 'scale', scaleSource)).href);
    env = { ...process.env };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.env = { ...env };
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const mapping = {
    agentId: 'billing-support',
    applicationVariantId: VARIANT,
    userTextOf: (input: { text?: string }) => input.text,
    replyTextOf: (output: { text?: string }) => output.text,
    contextMetadataKeys: ['plan_tier'],
  };

  beforeEach(() => {
    process.env = { ...env, SCALE_API_KEY: 'scale-key', AMPLITUDE_API_KEY: 'amp-key' };
    unsetEnv('AMPLITUDE_DRY_RUN', 'SCALE_BASE_URL', 'SCALE_FETCH_BY_ACCOUNT', 'AMPLITUDE_ENDPOINT', 'AMPLITUDE_MIN_ID_LENGTH');
  });

  it('the example in the page matches what the adapter and forwarder core produce', () => {
    const page = readPage('scale.md');
    const history = JSON.parse(extractFencedBlockAfter(page, '### Example: one thread history', 'json'));
    const conversation = scale.normalizeScaleThread(history, mapping);
    const events: AgentEvent[] = core.toAgentEvents(conversation, { redact: redactAgentContent, source: 'scale' });
    const example = JSON.parse(extractFencedBlockAfter(page, '### Example: one complete session', 'json')) as AgentEvent[];
    expect(events).toEqual(example);
    expect(checkAgentEvents(events).errors).toEqual([]);
    expect(checkAgentEvents(events).warnings).toEqual([]);
    expect(JSON.stringify(example)).not.toContain('someone@example.com');
  });

  it('reads Scale timestamps as documented, with UTC when there is no zone', () => {
    const at = Date.UTC(2026, 8, 1, 17, 0, 0);
    expect(scale.parseScaleTime('2026-09-01T17:00:00Z')).toBe(at);
    expect(scale.parseScaleTime('2026-09-01T17:00:00')).toBe(at);
    expect(scale.parseScaleTime('2026-09-01T19:00:00+02:00')).toBe(at);
    expect(scale.parseScaleTime('2026-09-01T17:00:00.123Z')).toBe(at + 123);
    expect(() => scale.parseScaleTime('yesterday')).toThrow(/Unparseable/);
  });

  it('refuses to start while the mapping is still the placeholder', async () => {
    await expect(scale.syncScale(0)).rejects.toThrow(/Set agentId/);
    await expect(scale.syncScale(0, { ...mapping, agentId: 'TODO-confirm' })).rejects.toThrow(/Set agentId/);
  });

  it('does not run the mapping callbacks at startup, so a strict mapping is valid', async () => {
    process.env.AMPLITUDE_DRY_RUN = '1';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const strict = { ...mapping, userTextOf: (input: { text?: string }) => (input.text as string).trim() };
    stubFetch(() => json([]));
    await expect(scale.syncScale(0, strict)).resolves.toBe(0);
  });

  it('requires AMPLITUDE_API_KEY unless dry run is on', async () => {
    unsetEnv('AMPLITUDE_API_KEY');
    await expect(scale.syncScale(0, mapping)).rejects.toThrow(/AMPLITUDE_API_KEY/);
  });

  it('forwards only threads after the watermark that have been idle for the settle window', async () => {
    const now = Date.now();
    const threads = [
      thread('thr_old', 5, now),
      thread('thr_settled', 3, now),
      thread('thr_recent', 0.5, now),
    ];
    const calls = stubFetch(scaleAndAmplitude(threads));
    const watermark = Math.floor((now - 6 * HOUR_MS) / 1000);

    const next = await scale.syncScale(watermark, mapping);

    const sent = amplitudeEvents(calls);
    expect(new Set(sent.map((e) => e.event_properties['[Agent] Session ID']))).toEqual(new Set(['thr_old', 'thr_settled']));
    expect(next).toBe(Math.floor(Date.parse(threads[1].updated_at) / 1000));
    expect(messageCalls(calls, 'thr_recent')).toHaveLength(0);

    // A second run from that watermark re-reads the boundary thread (one-second overlap); the older one is not re-read.
    const again = stubFetch(scaleAndAmplitude(threads));
    await scale.syncScale(next, mapping);
    expect(messageCalls(again, 'thr_old')).toHaveLength(0);
    expect(messageCalls(again, 'thr_settled')).toHaveLength(1);
  });

  it('dry run prints events and returns the watermark it was given', async () => {
    process.env.AMPLITUDE_DRY_RUN = '1';
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = Date.now();
    const calls = stubFetch(scaleAndAmplitude([thread('thr_dry', 5, now)]));
    const watermark = 12345;
    expect(await scale.syncScale(watermark, mapping)).toBe(watermark);
    expect(amplitudeEvents(calls)).toHaveLength(0);
    expect(printed).toHaveBeenCalled();
  });

  it('skips threads with no user ID, counts them, and still advances past them', async () => {
    const now = Date.now();
    const service = thread('thr_service', 5, now, { created_by_identity_type: 'service_account', created_by_user_id: 'svc_1' });
    const calls = stubFetch(scaleAndAmplitude([service]));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const next = await scale.syncScale(0, mapping);
    expect(amplitudeEvents(calls)).toHaveLength(0);
    expect(next).toBe(Math.floor(Date.parse(service.updated_at) / 1000));
    expect(warn.mock.calls.join(' ')).toMatch(/1 threads without a user ID/);
  });

  it('skips a thread Scale no longer returns (404) and continues the run', async () => {
    const now = Date.now();
    const gone = thread('thr_gone', 5, now);
    const kept = thread('thr_kept', 4, now);
    const calls = stubFetch(scaleAndAmplitude([gone, kept], new Set(['thr_gone'])));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const next = await scale.syncScale(0, mapping);
    expect(amplitudeEvents(calls).map((e) => e.event_properties['[Agent] Session ID'])).toEqual(['thr_kept', 'thr_kept', 'thr_kept']);
    expect(next).toBe(Math.floor(Date.parse(kept.updated_at) / 1000));
  });

  it('stops without advancing the watermark when Scale returns a non-retryable error', async () => {
    const now = Date.now();
    stubFetch(scaleAndAmplitude([thread('thr_auth', 5, now)], new Set(), 401));
    await expect(scale.syncScale(0, mapping)).rejects.toThrow(/Scale returned 401/);
  });

  it('skips a thread Amplitude rejects with 400, and advances past it', async () => {
    const now = Date.now();
    const bad = thread('thr_bad', 5, now);
    stubFetch(scaleAndAmplitude([bad], new Set(), 200, 400));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const next = await scale.syncScale(0, mapping);
    expect(next).toBe(Math.floor(Date.parse(bad.updated_at) / 1000));
  });

  it('stops without advancing the watermark when Amplitude rejects the key (401)', async () => {
    const now = Date.now();
    stubFetch(scaleAndAmplitude([thread('thr_key', 5, now)], new Set(), 200, 401));
    await expect(scale.syncScale(0, mapping)).rejects.toThrow(/Amplitude HTTP API returned 401/);
  });
});

function thread(
  id: string,
  idleHours: number,
  now: number,
  creator: Record<string, string> = { created_by_identity_type: 'user', created_by_user_id: 'user_48213' },
) {
  return {
    id,
    title: id,
    application_variant_id: VARIANT,
    thread_metadata: { plan_tier: 'pro', email: 'someone@example.com' },
    created_at: iso(now - 6 * HOUR_MS),
    updated_at: iso(now - idleHours * HOUR_MS),
    ...creator,
  };
}

function history(t: ReturnType<typeof thread>) {
  return {
    thread: t,
    messages: [
      {
        entry: {
          id: `${t.id}-1`,
          input: { text: 'I was charged twice.' },
          output: { text: 'I refunded the duplicate.' },
          start_timestamp: t.updated_at,
          duration_ms: 1000,
          models: ['example-model'],
        },
        spans: [],
        feedback: null,
      },
    ],
  };
}

/** Scale list + message endpoints, and Amplitude's HTTP API. `status` and `amplitudeStatus` override the defaults. */
function scaleAndAmplitude(
  threads: ReturnType<typeof thread>[],
  missing = new Set<string>(),
  status = 200,
  amplitudeStatus = 200,
) {
  return (url: URL) => {
    if (url.hostname === AMPLITUDE_HOST) {
      return amplitudeStatus === 200
        ? json({ code: 200, events_ingested: 1, payload_size_bytes: 1, server_upload_time: 1 })
        : json({ error: 'events_with_invalid_fields' }, amplitudeStatus);
    }
    if (url.pathname === `/v4/applications/${VARIANT}/threads`) return json(threads);
    const messages = url.pathname.match(/^\/v4\/threads\/([^/]+)\/messages$/);
    if (messages?.[1]) {
      const id = messages[1];
      if (missing.has(id)) return json({ detail: 'not found' }, 404);
      if (status !== 200) return json({ detail: 'denied' }, status);
      const t = threads.find((candidate) => candidate.id === id);
      return t ? json(history(t)) : json({ detail: 'not found' }, 404);
    }
    return json({ detail: 'unexpected route' }, 500);
  };
}

function stubFetch(route: (url: URL, init?: RequestInit) => Response) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return route(url, init);
    }),
  );
  return calls;
}

function amplitudeEvents(calls: { url: URL; init?: RequestInit }[]): AgentEvent[] {
  return calls
    .filter((call) => call.url.hostname === AMPLITUDE_HOST)
    .flatMap((call) => (JSON.parse(String(call.init?.body)) as { events: AgentEvent[] }).events);
}

function messageCalls(calls: { url: URL; init?: RequestInit }[], threadId: string) {
  return calls.filter((call) => call.url.pathname === `/v4/threads/${threadId}/messages`);
}
