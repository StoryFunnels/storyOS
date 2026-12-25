import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { connections } from '../db/schema';
import type { ConnectionsService } from '../connections/connections.service';
import type { TrelloAuth } from '../connections/providers/trello';

/**
 * Ticket #1490 - the ONE place the Trello key and token are read. They are opened from the sealed connection for the duration of a run and
 * handed to the API client; they are never put in a return value, a report, a log line or the run state. The workspace's most recent ACTIVE
 * Trello connection is the one used, and its id is returned so the run can delete exactly that connection when it ends.
 */
export async function connectionFor(db: Db, connectionsService: ConnectionsService, workspaceId: string): Promise<{ id: string; auth: TrelloAuth } | null> {
  const row = await db.query.connections.findFirst({
    where: and(eq(connections.workspaceId, workspaceId), eq(connections.provider, 'trello'), eq(connections.status, 'active')),
    orderBy: [desc(connections.createdAt)],
    columns: { id: true },
  });
  if (!row) return null;
  const { auth } = await connectionsService.getDecryptedAuth(workspaceId, row.id);
  const a = auth as Partial<TrelloAuth> | null;
  const api_key = typeof a?.api_key === 'string' ? a.api_key.trim() : '';
  const token = typeof a?.token === 'string' ? a.token.trim() : '';
  return api_key && token ? { id: row.id, auth: { api_key, token } } : null;
}
