import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../storage/database', () => {
  const mem = new Map<string, unknown>();
  return {
    db: {
      kvGet: async (key: string) => mem.get(key),
      kvSet: async (key: string, value: unknown) => {
        mem.set(key, value);
      },
      kvUpdate: async (key: string, change: (saved: unknown) => unknown) => {
        mem.set(key, change(mem.get(key)));
      },
      kvDelete: async (key: string) => {
        mem.delete(key);
      },
      __clear: () => mem.clear(),
    },
  };
});

import { db } from '../storage/database';
import { DEFAULT_LLM_CONFIG, LLM_PROVIDERS } from './llm';
import { getLlmConfig, setLlmConfig } from './llm-store';

beforeEach(() => {
  (db as unknown as { __clear: () => void }).__clear();
});

describe('llm store', () => {
  it('preserves anthropic preset on reload instead of resetting to ollama', async () => {
    await db.kvSet('llm-config', {
      preset: 'anthropic',
      baseUrl: '',
      apiKey: 'sk-ant-1',
      model: '',
    });
    const loaded = await getLlmConfig();
    expect(loaded.preset).toBe('anthropic');
    expect(loaded.baseUrl).toBe(LLM_PROVIDERS.anthropic.defaultBaseUrl);
    expect(loaded.model).toBe(LLM_PROVIDERS.anthropic.defaultModel);
    expect(loaded.apiKey).toBe('sk-ant-1');
  });

  it('preserves antigravity and codex without leaking Ollama baseUrl or llama3.1', async () => {
    for (const preset of ['antigravity', 'codex', 'opencode'] as const) {
      await db.kvSet('llm-config', {
        preset,
        baseUrl: 'http://localhost:11434/v1',
        model: '',
      });
      const loaded = await getLlmConfig();
      expect(loaded.preset).toBe(preset);
      expect(loaded.baseUrl).toBe('');
      expect(loaded.model).toBe('');
    }
  });

  it('round-trips antigravity and codex configs through setLlmConfig', async () => {
    const saved = await setLlmConfig(
      { ...DEFAULT_LLM_CONFIG, preset: 'antigravity', baseUrl: '', model: 'gemini-3-pro' },
      DEFAULT_LLM_CONFIG,
    );
    expect(saved).toMatchObject({ preset: 'antigravity', baseUrl: '', model: 'gemini-3-pro' });
    const reloaded = await getLlmConfig();
    expect(reloaded).toMatchObject({ preset: 'antigravity', baseUrl: '', model: 'gemini-3-pro' });
  });

  it('defaults empty claude model to opus and clears baseUrl', async () => {
    await db.kvSet('llm-config', {
      preset: 'claude',
      baseUrl: 'http://localhost:11434/v1',
      model: '',
    });
    const loaded = await getLlmConfig();
    expect(loaded.preset).toBe('claude');
    expect(loaded.baseUrl).toBe('');
    expect(loaded.model).toBe('opus');
  });

  it('falls back to ollama defaults for an unknown stored preset', async () => {
    await db.kvSet('llm-config', { preset: 'nonexistent', baseUrl: '', model: '' });
    const loaded = await getLlmConfig();
    expect(loaded.preset).toBe('ollama');
    expect(loaded.baseUrl).toBe(DEFAULT_LLM_CONFIG.baseUrl);
    expect(loaded.model).toBe(DEFAULT_LLM_CONFIG.model);
  });
});
