/**
 * Which part of a settings form a person changed. A form can show an old copy
 * (or nothing) of what is saved; only what was typed may replace it.
 */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A group of choices inside a form (what a summary contains): each of them counts on its own. */
const isGroup = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function editedValue(shown: unknown, typed: unknown, saved: unknown): unknown {
  if (!isGroup(shown) || !isGroup(typed) || !isGroup(saved)) return typed;
  return { ...saved, ...Object.fromEntries(Object.entries(typed).filter(([k, v]) => !same(shown[k], v))) };
}

/** The fields of a form that say which account it is about. */
export interface AccountFields<T> {
  /** The kind of server, when the form has a choice. */
  kind?: keyof T;
  address: keyof T;
  login: (keyof T)[];
  /** What else only makes sense together with this account. */
  with?: (keyof T)[];
}

/**
 * `saved` with the fields that differ between `shown` (what the form started
 * from) and `typed`. A login never goes to a server it was not meant for: when
 * the typed account is another one than the saved one, all of its fields are
 * taken as typed.
 */
export function withEdits<T extends object>(shown: T, typed: T, saved: T, account: AccountFields<T>): T {
  const { kind, address, login } = account;
  const edited = ([...new Set([...Object.keys(shown), ...Object.keys(typed)])] as (keyof T)[]).filter((k) => !same(shown[k], typed[k]));
  if (edited.length === 0) return saved;
  const touched = edited.includes(address) || (Boolean(typed[address]) && login.some((k) => edited.includes(k)));
  const other = (kind !== undefined && edited.includes(kind)) || (touched && !same(typed[address], saved[address]));
  const next = { ...saved };
  for (const k of other ? [...edited, address, ...login, ...(account.with ?? [])] : edited) next[k] = editedValue(shown[k], typed[k], saved[k]) as T[typeof k];
  return next;
}
