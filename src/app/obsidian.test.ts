import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_OBSIDIAN,
  OBSIDIAN_OLD_CORE_LINE,
  SAVED_TEXT,
  SIDE_COPY_TEXT,
  configFrom,
  lastObsidianWrite,
  obsidianWritten,
  plainObsidianError,
  resetObsidianSession,
  subfolderProblem,
} from './obsidian';
import CORE_EVENTS from '../platform/core-events.json';

describe('the Obsidian setting', () => {
  it('is off with the Meetings subfolder when missing (5a)', () => {
    expect(configFrom(undefined)).toEqual({
      enabled: false,
      vaultDir: '',
      subfolder: 'Meetings',
      notetakerAutoExport: false,
      notetakerSubfolder: 'Notetaker',
    });
    expect(configFrom(null)).toEqual(DEFAULT_OBSIDIAN);
    expect(configFrom('on')).toEqual(DEFAULT_OBSIDIAN);
  });

  it('is on only for a real true, and keeps the stored folder and subfolder', () => {
    expect(configFrom({ enabled: 'true', vaultDir: '/v' }).enabled).toBe(false);
    expect(configFrom({ enabled: true, vaultDir: '/v', subfolder: 'Work/Meetings' })).toEqual({
      enabled: true,
      vaultDir: '/v',
      subfolder: 'Work/Meetings',
      notetakerAutoExport: false,
      notetakerSubfolder: 'Notetaker',
    });
    expect(configFrom({ enabled: true, vaultDir: 7, subfolder: null })).toEqual({
      enabled: true,
      vaultDir: '',
      subfolder: 'Meetings',
      notetakerAutoExport: false,
      notetakerSubfolder: 'Notetaker',
    });
  });
});

describe('the subfolder check', () => {
  it.each(['Meetings', 'Work/Meetings', 'Work\\Meetings', 'Notes 2026', '', 'a..b'])('accepts %j', (s) => {
    expect(subfolderProblem(s)).toBeNull();
  });
  it.each(['..', '../Elsewhere', 'Meetings/../..', '/etc', '\\\\server\\share', 'C:\\Users', 'c:notes'])('refuses %j', (s) => {
    expect(subfolderProblem(s)).toMatch(/must stay inside the vault/);
  });
});

describe('the core refusals in plain words', () => {
  it.each([
    ['The vault folder is a symlink: /v', /is a link to somewhere else/],
    ['Note file is a symbolic link', /is a link to somewhere else/],
    ['Path escapes the vault', /must stay inside the vault/],
    ['The note would be outside the vault', /must stay inside the vault/],
    ['The vault folder does not exist: /v', /vault folder is gone.*never creates/],
    ['Vault folder not found', /vault folder is gone/],
    ['No such file or directory (os error 2)', /vault folder is gone/],
    ['The vault folder is not writable: /v', /cannot write in that folder/],
    ['Permission denied (os error 13)', /cannot write in that folder/],
    ['The core cannot write in that folder.', /app cannot write in that folder. Pick a folder/],
    ['Unknown method: obsidian.setVault', new RegExp(OBSIDIAN_OLD_CORE_LINE.replace(/[.()]/g, '\\$&'))],
    ['Disk full', /^Could not save to Obsidian: Disk full$/],
  ])('%s', (message, plain) => {
    expect(plainObsidianError(new Error(message))).toMatch(plain);
    expect(plainObsidianError(message)).toMatch(plain);
  });

  it('says something without a message', () => {
    expect(plainObsidianError('')).toBe('Could not save to Obsidian.');
  });
});

describe('obsidian.written', () => {
  beforeEach(() => resetObsidianSession());

  it('is an event the app follows', () => {
    expect(CORE_EVENTS).toContain('obsidian.written');
  });

  it('written: "Saved to Obsidian", remembered for the card', () => {
    expect(obsidianWritten({ type: 'obsidian.written', meetingId: 'm1', path: '/v/Meetings/a.md', status: 'written' }, 5)).toEqual({ kind: 'ok', text: SAVED_TEXT, path: '/v/Meetings/a.md' });
    expect(lastObsidianWrite()).toEqual({ meetingId: 'm1', path: '/v/Meetings/a.md', status: 'written', error: null, at: 5 });
  });

  it('side-copy: the message once per meeting while the app runs', () => {
    const e = { meetingId: 'm1', path: '/v/Meetings/a (app copy).md', status: 'side-copy' };
    expect(obsidianWritten(e)?.text).toBe(SIDE_COPY_TEXT);
    expect(obsidianWritten(e)).toBeNull();
    expect(lastObsidianWrite()?.status).toBe('side-copy');
    expect(obsidianWritten({ ...e, meetingId: 'm2' })?.text).toBe(SIDE_COPY_TEXT);
    resetObsidianSession();
    expect(obsidianWritten(e)?.text).toBe(SIDE_COPY_TEXT);
  });

  it('failed: the plain error, kept for the card', () => {
    const t = obsidianWritten({ meetingId: 'm1', path: '', status: 'failed', error: 'The note file is a symlink' });
    expect(t).toMatchObject({ kind: 'error', text: expect.stringMatching(/is a link to somewhere else/) });
    expect(lastObsidianWrite()).toMatchObject({ status: 'failed', error: t!.text });
  });

  it('off, unchanged and a bare event (the shell lost its details) show nothing', () => {
    expect(obsidianWritten({ meetingId: 'm1', status: 'off' })).toBeNull();
    expect(obsidianWritten({ meetingId: 'm1', path: '/v/a.md', status: 'unchanged' })).toBeNull();
    expect(obsidianWritten({ type: 'obsidian.written' })).toBeNull();
    expect(obsidianWritten({ status: 'weird' })).toBeNull();
    expect(lastObsidianWrite()).toBeNull();
  });
});
