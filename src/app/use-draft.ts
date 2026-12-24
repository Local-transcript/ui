import { useState } from 'react';

/**
 * What a settings form holds. When other saved values arrive (they load after
 * the first render, or an unreadable file can be read again), the form shows
 * them and keeps what was typed: `merge(shown before, typed, saved now)`.
 */
export function useDraft<T>(saved: T, merge: (shown: T, typed: T, saved: T) => T): [T, (next: T | ((typed: T) => T)) => void] {
  const [shown, setShown] = useState(saved);
  const [typed, setTyped] = useState(saved);
  if (shown !== saved) {
    setShown(saved);
    setTyped((now) => merge(shown, now, saved));
  }
  return [typed, setTyped];
}
