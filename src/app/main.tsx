import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { AppProvider } from './store';
import { loadNativeSettings, openNativeSettings } from '../platform/native-settings';
import { NoAnswer, detectCore, within } from '../platform/core';
import { importIntoCore } from '../features/migration/import-into-core';
import { loadAppearance } from './theme';
import { applyFirstLook, loadAndApplyLook } from './look';
import { StartScreen, type StartStep } from './screens/StartScreen';
import '@fontsource/archivo-black/400.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/700.css';
import '@fontsource/jetbrains-mono/800.css';
import './styles.css';

/**
 * The start. local-transcript-core does the work and keeps the settings, and
 * the shell starts it when needed. After an update that can take 30 s, so the
 * app waits 40 s, with a start screen after 2 s. Then: the one-time import of
 * the old app's data, the settings (they live in the core), the look, and only
 * now the app, so nothing is shown or saved from standard values. Without an
 * answer it says so; it never opens without its core. In a browser, or a shell
 * that has no core at all, it opens at once.
 */
const CORE_MS = 40_000;
const QUIET_MS = 2_000;

const root = ReactDOM.createRoot(document.getElementById('root')!);
let step: StartStep = { name: 'waiting' };
let quiet = true;
/** The newest try: an older one may still open the app, but no longer say that it failed. */
let tries = 0;
/** The core answered: the import and what comes after it run once at a time. */
let opening = false;

function show(next: StartStep): void {
  step = next;
  if (next.name === 'failed') quiet = false;
  root.render(<StartScreen step={quiet ? null : step} onAgain={start} />);
}

const failed = (err: unknown): void =>
  show({ name: 'failed', reason: err instanceof NoAnswer ? null : err instanceof Error ? err.message : String(err) });

async function open(core: boolean): Promise<void> {
  if (opening) return;
  opening = true;
  show({ name: 'waiting' });
  try {
    const report = await importIntoCore(CORE_MS, () => show({ name: 'importing' }));
    if (report && (report.files || report.meetings || report.error)) console.info('[core import]', report);
    if (core) await openNativeSettings(CORE_MS);
    else await Promise.race([loadNativeSettings(), new Promise((r) => setTimeout(r, 2000))]);
  } catch (err) {
    opening = false;
    return failed(err);
  }
  await loadAndApplyLook(loadAppearance(), core);
  clearTimeout(notQuiet);
  root.render(
    <React.StrictMode>
      <AppProvider>
        <App />
      </AppProvider>
    </React.StrictMode>,
  );
}

/** The shell gives up after 30 s; the core it started may still come. An error long before that is final. */
async function ask(until: number): Promise<boolean> {
  for (;;) {
    const at = Date.now();
    try {
      return await detectCore();
    } catch (err) {
      if (Date.now() - at < 10_000 || Date.now() > until) throw err;
    }
  }
}

function start(): void {
  const mine = ++tries;
  show({ name: 'waiting' });
  const asked = ask(Date.now() + CORE_MS);
  void asked.then(open, () => undefined); // also after "Try again" was offered
  void within(CORE_MS, asked).catch((err) => {
    if (mine === tries && !opening) failed(err);
  });
}

applyFirstLook();
const notQuiet = setTimeout(() => {
  quiet = false;
  show(step);
}, QUIET_MS);
start();
