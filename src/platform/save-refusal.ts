/**
 * What the app says when the core refuses to save a change a person made: one
 * sentence, the core's own, until it is dismissed or saving works again. Not
 * for what the app saves by itself (migration, last update check). An entry in
 * Network activity counts when a request had to wait for it (`sayRefused`).
 */
let shown: string | null = null;
let refusals = 0;
const watchers = new Set<() => void>();

function show(text: string | null): void {
  if (text === shown) return;
  shown = text;
  watchers.forEach((changed) => changed());
}

/** Say it in the app's one place for this, whatever screen is open. */
export function sayRefused(err: unknown): void {
  refusals += 1;
  show(err instanceof Error ? err.message : String(err));
}

export const saveRefusal = (): string | null => shown;
export const dismissSaveRefusal = (): void => show(null);
export function watchSaveRefusal(changed: () => void): () => void {
  watchers.add(changed);
  return () => watchers.delete(changed);
}

/** Wait for a person's own save: true when it was saved, false when it was refused (and said). */
export async function ownSave(save: Promise<unknown>): Promise<boolean> {
  const before = refusals;
  try {
    await save;
  } catch (err) {
    sayRefused(err);
    return false;
  }
  // A save that began before the refusal does not tell that saving works again.
  if (before === refusals) show(null);
  return true;
}
