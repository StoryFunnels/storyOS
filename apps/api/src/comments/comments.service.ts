import { logAgentOriginOutward } from '../activity/agent-origin-log';
import { AgentDeleteHoldService } from '../action-gates/agent-delete-hold.service';
import { currentRunStamp } from '../common/credential-context';
import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { activityEvents, comments, databases, memberships, records, spaces, user } from '../db/schema';
import type { ChangeSource } from '../db/schema';
import { env } from '../config/env';
import { EmailService } from '../mail/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MentionsService, collectMentions } from '../mentions/mentions.service';
import { AgentWakesService } from '../runners/agent-wakes.service';
import { agentsDatabaseOf, avatarsForViewer, mayReadAgents } from '../agents/agent-avatar';
import { maskRunnerStamp } from '../runners/runner-identity';
import type { Membership } from '../workspaces/workspace-access.guard';
import { PreferencesService } from '../users/preferences.service';
import { SlackService, escapeSlackText } from '../integrations/slack.service';
import { SlackSubscriptionsService } from '../integrations/slack-subscriptions.service';
import { AccessService } from '../access/access.service';
import { commentDeepLink, commentMentionIds, isBlocknoteCommentBody, renderCommentText, truncateForPreview } from './comment-render';
import { applyTypedMentions, buildNameIndex, namedCandidateIds } from './typed-mentions';
import type { TypedMentionWarning } from './typed-mentions';

// #235 — the body-shape guard now lives in the leaf render module; re-exported
// here so existing importers (`from './comments.service'`) keep working.
export { isBlocknoteCommentBody } from './comment-render';

export type CommentSegment =
  | { type: 'text'; text: string }
  | { type: 'mention'; user_id: string }
  /** #record mention (#140): the id is durable; database_id makes the chip navigable. */
  | { type: 'record'; record_id: string; database_id: string };

/**
 * Rich comment body (#180): a BlockNote document, discriminated by `format` so it
 * is unambiguously distinguishable from the legacy `CommentSegment[]` array. New
 * comments are authored in BlockNote and stored in this shape; old comments keep
 * their segment array untouched — the two coexist in the same jsonb column with
 * NO migration.
 */
export interface BlocknoteCommentBody {
  format: 'blocknote';
  doc: unknown[];
}

/** A stored comment body is EITHER the legacy segment array OR the BlockNote shape. */
export type CommentBody = CommentSegment[] | BlocknoteCommentBody;

/**
 * The @user + #record mentions a comment references, from EITHER shape (#180).
 * Delegates to the shared render module (#235) — kept as a named export for
 * existing importers.
 */
export function commentBodyMentions(body: CommentBody): { userIds: string[]; recordIds: string[] } {
  return commentMentionIds(body);
}

/**
 * Flat plain-text preview of a comment, from EITHER shape (#180). Now backed by
 * the shared `renderCommentText` (#235) so unresolved mentions read as
 * "@someone"/"#record"; pass a render context there when names are available.
 */
export function commentBodyText(body: CommentBody): string {
  return renderCommentText(body);
}

/** Ticket #1481 — the two additive response fields of a comment write; an empty one is left out so an ordinary comment answers as it always did. */
function mentionFields(
  mentions: Array<{ user_id: string; name: string; converted: boolean }>,
  warnings: TypedMentionWarning[],
): { mentions?: typeof mentions; mention_warnings?: TypedMentionWarning[] } {
  return {
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(warnings.length > 0 ? { mention_warnings: warnings } : {}),
  };
}

@Injectable()
export class CommentsService implements OnModuleInit {
  private readonly logger = new Logger(CommentsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notificationsService: NotificationsService,
    private readonly mentionsService: MentionsService,
    private readonly emailService: EmailService,
    private readonly preferences: PreferencesService,
    private readonly slackService: SlackService,
    private readonly access: AccessService,
    /** ticket #1130: an @-mention of an agent wakes it (at emit time, here). */
    private readonly agentWakes: AgentWakesService,
    /** #1178 — the agent's own `delete` approval_policy, applied to a run credential's comment delete. */
    private readonly agentDeletes: AgentDeleteHoldService,
    /** #1377 — a comment written through the API is one of the three events a Slack channel subscription posts. */
    private readonly slackSubscriptions: SlackSubscriptionsService,
  ) {}

  onModuleInit(): void {
    // #1178 — an approved comment delete runs as the acting member (the author, or an admin), through the same remove() a person reaches.
    this.agentDeletes.registerApplier('comment', async ({ workspaceId, membership, actorId, recordId, params }) => {
      const commentId = params['comment_id'] as string | undefined;
      if (!recordId || !commentId) throw new UnprocessableEntityException('This held delete names no comment; nothing was deleted');
      await this.remove(recordId, commentId, actorId, membership.role === 'admin', workspaceId, 'agent');
    });
  }

  /** Extracts mentions server-side and validates they are active members (D4).
   *  Accepts both body shapes (#180) — the ids are collected the same way from
   *  legacy segments or a BlockNote doc, then validated identically. */
  private async validateBody(
    workspaceId: string,
    body: CommentBody,
  ): Promise<{ mentions: string[] }> {
    const { userIds, recordIds } = commentBodyMentions(body);
    // #record mentions must point at live records in THIS workspace (#140) — a
    // stale/foreign id is refused, not stored.
    if (recordIds.length > 0) {
      const found = await this.db
        .select({ id: records.id })
        .from(records)
        .innerJoin(databases, eq(databases.id, records.databaseId))
        .where(
          and(
            inArray(records.id, recordIds),
            eq(databases.workspaceId, workspaceId),
            isNull(records.deletedAt),
          ),
        );
      if (found.length !== recordIds.length) {
        throw new UnprocessableEntityException('a mentioned record was not found in this workspace');
      }
    }

    const mentionIds = userIds;
    if (mentionIds.length === 0) return { mentions: [] };

    const rows = await this.db.query.memberships.findMany({
      where: and(
        eq(memberships.workspaceId, workspaceId),
        inArray(memberships.userId, mentionIds),
        eq(memberships.status, 'active'),
      ),
    });
    const valid = new Set(rows.filter((m) => m.role !== 'guest').map((m) => m.userId));
    const invalid = mentionIds.find((id) => !valid.has(id));
    if (invalid) {
      throw new UnprocessableEntityException(`mentioned user "${invalid}" is not a mentionable member`);
    }
    return { mentions: mentionIds };
  }

  /** #140: comments feed record backlinks — resync after any comment write. Best-effort. */
  private resyncMentions(workspaceId: string, recordId: string, actorId: string, source: ChangeSource): void {
    void this.db.query.records
      .findFirst({ where: eq(records.id, recordId), columns: { databaseId: true } })
      .then((r) =>
        r
          ? this.mentionsService.syncRecordMentions(
              workspaceId,
              r.databaseId,
              recordId,
              actorId,
              { notify: false }, // comments notify their own @mentions
              source,
            )
          : undefined,
      )
      .catch(() => undefined);
  }

  /** `membership` is the CALLER, omitted by internal use. A guest reads the Runner stamp as "a Runner" with no id (ticket #1227). */
  async list(recordId: string, limit = 100, membership?: Membership) {
    const rows = await this.db.query.comments.findMany({
      where: and(eq(comments.recordId, recordId), isNull(comments.deletedAt)),
      // #771 — createdAt alone leaves two same-millisecond comments in
      // undefined order; id is a stable, arbitrary-but-fixed tiebreak.
      orderBy: [desc(comments.createdAt), desc(comments.id)],
      limit,
    });
    const authors = rows.length
      ? await this.db.query.user.findMany({
          where: inArray(user.id, [...new Set(rows.map((c) => c.authorId))]),
        })
      : [];
    const byId = new Map(authors.map((a) => [a.id, a]));
    // ticket #1480 — the exact number of live comments on the record, so a reader of `data` (capped at `limit`, newest first) can
    // tell "all of them" from "the newest 100". A real count, never the length of the page.
    const [{ total } = { total: 0 }] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(comments)
      .where(and(eq(comments.recordId, recordId), isNull(comments.deletedAt)));
    // ticket #1525: the avatar of every agent this page names (a comment an agent wrote, an agent a comment @mentions), in ONE statement and
    // only for a viewer who may read the Agents database: someone who cannot see an agent gets no more about it than the name it always had.
    const mentionedAgentIds = new Set<string>();
    for (const c of rows) for (const id of collectMentions(c.body).agentIds) mentionedAgentIds.add(id);
    const seesAgents = Boolean(membership) && (await mayReadAgents(this.db, this.access, membership!));
    const avatars = await avatarsForViewer(this.db, this.access, membership, [...rows.map((c) => c.agentId).filter((id): id is string => Boolean(id)), ...mentionedAgentIds]);
    const mentionedAgents = seesAgents && mentionedAgentIds.size
      ? (await this.db.select({ id: records.id, title: records.title }).from(records).where(and(inArray(records.id, [...mentionedAgentIds]), eq(records.databaseId, (await agentsDatabaseOf(this.db, membership!.workspaceId))!.id), isNull(records.deletedAt)))).map((a) => ({ id: a.id, name: a.title, avatar: avatars.get(a.id) ?? null }))
      : [];
    return {
      total,
      // The agents the comments on this page @mention, each with its avatar, so a mention chip can show it without a request per chip. Absent for an internal read.
      ...(membership ? { mentioned_agents: mentionedAgents } : {}),
      data: rows.map((c) => maskRunnerStamp({
        id: c.id,
        body: c.body,
        author: {
          id: c.authorId,
          name: byId.get(c.authorId)?.name ?? '(deactivated)',
          image: byId.get(c.authorId)?.image ?? null,
        },
        // #734 — real provenance (api_tokens.origin, via #481/#541's shared
        // vocabulary), null for a comment posted before this shipped. No
        // more hand-typing a name into the body to fake it.
        source: c.source,
        agent_id: c.agentId,
        agent_name: c.agentName,
        // ticket #1525: the avatar of the agent that wrote this comment (null: not an agent's comment, no avatar, or you may not see agents).
        avatar: c.agentId ? (avatars.get(c.agentId) ?? null) : null,
        run_id: c.runId, // ticket #1132
        runner_id: c.runnerId,
        runner_name: c.runnerName,
        edited_at: c.editedAt,
        created_at: c.createdAt,
      }, membership)),
    };
  }

  /** The comment an importer already wrote for this original link (the link is its key), or undefined. */
  private async findExternal(recordId: string, originalUrl: string) {
    const key = [{ type: 'paragraph', content: [{ type: 'link', href: originalUrl }] }];
    const [existing] = await this.db
      .select({ id: comments.id, authorId: comments.authorId })
      .from(comments)
      .where(and(eq(comments.recordId, recordId), sql`${comments.body} @> ${JSON.stringify({ format: 'blocknote', doc: key })}::jsonb`))
      .limit(1);
    return existing;
  }

  /** Ticket #1478 - whether `importExternal` would find this comment already imported (so a caller can skip work it would throw away). */
  async hasExternal(recordId: string, originalUrl: string): Promise<boolean> {
    return Boolean(await this.findExternal(recordId, originalUrl));
  }

  /**
   * #903 — write ONE comment that was authored somewhere else (the Linear migration), exactly as it was: its original
   * time, no notification to anyone, no mention resync, no activity event. Calling `create` would have e-mailed and
   * pinged the whole thread for every imported comment and stamped them all "now".
   *
   * Idempotent without a schema change: a closing paragraph links the original (`originalUrl`), and that link IS the
   * key. A second call for the same URL on the same record finds it by jsonb containment and does nothing, including
   * when the first copy was since soft-deleted in StoryOS, so a person's deletion is never undone by a re-run. (A
   * comment whose footer a person edited away would be re-created; there is no external-id column because one
   * migration is already in flight.)
   *
   * `source: 'automation'` marks it as not written by the importing user; the header block the caller supplies names
   * the real author and date, because the stored author is whoever ran the import.
   */
  async importExternal(
    recordId: string,
    authorId: string,
    doc: unknown[],
    createdAt: Date,
    originalUrl: string,
    /**
     * Ticket #1367 — the workspace member the source's author maps to (by email), or null. An existing comment imported earlier under the
     * sync account is RE-AUTHORED, never re-created: the key is the original link, so a second insert would duplicate it.
     */
    memberAuthorId: string | null = null,
    /** Ticket #1504 - the tool the comment came from, as the closing link names it. Linear until another importer says otherwise. */
    sourceLabel = 'Linear',
  ): Promise<'created' | 'exists' | 'reauthored'> {
    const existing = await this.findExternal(recordId, originalUrl);
    if (existing) {
      if (memberAuthorId && existing.authorId !== memberAuthorId) {
        await this.db.update(comments).set({ authorId: memberAuthorId }).where(eq(comments.id, existing.id));
        return 'reauthored';
      }
      return 'exists';
    }
    const footer = {
      type: 'paragraph',
      content: [{ type: 'link', href: originalUrl, content: [{ type: 'text', text: `Original comment in ${sourceLabel}`, styles: {} }] }],
    };
    await this.db.insert(comments).values({
      recordId,
      authorId: memberAuthorId ?? authorId,
      body: { format: 'blocknote', doc: [...doc, footer] },
      mentions: [],
      source: 'automation',
      createdAt,
      updatedAt: createdAt,
    });
    return 'created';
  }

  /**
   * #907 — add a one-line note to the END of an existing comment (e.g. "not delivered to Linear"). Both body shapes:
   * a BlockNote doc gets a paragraph, a legacy segment array gets a text segment. The note is part of the stored body,
   * so it shows wherever the comment does.
   */
  async appendNote(commentId: string, text: string): Promise<void> {
    const row = await this.db.query.comments.findFirst({ where: eq(comments.id, commentId) });
    if (!row) return;
    const body = row.body as CommentBody;
    const next: CommentBody = isBlocknoteCommentBody(body)
      ? { ...body, doc: [...body.doc, { type: 'paragraph', content: [{ type: 'text', text, styles: { italic: true } }] }] }
      : [...body, { type: 'text', text: `\n${text}` }];
    await this.db.update(comments).set({ body: next }).where(eq(comments.id, commentId));
  }

  /**
   * Content in a personal space is private to its owner: a comment on it mentions nobody and notifies nobody, and is never read for names
   * (the same rule that keeps it out of every Waiting list, #291). Decided here, when the comment is WRITTEN, never by filtering a reader
   * later. No such record can be created today (a personal space holds no databases, #1173), so this guards a legacy row.
   */
  private async inPersonalSpace(recordId: string): Promise<boolean> {
    const [home] = await this.db
      .select({ personal: spaces.personal })
      .from(records)
      .innerJoin(databases, eq(databases.id, records.databaseId))
      .innerJoin(spaces, eq(spaces.id, databases.spaceId))
      .where(eq(records.id, recordId))
      .limit(1);
    return Boolean(home?.personal);
  }

  /**
   * Ticket #1481 — turn "@Full Name" typed into a comment's TEXT into a real mention when it is unambiguous and the person can read this
   * record; report what it did and what it did not. See typed-mentions.ts for the matching rules. Only the API route asks for this (a
   * comment an automation or the importer builds is not retyped). A guest author gets no conversion at all: guests cannot mention, and
   * a guest must not learn who is in the workspace, so everything they typed reads as "not matched".
   */
  private async resolveTypedMentions(
    workspaceId: string,
    recordId: string,
    authorId: string,
    body: CommentBody,
  ): Promise<{ body: CommentBody; converted: Array<{ user_id: string; name: string }>; warnings: TypedMentionWarning[] }> {
    if (!JSON.stringify(body).includes('@')) return { body, converted: [], warnings: [] };
    const author = await this.db.query.memberships.findFirst({
      where: and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, authorId), eq(memberships.status, 'active')),
      columns: { role: true },
    });
    const personal = await this.inPersonalSpace(recordId);
    const people =
      author && author.role !== 'guest' && !personal
        ? await this.db
            .select({ userId: memberships.userId, name: user.name })
            .from(memberships)
            .innerJoin(user, eq(user.id, memberships.userId))
            .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, 'active'), ne(memberships.role, 'guest')))
        : [];
    const index = buildNameIndex(people.filter((p): p is { userId: string; name: string } => typeof p.name === 'string' && p.name.trim() !== ''));
    const named = namedCandidateIds(body, index);
    let canMention = new Set<string>();
    if (named.length > 0) {
      const record = await this.db.query.records.findFirst({ where: eq(records.id, recordId), columns: { databaseId: true } });
      // The SAME access question the notification asks at send time, so a person is never mentioned into a record they cannot open.
      canMention = new Set(await this.notificationsService.readableRecipients(workspaceId, record?.databaseId, recordId, named));
    }
    return applyTypedMentions(body, index, canMention);
  }

  /** The user mentions a stored comment carries, by name, for the write response. `converted` marks the ones this write made from typed names. */
  private async mentionReport(
    mentionIds: string[],
    converted: ReadonlyArray<{ user_id: string }>,
  ): Promise<Array<{ user_id: string; name: string; converted: boolean }>> {
    if (mentionIds.length === 0) return [];
    const rows = await this.db.query.user.findMany({ where: inArray(user.id, mentionIds), columns: { id: true, name: true } });
    const names = new Map(rows.map((r) => [r.id, r.name ?? 'someone']));
    const made = new Set(converted.map((c) => c.user_id));
    return mentionIds.map((id) => ({ user_id: id, name: names.get(id) ?? 'someone', converted: made.has(id) }));
  }

  async create(    workspaceId: string,
    recordId: string,
    body: CommentBody,
    authorId: string,
    source: ChangeSource = 'human',
    // #734 — same optional trailing pair every other write path (records,
    // documents) already accepts.
    agentId?: string,
    agentName?: string,
    /** Ticket #1481 — set by the API route only: read "@Full Name" typed into the text as a mention (see resolveTypedMentions). */
    opts: { resolveTypedMentions?: boolean } = {},
  ) {
    const typed = opts.resolveTypedMentions ? await this.resolveTypedMentions(workspaceId, recordId, authorId, body) : null;
    if (typed) body = typed.body;
    const { mentions } = await this.validateBody(workspaceId, body);

    const created = await this.db.transaction(async (tx) => {
      const [comment] = await tx
        .insert(comments)
        .values({ recordId, authorId, body, mentions, source, agentId, agentName })
        .returning();
      await tx.insert(activityEvents).values({
        workspaceId,
        recordId,
        actorId: authorId,
        type: 'comment.created',
        payload: { comment_id: comment!.id },
        source,
        // ticket #1132: the agent behind the comment, so the event reads like the comment row does (the run is stamped by default).
        agentId,
        agentName,
      });
      return comment!;
    });

    // #235 — resolve the mentioned users' names ONCE, then render the comment a
    // single time so email, inbox, and any future channel show identical text
    // with readable "@Name" mentions instead of a bare "@…".
    const mentionedUsers = mentions.length
      ? await this.db.query.user.findMany({
          where: inArray(user.id, mentions),
          columns: { id: true, name: true, email: true },
        })
      : [];
    const userNames = new Map(mentionedUsers.map((u) => [u.id, u.name ?? 'someone']));
    const rendered = renderCommentText(body, { userNames });
    // MN-049: in-app notifications — mentions first, then the rest of the thread.
    const snippet = truncateForPreview(rendered, 120);
    const record = await this.db.query.records.findFirst({ where: eq(records.id, recordId) });
    if (mentions.length > 0 && !(await this.inPersonalSpace(recordId))) {
      await this.notifyMentions(workspaceId, recordId, authorId, created.id, mentionedUsers, rendered);
      await this.notificationsService.notify({
        workspaceId,
        databaseId: record?.databaseId,
        recordId,
        actorId: authorId,
        type: 'mentioned',
        recipients: mentions,
        snippet,
      });
    }
    const participants = (await this.notificationsService.threadParticipants(recordId)).filter(
      (id) => !mentions.includes(id),
    );
    await this.notificationsService.notify({
      workspaceId,
      databaseId: record?.databaseId,
      recordId,
      actorId: authorId,
      type: 'commented',
      recipients: participants,
      snippet,
    });
    this.resyncMentions(workspaceId, recordId, authorId, source);
    // #1377 — emit-time and best-effort: a Slack subscription's failure never fails or slows the comment someone just wrote.
    void this.slackSubscriptions.onCommented({ workspaceId, recordId, commentId: created.id, authorId, source }).catch((error) => this.logger.warn(`slack subscription (comment) failed: ${String(error)}`));
    const agentWakes = await this.wakeMentionedAgents(workspaceId, recordId, authorId, created.id, body, source);
    return {
      id: created.id,
      body: created.body,
      source: created.source,
      agent_id: created.agentId,
      agent_name: created.agentName,
      // ticket #1132 - present only when the comment mentioned an agent: whether each was woken (see `wakeMentionedAgents`).
      ...(agentWakes.length > 0 ? { agent_wakes: agentWakes } : {}),
      // ticket #1481 - additive, present only when there is something to say: who this comment mentions (and which of them were typed
      // names this write turned into mentions), and the typed names it could not.
      ...mentionFields(await this.mentionReport(mentions, typed?.converted ?? []), typed?.warnings ?? []),
      created_at: created.createdAt,
    };
  }

  /**
   * ticket #1130 / ADR-0021 §1 — an @-mention of an AGENT in a comment wakes it. Done HERE, when the comment is written (emit time),
   * never by filtering what a reader sees later: a wake that is not created cannot leak. AgentWakesService.enqueue refuses unless the
   * author can read the record AND the agent, and the agent's owner can read the record; a record in a personal space never wakes
   * anything.
   *
   * ticket #1132 - an AGENT-authored comment wakes another agent only when it was written under a per-run credential, because that
   * is the one thing that carries a depth: the wake is created at the run's depth + 1, so a mention loop (A mentions B, B mentions A)
   * is cut by the same cap (`WAKE_MAX_DEPTH`) every other wake source obeys. An agent comment with no run behind it (an older agent
   * token, a server-run agent) has no depth to prove it is bounded, so it still wakes nothing. At the cap NO wake is created, and the
   * author (the agent) is told so in the response: `agent_wakes[].woken = false` with the reason, instead of the mention silently
   * doing nothing. Only the loop-guard reason is spelled out; every other refusal stays the 404-style non-answer `enqueue` gives.
   * Best-effort by design: waking an agent never fails the comment someone just wrote.
   */
  private async wakeMentionedAgents(
    workspaceId: string,
    recordId: string,
    authorId: string,
    commentId: string,
    body: CommentBody,
    source: ChangeSource,
  ): Promise<Array<{ agent_id: string; woken: boolean; message?: string }>> {
    if (!isBlocknoteCommentBody(body)) return [];
    let depth = 0;
    if (source === 'agent') {
      const run = currentRunStamp();
      if (!run) return [];
      depth = run.depth + 1;
    }
    const { agentIds } = collectMentions(body.doc);
    const out: Array<{ agent_id: string; woken: boolean; message?: string }> = [];
    for (const agentId of agentIds) {
      try {
        const result = await this.agentWakes.enqueue({
          workspaceId,
          agentId,
          reason: 'mention',
          recordId,
          requestedBy: authorId,
          depth,
          sourceKey: `mention:${commentId}:${agentId}`,
          detail: { comment_id: commentId },
          materialize: true,
        });
        if (result.outcome === 'skipped') {
          out.push({ agent_id: agentId, woken: false, ...(result.code === 'loop_guard' ? { message: result.message } : {}) });
        } else {
          out.push({ agent_id: agentId, woken: true });
        }
      } catch (error) {
        this.logger.warn(`@-mention wake for agent ${agentId} failed: ${String(error)}`);
        out.push({ agent_id: agentId, woken: false });
      }
    }
    return out;
  }

  private async notifyMentions(
    workspaceId: string,
    recordId: string,
    authorId: string,
    commentId: string,
    /** Already-loaded mentioned users (name for the shared render, email to send to). */
    mentioned: Array<{ id: string; name: string | null; email: string }>,
    /** The comment rendered once by the caller (#235) — email truncates the same
     * string the inbox snippet came from, so the two channels never diverge. */
    rendered: string,
  ) {
    const [record, author, prefs] = await Promise.all([
      this.db.query.records.findFirst({ where: eq(records.id, recordId) }),
      this.db.query.user.findFirst({ where: eq(user.id, authorId) }),
      this.preferences.notificationPrefsFor(mentioned.map((m) => m.id)),
    ]);
    const excerpt = truncateForPreview(rendered, 200);
    // #880 — email and the Slack mirror carry the comment text and the record title OUT of the app, so they ask at SEND time
    // whether each mentioned person can read this record (the in-app leg already does, in notify()).
    const readable = new Set(await this.notificationsService.readableRecipients(workspaceId, record?.databaseId, recordId, mentioned.map((m) => m.id)));
    let mentionMails = 0;
    for (const target of mentioned) {
      if (!readable.has(target.id)) continue;
      if (target.id === authorId) continue;
      // MN-103: the same "Mentions" toggle that gates the in-app notification
      // (NotificationsService.filterByPreference) doubles as the v1 email
      // opt-out — no separate unsubscribe flag/table needed for this ticket.
      if (prefs.get(target.id)?.mentioned === false) continue;
      await this.emailService.send(
        {
          kind: 'mention',
          to: target.email,
          actorName: author?.name ?? 'Someone',
          recordTitle: record?.title ?? 'a record',
          excerpt,
          url: commentDeepLink(env().WEB_URL, recordId, commentId),
        },
        workspaceId, // MN-194 — attributes this send's cost to the mentioning workspace
      );
      mentionMails += 1;
    }
    // #1174 — members-only and fixed by the product, so it runs as it always did; but if an agent's run credential wrote this
    // comment, the mail and the Slack mirror below are logged with the agent and the run.
    if (mentionMails > 0) {
      await logAgentOriginOutward(this.db, { workspaceId, recordId, recordTitle: record?.title, channel: 'mention_email', summary: `${mentionMails} mention email(s) to workspace members` }).catch(() => undefined);
    }

    // #268 — mirror the mention to the workspace's default Slack channel (channel
    // v1; per-user DM is blocked on Slack phase-2). Reuses the SAME shared render
    // as email/inbox. Best-effort: sendMessage throws when Slack isn't connected,
    // and we swallow it — a comment must never fail because Slack is down/unset.
    // #880: a channel's membership is not ours to know, so a record of a restricted database (or space) is never mirrored to it.
    if (record?.databaseId && (await this.access.isClosedToSomeMembers(workspaceId, record.databaseId))) return;
    // #1075 — the name, title and excerpt are user text: escaped, so `<!channel>` or `<https://evil|Click>` arrives as literal text.
    const slackText =
      `💬 *${escapeSlackText(author?.name ?? 'Someone')}* mentioned you on *${escapeSlackText(record?.title ?? 'a record')}*\n` +
      `> ${escapeSlackText(excerpt)}\n<${commentDeepLink(env().WEB_URL, recordId, commentId)}|Open in StoryOS>`;
    const mirrored = await this.slackService.sendMessage(workspaceId, { text: slackText }).then(() => true, () => false);
    if (mirrored) {
      await logAgentOriginOutward(this.db, { workspaceId, recordId, recordTitle: record?.title, channel: 'slack_mention_mirror', summary: 'mention mirrored to the workspace Slack channel' }).catch(() => undefined);
    }
  }

  async update(
    recordId: string,
    commentId: string,
    body: CommentBody,
    actorId: string,
    workspaceId: string,
    source: ChangeSource = 'human',
    /** Ticket #1481 — as for create(): the API route asks for typed "@Full Name" to be read as a mention. */
    opts: { resolveTypedMentions?: boolean } = {},
  ) {
    const comment = await this.getLive(recordId, commentId);
    if (comment.authorId !== actorId) throw new ForbiddenException('Only the author can edit a comment');
    const typed = opts.resolveTypedMentions ? await this.resolveTypedMentions(workspaceId, recordId, actorId, body) : null;
    if (typed) body = typed.body;
    const { mentions } = await this.validateBody(workspaceId, body);
    const [updated] = await this.db
      .update(comments)
      .set({ body, mentions, editedAt: new Date() })
      .where(eq(comments.id, commentId))
      .returning();
    this.resyncMentions(workspaceId, recordId, actorId, source);
    return {
      id: updated!.id,
      body: updated!.body,
      edited_at: updated!.editedAt,
      ...mentionFields(await this.mentionReport(mentions, typed?.converted ?? []), typed?.warnings ?? []),
    };
  }

  async remove(
    recordId: string,
    commentId: string,
    actorId: string,
    isAdmin: boolean,
    workspaceId?: string,
    source: ChangeSource = 'human',
  ) {
    const comment = await this.getLive(recordId, commentId);
    if (comment.authorId !== actorId && !isAdmin) {
      throw new ForbiddenException('Only the author or an admin can delete a comment');
    }
    // #1178 — after the author/admin check, before the write: an agent's own `delete` policy holds a run credential's delete (202).
    if (workspaceId) {
      await this.agentDeletes.holdIfAgentPolicy({
        workspaceId,
        kind: 'comment',
        actorId,
        recordId,
        label: 'a comment',
        params: { comment_id: commentId },
      });
    }
    await this.db.update(comments).set({ deletedAt: new Date() }).where(eq(comments.id, commentId));
    // A deleted comment's #mentions must drop their backlinks (#140).
    if (workspaceId) this.resyncMentions(workspaceId, recordId, actorId, source);
    return { deleted: true };
  }

  private async getLive(recordId: string, commentId: string) {
    const comment = await this.db.query.comments.findFirst({
      where: and(eq(comments.id, commentId), eq(comments.recordId, recordId), isNull(comments.deletedAt)),
    });
    if (!comment) throw new NotFoundException('Comment not found');
    return comment;
  }
}
