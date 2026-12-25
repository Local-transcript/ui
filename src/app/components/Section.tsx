/**
 * Collapsible ribbon card. Which sections are collapsed is one shared,
 * persisted set (pref `collapsed-sections`), so collapsing the agenda once
 * keeps it collapsed on every meeting, and Collapse all / Expand all reach
 * every open section at once.
 */
import { useSyncExternalStore } from 'react';
import type React from 'react';
import { getPref, setPref } from '../../platform/prefs';

const PREF = 'collapsed-sections';
const listeners = new Set<() => void>();
let collapsed: ReadonlySet<string> | null = null;
/** Opened or closed here and not saved yet, by id: kept over what is saved. */
const changes = new Map<string, boolean>();

function read(): Set<string> {
  let ids: unknown;
  try {
    ids = JSON.parse(getPref(PREF) ?? '[]');
  } catch {
    // nothing usable saved
  }
  const set = new Set(Array.isArray(ids) ? ids.filter((v): v is string => typeof v === 'string') : []);
  for (const [id, open] of changes) {
    if (open) set.delete(id);
    else set.add(id);
  }
  return set;
}

function load(): ReadonlySet<string> {
  return (collapsed ??= read());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Open or close sections by id. */
export function setSectionsOpen(ids: string[], open: boolean): void {
  for (const id of ids) changes.set(id, open);
  void setPref(PREF, () => {
    const next = read();
    for (const id of ids) next[open ? 'delete' : 'add'](id);
    collapsed = next;
    return JSON.stringify([...next]);
  }).then((saved) => {
    if (saved) for (const id of ids) if (changes.get(id) === open) changes.delete(id);
  });
  listeners.forEach((l) => l());
}

/** Collapsed section ids (re-renders on change). */
export function useCollapsedSections(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, load, load);
}

/** Forget the cached set (tests). */
export function resetSectionsCache(): void {
  collapsed = null;
  changes.clear();
}

export function Section({
  id,
  title,
  label,
  badge,
  peek,
  actions,
  className,
  children,
}: {
  /** Stable id: persisted collapse state and the `sec-<id>` anchor. */
  id: string;
  title: string;
  /** Accessible region name (defaults to the title). */
  label?: string;
  badge?: React.ReactNode;
  /** One line shown in the title bar while collapsed (e.g. the TL;DR). */
  peek?: string;
  /** Buttons in the title bar (e.g. Copy), visible open or collapsed. */
  actions?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const open = !useCollapsedSections().has(id);
  const bodyId = `sec-${id}-body`;
  return (
    <section id={`sec-${id}`} className={`card collapsible${className ? ` ${className}` : ''}`} aria-label={label ?? title}>
      <div className="model-title">
        <button
          type="button"
          className="collapse-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          title={open ? `Collapse ${title.toLowerCase()}` : `Expand ${title.toLowerCase()}`}
          onClick={() => setSectionsOpen([id], !open)}
        >
          <span className="collapse-mark" aria-hidden="true">{open ? '▾' : '▸'}</span>
          <strong>{title}</strong>
        </button>
        {badge}
        {!open && peek && <span className="collapse-peek">{peek}</span>}
        {actions && <span className="collapse-actions">{actions}</span>}
      </div>
      <div id={bodyId} className="collapse-body" hidden={!open}>
        {children}
      </div>
    </section>
  );
}
