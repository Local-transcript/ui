import { beforeEach, describe, expect, it, vi } from 'vitest';

const coreCallMock = vi.fn();

vi.mock('../platform/core', () => ({
  coreCall: (...args: unknown[]) => coreCallMock(...args),
}));

import { buildGmailDraft, createGmailDraft, parseEmailList, sendGmail } from './gmail';

beforeEach(() => {
  coreCallMock.mockReset();
});

describe('parseEmailList', () => {
  it('splits commas, semicolons, and newlines, extracts angle-bracket addresses, and deduplicates', () => {
    expect(
      parseEmailList('Alice <Alice@Example.com>, bob@example.org; invalid\nCAROL@test.io, alice@example.com'),
    ).toEqual(['alice@example.com', 'bob@example.org', 'carol@test.io']);
  });
});

describe('gmail RPC wrappers', () => {
  it('builds a draft from gmail.draft', async () => {
    coreCallMock.mockResolvedValueOnce({
      to: ['a@example.com'],
      cc: [],
      subject: 'Follow-up: Sprint',
      body: 'Summary text',
    });
    const draft = await buildGmailDraft('m-1');
    expect(coreCallMock).toHaveBeenCalledWith('gmail.draft', { meetingId: 'm-1' });
    expect(draft).toEqual({
      to: ['a@example.com'],
      cc: [],
      subject: 'Follow-up: Sprint',
      body: 'Summary text',
    });
  });

  it('creates a Gmail draft via gmail.createDraft', async () => {
    const record = {
      id: 'd-1',
      kind: 'draft' as const,
      to: ['a@example.com'],
      subject: 'Follow-up',
      createdAt: 1000,
      webUrl: 'https://mail.google.com/mail/u/0/#drafts/d-1',
    };
    coreCallMock.mockResolvedValueOnce({ record });
    const res = await createGmailDraft('m-1', {
      to: ['a@example.com'],
      cc: [],
      subject: 'Follow-up',
      body: 'Body',
    });
    expect(coreCallMock).toHaveBeenCalledWith('gmail.createDraft', {
      meetingId: 'm-1',
      to: ['a@example.com'],
      subject: 'Follow-up',
      body: 'Body',
    });
    expect(res.record).toEqual(record);
  });

  it('sends an email via gmail.send including cc when present', async () => {
    const record = {
      id: 's-1',
      threadId: 't-1',
      kind: 'sent' as const,
      to: ['a@example.com'],
      cc: ['b@example.com'],
      subject: 'Notes',
      createdAt: 2000,
    };
    coreCallMock.mockResolvedValueOnce({ record });
    const res = await sendGmail('m-1', {
      to: ['a@example.com'],
      cc: ['b@example.com'],
      subject: 'Notes',
      body: 'Hello',
    });
    expect(coreCallMock).toHaveBeenCalledWith('gmail.send', {
      meetingId: 'm-1',
      to: ['a@example.com'],
      cc: ['b@example.com'],
      subject: 'Notes',
      body: 'Hello',
    });
    expect(res.record.kind).toBe('sent');
  });
});
