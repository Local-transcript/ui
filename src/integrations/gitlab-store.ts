/**
 * Persistence for the GitLab settings. The token never leaves the device:
 * it is stored in the same IndexedDB kv store as the rest of the app settings.
 */

import { db } from '../storage/database';
import { withEdits } from './edits';
import { DEFAULT_GITLAB_CONFIG, type GitlabConfig, type GitlabTarget } from './gitlab';

const GITLAB_CONFIG_KEY = 'gitlab-config';

const TARGETS: GitlabTarget[] = ['wiki', 'issue', 'file'];

/** Read the stored config, falling back to defaults field by field. */
export async function getGitlabConfig(): Promise<GitlabConfig> {
  return configFrom(await db.kvGet<Partial<GitlabConfig>>(GITLAB_CONFIG_KEY));
}

function configFrom(stored: Partial<GitlabConfig> | undefined): GitlabConfig {
  if (!stored) return { ...DEFAULT_GITLAB_CONFIG };
  return {
    // Keep every option (labels, assignee matching, wiki summaries, …).
    ...DEFAULT_GITLAB_CONFIG,
    ...stored,
    url: stored.url?.trim() || DEFAULT_GITLAB_CONFIG.url,
    project: stored.project?.trim() || '',
    token: stored.token ?? '',
    target: TARGETS.includes(stored.target as GitlabTarget)
      ? (stored.target as GitlabTarget)
      : DEFAULT_GITLAB_CONFIG.target,
    branch: stored.branch?.trim() || DEFAULT_GITLAB_CONFIG.branch,
  };
}

/** The GitLab form as it is after `saved` was read: what was typed since `shown` stays. */
export function gitlabWithEdits(shown: GitlabConfig, typed: GitlabConfig, saved: GitlabConfig): GitlabConfig {
  return withEdits(shown, typed, saved, { address: 'url', login: ['token'], with: ['project'] });
}

/** `shown`: what the form started from; only what differs is saved. */
export async function setGitlabConfig(config: GitlabConfig, shown: GitlabConfig): Promise<GitlabConfig> {
  let next = config;
  await db.kvUpdate<Partial<GitlabConfig>>(GITLAB_CONFIG_KEY, (saved) => (next = gitlabWithEdits(shown, config, configFrom(saved))));
  return next;
}
