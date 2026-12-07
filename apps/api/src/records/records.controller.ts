import { HoldsAgentDeletes } from '../action-gates/agent-delete-route';
import { BRANCH_LANES, branchNameFor } from '../integrations/git-refs';
import type { BranchLane } from '../integrations/git-refs';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
  HttpCode,
} from '@nestjs/common';
import { ServerTimingInterceptor } from '../common/server-timing';
import { ResourceScopable } from '../access/resource-scope';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  batchRecordIdsSchema,
  batchUpdateRecordsSchema,
  batchUpdateUndoSchema,
  bulkRecordJobSchema,
  createRecordResponseSchema,
  createRecordSchema,
  createRecordsBatchSchema,
  moveRecordSchema,
  queryRecordsResponseSchema,
  queryRecordsSchema,
  recordResponseSchema,
  updateRecordSchema,
  upsertRecordSchema,
  aggregateRecordsSchema,
  groupedAggregateRecordsSchema,
} from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { RequiresScope } from '../auth/token-scope.guard';
import { WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { DatabasesService } from '../databases/databases.service';
import { RecordsService } from './records.service';
import { BulkRecordJobsService } from './bulk-record-jobs.service';
import { ViewCreateContextService } from './view-create-context.service';

class CreateRecordDto extends createZodDto(createRecordSchema) {}
class CreateRecordResponseDto extends createZodDto(createRecordResponseSchema) {}
class CreateRecordsBatchDto extends createZodDto(createRecordsBatchSchema) {}
class UpdateRecordDto extends createZodDto(updateRecordSchema) {}
class UpsertRecordDto extends createZodDto(upsertRecordSchema) {}
class BatchUpdateRecordsDto extends createZodDto(batchUpdateRecordsSchema) {}
class BatchRecordIdsDto extends createZodDto(batchRecordIdsSchema) {}
class BatchUpdateUndoDto extends createZodDto(batchUpdateUndoSchema) {}
class BulkRecordJobDto extends createZodDto(bulkRecordJobSchema) {}
class QueryRecordsDto extends createZodDto(queryRecordsSchema) {}
// #925 — response shapes, so the SDK and MCP callers see the record (including the AI in-flight marker) as a typed body.
class RecordResponseDto extends createZodDto(recordResponseSchema) {}
class QueryRecordsResponseDto extends createZodDto(queryRecordsResponseSchema) {}
class AggregateRecordsDto extends createZodDto(aggregateRecordsSchema) {}
class GroupedAggregateRecordsDto extends createZodDto(groupedAggregateRecordsSchema) {}
class MoveRecordDto extends createZodDto(moveRecordSchema) {}

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
  q: z.string().optional(),
});
class ListRecordsQueryDto extends createZodDto(listQuerySchema) {}

@ApiTags('records')
@ApiBearerAuth()
@Controller('workspaces/:ws/databases/:db/records')
@ResourceScopable()
@UseGuards(AuthGuard, WorkspaceAccessGuard)
export class RecordsController {
  constructor(
    private readonly recordsService: RecordsService,
    private readonly databases: DatabasesService,
    private readonly bulkJobs: BulkRecordJobsService,
    private readonly viewCreate: ViewCreateContextService,
  ) {}

  /** Access-checked (ADR-0007): 404 without a grant, 403 below min. */
  private async assertDb(
    req: WorkspaceRequest,
    databaseId: string,
    min: 'viewer' | 'commenter' | 'contributor' | 'editor' | 'creator' = 'viewer',
  ) {
    await this.databases.assertAccess(req.membership, databaseId, min);
  }

  @Get()
  @ApiOperation({ summary: 'List records (manual order, optional q= title search, cursor)' })
  async list(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Query() query: ListRecordsQueryDto,
  ) {
    await this.assertDb(req, databaseId);
    return this.recordsService.list(databaseId, query, req.membership);
  }

  @Post()
  @ApiOperation({
    summary:
      'Create a record ({values} keyed by field api_name). Optional view_id: the view it is created from; the values that view\'s filter requires are filled in under yours and the response carries view_match',
  })
  @ApiCreatedResponse({ type: CreateRecordResponseDto })
  async create(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: CreateRecordDto,
  ) {
    await this.assertDb(req, databaseId, 'contributor');
    // ticket #1333 — a create made from a view lands inside it. Resolved for THIS caller (an unreadable view is simply no context), the
    // view's required values go UNDER what the request supplied, and after the write the real evaluator says whether it matched.
    const view = body.view_id ? await this.viewCreate.resolve(req.membership, databaseId, body.view_id) : undefined;
    const values = view
      ? { ...(await this.viewCreate.defaults(view, req.membership.workspaceId, body.values, req.membership)), ...body.values }
      : body.values;
    const created = await this.recordsService.create(
      req.membership.workspaceId,
      databaseId,
      values,
      req.user.id,
      0,
      req.auth?.source ?? 'human',
      req.auth?.agentId,
      req.auth?.agentName,
      req.membership, // #1070 — link targets are access-checked
    );
    const viewMatch = view ? await this.viewCreate.match(view, created.id, req.membership) : undefined;
    const narrowed = await this.recordsService.narrowTitlesDeep(req.membership, created);
    return viewMatch ? { ...narrowed, view_match: viewMatch } : narrowed;
  }

  @Post('upsert')
  // Always 200, not Nest's default 201 — the response body's `created` flag
  // is the actual signal, and a fixed decorator cannot vary the code by
  // which branch (create or update) this particular call took.
  @HttpCode(200)
  @ApiOperation({
    summary: '#230: match-or-create on a unique key. key_field must be a field marked unique (#229); values[key_field] is the match value.',
  })
  async upsert(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: UpsertRecordDto,
  ) {
    await this.assertDb(req, databaseId, 'contributor');
    return this.recordsService.narrowTitlesDeep(
      req.membership,
      await this.recordsService.upsert(
      req.membership.workspaceId,
      databaseId,
      body.key_field,
      body.values,
      req.user.id,
      req.auth?.source ?? 'human',
      req.auth?.agentId,
      req.auth?.agentName,
      'update',
      req.membership, // #1070
      ),
    );
  }

  @RequiresScope('read')
  @UseInterceptors(ServerTimingInterceptor) // #1010 — Server-Timing: database time + statement count, timings only
  @Post('query')
  @ApiOperation({ summary: 'Query records: filter AST + sorts + q + keyset cursor (the workhorse)' })
  @ApiCreatedResponse({ type: QueryRecordsResponseDto })
  async query(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: QueryRecordsDto,
  ) {
    await this.assertDb(req, databaseId);
    return this.recordsService.query(databaseId, body, req.user.id, req.membership);
  }

  /**
   * #404 — one number, computed in SQL.
   *
   * Sibling of `query` rather than a flag on it, because the two return
   * different SHAPES and a caller wanting a count should not have to ask for
   * rows and ignore them. Viewer access, same as reading: a count reveals
   * nothing a query would not.
   */
  // #1261 — a read that POSTs (like `query`): without this the guard's method default made a READ token's count a 403.
  @RequiresScope('read')
  @Post('aggregate')
  // A read, not a creation. Nest defaults POST to 201, which would tell every
  // client that a count made something.
  @HttpCode(200)
  @ApiOperation({ summary: 'Count or aggregate records server-side (same filter AST as /query)' })
  async aggregate(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: AggregateRecordsDto,
  ) {
    await this.assertDb(req, databaseId);
    return this.recordsService.aggregate(databaseId, body, req.user.id, req.membership);
  }

  /**
   * #750 — same shape decision as `aggregate` above: a sibling endpoint, not
   * a flag on `aggregate`, because a grouped result is a different SHAPE
   * (`groups: [...]` instead of `value`) and a caller wanting one total
   * should not parse an array to find it.
   */
  @RequiresScope('read') // #1261, as `aggregate` above
  @Post('aggregate/grouped')
  @HttpCode(200)
  @ApiOperation({ summary: "One aggregate value per group — a board/dashboard column's true total, in one query" })
  async aggregateGrouped(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: GroupedAggregateRecordsDto,
  ) {
    await this.assertDb(req, databaseId);
    return this.recordsService.groupedAggregate(databaseId, body, req.user.id, req.membership);
  }

  @Post('batch')
  @ApiOperation({ summary: 'Create up to 100 records atomically' })
  async createBatch(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: CreateRecordsBatchDto,
  ) {
    await this.assertDb(req, databaseId, 'contributor');
    const created = await this.recordsService.createBatch(
      req.membership.workspaceId,
      databaseId,
      body.records.map((r) => r.values),
      req.user.id,
      0,
      { source: req.auth?.source ?? 'human', agentId: req.auth?.agentId, agentName: req.auth?.agentName, membership: req.membership }, // #1070, #1104
    );
    return { data: await this.recordsService.narrowTitlesDeep(req.membership, created) };
  }

  @Patch('batch')
  @ApiOperation({ summary: 'Apply one values patch to up to 5000 records (partial failures reported)' })
  async batchUpdate(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: BatchUpdateRecordsDto,
  ) {
    await this.assertDb(req, databaseId, 'contributor');
    return this.recordsService.batchUpdate(
      req.membership.workspaceId,
      databaseId,
      body.record_ids,
      body.values,
      req.user.id,
      req.auth?.source ?? 'human',
      req.membership, // #1070
      req.auth?.agentId, // #1104
      req.auth?.agentName,
    );
  }

  @Post('batch-update-undo')
  @ApiOperation({
    summary: "#653 — undo a batch update using the `restorable` list its response reported",
  })
  async batchUpdateUndo(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: BatchUpdateUndoDto,
  ) {
    await this.assertDb(req, databaseId, 'contributor');
    return this.recordsService.undoBatchUpdate(
      req.membership.workspaceId,
      databaseId,
      body.restorable,
      req.user.id,
      req.auth?.source ?? 'human',
      req.auth?.agentId, // #1104
      req.auth?.agentName,
    );
  }

  /**
   * #694 — for a selection above batch/batch-delete's synchronous 5000-row
   * cap. Runs as a durable, chunked, resumable job instead of one request;
   * poll GET .../batch-jobs/:id for progress. The synchronous endpoints
   * above are unaffected and remain the right choice under the cap.
   */
  @Post('batch-jobs')
  @ApiOperation({ summary: '#694 — enqueue a durable bulk update/delete job (poll via GET .../batch-jobs/:id)' })
  async enqueueBulkJob(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: BulkRecordJobDto,
  ) {
    await this.assertDb(req, databaseId, body.op === 'delete' ? 'editor' : 'contributor');
    // #1104 — the worker writes later with no agent identity, so a gated agent could drain its gate through a job: refuse here.
    if (body.op === 'update') {
      await this.recordsService.refuseIfAgentGated(
        req.membership.workspaceId,
        databaseId,
        'update',
        req.auth?.source ?? 'human',
        req.auth?.agentId,
        'A bulk update job',
      );
    }
    // ticket #1352 — the worker writes later and every record it refuses would come back as one failure line inside a job that "succeeded":
    // an agent credential changing an agent's settings is refused here, the way the same patch is refused as a PATCH.
    if (body.op === 'update' && body.values) {
      const refusal = await this.recordsService.agentUpdateRefusal(databaseId, Object.keys(body.values), req.auth?.source ?? 'human');
      if (refusal) throw new ForbiddenException(refusal);
    }
    // ticket #1389 — the same reason, for a person: an agent record the caller does not manage is refused here, not one failure line later.
    // ticket #1401 — and a trigger bound to such an agent (update), and an agent or bound trigger in a delete job.
    const refused = await this.recordsService.agentRecordsActorMayNotManage(req.membership.workspaceId, databaseId, body.record_ids, req.user.id);
    if (refused.length > 0) {
      throw new ForbiddenException(body.op === 'delete' ? await this.recordsService.agentManagerOnlyMessage(databaseId, 'remove') : await this.recordsService.agentManagerOnlyMessage(databaseId));
    }
    // #1070 — the worker writes later, without the caller; check link targets now.
    if (body.op === 'update' && body.values) {
      await this.recordsService.assertLinkTargetsReadable(req.membership, databaseId, body.values);
    }
    return this.bulkJobs.enqueue(
      req.membership.workspaceId,
      databaseId,
      body.op,
      body.record_ids,
      body.values,
      req.user.id,
      req.auth?.source ?? 'human',
    );
  }

  @Get('batch-jobs/:id')
  @ApiOperation({ summary: "#694 — poll a bulk record job's status and progress" })
  async getBulkJob(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Param('id') id: string,
  ) {
    await this.assertDb(req, databaseId);
    return this.bulkJobs.get(req.membership.workspaceId, id, databaseId);
  }

  @HoldsAgentDeletes('record')
  @Post('batch-delete')
  @ApiOperation({ summary: 'Soft-delete up to 5000 records' })
  async batchDelete(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: BatchRecordIdsDto,
  ) {
    await this.assertDb(req, databaseId, 'editor');
    return this.recordsService.batchDelete(
      req.membership.workspaceId,
      databaseId,
      body.record_ids,
      req.user.id,
      req.auth?.source ?? 'human',
    );
  }

  @Post('batch-restore')
  @ApiOperation({ summary: 'Restore up to 5000 records from trash' })
  async batchRestore(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Body() body: BatchRecordIdsDto,
  ) {
    await this.assertDb(req, databaseId, 'editor');
    return this.recordsService.batchRestore(
      req.membership.workspaceId,
      databaseId,
      body.record_ids,
      req.user.id,
      req.auth?.source ?? 'human',
    );
  }

  @Get('trash')
  @ApiOperation({ summary: 'Soft-deleted records (30-day retention)' })
  async trash(@Req() req: WorkspaceRequest, @Param('db') databaseId: string) {
    await this.assertDb(req, databaseId, 'editor');
    return { data: await this.recordsService.narrowTitlesDeep(req.membership, await this.recordsService.listTrash(databaseId)) };
  }

  @Get('by-number/:number')
  @ApiOperation({ summary: 'Resolve a record by its public per-database number (MN-087)' })
  async getByNumber(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Param('number') number: string,
  ) {
    await this.assertDb(req, databaseId);
    const n = Number.parseInt(number, 10);
    if (!Number.isInteger(n)) throw new NotFoundException('Record not found');
    return this.recordsService.getByNumber(databaseId, n, req.membership);
  }

  @Get(':rec')
  @ApiOperation({ summary: 'Single record, values keyed by api_name' })
  @ApiOkResponse({ type: RecordResponseDto })
  async get(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Param('rec') recordId: string,
  ) {
    await this.recordsService.assertRecordAccess(req.membership, databaseId, recordId, 'viewer');
    return this.recordsService.get(databaseId, recordId, req.membership);
  }

  @Get(':rec/branch-name')
  @ApiOperation({
    summary:
      'The git branch name for this record, derived (never stored): [lane/]<number>-<title-slug> (ticket #1219)',
  })
  @ApiQuery({ name: 'lane', required: false, enum: BRANCH_LANES })
  async branchName(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Param('rec') recordId: string,
    @Query('lane') lane?: string,
  ) {
    if (lane !== undefined && !(BRANCH_LANES as readonly string[]).includes(lane)) {
      throw new BadRequestException(`lane must be one of: ${BRANCH_LANES.join(', ')}`);
    }
    await this.recordsService.assertRecordAccess(req.membership, databaseId, recordId, 'viewer');
    const record = await this.recordsService.get(databaseId, recordId, req.membership);
    if (record.number == null) {
      throw new BadRequestException('This database has no record numbers, so there is no branch name to derive');
    }
    return {
      record_id: record.id,
      number: record.number,
      branch_name: branchNameFor({ number: record.number, title: record.title ?? '', lane: lane as BranchLane | undefined }),
    };
  }

  @Patch(':rec')
  @ApiOperation({ summary: 'Merge-update values (null clears a field)' })
  async update(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Param('rec') recordId: string,
    @Body() body: UpdateRecordDto,
  ) {
    await this.recordsService.assertRecordAccess(req.membership, databaseId, recordId, 'contributor');
    const updated = await this.recordsService.update(
      req.membership.workspaceId,
      databaseId,
      recordId,
      body.values,
      req.user.id,
      0,
      /*
       * #390 derived this inline from `auth.via`: token means MCP, session means
       * a person at a keyboard. Correct, but it could only ever say those two
       * things — and Tyron mints an ordinary PAT, so an AGENT write was
       * indistinguishable from a curl script's. #357 needs both "a person did
       * this" and "an agent generated it" to be recoverable.
       *
       * The derivation now lives in the auth guard, off the token ROW, so every
       * write site reads one answer instead of re-deriving a partial one. A
       * header would have been forgeable; provenance that can be claimed by its
       * holder is not provenance.
       *
       * Still deliberately imprecise in one direction, and still worth stating:
       * a PAT used by someone's own curl script lands as `mcp`. Both are "a
       * program wrote this, not a person typing", whereas pretending a scripted
       * write was human would be a lie in the direction that matters.
       */
      req.auth?.source ?? 'human',
      req.auth?.agentId,
      req.auth?.agentName,
      req.membership, // #1070
    );
    // #884 — the writer may be a guest: serve them their own narrowed title, not the stored full one.
    return this.recordsService.narrowTitlesDeep(req.membership, updated);
  }

  @HoldsAgentDeletes('record')
  @Delete(':rec')
  @ApiOperation({ summary: 'Soft delete (restorable for 30 days)' })
  async remove(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Param('rec') recordId: string,
  ) {
    await this.recordsService.assertRecordAccess(req.membership, databaseId, recordId, 'editor');
    return this.recordsService.softDelete(
      req.membership.workspaceId,
      databaseId,
      recordId,
      req.user.id,
      0,
      req.auth?.source ?? 'human',
    );
  }

  @Post(':rec/duplicate')
  @ApiOperation({ summary: 'Duplicate: clone values + description + single/m2m links (not owned collections)' })
  async duplicate(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Param('rec') recordId: string,
  ) {
    await this.assertDb(req, databaseId, 'creator');
    return this.recordsService.narrowTitlesDeep(
      req.membership,
      await this.recordsService.duplicate(
      req.membership.workspaceId,
      databaseId,
      recordId,
      req.user.id,
      req.auth?.source ?? 'human',
      req.auth?.agentId, // #1104
      req.membership, // #1334
      ),
    );
  }

  @Post(':rec/watch')
  @ApiOperation({ summary: 'Watch this record — get notified (inbox/email) on any change (#236)' })
  async watch(@Req() req: WorkspaceRequest, @Param('db') databaseId: string, @Param('rec') recordId: string) {
    await this.assertDb(req, databaseId); // if you can see it, you can watch it
    await this.recordsService.assertRecordInDatabase(databaseId, recordId);
    return this.recordsService.watch(req.membership.workspaceId, recordId, req.user.id);
  }

  @Delete(':rec/watch')
  @ApiOperation({ summary: 'Stop watching this record (#236)' })
  async unwatch(@Req() req: WorkspaceRequest, @Param('db') databaseId: string, @Param('rec') recordId: string) {
    await this.assertDb(req, databaseId);
    await this.recordsService.assertRecordInDatabase(databaseId, recordId);
    return this.recordsService.unwatch(recordId, req.user.id);
  }

  @Get(':rec/watchers')
  @ApiOperation({ summary: "List this record's watchers + whether I watch it (#236)" })
  async watchers(@Req() req: WorkspaceRequest, @Param('db') databaseId: string, @Param('rec') recordId: string) {
    await this.assertDb(req, databaseId);
    await this.recordsService.assertRecordInDatabase(databaseId, recordId);
    return this.recordsService.listWatchers(recordId, req.user.id);
  }

  @Post(':rec/move')
  @ApiOperation({ summary: 'Atomic move: fractional reposition + optional value patch (kanban drop)' })
  async move(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Param('rec') recordId: string,
    @Body() body: MoveRecordDto,
  ) {
    await this.assertDb(req, databaseId, 'contributor');
    return this.recordsService.narrowTitlesDeep(
      req.membership,
      await this.recordsService.move(
      req.membership.workspaceId,
      databaseId,
      recordId,
      body,
      req.user.id,
      req.auth?.source ?? 'human',
      req.membership, // #1070
      req.auth?.agentId, // #1104
      req.auth?.agentName,
      ),
    );
  }

  @Post(':rec/restore')
  @ApiOperation({ summary: 'Restore from trash' })
  async restore(
    @Req() req: WorkspaceRequest,
    @Param('db') databaseId: string,
    @Param('rec') recordId: string,
  ) {
    await this.assertDb(req, databaseId, 'editor');
    return this.recordsService.narrowTitlesDeep(
      req.membership,
      await this.recordsService.restore(
      req.membership.workspaceId,
      databaseId,
      recordId,
      req.user.id,
      req.auth?.source ?? 'human',
      ),
    );
  }
}
