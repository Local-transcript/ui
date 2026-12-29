import type { GmailMessageRecord } from '../domain/meeting';
import { coreCall } from '../platform/core';

export interface GmailDraft {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
}

const EMAIL_RE = /^[^\s@<>,;:"]+@[^\s@<>,;:"]+\.[^\s@<>,;:"]+$/;

/** Split comma/semicolon/newline-separated addresses (including "Name <a@b.com>") into unique lower-case addresses. */
export function parseEmailList(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[,;\n]+/)) {
    const match = part.match(/<([^>]+)>/);
    const addr = (match ? match[1]! : part).trim().toLowerCase();
    if (EMAIL_RE.test(addr) && !out.includes(addr)) out.push(addr);
  }
  return out;
}

export async function buildGmailDraft(meetingId: string): Promise<GmailDraft> {
  const res = await coreCall<Partial<GmailDraft>>('gmail.draft', { meetingId });
  return {
    to: Array.isArray(res?.to) ? res.to.filter((x): x is string => typeof x === 'string') : [],
    cc: Array.isArray(res?.cc) ? res.cc.filter((x): x is string => typeof x === 'string') : [],
    subject: typeof res?.subject === 'string' ? res.subject : '',
    body: typeof res?.body === 'string' ? res.body : '',
  };
}

export async function createGmailDraft(meetingId: string, draft: GmailDraft): Promise<{ record: GmailMessageRecord }> {
  return coreCall<{ record: GmailMessageRecord }>('gmail.createDraft', {
    meetingId,
    to: draft.to,
    ...(draft.cc.length > 0 ? { cc: draft.cc } : {}),
    subject: draft.subject,
    body: draft.body,
  });
}

export async function sendGmail(meetingId: string, draft: GmailDraft): Promise<{ record: GmailMessageRecord }> {
  return coreCall<{ record: GmailMessageRecord }>('gmail.send', {
    meetingId,
    to: draft.to,
    ...(draft.cc.length > 0 ? { cc: draft.cc } : {}),
    subject: draft.subject,
    body: draft.body,
  });
}
