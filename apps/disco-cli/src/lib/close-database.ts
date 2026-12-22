import type { createDatabaseAsync } from '@disco/core/db';

// Drizzle exposes the underlying driver at runtime but its shared database type
// omits $client. Only use this for one-off handles opened by the current command.
export async function closeCommandDatabase(db: Awaited<ReturnType<typeof createDatabaseAsync>>) {
  type Driver = { close(): void } | { end(): Promise<void> };
  const client = (db as { $client?: Driver }).$client;
  if (!client) return;
  if ('end' in client) await client.end();
  else client.close();
}
