import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { relations, sources } from '../db/schema';
import { RelationsService } from '../relations/relations.service';
import { normalizeFieldMapping } from '../sources/field-mapping';
import { SourcesService } from '../sources/sources.service';
import { STRIPE_LINKS, type StripeLinkSpec } from './stripe-setup';

/** Links written per relation per run. The remainder is picked up by the next run (every pass finds what is still missing). */
const LINKS_PER_RELATION_PER_RUN = 2000;

type SourceRow = typeof sources.$inferSelect;

/**
 * Ticket #1470 — turns the Stripe ids a sync stores as TEXT (`customer_id` on a subscription, `invoice_id` on a payment, …) into real
 * relation links between the databases the guided setup created.
 *
 * It runs as the post-run step of every `stripe.*` source (registered with `SourcesService.registerPostRunHook`), after the run's
 * records have landed, and it is a set-based pass rather than a per-record event handler:
 *
 *   for each link spec that involves the source that just ran (as the many side OR as the one side):
 *     find every record on the many side that has an id in its foreign-key column, no link yet, and a target whose Stripe id equals it
 *     -> write the link.
 *
 * "No link yet" is the idempotence: running it twice, or after a re-sync, writes nothing new. It is also order-independent, which is
 * why the one side being involved matters: a payment synced before its invoice has nothing to point at that run, and is linked on the
 * run in which the invoice arrives. A foreign key goes from empty to a value and never changes (Stripe ids are immutable), so a link that
 * exists is never wrong, and removing links is deliberately not this pass's job.
 *
 * Wiring is not stored anywhere: it is found, each run, from the workspace's own `stripe.*` sources on the SAME connection (which
 * database holds which object, which column holds the foreign key, which column holds the Stripe id) and the relation between the two
 * databases in the documented direction. Whatever is not wired (a database the user did not create, a relation they deleted) is skipped.
 */
@Injectable()
export class StripeLinksService implements OnModuleInit {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly sources: SourcesService,
    private readonly relations: RelationsService,
  ) {}

  onModuleInit() {
    this.sources.registerPostRunHook('stripe.', (source) => this.afterRun(source));
  }

  async afterRun(source: SourceRow): Promise<Record<string, unknown>> {
    if (!source.connectionId) return {};
    const role = source.providerSource.replace(/^stripe\./, '');
    const specs = STRIPE_LINKS.filter((l) => l.from === role || l.to === role);
    if (specs.length === 0) return {};

    const siblings = await this.db.query.sources.findMany({
      where: and(eq(sources.workspaceId, source.workspaceId), eq(sources.connectionId, source.connectionId)),
    });
    // More than one source per role can exist on one connection (a second guided setup with another prefix, a test-mode copy): so every
    // role maps to a LIST, and a spec is applied to each (from, to) pair that actually has a relation between its two databases.
    const byRole = new Map<string, SourceRow[]>();
    for (const s of siblings) {
      if (!s.providerSource.startsWith('stripe.')) continue;
      const role = s.providerSource.slice('stripe.'.length);
      byRole.set(role, [...(byRole.get(role) ?? []), s]);
    }

    const linked: Record<string, number> = {};
    for (const spec of specs) {
      for (const from of byRole.get(spec.from) ?? []) {
        for (const to of byRole.get(spec.to) ?? []) {
          const n = await this.linkPair(source.workspaceId, spec, from, to, source.createdBy ?? 'source-sync');
          if (n !== null) linked[spec.key] = (linked[spec.key] ?? 0) + n;
        }
      }
    }
    return { links_written: linked };
  }

  /** Links written for one (from source, to source) pair, or null when the two databases are not related in the documented direction. */
  private async linkPair(workspaceId: string, spec: StripeLinkSpec, from: SourceRow, to: SourceRow, actorId: string): Promise<number | null> {
    const fkEntry = normalizeFieldMapping(from.fieldMapping as never)[spec.fk];
    if (!fkEntry) return null;
    const fkFieldId = fkEntry.fieldId;
    const toKeyFieldId = to.externalKeyFieldId;
    const relation = await this.db.query.relations.findFirst({
      where: and(eq(relations.databaseAId, from.targetDatabaseId), eq(relations.databaseBId, to.targetDatabaseId)),
    });
    if (!relation) return null;

    // One query finds every (from, to) pair that should be linked and is not. A Stripe id is unique per object, so a from-record has at
    // most one candidate target; DISTINCT ON guards the case of a duplicated id in a database the user edited by hand.
    const result = (await this.db.execute(sql`
      SELECT DISTINCT ON (f.id) f.id AS from_id, t.id AS to_id
      FROM records f
      JOIN records t
        ON t.database_id = ${to.targetDatabaseId}
       AND t.deleted_at IS NULL
       AND (t.values->>${toKeyFieldId}) = (f.values->>${fkFieldId})
      WHERE f.database_id = ${from.targetDatabaseId}
        AND f.deleted_at IS NULL
        AND COALESCE(f.values->>${fkFieldId}, '') <> ''
        AND NOT EXISTS (
          SELECT 1 FROM record_links l WHERE l.relation_id = ${relation.id} AND l.from_record_id = f.id
        )
      ORDER BY f.id, t.id
      LIMIT ${LINKS_PER_RELATION_PER_RUN}
    `)) as unknown as { rows?: Array<{ from_id: string; to_id: string }> };

    let written = 0;
    for (const row of result.rows ?? []) {
      await this.relations.replaceLinks(workspaceId, from.targetDatabaseId, row.from_id, relation.fieldAId, [row.to_id], actorId, 'automation');
      written += 1;
    }
    return written;
  }
}
