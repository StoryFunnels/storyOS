import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  HttpCode,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { slackWebhookUrlProblem } from './slack.service';
import { ApiAcceptedResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { memberships } from '../db/schema';
import { verification } from '../db/auth-schema';
import { AUTH } from '../auth/auth.tokens';
import type { Auth } from '../auth/auth';
import { toWebHeaders } from '../auth/auth.guard';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AuthGuard } from '../auth/auth.guard';
import { NoRunCredential, RequiresScope } from '../auth/token-scope.guard';
import type { RawBodyRequest } from '../app.setup';
import { env } from '../config/env';
import { redactSecrets } from '../common/redact-secrets';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { GithubAppService } from './github-app.service';
import { GithubService } from './github.service';
import { GithubWebhookService } from './github-webhook.service';
import type { ReviewBucket } from './github-reviews.service';
import { GithubReviewsService } from './github-reviews.service';
import { INTEGRATION_REGISTRY, SOCIAL_INGEST } from './integration-registry';
import { linearImportOptionsSchema } from '@storyos/schemas';
import type { LinearImportOptions } from '@storyos/schemas';
import { LinearService } from './linear.service';
import { LinearImageCopyService } from './linear-image-copy.service';
import { PreferencesService } from '../users/preferences.service';
import { SlackService } from './slack.service';
import { ConnectionsService } from '../connections/connections.service';
import { ShopifyCatalogueService } from './shopify-catalogue.service';

/** 302 redirect via the raw Fastify reply (Nest passthrough is off under @Res). */
function redirect(reply: FastifyReply, url: string): void {
  void reply.header('location', url).code(302).send();
}

/**
 * The integrations directory (#44): the registry's static metadata plus each
 * platform's live `connected` status, in one round trip — what the gallery at
 * `/settings/integrations` renders generically instead of three separate
 * per-platform queries. Any active member can read it (same "read what's
 * connected, never the credential" split as `ConnectionsController.providers`);
 * connecting/configuring still goes through each platform's own admin-only
 * controller below.
 *
 * The response carries no secret-shaped fields at all today (id/label/status/
 * connected booleans only), but it is still run through `redactSecrets` —
 * the same utility every other integration/config response uses — so a field
 * added here later can never silently leak a credential.
 */
@ApiTags('integrations')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@Controller('workspaces/:ws/integrations')
export class IntegrationsDirectoryController {
  constructor(
    private readonly github: GithubService,
    private readonly linear: LinearService,
    private readonly slack: SlackService,
    private readonly connections: ConnectionsService,
  ) {}

  @Get()
  @RequiresScope('read')
  @ApiOperation({
    summary: 'Integrations directory — registry metadata + per-integration connected status',
  })
  async list(@Req() req: WorkspaceRequest) {
    const workspaceId = req.membership.workspaceId;
    const [github, linear, slack, connectionRows] = await Promise.all([
      this.github.getConfig(workspaceId),
      this.linear.getConfig(workspaceId),
      this.slack.getConfig(workspaceId),
      this.connections.list(workspaceId),
    ]);
    const activeHttp = connectionRows.data.filter(
      (connection) => connection.provider === 'http' && connection.status === 'active',
    );
    const connected: Record<string, boolean> = {
      github: Boolean(github.connected || github.has_token),
      linear: Boolean(linear.has_key),
      slack: Boolean(slack.has_token || slack.has_webhook),
      youtube: connectionRows.data.some(
        (connection) => connection.provider === 'google' && connection.status === 'active',
      ),
      'google-calendar': connectionRows.data.some(
        (connection) => connection.provider === 'google-calendar' && connection.status === 'active',
      ),
      // #112 — a social platform is "connected" once there's an active http
      // connection named for it (the setup page seeds that name).
      meta: activeHttp.some((c) => SOCIAL_INGEST.meta.match.test(c.name)),
      x: activeHttp.some((c) => SOCIAL_INGEST.x.match.test(c.name)),
      linkedin: activeHttp.some((c) => SOCIAL_INGEST.linkedin.match.test(c.name)),
      // #110 — Shopify is "connected" once its api_key connection is active.
      shopify: connectionRows.data.some(
        (connection) => connection.provider === 'shopify' && connection.status === 'active',
      ),
      // Built-in and always available; there is nothing to "connect".
      'delegate-agent': true,
    };
    // Wire shape is snake_case (`built_by`/`auth_kind`), matching every other
    // response in this file (has_token, default_channel, …) — the registry
    // descriptor itself stays camelCase (ordinary TS convention) because it
    // never leaves the server as-is.
    const data = INTEGRATION_REGISTRY.map((d) => ({
      id: d.id,
      label: d.label,
      built_by: d.builtBy,
      description: d.description,
      auth_kind: d.authKind,
      status: d.status,
      connected: connected[d.id] ?? false,
    }));
    return { data: redactSecrets(data) };
  }
}

/** A state-automation entry: a state-option label, or null to disable the event. */
const stateLabel = z.string().min(1).max(100).nullable().optional();

class GithubConfigDto extends createZodDto(
  z.object({
    token: z.string().min(1).max(255).optional(),
    repos: z
      .array(z.string().regex(/^[\w.-]+\/[\w.-]+$/))
      .max(20)
      .optional(),
    /** Write-only (AC 6): accepted here, never returned by any response. */
    webhook_secret: z.string().min(16).max(255).optional(),
    /** The legacy workspace-wide link database. Refused once the connection links per repository (link_databases). */
    link_database_id: z.string().uuid().optional(),
    /** Ticket #1368: the link database per repo (`owner/name` -> database id; null removes that repo's entry). */
    link_databases: z
      .record(z.string().regex(/^[\w.-]+\/[\w.-]+$/), z.string().uuid().nullable())
      .refine((m) => Object.keys(m).length <= 20, { message: 'at most 20 repositories' })
      .optional(),
    state_automation: z
      .object({
        opened: stateLabel,
        reopened: stateLabel,
        review_requested: stateLabel,
        review_approved: stateLabel,
        review_changes_requested: stateLabel,
        merged: stateLabel,
        closed: stateLabel,
        pushed: stateLabel,
      })
      .optional(),
  }),
) {}

class LinearConfigDto extends createZodDto(
  z.object({
    api_key: z.string().min(1).max(255).optional(),
    team_keys: z.array(z.string().min(1).max(20)).max(20).optional(),
    /** #906 — the hourly mirror: off until an admin switches it on; interval 15 min to 1 day. */
    auto_sync: z
      .object({ enabled: z.boolean().optional(), interval_minutes: z.number().int().min(15).max(1440).optional() })
      .optional(),
    /** #907 — push StoryOS comments on mirrored records to Linear (needs a key that can write comments). Off by default. */
    write_back: z.object({ enabled: z.boolean().optional(), /** #1179 — hold a comment an agent wrote for a person's approval before it goes to Linear. Off by default. */ require_approval_for_agent_comments: z.boolean().optional() }).optional(),
    /** Ticket #1367 — import PRIVATE teams too (into restricted spaces). Off by default; refused loudly while off. */
    allow_private_teams: z.boolean().optional(),
    /** Ticket #1393 - the import's scope and history choice, saved without running an import. Same shape as the sync body; unknown keys and values are refused. */
    import_options: linearImportOptionsSchema.optional(),
    /** Ticket #1367 — per team key: the space to use (by id) and the name to give a NEW one; replaces the lookup by "<Team> (Linear)". */
    team_spaces: z.record(z.string().min(1).max(20), z.object({ space_id: z.string().uuid().optional(), space_name: z.string().trim().min(1).max(100).optional() })).optional(),
  }),
) {}

class LinearOwnershipDto extends createZodDto(
  z.object({
    /** Ticket #1370 - who owns the team's records: `storyos` throws the switch (a final full read first), `linear` hands them back. */
    owner: z.enum(['linear', 'storyos']),
    /** Handing back overwrites what was edited in StoryOS since the cutover on the next sync: refused until this is true. */
    confirm_overwrite: z.boolean().optional(),
    /** Cutover only: how far the Issues counter jumps past the highest number, so a straggler created in Linear shows as a gap. Default 50. */
    counter_headroom: z.number().int().min(0).max(10_000).optional(),
  }),
) {}

class LinearStatusWriteBackDto extends createZodDto(
  z.object({
    /** Ticket #1390 - write a status change made in StoryOS to the Linear issue. Only while StoryOS owns the team; off by default. */
    enabled: z.boolean(),
  }),
) {}

class SlackConfigDto extends createZodDto(
  z.object({
    bot_token: z.string().min(1).max(255).optional(),
    default_channel: z.string().min(1).max(200).optional(),
    // #1034: https + a public host; the same rule is re-checked at save and at send (SlackService.slackWebhookUrlProblem)
    webhook_url: z.string().url().max(500).refine((u) => slackWebhookUrlProblem(u) === null, { message: 'must be an https URL on a public host, with no credentials' }).optional(),
  }),
) {}

/** Integrations (MN-065): GitHub token import + refresh. Admin-only. */
@ApiTags('integrations')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('admin')
@Controller('workspaces/:ws/integrations/github')
export class IntegrationsController {
  constructor(
    private readonly github: GithubService,
    private readonly githubApp: GithubAppService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'GitHub config (token presence + repos + App connect state + per-repository sync status; only sync.working may be shown as "Working")',
  })
  getConfig(@Req() req: WorkspaceRequest) {
    return this.github.getConfig(req.membership.workspaceId);
  }

  @Post()
  @ApiOperation({ summary: 'Save GitHub token, repos, webhook secret and/or state automation' })
  saveConfig(@Req() req: WorkspaceRequest, @Body() body: GithubConfigDto) {
    // The caller becomes the identity webhook-driven writes act as (#42).
    return this.github.saveConfig(req.membership.workspaceId, body, req.user.id);
  }

  /**
   * #247 AC 1: start the GitHub App connect. Signs a CSRF `state` carrying this
   * workspace id and 302s the admin to GitHub's install/authorize screen. 404s
   * cleanly when the server has no GitHub App configured (feature unavailable) —
   * the manual webhook_secret + PAT path is unaffected.
   */
  @Get('connect')
  @ApiOperation({ summary: 'Begin GitHub App OAuth connect (redirects to GitHub)' })
  connect(@Req() req: WorkspaceRequest, @Res() reply: FastifyReply) {
    this.requireAppConfigured();
    const state = this.githubApp.signState(req.membership.workspaceId, req.user.id);
    redirect(reply, this.githubApp.authorizeUrl(state));
  }

  /**
   * #247 repo picker: list the connected installation's repos so an admin can
   * choose which ones StoryOS watches. The chosen subset is stored via the
   * ordinary POST above (`repos`).
   */
  @Get('repos')
  @ApiOperation({ summary: "List the connected installation's repositories" })
  async repos(@Req() req: WorkspaceRequest) {
    this.requireAppConfigured();
    const config = await this.github.readConfig(req.membership.workspaceId);
    if (config.installation_id === undefined || config.installation_id === null) {
      throw new BadRequestException('Connect the GitHub App before listing repositories');
    }
    const available = await this.githubApp.listRepos(config.installation_id);
    return { repos: available, selected: config.repos ?? [] };
  }

  @Post('sync')
  @ApiOperation({
    summary: 'Import/refresh Issues + PRs; auto-links PRs to issues by #N / branch refs',
  })
  sync(@Req() req: WorkspaceRequest) {
    return this.github.sync(req.membership, req.user.id);
  }

  /** MN-249: the directory's per-row "Disconnect" action — clears token/App install/repos. */
  @Post('disconnect')
  @ApiOperation({ summary: 'Disconnect GitHub — clears token, App installation and watched repos' })
  disconnect(@Req() req: WorkspaceRequest) {
    return this.github.disconnect(req.membership.workspaceId);
  }

  private requireAppConfigured(): void {
    if (!this.githubApp.isConfigured()) {
      throw new NotFoundException('GitHub App connect is not configured on this server');
    }
  }
}

const reviewCommentSchema = z.object({
  path: z.string().min(1).max(1024),
  line: z.number().int().positive(),
  side: z.enum(['LEFT', 'RIGHT']),
  body: z.string().min(1).max(65536),
});
class ReviewCommentDto extends createZodDto(reviewCommentSchema) {}

class ReviewReplyDto extends createZodDto(z.object({ body: z.string().min(1).max(65536) })) {}

class ReviewReactionDto extends createZodDto(
  z.object({
    // GitHub's fixed reaction-content set.
    content: z.enum(['+1', '-1', 'laugh', 'confused', 'heart', 'hooray', 'rocket', 'eyes']),
  }),
) {}

class SubmitReviewDto extends createZodDto(
  z.object({
    event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']),
    body: z.string().max(65536).optional(),
  }),
) {}

class ReviewSettingsDto extends createZodDto(
  z.object({
    enabled: z.boolean().optional(),
    auto_convert_draft: z.boolean().optional(),
    default_merge_strategy: z.enum(['merge', 'squash', 'rebase']).optional(),
    code_theme: z.enum(['auto', 'light', 'dark']).optional(),
    code_font: z.enum(['mono', 'mono_lig', 'system']).optional(),
    notifications: z
      .object({
        review_requests: z.boolean().optional(),
        comments_mentions: z.boolean().optional(),
      })
      .partial()
      .optional(),
  }),
) {}

/**
 * In-app code review (#43): the Reviews sidebar (needs-my-review / authored /
 * participating), PR detail (files + checks + diff — the diff itself is just
 * GitHub's own `patch` text per file, rendered client-side), inline comments
 * synced bi-directionally with GitHub, and Approve/Request-changes/Comment.
 *
 * `member`, not `admin` — reviewing code is an ordinary contributor action,
 * unlike the secret-bearing config above. It still 422s cleanly if GitHub
 * itself isn't connected/enabled (`GithubReviewsService.token`).
 */
@ApiTags('integrations')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/integrations/github/reviews')
export class GithubReviewsController {
  constructor(
    private readonly reviews: GithubReviewsService,
    private readonly preferences: PreferencesService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Reviews sidebar: PRs in one bucket (needs_review/authored/participating)',
  })
  async list(@Req() req: WorkspaceRequest, @Query('bucket') bucket?: string) {
    const login = (await this.preferences.get(req.user.id)).github.login;
    if (!login) {
      throw new BadRequestException(
        'Set your GitHub username in preferences before listing reviews',
      );
    }
    const b = (['needs_review', 'authored', 'participating'] as const).includes(
      bucket as ReviewBucket,
    )
      ? (bucket as ReviewBucket)
      : 'needs_review';
    return { data: await this.reviews.list(req.membership, b, login) };
  }

  @Get(':owner/:repo/:number')
  @ApiOperation({ summary: 'PR detail: metadata, changed files (with patch), checks' })
  getPull(
    @Req() req: WorkspaceRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('number', ParseIntPipe) number: number,
  ) {
    return this.reviews.getPull(req.membership, owner, repo, number);
  }

  @Get(':owner/:repo/:number/comments')
  @ApiOperation({ summary: 'Cached inline review comments for this PR' })
  listComments(
    @Req() req: WorkspaceRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('number', ParseIntPipe) number: number,
  ) {
    return this.reviews.listComments(req.membership, `${owner}/${repo}`, number);
  }

  /** #1135: the four writes below act on GitHub with the workspace's credential (an APPROVE review included); a run credential is refused them. */
  @NoRunCredential()
  @Post(':owner/:repo/:number/comments')
  @ApiOperation({ summary: 'Post a new inline (file/line-anchored) review comment' })
  createComment(
    @Req() req: WorkspaceRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('number', ParseIntPipe) number: number,
    @Body() body: ReviewCommentDto,
  ) {
    return this.reviews.createComment(req.membership, owner, repo, number, body);
  }

  @NoRunCredential()
  @Post(':owner/:repo/:number/comments/:commentId/replies')
  @ApiOperation({ summary: 'Reply within an existing comment thread' })
  reply(
    @Req() req: WorkspaceRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('number', ParseIntPipe) number: number,
    @Param('commentId') commentId: string,
    @Body() body: ReviewReplyDto,
  ) {
    return this.reviews.replyComment(req.membership, owner, repo, number, commentId, body.body);
  }

  @NoRunCredential()
  @Post(':owner/:repo/:number/comments/:commentId/reactions')
  @ApiOperation({ summary: 'React to a review comment' })
  react(
    @Req() req: WorkspaceRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('commentId') commentId: string,
    @Body() body: ReviewReactionDto,
  ) {
    return this.reviews.react(req.membership, owner, repo, commentId, body.content);
  }

  @Post(':owner/:repo/:number/comments/sync')
  @ApiOperation({ summary: 'Poll GitHub for review comments and refresh the local cache' })
  async syncComments(
    @Req() req: WorkspaceRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('number', ParseIntPipe) number: number,
  ) {
    const synced = await this.reviews.syncComments(req.membership, owner, repo, number);
    return { synced };
  }

  @NoRunCredential()
  @Post(':owner/:repo/:number/reviews')
  @ApiOperation({ summary: 'Approve / Request changes / Comment — submits a GitHub PR review' })
  submitReview(
    @Req() req: WorkspaceRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('number', ParseIntPipe) number: number,
    @Body() body: SubmitReviewDto,
  ) {
    return this.reviews.submitReview(req.membership, owner, repo, number, body);
  }
}

/** Code & reviews account-level settings (#43 AC 5). Admin-only, like the rest of GitHub config. */
@ApiTags('integrations')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('admin')
@Controller('workspaces/:ws/integrations/github/review-settings')
export class GithubReviewSettingsController {
  constructor(private readonly reviews: GithubReviewsService) {}

  @Get()
  @ApiOperation({ summary: 'Code & reviews settings (defaulted)' })
  get(@Req() req: WorkspaceRequest) {
    return this.reviews.getSettings(req.membership.workspaceId);
  }

  @Post()
  @ApiOperation({ summary: 'Save Code & reviews settings' })
  save(@Req() req: WorkspaceRequest, @Body() body: ReviewSettingsDto) {
    return this.reviews.saveSettings(req.membership.workspaceId, body);
  }
}

/**
 * #247 AC 1: the OAuth return leg. **Unauthenticated** — GitHub redirects the
 * browser here — so a signed `state` (not any request-supplied ws id) is what
 * proves which workspace the admin started from. A callback whose state doesn't
 * verify is rejected (CSRF).
 */
@ApiTags('integrations')
@Controller('integrations/github')
export class GithubOAuthController {
  constructor(
    private readonly github: GithubService,
    private readonly githubApp: GithubAppService,
    @Inject(DB) private readonly db: Db,
    @Inject(AUTH) private readonly auth: Auth,
  ) {}

  @Get('oauth/callback')
  @ApiOperation({ summary: 'GitHub App OAuth callback — verifies state and the signed-in person, resolves the installation from the OAuth code' })
  async callback(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Query('state') state?: string,
    // Deliberately IGNORED (#1037): it arrives in the URL, so anyone can put any installation id there. It is only ever compared to the
    // list GitHub itself returns for the authorizing person; see below.
    @Query('installation_id') claimedInstallationId?: string,
    @Query('code') code?: string,
  ) {
    if (!this.githubApp.isConfigured()) {
      throw new NotFoundException('GitHub App connect is not configured on this server');
    }
    const verified = this.githubApp.verifyState(state);
    if (!verified) throw new BadRequestException('Invalid or expired OAuth state');

    // #1037 — the state names WHO started the connect; only that person's session may finish it. A state carried to another
    // browser (or replayed by someone who saw the URL) is useless without their cookie.
    if (!verified.userId) throw new BadRequestException('This connect link is out of date; start the GitHub connection again');
    const session = await this.auth.api.getSession({ headers: toWebHeaders(req.headers) }).catch(() => null);
    if (!session || (session.user as { id: string }).id !== verified.userId) {
      throw new ForbiddenException('Sign in as the person who started this GitHub connection, then try again');
    }
    // Saving an installation into a workspace is an admin act: re-check it NOW, not only when the link was minted.
    const membership = await this.db.query.memberships.findFirst({
      where: and(eq(memberships.workspaceId, verified.workspaceId), eq(memberships.userId, verified.userId), eq(memberships.status, 'active')),
    });
    if (!membership || membership.role !== 'admin') throw new ForbiddenException('Only a workspace admin can connect GitHub');

    // #1037 — single use: the first completion consumes the nonce, a replay (same URL again) finds it gone. The row id is the primary
    // key, so two concurrent callbacks cannot both win.
    const consumed = await this.db
      .insert(verification)
      .values({ id: `github-state:${verified.nonce}`, identifier: 'github-connect-state', value: verified.workspaceId, expiresAt: new Date(verified.expiresAt) })
      .onConflictDoNothing()
      .returning({ id: verification.id });
    if (consumed.length === 0) throw new BadRequestException('This GitHub connect link was already used; start the connection again');

    // The installation comes from GitHub, for the person who authorized: exchange the code, list THEIR installations of this App.
    // Without a code there is nothing to verify, so there is nothing to link.
    if (!code) throw new BadRequestException('GitHub did not return an authorization code; start the connection again');
    const mine = await this.githubApp.installationsForCode(code).catch(() => [] as number[]);
    if (mine.length === 0) {
      throw new BadRequestException(
        'Connected, but the StoryOS GitHub App is not installed on any account you can access yet. ' +
          'Install it on your repositories, then click Connect again.',
      );
    }
    let installationId = mine[0]!;
    const claimed = Number(claimedInstallationId);
    if (claimedInstallationId !== undefined && claimedInstallationId !== '') {
      // A claimed id is honoured only if it is one of the person's own installations (they may have several); anything else is refused.
      if (!Number.isInteger(claimed) || !mine.includes(claimed)) {
        throw new ForbiddenException('That GitHub installation is not one your GitHub account can access');
      }
      installationId = claimed;
    }

    await this.github.saveInstallationId(verified.workspaceId, installationId);
    redirect(
      reply,
      `${env().WEB_URL}/w/${verified.workspaceId}/settings/integrations/github?connected=1`,
    );
  }
}

/**
 * Inbound GitHub deliveries (#42). **Unauthenticated by necessity** — GitHub
 * holds no session — so the `x-hub-signature-256` HMAC over the raw body is the
 * only thing standing between a stranger and your records. It is verified before
 * the payload is read at all, and it is what resolves the workspace.
 *
 * Deliberately NOT workspace-scoped in the path: the secret identifies the
 * tenant, so there is no unauthenticated `:ws` parameter for anyone to probe.
 */
@ApiTags('integrations')
@Controller('integrations/github')
export class GithubWebhookController {
  constructor(private readonly webhook: GithubWebhookService) {}

  @Post('webhook')
  // 200, not Nest's default 201: this is an acknowledgement, not a creation, and
  // GitHub's delivery UI reads any 2xx as delivered — 200 is what it expects.
  @HttpCode(200)
  @ApiOperation({ summary: 'GitHub webhook receiver — HMAC-verified, unauthenticated by design' })
  receive(
    @Req() req: RawBodyRequest,
    @Headers('x-hub-signature-256') signature?: string,
    @Headers('x-github-event') event?: string,
  ) {
    // req.rawBody, not req.body: the signature is over the bytes GitHub sent.
    return this.webhook.handle(req.rawBody, signature, event);
  }
}

/** Ticket #1478 - the optional body of the image-copy routes: `{ limit?: 1..500, offset?: >= 0 }`, nothing else. Validated by hand because an absent body is allowed. */
function parseImageCopyOptions(body: unknown): { limit?: number; offset?: number } {
  if (body === undefined || body === null) return {};
  const parsed = z.object({ limit: z.number().int().min(1).max(500).optional(), offset: z.number().int().min(0).optional() }).strict().safeParse(body);
  if (!parsed.success) throw new BadRequestException(`Invalid options: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}`);
  return parsed.data;
}

/** Linear importer (MN-066): GraphQL import into dev-project shapes, re-runnable and optionally scheduled (#906) with comment write-back (#907). Admin-only. */
@ApiTags('integrations')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('admin')
@Controller('workspaces/:ws/integrations/linear')
export class LinearIntegrationsController {
  constructor(private readonly linear: LinearService, private readonly linearImages: LinearImageCopyService) {}

  @Get()
  @ApiOperation({
    summary:
      'Linear config (key presence + team keys) and the sync status. `sync.images` is the report of the last import that met Linear-hosted images: how many were copied into StoryOS, and `failures` lists each one still pointing at Linear (`reason`, or `not_attempted` when the per-import cap of 300 fetched images was reached) with the records it is in; `POST .../images/copy` copies those later',
  })
  getConfig(@Req() req: WorkspaceRequest) {
    return this.linear.getConfig(req.membership.workspaceId);
  }

  @Post()
  @ApiOperation({ summary: 'Save Linear API key and/or team-key filter' })
  saveConfig(@Req() req: WorkspaceRequest, @Body() body: LinearConfigDto) {
    return this.linear.saveConfig(req.membership.workspaceId, body, req.user.id);
  }

  @Post('dry-run')
  @ApiOperation({ summary: "Preview import counts per team — writes nothing. Reads Linear's own totals only (a handful of requests); `detail=full` walks every issue and comment to check each number (slow, heavy on Linear's rate limit)" })
  @ApiQuery({ name: 'detail', required: false, enum: ['counts', 'full'] })
  dryRun(@Req() req: WorkspaceRequest, @Query('detail') detail?: string) {
    if (detail !== undefined && detail !== 'counts' && detail !== 'full') throw new BadRequestException("detail must be 'counts' or 'full'");
    return this.linear.dryRun(req.membership, { detail: detail === 'full' ? 'full' : 'counts' });
  }

  @Post('sync')
  // Ticket #1396 - 202, not Nest's 201: the run has been ACCEPTED and is going on in the background, nothing is created by this response.
  @HttpCode(202)
  @ApiOperation({
    summary: 'Start the import (teams → spaces: Issues/Sprints/Projects, idempotent by Linear ID) and return at once with `{ started_at }`; the run continues on the server. Follow it with `GET .../integrations/linear` (`sync.running`, then `sync.last_success_at` + `sync.last_run`, or `sync.last_error`). 409 while a run is already going. Optional body: `scope` (open_and_recent = open issues + closed in the last 90 days, the default; or all) and `include_history` (each issue\'s change history; default false)',
  })
  @ApiAcceptedResponse({ description: 'The run holds the lock and is going on in the background.' })
  sync(@Req() req: WorkspaceRequest, @Body() body?: unknown) {
    // Ticket #1393 - the body is OPTIONAL (every caller from before it existed sends none), so it is validated here rather than by a DTO pipe, which would
    // refuse an absent body. Anything present must match the schema exactly: an unknown scope, a non-boolean history or a stray key is a 400, before the run is locked or Linear is called.
    let options: LinearImportOptions | undefined;
    if (body !== undefined && body !== null && !(typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0)) {
      const parsed = linearImportOptionsSchema.safeParse(body);
      if (!parsed.success) throw new BadRequestException(`Invalid import options: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}`);
      options = parsed.data;
    }
    return this.linear.startSync(req.membership, req.user.id, { options });
  }

  /**
   * Ticket #1370 - the cutover switch for ONE team. Admin-only like everything on this controller; human-only over MCP (coverage.ts).
   * `storyos` runs a final full read of the team, then the inbound sync never writes its records again; `linear` hands them back.
   */
  @Put('teams/:key/ownership')
  @ApiOperation({
    summary:
      "Cutover: set who owns a Linear team's records (linear = mirrored, storyos = cut over). Admin only; logged in the audit log. `storyos` answers 202 at once and the final read of the team goes on in the background: follow it with `GET .../linear/ownership` (`cutover.state`: running, then done with the team's owner `storyos` and `cut_over_at`, or failed with `cutover.error` and the owner still `linear`). 409 while a sync or another cutover is running. `linear` (hand it back) answers 200 with the result.",
  })
  @ApiAcceptedResponse({ description: 'owner storyos: the final read holds the run lock and is going on in the background (`cutover.state` running).' })
  async setOwnership(@Req() req: WorkspaceRequest, @Param('key') key: string, @Body() body: LinearOwnershipDto, @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.linear.setOwnership(req.membership, req.user.id, key, body);
    // Ticket #1424 - 202 only for the job that was ACCEPTED; a no-op (`unchanged`) and a hand-back are finished, and stay 200.
    if ('accepted' in result) reply.code(202);
    return result;
  }

  /**
   * Ticket #1390 - status write-back for ONE team. Admin-only like everything on this controller; human-only over MCP (coverage.ts).
   * Switching it on needs the team to be StoryOS-owned; switching it off, or off and on, is how an admin retries what gave up.
   */
  @Put('teams/:key/status-write-back')
  @ApiOperation({ summary: 'Cutover: write status changes made in StoryOS to the Linear issue, for one StoryOS-owned team (off by default). Admin only; logged in the audit log.' })
  setStatusWriteBack(@Req() req: WorkspaceRequest, @Param('key') key: string, @Body() body: LinearStatusWriteBackDto) {
    return this.linear.setStatusWriteBack(req.membership, req.user.id, key, body);
  }

  /**
   * Ticket #1478 - the repair for a team that has already cut over: copy the images its descriptions and comments still hold as Linear-hosted
   * addresses into StoryOS and point the text at the copy. Admin-only like everything on this controller; human-only over MCP (coverage.ts); a
   * run credential is refused (it fetches with the stored Linear key). The dry run writes nothing; with a stored key it sends HEAD (or a one-byte ranged GET) requests to the upload host and reads no body (ticket #1514).
   */
  @Post('images/dry-run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Linear-hosted images and files: what a copy would do - how many and where, and how many already have a copy. With the stored Linear key it also asks the upload host for each not-yet-copied file declared type and size (headers only, nothing downloaded) and gives a verdict against the current limit, plus a summary (largest size, count over the limit). Writes nothing. Admin only.' })
  imagesDryRun(@Req() req: WorkspaceRequest, @Body() body?: unknown) {
    return this.linearImages.run(req.membership.workspaceId, req.user.id, { dryRun: true, ...parseImageCopyOptions(body) }, () => this.linear.apiKeyFor(req.membership.workspaceId));
  }

  // No @NoRunCredential(): this controller is admin-only and a run credential is capped at `write`, so the sweep (run-credential-outward-sweep.test.ts) derives it
  // as refused by scope (`scope_admin`) - the same protection as the cut-over routes above, proven by that test and by test/linear-image-copy.test.ts.
  @Post('images/copy')
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Copy the images and files (screen recordings, PDFs, documents) that descriptions and comments hold as Linear-hosted addresses into StoryOS, and point the text at the copy (only the address changes; a file keeps its name). The type is decided by the file's bytes against an allow-list (png, jpeg, gif, webp, mp4, webm, mov, pdf, zip, docx, xlsx, pptx, txt, csv); anything else is `type_not_allowed` (with `detected_type`). A file is streamed and may be up to IMPORTED_FILE_MAX_BYTES (250 MB by default); a larger one stays a Linear link and is `too_large` (with `limit_bytes`). Uses the stored Linear key, sent only to Linear's upload host. Safe to run again: finished files are skipped and nothing is stored twice. Answers with the report (`counts` incl. `copied_files`, `failures` with the reason for each file it could not copy, `complete`); at most `limit` (default 100, max 500) images per call, so run it again, sending the `next_offset` it gave, while `complete` is false. Admin only; logged in the audit log (counts only).",
  })
  imagesCopy(@Req() req: WorkspaceRequest, @Body() body?: unknown) {
    return this.linearImages.run(req.membership.workspaceId, req.user.id, { dryRun: false, ...parseImageCopyOptions(body) }, () => this.linear.apiKeyFor(req.membership.workspaceId));
  }

  /** MN-249: the directory's per-row "Disconnect" action — clears the API key + team filter. */
  @Post('disconnect')
  @ApiOperation({ summary: 'Disconnect Linear — clears the stored API key and team-key filter' })
  disconnect(@Req() req: WorkspaceRequest) {
    return this.linear.disconnect(req.membership.workspaceId);
  }
}

/**
 * Ticket #1370 - who owns each Linear team's records, readable by any member (it drives the "owned here" / "mirrored" banner and tells an
 * agent whether an edit would survive a sync). Only the teams whose space the caller can see are listed. The flip is on the admin-only
 * controller above.
 */
@ApiTags('integrations')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@Controller('workspaces/:ws/linear/ownership')
export class LinearOwnershipController {
  constructor(private readonly linear: LinearService, private readonly linearImages: LinearImageCopyService) {}

  @Get()
  @RequiresScope('read')
  @ApiOperation({
    summary:
      "Who owns each Linear team's records: linear (mirrored, edits are overwritten) or storyos (cut over). For an admin each team also carries `linear_hosted_images`: how many descriptions and comments in the team's space still hold an image only Linear can serve (`descriptions`, `comments`; the cut-over screen warns while either is above zero)",
  })
  async read(@Req() req: WorkspaceRequest) {
    const result = await this.linear.readOwnership(req.membership);
    // Ticket #1478 - the count is an admin's: it tells who is about to lose pictures, and what to run (`POST .../integrations/linear/images/copy`).
    if (req.membership.role !== 'admin') return result;
    const pending = await this.linearImages.pendingBySpace(req.membership.workspaceId);
    return { data: result.data.map((t) => ({ ...t, linear_hosted_images: (t.space_id ? pending.get(t.space_id) : undefined) ?? { descriptions: 0, comments: 0 } })) };
  }
}

/**
 * Slack integration (MN-021): store a bot token / webhook so automations can
 * post messages. Admin-only. Phase 2 will add a proper OAuth install flow.
 */
@ApiTags('integrations')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('admin')
@Controller('workspaces/:ws/integrations/slack')
export class SlackIntegrationsController {
  constructor(private readonly slack: SlackService) {}

  @Get()
  @ApiOperation({ summary: 'Slack config (token/webhook presence + default channel)' })
  getConfig(@Req() req: WorkspaceRequest) {
    return this.slack.getConfig(req.membership.workspaceId);
  }

  @Post()
  @ApiOperation({ summary: 'Save Slack bot token, webhook URL and/or default channel' })
  saveConfig(@Req() req: WorkspaceRequest, @Body() body: SlackConfigDto) {
    return this.slack.saveConfig(req.membership.workspaceId, body);
  }

  /** #256 AC: a "Send test message" button so a user can verify the connection without building an automation. */
  @Post('test')
  @ApiOperation({
    summary: 'Send a test message using the saved Slack config, to verify the connection',
  })
  sendTest(@Req() req: WorkspaceRequest) {
    return this.slack.sendMessage(req.membership.workspaceId, { text: 'StoryOS connected ✅' });
  }

  /** MN-249: the directory's per-row "Disconnect" action — clears token/webhook/channel. */
  @Post('disconnect')
  @ApiOperation({
    summary: 'Disconnect Slack — clears the stored bot token, webhook and default channel',
  })
  disconnect(@Req() req: WorkspaceRequest) {
    return this.slack.disconnect(req.membership.workspaceId);
  }
}

class ShopifyCatalogueDto extends createZodDto(
  z.object({
    space_id: z.string().uuid(),
    connection_id: z.string().uuid(),
    /** Optional prefix so a second catalogue's databases don't collide (e.g. "EU"). */
    name_prefix: z.string().min(1).max(60).optional(),
  }),
) {}

/**
 * Shopify product-catalogue guided setup (#110). The one-click that creates the
 * Products/Variants/Collections databases, attaches the three `shopify.*`
 * sources (best-effort), pre-maps their fields, and defines the product↔variant
 * and product↔collection relations. `member`, like templates apply — creating
 * databases is an ordinary contributor action; the credential itself is
 * connected separately on the Connections page.
 */
@ApiTags('integrations')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/integrations/shopify')
export class ShopifyIntegrationsController {
  constructor(private readonly catalogue: ShopifyCatalogueService) {}

  @Post('catalogue')
  @ApiOperation({
    summary: 'Create the Shopify product catalogue — databases, sources and relations in one click',
  })
  createCatalogue(@Req() req: WorkspaceRequest, @Body() body: ShopifyCatalogueDto) {
    return this.catalogue.provision(req.membership, req.user.id, body);
  }
}
