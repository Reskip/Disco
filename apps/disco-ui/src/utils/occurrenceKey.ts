// Some histories predate stable IDs. Disambiguate only equal identities
// within this rendering, so inserting unrelated rows keeps existing keys.
export function occurrenceKey() {
  const counts = new Map<string, number>();
  return (id: string) => {
    const count = counts.get(id) ?? 0;
    counts.set(id, count + 1);
    return `${id}:${count}`;
  };
}
