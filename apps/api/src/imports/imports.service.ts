import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { env } from '../config/env';
import type { Membership } from '../workspaces/workspace-access.guard';
import { CREDENTIAL_REFUSAL, carriesCredential, scrubCredentials } from './credential-guard';
import type { ImportContext, ImportSelection, ImportSource } from './import-source';
import { ImportSourceRegistry } from './import-source';
import { PREVIEW_TTL_MS, checkPreview, signPreview } from './preview-token';

const ROLE_RANK = { guest: 0, member: 1, admin: 2 } as const;

/**
 * Ticket #1503 — how much a source may have GROWN between the preview a person saw and the start they asked for, before the start is
 * refused. People keep working in the tool they are leaving, so an exact match would refuse every big board; but "I approved 120 cards" is
 * not "I approved 400". Growth beyond max(10, 10%) is refused with both numbers; shrinking is never refused (fewer than previewed is
 * within what was shown). One number, here, so a test can mutate it.
 */
export const GROWTH_TOLERANCE = { absolute: 10, fraction: 0.1 } as const;
export const MAX_ITEMS = 200;
export const MAX_INVITES = 50;
const MAX_PREVIEW_PEOPLE = 200;

export interface PreviewInput {
  source: string;
  items?: string[];
  options?: Record<string, string | number | boolean>;
}

const REFUSALS: Record<string, string> = {
  malformed: 'That is not a preview id. Make a preview first (action "preview"); start takes the preview_id it returns.',
  bad_signature: 'That preview id is not one this server issued. Make a preview first (action "preview").',
  expired: 'That preview has expired. Make a new preview (action "preview"), look at it again, and start from that one.',
  wrong_workspace: 'That preview was made in another workspace. Make a preview in this workspace first.',
  wrong_person: 'That preview was made by someone else. Nobody starts an import from another person\'s preview: make your own preview first.',
  wrong_source: 'That preview is for a different source than the one you named. Make a preview of this source first.',
};

@Injectable()
export class ImportsService {
  constructor(private readonly registry: ImportSourceRegistry) {}

  private ctx(membership: Membership, userId: string): ImportContext {
    return { membership, workspaceId: membership.workspaceId, userId };
  }

  private source(key: string): ImportSource {
    const source = this.registry.get(key);
    if (!source) {
      const known = this.registry.all().map((s) => s.key);
      throw new NotFoundException(`Unknown import source "${key.slice(0, 40)}". ${known.length ? `Sources: ${known.join(', ')}.` : 'No source can be imported from in this deployment.'}`);
    }
    return source;
  }

  /** The SAME refusal the screen gives (WorkspaceAccessGuard's), and before the adapter is touched. */
  private assertRole(source: ImportSource, membership: Membership): void {
    if (ROLE_RANK[membership.role] < ROLE_RANK[source.minRole]) throw new ForbiddenException(`Requires ${source.minRole} role`);
  }

  /** The page where the person connects the tool. This and the sentence round it are ALL a not-connected answer carries. */
  connectUrl(source: ImportSource, workspaceId: string): string {
    return `${env().WEB_URL}/w/${workspaceId}/settings/integrations/${source.connectPath}`;
  }

  private async assertConnected(source: ImportSource, ctx: ImportContext): Promise<void> {
    if (await source.isConnected(ctx)) return;
    throw new ConflictException(`${source.label} is not connected in this workspace. Connect it here, then ask again: ${this.connectUrl(source, ctx.workspaceId)}`);
  }

  async sources(membership: Membership, userId: string) {
    const ctx = this.ctx(membership, userId);
    const out = [];
    for (const source of this.registry.all()) {
      const allowed = ROLE_RANK[membership.role] >= ROLE_RANK[source.minRole];
      // A role that cannot use a source is not told whether the tool is connected: that is the screen's own rule (its settings are admin-only).
      if (!allowed) {
        out.push({ source: source.key, label: source.label, allowed: false, requires_role: source.minRole });
        continue;
      }
      const connected = await source.isConnected(ctx);
      out.push({
        source: source.key,
        label: source.label,
        allowed: true,
        connected,
        selection: source.selection,
        can_invite: Boolean(source.canInvite),
        ...(connected ? {} : { connect_url: this.connectUrl(source, membership.workspaceId) }),
      });
    }
    return { sources: out };
  }

  async list(membership: Membership, userId: string, key: string) {
    const source = this.source(key);
    this.assertRole(source, membership);
    const ctx = this.ctx(membership, userId);
    await this.assertConnected(source, ctx);
    const items = await source.list(ctx);
    return scrubCredentials({ source: source.key, selection: source.selection, items });
  }

  /** Validates a selection against the source's own kind of selection. Throws before anything is read. */
  private selection(source: ImportSource, input: { items?: string[]; options?: Record<string, string | number | boolean> }): ImportSelection {
    const items = [...new Set(input.items ?? [])];
    const options = input.options ?? {};
    if (carriesCredential(options) || carriesCredential(items)) throw new BadRequestException(CREDENTIAL_REFUSAL);
    if (items.length > MAX_ITEMS) throw new UnprocessableEntityException(`Choose at most ${MAX_ITEMS} things to import at once.`);
    if (source.selection === 'all_configured' && items.length > 0) {
      throw new UnprocessableEntityException(`${source.label} imports what its settings page says; it cannot be narrowed here. Leave \`items\` out, or change the choice on its settings page.`);
    }
    if (source.selection === 'items' && items.length === 0) {
      throw new UnprocessableEntityException(`Say what to import: pass \`items\`, ids from the list of ${source.label}. Nothing was read.`);
    }
    return { items, options };
  }

  async preview(membership: Membership, userId: string, input: PreviewInput) {
    const source = this.source(input.source);
    this.assertRole(source, membership);
    const ctx = this.ctx(membership, userId);
    const selection = this.selection(source, input);
    await this.assertConnected(source, ctx);
    const { people: named, ...result } = scrubCredentials(await source.preview(ctx, selection));
    // Only a person NAMED by the source can ever be invited, so the preview carries the names a start will accept (capped, and so is the id).
    const people = source.canInvite ? (named ?? []).slice(0, MAX_PREVIEW_PEOPLE) : [];
    const exp = Date.now() + PREVIEW_TTL_MS;
    const previewId = signPreview({ ws: membership.workspaceId, uid: userId, src: source.key, items: selection.items, opts: selection.options, total: result.total, people, exp });
    return { preview_id: previewId, expires_at: new Date(exp).toISOString(), source: source.key, writes_nothing: true, ...result, ...(source.canInvite ? { people } : {}) };
  }

  async start(membership: Membership, userId: string, input: { preview_id: string; source?: string; invite_people?: string[] }, now = Date.now()) {
    // The preview first, and by itself: a start with no valid preview does not even reveal whether the source exists or is connected.
    const checked = checkPreview(input.preview_id, { ws: membership.workspaceId, uid: userId, src: input.source }, now);
    if (!checked.ok) throw new UnprocessableEntityException(`${REFUSALS[checked.reason]} Nothing was written.`);
    const claims = checked.claims;
    const source = this.source(claims.src);
    this.assertRole(source, membership);
    const ctx = this.ctx(membership, userId);
    await this.assertConnected(source, ctx);
    const selection: ImportSelection = { items: claims.items, options: claims.opts };

    // Nobody is invited unless the caller named them, one by one, and the source named them first.
    const invite = [...new Set((input.invite_people ?? []).map((n) => n.trim()))];
    if (invite.length > 0) {
      if (!source.canInvite) throw new UnprocessableEntityException(`${source.label} cannot invite people during an import. Leave \`invite_people\` out. Nothing was written.`);
      if (invite.length > MAX_INVITES) throw new UnprocessableEntityException(`Name at most ${MAX_INVITES} people to invite. Nothing was written.`);
      const named = new Set(claims.people);
      const unknown = invite.filter((n) => !n || !named.has(n));
      if (unknown.length) throw new UnprocessableEntityException(`These names are not people the preview found in ${source.label}: ${unknown.slice(0, 5).map((n) => JSON.stringify(n.slice(0, 60))).join(', ')}. Invite only people the preview named, each by name. Nothing was written.`);
    }

    // The source may have grown since the person looked.
    if (source.recheck && claims.total !== null) {
      const { total } = await source.recheck(ctx, selection);
      if (total === null) throw new ConflictException(`${source.label} would not say how much it holds now, so the preview cannot be trusted. Make a new preview. Nothing was written.`);
      const room = Math.max(GROWTH_TOLERANCE.absolute, Math.ceil(claims.total * GROWTH_TOLERANCE.fraction));
      if (total > claims.total + room) {
        throw new ConflictException(`${source.label} has changed since the preview: it showed ${claims.total}, it holds ${total} now. Make a new preview and look at it again. Nothing was written.`);
      }
    }

    const run = await source.start(ctx, { ...selection, invitePeople: invite, previewTotal: claims.total });
    return scrubCredentials({ source: source.key, ...run, invited: invite });
  }

  async status(membership: Membership, userId: string, key: string, runId: string) {
    const source = this.source(key);
    this.assertRole(source, membership);
    return scrubCredentials({ source: source.key, run_id: runId, ...(await source.status(this.ctx(membership, userId), runId)) });
  }

  async report(membership: Membership, userId: string, key: string, runId: string) {
    const source = this.source(key);
    this.assertRole(source, membership);
    return scrubCredentials({ source: source.key, run_id: runId, ...(await source.report(this.ctx(membership, userId), runId)) });
  }
}
