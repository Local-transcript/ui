#!/usr/bin/env node
// Prints a Tauri config whose bundle.externalBin is the union of the given
// configs' lists. Tauri merges several --config files with arrays replaced,
// so passing the engine and the core configs alone drops the engine sidecar.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function sidecarsConfig(configs) {
  const bins = [];
  for (const c of configs) for (const b of c.bundle?.externalBin ?? []) if (!bins.includes(b)) bins.push(b);
  return { bundle: { externalBin: bins } };
}

// pathToFileURL: a plain `file://${argv[1]}` never matches on Windows (D:\…).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const configs = process.argv.slice(2).map((f) => JSON.parse(readFileSync(f, 'utf8')));
  process.stdout.write(JSON.stringify(sidecarsConfig(configs), null, 2) + '\n');
}
