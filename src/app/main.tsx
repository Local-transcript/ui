import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { AppProvider } from './store';
import { loadNativeSettings } from '../platform/native-settings';
import { detectCore } from '../platform/core';
import { importIntoCore } from '../features/migration/import-into-core';
import { loadAppearance } from './theme';
import { applyFirstLook, loadAndApplyLook } from './look';
import '@fontsource/archivo-black/400.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/700.css';
import '@fontsource/jetbrains-mono/800.css';
import './styles.css';

const within = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<undefined>((r) => setTimeout(r, ms))]);

applyFirstLook();

// local-transcript-core does the work (the shell starts it when needed, ≤5 s).
// Then the one-time import of the old app's data, then settings (they live
// in the core), all before the first render so prefs read the right values.
let coreAvailable = false;
const settingsReady = within(detectCore(), 7000)
  .then((available) => { coreAvailable = available === true; })
  .then(() => importIntoCore())
  .then((report) => {
    if (report && (report.files || report.meetings || report.error)) console.info('[core import]', report);
  })
  .catch((err) => console.warn('[core import] failed:', err))
  .then(() => within(loadNativeSettings(), 2000));

void settingsReady.then(() => {
  return loadAndApplyLook(loadAppearance(), coreAvailable);
}).then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <AppProvider>
        <App />
      </AppProvider>
    </React.StrictMode>,
  );
});
