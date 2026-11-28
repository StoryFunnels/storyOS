import { Controller, Get, Inject, NotFoundException, Param, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { and, eq } from 'drizzle-orm';
import { AccessService } from '../access/access.service';
import { AuthGuard } from '../auth/auth.guard';
import { SessionOnly } from '../auth/token-scope.guard';
import type { AuthedRequest } from '../auth/auth.guard';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { databases, memberships, records } from '../db/schema';
import { notDeleted } from '../db/soft-delete';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class LocatedRecordResponseDto extends createZodDto(
  z.object({ workspace_id: z.uuid(), database_id: z.uuid(), record_id: z.uuid() }),
) {}

/**
 * Ticket #1394 — where does a record live, given only its id?
 *
 * Links in comment emails, record-changed emails and Slack messages are `<web>/r/<recordId>`: they carry no workspace and no database,
 * so the web app cannot open them without asking. This is that question, and it answers with the three ids the record's own page needs
 * and nothing else (no title, no number, no field).
 *
 * NO ORACLE. A malformed id, an id that matches nothing, a record in the trash, a record in a database that is gone, a workspace the
 * caller is not in, and a record the caller may not read all answer the identical 404 `Record not found`. Telling them apart would let
 * anyone holding a session probe which record ids exist. Access is decided by the same two calls every record route uses: an active
 * membership in the record's workspace, then `effectiveForRecord`. Nothing here decides access itself.
 *
 * Only a person's own session may ask. A token (personal, agent, OAuth) is minted for one workspace and may be bound to specific spaces
 * or databases; this route cannot know which workspace the record is in until it has found it, so it refuses them before it looks anything up
 * (`@SessionOnly`), rather than reimplement that boundary here. A session is how the browser opens a link.
 */
@ApiTags('records')
@ApiBearerAuth()
@Controller('records')
@UseGuards(AuthGuard)
export class RecordLocateController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
  ) {}

  @Get(':recordId/locate')
  @SessionOnly() // #1049: account-level, no :ws, so no workspace binding applies: a person's own session only. Refused before any lookup, so the answer never depends on the id.
  @ApiOperation({
    summary:
      'Find which workspace and database a record is in from its id alone, so a link that carries only the record id can be opened. Session only. 404 for an unknown id, a trashed record and a record you cannot read alike.',
  })
  @ApiOkResponse({ type: LocatedRecordResponseDto })
  async locate(@Req() req: AuthedRequest, @Param('recordId') recordId: string) {
    const notFound = () => new NotFoundException('Record not found');
    if (req.auth?.via !== 'session') throw notFound();
    if (!UUID_RE.test(recordId)) throw notFound();

    const row = await this.db
      .select({ id: records.id, databaseId: records.databaseId, workspaceId: databases.workspaceId, spaceId: databases.spaceId })
      .from(records)
      .innerJoin(databases, eq(databases.id, records.databaseId))
      .where(and(eq(records.id, recordId), notDeleted(records.deletedAt), notDeleted(databases.deletedAt)))
      .limit(1)
      .then((r) => r[0]);
    if (!row) throw notFound();

    const membership = await this.db.query.memberships.findFirst({
      where: and(eq(memberships.workspaceId, row.workspaceId), eq(memberships.userId, req.user.id), eq(memberships.status, 'active')),
    });
    if (!membership) throw notFound();

    const effective = await this.access.effectiveForRecord(membership, { id: row.id, databaseId: row.databaseId, spaceId: row.spaceId });
    if (!effective) throw notFound();

    return { workspace_id: row.workspaceId, database_id: row.databaseId, record_id: row.id };
  }
}
