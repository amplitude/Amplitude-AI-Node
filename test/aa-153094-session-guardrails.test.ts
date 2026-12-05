import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENT_SESSION_END, EVENT_USER_MESSAGE, PROP_SESSION_ID } from '../src/core/constants.js';
import { SessionEnrichments } from '../src/core/enrichments.js';
import { trackConversation } from '../src/core/tracking.js';
import { observe } from '../src/decorators.js';
import { generateVerifyTest } from '../src/mcp/generate-verify-test.js';
import { instrumentFile, SESSION_END_NOTE, SESSION_ID_TODO } from '../src/mcp/instrument-file.js';
import type { ScanResult } from '../src/mcp/scan-project.js';
import { createAmplitudeAIMiddleware } from '../src/middleware.js';
import { MockAmplitudeAI } from '../src/testing.js';
import { calculateCost, getGenaiPriceLookupCandidates } from '../src/utils/costs.js';
import {
  _resetGeneratedSessionIdWarning,
  GENERATED_SESSION_ID_WARNING,
  QUIET_SESSION_WARNING_ENV,
} from '../src/utils/session-warning.js';

type Props = Record<string, unknown>;

let warn: ReturnType<typeof vi.spyOn>;

function sessionWarnings(): number {
  return warn.mock.calls.filter((c) => String(c[0]).includes(GENERATED_SESSION_ID_WARNING)).length;
}

function runMiddleware(
  middleware: ReturnType<typeof createAmplitudeAIMiddleware>,
): () => void {
  let finish: (() => void) | null = null;
  middleware(
    { headers: {} } as Parameters<typeof middleware>[0],
    {
      on: (event: string, cb: () => void) => {
        if (event === 'finish') finish = cb;
      },
    } as Parameters<typeof middleware>[1],
    () => {},
  );
  return () => (finish as unknown as () => void)();
}

beforeEach((): void => {
  _resetGeneratedSessionIdWarning();
  delete process.env[QUIET_SESSION_WARNING_ENV];
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach((): void => {
  warn.mockRestore();
  delete process.env[QUIET_SESSION_WARNING_ENV];
});

describe('generated session ID warning', () => {
  it('warns once per process when a session has no sessionId', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    const agent = mock.agent('bot', { userId: 'u1' });
    await agent.session().run((s) => s.trackUserMessage('one'));
    await agent.session().run((s) => s.trackUserMessage('two'));
    expect(sessionWarnings()).toBe(1);
    expect(warn).toHaveBeenCalledWith(`[amplitude-ai] ${GENERATED_SESSION_ID_WARNING}`);
  });

  it('stays quiet when the app passes a sessionId', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    await mock
      .agent('bot', { userId: 'u1' })
      .session({ sessionId: 'conv-1' })
      .run((s) => s.trackUserMessage('hi'));
    expect(sessionWarnings()).toBe(0);
  });

  it.each(['1', 'true', ' YES '])('is silenced by %j in the env switch', async (value): Promise<void> => {
    process.env[QUIET_SESSION_WARNING_ENV] = value;
    const mock = new MockAmplitudeAI();
    await mock.agent('bot', { userId: 'u1' }).session().run((s) => s.trackUserMessage('hi'));
    expect(sessionWarnings()).toBe(0);
  });

  it('does not warn for a session that is never used', (): void => {
    const mock = new MockAmplitudeAI();
    mock.agent('bot', { userId: 'u1' }).session();
    expect(sessionWarnings()).toBe(0);
  });

  it('warns from the middleware without a sessionIdResolver', (): void => {
    const mock = new MockAmplitudeAI();
    runMiddleware(createAmplitudeAIMiddleware({ amplitudeAI: mock, userIdResolver: () => 'u1' }));
    expect(sessionWarnings()).toBe(1);
  });

  it('treats an empty sessionIdResolver result as missing', (): void => {
    const mock = new MockAmplitudeAI();
    runMiddleware(
      createAmplitudeAIMiddleware({
        amplitudeAI: mock,
        userIdResolver: () => 'u1',
        sessionIdResolver: () => '',
      }),
    );
    expect(sessionWarnings()).toBe(1);
  });

  it('stays quiet in session.run() without a user or device', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    await mock.agent('bot').session().run(async () => 'x');
    expect(sessionWarnings()).toBe(0);
  });

  it('stays quiet in the middleware for untracked requests', (): void => {
    const mock = new MockAmplitudeAI();
    runMiddleware(createAmplitudeAIMiddleware({ amplitudeAI: mock, userIdResolver: () => null }));
    expect(sessionWarnings()).toBe(0);
  });

  it('stays quiet in the middleware when sessionIdResolver returns an ID', (): void => {
    const mock = new MockAmplitudeAI();
    runMiddleware(
      createAmplitudeAIMiddleware({
        amplitudeAI: mock,
        userIdResolver: () => 'u1',
        sessionIdResolver: () => 'conv-1',
      }),
    );
    expect(sessionWarnings()).toBe(0);
  });

  it('warns from observe() outside a session but not inside one', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    const inner = observe(async (): Promise<string> => 'x', {
      name: 'step',
      amplitude: mock.amplitude,
      userId: 'u1',
    });
    await mock.agent('bot', { userId: 'u1' }).session({ sessionId: 'conv-1' }).run(() => inner());
    expect(sessionWarnings()).toBe(0);
    await inner();
    expect(sessionWarnings()).toBe(1);
  });

  it('warns from trackConversation() without a sessionId', (): void => {
    const mock = new MockAmplitudeAI();
    trackConversation({
      amplitude: mock.amplitude,
      userId: 'u1',
      sessionId: 'conv-1',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(sessionWarnings()).toBe(0);
    trackConversation({
      amplitude: mock.amplitude,
      userId: 'u1',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(sessionWarnings()).toBe(1);
  });

  it('leaves the warning for a tracked call after untracked observe() and trackConversation()', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    await observe(async (): Promise<string> => 'x', { name: 'anon', amplitude: mock.amplitude })();
    trackConversation({ amplitude: mock.amplitude, messages: [{ role: 'user', content: 'hi' }] });
    expect(sessionWarnings()).toBe(0);
    trackConversation({
      amplitude: mock.amplitude,
      userId: 'u1',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(sessionWarnings()).toBe(1);
  });

  it('leaves the warning for a tracked call after observe() with a user but no client', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    await observe(async (): Promise<string> => 'x', { name: 'no-client', userId: 'u1' })();
    expect(sessionWarnings()).toBe(0);
    trackConversation({
      amplitude: mock.amplitude,
      userId: 'u1',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(sessionWarnings()).toBe(1);
  });

  it('warns for a nested session without a sessionId', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    const agent = mock.agent('bot', { userId: 'u1' });
    await agent
      .session({ sessionId: 'conv-1' })
      .run(() => agent.session().run((s) => s.trackUserMessage('hi')));
    expect(sessionWarnings()).toBe(1);
  });
});

describe('Bedrock-only models without a provider', () => {
  it.each([
    'us.amazon.nova-pro-v1:0',
    'amazon.nova-lite-v1:0',
    'meta.llama3-70b-instruct-v1:0',
    'bedrock/us.amazon.nova-pro-v1:0',
  ])('prices %s the same as with provider bedrock', (model): void => {
    const cost = calculateCost({ modelName: model, inputTokens: 1000, outputTokens: 1000 });
    expect(cost).toBeGreaterThan(0);
    expect(cost).toBe(
      calculateCost({
        modelName: model.replace(/^bedrock\//, ''),
        inputTokens: 1000,
        outputTokens: 1000,
        defaultProvider: 'bedrock',
      }),
    );
  });

  it.each(['gpt-4o', 'gpt-4.1', 'claude-3-5-sonnet-20240620', 'anthropic.claude-3-5-sonnet-20240620-v1:0'])(
    'keeps the first lookup for %s unchanged',
    (model): void => {
      expect(getGenaiPriceLookupCandidates(model)[0]?.model).toBe(model);
      expect(calculateCost({ modelName: model, inputTokens: 1000, outputTokens: 1000 })).toBeGreaterThan(0);
    },
  );
});

describe('Session End is explicit', () => {
  it('a per-request session with a stable ID keeps one session across turns', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    const agent = mock.agent('bot', { userId: 'u1' });
    for (const text of ['turn one', 'turn two']) {
      await agent.session({ sessionId: 'conv-1' }).run((s) => s.trackUserMessage(text));
    }
    const ids = mock
      .getEvents(EVENT_USER_MESSAGE)
      .map((e) => (e.event_properties as Props)[PROP_SESSION_ID]);
    expect(ids).toEqual(['conv-1', 'conv-1']);
    expect(mock.getEvents(EVENT_SESSION_END)).toHaveLength(0);

    agent.trackSessionEnd({ sessionId: 'conv-1' });
    expect(mock.getEvents(EVENT_SESSION_END)).toHaveLength(1);
    mock.assertSessionClosed('conv-1');
  });

  it('trackSessionEnd: true sends exactly one Session End on run() exit', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    await mock
      .agent('bot', { userId: 'u1' })
      .session({ sessionId: 'job-1', trackSessionEnd: true })
      .run((s) => s.trackUserMessage('hi'));
    expect(mock.getEvents(EVENT_SESSION_END)).toHaveLength(1);
  });

  it('setEnrichments() sends one Session End carrying the enrichments', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    await mock
      .agent('bot', { userId: 'u1' })
      .session({ sessionId: 'conv-1' })
      .run((s) => {
        s.trackUserMessage('hi');
        s.setEnrichments(new SessionEnrichments({ qualityScore: 0.9 }));
      });
    const ends = mock.getEvents(EVENT_SESSION_END);
    expect(ends).toHaveLength(1);
    expect((ends[0]?.event_properties as Props)['[Agent] Enrichments']).toBeTruthy();
  });

  it('setEnrichments() inside runSync() also sends one Session End', (): void => {
    const mock = new MockAmplitudeAI();
    mock
      .agent('bot', { userId: 'u1' })
      .session({ sessionId: 'conv-1' })
      .runSync((s) => s.setEnrichments(new SessionEnrichments({ qualityScore: 0.9 })));
    expect(mock.getEvents(EVENT_SESSION_END)).toHaveLength(1);
  });

  it('trackSessionEnd: false sends no Session End even with enrichments', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    await mock
      .agent('bot', { userId: 'u1' })
      .session({ sessionId: 'conv-1', trackSessionEnd: false })
      .run((s) => s.setEnrichments(new SessionEnrichments({ qualityScore: 0.9 })));
    expect(mock.getEvents(EVENT_SESSION_END)).toHaveLength(0);
  });

  it('the middleware sends no Session End by default', (): void => {
    const mock = new MockAmplitudeAI();
    const spy = vi.spyOn(mock, 'trackSessionEnd');
    runMiddleware(
      createAmplitudeAIMiddleware({
        amplitudeAI: mock,
        userIdResolver: () => 'u1',
        sessionIdResolver: () => 'conv-1',
        flushOnResponse: false,
      }),
    )();
    expect(spy).not.toHaveBeenCalled();
  });

  it('observe() outside a session sends no Session End', async (): Promise<void> => {
    const mock = new MockAmplitudeAI();
    await observe(async (): Promise<string> => 'x', {
      name: 'step',
      amplitude: mock.amplitude,
      userId: 'u1',
    })();
    expect(mock.getEvents(EVENT_SESSION_END)).toHaveLength(0);
  });
});

describe('generated code', () => {
  const ROUTE = [
    "import OpenAI from 'openai';",
    'const client = new OpenAI();',
    'export async function POST(req: Request) {',
    '  const body = await req.json();',
    "  const result = await client.chat.completions.create({ model: 'gpt-4o', messages: body.messages });",
    '  return Response.json(result);',
    '}',
    '',
  ].join('\n');
  const EXPRESS = [
    "import express from 'express';",
    "import OpenAI from 'openai';",
    'const client = new OpenAI();',
    'const app = express();',
    "app.post('/chat', async (req, res) => {",
    "  const result = await client.chat.completions.create({ model: 'gpt-4o', messages: req.body.messages });",
    '  res.json(result);',
    '});',
    '',
  ].join('\n');
  const HONO = [
    "import { Hono } from 'hono';",
    "import OpenAI from 'openai';",
    'const client = new OpenAI();',
    'const app = new Hono();',
    "app.post('/chat', async (c) => {",
    '  const body = await c.req.json();',
    "  const result = await client.chat.completions.create({ model: 'gpt-4o', messages: body.messages });",
    '  return c.json(result);',
    '});',
    '',
  ].join('\n');

  function syntaxErrors(source: string): string[] {
    const out = ts.transpileModule(source, {
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return (out.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  }

  it.each([
    ['src/app/api/chat/route.ts', ROUTE],
    ['src/server.ts', EXPRESS],
    ['src/hono.ts', HONO],
  ])('instrument_file advanced output for %s requires a sessionId and parses', (filePath, source): void => {
    const out = instrumentFile({
      source,
      filePath,
      tier: 'advanced',
      bootstrapImportPath: '@/lib/amplitude',
      agentId: 'chat',
      providers: ['openai'],
    });
    expect(out).toContain(`// ${SESSION_ID_TODO}`);
    expect(out).toContain('sessionId: _sessionId');
    expect(out).toContain(`// ${SESSION_END_NOTE}`);
    expect(out).toContain('// agent.trackSessionEnd({ sessionId: _sessionId, userId: _userId ?? undefined });');
    expect(out.indexOf('const agent =')).toBeLessThan(out.search(/app\.post|export async function POST/));
    expect(syntaxErrors(out)).toEqual([]);
  });

  it('instrument_file advanced output for Hono returns the handler reply', async (): Promise<void> => {
    const out = instrumentFile({
      source: HONO,
      filePath: 'src/hono.ts',
      tier: 'advanced',
      bootstrapImportPath: '@/lib/amplitude',
      agentId: 'chat',
      providers: ['openai'],
    });
    const handler = out.slice(out.indexOf("app.post('/chat'"));
    const js = ts.transpileModule(handler.replace(/^app\.post\('\/chat', /, 'return (').replace(/\);\s*$/, ');'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const reply = { ok: true };
    const session = { run: async (fn: (s: unknown) => unknown): Promise<unknown> => fn({}) };
    const fn = new Function('agent', 'ai', 'client', js) as (...a: unknown[]) => (c: unknown) => Promise<unknown>;
    const handle = fn(
      { session: () => session },
      { flush: async () => {} },
      { chat: { completions: { create: async () => ({}) } } },
    );
    const c = { req: { json: async () => ({ messages: [] }) }, json: () => reply };
    await expect(handle(c)).resolves.toBe(reply);
  });

  it('generate_verify_test checks one session across turns and an explicit end', (): void => {
    const scan = {
      agents: [{ inferred_id: 'chat', call_site_details: [] }],
      is_multi_agent: false,
      multi_agent_signals: [],
    } as unknown as ScanResult;
    const out = generateVerifyTest(scan);
    expect(out).toContain('keeps one session across turns until the app ends it');
    expect(out).toContain("sessionId: 'verify-conversation'");
    expect(out).toContain('agent.trackSessionEnd(');
    expect(syntaxErrors(out)).toEqual([]);
  });
});
