import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_LLM_PRESETS,
  DEFAULT_LLM_CONFIG,
  LLM_PRESETS,
  LLM_PROVIDERS,
  LOCAL_AGENT_PRESETS,
  REMOTE_HTTP_PRESETS,
  claudeResumeCommand,
  createLlmClient,
  getAgentStatus,
  isLlmPreset,
  isLocalAgentPreset,
  parseSummaryReply,
  sessionResumeInfo,
  summaryDestination,
  summaryUserPrompt,
  switchPreset,
} from './llm';
import type { LlmConfig, LlmPreset } from './llm';
import { setCoreMode } from '../platform/core';

const config: LlmConfig = {
  ...DEFAULT_LLM_CONFIG,
  baseUrl: 'http://localhost:11434/v1',
  model: 'llama3.1',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('parseSummaryReply', () => {
  it('splits summary and key-point sections', () => {
    const r = parseSummaryReply(
      '# Summary\n\nThey agreed to ship.\n\n# Key points\n\n- Ship on Friday\n- Anna owns docs\n',
    );
    expect(r.summary).toBe('They agreed to ship.');
    expect(r.keyPoints).toEqual(['Ship on Friday', 'Anna owns docs']);
  });

  it('keeps free-form replies as summary when no sections exist', () => {
    const r = parseSummaryReply('Just some text.');
    expect(r.summary).toBe('Just some text.');
    expect(r.keyPoints).toEqual([]);
  });

  it('splits TL;DR, key points and action items', () => {
    const r = parseSummaryReply(
      '# TL;DR\nRelease moves to Friday.\n\n# Key points\n- Ship on Friday\n\n# Action items\n- Anna: update docs (Thu)\n* Unassigned: book room\n',
    );
    expect(r.summary).toBe('Release moves to Friday.');
    expect(r.keyPoints).toEqual(['Ship on Friday']);
    expect(r.actionItems).toEqual(['Anna: update docs (Thu)', 'Unassigned: book room']);
  });

  it('drops a "None" action item and accepts bold or numbered variants', () => {
    const r = parseSummaryReply('**TL;DR:**\nShort.\n## Key Points\n1. One\n2) Two\n### Action Items\n- None\n');
    expect(r.summary).toBe('Short.');
    expect(r.keyPoints).toEqual(['One', 'Two']);
    expect(r.actionItems).toEqual([]);
  });

  it('ignores non-bullet lines in the key-points section', () => {
    const r = parseSummaryReply('# Key points\nIntro line\n- Real point\n');
    expect(r.keyPoints).toEqual(['Real point']);
  });
});

describe('summaryUserPrompt', () => {
  it('embeds the title and transcript', () => {
    const p = summaryUserPrompt('Weekly', 'Hello team.');
    expect(p).toContain('Weekly');
    expect(p).toContain('Hello team.');
  });
});

describe('createLlmClient', () => {
  it('rejects missing base URL or model', () => {
    expect(() => createLlmClient({ ...config, baseUrl: '' })).toThrow(/base URL/i);
    expect(() => createLlmClient({ ...config, model: '' })).toThrow(/model/i);
  });

  it('accepts a keyless local config (Ollama)', () => {
    expect(() => createLlmClient({ ...config, apiKey: '' })).not.toThrow();
  });
});

describe('LlmClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts an OpenAI-compatible body to base + completions path', async () => {
    let url = '';
    let body: { model?: string; messages?: Array<{ role?: string }> } = {};
    let auth: string | null = null;
    vi.stubGlobal('fetch', async (u: string, init?: RequestInit) => {
      url = u;
      body = JSON.parse(init?.body as string) as typeof body;
      auth = new Headers(init?.headers).get('Authorization');
      return json({ choices: [{ message: { content: '# Key points\n- A' } }] });
    });
    const r = await createLlmClient({ ...config, apiKey: 'sk-x' }).summarize('T', 'Hi.');
    expect(url).toBe('http://localhost:11434/v1/chat/completions');
    expect(body.model).toBe('llama3.1');
    expect(body.messages?.map((m) => m.role)).toEqual(['system', 'user']);
    expect(auth).toBe('Bearer sk-x');
    expect(r.keyPoints).toEqual(['A']);
  });

  it('omits the Authorization header when no key is set', async () => {
    let auth: string | null = 'present';
    vi.stubGlobal('fetch', async (_u: string, init?: RequestInit) => {
      auth = new Headers(init?.headers).get('Authorization');
      return json({ choices: [{ message: { content: 'ok' } }] });
    });
    await createLlmClient(config).testConnection();
    expect(auth).toBeNull();
  });

  it('surfaces HTTP errors with status and body', async () => {
    vi.stubGlobal('fetch', async () => new Response('bad key', { status: 401 }));
    await expect(createLlmClient({ ...config, apiKey: 'bad' }).testConnection()).rejects.toThrow(
      /401.*bad key/,
    );
  });

  it('rejects empty model replies', async () => {
    vi.stubGlobal('fetch', async () => json({ choices: [] }));
    await expect(createLlmClient(config).summarize('T', 'Hi.')).rejects.toThrow(/empty/i);
  });
});

describe('LLM_PRESETS', () => {
  it('ships usable defaults for every preset', () => {
    for (const id of ALL_LLM_PRESETS) {
      const p = LLM_PRESETS[id];
      if (id === 'custom' || isLocalAgentPreset(id)) continue;
      expect(p.baseUrl, id).toMatch(/^https?:\/\//);
    }
  });

  it('derives local agent and remote HTTP preset lists', () => {
    expect(LOCAL_AGENT_PRESETS).toEqual(['opencode', 'claude', 'antigravity', 'codex']);
    expect(REMOTE_HTTP_PRESETS).toEqual(['openai', 'openwebui', 'anthropic', 'custom']);
    expect(isLlmPreset('antigravity')).toBe(true);
    expect(isLlmPreset('codex')).toBe(true);
    expect(isLlmPreset('anthropic')).toBe(true);
    expect(isLlmPreset('unknown')).toBe(false);
    expect(LLM_PRESETS.opencode.label).toMatch(/opencode/i);
    expect(LLM_PRESETS.antigravity.label).toMatch(/antigravity/i);
    expect(LLM_PRESETS.codex.label).toMatch(/codex/i);
  });

  it('marks only network-probing local agents with probesNetwork', () => {
    expect(LLM_PROVIDERS.antigravity.probesNetwork).toBe(true);
    expect(
      !LLM_PROVIDERS.codex.probesNetwork &&
      !LLM_PROVIDERS.claude.probesNetwork &&
      !LLM_PROVIDERS.opencode.probesNetwork,
    ).toBe(true);
  });
});

describe('switchPreset', () => {
  it('is a no-op for the same preset unless enable is requested', () => {
    const off: LlmConfig = { ...config, enabled: false };
    expect(switchPreset(off, 'ollama')).toBe(off);
    expect(switchPreset(off, 'ollama', { enable: true })).toEqual({ ...off, enabled: true });
  });

  it('clears baseUrl and resets model when entering a local agent', () => {
    expect(switchPreset(config, 'antigravity')).toMatchObject({
      preset: 'antigravity',
      baseUrl: '',
      model: '',
    });
    expect(switchPreset(config, 'claude')).toMatchObject({
      preset: 'claude',
      baseUrl: '',
      model: 'opus',
    });
    expect(switchPreset({ ...config, preset: 'claude', baseUrl: '', model: 'opus' }, 'codex')).toMatchObject({
      preset: 'codex',
      baseUrl: '',
      model: '',
    });
  });

  it('resets baseUrl and model when leaving a local agent for an HTTP preset', () => {
    const claude: LlmConfig = { ...config, preset: 'claude', baseUrl: '', model: 'opus' };
    expect(switchPreset(claude, 'custom')).toMatchObject({ preset: 'custom', baseUrl: '', model: '' });
    expect(switchPreset(claude, 'openai')).toMatchObject({
      preset: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
  });

  it('preserves baseUrl and model on HTTP-to-HTTP switches when target defaults are blank', () => {
    const openai: LlmConfig = {
      ...config,
      preset: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    };
    expect(switchPreset(openai, 'custom')).toMatchObject({
      preset: 'custom',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    expect(switchPreset(config, 'openwebui')).toMatchObject({
      preset: 'openwebui',
      baseUrl: 'http://localhost:8080/api/v1',
      model: 'llama3.1',
    });
  });
});

describe('summaryDestination', () => {
  it('reports local Ollama as null and remote or CLI providers with clear destinations', () => {
    expect(summaryDestination(config)).toBeNull();
    expect(summaryDestination({ ...config, preset: 'openai', baseUrl: 'https://api.openai.com/v1' })).toBe(
      'https://api.openai.com/v1',
    );
    expect(summaryDestination({ ...config, preset: 'claude', baseUrl: '', model: 'opus' })).toBe(
      'api.anthropic.com (via Claude Code)',
    );
    expect(summaryDestination({ ...config, preset: 'antigravity', baseUrl: '', model: 'gemini' })).toBe(
      'antigravity.google (via Antigravity)',
    );
    expect(summaryDestination({ ...config, preset: 'codex', baseUrl: '', model: 'o3' })).toBe(
      'api.openai.com (via Codex)',
    );
    expect(summaryDestination({ ...config, preset: 'opencode', baseUrl: '', model: 'openai/gpt-4o' })).toBe(
      'openai (via OpenCode)',
    );
    expect(summaryDestination({ ...config, preset: 'opencode', baseUrl: '', model: '' })).toBe(
      'the provider OpenCode chooses',
    );
  });
});

describe('sessionResumeInfo', () => {
  it('formats resume commands per provider and defaults omitted provider to Claude', () => {
    expect(sessionResumeInfo('abc')).toEqual({
      label: 'Claude Code',
      command: 'cd ~ && claude --resume abc',
    });
    expect(sessionResumeInfo('abc', 'claude')).toEqual({
      label: 'Claude Code',
      command: 'cd ~ && claude --resume abc',
    });
    expect(sessionResumeInfo('abc', 'antigravity')).toEqual({
      label: 'Antigravity',
      command: 'cd ~ && agy --resume abc',
    });
    expect(sessionResumeInfo('abc', 'codex')).toEqual({
      label: 'Codex',
      command: 'cd ~ && codex resume abc',
    });
    expect(sessionResumeInfo('abc', 'opencode')).toBeNull();
    expect(sessionResumeInfo('abc', 'openai')).toBeNull();
    expect(sessionResumeInfo('abc', 'unknown' as LlmPreset)).toBeNull();
  });
});

describe('opencode preset', () => {
  it('requires a model but no base URL', () => {
    expect(() =>
      createLlmClient({ ...config, preset: 'opencode', baseUrl: '', model: 'opencode/x' }),
    ).not.toThrow();
    expect(() => createLlmClient({ ...config, preset: 'opencode', baseUrl: '', model: '' })).toThrow(
      /model/i,
    );
  });

  it('needs the desktop app for summarize and testConnection', async () => {
    const client = createLlmClient({ ...config, preset: 'opencode', baseUrl: '', model: 'opencode/x' });
    await expect(client.summarize('T', 'Hi.')).rejects.toThrow(/desktop app/i);
    await expect(client.testConnection()).rejects.toThrow(/desktop app/i);
  });
});

describe('claude preset', () => {
  const claude: LlmConfig = { ...config, preset: 'claude', baseUrl: '', model: 'opus' };
  afterEach(() => vi.unstubAllGlobals());

  it('requires a model but no base URL, and needs the desktop app', async () => {
    expect(() => createLlmClient({ ...claude, model: '' })).toThrow(/model/i);
    const client = createLlmClient(claude);
    await expect(client.summarize('T', 'Hi.')).rejects.toThrow(/desktop app/i);
    await expect(client.testConnection()).rejects.toThrow(/desktop app/i);
  });

  it('summarizes through Claude Code and keeps the session id', async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: unknown) => {
          calls.push({ cmd, args });
          return { text: '# Summary\nShipped.\n# Key points\n- Launch Friday', sessionId: 'sess-1' };
        },
      },
    });
    const result = await createLlmClient(claude).summarize('Standup', '**Alice:** launch Friday');
    expect(result).toEqual({ summary: 'Shipped.', keyPoints: ['Launch Friday'], actionItems: [], sessionId: 'sess-1' });
    expect(calls[0]?.cmd).toBe('native_claude_summarize');
    const request = (calls[0]?.args as { request: Record<string, string> }).request;
    expect(request.model).toBe('opus');
    expect(request.transcript).toContain('launch Friday');
    expect(request.title).toContain('Standup');
  });

  it('builds the resume command', () => {
    expect(claudeResumeCommand('abc')).toBe('cd ~ && claude --resume abc');
  });
});

describe('antigravity and codex presets', () => {
  const antigravity: LlmConfig = { ...config, preset: 'antigravity', baseUrl: '', model: 'gemini-3-pro' };
  const codex: LlmConfig = { ...config, preset: 'codex', baseUrl: '', model: 'gpt-5-codex' };

  afterEach(() => {
    setCoreMode(false);
    vi.unstubAllGlobals();
  });

  it('require a model but no base URL', () => {
    expect(() => createLlmClient(antigravity)).not.toThrow();
    expect(() => createLlmClient({ ...antigravity, model: '' })).toThrow(/model/i);
    expect(() => createLlmClient(codex)).not.toThrow();
    expect(() => createLlmClient({ ...codex, model: '' })).toThrow(/model/i);
  });

  it('require the desktop app outside Tauri', async () => {
    await expect(getAgentStatus('antigravity')).rejects.toThrow(/desktop app/i);
    await expect(getAgentStatus('codex')).rejects.toThrow(/desktop app/i);
    await expect(createLlmClient(antigravity).summarize('T', 'Hi.')).rejects.toThrow(/desktop app/i);
    await expect(createLlmClient(codex).testConnection()).rejects.toThrow(/desktop app/i);
  });

  it('require local-transcript-core in legacy desktop mode', async () => {
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async () => {
          throw new Error('should not invoke legacy Tauri commands');
        },
      },
    });
    await expect(getAgentStatus('antigravity')).rejects.toThrow(/local-transcript-core/i);
    await expect(getAgentStatus('codex')).rejects.toThrow(/local-transcript-core/i);
    await expect(createLlmClient(antigravity).summarize('T', 'Hi.')).rejects.toThrow(/local-transcript-core/i);
    await expect(createLlmClient(codex).testConnection()).rejects.toThrow(/local-transcript-core/i);
  });

  it('probes scoped summary.agents in core mode and falls back cleanly on older cores', async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    setCoreMode(true);
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: unknown) => {
          calls.push({ cmd, args });
          const params = (args as { params?: { agent?: string } }).params;
          if (params?.agent === 'antigravity') {
            return {
              antigravity: {
                available: true,
                binaryPath: '/usr/local/bin/agy',
                version: '1.2.3',
                models: ['gemini-3-pro'],
              },
            };
          }
          // Older core that only returns opencode and claude.
          return { opencode: { available: false, binaryPath: null, version: null, models: [] } };
        },
      },
    });

    const agyStatus = await getAgentStatus('antigravity');
    expect(agyStatus).toEqual({
      available: true,
      binaryPath: '/usr/local/bin/agy',
      version: '1.2.3',
      models: ['gemini-3-pro'],
    });
    expect(calls[0]).toEqual({
      cmd: 'core_call',
      args: { method: 'summary.agents', params: { agent: 'antigravity' } },
    });

    const codexStatus = await getAgentStatus('codex');
    expect(codexStatus.available).toBe(false);
    expect(codexStatus.models).toEqual([]);
    expect(codexStatus.error).toMatch(/newer local-transcript-core/i);
  });

  it('routes summarize and testConnection through core RPCs with sessionProvider', async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    setCoreMode(true);
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: unknown) => {
          calls.push({ cmd, args });
          const method = (args as { method?: string }).method;
          if (method === 'summary.test') return { models: ['gpt-5-codex'] };
          return {
            summary: 'Done.',
            keyPoints: ['Shipped'],
            actionItems: [],
            sessionId: 'thr-9',
            sessionProvider: 'codex',
          };
        },
      },
    });

    const testRes = await createLlmClient(codex).testConnection();
    expect(testRes).toEqual({ models: ['gpt-5-codex'] });
    const sumRes = await createLlmClient(codex).summarize('Sync', 'Shipped.');
    expect(sumRes).toEqual({
      summary: 'Done.',
      keyPoints: ['Shipped'],
      actionItems: [],
      sessionId: 'thr-9',
      sessionProvider: 'codex',
    });
    expect(calls.map((c) => (c.args as { method?: string }).method)).toEqual(['summary.test', 'summary.text']);
  });
});
