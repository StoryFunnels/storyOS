import { BadRequestException, ConflictException, Inject, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { fields as fieldsTable } from '../db/schema';
import { DEFAULT_SOURCE_RECURRENCE, type SourceRecurrence } from '@storyos/schemas';
import { ConnectionsService } from '../connections/connections.service';
import { DatabasesService } from '../databases/databases.service';
import { FieldsService } from '../fields/fields.service';
import { RecordsService } from '../records/records.service';
import { RelationsService } from '../relations/relations.service';
import { STRIPE_ROLES, type StripeRole } from '../sources/providers/stripe';
import { SourcesService } from '../sources/sources.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import {
  STRIPE_DATABASES,
  STRIPE_LINKS,
  STRIPE_MATCHED_SIDE_NAME,
  STRIPE_MATCH_RULES,
  type StripeDatabaseDef,
  type StripeFieldDef,
} from './stripe-setup';

export interface StripeSetupInput {
  space_id: string;
  connection_id: string;
  /** Which Stripe objects to bring in. Default: all seven. */
  objects?: StripeRole[];
  /** Prefix for the created database names (e.g. "Test" for a test-mode key), so two Stripe accounts do not collide. */
  name_prefix?: string;
  /** How often every source syncs. Default: daily at 09:00 UTC. `{ kind: 'hourly', minute }` is the frequent option. */
  recurrence?: SourceRecurrence;
  /** Match Stripe customers onto an EXISTING database (Clients, Companies) by email instead of creating a Customers database. */
  match_customers?: { database_id: string; email_field_id: string };
  /** ISO 4217 code: when set, amount columns are formatted as that currency. Omit it for plain numbers (an account billing in several currencies). */
  display_currency?: string;
}

export interface StripeSetupResult {
  space_id: string;
  databases: Partial<Record<StripeRole, string>>;
  relations: Array<{ key: string; id: string; field_a_id: string; field_b_id: string }>;
  sources: Array<{ role: StripeRole; source_id: string | null; attached: boolean; error?: string }>;
  recurrence: SourceRecurrence;
  customer_match: null | { database_id: string; email_field_id: string; rules: string[] };
  notes: string[];
}

/**
 * Ticket #1470 — the Stripe guided setup. One call: validate the connection, create the databases for the chosen objects with their
 * columns, wire the relations (many side first, as `STRIPE_LINKS` documents), attach one source per database on the chosen schedule.
 *
 * What it deliberately does NOT do: sync. Each source's first run is the ordinary scheduler's (or "Sync now" on that source), so the
 * setup call returns quickly however large the Stripe account is, and a failed first run is shown where every other failed run is.
 *
 * Modelled on `ShopifyCatalogueService.provision` (a best-effort source attach: a failure to attach one source never loses the
 * databases), with the schedule going through the existing `sources.create({ recurrence })` and never a scheduler of its own.
 */
@Injectable()
export class StripeSetupService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly databases: DatabasesService,
    private readonly fields: FieldsService,
    private readonly records: RecordsService,
    private readonly relations: RelationsService,
    private readonly sources: SourcesService,
    private readonly connections: ConnectionsService,
  ) {}

  async provision(membership: Membership, actorId: string, input: StripeSetupInput): Promise<StripeSetupResult> {
    const workspaceId = membership.workspaceId;
    const notes: string[] = [];

    // 1. Everything that can be refused is refused BEFORE a single database exists.
    const { provider } = await this.connections.getDecryptedAuth(workspaceId, input.connection_id);
    if (provider !== 'stripe') {
      throw new BadRequestException(`This setup needs a "stripe" connection, not "${provider}". Connect Stripe first (a restricted, read-only key).`);
    }
    const wanted = new Set<StripeRole>(input.objects?.length ? input.objects : STRIPE_ROLES);
    const match = input.match_customers;
    if (match) wanted.add('customers'); // the matched database IS the customers side
    const recurrence = input.recurrence ?? DEFAULT_SOURCE_RECURRENCE;
    const currency = input.display_currency?.trim().toUpperCase();
    if (currency !== undefined && !/^[A-Z]{3}$/.test(currency)) {
      throw new UnprocessableEntityException('display_currency must be a three-letter currency code such as USD');
    }
    const prefix = input.name_prefix?.trim() ? `${input.name_prefix.trim()} ` : '';

    let matched: { databaseId: string; emailFieldId: string } | null = null;
    if (match) {
      await this.databases.assertAccess(membership, match.database_id, 'creator');
      const defs = await this.records.fieldDefs(match.database_id);
      const email = defs.find((d) => d.id === match.email_field_id);
      if (!email) throw new UnprocessableEntityException('email_field_id is not a field of that database');
      if (email.type !== 'email' && email.type !== 'text') {
        throw new UnprocessableEntityException('The field used for matching must be an email or text field');
      }
      const customerDef = STRIPE_DATABASES.find((d) => d.role === 'customers')!;
      const named = await this.db.query.fields.findMany({
        where: and(eq(fieldsTable.databaseId, match.database_id), isNull(fieldsTable.deletedAt)),
        columns: { displayName: true },
      });
      const taken = new Set(named.map((d) => d.displayName.toLowerCase()));
      const clash = customerDef.fields.filter((f) => f.stripe_only).find((f) => taken.has(f.display_name.toLowerCase()));
      if (clash) {
        throw new ConflictException(`That database already has a field called "${clash.display_name}". Rename it first, so the setup does not guess which one is Stripe's.`);
      }
      matched = { databaseId: match.database_id, emailFieldId: match.email_field_id };
    }

    // 2. Databases + fields + field mapping, per chosen role.
    const dbIdByRole: Partial<Record<StripeRole, string>> = {};
    const mappingByRole: Partial<Record<StripeRole, { fieldMapping: Record<string, string>; externalKeyFieldId: string }>> = {};
    for (const def of STRIPE_DATABASES.filter((d) => wanted.has(d.role))) {
      const isMatched = def.role === 'customers' && matched !== null;
      const databaseId = isMatched
        ? matched!.databaseId
        : (await this.databases.create(membership, { space_id: input.space_id, name: `${prefix}${def.name}`, icon: def.icon })).id;
      dbIdByRole[def.role] = databaseId;
      mappingByRole[def.role] = await this.createFields(def, databaseId, isMatched, currency);
    }

    // 3. Relations: the many side is side A.
    const relationsOut: StripeSetupResult['relations'] = [];
    for (const link of STRIPE_LINKS) {
      const a = dbIdByRole[link.from];
      const b = dbIdByRole[link.to];
      if (!a || !b) continue;
      const bIsMatched = link.to === 'customers' && matched !== null;
      const rel = await this.relations.create(membership, {
        database_a_id: a,
        database_b_id: b,
        cardinality: 'one_to_many',
        field_a_name: bIsMatched ? STRIPE_MATCHED_SIDE_NAME.customers : link.field_a_name,
        field_b_name: bIsMatched ? STRIPE_MATCHED_SIDE_NAME[link.from] : link.field_b_name,
      });
      relationsOut.push({ key: link.key, id: rel.id, field_a_id: rel.field_a.id, field_b_id: rel.field_b.id });
    }

    // 4. Sources — best-effort, like Shopify's: one that cannot attach must not lose the databases or the others.
    const sourcesOut: StripeSetupResult['sources'] = [];
    for (const def of STRIPE_DATABASES.filter((d) => wanted.has(d.role))) {
      const map = mappingByRole[def.role]!;
      try {
        const config: Record<string, unknown> =
          def.role === 'customers' && matched ? { match_existing: { key: 'email', field_id: matched.emailFieldId } } : {};
        const created = await this.sources.create(
          workspaceId,
          dbIdByRole[def.role]!,
          {
            name: `Stripe — ${def.role}`,
            connection_id: input.connection_id,
            provider_source: `stripe.${def.role}`,
            config,
            field_mapping: map.fieldMapping,
            external_key_field_id: map.externalKeyFieldId,
            recurrence,
          },
          actorId,
        );
        sourcesOut.push({ role: def.role, source_id: created.id, attached: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sourcesOut.push({ role: def.role, source_id: null, attached: false, error: message });
        notes.push(`Could not attach the ${def.role} source automatically — add it from the database. (${message})`);
      }
    }

    notes.push('Nothing has synced yet: each source runs on its schedule, or use "Sync now" on it. The first run copies everything; later runs only what changed.');
    if (!currency) notes.push('Amounts are plain numbers in each row\'s own currency (see the Currency column). Set display_currency to format them as one currency.');
    return {
      space_id: input.space_id,
      databases: dbIdByRole,
      relations: relationsOut,
      sources: sourcesOut,
      recurrence,
      customer_match: matched ? { database_id: matched.databaseId, email_field_id: matched.emailFieldId, rules: STRIPE_MATCH_RULES } : null,
      notes,
    };
  }

  /** Create the columns of one database and return the source's field mapping. In a MATCHED database only the Stripe-only columns are added. */
  private async createFields(
    def: StripeDatabaseDef,
    databaseId: string,
    matchedExisting: boolean,
    currency: string | undefined,
  ): Promise<{ fieldMapping: Record<string, string>; externalKeyFieldId: string }> {
    const titleFieldId = matchedExisting ? null : await this.titleFieldId(databaseId);
    const fieldMapping: Record<string, string> = {};
    let externalKeyFieldId: string | undefined;
    for (const f of def.fields) {
      if (matchedExisting && !f.stripe_only) continue;
      if (f.to_name) {
        fieldMapping[f.external_key] = titleFieldId!;
        continue;
      }
      const field = (await this.fields.create(databaseId, {
        display_name: f.display_name,
        type: f.type,
        config: this.configFor(f, currency),
      })) as { id: string };
      fieldMapping[f.external_key] = field.id;
      if (f.is_key) externalKeyFieldId = field.id;
    }
    if (!externalKeyFieldId) throw new Error(`Stripe "${def.role}" has no external-key field`);
    return { fieldMapping, externalKeyFieldId };
  }

  private configFor(f: StripeFieldDef, currency: string | undefined): Record<string, unknown> {
    if (f.type === 'date') return { include_time: true };
    if (f.type === 'number' && f.money && currency) return { format: 'currency', currency_code: currency };
    return {};
  }

  private async titleFieldId(databaseId: string): Promise<string> {
    const defs = await this.records.fieldDefs(databaseId);
    const title = defs.find((d) => d.type === 'title');
    if (!title) throw new Error('Database has no title field');
    return title.id;
  }
}
