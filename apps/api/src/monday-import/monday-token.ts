import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { connections } from '../db/schema';
import type { ConnectionsService } from '../connections/connections.service';
import type { MondayAuth } from '../connections/providers/monday';

/**
 * Ticket #1506 - the ONE place the monday.com token is read. It is opened from the sealed connection for the duration of a request and handed
 * to the API client; it is never put in a return value, a report, a log line or the run state. The workspace's most recent ACTIVE monday.com
 * connection is the one used (a person who replaced the token on the connection page has replaced it for the next run too).
 */
export async function connectionTokenFor(db: Db, connectionsService: ConnectionsService, workspaceId: string): Promise<string | null> {
  const row = await db.query.connections.findFirst({
    where: and(eq(connections.workspaceId, workspaceId), eq(connections.provider, 'monday'), eq(connections.status, 'active')),
    orderBy: [desc(connections.createdAt)],
    columns: { id: true },
  });
  if (!row) return null;
  const { auth } = await connectionsService.getDecryptedAuth(workspaceId, row.id);
  const key = (auth as Partial<MondayAuth> | null)?.api_key;
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}
