/**
 * LLM provider for meeting summarization and key-point extraction.
 *
 * HTTP presets (OpenAI-compatible API, local Ollama, Open WebUI, Anthropic API,
 * Custom) share one `POST {baseUrl}/chat/completions` path.
 *
 * Local agent CLI presets (OpenCode, Claude Code, Antigravity, Codex) shell out
 * to the user's installed CLI with their own login (no URL or API key). In the
 * desktop app they run through `local-transcript-core`; OpenCode and Claude Code
 * also keep legacy Tauri fallback commands.
 *
 * Privacy: unlike everything else in this app, this sends transcript text to
 * the configured provider. Local Ollama stays on-device; everything else leaves
 * the machine.
 */

import { invokeDesktop, isDesktopApp } from '../platform/desktop';
import { coreCall, isCoreApp } from '../platform/core';

export interface AgentStatus {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  serverUrl?: string | null;
  models: string[];
  error?: string | null;
}

export type ClaudeStatus = AgentStatus;
export type OpencodeStatus = AgentStatus;

export interface ProviderDestinationInput {
  readonly baseUrl: string;
  readonly model: string;
}

export interface HttpProviderSpec {
  readonly kind: 'http';
  readonly label: string;
  readonly defaultBaseUrl: string;
  readonly defaultModel: string;
  readonly destination: (c: ProviderDestinationInput) => string | null;
}

export interface AgentProviderSpec {
  readonly kind: 'agent';
  readonly label: string;
  readonly shortName: string;
  readonly defaultModel: string;
  readonly hint: string;
  readonly hintCode?: string;
  readonly notFoundError: string;
  readonly emptyModelsHint: string;
  readonly destination: (c: ProviderDestinationInput) => string | null;
  readonly probesNetwork?: boolean;
  readonly resume?: { readonly label: string; readonly command: (sessionId: string) => string };
  readonly legacyTauri?: { readonly statusCmd: string; readonly summarizeCmd: string };
}

export type ProviderSpec = HttpProviderSpec | AgentProviderSpec;

function urlDestination(baseUrl: string): string | null {
  try {
    const host = new URL(baseUrl).hostname;
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host) ? null : baseUrl;
  } catch {
    return null;
  }
}

function opencodeDestination(model: string): string {
  const slash = model.indexOf('/');
  const provider = slash > 0 ? model.slice(0, slash).trim() : '';
  return provider ? `${provider} (via OpenCode)` : 'the provider OpenCode chooses';
}

export const LLM_PROVIDERS = {
  openai: {
    kind: 'http',
    label: 'OpenAI-compatible API',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    destination: (c) => urlDestination(c.baseUrl),
  },
  ollama: {
    kind: 'http',
    label: 'Ollama (local)',
    defaultBaseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3.1',
    destination: (c) => urlDestination(c.baseUrl),
  },
  openwebui: {
    kind: 'http',
    label: 'Open WebUI',
    defaultBaseUrl: 'http://localhost:8080/api/v1',
    defaultModel: '',
    destination: (c) => urlDestination(c.baseUrl),
  },
  opencode: {
    kind: 'agent',
    label: 'OpenCode (local agent)',
    shortName: 'OpenCode',
    defaultModel: '',
    hint: 'Uses the OpenCode CLI on this machine — no URL or key needed. Pick a model below.',
    hintCode: undefined,
    notFoundError: 'OpenCode CLI not found. Install it from opencode.ai.',
    emptyModelsHint: 'No OpenCode models reported. Check `opencode models`.',
    destination: (c) => opencodeDestination(c.model),
    resume: undefined,
    probesNetwork: false,
    legacyTauri: { statusCmd: 'native_opencode_status', summarizeCmd: 'native_opencode_summarize' },
  },
  claude: {
    kind: 'agent',
    label: 'Claude Code (local agent)',
    shortName: 'Claude Code',
    defaultModel: 'opus',
    hint: 'Uses the Claude Code CLI on this machine with your Claude login — no URL or key needed. Each summary is saved as a Claude Code session you can continue with',
    hintCode: 'claude --resume',
    notFoundError:
      'Claude Code CLI not found. Install it from claude.com/claude-code and run `claude` once to log in.',
    emptyModelsHint: 'No Claude Code models reported.',
    destination: () => 'api.anthropic.com (via Claude Code)',
    resume: { label: 'Claude Code', command: (id) => `cd ~ && claude --resume ${id}` },
    probesNetwork: false,
    legacyTauri: { statusCmd: 'native_claude_status', summarizeCmd: 'native_claude_summarize' },
  },
  antigravity: {
    kind: 'agent',
    label: 'Antigravity (local agent)',
    shortName: 'Antigravity',
    defaultModel: '',
    hint: 'Uses the Antigravity CLI (agy) on this machine with your Google account — no URL or key needed. Each summary is saved as a session you can continue with',
    hintCode: 'agy --resume',
    notFoundError: 'Antigravity CLI (`agy`) not found. Install it and sign in with `agy`.',
    emptyModelsHint: 'No Antigravity models reported. Sign in with `agy` and check `agy models`.',
    destination: () => 'antigravity.google (via Antigravity)',
    probesNetwork: true,
    resume: { label: 'Antigravity', command: (id) => `cd ~ && agy --resume ${id}` },
    legacyTauri: undefined,
  },
  codex: {
    kind: 'agent',
    label: 'Codex (local agent)',
    shortName: 'Codex',
    defaultModel: '',
    hint: 'Uses the Codex CLI on this machine with your OpenAI login — no URL or key needed. Each summary is saved as a session you can continue with',
    hintCode: 'codex resume',
    notFoundError: 'Codex CLI not found. Install `@openai/codex` and run `codex` once to sign in.',
    emptyModelsHint: 'No Codex models reported. Check `codex debug models`.',
    destination: () => 'api.openai.com (via Codex)',
    resume: { label: 'Codex', command: (id) => `cd ~ && codex resume ${id}` },
    probesNetwork: false,
    legacyTauri: undefined,
  },
  // Anthropic's OpenAI-compatible endpoint, with the user's API key.
  anthropic: {
    kind: 'http',
    label: 'Claude (API key)',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-5-5',
    destination: (c) => urlDestination(c.baseUrl),
  },
  custom: {
    kind: 'http',
    label: 'Custom',
    defaultBaseUrl: '',
    defaultModel: '',
    destination: (c) => urlDestination(c.baseUrl),
  },
} as const satisfies Record<string, ProviderSpec>;

export type LlmPreset = keyof typeof LLM_PROVIDERS;
export type AgentPreset = {
  [K in LlmPreset]: (typeof LLM_PROVIDERS)[K]['kind'] extends 'agent' ? K : never;
}[LlmPreset];

export const ALL_LLM_PRESETS: readonly LlmPreset[] = Object.keys(LLM_PROVIDERS) as LlmPreset[];

export function isLlmPreset(value: unknown): value is LlmPreset {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LLM_PROVIDERS, value);
}

export function isLocalAgentPreset(preset: LlmPreset): preset is AgentPreset {
  return LLM_PROVIDERS[preset].kind === 'agent';
}

export const LOCAL_AGENT_PRESETS: readonly AgentPreset[] = ALL_LLM_PRESETS.filter(isLocalAgentPreset);

export const REMOTE_HTTP_PRESETS: readonly LlmPreset[] = ALL_LLM_PRESETS.filter(
  (p) => p !== 'ollama' && !isLocalAgentPreset(p),
);

export interface LlmConfig {
  preset: LlmPreset;
  /** Base URL without the completions path, e.g. https://api.openai.com/v1 */
  baseUrl: string;
  /** Appended to baseUrl; default /chat/completions */
  completionsPath: string;
  /** Optional — Ollama needs none */
  apiKey: string;
  model: string;
  /** false = summaries off (the wrap-up skips the step). */
  enabled?: boolean;
  extract?: SummaryExtract;
  /** 'meeting' = the transcript's language, else a language name. */
  language?: string;
  /** Added to every summary request (team names, conventions). */
  instructions?: string;
  /** Presets whose "transcripts leave this computer" warning was acknowledged. */
  acknowledged?: Partial<Record<LlmPreset, boolean>>;
}

export const LLM_PRESETS: Record<LlmPreset, { label: string; baseUrl: string; model: string }> =
  Object.fromEntries(
    ALL_LLM_PRESETS.map((id) => {
      const spec = LLM_PROVIDERS[id];
      return [
        id,
        {
          label: spec.label,
          baseUrl: spec.kind === 'http' ? spec.defaultBaseUrl : '',
          model: spec.defaultModel,
        },
      ];
    }),
  ) as Record<LlmPreset, { label: string; baseUrl: string; model: string }>;

export const LLM_PRESET_LABELS: Record<LlmPreset, string> = Object.fromEntries(
  ALL_LLM_PRESETS.map((id) => [id, LLM_PROVIDERS[id].label]),
) as Record<LlmPreset, string>;

/**
 * Pure preset transition: resets `baseUrl` and `model` when entering or leaving a
 * local agent so stale defaults (e.g. `llama3.1`) never block CLI model auto-selection,
 * while preserving user-entered values on HTTP -> HTTP switches whose target default is blank.
 */
export function switchPreset(
  current: LlmConfig,
  next: LlmPreset,
  opts?: { enable?: boolean },
): LlmConfig {
  const base = opts?.enable ? { ...current, enabled: true } : current;
  if (next === current.preset) return base;
  const spec = LLM_PROVIDERS[next];
  if (spec.kind === 'agent') {
    return { ...base, preset: next, baseUrl: '', model: spec.defaultModel };
  }
  if (isLocalAgentPreset(current.preset)) {
    return { ...base, preset: next, baseUrl: spec.defaultBaseUrl, model: spec.defaultModel };
  }
  return {
    ...base,
    preset: next,
    baseUrl: spec.defaultBaseUrl || current.baseUrl,
    model: spec.defaultModel || current.model,
  };
}

/** What the summary pulls out (Settings → Summaries). */
export interface SummaryExtract {
  /** Summary · 3–5 bullets (TL;DR + key points). */
  summary: boolean;
  decisions: boolean;
  /** Action items with owner and date. */
  actions: boolean;
  questions: boolean;
}

export const DEFAULT_EXTRACT: SummaryExtract = { summary: true, decisions: true, actions: true, questions: false };

export const DEFAULT_LLM_CONFIG: LlmConfig = {
  preset: 'ollama',
  baseUrl: LLM_PRESETS.ollama.baseUrl,
  completionsPath: '/chat/completions',
  apiKey: '',
  model: LLM_PRESETS.ollama.model,
};

export interface MeetingSummary {
  /** TL;DR: one or two sentences. */
  text: string;
  keyPoints: string[];
  /** "Owner: task (due)" lines; absent on summaries made before they existed. */
  actionItems?: string[];
  decisions?: string[];
  openQuestions?: string[];
  model: string;
  createdAt: number;
  /** The user reviewed it (wrap-up "Review summary", or edited it). */
  reviewedAt?: number;
  /** Local agent CLI session that produced it. */
  sessionId?: string;
  /** Which local agent CLI created `sessionId` (absent on pre-provider Claude sessions). */
  sessionProvider?: AgentPreset;
}

export interface LlmSummaryResult {
  summary: string;
  keyPoints: string[];
  actionItems: string[];
  decisions?: string[];
  openQuestions?: string[];
  sessionId?: string;
  sessionProvider?: AgentPreset;
}

// Short on purpose: a summary is read in seconds, the transcript has the rest.
const SUMMARY_SYSTEM = [
  'You summarize meeting transcripts for busy people. Be brief: the reader wants the outcome, not a retelling.',
  'Reply in Markdown with exactly these three sections and nothing else:',
  '# TL;DR',
  'One or two sentences: what the meeting was about and what was decided.',
  '# Key points',
  'At most 7 bullets, each under 20 words: decisions, agreements, important facts, open questions. Skip small talk and anything already in the TL;DR.',
  '# Action items',
  'One bullet per task as "Owner: task (due date)"; use "Unassigned" when no owner was named and omit the due date when none was given. Write "- None" when there are no tasks.',
  'No sub-bullets, no other headings, no text before the first heading or after the last bullet. Write in the language of the transcript.',
].join('\n');

/** The system prompt for this config: only the sections asked for, its language and extra instructions. */
export function summarySystem(config?: Partial<LlmConfig>): string {
  const x = { ...DEFAULT_EXTRACT, ...(config?.extract ?? {}) };
  if (!config?.extract && !config?.language && !config?.instructions) return SUMMARY_SYSTEM;
  const sections: string[] = [];
  if (x.summary) {
    sections.push('# TL;DR', 'One or two sentences: what the meeting was about and what was decided.');
    sections.push('# Key points', 'Three to five bullets, each under 20 words: agreements and important facts. Skip small talk and anything already in the TL;DR.');
  }
  if (x.decisions) sections.push('# Decisions', 'One bullet per decision that was made. Write "- None" when nothing was decided.');
  if (x.actions)
    sections.push(
      '# Action items',
      'One bullet per task as "Owner: task (due date)"; use "Unassigned" when no owner was named and omit the due date when none was given. Write "- None" when there are no tasks.',
    );
  if (x.questions) sections.push('# Open questions', 'One bullet per question left open. Write "- None" when there are none.');
  const lang =
    !config.language || config.language === 'meeting'
      ? 'Write in the language of the transcript.'
      : `Write in ${config.language}.`;
  return [
    'You summarize meeting transcripts for busy people. Be brief: the reader wants the outcome, not a retelling.',
    'Reply in Markdown with exactly these sections and nothing else:',
    ...sections,
    `No sub-bullets, no other headings, no text before the first heading or after the last bullet. ${lang}`,
    ...(config.instructions?.trim() ? ['', 'Team instructions:', config.instructions.trim()] : []),
  ].join('\n');
}

export function summaryUserPrompt(title: string, transcriptMarkdown: string): string {
  return [`Meeting title: ${title || 'Untitled'}`, '', 'Transcript:', transcriptMarkdown].join('\n');
}

type SummarySection = 'summary' | 'keyPoints' | 'actionItems' | 'decisions' | 'openQuestions';

function sectionFor(heading: string): SummarySection | null {
  const h = heading.toLowerCase().replace(/[^a-z;]+/g, ' ').trim();
  if (/^(tl;?dr|summary)\b/.test(h)) return 'summary';
  if (/^(key points|highlights)\b/.test(h)) return 'keyPoints';
  if (/^(decisions|decided)\b/.test(h)) return 'decisions';
  if (/^(open questions|questions|unresolved)\b/.test(h)) return 'openQuestions';
  if (/^(action items|actions|next steps|tasks|todo|to do)\b/.test(h)) return 'actionItems';
  return null;
}

const NONE = /^(none|n\/a|no action items|-)\.?$/i;

/** Split a model reply into TL;DR + key-point bullets + action items. */
export function parseSummaryReply(content: string): LlmSummaryResult {
  const text = content.trim();
  const parts: Record<SummarySection, string[]> = { summary: [], keyPoints: [], actionItems: [], decisions: [], openQuestions: [] };
  let current: SummarySection | null = null;
  let sawHeading = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const heading = /^#{1,6}\s*(.+?)\s*#*$/.exec(line) ?? /^\*\*(.+?):?\*\*:?$/.exec(line);
    if (heading) {
      const section = sectionFor(heading[1]!);
      if (section) {
        current = section;
        sawHeading = true;
        continue;
      }
    }
    if (!current) {
      parts.summary.push(raw);
      continue;
    }
    if (current === 'summary') {
      parts.summary.push(raw);
      continue;
    }
    const bullet = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(line);
    if (bullet && !NONE.test(bullet[1]!.trim())) parts[current].push(bullet[1]!.trim());
  }
  if (!sawHeading) return { summary: text, keyPoints: [], actionItems: [] };
  return {
    summary: parts.summary.join('\n').trim(),
    keyPoints: parts.keyPoints,
    actionItems: parts.actionItems,
    ...(parts.decisions.length ? { decisions: parts.decisions } : {}),
    ...(parts.openQuestions.length ? { openQuestions: parts.openQuestions } : {}),
  };
}

export class LlmClient {
  constructor(private readonly config: LlmConfig) {}

  private endpoint(): string {
    const base = this.config.baseUrl.trim().replace(/\/+$/, '');
    const path = this.config.completionsPath.trim() || '/chat/completions';
    return `${base}${path.startsWith('/') ? path : `/${path}`}`;
  }

  private async post(body: unknown): Promise<unknown> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.apiKey.trim()) headers['Authorization'] = `Bearer ${this.config.apiKey.trim()}`;
    const response = await fetch(this.endpoint(), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `LLM ${response.status}${response.statusText ? ` ${response.statusText}` : ''}: ${
          detail.slice(0, 200) || 'request failed'
        }`,
      );
    }
    return response.json();
  }

  /** Minimal round-trip check; returns the model names the endpoint reports. */
  async testConnection(): Promise<{ models: string[] }> {
    // With the core, the core makes the request (and logs it).
    if (isCoreApp()) return coreCall<{ models: string[] }>('summary.test', { config: this.config });
    const preset = this.config.preset;
    if (isLocalAgentPreset(preset)) {
      const spec = LLM_PROVIDERS[preset];
      const status = await getAgentStatus(preset);
      if (!status.available) {
        throw new Error(status.error || spec.notFoundError);
      }
      if (status.models.length === 0 && status.error) {
        throw new Error(status.error);
      }
      return { models: status.models };
    }
    const data = (await this.post({
      model: this.config.model.trim(),
      messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
      max_tokens: 8,
      temperature: 0,
    })) as { choices?: Array<{ message?: { content?: string } }>; data?: Array<{ id?: string }> };
    const models = Array.isArray(data.data)
      ? data.data.map((m) => m.id).filter((id): id is string => !!id)
      : [];
    return { models };
  }

  async summarize(title: string, transcriptMarkdown: string): Promise<LlmSummaryResult> {
    if (isCoreApp()) {
      return coreCall<LlmSummaryResult>('summary.text', { title, transcript: transcriptMarkdown, config: this.config });
    }
    const preset = this.config.preset;
    if (isLocalAgentPreset(preset)) {
      const spec = LLM_PROVIDERS[preset];
      if (!isDesktopApp()) {
        throw new Error(`The ${spec.shortName} provider needs the desktop app.`);
      }
      if (preset === 'opencode') {
        return this.summarizeViaOpencode(title, transcriptMarkdown);
      }
      if (preset === 'claude') {
        return this.summarizeViaClaude(title, transcriptMarkdown);
      }
      throw new Error(`The ${spec.shortName} provider requires local-transcript-core.`);
    }
    const data = (await this.post({
      model: this.config.model.trim(),
      messages: [
        { role: 'system', content: summarySystem(this.config) },
        { role: 'user', content: summaryUserPrompt(title, transcriptMarkdown) },
      ],
      temperature: 0.2,
    })) as { choices?: Array<{ message?: { content?: string } }> };
    const content = data.choices?.[0]?.message?.content?.trim();
    if (!content) throw new Error('LLM returned an empty reply');
    return parseSummaryReply(content);
  }

  private async summarizeViaOpencode(
    title: string,
    transcriptMarkdown: string,
  ): Promise<LlmSummaryResult> {
    const message = [
      summarySystem(this.config),
      '',
      summaryUserPrompt(title, transcriptMarkdown),
      '',
      'Answer directly with the two Markdown sections. Do not call any tools; use only the attached transcript.',
    ].join('\n');
    const text = await invokeDesktop<string>('native_opencode_summarize', {
      request: {
        model: this.config.model.trim(),
        message,
        transcript: transcriptMarkdown,
      },
    });
    if (!text.trim()) throw new Error('OpenCode returned an empty reply');
    return parseSummaryReply(text);
  }

  private async summarizeViaClaude(
    title: string,
    transcriptMarkdown: string,
  ): Promise<LlmSummaryResult> {
    // The transcript is piped on stdin; the argument carries the instruction.
    const result = await invokeDesktop<{ text: string; sessionId: string | null }>(
      'native_claude_summarize',
      {
        request: {
          model: this.config.model.trim(),
          system: summarySystem(this.config),
          message: `Summarize the meeting "${title || 'Untitled'}". Its transcript is attached below.`,
          transcript: summaryUserPrompt(title, transcriptMarkdown),
          title: `Meeting summary: ${title || 'Untitled'}`,
        },
      },
    );
    if (!result.text.trim()) throw new Error('Claude Code returned an empty reply');
    return { ...parseSummaryReply(result.text), sessionId: result.sessionId ?? undefined };
  }
}

export async function getAgentStatus(preset: AgentPreset): Promise<AgentStatus> {
  const spec: AgentProviderSpec = LLM_PROVIDERS[preset];
  if (isCoreApp()) {
    const map = await coreCall<Partial<Record<AgentPreset, AgentStatus>>>('summary.agents', { agent: preset });
    return (
      map[preset] ?? {
        available: false,
        binaryPath: null,
        version: null,
        models: [],
        error: `The ${spec.shortName} provider requires a newer local-transcript-core.`,
      }
    );
  }
  if (!isDesktopApp()) {
    throw new Error(`The ${spec.shortName} provider needs the desktop app.`);
  }
  if (!spec.legacyTauri) {
    throw new Error(`The ${spec.shortName} provider requires local-transcript-core.`);
  }
  return invokeDesktop<AgentStatus>(spec.legacyTauri.statusCmd);
}

export function getClaudeStatus(): Promise<AgentStatus> {
  return getAgentStatus('claude');
}

export function getOpencodeStatus(): Promise<AgentStatus> {
  return getAgentStatus('opencode');
}

/**
 * Formats the terminal command to reopen a summary's local agent session.
 * Defaults omitted `provider` to `'claude'` for meetings saved before `sessionProvider` existed.
 */
export function sessionResumeInfo(
  sessionId: string,
  provider?: LlmPreset,
): { label: string; command: string } | null {
  const resolved = provider === undefined ? 'claude' : isLlmPreset(provider) ? provider : null;
  if (!resolved) return null;
  const spec: ProviderSpec = LLM_PROVIDERS[resolved];
  if (spec.kind !== 'agent' || !spec.resume) return null;
  return { label: spec.resume.label, command: spec.resume.command(sessionId) };
}

/** Terminal command that reopens a summary's Claude Code session. */
export function claudeResumeCommand(sessionId: string): string {
  return sessionResumeInfo(sessionId, 'claude')!.command;
}

/** What is missing before Summarize can run (null = ready). */
export function llmConfigProblem(config: LlmConfig): string | null {
  if (config.enabled === false) return 'summaries are off';
  if (isLocalAgentPreset(config.preset)) {
    if (!isDesktopApp()) return `${LLM_PRESET_LABELS[config.preset]} needs the desktop app`;
    return config.model?.trim() ? null : 'no model chosen';
  }
  if (!config.baseUrl?.trim()) return 'no server address';
  if (!config.model?.trim()) return 'no model chosen';
  return null;
}

export function createLlmClient(config: LlmConfig): LlmClient {
  if (isLocalAgentPreset(config.preset)) {
    if (!config.model?.trim()) throw new Error('LLM settings incomplete: model');
    return new LlmClient(config);
  }
  const missing: string[] = [];
  if (!config.baseUrl?.trim()) missing.push('base URL');
  if (!config.model?.trim()) missing.push('model');
  if (missing.length > 0) throw new Error(`LLM settings incomplete: ${missing.join(', ')}`);
  return new LlmClient(config);
}

/** Where a summary request sends the transcript, or null when it stays on this computer. */
export function summaryDestination(c: LlmConfig): string | null {
  return LLM_PROVIDERS[c.preset].destination(c);
}
