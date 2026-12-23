import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiAcceptedResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AuthGuard } from '../auth/auth.guard';
import { NoRunCredential } from '../auth/token-scope.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { carriesCredential, CREDENTIAL_REFUSAL } from './credential-guard';
import { ImportsService, MAX_INVITES, MAX_ITEMS } from './imports.service';

const sourceKey = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const optionValue = z.union([z.string().max(200), z.number(), z.boolean()]);

/** `.strict()` on every body: an unknown field (a stray `api_key` above all) is a 400, never silently dropped. */
const previewSchema = z
  .object({
    source: sourceKey,
    items: z.array(z.string().min(1).max(200)).max(MAX_ITEMS).optional(),
    options: z.record(z.string().max(60), optionValue).optional(),
  })
  .strict();
const startSchema = z
  .object({
    preview_id: z.string().min(1).max(8000),
    source: sourceKey.optional(),
    invite_people: z.array(z.string().max(120)).max(MAX_INVITES).optional(),
  })
  .strict();

class PreviewDto extends createZodDto(previewSchema) {}
class StartDto extends createZodDto(startSchema) {}

const RUN_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
function runId(value: string): string {
  if (!RUN_ID.test(value)) throw new BadRequestException('run_id is the id start returned');
  return value;
}

/**
 * Ticket #1503 — move from another tool, for EVERY source, from a person's AI as well as the screen: which sources, what can be imported,
 * a preview, a start from that preview, progress and the report. One set of routes; a new source registers an `ImportSource`
 * (imports/import-source.ts) and needs no new route and no new MCP tool.
 *
 * Who may: the guard here only keeps guests out; each SOURCE then asks for the role its own screen asks for (Linear: admin) and refuses a
 * lower one with the screen's own words. A RUN CREDENTIAL (an agent's per-run token) cannot reach list, preview or start: they read the
 * person's tool with the workspace's stored key or write records in bulk, which is outward-ish and needs a person, not an agent run.
 * Sources, status and report read StoryOS's own state only.
 */
@ApiTags('imports')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/imports')
export class ImportsController {
  constructor(private readonly imports: ImportsService) {}

  @Get('sources')
  @ApiOperation({ summary: 'The tools a workspace can move from (Linear, and every source added later): for each, whether the caller may use it and whether it is connected. A tool that is not connected carries `connect_url`, the StoryOS page where a person connects it; no key or password is ever sent or returned.' })
  sources(@Req() req: WorkspaceRequest) {
    return this.imports.sources(req.membership, req.user.id);
  }

  @Get('sources/:source/items')
  @NoRunCredential()
  @ApiOperation({ summary: 'What can be imported from one source (boards, bases, lists, teams) with the counts the source gives. Needs the role the source\'s own screen needs. 409 with the link to connect it when it is not connected.' })
  list(@Req() req: WorkspaceRequest, @Param('source') source: string) {
    return this.imports.list(req.membership, req.user.id, source);
  }

  @Post('previews')
  @HttpCode(200)
  @NoRunCredential()
  @ApiOperation({ summary: 'Preview an import: how it maps, what it would create, what will NOT come across, and a `preview_id` good for 30 minutes. Writes nothing. A start needs this id: no preview, no import.' })
  preview(@Req() req: WorkspaceRequest, @Body() body: PreviewDto) {
    if (carriesCredential(body)) throw new BadRequestException(CREDENTIAL_REFUSAL);
    return this.imports.preview(req.membership, req.user.id, body);
  }

  @Post()
  @HttpCode(202)
  @NoRunCredential()
  @ApiAcceptedResponse({ description: 'The import has been accepted and goes on in the background. Follow it with the status route.' })
  @ApiOperation({ summary: 'Start the import a preview showed. Refused without a valid, unexpired preview_id made by the same person, in this workspace, for this source; refused when the source has grown past what the preview said. Nobody is invited unless `invite_people` names them, each one a person the preview found. Answers at once with a `run_id`; follow it with the status route, then read the report.' })
  start(@Req() req: WorkspaceRequest, @Body() body: StartDto) {
    // The preview id is a signed token: it is checked as one, not scanned for secret shapes (a hex-looking stretch of it is not a key).
    if (carriesCredential({ ...body, preview_id: undefined })) throw new BadRequestException(CREDENTIAL_REFUSAL);
    return this.imports.start(req.membership, req.user.id, body);
  }

  @Get('runs/:source/:run')
  @ApiOperation({ summary: 'How an import is going: state (running, done, failed), progress and any error, as the source reports it.' })
  status(@Req() req: WorkspaceRequest, @Param('source') source: string, @Param('run') run: string) {
    return this.imports.status(req.membership, req.user.id, source, runId(run));
  }

  @Get('runs/:source/:run/report')
  @ApiOperation({ summary: 'The report of an import: what was created, what did not come across and why, and any problems.' })
  report(@Req() req: WorkspaceRequest, @Param('source') source: string, @Param('run') run: string) {
    return this.imports.report(req.membership, req.user.id, source, runId(run));
  }
}
