import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sidecarsConfig } from './sidecars-config.mjs';

/** Tauri's --config merge: objects merge, everything else (arrays too) is replaced. */
function merge(a, b) {
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) || Array.isArray(b)) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in a ? merge(a[k], v) : v;
  return out;
}

const read = (f) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));

describe('release sidecars', () => {
  it('the release build bundles the engine and the core', () => {
    const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
    const build = workflow.slice(workflow.indexOf('npm run tauri:build'), workflow.indexOf('- name: Collect installers'));
    const files = [...build.matchAll(/--config (src-tauri\/tauri\.[a-z]+\.conf\.json)/g)].map((m) => m[1]);
    const generated = sidecarsConfig([read('src-tauri/tauri.engine.conf.json'), read('src-tauri/tauri.core.conf.json')]);
    let config = read('src-tauri/tauri.conf.json');
    for (const f of files) config = merge(config, f.endsWith('sidecars.conf.json') ? generated : read(f));
    expect(config.bundle.externalBin).toEqual(expect.arrayContaining(['binaries/lt-whisper', 'binaries/ltcd', 'binaries/ltc']));
    expect(config.bundle.resources).toBeTruthy();
  });
});
