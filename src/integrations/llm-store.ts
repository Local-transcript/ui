/**
 * Persistence for the LLM provider settings. The API key (if any) lives only
 * in this device's IndexedDB, next to the GitLab token.
 */

import { db } from '../storage/database';
import { withEdits } from './edits';
import {
  DEFAULT_EXTRACT,
  DEFAULT_LLM_CONFIG,
  LLM_PROVIDERS,
  isLlmPreset,
  isLocalAgentPreset,
  type LlmConfig,
} from './llm';

const LLM_CONFIG_KEY = 'llm-config';

/** Read the stored config, falling back to defaults field by field. */
export async function getLlmConfig(): Promise<LlmConfig> {
  return configFrom(await db.kvGet<Partial<LlmConfig>>(LLM_CONFIG_KEY));
}

function configFrom(stored: Partial<LlmConfig> | undefined): LlmConfig {
  if (!stored) return { ...DEFAULT_LLM_CONFIG, extract: DEFAULT_EXTRACT };
  const preset = isLlmPreset(stored.preset) ? stored.preset : DEFAULT_LLM_CONFIG.preset;
  const spec = LLM_PROVIDERS[preset];
  return {
    // Keep every option (off, what to extract, language, instructions, …).
    ...stored,
    extract: { ...DEFAULT_EXTRACT, ...stored.extract },
    preset,
    baseUrl: isLocalAgentPreset(preset)
      ? ''
      : stored.baseUrl?.trim() || (spec.kind === 'http' ? spec.defaultBaseUrl : ''),
    completionsPath: stored.completionsPath?.trim() || DEFAULT_LLM_CONFIG.completionsPath,
    apiKey: stored.apiKey ?? '',
    model: stored.model?.trim() || spec.defaultModel,
  };
}

/** The summary form as it is after `saved` was read: what was typed since `shown` stays. */
export function llmWithEdits(shown: LlmConfig, typed: LlmConfig, saved: LlmConfig): LlmConfig {
  return withEdits(shown, typed, saved, { kind: 'preset', address: 'baseUrl', login: ['apiKey'], with: ['completionsPath', 'model'] });
}

/** `shown`: what the form started from; only what differs is saved. */
export async function setLlmConfig(config: LlmConfig, shown: LlmConfig): Promise<LlmConfig> {
  let next = config;
  await db.kvUpdate<Partial<LlmConfig>>(LLM_CONFIG_KEY, (saved) => (next = llmWithEdits(shown, config, configFrom(saved))));
  return next;
}
