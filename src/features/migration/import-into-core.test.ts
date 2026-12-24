import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setCoreMode } from '../../platform/core';
import { FILES_DONE, importIntoCore, WEBVIEW_DONE } from './import-into-core';

let answers: Record<string, () => unknown>;
let asked: string[];
const began = vi.fn();

beforeEach(() => {
  [asked, answers] = [[], {}];
  began.mockClear();
  setCoreMode(true);
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: async (_: string, { method }: { method: string }) => {
    asked.push(method);
    return answers[method]?.() ?? null;
  } } });
});
afterEach(() => {
  setCoreMode(false);
  vi.unstubAllGlobals();
});
const has = (values: object) => { answers['settings.get'] = () => ({ values, readable: true, message: null }); };

it('says that it began only when something is left to import', async () => {
  has({ [FILES_DONE]: 1, [WEBVIEW_DONE]: 1 });
  await importIntoCore(50, began);
  expect(began).not.toHaveBeenCalled();
  expect(asked).toEqual(['settings.get']);
  has({ [WEBVIEW_DONE]: 1 });
  await importIntoCore(50, began);
  expect(began).toHaveBeenCalledOnce();
  expect(asked).toContain('migrate.importFiles');
});

it('imports nothing while the core does not say what it has, and passes that on', async () => {
  answers['settings.get'] = () => new Promise(() => undefined);
  await expect(importIntoCore(20, began)).rejects.toThrow('did not answer');
  answers['settings.get'] = () => { throw new Error('The core closed the connection.'); };
  await expect(importIntoCore(20, began)).rejects.toThrow('The core closed the connection.');
  expect(asked).toEqual(['settings.get', 'settings.get']);
});

it('a failed import is reported and tried again at the next start', async () => {
  has({});
  answers['migrate.importFiles'] = () => { throw 'Could not copy 1.wav of m1'; };
  expect((await importIntoCore(50, began))?.error).toBe('Could not copy 1.wav of m1');
  expect(asked).not.toContain('settings.set');
});
