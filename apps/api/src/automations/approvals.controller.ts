import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AuthGuard } from '../auth/auth.guard';
import { RequiresScope } from '../auth/token-scope.guard';
import { assertHumanSource } from '../auth/assert-human-source';
import { WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { ApprovalsService } from './approvals.service';

class RejectApprovalDto extends createZodDto(z.object({ reason: z.string().max(2000).optional() })) {}

/**
 * MN-255 — the approval gate's REST surface. Read requires only 'read' token
 * scope (`@RequiresScope('read')`), but #654 scopes the ROWS themselves to
 * the caller's visible databases — an admin/member sees everything
 * (unrestricted, unchanged), a guest sees only approvals whose database they
 * hold a grant on. Approve/reject are human-only: a PAT needs
 * `admin` scope to get past AuthGuard at all (`@RequiresScope('admin')`),
 * and — for BOTH a session and a PAT — `assertHuman` below additionally
 * requires the caller be the approval's own approver or a workspace admin.
 * #859: and a PERSON — `assertHumanSource` refuses any non-`human` source (a token, or a
 * connected AI, #858) even when it holds that role. Role says who among people; this says a person.
 * AuthGuard only enforces token scope for `via: 'token'` requests (see its
 * own doc), so a session caller is never blocked by the decorator, only by
 * `assertHuman`; that's the "session or admin PAT, not member PAT" split the
 * ticket asks for without overloading the scope decorator to express it.
 */
@ApiTags('approvals')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@Controller('workspaces/:ws/approvals')
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  @RequiresScope('read')
  @ApiOperation({ summary: 'List approvals for this workspace, optionally filtered by status. An approval an agent caused carries `agent` {id, name, avatar} (avatar null for a viewer who cannot read the Agents database; ticket #1525)' })
  list(@Req() req: WorkspaceRequest, @Query('status') status?: string) {
    return this.approvals.list(req.membership, status);
  }

  @Get('count')
  @RequiresScope('read')
  @ApiOperation({
    summary:
      'How many approvals match (status=pending means waiting: pending and not expired) — an exact count, unlike the list, which is capped at 100 rows',
  })
  count(@Req() req: WorkspaceRequest, @Query('status') status?: string) {
    return this.approvals.count(req.membership, status);
  }

  @Post(':id/approve')
  @RequiresScope('admin')
  @ApiOperation({ summary: "Approve a pending approval — enqueues the gated action from its frozen snapshot (human-only)" })
  async approve(@Req() req: WorkspaceRequest, @Param('id') id: string, @Res({ passthrough: true }) res: FastifyReply) {
    await this.assertHuman(req, id);
    const result = await this.approvals.approve(req.membership, id, req.user.id);
    // #1179 — a repeat decision changed nothing: 200 and `already_decided`, never the 201 of "created"
    if (result.already_decided) void res.status(200);
    return result;
  }

  @Post(':id/reject')
  @RequiresScope('admin')
  @ApiOperation({ summary: 'Reject a pending approval — the gated action never runs (human-only)' })
  async reject(@Req() req: WorkspaceRequest, @Param('id') id: string, @Body() body: RejectApprovalDto, @Res({ passthrough: true }) res: FastifyReply) {
    await this.assertHuman(req, id);
    const result = await this.approvals.reject(req.membership, id, req.user.id, body.reason);
    if (result.already_decided) void res.status(200);
    return result;
  }

  private async assertHuman(req: WorkspaceRequest, id: string): Promise<void> {
    // #859 — the role/approver check below says WHO may decide; this says a PERSON must. An agent
    // holding an admin's credentials satisfies the role check, so without this the gate was
    // "agent proposes, agent confirms".
    assertHumanSource(req);
    const approval = await this.approvals.get(req.membership.workspaceId, id);
    const isAdmin = req.membership.role === 'admin';
    const isApprover = approval.approverId === req.user.id;
    if (isAdmin || isApprover) return;
    // #691 — the named approver check above is authoritative on its own
    // (it can be a guest with only a record-scoped grant, no general
    // database access); this only decides what a FAILED check looks like.
    // A caller who can't even see this approval's database gets the same
    // 404 a wrong id would give, not a 403 that confirms something exists.
    const visible = await this.approvals.visibleToMembership(req.membership, approval);
    if (!visible) throw new NotFoundException('Approval not found');
    throw new ForbiddenException("Only this approval's approver or a workspace admin can decide it");
  }
}
