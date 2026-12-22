import { createHash } from 'node:crypto';

/** Callers have already limited the collection to one owner and one store. */
export const evidenceHash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function orderedEvidence<T extends { id: string }>(items: Iterable<T>) {
  return Array.from(items).sort((a, b) => a.id.localeCompare(b.id));
}

/** Keep the approved material in place, append only evidence not already present. */
export function evidenceDelta<T>(current: T[], incoming: T[], identity: (item: T) => string) {
  const seen = new Set(current.map(identity));
  const additions: T[] = [];
  for (const row of incoming) {
    const id = identity(row);
    if (seen.has(id)) continue;
    seen.add(id);
    additions.push(row);
  }
  return additions;
}

type EvidenceState = {
  scope?: string;
  historical?: boolean;
  locked?: boolean;
  pending?: boolean;
};

/** One snapshot, one namespace per replacement and one destination per input.
 * A refused attempt does not consume the item for a later legitimate decision.
 */
export function evidenceBatch<T extends { id: string }>(
  items: T[],
  state: (item: T) => EvidenceState
) {
  const available = new Map(items.map((x) => [x.id, x]));
  return (id: string, target: string | undefined) => {
    const item = available.get(id);
    if (!item || !target) return;
    const { scope, historical, locked, pending } = state(item);
    if (historical || locked || pending || scope !== target) return;
    available.delete(id);
    return item;
  };
}
