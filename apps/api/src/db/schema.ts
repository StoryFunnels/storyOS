import { sql } from 'drizzle-orm';
import { currentCredentialId, currentRunStamp } from '../common/credential-context';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * System schema — the schema-of-schemas lives in docs/architecture/meta-model.md.
 * This file grows ticket by ticket; MN-004 lands the tenancy layer.
 *
 * Note on user ids: better-auth (MN-006) owns the users table and uses text ids,
 * so every reference to a user is `text`, while our own resources use uuid.
 */

export * from './auth-schema';

/**
 * #31 (version history C2) — WHO caused a change, as a badge on every captured
 * event. An enum rather than free text so the timeline UI and the audit-log
 * filters stay cheap, and `human` is the default so existing session writes
 * stay correct without touching every call site.
 *
 * Ticket #1363 added `import`: history written by an importer that replays what happened in the system it reads from. It is its
 * own value because labelling it `automation` would say an automation did something it did not (Otto's ruling, ticket #1362).
 */
export const changeSource = pgEnum('change_source', ['human', 'agent', 'automation', 'mcp', 'import']);
/** #390 — the write's PROVENANCE. Orthogonal to `actorUserId`, which stays the person. */
export type ChangeSource = (typeof changeSource.enumValues)[number];

export const membershipRole = pgEnum('membership_role', ['admin', 'member', 'guest']);
export const membershipStatus = pgEnum('membership_status', ['pending', 'active']);

/** Graded scope access for guests (ADR-0007, connected-data model). */
/**
 * The graded scope ladder (ADR-0007, extended by MN-121). `contributor` sits
 * between commenter and editor: read + create + update records, but NO delete.
 * It is NOT the billing boundary: guests are always free (ticket #1258, see AccessService.isBillable).
 */
export const accessRole = pgEnum('access_role', [
  'viewer',
  'commenter',
  'contributor',
  'editor',
  'creator',
  /** Ticket #1425 — appended last (additive): an explicit "No access" personal exception. Never on a team grant or a record. */
  'none',
]);

export const fieldType = pgEnum('field_type', [
  'id',
  'title',
  'text',
  'rich_text',
  'number',
  'checkbox',
  'date',
  'select',
  'multi_select',
  // #172: single-status field (single-select-like); one-per-database enforced in the service layer.
  'workflow',
  'url',
  'email',
  'color',
  'user',
  // #391: files as a COLUMN, not just the record-level bag. The value is an
  // ordered array of attachment ids; membership lives on `attachments.field_id`.
  'attachment',
  'relation',
  'lookup',
  'rollup',
  'button',
  'formula',
  // #571 — a field computed by an LLM call, not typed or aggregated.
  'ai',
  'created_at',
  'updated_at',
  'created_by',
]);

export const viewType = pgEnum('view_type', [
  'table',
  'board',
  'calendar',
  'gallery',
  'list',
  'feed',
  'timeline',
  'form',
  'dashboard',
]);

/** Side "a" is the "many" side for one_to_many (meta-model §Relation). */
export const relationCardinality = pgEnum('relation_cardinality', ['one_to_many', 'many_to_many']);

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  /** #400 — one line: what this company is doing here. Null = never described. */
  description: text('description'),
  settings: jsonb('settings').notNull().default({}),
  /**
   * #650 AC1 — onboarding-milestone nudge emails, one sent-at column per
   * milestone (same atomic claim-then-act shape as billingSubscriptions'
   * trialReminder23/29SentAt — see OnboardingNudgeService). Null = not yet
   * sent (or the milestone has already been reached and never will be).
   */
  onboardingNudgeGuestInvitedSentAt: timestamp('onboarding_nudge_guest_invited_sent_at', { withTimezone: true }),
  onboardingNudgeSecondDatabaseSentAt: timestamp('onboarding_nudge_second_database_sent_at', { withTimezone: true }),
  onboardingNudgeFormPublishedSentAt: timestamp('onboarding_nudge_form_published_sent_at', { withTimezone: true }),
  /**
   * #650 AC2 — fired ONCE per workspace lifetime, on the first of three real
   * events (a blocked Free seat-add, a Pro workspace reaching 5 billable
   * seats, or a Free/Pro workspace's 5th database) — see SalesSignalService.
   * `salesSignalReason` records WHICH one, so AdminWorkspaceSummary's flag is
   * actionable rather than a bare boolean. Null = not yet fired.
   */
  salesSignalSentAt: timestamp('sales_signal_sent_at', { withTimezone: true }),
  salesSignalReason: text('sales_signal_reason'),
  /**
   * #817 — set ONCE, when `workspace_activated` is claimed (see
   * WorkspaceActivationEventsService). Doubles as the exactly-once guard: the
   * sweep only ever considers workspaces where this is null. Released (set back to
   * null) if the analytics send itself fails, so an outage delays the event
   * instead of losing it. Never set on an instance with analytics unconfigured.
   */
  activatedAt: timestamp('activated_at', { withTimezone: true }),
  ...timestamps,
});

/**
 * #742 finding 04 — a presentational-only tier ABOVE spaces in the sidebar
 * (Otto's 2026-09-24 ruling: "Groups are presentational only, with no access
 * semantics, so they are not a container in the sense line 68 forbids").
 * Deliberately the same shape as `spaceFolders` below (named, coloured,
 * ordered, workspace-scoped) rather than a denormalized column on `spaces` —
 * a group is an entity with its own identity (rename, reorder, delete), not
 * a per-space attribute.
 *
 * NO ACCESS CHECK MAY EVER KEY ON THIS TABLE (the tripwire from D1/S2). Grep
 * `apps/api/src/access/` for "group" before touching this again — if that
 * grep stops coming back empty, the tripwire has fired and this needs to go
 * to Otto before another line is written.
 */
export const spaceGroups = pgTable('space_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  color: text('color'),
  position: integer('position').notNull().default(0),
  ...timestamps,
});

export const spaces = pgTable(
  'spaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** URL/API-safe handle, unique per workspace. Namespaces database slugs (MN-153). */
    slug: text('slug').notNull(),
    icon: text('icon'),
    color: text('color'),
    /** #742 finding 04 — optional presentational group; null = ungrouped, rendered
     *  at the top level exactly as spaces are today. Deleting the group falls the
     *  space back to ungrouped rather than cascading (same shape as folderId below). */
    groupId: uuid('group_id').references(() => spaceGroups.id, { onDelete: 'set null' }),
    /** #400 — one line: what this area of work is. Null = never described. */
    description: text('description'),
    position: integer('position').notNull().default(0),
    /**
     * #291 — a PERSONAL space: visible only to `ownerUserId`, including to admins
     * (#290 decided no admin bypass). Excluded from the workspace export.
     *
     * The flag and the owner travel together: `personal` is what every access check
     * branches on, `ownerUserId` is who may see it. A personal row without an owner
     * would be visible to nobody and unreachable, so the two are set as a pair.
     */
    personal: boolean('personal').notNull().default(false),
    /**
     * #943 / ADR-0018 — a RESTRICTED space is visible to members only through an access grant (admins always see it; a guest
     * is closed out of everything by default anyway). false (the default) is exactly today's behaviour: every member sees
     * and edits it. The model lives in `AccessService`; nothing else should read this column to decide access.
     */
    restricted: boolean('restricted').notNull().default(false),
    /** Plain text like `createdBy` — the auth `user` table isn't in this schema, and
     *  #291 requires an EXPLICIT hard delete on member removal, not a DB cascade. */
    ownerUserId: text('owner_user_id'),
    /**
     * #453 — structural soft-delete. Same shape as `fields`/`records`/
     * `spaceDocuments`/`comments`: nullable, no default, no companion
     * `deletedBy`. Deleting a space marks this instead of removing the row, and
     * cascades the same mark onto every live database/view/document beneath it
     * (see `SpacesService.remove`) — so nothing under a soft-deleted space is
     * silently orphaned-but-live. Every read filters via `notDeleted()`
     * (`apps/api/src/db/soft-delete.ts`), the ONE place this predicate lives.
     */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('spaces_workspace_slug_uq').on(t.workspaceId, t.slug),
    // One personal space per user per workspace.
    uniqueIndex('spaces_workspace_owner_uq')
      .on(t.workspaceId, t.ownerUserId)
      .where(sql`${t.personal}`),
  ],
);

export const memberships = pgTable(
  'memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    role: membershipRole('role').notNull(),
    status: membershipStatus('status').notNull().default('active'),
    invitedBy: text('invited_by'),
    ...timestamps,
  },
  (t) => [uniqueIndex('memberships_workspace_user_uq').on(t.workspaceId, t.userId)],
);

/**
 * Ticket #1425 — TEAMS. A workspace-scoped group of people that a space or database can be shared with (ADR-0019). A team is not
 * a role and not a person: it has no access of its own; it only carries `access_grants` rows whose subject is the team.
 * Names are unique per workspace, case-insensitively, so two "Group" teams cannot be told apart in a Share dialog.
 */
export const teams = pgTable(
  'teams',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdBy: text('created_by'),
    ...timestamps,
  },
  (t) => [uniqueIndex('teams_workspace_name_uq').on(t.workspaceId, sql`lower(${t.name})`)],
);

/** Ticket #1425 — a person in a team. A person can be in several teams. `user_id` is plain text like `memberships.user_id` (no FK to the auth table). */
export const teamMembers = pgTable(
  'team_members',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index('team_members_user_idx').on(t.userId)],
);

export const accessGrants = pgTable(
  'access_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /**
     * Ticket #1425 — the SUBJECT is a person (`userId`) XOR a team (`teamId`), enforced by `access_grants_subject_xor`. Every grant that
     * existed before teams has a user and no team, so nothing about them changed.
     */
    userId: text('user_id'),
    /** Ticket #1425 — a TEAM grant: space or database scope only (`access_grants_team_scope`), never a record. Cascades with the team. */
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    /**
     * Ticket #1425 — an EXPLICIT EXCEPTION: this personal grant wins over the person's team grants on the same scope, even when it is
     * lower. Only a personal grant can be one (`access_grants_exception_personal`). false is the plain "add this person" grant, which
     * only ever adds (the max rule).
     */
    overridesTeams: boolean('overrides_teams').notNull().default(false),
    /**
     * Exactly one of spaceId/databaseId/recordId — enforced by a CHECK, not just
     * the service (MN-125, widened by #472). Highest grant wins across all three:
     * `AccessService.effectiveForRecord` takes the max rank among a matching
     * space grant, a matching database grant, and a matching record grant.
     */
    spaceId: uuid('space_id').references(() => spaces.id, { onDelete: 'cascade' }),
    /**
     * MN-125: this had NO foreign key while spaceId did, so a grant survived its
     * database being deleted — a dangling row that could match a recycled id.
     */
    databaseId: uuid('database_id').references(() => databases.id, { onDelete: 'cascade' }),
    /**
     * #472 — record-scoped grants. Same MN-125 lesson applied on arrival rather
     * than learned again: a real FK (a dangling grant matching a recycled record
     * id is exactly the databaseId bug repeating a third time), cascaded so
     * deleting the record removes its grants rather than orphaning them.
     */
    recordId: uuid('record_id').references(() => records.id, { onDelete: 'cascade' }),
    role: accessRole('role').notNull(),
    createdBy: text('created_by'),
    ...timestamps,
  },
  (t) => [
    index('access_grants_user_idx').on(t.workspaceId, t.userId),
    index('access_grants_team_idx').on(t.workspaceId, t.teamId),
    /** Ticket #1425 — the team counterparts of the three partial uniques below: one grant per (team, scope), so a revoke removes it. */
    uniqueIndex('access_grants_team_space_uq')
      .on(t.teamId, t.spaceId)
      .where(sql`${t.teamId} IS NOT NULL AND ${t.spaceId} IS NOT NULL`),
    uniqueIndex('access_grants_team_database_uq')
      .on(t.teamId, t.databaseId)
      .where(sql`${t.teamId} IS NOT NULL AND ${t.databaseId} IS NOT NULL`),
    /**
     * MN-125: the upsert was a read-then-write with nothing backing it, so two
     * concurrent grants on the same scope produced duplicate rows. Reads took a
     * max and so failed safe — but deleteGrant removed only ONE row, meaning
     * revoking access reported success while access silently persisted. A
     * security control that says "done" and does nothing is the dangerous half.
     *
     * Partial indexes because exactly one column is non-null per row.
     */
    uniqueIndex('access_grants_user_space_uq')
      .on(t.userId, t.spaceId)
      .where(sql`${t.spaceId} IS NOT NULL`),
    uniqueIndex('access_grants_user_database_uq')
      .on(t.userId, t.databaseId)
      .where(sql`${t.databaseId} IS NOT NULL`),
    /** #472 — third scope, matching the two above exactly. */
    uniqueIndex('access_grants_user_record_uq')
      .on(t.userId, t.recordId)
      .where(sql`${t.recordId} IS NOT NULL`),
    /**
     * #472 — widened from "exactly one of two" to "exactly one of three". The
     * `(a IS NULL) <> (b IS NULL)` idiom the two-column version used only
     * expresses exactly-one-of-two; it doesn't extend to three columns by
     * chaining more `<>`s (that tests parity, not "exactly one"), so this
     * counts non-null columns instead — the general form.
     */
    check(
      'access_grants_scope_xor',
      sql`(CASE WHEN ${t.spaceId} IS NULL THEN 0 ELSE 1 END) + (CASE WHEN ${t.databaseId} IS NULL THEN 0 ELSE 1 END) + (CASE WHEN ${t.recordId} IS NULL THEN 0 ELSE 1 END) = 1`,
    ),
    /** Ticket #1425 — the subject is exactly one of a person or a team (the `access_grants_scope_xor` precedent, two-way form). */
    check('access_grants_subject_xor', sql`(${t.userId} IS NULL) <> (${t.teamId} IS NULL)`),
    /** Ticket #1425 — a team is shared a space or a database, never one record. */
    check('access_grants_team_scope', sql`${t.teamId} IS NULL OR ${t.recordId} IS NULL`),
    /** Ticket #1425 — only a personal grant can be an exception that overrides teams. */
    check('access_grants_exception_personal', sql`NOT ${t.overridesTeams} OR ${t.teamId} IS NULL`),
  ],
);

/** Named collapsible containers inside a space, for sidebar IA (MN-096). */
export const spaceFolders = pgTable('space_folders', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  spaceId: uuid('space_id')
    .notNull()
    .references(() => spaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  icon: text('icon'),
  position: integer('position').notNull().default(0),
  ...timestamps,
});

export const databases = pgTable(
  'databases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Denormalized from space for cheap workspace scoping on every query. */
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    /** Optional sidebar folder (MN-096); null = at the space root. */
    folderId: uuid('folder_id').references(() => spaceFolders.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    icon: text('icon'),
    color: text('color'),
    /**
     * #400 — one line: what belongs in this table. Null = never described.
     *
     * NOT related to `descriptionHidden`/`descriptionOrder` below, despite the
     * shared prefix. Those configure the RECORD description (#310) — a versioned
     * `documents` row rendered on each record's page. This column is the
     * DATABASE's own purpose line, read by `list_databases`/`describe_database`
     * so an agent knows what a table is FOR without inferring it from column
     * names. Two unrelated concepts, adjacent by an accident of naming.
     */
    description: text('description'),
    apiSlug: text('api_slug').notNull(),
    position: integer('position').notNull().default(0),
    /** Allocator for per-database sequential public record numbers (MN-087). */
    recordCounter: integer('record_counter').notNull().default(0),
    /**
     * #310 — the record DESCRIPTION as a positioned, optional element.
     *
     * The description is a `documents` row (versioned, optimistic-concurrency), NOT a
     * field, so it has no field config to carry `entity_order`/`entity_hidden` like
     * every other body element. These two columns are that missing config, and they
     * live on the database because "does this database want descriptions" and "where
     * does it sit" are schema decisions, not per-viewer preferences.
     *
     * `descriptionOrder` null = keep the historical position (after all body fields).
     */
    descriptionHidden: boolean('description_hidden').notNull().default(false),
    descriptionOrder: integer('description_order'),
    /**
     * #317/#318/#319 — provisioned by a service, not by a user.
     *
     * System databases (the Members projection, the Agentic OS pack's Agents /
     * Runs / Agent Triggers) deliberately reuse the ordinary
     * databases/records/fields tables, and until now the only way to recognise
     * one was its DISPLAY NAME. That made the name load-bearing, so a user who
     * created their own database called "Members" collided with the projection:
     * its schema was mutated, colleagues' personal data was written into user
     * content, and member removals stopped tombstoning (#318).
     *
     * The flag is the identity now. Names are free text again — call a database
     * whatever you like. Mirrors `fields.isSystem`.
     */
    isSystem: boolean('is_system').notNull().default(false),
    /**
     * #1063 — WHICH system database this is (`agents` | `agent_triggers` | `agent_runs` | `members` | `time_off`), null for every user database.
     * The flag above says "a service owns this"; the key is how the service finds it, so the display name is free text again and a
     * relabel cannot break the agent runtime. Set only by the provisioning service, never over HTTP. See common/system-databases.ts.
     */
    systemKey: text('system_key'),
    /**
     * #943 / ADR-0018 — a RESTRICTED database is visible to members only through an access grant (admins always see it; a guest
     * is closed out of everything by default anyway). false (the default) is exactly today's behaviour: every member sees
     * and edits it. The model lives in `AccessService`; nothing else should read this column to decide access.
     */
    restricted: boolean('restricted').notNull().default(false),
    /**
     * Ticket #1363 — the opt-in prefix of this database's record identifiers (`ISSUE` makes record 5201 `ISSUE-5201`). null = the
     * database has no identifiers and everything behaves exactly as before. Unique per workspace, case-insensitively. The
     * identifier itself is NEVER stored: it is prefix + '-' + `records.number`, derived on read, so it cannot drift from either.
     * Set by an admin only, over the database PATCH, never by an agent token. See records/record-identifier.ts.
     */
    identifierPrefix: text('identifier_prefix'),
    /** #453 — structural soft-delete; see the identical note on `spaces.deletedAt` above. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('databases_space_slug_uq').on(t.spaceId, t.apiSlug),
    // Ticket #1363 — one prefix per workspace, case-insensitive. A soft-deleted database keeps its prefix reserved: restoring it must
    // never collide with a prefix someone else took in the meantime.
    uniqueIndex('databases_workspace_identifier_prefix_uq').on(t.workspaceId, sql`lower(${t.identifierPrefix})`).where(sql`${t.identifierPrefix} IS NOT NULL`),
    check('databases_identifier_prefix_valid', sql`${t.identifierPrefix} IS NULL OR ${t.identifierPrefix} ~ '^[A-Z][A-Z0-9]{1,9}$'`),
    // #1063 — at most one database per key in a workspace; user databases (null key) are unconstrained.
    uniqueIndex('databases_workspace_system_key_uq').on(t.workspaceId, t.systemKey).where(sql`${t.systemKey} IS NOT NULL`),
    check('databases_system_key_valid', sql`${t.systemKey} IS NULL OR (${t.isSystem} AND ${t.systemKey} IN ('agents', 'agent_triggers', 'agent_runs', 'members', 'time_off'))`),
  ],
);

export const fields = pgTable(
  'fields',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    displayName: text('display_name').notNull(),
    /** Stable API identifier — survives display renames. */
    apiName: text('api_name').notNull(),
    type: fieldType('type').notNull(),
    config: jsonb('config').notNull().default({}),
    /** #704 - the field's help text: plain text, at most 200 chars, NULL when there is none (the overwhelming majority of fields). Part of what the field IS, so it is a column and not LAYOUT config. */
    description: text('description'),
    position: integer('position').notNull().default(0),
    isSystem: boolean('is_system').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex('fields_database_api_name_uq').on(t.databaseId, t.apiName)],
);

export const selectOptions = pgTable('select_options', {
  id: uuid('id').primaryKey().defaultRandom(),
  fieldId: uuid('field_id')
    .notNull()
    .references(() => fields.id, { onDelete: 'cascade' }),
  label: text('label').notNull(),
  color: text('color').notNull().default('gray'),
  /** #202: optional curated icon (a `set:<name>` / `brand:<slug>` ref), null = none. */
  icon: text('icon'),
  position: integer('position').notNull().default(0),
  /**
   * #1014 — the KIND of state this option is: backlog | unstarted | started | completed | canceled (Linear's state types). Set on the
   * options of a WORKFLOW field (inferred from the label and position when nobody chooses one) and on a select option that says it, such
   * as the Linear import's State; null on every other choice option. `completed` and `canceled` are the finished ones, so "finished" is
   * data and not a guess from the label. See `packages/schemas/src/state-category.ts`.
   */
  category: text('category'),
  ...timestamps,
}, (t) => [
  check('select_options_category_check', sql`${t.category} IS NULL OR ${t.category} IN ('backlog', 'unstarted', 'started', 'completed', 'canceled')`),
]);

export const views = pgTable(
  'views',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * #347 — nullable. A view that shows a database's rows owns one; a DASHBOARD
     * composes queries and has none (#306), and neither does a multi-source view
     * (#348). Every view that existed before #347 still has one — nothing moved.
     */
    databaseId: uuid('database_id').references(() => databases.id, { onDelete: 'cascade' }),
    /**
     * #347 — set ONLY when there is no database. Never denormalized: a
     * database-owned view resolves its space by joining, so the two can't disagree.
     * Guarded by `views_owner_xor` below.
     */
    spaceId: uuid('space_id').references(() => spaces.id, { onDelete: 'cascade' }),
    /**
     * #347 — optional sidebar folder, exactly mirroring `space_documents.folderId`
     * (MN-096). This is PLACEMENT, not ownership: set = the view lives in that
     * folder instead of nested under its database. null = nested under its
     * database, or at the space root when there is no database.
     */
    folderId: uuid('folder_id').references(() => spaceFolders.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    type: viewType('type').notNull(),
    config: jsonb('config').notNull().default({}),
    position: integer('position').notNull().default(0),
    /** The view a database opens with; at most one true per database (MN-241). */
    isDefault: boolean('is_default').notNull().default(false),
    createdBy: text('created_by'),
    /**
     * #291 — a PERSONAL view: visible only to this user, including to admins.
     *
     * NOT a space_id. A personal view is a private WINDOW onto shared data, not a
     * private container: deleting a record through one deletes it for everyone.
     * `createdBy` records authorship and is not a privacy signal; this column is.
     * A personal view placed in a sidebar folder is still personal.
     *
     * #349 AMENDED the ownership half of this note, and only that half. It used to
     * read "a view belongs to its DATABASE and always has" — true of every view
     * that shows a database's rows, but a dashboard has no single database, hence
     * the nullable `databaseId` above. The privacy rule is unchanged. A personal
     * view does NOT get `spaceId` pointing at the personal space; that would be the
     * private container `personal-space.md` §2 exists to avoid.
     * See docs/architecture/views-and-the-sidebar.md.
     *
     * null = an ordinary shared view (every view today).
     */
    ownerUserId: text('owner_user_id'),
    /** #453 — structural soft-delete; see the identical note on `spaces.deletedAt` above. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('views_space_idx').on(t.spaceId),
    index('views_folder_idx').on(t.folderId),
    /**
     * #1041 — a public token resolves to exactly ONE view, ever. Both tokens used to be client-chosen, copied on duplicate
     * and found by a `LIMIT 1` scan; two views holding one token made the public URL pick either. Deleted views stay in
     * the index on purpose: a soft-deleted view's token must not be re-claimable until it is purged.
     */
    uniqueIndex('views_form_public_token_uq')
      .on(sql`(${t.config} -> 'form' ->> 'public_token')`)
      .where(sql`${t.config} -> 'form' ->> 'public_token' IS NOT NULL`),
    uniqueIndex('views_share_public_token_uq')
      .on(sql`(${t.config} -> 'share' ->> 'public_token')`)
      .where(sql`${t.config} -> 'share' ->> 'public_token' IS NOT NULL`),
    /**
     * #347 — a view has a database XOR a space, never both and never neither.
     *
     * XOR rather than "at least one" deliberately: a view with both has two
     * possible homes, so every read would need a tiebreak rule — and a tiebreak
     * rule applied in five places gets applied inconsistently in the sixth.
     *
     * Same shape as `access_grants_scope_xor` (MN-125), which exists because a
     * scope invariant the service "always checked" turned out not to hold. The
     * controller rejects this too, with a message naming the rule; a 500 from a
     * constraint violation is a backstop, not an API contract.
     */
    check('views_owner_xor', sql`(${t.databaseId} IS NULL) <> (${t.spaceId} IS NULL)`),
  ],
);

export const records = pgTable(
  'records',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    /** Title promoted to a real column (search, pickers, activity rendering). */
    title: text('title').notNull().default(''),
    /**
     * #884 — the title as a caller who CANNOT read this record's cross-record inputs may see it: the same computed
     * template with every lookup/rollup it references replaced by "—". NULL when the title is not computed, or does
     * not reference a lookup/rollup (then `title` is already safe for everyone).
     *
     * `title` (the full text, hidden inputs included) is what the stored trail, an admin and anyone who can read the
     * inputs see; THIS is what a narrowed reader sees and what `q`, filters and sorts match against for them. Two
     * callers seeing different titles for one record is deliberate, the same as a rollup value (#824/#937).
     */
    titleLocal: text('title_local'),
    /** Per-database sequential public id (MN-087) — the human handle in URLs. */
    number: integer('number'),
    /** User-defined values keyed by field UUID — ADR-0002. Relations live in record_links. */
    values: jsonb('values').notNull().default({}),
    /**
     * MN-260: materialized computed-field values, keyed by field UUID like
     * `values` but written only by the server (formula recompute-on-write) —
     * never by client input, so it can't drift from what validateRecordValues
     * allows. Exists so fieldExpr()/the keyset-cursor ORDER BY can sort by a
     * formula the same way as any stored field, instead of the value only
     * existing after attachFormulas() runs on an already-paginated page.
     * Rollup is NOT materialized here yet — see docs/architecture/record-storage.md.
     */
    computedValues: jsonb('computed_values').notNull().default({}),
    /**
     * Fractional-index rank, one per database (ADR-0005).
     *
     * #480/#487 — collated "C" (plain byte order) in the database, by a raw
     * migration (0082) rather than this builder: drizzle-orm 0.45's `text()`
     * has no `.collate()` option to express it here, so `db:generate` would
     * never emit it and there is nothing to keep in sync between this line
     * and the migration. The fractional-indexing library assumes byte-order
     * comparison; the database's default collation (en_US.UTF-8 on the
     * instance this was measured on) disagreed with it, so `ORDER BY position`
     * returned a different order than the keys were generated in, and a
     * `lastPosition()` read anchored new keys off the wrong "maximum",
     * producing outright duplicates across a multi-chunk bulk create.
     */
    position: text('position').notNull().default('a0'),
    createdBy: text('created_by'),
    updatedBy: text('updated_by'),
    /**
     * #1204 (gold means agency, #831), narrowed by #1294 — the time of the latest change whose STORED provenance was agent or mcp
     * (`record_versions.source`, never a header); an automation or a person does not stamp it (rule: records/agency-source.ts).
     * Kept current on write inside the writing transaction, so a list reads it as a plain column: no per-row aggregate over
     * history at query time (#755). A later person or automation write leaves it untouched.
     * NULL = never changed by an agent or MCP.
     */
    lastAiChangeAt: timestamp('last_ai_change_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('records_values_gin').using('gin', sql`${t.values} jsonb_path_ops`),
    index('records_computed_values_gin').using('gin', sql`${t.computedValues} jsonb_path_ops`),
    index('records_db_position_idx').on(t.databaseId, t.position),
    index('records_db_created_idx').on(t.databaseId, t.createdAt, t.id),
    // #351: mirror the created_at sort index for updated_at, now that updated_at
    // is a first-class sortable system field. (number is already covered by the
    // records_db_number_uq unique index; created_at by records_db_created_idx.)
    index('records_db_updated_idx').on(t.databaseId, t.updatedAt, t.id),
    index('records_title_trgm').using('gin', sql`${t.title} gin_trgm_ops`),
    uniqueIndex('records_db_number_uq').on(t.databaseId, t.number),
  ],
);

export const relations = pgTable('relations', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  databaseAId: uuid('database_a_id')
    .notNull()
    .references(() => databases.id, { onDelete: 'cascade' }),
  databaseBId: uuid('database_b_id')
    .notNull()
    .references(() => databases.id, { onDelete: 'cascade' }),
  fieldAId: uuid('field_a_id').notNull(),
  fieldBId: uuid('field_b_id').notNull(),
  cardinality: relationCardinality('cardinality').notNull(),
  /**
   * Auto-link rules (MN-085): field-to-field match conditions that populate this
   * relation automatically. null = off. Shape: { conditions: [{ field_a_id,
   * field_b_id }], case_sensitive }. field ids are resolved + validated at save.
   */
  autoLink: jsonb('auto_link'),
  ...timestamps,
});

export const recordLinks = pgTable(
  'record_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    relationId: uuid('relation_id')
      .notNull()
      .references(() => relations.id, { onDelete: 'cascade' }),
    fromRecordId: uuid('from_record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    toRecordId: uuid('to_record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('record_links_uq').on(t.relationId, t.fromRecordId, t.toRecordId),
    index('record_links_from_idx').on(t.relationId, t.fromRecordId),
    index('record_links_to_idx').on(t.relationId, t.toRecordId),
  ],
);

/**
 * Record → record mentions (MN-205): a #mention written inside a record's document.
 * The backlink store — "which records mention this one" — indexed on the target so
 * the "Mentioned in" panel is a cheap reverse lookup. Distinct from record_links
 * (explicit relation fields); a mention is an ambient reference, not a schema edge.
 */
export const recordMentions = pgTable(
  'record_mentions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The record whose document contains the mention. */
    sourceRecordId: uuid('source_record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    /** The mentioned record. */
    targetRecordId: uuid('target_record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('record_mentions_uq').on(t.sourceRecordId, t.targetRecordId),
    index('record_mentions_target_idx').on(t.targetRecordId),
  ],
);

export const documents = pgTable('documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  recordId: uuid('record_id')
    .notNull()
    .unique()
    .references(() => records.id, { onDelete: 'cascade' }),
  /** BlockNote block array — schema-light by design (MN-024). */
  content: jsonb('content'),
  /** Extracted plain text (future workspace search). */
  contentText: text('content_text').notNull().default(''),
  /** Optimistic concurrency: PUT carries expected_version → 409 on mismatch. */
  version: integer('version').notNull().default(1),
  ...timestamps,
});

/**
 * #677 (Gap 2) — real version history for a record's document, the same
 * "snapshot the full prior state before the write lands" shape
 * `record_versions` already uses (MN-231), not a second design. One row per
 * saved edit: the FULL prior content + the document's own `version` counter
 * at that point (so a restore knows what optimistic-concurrency value it is
 * superseding). `documents` itself has no `workspace_id` column (it's keyed
 * off `record_id` alone) — carried here explicitly, same as `record_versions`,
 * for tenant-scoped retention pruning (ticket #1386: activity/version-history-retention.service.ts).
 */
export const documentVersions = pgTable(
  'document_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    actorId: text('actor_id'),
    // #677 — same badge as record_versions/record_field_changes; one shape
    // for "who made this write", not a third variant.
    source: changeSource('source').notNull().default('human'),
    agentId: uuid('agent_id'),
    agentName: text('agent_name'),
    content: jsonb('content'),
    /** The document's own `documents.version` counter AT THIS SNAPSHOT. */
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('document_versions_record_created_idx').on(t.recordId, t.createdAt),
    // Ticket #1386 follow-up: the daily history purge scans `created_at < cutoff` across all workspaces, which no (record_id, created_at) index serves.
    index('document_versions_created_idx').on(t.createdAt),
  ],
);

/** Standalone rich docs living in a space, independent of any record (MN-095). */
export const spaceDocuments = pgTable(
  'space_documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    /** Optional sidebar folder (MN-096); null = at the space root. */
    folderId: uuid('folder_id').references(() => spaceFolders.id, { onDelete: 'set null' }),
    title: text('title').notNull().default(''),
    icon: text('icon'),
    content: jsonb('content'),
    contentText: text('content_text').notNull().default(''),
    version: integer('version').notNull().default(1),
    position: integer('position').notNull().default(0),
    createdBy: text('created_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index('space_documents_space_idx').on(t.spaceId)],
);

export const comments = pgTable(
  'comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recordId: uuid('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    authorId: text('author_id').notNull(),
    /** Segments: [{type:'text',text} | {type:'mention',user_id}] — validated server-side. */
    body: jsonb('body').notNull(),
    /** Extracted server-side from body, never trusted from the client (D4). */
    mentions: text('mentions').array().notNull().default([]),
    /**
     * #734 — WHO posted this comment: same vocabulary/columns
     * activity_events.source/agent_id/agent_name already use (#481/#541),
     * not a second shape. Deliberately NULLABLE with NO default, same
     * reasoning as activity_events' own source column: every comment
     * written before this shipped genuinely has no captured provenance, and
     * a `NOT NULL DEFAULT 'human'` would retcon every historical agent/mcp
     * comment into a false claim about a person. Null reads honestly as
     * "not captured" and must never be treated as 'human'.
     */
    source: changeSource('source'),
    agentId: uuid('agent_id'),
    agentName: text('agent_name'),
    /**
     * #1132 / ADR-0021 §4 — the Runner run behind this write, when it was made with a run credential: the Run record, the Runner and
     * the Runner's name AT WRITE TIME (a rename must not retcon history, the reason `agent_name` is a snapshot). Stamped by a column
     * default from the request's credential context, like `token_id`, so no write path has to remember. Null for everything else.
     */
    runId: uuid('run_id').$defaultFn(() => (currentRunStamp()?.runId ?? null) as string),
    runnerId: uuid('runner_id').$defaultFn(() => (currentRunStamp()?.runnerId ?? null) as string),
    runnerName: text('runner_name').$defaultFn(() => (currentRunStamp()?.runnerName ?? null) as string),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index('comments_record_created_idx').on(t.recordId, t.createdAt)],
);

/**
 * #907 — the outbox for pushing a StoryOS comment to the Linear issue its record mirrors. One row per comment ever
 * considered, so a comment is pushed at most once (the primary key is the comment) and the Linear comment id that came
 * back is KEPT: the importer (#903) skips any Linear comment it finds here, which is what stops a pushed comment
 * from being imported back as a second copy. `status`: pending (waiting for its turn or a retry), sending (the call is
 * in flight), sent, failed (gave up, shown on the StoryOS comment).
 */
export const linearCommentPushes = pgTable(
  'linear_comment_pushes',
  {
    commentId: uuid('comment_id')
      .primaryKey()
      .references(() => comments.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The Linear issue (its internal UUID, the mirrored record's `linear_id`) the comment goes to. */
    linearIssueId: text('linear_issue_id').notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    /** What Linear returned on success. */
    linearCommentId: text('linear_comment_id'),
    linearCommentUrl: text('linear_comment_url'),
    ...timestamps,
  },
  (t) => [
    index('linear_comment_pushes_due_idx').on(t.status, t.nextAttemptAt),
    index('linear_comment_pushes_linear_comment_idx').on(t.linearCommentId),
  ],
);

/**
 * Ticket #1390 - the outbox for STATUS write-back: while a Linear team is StoryOS-owned (ticket #1370) and an admin switched this on for
 * it, a record's State is written to its Linear issue. ONE row per record, not per change (unlike `linear_comment_pushes`, where every
 * comment is its own message): a status is a value, so rapid changes coalesce into the latest and an older one can never overwrite a
 * newer. `generation` is the monotonic change id: it goes up each time the target changes, a send claims one generation, and its
 * outcome is stored only if that generation is still current (compare-and-set), so a slow send cannot bury a newer change.
 *
 * Status: pending | sending | sent | failed (dead letter: retries used up) | unmapped (no Linear state of that name: never guessed,
 * not retried) | cancelled (the team is not StoryOS-owned, or the switch is off, at send time). No title or body is ever stored here.
 */
export const linearStatusPushes = pgTable(
  'linear_status_pushes',
  {
    recordId: uuid('record_id')
      .primaryKey()
      .references(() => records.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    teamKey: text('team_key').notNull(),
    /** The Linear issue (its internal UUID, the mirrored record's `linear_id`). */
    linearIssueId: text('linear_issue_id').notNull(),
    /** The State option label StoryOS wanted at the last change; the Linear state of the same name in the team's workflow is what gets written. */
    targetLabel: text('target_label').notNull(),
    generation: integer('generation').notNull().default(1),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    /** What was last written (or found already in place) in Linear, and for which generation. */
    appliedLabel: text('applied_label'),
    appliedStateId: text('applied_state_id'),
    appliedGeneration: integer('applied_generation'),
    /** Who changed the status, as far as history says (source human/agent/automation/mcp; history can be off on a plan, then null). */
    changeSource: text('change_source'),
    changeAgentName: text('change_agent_name'),
    ...timestamps,
  },
  (t) => [index('linear_status_pushes_due_idx').on(t.status, t.nextAttemptAt), index('linear_status_pushes_ws_team_idx').on(t.workspaceId, t.teamKey, t.status)],
);

/**
 * Ticket #1377 - a Slack CHANNEL SUBSCRIPTION: "post into this channel when a record of this space or database is created, has its
 * status changed, or is commented on". One row is one setting, so it is not an automation per event.
 *
 * A subscription has a space XOR a database, never both and never neither (the `views_owner_xor` / `access_grants_scope_xor` shape:
 * the controller rejects it with a message, the CHECK is the backstop). `channel` is null for a workspace whose Slack connection is
 * an incoming webhook (the hook fixes the channel) or one that relies on its default channel.
 *
 * `created_by` is whose authority the posting rests on: it is an admin when written, and it is RE-CHECKED at emit time, never
 * trusted from the row. When that admin has since been demoted or removed the subscription stops posting and says why in
 * `needs_attention` (ADR-0018 section 5: it fails visibly, it neither keeps working nor skips silently). Taking it over (a PATCH by
 * a current admin) clears the flag. `failed_count`/`last_error` are the delivery counters; a failed post never blocks a record write.
 */
export const slackSubscriptions = pgTable(
  'slack_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    spaceId: uuid('space_id').references(() => spaces.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id').references(() => databases.id, { onDelete: 'cascade' }),
    channel: text('channel'),
    /** A non-empty subset of created | status_changed | commented. */
    events: text('events').array().notNull(),
    /** Plain text like every other user reference (the auth `user` table is not in this schema). */
    createdBy: text('created_by').notNull(),
    /** Why it is not posting right now: `creator_left` | `creator_not_admin`. null = fine. */
    needsAttention: text('needs_attention'),
    sentCount: integer('sent_count').notNull().default(0),
    failedCount: integer('failed_count').notNull().default(0),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('slack_subscriptions_workspace_idx').on(t.workspaceId),
    index('slack_subscriptions_space_idx').on(t.spaceId),
    index('slack_subscriptions_database_idx').on(t.databaseId),
    /** One subscription per (scope, channel): a second one would double-post to the channel. */
    uniqueIndex('slack_subscriptions_database_channel_uq').on(t.databaseId, sql`coalesce(${t.channel}, '')`).where(sql`${t.databaseId} IS NOT NULL`),
    uniqueIndex('slack_subscriptions_space_channel_uq').on(t.spaceId, sql`coalesce(${t.channel}, '')`).where(sql`${t.spaceId} IS NOT NULL`),
    check('slack_subscriptions_scope_xor', sql`(${t.databaseId} IS NULL) <> (${t.spaceId} IS NULL)`),
    check('slack_subscriptions_events_valid', sql`cardinality(${t.events}) >= 1 AND ${t.events} <@ ARRAY['created', 'status_changed', 'commented']::text[]`),
  ],
);

/**
 * MN-134: a token's power ceiling. read = look only; write = read + create/update/
 * delete records, links, comments, attachments, run buttons; admin = + schema
 * (databases, fields, relations, views) and everything else. Enforced server-side
 * on every request, so it holds even against a hand-crafted call.
 */
export const tokenScope = pgEnum('token_scope', ['read', 'write', 'admin']);

export const apiTokens = pgTable('api_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  /** mn_pat_ + first 4 chars — the only recoverable fragment (E1). */
  tokenPrefix: text('token_prefix').notNull(),
  /** Power ceiling (MN-134). Existing tokens default to admin, keeping their reach. */
  scope: tokenScope('scope').notNull().default('admin'),
  /** run_button is gateable separately within write scope (MN-134). */
  allowRunButton: boolean('allow_run_button').notNull().default(true),
  /**
   * What KIND of caller this token was minted for (#357).
   *
   * #390 already derives `source` from how a request authenticated — a session
   * is a person at a keyboard, a PAT is a program. That is right as far as it
   * goes, but Tyron mints an ordinary PAT, so its writes were indistinguishable
   * from any other MCP client's. #357 requires "a person did this" and "an agent
   * generated it" to BOTH be recoverable, and the second one was not.
   *
   * It lives on the token ROW rather than in a request header on purpose: a
   * header is forgeable by any API client, and provenance that can be claimed is
   * not provenance. The token is minted by us, per turn, and cannot be
   * relabelled by its holder.
   *
   * NULL means an ordinary personal access token, which reads as `mcp` — the
   * pre-#357 behaviour, unchanged for every token that already exists.
   */
  origin: changeSource('origin'),
  /**
   * #541 — WHICH configured Agent (a record in the workspace's "Agents"
   * database) this token acts on behalf of, if any. Deliberately NOT a
   * foreign key: an Agent is an ordinary StoryOS record, soft-deletable (and,
   * per this ticket's own AC, its historical attribution must survive that
   * deletion) — a hard FK would either block the delete or cascade it into
   * silently rewriting history, either of which this ticket exists to
   * prevent. Resolved fresh from the AGENT'S CURRENT owner on every request
   * (auth.guard.ts), never trusted from this column's stale snapshot alone —
   * this is only the pointer, not the authority.
   */
  agentId: uuid('agent_id'),
  /**
   * #543 — the spaces/databases this token is bound to, or NULL for unrestricted
   * (every token minted before this column existed). IMMUTABLE after mint: there
   * is no update path. Narrowing means minting a new token and revoking this
   * one, and revoked rows are kept, so for any past action the token's reach at
   * that time is still readable. `{ space_ids, database_ids }`. Erasing the owner
   * ANONYMISES the row rather than deleting it: gdpr.service.ts has the column-by-column rule.
   */
  resourceScope: jsonb('resource_scope').$type<{ space_ids: string[]; database_ids: string[] }>(),
  /**
   * #1132 / ADR-0021 §4 — a RUN credential: the short-lived agent token the server mints when a Runner claims a wake. Null on every
   * other token. `runId` is the Runs-database record the wake produces and `runnerId` the Runner holding the lease (no FKs, same
   * reason as `agentId`: history must outlive both). `expiresAt` follows the wake's lease (it slides on each heartbeat); the guard
   * refuses a token past it. `runDepth` is the wake's loop-guard depth, so an agent comment made under this credential wakes
   * another agent at depth + 1. A run credential is NEVER a person's token: every "my tokens" surface filters `runnerId IS NULL`
   * (`runnerId` is the discriminator because it is always set; `runId` can be null for a wake that has no Run record).
   */
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  runId: uuid('run_id'),
  runnerId: uuid('runner_id'),
  /** The wake (agent_wakes.id) this credential was minted for: how it is revoked exactly, and what the guard checks is still claimed. */
  wakeId: uuid('wake_id'),
  runDepth: integer('run_depth'),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  ...timestamps,
});

export const attachments = pgTable(
  'attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recordId: uuid('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    /**
     * #391 — which attachment FIELD this file belongs to, or null for the
     * record-level bag that has always existed.
     *
     * `ON DELETE SET NULL`, deliberately: deleting a "Cover" field must not
     * delete the customer's photographs. The files fall back into the record's
     * bag, which is exactly where they lived before attachment fields existed,
     * so nothing is lost and nothing is orphaned.
     */
    fieldId: uuid('field_id').references(() => fields.id, { onDelete: 'set null' }),
    filename: text('filename').notNull(),
    size: integer('size').notNull(),
    mime: text('mime').notNull(),
    storageKey: text('storage_key').notNull(),
    /** Image-only thumbnail (MN-029 — no other previews by design). */
    thumbKey: text('thumb_key'),
    uploadedBy: text('uploaded_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('attachments_record_idx').on(t.recordId, t.createdAt),
    // #391 — the bag query filters `field_id IS NULL` and a field's files filter
    // on a specific id; both are this index.
    index('attachments_record_field_idx').on(t.recordId, t.fieldId),
  ],
);

/** Workspace-scoped uploads for rich-text editors (MN-097) — images embedded in
 * descriptions / documents. Served by unguessable id (capability URL) for inline
 * embeds; downloads go through a signed, expiring URL instead (#201). */
export const workspaceFiles = pgTable('workspace_files', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  filename: text('filename').notNull().default(''),
  mime: text('mime').notNull(),
  size: integer('size').notNull().default(0),
  storageKey: text('storage_key').notNull(),
  uploadedBy: text('uploaded_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** #201: an operator/owner revoke. Set (not cleared) — once revoked, both the
   * capability URL and any previously-minted signed download URL stop working;
   * there is no un-revoke. Checked on every read path (inline serve + signed
   * download), independent of signature/expiry validity. */
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

/** MN-047: automation rules + run log. */
export const automations = pgTable(
  'automations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    trigger: jsonb('trigger').notNull(),
    condition: jsonb('condition'),
    actions: jsonb('actions').notNull(),
    failureStreak: integer('failure_streak').notNull().default(0),
    nextDueAt: timestamp('next_due_at', { withTimezone: true }),
    createdBy: text('created_by'),
    /**
     * MN-254: inbound webhook identity, set only while trigger.type is
     * 'webhook_received' (minted on create/update, rotated by regenerate-hook,
     * cleared if the rule's trigger changes to something else). hookToken is
     * unique so the public receiver can resolve a delivery with one indexed
     * lookup; hookSecret signs the optional HMAC.
     */
    hookToken: text('hook_token').unique(),
    hookSecret: text('hook_secret'),
    lastHookPayload: jsonb('last_hook_payload'),
    lastHookAt: timestamp('last_hook_at', { withTimezone: true }),
    /** MN-255: per-rule override of who approves a gated action this rule fires.
     * Defaults to `createdBy` (the rule owner) when null — see
     * ApprovalsService.approverFor(). */
    approverId: text('approver_id'),
    /**
     * #392 — a SCHEDULED rule's optional top-N selection: `sort` mirrors
     * query.ts's sortSchema (`{field, direction}[]`, max 3), `topNLimit` its
     * hard-ceiling-checked count. Both null for every rule that predates this
     * (and for every non-schedule trigger, enforced at the service layer) —
     * tickInner() falls back to its original unsorted `.limit(500)` exactly
     * when both are null, so an existing rule's selection is unchanged.
     */
    sort: jsonb('sort'),
    topNLimit: integer('top_n_limit'),
    ...timestamps,
  },
  (t) => [index('automations_database_idx').on(t.databaseId, t.enabled)],
);

export const automationRuns = pgTable(
  'automation_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    automationId: uuid('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    /**
     * MN-168: denormalized off automations->databases so the monthly-allowance
     * counter (usage_counters) never needs a 3-way join. Same pattern as
     * notifications/favorites/activity_events, which all carry workspace_id
     * directly for the same reason.
     */
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    triggerRecordId: uuid('trigger_record_id'),
    status: text('status').notNull(), // ok | error | skipped
    error: text('error'),
    effects: jsonb('effects'),
    depth: integer('depth').notNull().default(0),
    durationMs: integer('duration_ms'),
    /** #392 — this record's 1-based rank in its rule's top-N selection this
     * tick (null for every run that isn't a sorted scheduled selection) —
     * "why did it pick those" answered directly on the run row rather than
     * requiring a re-derivation from the rule's current (possibly since-
     * changed) sort spec. */
    selectionRank: integer('selection_rank'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('automation_runs_rule_idx').on(t.automationId, t.createdAt),
    index('automation_runs_workspace_idx').on(t.workspaceId, t.createdAt),
  ],
);

/**
 * MN-032: outgoing webhooks. ADR-0004 planned exactly this shape — subscriptions
 * plus a dispatcher over the `activity_events` outbox — so no schema rework was
 * needed: every mutation already writes a contract-named event in its own
 * transaction, and the dispatcher just reads them.
 */
export const webhookSubscriptions = pgTable(
  'webhook_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** null = every database in the workspace. */
    databaseId: uuid('database_id').references(() => databases.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    /** activity_events.type names to deliver, e.g. ["record.created"]. */
    events: jsonb('events').notNull().default([]),
    /** HMAC-SHA256 key for the X-StoryOS-Signature header. Never returned to a client. */
    secret: text('secret').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /**
     * Only events after this are delivered, so a new subscription never replays
     * history. Advances as the dispatcher scans.
     */
    cursorAt: timestamp('cursor_at', { withTimezone: true }).notNull().defaultNow(),
    /** Last-delivery status, denormalized for the settings list (AC: visible status). */
    lastStatus: text('last_status'), // ok | failed
    lastStatusCode: integer('last_status_code'),
    lastError: text('last_error'),
    lastDeliveredAt: timestamp('last_delivered_at', { withTimezone: true }),
    createdBy: text('created_by'),
    ...timestamps,
  },
  (t) => [index('webhook_subs_workspace_idx').on(t.workspaceId, t.enabled)],
);

/** One row per (subscription, event) attempt-set — the retry queue and the audit trail. */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** null for a button's send_webhook action (MN-088) — it has a URL, not a subscription. */
    subscriptionId: uuid('subscription_id').references(() => webhookSubscriptions.id, {
      onDelete: 'cascade',
    }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Resolved target, kept on the row so the audit trail survives a URL edit. */
    url: text('url').notNull(),
    /** No FK: a delivery outlives its event, and button presses have no event row. */
    eventId: uuid('event_id'),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull().default('pending'), // pending | ok | failed
    attempts: integer('attempts').notNull().default(0),
    statusCode: integer('status_code'),
    error: text('error'),
    /** Backoff schedule; null once the delivery is settled. */
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('webhook_deliveries_sub_idx').on(t.subscriptionId, t.createdAt),
    index('webhook_deliveries_due_idx').on(t.status, t.nextAttemptAt),
    /**
     * At-most-once per (subscription, event), enforced by the db rather than by
     * cursor arithmetic: a rescan, a crash mid-pass, or two replicas scanning at
     * the same time must never double-deliver. NULL event_id (button webhooks)
     * is exempt — Postgres allows repeated NULLs in a unique index.
     */
    uniqueIndex('webhook_deliveries_sub_event_uq').on(t.subscriptionId, t.eventId),
  ],
);

/** MN-049: per-user notification stream (assigned / mentioned / commented). */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id').notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id').references(() => databases.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id').references(() => records.id, { onDelete: 'cascade' }),
    actorId: text('actor_id'),
    type: text('type').notNull(),
    /** MN-255: a loose (no FK — the referent varies by `type`) pointer to the
     * entity a notification is actionable against, when that isn't `recordId`
     * itself. `action_approval_requested` sets this to `approvals.id`, since
     * the triggering record (`recordId`, shown for context) and the thing the
     * Inbox card actually approves/rejects (this) are different rows. */
    refId: text('ref_id'),
    snippet: text('snippet'),
    count: integer('count').notNull().default(1),
    readAt: timestamp('read_at', { withTimezone: true }),
    /** Archived out of the inbox (MN-073) — hidden from the default list, kept for history. */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('notifications_user_idx').on(t.userId, t.workspaceId, t.readAt, t.createdAt)],
);

/**
 * #236 — per-record watch/subscribe (JIRA-style). A watcher receives a
 * `record_changed` notification (+ email) whenever the record's fields change,
 * even when they are neither an assignee nor a mention target. Unique per
 * (record, user); keyed by better-auth user id (text), like notifications.
 */
export const recordWatchers = pgTable(
  'record_watchers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('record_watchers_record_user_uniq').on(t.recordId, t.userId),
    index('record_watchers_record_idx').on(t.recordId),
  ],
);

/** Per-user preferences blob (#30/#31): notification toggles now, regional
 * formats next. Keyed by better-auth user id (text; the user table lives in
 * auth-schema and isn't managed here, like notifications/favorites). */
export const userPreferences = pgTable('user_preferences', {
  userId: text('user_id').primaryKey(),
  preferences: jsonb('preferences').notNull().default({}),
  /**
   * Ticket #1400 - the workspace that opens at the app root, per PERSON (it follows them across devices). A column and not a key of the blob,
   * because it must be cleared when the person's membership of that workspace ends (see `clearDefaultWorkspace`), which a blob cannot do
   * atomically; the FK clears it when the workspace itself is deleted. It lives here and not on better-auth's `user` table (auth-schema.ts: app
   * columns do not go there). A stored id is only ever READ through `DefaultWorkspaceService.get`, which checks the membership.
   */
  defaultWorkspaceId: uuid('default_workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Ticket #1251 — one row per My work digest SLOT claimed for a person in a workspace. The row IS the compare-and-set: `source_key`
 * (`my-work-digest:<user>:<workspace>:<slot ISO>`) is unique, so two sweeps, two API instances, or a restart mid-slot can claim a slot
 * exactly once (the #1175 slot pattern). `outcome` records what the claim led to: 'sent', or 'empty' (nothing to say, nothing mailed).
 */
export const myWorkDigestSends = pgTable(
  'my_work_digest_sends',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceKey: text('source_key').notNull(),
    userId: text('user_id').notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    slot: timestamp('slot', { withTimezone: true }).notNull(),
    outcome: text('outcome').notNull().default('claimed'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('my_work_digest_sends_source_key_uq').on(t.sourceKey)],
);

/**
 * ADR-0019 / #973 — one row per PER-VIEWER OVERRIDE of a shared object: "this person's personal filter on that view", "this person's
 * view of that embedded collection", "this person's pinned tabs on that database". `kind` says which, `target_id` is the shared
 * object, `data` is the (small) override, validated by the kind's registry entry (`viewer-state/viewer-state.kinds.ts`).
 *
 * One ROW per override is the point: these used to live in one jsonb blob per user and every write was a read-modify-write of the
 * whole blob, so two concurrent writes for different views silently dropped one (98 of 100 rounds in the #973 reproduction). Two
 * rows cannot touch each other. Workspace-scoped (`workspace_id`, cascade) so removing someone from a workspace, or deleting it,
 * takes ONLY that workspace's overrides with it. `user_id` is text, matching the auth tables (no FK, like favorites).
 */
export const viewerState = pgTable(
  'viewer_state',
  {
    userId: text('user_id').notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    targetId: uuid('target_id').notNull(),
    data: jsonb('data').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.kind, t.targetId] }),
    index('viewer_state_workspace_user_idx').on(t.workspaceId, t.userId),
    index('viewer_state_target_idx').on(t.kind, t.targetId),
  ],
);

/** Per-user stars on a record or database, surfaced in the sidebar (MN-075). */
export const favorites = pgTable(
  'favorites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id').notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    targetType: text('target_type').notNull(), // 'record' | 'database'
    targetId: uuid('target_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('favorites_uq').on(t.userId, t.targetType, t.targetId),
    index('favorites_user_idx').on(t.userId, t.workspaceId),
  ],
);

/**
 * Ticket #1550 - the places a person OPENED last (Home's "recently used"), one row per person + place.
 *
 * PRIVATE to `user_id`, admins included: nothing reads this table except the signed-in person's own routes (`RecentOpensService`,
 * every route `@SessionOnly`), it is never written to the audit log or the activity feed, and it is not part of any export. It is
 * deleted with the membership (members.service `remove`, gdpr `removeWorkspaceFootprint`), like `favorites` and `viewer_state`.
 *
 * `user_id` is text with no FK to the auth tables (the favorites / viewer_state precedent: removal is an explicit delete). `target_id`
 * is polymorphic, so it has no FK either: a place that is gone is dropped from the answer at read time (the target is resolved against the
 * viewer's CURRENT access every time) and a row whose target no longer exists at all is deleted on read. Only the latest opening is kept
 * (the primary key makes a second opening an UPDATE of `opened_at`), and at most RECENT_OPENS_KEEP rows per person and workspace.
 *
 * No name or title is stored: a rename, or losing access, can never show a stale one.
 */
export const recentOpens = pgTable(
  'recent_opens',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    kind: text('kind').notNull(), // 'database' | 'view' | 'document' | 'record'
    targetId: uuid('target_id').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId, t.kind, t.targetId] }),
    index('recent_opens_user_recent_idx').on(t.workspaceId, t.userId, t.openedAt.desc()),
    check('recent_opens_kind_valid', sql`${t.kind} IN ('database', 'view', 'document', 'record')`),
  ],
);

export const activityEvents = pgTable(
  'activity_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id').references(() => records.id, { onDelete: 'cascade' }),
    actorId: text('actor_id'),
    /** Contract-grade type names — this table is the future webhook outbox (ADR-0004). */
    type: text('type').notNull(),
    payload: jsonb('payload').notNull().default({}),
    /**
     * #481 — WHAT kind of actor made this write, same vocabulary
     * `record_field_changes.source` already uses. Deliberately NULLABLE with NO
     * default: every row written before this column existed genuinely has no
     * source, and a `NOT NULL DEFAULT 'human'` would retcon every historical
     * automation/agent write into a false claim about a person — the exact bug
     * this column exists to fix, applied retroactively to the whole table. Null
     * reads honestly as "not captured"; it must never be treated as 'human'.
     */
    source: changeSource('source'),
    /**
     * #541 — WHICH configured Agent made this write, when `source = 'agent'`
     * AND the acting token was minted for a specific Agent record
     * (`api_tokens.agent_id`). Null for every human/automation/mcp write, and
     * for an agent write whose token predates this ticket or wasn't
     * agent-scoped — same honest-absence rule `source` itself already uses.
     * No FK, same reason as `api_tokens.agent_id`: an Agent record can be
     * soft-deleted and history must not be rewritten when that happens.
     */
    agentId: uuid('agent_id'),
    /** #541 — the Agent's `title` AT WRITE TIME, denormalized. The whole point
     * of AC "attribution survives rename/delete": `agentId` alone would still
     * resolve to a NAME today by joining live, but a rename or delete would
     * silently change what a HISTORICAL row appears to say. This snapshot is
     * what makes the sentence "Agent X did this" permanently true regardless
     * of what happens to the Agent record afterward. */
    agentName: text('agent_name'),
    /**
     * #1132 / ADR-0021 §4 — the Runner run behind this write, when it was made with a run credential: the Run record, the Runner and
     * the Runner's name AT WRITE TIME (a rename must not retcon history, the reason `agent_name` is a snapshot). Stamped by a column
     * default from the request's credential context, like `token_id`, so no write path has to remember. Null for everything else.
     */
    runId: uuid('run_id').$defaultFn(() => (currentRunStamp()?.runId ?? null) as string),
    runnerId: uuid('runner_id').$defaultFn(() => (currentRunStamp()?.runnerId ?? null) as string),
    runnerName: text('runner_name').$defaultFn(() => (currentRunStamp()?.runnerName ?? null) as string),
    /**
     * #882 — WHICH credential (api_tokens.id) made this write, when it was made with a personal access token. Stamped by a column
     * default from the request's credential context (common/credential-context.ts), so no write path has to remember. Null for a
     * session, an OAuth grant, an automation or a job: absence, never a person. No FK and no join to the token's user: the row it
     * points at is anonymised on erasure (gdpr.service.ts) and this link must not become a way back to the person.
     */
    tokenId: uuid('token_id').$defaultFn(() => currentCredentialId() as string),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('activity_record_created_idx').on(t.recordId, t.createdAt),
    // #541 AC — "queryable in bulk for a date range" for one agent.
    index('activity_agent_created_idx').on(t.agentId, t.createdAt),
    // #882 — "everything this credential did".
    index('activity_token_created_idx').on(t.tokenId, t.createdAt),
    // #1024 — the retention purge walks the table oldest-first in batches; without this each batch is a seq scan of the whole table.
    index('activity_created_idx').on(t.createdAt, t.id),
    // #1451 — the Time off decided list reads ONLY these two event types of one workspace, newest first. Without it that read walks
    // activity_created_idx across every workspace's events. Partial, so it holds the few decisions and nothing else.
    index('activity_time_off_decisions_idx')
      .on(t.workspaceId, t.createdAt, t.id)
      .where(sql`${t.type} IN ('time_off.request_approved', 'time_off.request_declined')`),
  ],
);

/**
 * Record versioning (MN-231, layer 3 of the durability plan — extends the
 * MN-027 activity trail from "view the diff" to "restore the snapshot").
 * One row per record write that changes stored data: the FULL prior
 * values/title, captured before the write lands, so a restore never has to
 * replay/reconstruct state from a chain of diffs. Same cascade shape as
 * activity_events; no retention/pruning job yet (deferred — see MN-231
 * ticket comment). Ticket #1386: the plan window now applies (list/restore filter it, a daily purge deletes past it, the newest row
 * of each record is kept as the restore baseline): activity/history-window.ts, activity/version-history-retention.service.ts.
 */
export const recordVersions = pgTable(
  'record_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    actorId: text('actor_id'),
    // #677 (Gap 1) — was missing entirely: `actor_id` alone cannot tell a
    // human apart from an agent (same plain text column either way). Mirrors
    // record_field_changes's own existing badge exactly (source/agentId/
    // agentName, same "no FK, snapshotted not re-resolved" reasoning) rather
    // than inventing a second shape for the same concept.
    source: changeSource('source').notNull().default('human'),
    agentId: uuid('agent_id'),
    agentName: text('agent_name'),
    /**
     * #1132 / ADR-0021 §4 — the Runner run behind this write, when it was made with a run credential: the Run record, the Runner and
     * the Runner's name AT WRITE TIME (a rename must not retcon history, the reason `agent_name` is a snapshot). Stamped by a column
     * default from the request's credential context, like `token_id`, so no write path has to remember. Null for everything else.
     */
    runId: uuid('run_id').$defaultFn(() => (currentRunStamp()?.runId ?? null) as string),
    runnerId: uuid('runner_id').$defaultFn(() => (currentRunStamp()?.runnerId ?? null) as string),
    runnerName: text('runner_name').$defaultFn(() => (currentRunStamp()?.runnerName ?? null) as string),
    /**
     * #882 — WHICH credential (api_tokens.id) made this write, when it was made with a personal access token. Stamped by a column
     * default from the request's credential context (common/credential-context.ts), so no write path has to remember. Null for a
     * session, an OAuth grant, an automation or a job: absence, never a person. No FK and no join to the token's user: the row it
     * points at is anonymised on erasure (gdpr.service.ts) and this link must not become a way back to the person.
     */
    tokenId: uuid('token_id').$defaultFn(() => currentCredentialId() as string),
    title: text('title').notNull(),
    values: jsonb('values').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('record_versions_record_created_idx').on(t.recordId, t.createdAt),
    // Ticket #1386 follow-up: the daily history purge scans `created_at < cutoff` across all workspaces, which no (record_id, created_at) index serves.
    index('record_versions_created_idx').on(t.createdAt),
  ],
);

/**
 * #31 (version history C2) — one row per CHANGED FIELD per write.
 *
 * Field granularity is the product: MN-231's `record_versions` already stores
 * whole-record snapshots, which answer "what did this look like then" but not
 * "who changed the status, and from what". `update()` already computes a
 * `{ [fieldId]: { from, to } }` diff, so this fans that out rather than
 * recomputing anything.
 *
 * Deliberate shapes, per docs/architecture/version-history.md:
 *
 * - `fieldId` is NULLABLE and null means the promoted `title` column, matching
 *   how record-diff.ts already denotes it. It is NOT a foreign key with cascade
 *   delete: deleting a field must not erase the history of what it used to
 *   hold, or "who emptied this" disappears exactly when it is asked.
 * - `actorUserId` is plain text, not an FK — same as activity_events and
 *   record_versions. A removed member keeps historical authorship (auth.md),
 *   and a tombstoned id is more useful than a null.
 * - Relations are NOT captured here. They live in `record_links`, not in
 *   `values` (ADR-0002), so a link change is not a values diff; relation
 *   history stays with activity_events for v1.
 */
export const recordFieldChanges = pgTable(
  'record_field_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    /** null ⇒ the promoted `title` column (matches record-diff.ts). */
    fieldId: uuid('field_id'),
    actorUserId: text('actor_user_id'),
    source: changeSource('source').notNull().default('human'),
    /** #541 — see activity_events.agent_id's doc comment; same rule, same
     * "no FK, resolved fresh, snapshotted for history" reasoning. */
    agentId: uuid('agent_id'),
    /** #541 — see activity_events.agent_name's doc comment. */
    agentName: text('agent_name'),
    /**
     * #1132 / ADR-0021 §4 — the Runner run behind this write, when it was made with a run credential: the Run record, the Runner and
     * the Runner's name AT WRITE TIME (a rename must not retcon history, the reason `agent_name` is a snapshot). Stamped by a column
     * default from the request's credential context, like `token_id`, so no write path has to remember. Null for everything else.
     */
    runId: uuid('run_id').$defaultFn(() => (currentRunStamp()?.runId ?? null) as string),
    runnerId: uuid('runner_id').$defaultFn(() => (currentRunStamp()?.runnerId ?? null) as string),
    runnerName: text('runner_name').$defaultFn(() => (currentRunStamp()?.runnerName ?? null) as string),
    /**
     * #882 — WHICH credential (api_tokens.id) made this write, when it was made with a personal access token. Stamped by a column
     * default from the request's credential context (common/credential-context.ts), so no write path has to remember. Null for a
     * session, an OAuth grant, an automation or a job: absence, never a person. No FK and no join to the token's user: the row it
     * points at is anonymised on erasure (gdpr.service.ts) and this link must not become a way back to the person.
     */
    tokenId: uuid('token_id').$defaultFn(() => currentCredentialId() as string),
    /** null for a create, or for a field that had no previous value. */
    oldValue: jsonb('old_value'),
    newValue: jsonb('new_value'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Per-record timeline, newest first — the cursor the history UI pages on.
    index('record_field_changes_record_created_idx').on(t.recordId, t.createdAt),
    // "Changes to this field", and the lookup per-field revert needs.
    index('record_field_changes_db_field_created_idx').on(t.databaseId, t.fieldId, t.createdAt),
    // Retention pruning walks this one, per plan window.
    index('record_field_changes_ws_created_idx').on(t.workspaceId, t.createdAt),
    // Ticket #1386 follow-up: the daily history purge scans `created_at < cutoff` across all workspaces; every index above leads with another column.
    index('record_field_changes_created_idx').on(t.createdAt),
    // #541 AC — "queryable in bulk for a date range" for one agent.
    index('record_field_changes_agent_created_idx').on(t.agentId, t.createdAt),
  ],
);

/**
 * Ticket #1511 — one row per change of a record's STATUS (a state field, see status-history/state-field.ts), kept for the life of the
 * record and deleted with it. It exists because the two places that hold this today are both cleaned up by plan: `activity_events`
 * (Free 30 days) and `record_field_changes` (Free 14 days). "When did this card enter its current status" and "how long did work take"
 * (ticket #1492, progress at a glance) need weeks to quarters of it, on every plan.
 *
 * NOT a history feature. No reader of version history, the audit log or the activity feed touches this table (a test pins that), so a
 * person sees exactly what their plan sold. It is internal capture for the progress widgets (ticket #1512), which read it through
 * `StatusHistoryService`. It is also NOT purged by either retention job (a test pins that with a clock after 2026-12-27).
 *
 * Deliberate shapes:
 * - `record_id` CASCADES: a hard-deleted record (and its database, and its workspace) takes its status history with it. A record in the
 *   trash keeps its rows, and a restore finds them again.
 * - `field_id` is NOT an FK, for the reason `record_field_changes.field_id` is not one: a deleted field must not make rows disappear
 *   from under a reader that is mid-page, and a field restored from the trash finds its history. Readers join to LIVE fields.
 * - `from_option_id` / `to_option_id` are plain ids, not FKs: a deleted option must not delete or crash the history of records that
 *   passed through it. The `*_label` / `*_category` columns are what the option said WHEN the change was written, so a deleted or
 *   renamed option still reads as what it was ("Done", completed). null `from` = the status was empty before (the initial status of a new
 *   record is a row from null); null `to` = the status was cleared.
 * - No actor, no agent name: the widgets never need who, and a long-lived table must not keep a person longer than the plan sold.
 * - `at` is the time the change HAPPENED, as the source states it (the write's own transaction time; an importer's replayed time).
 *   It defaults to now(), so a row written beside its activity event in the same transaction carries the SAME instant: that equality is
 *   what lets the backfill meet the live writer on the unique key below and never double a change.
 * - `origin` says how the row came to be: `write` (captured by the write itself; for a `source = import` row that is the import's own
 *   time, not the source system's), `replay` (an importer replayed the source system's history at its real time), `backfill` (rebuilt
 *   from activity / version history by the one-off backfill).
 */
export const recordStatusChanges = pgTable(
  'record_status_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    fieldId: uuid('field_id').notNull(),
    fromOptionId: uuid('from_option_id'),
    toOptionId: uuid('to_option_id'),
    fromLabel: text('from_label'),
    toLabel: text('to_label'),
    fromCategory: text('from_category'),
    toCategory: text('to_category'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    source: changeSource('source').notNull().default('human'),
    origin: text('origin').notNull().default('write'),
  },
  (t) => [
    // The natural key. Also the per-record read ("when did THIS record enter its current status": newest row for (record, field)).
    // NULLS NOT DISTINCT: a `from null` or `to null` row must collide with its twin, or a re-run of the backfill would double it.
    unique('record_status_changes_key_uq').on(t.recordId, t.fieldId, t.at, t.fromOptionId, t.toOptionId).nullsNotDistinct(),
    // "Transitions of database X in a window" (the throughput and cycle-time reads), and "the latest row of every record of X".
    index('record_status_changes_db_field_at_idx').on(t.databaseId, t.fieldId, t.at),
    check('record_status_changes_origin_check', sql`${t.origin} IN ('write', 'replay', 'backfill')`),
  ],
);

export const invites = pgTable('invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: membershipRole('role').notNull(),
  /** For guests: [{space_id|database_id, role}] — becomes access_grants on accept. */
  grants: jsonb('grants'),
  /** Ticket #1425 — team ids the person joins on accept (members and guests). Editable while pending. null/[] = none. */
  teams: jsonb('teams'),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  /**
   * Ticket #1304 — a revoke keeps the row (a tombstone) instead of deleting it, so the link can say "revoked, ask <inviter>"
   * rather than reading as a link that never existed. NULL = not revoked. A revoked row is never pending: it is not listed, not
   * counted, not resent, not accepted and does not block inviting the same address again. Purged after REVOKED_INVITE_RETENTION_MS.
   */
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  invitedBy: text('invited_by'),
  ...timestamps,
});

/**
 * MN-165 — billing spine. Stripe is the source of truth for money; these tables
 * are the local projection the app reads for entitlements (MN-168) so a hot path
 * never blocks on a Stripe round-trip. Webhooks (verified, idempotent) keep them
 * in sync; nothing here is authoritative over Stripe.
 *
 * Billing model (ADR-0014): ONE Stripe customer and ONE subscription per
 * workspace (1:1:1). Business billed per workspace = one $99 subscription each;
 * multi-workspace accounts simply have multiple customers. MN-191 may later
 * consolidate to a single customer with many subscriptions — the projection
 * below already tolerates that because the key is the workspace, not the customer.
 */
export const billingPlan = pgEnum('billing_plan', ['free', 'pro', 'business', 'enterprise']);

/** Mirrors Stripe's subscription.status verbatim so reconcile is a straight copy. */
export const subscriptionStatus = pgEnum('subscription_status', [
  'trialing',
  'active',
  'past_due',
  'canceled',
  'incomplete',
  'incomplete_expired',
  'unpaid',
  'paused',
]);

/** workspace → Stripe customer. One row per workspace that has ever touched billing. */
export const billingCustomers = pgTable('billing_customers', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  stripeCustomerId: text('stripe_customer_id').notNull().unique(),
  ...timestamps,
});

/**
 * The workspace's current plan state — the row MN-168 reads to gate scale. A
 * workspace with no row is Free by definition; a row exists once it trials or
 * subscribes. `plan`/`status` are driven only by verified webhooks + reconcile.
 */
export const billingSubscriptions = pgTable('billing_subscriptions', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  plan: billingPlan('plan').notNull().default('free'),
  /** null until a Stripe subscription exists (a no-card trial has none yet). */
  status: subscriptionStatus('status'),
  stripeSubscriptionId: text('stripe_subscription_id').unique(),
  /**
   * Whether that Stripe subscription is a live-mode one (Stripe's own `livemode` flag), written by the webhook reconcile.
   * False for sandbox subscriptions, for rows written before this column existed (their mode was never recorded), and for
   * admin-granted plans. The operator's Est. MRR counts only rows where this is true, so an unrecorded row is left out
   * rather than guessed live.
   */
  livemode: boolean('livemode').notNull().default(false),
  /** Billable seats charged as the $12 overage line — 0 while within the included tier. */
  seats: integer('seats').notNull().default(0),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  /** Set for the 30-day no-card Pro trial (MN-192); drives auto-downgrade to Free. */
  trialEndsAt: timestamp('trial_ends_at', { withTimezone: true }),
  /**
   * Dedup markers for the day-23/day-29 proactive trial-expiry reminders
   * (#263). One row per workspace already carries `trialEndsAt`, so a
   * nullable timestamp per milestone here is the natural home for the
   * claim — no separate log table needed. TrialRemindersService claims a
   * milestone with an atomic `UPDATE ... WHERE <column> IS NULL RETURNING`
   * before sending anything, the same claim-then-act shape `billingEvents`
   * uses for webhook ids, so a duplicate/overlapping sweep tick is a no-op.
   */
  trialReminder23SentAt: timestamp('trial_reminder_23_sent_at', { withTimezone: true }),
  trialReminder29SentAt: timestamp('trial_reminder_29_sent_at', { withTimezone: true }),
  /**
   * #817 — claimed ONCE, the first time a workspace is a PAYING subscription
   * (`status = 'active'`: not a trial, not a plan change). Same atomic
   * claim-then-act shape as the trial reminders above; released if the analytics
   * send fails. A workspace that cancels and resubscribes does not fire again:
   * "started" is the first time ever, which is what a funnel stage means.
   */
  subscriptionStartedAt: timestamp('subscription_started_at', { withTimezone: true }),
  ...timestamps,
});

/**
 * Idempotency ledger for webhook delivery. Stripe re-sends events; a handler must
 * run at most once per event id. We claim the id here in the same breath as
 * applying the change — a duplicate delivery finds the row and no-ops.
 */
export const billingEvents = pgTable('billing_events', {
  /** Stripe event id (evt_…) — the idempotency key. */
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * MN-168 — durable, increment-on-write metering. One row per
 * (workspace, calendar month, metric); `count` only ever goes up via an
 * atomic upsert. Deliberately NOT a live COUNT over automation_runs / agent
 * Runs: increment-on-write means the "your-own-AI is never metered" guarantee
 * is structural — the only call sites that increment this table are gated on
 * `runClass === 'non_ai'`, so a your-own-AI or StoryOS-AI run has literally no
 * code path that reaches it (EntitlementsService.recordNonAiRun).
 *
 * `metric` stays a free-form key so a new metered line (or, per MN-195, an
 * unbilled abuse-detection counter on a different period granularity —
 * `periodStart` is just "start of the current bucket", not necessarily a
 * calendar month) reuses this table rather than growing a sibling one.
 */
export const usageCounters = pgTable(
  'usage_counters',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Start of the counting bucket — first-of-month for billing metrics
     * (MN-168), start-of-hour for abuse-detection ones (MN-195). */
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    metric: text('metric').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [uniqueIndex('usage_counters_uq').on(t.workspaceId, t.periodStart, t.metric)],
);

/**
 * MN-189 — StoryOS AI prepaid credits. Modeled as a balance (this table) plus
 * an append-only ledger (aiCreditTransactions) — NOT a subscription line
 * (ADR-0014's per-workspace subscription is the plan; this is orthogonal and
 * exists independent of plan/cancellation, matching "the AI add-on is
 * available on any plan"). All money here is in CENTS, matching Stripe.
 */
export const aiCreditBalances = pgTable('ai_credit_balances', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  balanceCents: integer('balance_cents').notNull().default(0),
  autoReloadEnabled: boolean('auto_reload_enabled').notNull().default(false),
  /** Trigger a reload when balance drops to/below this. */
  autoReloadThresholdCents: integer('auto_reload_threshold_cents'),
  /** How much to add when auto-reload fires. */
  autoReloadAmountCents: integer('auto_reload_amount_cents'),
  /**
   * MN-189 follow-up (#265) — the off-session charge mutex. Set (claimed) the
   * moment a threshold-crossing attempt starts, cleared the moment it
   * concludes (success or failure). The claim is an atomic
   * `UPDATE ... WHERE auto_reload_claimed_at IS NULL` (same shape as
   * TrialRemindersService's sentAt columns), so two `recordUsage()` calls
   * crossing the threshold in the same instant can never both win it —
   * exactly one proceeds to call Stripe.
   */
  autoReloadClaimedAt: timestamp('auto_reload_claimed_at', { withTimezone: true }),
  /** Consecutive off-session charge failures since the last success. Reset to
   * 0 on a successful reload; drives the retry backoff and the eventual
   * auto-disable (see AiCreditsService.AUTO_RELOAD_MAX_ATTEMPTS). */
  autoReloadFailureCount: integer('auto_reload_failure_count').notNull().default(0),
  /** Earliest time AutoReloadRetryService's sweep (or a future usage event)
   * may retry a failed reload. NULL means no retry is pending — either
   * nothing has failed, or retries were exhausted and auto-reload was
   * disabled. */
  autoReloadNextRetryAt: timestamp('auto_reload_next_retry_at', { withTimezone: true }),
  ...timestamps,
});

export const aiCreditTransactionType = pgEnum('ai_credit_transaction_type', [
  'top_up',
  'usage',
  'refund',
  'adjustment',
]);

/**
 * One row per balance-changing event — top-ups are positive, usage is
 * negative. `tokensIn`/`tokensOut`/`ourCostCents` are only set on `usage`
 * rows (per-run cost attribution, MN-188's other half); `stripePaymentIntentId`
 * only on `top_up` (idempotency key — see AiCreditsService.applyTopUp).
 *
 * `expiresAt`/`remainingCents` (MN-189 follow-up, #265): credits expire 12
 * months after purchase (MN-189's original proposal — implemented rather than
 * left perpetual, since this is greenfield with no production balances yet).
 * Only ever set on `top_up` rows — `remainingCents` starts equal to
 * `amountCents` and is decremented FIFO (oldest top-up first) as usage
 * consumes it, in the same transaction as the debit
 * (AiCreditsService.recordUsage). `expiresAt` is checked lazily — at
 * getBalance()/recordUsage() time, not via a cron sweep — the simplest
 * correct option given this ledger has no scheduled-sweep infra of its own
 * yet: any top-up past its expiry with `remainingCents > 0` gets that
 * remainder forfeited (an `adjustment` ledger row records the forfeiture) the
 * next time the balance is touched.
 */
export const aiCreditTransactions = pgTable(
  'ai_credit_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    type: aiCreditTransactionType('type').notNull(),
    /** Signed: positive credits the balance, negative debits it. */
    amountCents: integer('amount_cents').notNull(),
    tokensIn: integer('tokens_in'),
    tokensOut: integer('tokens_out'),
    ourCostCents: integer('our_cost_cents'),
    stripePaymentIntentId: text('stripe_payment_intent_id').unique(),
    /** `top_up` rows only: 12 months after `createdAt`. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** `top_up` rows only: starts at `amountCents`, FIFO-decremented by usage,
     * zeroed by lazy expiry once `expiresAt` passes. */
    remainingCents: integer('remaining_cents'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ai_credit_transactions_workspace_idx').on(t.workspaceId, t.createdAt)],
);

/**
 * MN-195 — fair-use guard. NOT a cap, NOT a throttle: "no record limits,
 * ever" is a headline promise, so this only ever FLAGS a workspace whose
 * write rate looks like abuse (scraping, dump, free-database-backend use) for
 * a human to review case-by-case — it never blocks or slows a single write.
 * One row per (workspace, metric, hour) that crossed the threshold — the
 * unique constraint is what makes flagging idempotent within an hour even if
 * checked on every write in a burst.
 */
export const abuseFlags = pgTable(
  'abuse_flags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    metric: text('metric').notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    /** The count that crossed the line, and the line itself — both logged so
     * a human reviewing later sees exactly how far over it went. */
    value: integer('value').notNull(),
    threshold: integer('threshold').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('abuse_flags_workspace_metric_window_uq').on(
      t.workspaceId,
      t.metric,
      t.windowStart,
    ),
  ],
);

/**
 * MN-196 — per-workspace entitlement overrides, the delivery mechanism for
 * Enterprise contracts, comps, grandfathering, and temporary support grants.
 * One row per workspace (upsert on set); each field is independently
 * nullable — null means "no override, fall through to the plan default"
 * (EntitlementsService.getLimits() / canCreateWorkspace()). MN-104's admin
 * panel is the intended write surface; this ships the data model +
 * resolution logic it will call into.
 */
export const workspaceEntitlementOverrides = pgTable('workspace_entitlement_overrides', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  includedSeats: integer('included_seats'),
  automationRunsPerMonth: integer('automation_runs_per_month'),
  maxWorkspaces: integer('max_workspaces'),
  /** e.g. {"sso": true, "auditLog": true, "prioritySupport": true} — record-keeping today; nothing enforces individual flags yet. */
  featureFlags: jsonb('feature_flags'),
  reason: text('reason').notNull(),
  /** null = never expires. Lazy check-on-read (same pattern as MN-192's trial sweep) ignores an expired override without deleting the row — the audit trail stays intact. */
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdBy: text('created_by').notNull(),
  ...timestamps,
});

export const entitlementOverrideEventAction = pgEnum('entitlement_override_event_action', [
  'set',
  'clear',
]);

/**
 * Append-only audit trail — "every override change is audit-logged" (MN-196
 * AC). Never updated or deleted; the override row above always reflects only
 * the CURRENT state, this table is the history of how it got there.
 */
export const entitlementOverrideEvents = pgTable(
  'entitlement_override_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorUserId: text('actor_user_id').notNull(),
    action: entitlementOverrideEventAction('action').notNull(),
    /** Full override field snapshot at the time of this event. */
    snapshot: jsonb('snapshot').notNull(),
    reason: text('reason').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('entitlement_override_events_workspace_idx').on(t.workspaceId, t.createdAt)],
);

/**
 * MN-104 — the instance operator flag. NOT a column on `user`: better-auth
 * owns that table (see auth-schema.ts's own comment) and app columns don't
 * belong on it. Presence of a row = platform admin; this is a small,
 * append-and-delete table, not a boolean anyone flips on a user record.
 * `grantedBy` is null for the env-seeded first operator (nobody granted it —
 * it came from PLATFORM_ADMIN_EMAIL at boot).
 */
export const platformAdmins = pgTable('platform_admins', {
  userId: text('user_id').primaryKey(),
  grantedBy: text('granted_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * MN-252 — the workspace credential registry. One row per connected external
 * provider (Apify, Resend, and — once the follow-up tickets land their own
 * descriptors — LinkedIn/Meta/YouTube via OAuth2). Replaces the ad-hoc
 * plaintext `workspaces.settings.{slack,linear,github}` blobs for anything
 * new; those three keep working as-is (migrating them is an explicit
 * non-goal here).
 *
 * `authSealed` is the secretbox (apps/api/src/common/secretbox.ts) ciphertext
 * of the provider's auth JSON (an API key, or an OAuth token pair) — the
 * plaintext is never stored, logged, or returned by any endpoint.
 * `errorStreak`/`breakerOpenUntil` are pre-provisioned columns for MN-253's
 * circuit breaker; nothing writes `breakerOpenUntil` yet.
 */
export const connectionStatus = pgEnum('connection_status', [
  'active',
  'expired',
  'revoked',
  'error',
]);

/**
 * #1048 — every Connections OAuth `state` nonce that has completed a callback. The primary key IS the once-only rule: a second
 * callback with the same state fails its insert. Rows older than the state's 10-minute life are pruned on use (an expired
 * state is refused by its own timestamp, so nothing needs them after that).
 */
export const oauthStateUses = pgTable('oauth_state_uses', {
  nonce: text('nonce').primaryKey(),
  usedAt: timestamp('used_at', { withTimezone: true }).notNull().defaultNow(),
});

export const connections = pgTable(
  'connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Provider descriptor id (providers/index.ts registry key) — e.g. "apify". */
    provider: text('provider').notNull(),
    /** Admin-chosen display name, distinguishing multiple connections to one provider. */
    name: text('name').notNull(),
    /** secretbox ciphertext of the auth JSON — never the plaintext. */
    authSealed: text('auth_sealed').notNull(),
    /** OAuth scopes actually granted; [] for api_key/smtp providers. */
    scopes: jsonb('scopes').notNull().default([]),
    status: connectionStatus('status').notNull().default('active'),
    lastOkAt: timestamp('last_ok_at', { withTimezone: true }),
    errorStreak: integer('error_streak').notNull().default(0),
    /** Pre-provisioned for MN-253's circuit breaker — unused until then. */
    breakerOpenUntil: timestamp('breaker_open_until', { withTimezone: true }),
    /**
     * MN-253 — per-connection token-bucket state (common/token-bucket.ts),
     * `{ tokens: number, lastRefillAt: string }`. Null until the first job
     * runs against this connection; JobRunnerService seeds it from the
     * provider descriptor's `rateLimit` default on first use.
     */
    connectionRateState: jsonb('connection_rate_state'),
    /**
     * #239 — daily API-quota budget for read-heavy sources (YouTube: 1 unit/
     * call). Shape: `{ date: 'YYYY-MM-DD', used: number }`, reset whenever
     * `date` rolls over. Nullable — untouched by connections that never back
     * a source. Scoped separately from `connectionRateState` above: that one
     * is MN-253's action-execution token bucket (retry/circuit-breaker
     * concern); this is a same-day usage ceiling for scheduled polling, a
     * different failure mode (silently blowing a provider's daily cap) with a
     * different owner (SourcesService).
     */
    quotaState: jsonb('quota_state'),
    createdBy: text('created_by'),
    ...timestamps,
  },
  (t) => [index('connections_workspace_provider_idx').on(t.workspaceId, t.provider)],
);

/**
 * #20 — one database ↔ Google Calendar mapping. Credentials stay in
 * `connections`; this table contains only non-secret mapping/config state.
 */
export const calendarSyncBindings = pgTable(
  'calendar_sync_bindings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    calendarId: text('calendar_id').notNull(),
    calendarName: text('calendar_name').notNull(),
    startFieldId: uuid('start_field_id')
      .notNull()
      .references(() => fields.id, { onDelete: 'cascade' }),
    endFieldId: uuid('end_field_id').references(() => fields.id, { onDelete: 'set null' }),
    descriptionFieldId: uuid('description_field_id').references(() => fields.id, {
      onDelete: 'set null',
    }),
    /** push is the shipped first vertical; pull/two_way are reserved follow-ups. */
    direction: text('direction').notNull().default('push'),
    status: text('status').notNull().default('active'),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdBy: text('created_by'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('calendar_sync_bindings_database_calendar_uq').on(t.databaseId, t.calendarId),
    index('calendar_sync_bindings_workspace_idx').on(t.workspaceId),
  ],
);

/** Stable record↔event identity for idempotent create/update/delete push sync. */
export const calendarEventLinks = pgTable(
  'calendar_event_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bindingId: uuid('binding_id')
      .notNull()
      .references(() => calendarSyncBindings.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    externalEventId: text('external_event_id').notNull(),
    externalUpdatedAt: timestamp('external_updated_at', { withTimezone: true }),
    /** Preserves Google's date-vs-dateTime semantics across StoryOS ISO normalization. */
    externalAllDay: boolean('external_all_day').notNull().default(false),
    contentHash: text('content_hash'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('calendar_event_links_binding_record_uq').on(t.bindingId, t.recordId),
    uniqueIndex('calendar_event_links_binding_external_uq').on(t.bindingId, t.externalEventId),
  ],
);

/**
 * Cached GitHub PR review (inline) comments (#43) — the local half of the
 * bi-directional sync: outbound writes POST to GitHub first and cache the
 * result here; inbound arrives via the `pull_request_review_comment` webhook
 * event or the manual re-sync poll. GitHub, not this table, is the source of
 * truth — a row here is a read cache, never the only copy of a comment.
 *
 * `commentId`/`inReplyToId` are `text`: GitHub comment ids are int64, past
 * JS's safe-integer range. Unique on (workspaceId, commentId) so a webhook
 * redelivery or a re-poll upserts instead of duplicating.
 */
export const githubReviewComments = pgTable(
  'github_review_comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** "owner/name". */
    repo: text('repo').notNull(),
    prNumber: integer('pr_number').notNull(),
    /** GitHub's review-comment id. */
    commentId: text('comment_id').notNull(),
    /** The thread parent's GitHub comment id, null for a thread's first comment. */
    inReplyToId: text('in_reply_to_id'),
    /** Null for a reply (GitHub's reply payload omits path/line; it belongs to the parent's anchor). */
    path: text('path'),
    line: integer('line'),
    side: text('side'),
    diffHunk: text('diff_hunk'),
    authorLogin: text('author_login'),
    body: text('body').notNull(),
    /** content → count, refreshed on read/react — a cache, not a ledger. */
    reactions: jsonb('reactions').notNull().default({}),
    githubCreatedAt: timestamp('github_created_at', { withTimezone: true }),
    githubUpdatedAt: timestamp('github_updated_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('github_review_comments_workspace_comment_uq').on(t.workspaceId, t.commentId),
    index('github_review_comments_pr_idx').on(t.workspaceId, t.repo, t.prNumber),
  ],
);

/**
 * #33 — the cloud referral program. One row per user who has ever generated
 * a link; the code is the public, shareable identifier (never the user id).
 * Gated at the API layer by `StripeService.enabled` (StripeService is the
 * existing cloud-vs-self-host signal — MN-166's `enabled` flag; no separate
 * CLOUD_MODE flag exists in this codebase and none is added here), same as
 * Billing. No FK to `user` — every other user-id column in this schema
 * (memberships.userId, connections.createdBy, …) is a bare text id, since
 * better-auth (not drizzle) owns that table.
 */
export const referralCodes = pgTable('referral_codes', {
  userId: text('user_id').primaryKey(),
  code: text('code').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One row per successfully-attributed referred sign-up — first-touch,
 * one-time: `refereeUserId` is unique so a user can only ever be credited to
 * the one referrer whose link/cookie got there first, and re-attributing is a
 * no-op (ReferralsService.attribute uses onConflictDoNothing on this
 * uniqueness). `convertedAt` flips once, the first time ANY workspace this
 * referee admins upgrades off Free (BillingService.reconcileSubscription
 * calls ReferralsService.recordConversionIfEligible) — never re-armed, so a
 * downgrade-then-upgrade cycle can't be farmed for a second reward.
 */
export const referralSignups = pgTable(
  'referral_signups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull(),
    referrerUserId: text('referrer_user_id').notNull(),
    refereeUserId: text('referee_user_id').notNull(),
    convertedAt: timestamp('converted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('referral_signups_referee_uq').on(t.refereeUserId),
    index('referral_signups_referrer_idx').on(t.referrerUserId),
  ],
);

/**
 * MN-253 — the durable action-job queue. One row per external-action attempt
 * chain: `actions.service.ts`'s execute() enqueues a row here instead of
 * running an external action kind (send_email, post_social.*, http_request,
 * youtube_upload — added by MN-256/257/258/259/263) inline, and
 * JobRunnerService's claim loop (SKIP LOCKED) runs it with backoff retries.
 *
 * `idempotencyKey` is UNIQUE — enqueue() does `INSERT … ON CONFLICT DO
 * NOTHING`, so a duplicate enqueue call for the same rule/record/run/action
 * index never creates a second row; it returns the existing one instead.
 *
 * `connectionId` is nullable (SET NULL) so deleting a connection never loses
 * job history, but is set whenever a job targets one — it's what the claim
 * loop joins against for the per-connection circuit breaker and rate limit.
 *
 * `ruleId` is SET NULL (not cascade) so a job that already ran keeps its
 * history if the owning rule is later deleted.
 */
export const automationJobs = pgTable(
  'automation_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ruleId: uuid('rule_id').references(() => automations.id, { onDelete: 'set null' }),
    /** MN-255 fix: intentionally NOT a FK. `runId` is minted by
     * AutomationsService BEFORE the automation_runs row exists — `runRule()`/
     * `runHookRule()` pass the pre-minted id into `actions.execute()` and only
     * INSERT automation_runs afterward, once execute() returns (see
     * automations.service.ts's own comment: "actions.execute() needs it
     * before the run row exists"). A hard FK here would make enqueue() throw
     * a foreign-key violation for exactly the case it exists to support — a
     * job (or, discovered via MN-255, an approval) created mid-execute(). A
     * dangling runId (the automation_runs insert never happens, e.g. a crash)
     * is a harmless orphan reference, not a correctness problem. */
    runId: uuid('run_id'),
    connectionId: uuid('connection_id').references(() => connections.id, { onDelete: 'set null' }),
    /** MN-255: set only when this job was enqueued by ApprovalsService.approve()
     * — lets JobRunnerService post a follow-up "executed"/"failed" comment on
     * the triggering record once the job settles. SET NULL, not cascade: a
     * job that already ran keeps its history if the approval row is pruned. */
    approvalId: uuid('approval_id').references(() => approvals.id, { onDelete: 'set null' }),
    actionIndex: integer('action_index').notNull(),
    /** e.g. 'send_email', 'post_social.linkedin' — the executor registry key. */
    kind: text('kind').notNull(),
    /** FROZEN at enqueue: rendered action config + { workspaceId, databaseId, recordId, actorId }. */
    payload: jsonb('payload').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    /** queued | running | succeeded | failed | canceled */
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    /** short (30s) | long (15min) | upload (60min) — see common/backoff-schedule.ts. */
    timeoutClass: text('timeout_class').notNull().default('short'),
    /** Set when claimed; the reaper reverts a job stuck 'running' past its
     * timeoutClass duration back to 'queued' so an API restart never loses it. */
    startedAt: timestamp('started_at', { withTimezone: true }),
    /** Redacted (common/redact-secrets.ts) + truncated to 8KB. */
    lastError: text('last_error'),
    /** Redacted provider response + artifact id, whatever the executor returns. */
    artifact: jsonb('artifact'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('automation_jobs_idempotency_key_idx').on(t.idempotencyKey),
    index('automation_jobs_claim_idx').on(t.status, t.nextAttemptAt),
    index('automation_jobs_connection_idx').on(t.connectionId),
  ],
);

/**
 * #694 — durable bulk record operations (update/delete), the remaining half
 * of #653's chunking AC that #653 itself explicitly did not build.
 * Deliberately NOT routed through `automationJobs`/`JobRunnerService`: that
 * table models "call one registered executor for one automation action" (a
 * `kind` string dispatching to a function), whereas a bulk op is "apply the
 * SAME operation to N record ids, in chunks, tracking exactly which have
 * been attempted" — a different shape that would have forced payload/
 * status semantics onto a table that already means something specific.
 * Confirmed via #694's own research this needed a genuine new mechanism,
 * not a reuse.
 *
 * `cursor` is the resumability guarantee AC #3 asks for: it's the count of
 * `recordIds` already attempted (success or failure, both recorded before
 * the cursor advances), persisted after EVERY chunk — not just at the end —
 * so a process that dies mid-run leaves an accurate stopping point for the
 * next tick to resume from, rather than relying on retries being idempotent
 * (the weaker guarantee #653's own synchronous endpoints settled for).
 */
export const bulkRecordJobs = pgTable(
  'bulk_record_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    source: text('source').notNull().default('human'),
    /**
     * #1174 / ADR-0021 §7 — the agent run that enqueued this job, when it was a RUN credential (the EventOrigin shape). The job is
     * processed on a timer, long after the request's AsyncLocalStorage is gone, so without this column the events it emits would
     * read as a person's and an outward automation they fire would run unheld. Null for everything else.
     */
    origin: jsonb('origin'),
    op: text('op').notNull(), // 'update' | 'delete'
    /** Frozen at enqueue — the exact set this job will process, in order. */
    recordIds: jsonb('record_ids').notNull(),
    /** Only for op = 'update'. */
    values: jsonb('values'),
    /** How many of recordIds have been ATTEMPTED so far (success or failure) —
     *  the resumability cursor, not just a progress display number. */
    cursor: integer('cursor').notNull().default(0),
    succeeded: integer('succeeded').notNull().default(0),
    /** Array<{record_id, message}> — never lost when the job keeps going after
     *  a chunk partially fails (#653/#686's own "never silent partial
     *  completion" bar, extended to a durable job). */
    failed: jsonb('failed').notNull().default([]),
    /** Array<{record_id, version_id}> — only for op = 'update'; the same
     *  shape #653's synchronous batchUpdate already returns, so undo works
     *  identically whether the edit ran synchronously or as a job. */
    restorable: jsonb('restorable').notNull().default([]),
    /** queued | running | succeeded | partially_failed | failed */
    status: text('status').notNull().default('queued'),
    /** Set when claimed; the reaper reverts a job stuck 'running' past its
     *  budget back to 'queued' so an API restart never strands it mid-run —
     *  same convention as automationJobs.startedAt. */
    startedAt: timestamp('started_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('bulk_record_jobs_claim_idx').on(t.status),
    index('bulk_record_jobs_database_idx').on(t.databaseId),
  ],
);

/**
 * MN-255 — the approval gate. A `require_approval` action stops here instead
 * of running: `actionSnapshot` is the FULLY RENDERED action (every {Field}/
 * {payload} token already interpolated, at request time — see
 * actions.service.ts's `execute()`) so a record edit between "queued for
 * approval" and "approved" can never change what eventually runs. `runId` is
 * SET NULL (not cascade) for the same reason `automationJobs.ruleId` is: an
 * approval that already resolved keeps its history if the run row is later
 * pruned. `ruleId` likewise SET NULL if the rule itself is deleted.
 */
export const approvals = pgTable(
  'approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ruleId: uuid('rule_id').references(() => automations.id, { onDelete: 'set null' }),
    /** Not a FK — see `automationJobs.runId`'s comment: this row is inserted
     * BY `actions.service.ts execute()`, which runs strictly before
     * `runRule()`/`runHookRule()` insert the automation_runs row for this
     * same `runId`. A hard FK would 500 on every gated action. */
    runId: uuid('run_id'),
    recordId: uuid('record_id'),
    actionIndex: integer('action_index').notNull(),
    /** FROZEN rendered action — see module doc above. */
    actionSnapshot: jsonb('action_snapshot').notNull(),
    /** Human-readable summary for the Inbox card. */
    previewText: text('preview_text').notNull(),
    /** pending | approved | rejected | expired */
    status: text('status').notNull().default('pending'),
    /** Who must decide. Defaults to the rule's createdBy at insert time —
     * see ApprovalsService.approverFor() — with `automations.approverId` as
     * a per-rule override. */
    approverId: text('approver_id'),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    reason: text('reason'),
    expiresAt: timestamp('expires_at', { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '7 days'`),
    ...timestamps,
  },
  (t) => [index('approvals_workspace_status_expiry_idx').on(t.workspaceId, t.status, t.expiresAt)],
);

/**
 * #542 Phase 2 — a workspace-DECLARED gate over an action class, the thing
 * ticket #542 itself distinguishes from `AgentsService`'s existing per-agent
 * `approval_policy` field: that one is a checkbox an agent's OWNER sets on
 * that one agent's own record, so an agent whose owner forgot to check it
 * sails straight through. This table is the operator's own rule, checked
 * regardless of what any individual agent declares about itself — "the
 * platform stops the agent, not the prompt."
 *
 * Only one action class exists today: 'delete_records'. The column is text,
 * not an enum, so adding 'publish'/'spend' (Phase 3, per this ticket's own
 * phasing) never needs a migration, only a new value.
 *
 * Scope is workspace by default (`space_id`/`database_id` both null); a
 * narrower row at either level overrides the workspace default for that
 * scope — resolution is database beats space beats workspace, most-specific
 * wins, mirroring the `access_grants` precedent for scoped rows.
 *
 * `approver_id` is REQUIRED and validated at write time (ActionGatesService)
 * to be a real admin of the workspace — deliberately not resolved dynamically
 * at check time the way `approvals.approver_id` falls back through a rule's
 * owner, because ticket #542's own AC demands a gate can never exist with no
 * one able to clear it: naming a real admin up front is what makes that
 * refusal possible to enforce at declaration time rather than discovered
 * later as a lockout.
 */
export const actionGatePolicies = pgTable(
  'action_gate_policies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    spaceId: uuid('space_id').references(() => spaces.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id').references(() => databases.id, { onDelete: 'cascade' }),
    actionClass: text('action_class').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    approverId: text('approver_id').notNull(),
    createdBy: text('created_by').notNull(),
    ...timestamps,
  },
  (t) => [
    // Scope columns are part of the key (not a partial unique index on the
    // nullable columns alone) so Postgres treats NULL-vs-NULL as distinct
    // rows the same way it already does for every other nullable-scope
    // uniqueness constraint in this schema (e.g. access_grants) — two
    // different admins can't accidentally collide on "the workspace-wide
    // delete_records policy" only because both left space/database null,
    // but a single workspace-wide row per action class is still the
    // intended shape, enforced by ActionGatesService's own upsert-by-scope
    // lookup rather than the DB constraint (Postgres can't express "unique
    // including NULLs as equal" without a separate partial index per scope
    // shape, which isn't worth the complexity for an admin-only write path).
    index('action_gate_policies_workspace_class_idx').on(t.workspaceId, t.actionClass),
  ],
);

/**
 * #1104 — a PER-AGENT gate on record create/update. An agent's own `approval_policy` can hold a delete, a webhook,
 * an email, a button or an outward action, but never an ordinary record write; this is the table that lets an admin say
 * "this agent proposes, a person approves" and have the platform enforce it instead of the prompt.
 *
 * A TABLE, deliberately not a field on the Agent record: any contributor, and the gated agent itself through its own
 * write scope, can edit an Agent record, so a gate stored there would be a gate the agent can remove. These rows are
 * written only by a person who is a workspace admin (AgentWriteGatesController) or by a pack install.
 *
 * `agent_id` is the Agents-database record id (not an FK: records are soft-deleted and a gate on a vanished agent
 * simply never matches). `database_id` null = every database. `fields` null = any write; set = only a write that touches
 * one of those field api_names (a create counts the fields it supplies).
 */
export const agentWriteGates = pgTable(
  'agent_write_gates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').notNull(),
    /** 'create' | 'update' (one or both). */
    operations: text('operations').array().notNull(),
    databaseId: uuid('database_id').references(() => databases.id, { onDelete: 'cascade' }),
    fields: text('fields').array(),
    enabled: boolean('enabled').notNull().default(true),
    createdBy: text('created_by').notNull(),
    ...timestamps,
  },
  (t) => [index('agent_write_gates_workspace_agent_idx').on(t.workspaceId, t.agentId)],
);

/**
 * #231 — validation rules: a write that would leave a record invalid is REFUSED, inside the write's own
 * transaction. See `packages/schemas/src/validation-rules.ts` for the semantics. The condition is stored as the
 * filter AST (field api_names), so it is evaluated by the same compiler saved views use; a rule whose field was
 * later deleted is skipped and reported as dangling rather than refusing every write to the database.
 *
 * Applies to EVERY writer, admins and people in the web app included, and has NO bypass: a rule that is wrong
 * is changed (visible, recorded), never skipped (invisible). That is the difference from an action gate, which
 * is about AUTHORITY and exempts a person; validity cannot be exempted because the data does not know who wrote it.
 */
export const validationRuleTrigger = pgEnum('validation_rule_trigger', ['create', 'update', 'transition']);
export const validationRules = pgTable(
  'validation_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    trigger: validationRuleTrigger('trigger').notNull(),
    /** transition only: the select/workflow field and the option id it must move TO. */
    transitionFieldId: uuid('transition_field_id'),
    transitionTo: text('transition_to'),
    condition: jsonb('condition').notNull().$type<Record<string, unknown>>(),
    message: text('message').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdBy: text('created_by').notNull(),
    ...timestamps,
  },
  (t) => [index('validation_rules_database_idx').on(t.databaseId)],
);

/**
 * Who can see a skill (#40 AC #1, widened by #841 to four Drive-shaped tiers):
 *   personal — "Only me": its owner, and workspace admins (admins read everything).
 *   members  — the owner plus the people named in `skill_members`.
 *   shared   — every active member of the workspace ("Workspace"; the default for a skill
 *              a PERSON creates).
 *   public   — everyone with the unauthenticated link `public_token`, and every member.
 * The first and third are the original two values, unchanged in meaning: existing rows keep
 * exactly who could see them. NOTE the API never calls `personal` "private":
 * docs/architecture/personal-space.md uses that word for private-FROM-admins.
 */
export const skillVisibility = pgEnum('skill_visibility', ['personal', 'members', 'shared', 'public']);

/**
 * #40 — the Skills framework: named, reusable instruction+workflow bundles for
 * the StoryOS agent. Deliberately its own table rather than a provisioned
 * "pack" database (contrast AgentsService.ensurePack): a skill is portable,
 * hand-authored prose meant to round-trip through Markdown/SKILL.md/ChatGPT
 * export, not a schema of typed fields a person would browse as records.
 *
 * `lastRun*` is bookkeeping for the manual-run surface (ADR-0010 §3's runtime
 * seam, reused rather than duplicated — see skills.service.ts) — a skill run
 * is ad hoc and synchronous, so it has no Run record of its own to read this
 * off of the way an agent run does.
 */
export const skills = pgTable(
  'skills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The author — always set, regardless of visibility (better-auth id, text). */
    ownerId: text('owner_id').notNull(),
    // #832: `shared` by default (everything visible to every member until that proves a
    // problem). `personal` stays in the enum — per-skill privacy is wanted later, and removing
    // a value is a migration while changing a default is not. Existing rows keep their value.
    visibility: skillVisibility('visibility').notNull().default('shared'),
    name: text('name').notNull(),
    description: text('description').notNull(),
    whenToUse: text('when_to_use').notNull(),
    instructions: text('instructions').notNull(),
    /** Array of { input, output } — see skillExampleSchema. */
    examples: jsonb('examples').notNull().default([]),
    /** Tool identifiers the skill may use when run (#41's future MCP allowlist
     * reads straight off this column — see skills.service.ts's header note). */
    allowedTools: jsonb('allowed_tools').notNull().default([]),
    /** Which SKILL_TEMPLATES scaffold this was authored from, `'chat'` once #39
     * lands, or null for a from-scratch skill. Provenance only. */
    sourceTemplate: text('source_template'),
    /**
     * #841 — semver, travels with the skill and appears in exported SKILL.md frontmatter.
     * Without it an import is lossy by construction: every incoming file's version would be
     * discarded. Existing rows take the default; the value is the author's to change.
     */
    version: text('version').notNull().default('1.0.0'),
    /**
     * #841 — the credential for the `public` tier, mirroring a form's `public_token`:
     * server-minted (never client-supplied), unauthenticated read, and CLEARED the moment the
     * skill leaves `public`, so revoking is effective immediately. Null whenever the skill is
     * not public.
     */
    publicToken: text('public_token'),
    /**
     * #442 — WHO authored this: a person typing, or an agent writing over MCP.
     *
     * Deliberately a separate column from `sourceTemplate` even though that one
     * is also called provenance. `sourceTemplate` answers "which scaffold did
     * this start from" and is CALLER-SUPPLIED, so an agent can set it to
     * anything; this answers "was a human at the keyboard" and is derived from
     * the request's auth (`req.auth.source`) exactly as #390 derives a record
     * write's source. Provenance that can be claimed by its subject is not
     * provenance — the same reasoning api_tokens.origin's note gives.
     *
     * A skill is instructions a future agent will follow, so this is what lets
     * a reader tell an agent-written instruction from a human-written one
     * without having to trust the instruction.
     */
    source: changeSource('source').notNull().default('human'),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    lastRunStatus: text('last_run_status'), // 'ok' | 'error'
    lastRunSteps: jsonb('last_run_steps'),
    ...timestamps,
  },
  (t) => [
    index('skills_workspace_visibility_idx').on(t.workspaceId, t.visibility),
    index('skills_owner_idx').on(t.workspaceId, t.ownerId),
    uniqueIndex('skills_public_token_uq').on(t.publicToken).where(sql`${t.publicToken} IS NOT NULL`),
  ],
);

/**
 * #841 — who a `members`-tier skill is shared with. A plain membership join: `(skill_id,
 * user_id)`, NO roles, NO precedence, NO billing semantics, NO hierarchy. Visibility itself
 * lives on the skill; this only enumerates WHO for one tier.
 *
 * Deliberately NOT a fourth scope on `access_grants` (Otto's ruling on #841): that table
 * encodes a containment hierarchy (space > database > record), carries roles, and is the
 * billing boundary, and a skill is outside all three. The mitigation for "who can see this"
 * having two homes is a rule, not a hope: no grant consumer ever reads this table, and the
 * skill resolver (SkillsService.canSee / visibleWhere) never reads `access_grants`.
 */
export const skillMembers = pgTable(
  'skill_members',
  {
    skillId: uuid('skill_id')
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.skillId, t.userId] }), index('skill_members_user_idx').on(t.userId)],
);

/** What kind of live object a `pack_install_items` row tracks (MN-219 / #161). */
export const packInstallItemKind = pgEnum('pack_install_item_kind', [
  'database',
  'field',
  'relation',
  'state',
  'agent',
  'trigger',
  'derived_field',
  'view',
  'automation',
  'sample_record',
  'skill',
  'record_template',
]);
export const packInstallItemAction = pgEnum('pack_install_item_action', ['created', 'reused']);

/**
 * ticket #1218 - a record template: a named starting point for a new record in ONE database (a bug report, a feature request).
 * `values` is keyed by field api_name and holds real option ids, plus the `$me` / `$date:+Nd` tokens resolved when a record is made
 * from it; `body` is the record's description document as Markdown, sections and all. `origin` says where it came from ('pack' =
 * installed by a pack, 'user' = authored or saved from a record); editing a pack's template does not change `origin`, because
 * uninstall asks "did the content change", by hash, not "who made it". Deleting the database deletes its templates.
 */
export const recordTemplates = pgTable(
  'record_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    values: jsonb('values').notNull().default({}),
    body: text('body'),
    origin: text('origin').notNull().default('user'),
    createdBy: text('created_by'),
    ...timestamps,
  },
  (t) => [index('record_templates_database_idx').on(t.databaseId)],
);

/**
 * One install (or re-install) of a Business Pack into a workspace (MN-219 /
 * #161).
 *
 * The installer (#160) is otherwise entirely stateless — every "does this
 * already exist" check is a live name lookup, which is enough for
 * idempotency but not for two things #161 needs: telling an install's own
 * re-run apart from a genuine name collision with something the user made,
 * and clean uninstall (remove what's unmodified, keep what the user has
 * since changed, with a warning). Both need to know what a pack installed,
 * which nothing recorded before this table existed.
 */
export const packInstalls = pgTable(
  'pack_installs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    version: text('version').notNull(),
    installedBy: text('installed_by').notNull(),
    /** Set once uninstalled; the row stays for history rather than being deleted. */
    uninstalledAt: timestamp('uninstalled_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index('pack_installs_workspace_slug_idx').on(t.workspaceId, t.slug)],
);

/**
 * One object a pack install created or reused.
 *
 * `contentHash` is a snapshot of the object's pack-relevant fields at install
 * time (see `packs.service.ts`'s `contentHashOf`), populated only for the
 * kinds uninstall independently removes (view/automation/agent/skill — see
 * `packUninstallResultSchema`'s doc). Null for every other kind: they are
 * tracked for provenance (collision detection) but uninstall never acts on
 * them, so there is nothing to diff.
 */
export const packInstallItems = pgTable(
  'pack_install_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    packInstallId: uuid('pack_install_id')
      .notNull()
      .references(() => packInstalls.id, { onDelete: 'cascade' }),
    kind: packInstallItemKind('kind').notNull(),
    /** The `preview`-style label — a bare name, or `"<database>.<name>"`. */
    name: text('name').notNull(),
    entityId: uuid('entity_id').notNull(),
    action: packInstallItemAction('action').notNull(),
    contentHash: text('content_hash'),
    /**
     * #977 — AGENTS only: which pack version this agent's pack-defined content (goal, instructions, scopes, approval policy) came
     * from, and a hash of that content as the pack shipped it. An update compares the LIVE agent's content to `source_hash`: equal means
     * the person never changed it, so the update applies automatically; different means they edited it (Keep mine by default). Null on
     * every agent installed before this was recorded: its origin is unknown, so it is treated as edited and never overwritten.
     * (`content_hash` above is a different thing: the whole record, for uninstall's modified-since-install check.)
     */
    packVersion: text('pack_version'),
    sourceHash: text('source_hash'),
    ...timestamps,
  },
  (t) => [
    index('pack_install_items_install_idx').on(t.packInstallId),
    index('pack_install_items_entity_idx').on(t.kind, t.entityId),
  ],
);

/**
 * #239 — the Sources framework. A source is NOT a workflow: it's a scheduled
 * sync that UPSERTS external items into a normal database by an external
 * key, so a database fed by a source is otherwise a completely ordinary
 * database — views, record_created automations, agents over MCP all just
 * work. `providerSource` is a free-text registry key (providers/index.ts, an
 * "id.subresource" shape like "youtube.comments") — never a schema change to
 * register a new one, same reasoning as `connections.provider`.
 *
 * `fieldMapping` is `{ external_key: field_id }`; `externalKeyFieldId` names
 * which mapped field_id is the upsert key (must also appear as one of
 * fieldMapping's values). `cursor` is provider-owned opaque state (page
 * tokens, watermarks) round-tripped verbatim between sync cycles.
 */
export const sources = pgTable(
  'sources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** SET NULL (not cascade): deleting the connection must not silently
     * delete the source's config/history — it flips to status 'error'
     * instead (SourcesService.tick / ConnectionsService.remove), same
     * "credential gone, history stays" call as automationJobs.connectionId. */
    connectionId: uuid('connection_id').references(() => connections.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    providerSource: text('provider_source').notNull(),
    config: jsonb('config').notNull().default({}),
    targetDatabaseId: uuid('target_database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    fieldMapping: jsonb('field_mapping').notNull().default({}),
    externalKeyFieldId: uuid('external_key_field_id').notNull(),
    schedule: text('schedule').notNull(), // '15m' | 'hour' | 'day' (legacy coarse interval)
    /** #340 — human recurrence (`{ kind:'daily'|'weekly'|'hourly', … }`, see
     * `sourceRecurrenceSchema`). When set, the scheduler fires at the chosen
     * wall-clock slot and IGNORES `schedule`; `schedule` is still populated
     * (derived from the recurrence kind) so the legacy index below and any
     * pre-#340 reader keep working. Null for sources created before #340. */
    recurrence: jsonb('recurrence'),
    status: text('status').notNull().default('active'), // active | paused | error
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    cursor: jsonb('cursor').notNull().default({}),
    createdBy: text('created_by'),
    ...timestamps,
  },
  (t) => [
    index('sources_status_schedule_idx').on(t.status, t.schedule, t.lastSyncAt),
    index('sources_target_database_idx').on(t.targetDatabaseId),
  ],
);

/**
 * One sync attempt of a source (#239). MN-264's Runs & health surface
 * (runs.service.ts) unions this table with automationRuns once both exist —
 * `workspaceId` is denormalized here for exactly the reason automationRuns'
 * doc gives for doing the same off automations->databases: that union (and
 * usage_counters-style accounting) must never need a join through `sources`
 * just to scope by workspace.
 */
export const sourceRuns = pgTable(
  'source_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    status: text('status').notNull(), // running | ok | error | skipped_quota | skipped_cap
    fetched: integer('fetched').notNull().default(0),
    created: integer('created').notNull().default(0),
    updated: integer('updated').notNull().default(0),
    error: text('error'),
    /** Provider-owned run metadata that isn't a universal fetched/created/
     * updated count — MN-262's Apify source uses this for
     * `{ compute_units, apify_run_id, apify_dataset_id }` so compute-unit
     * usage is visible per run without a provider-specific column. Null for
     * every provider that doesn't return `stats` from `sync()`. */
    stats: jsonb('stats'),
  },
  (t) => [
    index('source_runs_source_idx').on(t.sourceId, t.startedAt),
    index('source_runs_workspace_idx').on(t.workspaceId, t.startedAt),
  ],
);

/**
 * Append-only reward ledger — an internal account-credit balance, NOT a live
 * Stripe coupon/promotion-code mutation (deliberately out of scope here; see
 * ReferralsService doc comment for the human-review follow-up this defers
 * to). `sum(amountCents) WHERE referrerUserId = X` is the referrer's earned
 * balance; nothing ever updates or deletes a row, so the ledger itself is the
 * audit trail a human reviews before any of it is applied against a real
 * invoice.
 */
export const referralRewardGrants = pgTable(
  'referral_reward_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    signupId: uuid('signup_id')
      .notNull()
      .references(() => referralSignups.id, { onDelete: 'cascade' }),
    referrerUserId: text('referrer_user_id').notNull(),
    amountCents: integer('amount_cents').notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('referral_reward_grants_referrer_idx').on(t.referrerUserId)],
);

/**
 * MN-220 — Business Packs community marketplace, v1 (curated, not open).
 *
 * Three tables, one flow: an admin `POST .../packs/submissions` an exported
 * manifest plus listing metadata → a `pack_submissions` row, `pending`. A
 * platform admin reviews it (`admin.controller.ts`); `approve` is the only
 * path that ever writes to `published_packs`/`published_pack_versions` — see
 * `MarketplaceService.review`'s doc for why there is deliberately no
 * self-serve auto-publish. `reject` only annotates the submission.
 *
 * `published_packs` is one row per slug (the listing); `published_pack_versions`
 * is the changelog — one row per approved version, newest queried by
 * `publishedAt`. Split rather than an array column on `published_packs`
 * because `PacksService.listInstalls`'s "update available" check only ever
 * needs the latest row, and a version history a person reads (the changelog)
 * is exactly the shape a table's insert-only rows are for, not a jsonb blob
 * that would need its own ordering convention invented.
 */
export const packListingVertical = pgEnum('pack_listing_vertical', [
  'sales',
  'marketing',
  'support',
  'engineering',
  'hr',
  'finance',
  'agency',
  'ops',
  'other',
]);

export const packSubmissionStatus = pgEnum('pack_submission_status', [
  'pending',
  'approved',
  'rejected',
]);

export const packSubmissions = pgTable(
  'pack_submissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The submitting workspace — provenance only; a submission is not workspace data. */
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    submittedBy: text('submitted_by').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    version: text('version').notNull(),
    vertical: packListingVertical('vertical').notNull(),
    screenshots: jsonb('screenshots').notNull().default([]),
    /** The full manifest as submitted — `packManifestSchema`-shaped. */
    manifest: jsonb('manifest').notNull(),
    status: packSubmissionStatus('status').notNull().default('pending'),
    reviewNotes: text('review_notes'),
    reviewedBy: text('reviewed_by'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('pack_submissions_status_idx').on(t.status, t.createdAt),
    index('pack_submissions_workspace_idx').on(t.workspaceId),
  ],
);

/** One published pack — the marketplace listing. Slug is the stable identity an upgrade matches on, same as a manifest's own `slug`. */
export const publishedPacks = pgTable(
  'published_packs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    summary: text('summary').notNull(),
    vertical: packListingVertical('vertical').notNull(),
    license: text('license').notNull(),
    attribution: text('attribution'),
    screenshots: jsonb('screenshots').notNull().default([]),
    /** Denormalized off `published_pack_versions` for a cheap listing read. */
    latestVersion: text('latest_version').notNull(),
    submittedByWorkspaceId: uuid('submitted_by_workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ...timestamps,
  },
  (t) => [uniqueIndex('published_packs_slug_idx').on(t.slug)],
);

/** One approved version of a published pack — the changelog, and the version `install` actually reads. */
export const publishedPackVersions = pgTable(
  'published_pack_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    publishedPackId: uuid('published_pack_id')
      .notNull()
      .references(() => publishedPacks.id, { onDelete: 'cascade' }),
    /** SET NULL: the submission is provenance, not a dependency — the version stands on its own once published. */
    submissionId: uuid('submission_id').references(() => packSubmissions.id, {
      onDelete: 'set null',
    }),
    version: text('version').notNull(),
    changelog: text('changelog'),
    manifest: jsonb('manifest').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('published_pack_versions_pack_idx').on(t.publishedPackId, t.publishedAt)],
);

/**
 * Tyron threads (#359, ADR-0016).
 *
 * Many conversations, not one endless log. Auto-named from the first message so
 * nothing reads "New chat, New chat, New chat" — a thread list nobody opens
 * twice — and renameable whenever.
 *
 * **Private to the creating member, including from admins.** This follows
 * `spaces.personal` (#290/#291) deliberately rather than inventing a second
 * privacy model: `ownerUserId` is who may see it, full stop. The founder's call
 * was "all private for now", and #290 already decided there is no admin bypass
 * for personal content, so reusing that shape means one rule to reason about
 * instead of two that can disagree.
 *
 * The privacy boundary is the CONVERSATION, not its consequences. What Tyron
 * changed lands in the shared database and stays visible to everyone — the
 * founder's framing: "Result is always a state of the database / record." That
 * asymmetry is intentional and worth stating, because it is the thing users will
 * otherwise be surprised by.
 */
export const tyronThreads = pgTable(
  'tyron_threads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /**
     * Plain text, matching `spaces.ownerUserId` — the auth `user` table is not in
     * this schema. #291's precedent also requires an EXPLICIT hard delete when a
     * member is removed rather than a DB cascade, and the same applies here: a
     * departing member's private threads must really go, not linger orphaned.
     */
    ownerUserId: text('owner_user_id').notNull(),
    /** Auto-named from the first message; user-renameable. Never "Untitled". */
    title: text('title').notNull(),
    /**
     * #357d — the ONE tool call awaiting the user's answer, or null.
     *
     * `{ name, arguments, message }`. Held SERVER-side rather than round-tripped
     * through the client, so what gets executed on "yes" is exactly what was
     * classified and shown — a client that echoed the action back could answer a
     * different question than the one it was asked.
     *
     * Singular on purpose: a thread has at most one outstanding question, because
     * the loop stops at the first gated call and applies nothing after it. A queue
     * here would imply the user can answer them out of order, which the loop
     * cannot honour.
     */
    pendingAction: jsonb('pending_action'),
    ...timestamps,
  },
  (t) => [
    // The thread list: one member's threads, most recently used first. Owner
    // leads the index because every read is already scoped to one member — there
    // is no query in the product that wants "all threads in a workspace".
    index('tyron_threads_owner_idx').on(t.workspaceId, t.ownerUserId, t.updatedAt),
  ],
);

/**
 * One turn in a thread — and the structured record of what it DID.
 *
 * #359 asks for "enough STRUCTURE about what was done — not only prose — that it
 * could later be replayed on a schedule" (#354). That constraint is honoured here
 * and it is why `actions` exists beside `content`: if the only record were the
 * transcript, "do this every Monday" would require re-deriving intent from prose,
 * which is a rewrite rather than a feature. The ticket's own words: a small
 * storage decision today and an expensive one later.
 *
 * `actions` holds the tool calls as data — name and arguments — not a rendered
 * log. Deliberately NOT surfaced to the user: #357 is explicit that Tyron streams
 * outcomes and never a tool trace. This is for replay and for our own
 * observability, not for display.
 */
export const tyronMessages = pgTable(
  'tyron_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    threadId: uuid('thread_id')
      .notNull()
      .references(() => tyronThreads.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    content: text('content').notNull().default(''),
    /**
     * `[{ name, arguments }]` — the turn's tool calls, in order. Empty for a
     * user message and for an assistant turn that only talked.
     */
    actions: jsonb('actions').notNull().default(sql`'[]'::jsonb`),
    /**
     * What this turn cost, in tokens (#357).
     *
     * The AC is "spend per workspace is MEASURED and visible to us; nothing is
     * enforced" — #353 decided against a ceiling deliberately, so this exists to
     * let a future limit be chosen from data rather than guessed.
     *
     * Tokens, not cents, and that is a deliberate limit on the claim: costing
     * them needs a per-model price list, which does not exist anywhere in this
     * codebase and is a pricing decision rather than an engineering one. Tokens
     * are the primitive the price would multiply, so recording them loses
     * nothing and invents nothing.
     *
     * NOT written to `ai_credit_transactions`: that ledger tracks a BALANCE, and
     * rows that charge zero would be noise in a financial record. Tyron is
     * unmetered for v1.
     *
     * Null on user messages and on any assistant turn whose model call failed —
     * absent is the honest value there, and zero would read as "free".
     */
    tokensIn: integer('tokens_in'),
    tokensOut: integer('tokens_out'),
    /** Which model answered. From env, never hardcoded — so a tier change is visible here. */
    model: text('model'),
    /**
     * #352 — 'byo' when this turn ran on the WORKSPACE's own connected AI
     * credential, 'managed' when it ran on StoryOS's own key. `model` alone
     * doesn't reliably say this: a workspace's own key can be configured
     * with the same model tag the managed path uses, and the AC is explicit
     * that "which AI is answering" must never be inferred or left ambiguous.
     * Null on user messages and on a failed model call, same convention as
     * tokensIn/tokensOut/model.
     */
    source: text('source'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('tyron_messages_thread_idx').on(t.threadId, t.createdAt)],
);

/**
 * #534 — a named external party who can read their own slice of published
 * portal content, WITHOUT a user account, an invitation flow, or a billable
 * seat. Foundation table for the portal epic (#19); everything else in it
 * binds to this entity. Identity and lifecycle ONLY — row scoping, magic-link
 * delivery, branding, write-back, activity logging and entitlement are all
 * filed as separate tickets and deliberately do not exist here yet.
 *
 * FIRST-CLASS TABLE, not a user-visible database — decided here, per the
 * ticket's explicit ask to record why. A user-visible database would let a
 * customer's own formula or automation touch this row, and this row IS a
 * portal's access-control boundary: a recipient revoked by clearing `revokedAt`
 * from a database view, or a token edited by a paste, is a security bug wearing
 * a UI feature's clothes. Precedent for exactly this shape already exists in
 * this schema — `access_grants` is a first-class table for the same reason
 * (its own MN-125 comment). A read-only mirror INTO a user-visible database is
 * still open for later (the epic's admin UI, #19), but the row of record — the
 * thing that actually gates access — stays here, editable only through the API
 * this ticket adds.
 *
 * Deliberately NOT a membership: a recipient never authenticates as a
 * workspace member, never appears in `memberships`, and nothing in
 * `AccessService.isBillable`/`billableUserIds` (schema.ts:43) can see it — so
 * creating any number of recipients changes no seat count by construction,
 * not by a check someone has to remember to add. This sits ALONGSIDE the guest
 * tier (#238), not in place of it: guests are real, authenticated users for a
 * client's own staff working IN the workspace; recipients are for the client
 * themselves, reading OUT.
 */
export const portalRecipients = pgTable(
  'portal_recipients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    email: text('email'),
    /**
     * #535 — which entity in the workspace this recipient IS, for a
     * relation-typed recipient-scope rule (e.g. a portal recipient who IS a
     * row in a Clients database). `set null` rather than cascade: the
     * recipient (and its token/audit trail) survives the linked record being
     * deleted — it just stops resolving any scope rule until re-linked, which
     * is the fail-closed direction (see public-views.service.ts).
     */
    linkedRecordId: uuid('linked_record_id').references(() => records.id, { onDelete: 'set null' }),
    /**
     * #602 — no secret is stored per recipient at all. The bearer credential
     * is `id.tokenVersion.hmac(id, tokenVersion, BETTER_AUTH_SECRET)` (see
     * portal-recipient-token.ts), a pure function of this counter and the
     * server-wide secret — re-derivable on every read, never persisted.
     * `rotate()` bumps this by one, which instantly and atomically invalidates
     * every previously-minted token (their embedded version stops matching)
     * without needing to store or compare an old value.
     */
    tokenVersion: integer('token_version').notNull().default(1),
    /**
     * Null = active. Revocation is a timestamp, not a delete: the row (and
     * whatever it may end up scoped to, once #534's row-scoping sibling
     * exists) stays addressable for audit, matching `records.deletedAt`'s
     * soft-delete shape elsewhere in this schema. Every read path this ticket
     * adds re-checks this column live, on every request — there is no cache
     * and no session to expire, so revocation is immediate by construction
     * rather than by a TTL someone picked.
     */
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** #602 — refused the same way a revoked token is (fail closed). Null = never expires. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index('portal_recipients_workspace_idx').on(t.workspaceId)],
);

/** #537 — did the request get content, or was it turned away (and why)? */
export const portalAccessOutcome = pgEnum('portal_access_outcome', ['served', 'rejected']);

/**
 * #537 — one row per resolved-or-attempted portal-recipient access: "what did
 * each client actually see and did". Deliberately NOT the same table as
 * #454's workspace `activity_events` — a recipient isn't a workspace member
 * and never appears in `memberships`, and this log's own visibility rule
 * ("visible to workspace members who administer the portal, not to
 * recipients themselves") is the opposite direction from an audit log a
 * member reads about THEMSELVES; keeping them separate tables means neither
 * has to carry a column or a visibility branch the other doesn't need.
 *
 * `recipientId` has NO cascade-on-delete concern: `portal_recipients` rows
 * are never hard-deleted (revocation is `revokedAt`, per that table's own
 * comment), so a revoked recipient's history survives by construction — the
 * ticket's own AC — without this table doing anything special to preserve
 * it. `viewId` has no FK at all, the same "no-FK decision" #454's
 * `activity_events.actorId` and `record_field_changes.fieldId` already use:
 * a later view deletion must never orphan-block or cascade-delete a
 * historical access record, and a reader who wants the view's current name
 * can resolve it live and fall back to "(deleted view)" exactly like a
 * deleted field's name does in the audit log.
 *
 * PRIVACY BOUNDARY, decided on the ticket: no IP address, no user-agent
 * string, by design — there is no column for either here, so there is
 * nothing to accidentally start capturing later by adding one field to an
 * existing row shape. The operator's actual question is "did they look",
 * which needs neither.
 */
export const portalAccessLog = pgTable(
  'portal_access_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    recipientId: uuid('recipient_id')
      .notNull()
      .references(() => portalRecipients.id, { onDelete: 'cascade' }),
    /** The published view accessed. No FK — see the table's own doc comment. */
    viewId: uuid('view_id').notNull(),
    outcome: portalAccessOutcome('outcome').notNull(),
    /** Why, when `outcome = 'rejected'`. Null for a served access. */
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('portal_access_log_recipient_idx').on(t.recipientId, t.createdAt),
    index('portal_access_log_view_idx').on(t.viewId, t.createdAt),
    index('portal_access_log_workspace_idx').on(t.workspaceId, t.createdAt),
  ],
);

/**
 * One install of a built-in TEMPLATE (definitions.ts's 23 — a different
 * registry from the Business Packs marketplace `pack_installs` above) — #585,
 * the gallery's per-card install count. No FK to `workspaces`: unlike
 * `pack_installs`, this row's only purpose is a durable count for social
 * proof ("N installs" on the gallery, mirroring Teable's own pattern per the
 * ticket), which must survive the installing workspace being deleted later —
 * a template that helped 200 people start shouldn't read as 199 the day one
 * of them closes their account. No uninstall tracking either: a template
 * apply has no reverse action the way a pack install/uninstall pair does, so
 * there is nothing to subtract.
 */
export const templateInstalls = pgTable(
  'template_installs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    installedBy: text('installed_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('template_installs_slug_idx').on(t.slug)],
);

/**
 * #1131 / ADR-0021 §3 — the StoryOS Runner: a program on a person's own computer that wakes their agents inside their own
 * Claude Code or Cursor. A Runner has its OWN credential (`mn_run_…`), stored here and not in `api_tokens`, accepted by its own
 * guard and valid ONLY on `/runner/v1/*`; a leaked one cannot read a record, so it is deliberately not a PAT.
 */
export const runnerStatus = pgEnum('runner_status', ['pending', 'active', 'revoked']);
export type RunnerStatus = (typeof runnerStatus.enumValues)[number];

/** What one tool the Runner found on its machine looks like (ADR-0021 §5). Stored per RUNNER, refreshed on every heartbeat. */
export interface RunnerToolInfo {
  id: string;
  name?: string;
  installed: boolean;
  version?: string;
  logged_in?: boolean;
  /** ticket #1520: present while the Runner knows the login is broken (a run got a 401). */
  login?: { state: 'needs_renewal'; command: string; since?: string };
  capabilities?: Record<string, unknown>;
}

/**
 * One pairing code: 6 characters, single use, ~10 minutes. Only an HMAC of the code is stored (`code_hash`), so the table never
 * holds a code a person could still type. A code is issued to a signed-in, non-guest member and exchanged by the Runner.
 */
export const runnerPairingCodes = pgTable(
  'runner_pairing_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The person who pressed "Add a Runner". No FK, like `api_tokens.user_id`: an erased person is anonymised, not cascaded. */
    userId: text('user_id').notNull(),
    codeHash: text('code_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Set when the Runner exchanged it. A code is single use: this is its only transition. */
    usedAt: timestamp('used_at', { withTimezone: true }),
    /** Set by Cancel, or by issuing a newer code (one live code per person and workspace). */
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('runner_pairing_codes_user_idx').on(t.workspaceId, t.userId, t.createdAt)],
);

/** One failed attempt to exchange a code, by network address: the lockout counts these (a wrong guess matches no code to count against). */
export const runnerPairingFailures = pgTable(
  'runner_pairing_failures',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ip: text('ip').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('runner_pairing_failures_ip_idx').on(t.ip, t.createdAt), index('runner_pairing_failures_created_idx').on(t.createdAt)],
);

export const runners = pgTable(
  'runners',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The person whose computer and subscription this is. The only person who lists, activates or removes it (admins included). */
    userId: text('user_id').notNull(),
    /** The code this Runner was exchanged from. */
    pairingCodeId: uuid('pairing_code_id').references(() => runnerPairingCodes.id, { onDelete: 'set null' }),
    /** Machine name as REPORTED by the Runner: unverified, shown as the Runner's name. */
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    /** mn_run_ + first/last 4 characters: the only recoverable fragment. */
    tokenPrefix: text('token_prefix').notNull(),
    status: runnerStatus('status').notNull().default('pending'),
    /** The tools the Runner detected. Refreshed on every heartbeat. */
    tools: jsonb('tools').$type<RunnerToolInfo[]>().notNull().default([]),
    /** Which detected tool agents use on this machine. Per Runner, null until the person presses Done. */
    chosenTool: text('chosen_tool'),
    runnerVersion: text('runner_version'),
    protocolVersion: integer('protocol_version'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    /** De-duplication of the "Runner offline" notification, once per offline episode. NEVER shown; `offline_since` is derived from `last_seen_at`. */
    offlineNotifiedAt: timestamp('offline_notified_at', { withTimezone: true }),
    /** ticket #1137: how this person shares their subscription: `working_hours` and `reserve_percent` (runners/runner-sharing.ts). Empty = no rule. */
    sharing: jsonb('sharing').$type<{ working_hours?: { days: string[]; start: string; end: string; timezone: string } | null; reserve_percent?: number | null }>().notNull().default({}),
    /** The tool hit its subscription limit (#1133 writes it; claims wait until it passes) and why. */
    pausedUntil: timestamp('paused_until', { withTimezone: true }),
    pauseReason: text('pause_reason'),
    /** While `pending`: the end of the pairing window. A pending Runner nobody activated by then is revoked. */
    pendingExpiresAt: timestamp('pending_expires_at', { withTimezone: true }),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** removed | cancelled | pairing_expired | member_inactive | erased */
    revokedReason: text('revoked_reason'),
    ...timestamps,
  },
  (t) => [index('runners_owner_idx').on(t.workspaceId, t.userId), index('runners_status_idx').on(t.status, t.lastSeenAt)],
);

/** Agent -> Runner assignment ("Runs on…"). A row, not a field on the Agent record: routing an agent's instructions to a computer is a security decision. */
export const runnerAgents = pgTable(
  'runner_agents',
  {
    /** An Agents-database record. No FK (agents are soft-deletable records, as `api_tokens.agent_id`); one Runner per agent. */
    agentId: uuid('agent_id').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    runnerId: uuid('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    assignedBy: text('assigned_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('runner_agents_runner_idx').on(t.runnerId)],
);

/**
 * ticket #1138 / ADR-0021 — which budget notices have been sent. The budget itself (two number fields on the agent's record) and the
 * pause (derived from the Runs records) store nothing here; this table exists for ONE reason: "80% notifies once" must hold across
 * two API processes and a restart, and a unique key plus `ON CONFLICT DO NOTHING` is the atomic way to say it.
 *
 * One row per (agent, month, metric, level, LIMIT VALUE). The limit value is in the key on purpose: a manager who raises the budget
 * after a pause has a new budget, and reaching 80% or 100% of THAT one is news again; the same limit in the same month never repeats.
 * No FK on `agent_id` (agents are soft-deletable records, as `runner_agents`); the workspace cascade removes them with the workspace.
 */
export const agentBudgetNotices = pgTable(
  'agent_budget_notices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').notNull(),
    /** "2026-11": the UTC calendar month the budget runs on. */
    period: text('period').notNull(),
    /** 'tokens' | 'runs' */
    metric: text('metric').notNull(),
    /** 'warning' (80%) | 'paused' (100%) */
    level: text('level').notNull(),
    limitValue: bigint('limit_value', { mode: 'number' }).notNull(),
    notifiedAt: timestamp('notified_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('agent_budget_notices_uq').on(t.agentId, t.period, t.metric, t.level, t.limitValue)],
);

/**
 * #1130 / ADR-0021 §1 — the wake queue. A wake is a durable row meaning "this agent should look at this record now, for this
 * reason". It is not the Run (that is `run_id`, created at enqueue, status Queued) and it carries NO record text: a Runner that
 * claims one learns that something happened on a record, never what it said.
 *
 * Separate from `automation_jobs` on purpose: that table's claim loop runs EVERY queued row through the server's executor
 * registry, so a wake there would be executed by the server. The PATTERN is reused (SKIP LOCKED, reaper), not the table.
 *
 * `agent_id` has no FK (agents are soft-deletable records, as `api_tokens.agent_id`). `reason` is text validated in code
 * (`agents/agent-wakes.constants.ts`), so a new reason never needs a migration.
 */
export const agentWakes = pgTable(
  'agent_wakes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').notNull(),
    /** Null together for a wake with no record (a schedule or a manual run with no context). */
    recordId: uuid('record_id'),
    databaseId: uuid('database_id'),
    /** The reason that CREATED this wake; later repeats merge into `reasons`. */
    reason: text('reason').notNull(),
    /** The user whose action caused it (the access check's subject); null for a schedule. Text: better-auth user ids. */
    requestedBy: text('requested_by'),
    /** Idempotency for a REPLAY of the same event (comment id, approval id, link event). A coalesced repeat does not store its key. */
    sourceKey: text('source_key'),
    /** Loop-guard depth carried from the cause (ADR-0010 §5, max 2). */
    depth: integer('depth').notNull().default(0),
    /** queued | claimed | done | failed | canceled */
    status: text('status').notNull().default('queued'),
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
    claimNonce: text('claim_nonce'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    /** When the current claim started: the 30-minute run ceiling is measured from here, not from the last heartbeat. */
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    /** Lost leases so far; at the limit the wake fails (ADR-0021 §2). */
    attempts: integer('attempts').notNull().default(0),
    notBefore: timestamp('not_before', { withTimezone: true }).notNull().defaultNow(),
    /** A repeat arrived while this wake was claimed: completion enqueues one fresh wake, so nothing is lost and nothing runs concurrently. */
    rewake: boolean('rewake').notNull().default(false),
    rewakeRequestedBy: text('rewake_requested_by'),
    rewakeDepth: integer('rewake_depth'),
    rewakeReason: text('rewake_reason'),
    /** The Runs-database record this wake produces. Set right after insert; a record id, not a FK (a Run is a record). */
    runId: uuid('run_id'),
    /** The distinct reasons merged into this wake, with counts: `[{ reason, count, last_at, detail? }]`. */
    reasons: jsonb('reasons').notNull().default(sql`'[]'::jsonb`),
    /** What the cause carried that is not record text: a `run_agent` prompt override, an approval verdict. Last writer wins. */
    context: jsonb('context'),
    coalescedCount: integer('coalesced_count').notNull().default(0),
    /** A queued wake nobody can serve is cancelled after this (ADR-0021 §11: the 7-day default approvals use). */
    expiresAt: timestamp('expires_at', { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '7 days'`),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** ticket #1497: how many steps of this run are stored, and whether the per-run cap dropped later ones (`agent_run_steps`). */
    stepsCount: integer('steps_count').notNull().default(0),
    stepsCapped: boolean('steps_capped').notNull().default(false),
    ...timestamps,
  },
  (t) => [
    // One open wake per agent and record. This index IS the coalescing: the second insert conflicts and is merged.
    uniqueIndex('agent_wakes_open_record_uq')
      .on(t.agentId, t.recordId)
      .where(sql`${t.recordId} IS NOT NULL AND ${t.status} IN ('queued', 'claimed')`),
    uniqueIndex('agent_wakes_open_norecord_uq')
      .on(t.agentId)
      .where(sql`${t.recordId} IS NULL AND ${t.status} IN ('queued', 'claimed')`),
    uniqueIndex('agent_wakes_source_key_uq')
      .on(t.sourceKey)
      .where(sql`${t.sourceKey} IS NOT NULL`),
    index('agent_wakes_claim_idx').on(t.workspaceId, t.status, t.notBefore),
    index('agent_wakes_runner_idx').on(t.runnerId, t.status),
    index('agent_wakes_lease_idx').on(t.status, t.leaseExpiresAt),
  ],
);

/**
 * Ticket #1497 — what an agent is doing while a Runner run is going: one row per step, a VERB and a TARGET reference, nothing else.
 *
 * `tool` is a key of a CLOSED vocabulary (runners/run-steps.ts: an MCP tool name, a native tool key, or `other`), never free text.
 * The target is a kind plus an id: the NAME is read from the record/document/database when a viewer asks, so a viewer who cannot open
 * it never receives it. There is deliberately NO column that could hold reasoning, search text or file contents.
 *
 * `seq` is the order readers see (strictly increasing per wake: the Runner's own number when it is ahead of the last stored one,
 * else the next free). `client_seq` + `claim_nonce` are the Runner's own numbering, kept only so a retried post is idempotent.
 * Steps are deleted 30 days after they were stored (RunStepsService.purge); the wake's own history has the same clock.
 */
export const agentRunSteps = pgTable(
  'agent_run_steps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    wakeId: uuid('wake_id')
      .notNull()
      .references(() => agentWakes.id, { onDelete: 'cascade' }),
    /** The Runs-database record of this wake (a record id, not a FK: a Run is a record). */
    runId: uuid('run_id'),
    seq: integer('seq').notNull(),
    claimNonce: text('claim_nonce').notNull(),
    clientSeq: integer('client_seq').notNull(),
    tool: text('tool').notNull(),
    /** `record` | `document` | `database`, together with `target_id`; both null for a step with no target. */
    targetKind: text('target_kind'),
    targetId: uuid('target_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('agent_run_steps_wake_seq_uq').on(t.wakeId, t.seq),
    uniqueIndex('agent_run_steps_once_uq').on(t.wakeId, t.claimNonce, t.clientSeq),
    index('agent_run_steps_created_idx').on(t.createdAt),
  ],
);

/**
 * Ticket #1432 — a leave type an admin named, for the whole workspace ("Study leave"). Tracked and shown on the calendar like Sick and
 * Unpaid, never counted against anyone's days. A booking of `kind = 'custom'` points at one; the FK is RESTRICT, so a type with
 * bookings cannot be deleted from under them (the service answers 409 first).
 */
export const timeOffLeaveTypes = pgTable(
  'time_off_leave_types',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex('time_off_leave_types_name_uq').on(t.workspaceId, sql`lower(${t.name})`)],
);

/**
 * Ticket #1432 - the workspace's DEFAULT Time off terms: what everyone has who has not set their own (field by field; see the
 * precedence note in packages/schemas/src/time-off.ts). One row per workspace; same columns and meaning as `time_off_terms`.
 */
export const timeOffWorkspaceTerms = pgTable(
  'time_off_workspace_terms',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    country: text('country'),
    allowanceDays: real('allowance_days'),
    workingWeekdays: integer('working_weekdays').array(),
    carryOver: boolean('carry_over'),
    addedHolidays: jsonb('added_holidays').$type<Array<{ date: string; name?: string }>>(),
    removedHolidays: jsonb('removed_holidays').$type<string[]>(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('time_off_workspace_terms_uq').on(t.workspaceId),
    check('time_off_workspace_terms_allowance_valid', sql`${t.allowanceDays} IS NULL OR (${t.allowanceDays} >= 0 AND ${t.allowanceDays} <= 366)`),
  ],
);

/**
 * Ticket #1432 - one-off extra days an admin gave (+) or took (-) for a person in a year, with a note. They add to that year's
 * allowance (and so carry over like any unused day). Personal data: exported and erased with the person.
 */
export const timeOffExtraDays = pgTable(
  'time_off_extra_days',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    year: integer('year').notNull(),
    days: real('days').notNull(),
    note: text('note'),
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('time_off_extra_days_person_idx').on(t.workspaceId, t.userId),
    check('time_off_extra_days_valid', sql`${t.days} <> 0 AND ${t.days} >= -366 AND ${t.days} <= 366`),
  ],
);

/**
 * Ticket #1432 — one person's Time off terms in one workspace, set by that workspace's admin. EVERY column but the key is nullable and
 * NULL means "the default" (today's behaviour: Mon-Fri, 24 days, carry-over on, no holidays), so a person with no row, and a person
 * with a row of nulls, are the same person. Personal data: it is in the GDPR export and the row is deleted on erasure (GdprService).
 */
export const timeOffTerms = pgTable(
  'time_off_terms',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    /** A holiday preset code (`UA`, `US`, `PH`); null = no preset. */
    country: text('country'),
    /** Days a year; null = TIME_OFF_DEFAULT_DAYS. A multiple of 0.5. */
    allowanceDays: real('allowance_days'),
    /** ISO weekdays (1 = Monday ... 7 = Sunday) the person works; null = Monday to Friday. */
    workingWeekdays: integer('working_weekdays').array(),
    /** null = on (today's rule). */
    carryOver: boolean('carry_over'),
    /** Ticket #1436: who approves this person's bookings (user id); null = nobody, so bookings are approved at once. */
    approverId: text('approver_id'),
    /** Single days the admin added to the person's holidays: `[{ date, name? }]`. */
    addedHolidays: jsonb('added_holidays').$type<Array<{ date: string; name?: string }>>(),
    /** Preset days the admin removed from the person's holidays: `['YYYY-MM-DD']`. */
    removedHolidays: jsonb('removed_holidays').$type<string[]>(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('time_off_terms_person_uq').on(t.workspaceId, t.userId),
    check('time_off_terms_allowance_valid', sql`${t.allowanceDays} IS NULL OR (${t.allowanceDays} >= 0 AND ${t.allowanceDays} <= 366)`),
  ],
);

/**
 * Time off (ticket #1403) — one member's booking on the team calendar: a vacation (a range of days) or a swap (days off, each
 * worked back on another day). Only its owner writes it (TimeOffService); every member of the workspace reads it. The whole
 * feature is off until the workspace's admin turns it on (`workspaces.settings.time_off`, Settings > General).
 *
 * Ticket #1432 — three more kinds, all ranges like a vacation and none counted against the person's days: `sick`, `unpaid` and `custom`
 * (an admin-named type, `leave_type_id`). `half_day` ('am' | 'pm') marks a single-day range as half a day.
 */
export const timeOffBookings = pgTable(
  'time_off_bookings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    /** `vacation` | `swap` | `sick` | `unpaid` | `custom`. */
    kind: text('kind').notNull(),
    /** A vacation's first and last day; a swap's earliest and latest day, off or worked — so one range query finds both. */
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }).notNull(),
    /** A swap's pairs, `[{ off, work }]` (validated by timeOffBookingInputSchema); null for a vacation. */
    pairs: jsonb('pairs').$type<Array<{ off: string; work: string }>>(),
    /** `custom` only: which admin-named type. */
    leaveTypeId: uuid('leave_type_id').references(() => timeOffLeaveTypes.id, { onDelete: 'restrict' }),
    /** `am` | `pm` on a single-day range that takes half a day; null = the whole day. */
    halfDay: text('half_day'),
    /** Ticket #1436: `approved` (every booking before approvals, and with approvals off) | `pending` | `declined`. */
    status: text('status').notNull().default('approved'),
    /** Who a pending request waits for (null = any admin). Re-pointed when an admin changes the person's approver. */
    approverId: text('approver_id'),
    requestedAt: timestamp('requested_at', { withTimezone: true }),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    /** What the person wrote with the request (ticket #1436, at most 500 characters). */
    requestNote: text('request_note'),
    /** Set once when the approver was reminded (after 3 working days): the claim that makes the reminder idempotent. */
    remindedAt: timestamp('reminded_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    check('time_off_bookings_status_valid', sql`${t.status} IN ('pending', 'approved', 'declined')`),
    index('time_off_bookings_pending_idx').on(t.workspaceId).where(sql`${t.status} = 'pending'`),
    index('time_off_bookings_workspace_idx').on(t.workspaceId, t.startDate),
    check('time_off_bookings_kind_valid', sql`${t.kind} IN ('vacation', 'swap', 'sick', 'unpaid', 'custom')`),
    check('time_off_bookings_range_valid', sql`${t.endDate} >= ${t.startDate}`),
    check('time_off_bookings_pairs_match_kind', sql`(${t.kind} = 'swap') = (${t.pairs} IS NOT NULL)`),
    check('time_off_bookings_leave_type_match_kind', sql`(${t.kind} = 'custom') = (${t.leaveTypeId} IS NOT NULL)`),
    check(
      'time_off_bookings_half_day_valid',
      sql`${t.halfDay} IS NULL OR (${t.halfDay} IN ('am', 'pm') AND ${t.kind} <> 'swap' AND ${t.startDate} = ${t.endDate})`,
    ),
  ],
);

/**
 * Sign requests (ticket #1439). One row is one ask: this record's terms, snapshotted at send, to be signed by one or more people.
 * See packages/schemas/src/sign-requests.ts for the state machine; the service enforces it with a guarded UPDATE per transition.
 *
 * THE TERMS ARE A SNAPSHOT, never a pointer. `terms_snapshot` (kind `record`: the record's title and description as JSON) or the file
 * copied to `terms_storage_key` (kind `attachment`: a PDF) is what was sent; `terms_hash` is its SHA-256. Editing the record after send
 * does not change what was sent, it voids the request (recomputed on every read and every signer action). The attachment copy has its
 * own storage key so deleting the original attachment cannot destroy the evidence.
 *
 * `record_id` cascades: purging a record purges its requests. A record in the TRASH keeps them (and the request voids on the next
 * look: a deleted record cannot be signed). The sealed PDF is stored under its own key AND attached to the record, so the record owner
 * keeps it (legal-hold note in the docs).
 */
export const signRequests = pgTable(
  'sign_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    databaseId: uuid('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    /** draft | sent | partly_signed | signed | declined | expired | revoked | voided (SIGN_REQUEST_STATUSES). */
    status: text('status').notNull().default('draft'),
    inOrder: boolean('in_order').notNull().default(false),
    message: text('message'),
    /** The last day the links work (the end of that day, UTC, is `expiresAt`). */
    dueDate: date('due_date', { mode: 'string' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** `record` | `attachment`. */
    termsKind: text('terms_kind').notNull(),
    /** kind `record`: JSON of `{ title, blocks }`, exactly the string `terms_hash` was taken over. */
    termsSnapshot: text('terms_snapshot'),
    termsHash: text('terms_hash'),
    /** kind `attachment`: the PDF's own copy in storage, its file name and page count. */
    termsStorageKey: text('terms_storage_key'),
    /** The record attachment the copy was made from (no FK: the copy outlives it). Deleting the original voids the request. */
    termsAttachmentId: uuid('terms_attachment_id'),
    termsFilename: text('terms_filename'),
    termsPages: integer('terms_pages'),
    /** `{ status_field_id, status_option_id, date_field_id }` applied to the record when everyone has signed. */
    onSigned: jsonb('on_signed').$type<{ status_field_id?: string; status_option_id?: string; date_field_id?: string }>(),
    voidReason: text('void_reason'),
    /** null until the last signature; then pending | sealing | sealed | failed. */
    sealStatus: text('seal_status'),
    sealedStorageKey: text('sealed_storage_key'),
    sealedHash: text('sealed_hash'),
    sealedSize: integer('sealed_size'),
    sealedFilename: text('sealed_filename'),
    /** The copy on the record. No FK: deleting the attachment must not touch the sealed PDF in storage. */
    sealedAttachmentId: uuid('sealed_attachment_id'),
    /** Who sent it (a user id; no FK, like every audit-shaped column: an erased account leaves the row). */
    createdBy: text('created_by'),
    createdSource: changeSource('created_source'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    check(
      'sign_requests_status_valid',
      sql`${t.status} IN ('draft', 'sent', 'partly_signed', 'signed', 'declined', 'expired', 'revoked', 'voided')`,
    ),
    check('sign_requests_terms_kind_valid', sql`${t.termsKind} IN ('record', 'attachment')`),
    check('sign_requests_seal_status_valid', sql`${t.sealStatus} IS NULL OR ${t.sealStatus} IN ('pending', 'sealing', 'sealed', 'failed')`),
    check('sign_requests_void_reason_valid', sql`${t.voidReason} IS NULL OR ${t.voidReason} IN ('terms_changed', 'record_deleted')`),
    index('sign_requests_record_idx').on(t.recordId, t.createdAt),
    index('sign_requests_workspace_idx').on(t.workspaceId, t.createdAt),
    index('sign_requests_open_idx').on(t.workspaceId).where(sql`${t.status} IN ('sent', 'partly_signed')`),
  ],
);

/**
 * One person asked to sign. Their link is `signer id . token version . hmac` (api/src/sign-requests/sign-token.ts): a pure function of
 * this row's id and `tokenVersion`, never stored. A distinct HMAC domain from the portal recipients' tokens, so neither can be
 * presented as the other. `codeHash` is an HMAC of the emailed code, never the code.
 *
 * Personal data on this row (name, email, IP, user agent, signature) is exported with the signer's request and erased with it, except
 * the sealed PDF kept for the record owner (docs: legal hold).
 */
export const signRequestSigners = pgTable(
  'sign_request_signers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id')
      .notNull()
      .references(() => signRequests.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** 1-based order as given. Only meaningful for the ordering when the request is `in_order`. */
    position: integer('position').notNull(),
    name: text('name').notNull(),
    /** Lower-cased. */
    email: text('email').notNull(),
    fields: jsonb('fields').$type<Array<Record<string, unknown>>>().notNull(),
    /** pending | sent | opened | verified | signed | declined (SIGN_SIGNER_STATUSES). */
    status: text('status').notNull().default('pending'),
    /** Bumped to kill the old link and every session minted for it (a reminder to a locked signer, a re-issue). */
    tokenVersion: integer('token_version').notNull().default(1),
    invitedAt: timestamp('invited_at', { withTimezone: true }),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    signedAt: timestamp('signed_at', { withTimezone: true }),
    declinedAt: timestamp('declined_at', { withTimezone: true }),
    declineNote: text('decline_note'),
    codeHash: text('code_hash'),
    codeExpiresAt: timestamp('code_expires_at', { withTimezone: true }),
    codeSentAt: timestamp('code_sent_at', { withTimezone: true }),
    /** Wrong codes, cumulative for this link. */
    codeFailures: integer('code_failures').notNull().default(0),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lastRemindedAt: timestamp('last_reminded_at', { withTimezone: true }),
    /** What they signed: typed text or the PNG's storage key, the date, the agree box, the extra answers. */
    signatureKind: text('signature_kind'),
    signatureText: text('signature_text'),
    signatureImageKey: text('signature_image_key'),
    signedDate: date('signed_date', { mode: 'string' }),
    agreed: boolean('agreed'),
    fieldValues: jsonb('field_values').$type<Record<string, string>>(),
    /** Where and on what they opened, verified and signed (audit page; erased with the signer). */
    ip: text('ip'),
    userAgent: text('user_agent'),
    ...timestamps,
  },
  (t) => [
    check('sign_signers_status_valid', sql`${t.status} IN ('pending', 'sent', 'opened', 'verified', 'signed', 'declined')`),
    uniqueIndex('sign_signers_request_email_uidx').on(t.requestId, t.email),
    index('sign_signers_request_idx').on(t.requestId, t.position),
    index('sign_signers_email_idx').on(t.workspaceId, t.email),
  ],
);

/**
 * The request's own timeline: who did what and when. Written in the same transaction as the transition it records. The workspace audit
 * log gets a matching `sign_request.<action>` row in `activity_events` for every STATE change (who, when, what, source); this table
 * also carries the signer's own steps (opened, code sent, code failed) that are not workspace events. IP and user agent live here and
 * on the signer row only; they never reach `activity_events`. A token, a link or a code is never written to either.
 */
export const signRequestEvents = pgTable(
  'sign_request_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id')
      .notNull()
      .references(() => signRequests.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    signerId: uuid('signer_id').references(() => signRequestSigners.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    actorId: text('actor_id'),
    source: changeSource('source'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('sign_events_request_idx').on(t.requestId, t.createdAt), index('sign_events_signer_idx').on(t.signerId, t.type, t.createdAt)],
);

/**
 * Ticket #1515 (part A of #1345): an agent's personality and avatar. One row per agent (its record in the Agents database), absent
 * until someone sets one: an agent with no row runs exactly as it always has.
 *
 * Its own table rather than fields on the agent record, on purpose: a field would have to be added to every workspace's Agents
 * database (a data migration over a system database), would be readable and writable through the ordinary records API, and could not
 * be validated as one object. Here the shape is ONE zod-validated jsonb (`@storyos/schemas` agentPersonalitySchema), so the parts
 * that build on it (the signed contract snapshot, #1517; the coaching notes the block builder appends, #1516) read it whole or add a
 * key without a migration. `revision` counts saves, so a contract can say which version it was signed against.
 *
 * `avatar` is `{kind:'builtin', key}` or `{kind:'upload', file_id}` (a `workspace_files` id, checked at write time, never a URL).
 */
export const agentPersonalities = pgTable(
  'agent_personalities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    personality: jsonb('personality').notNull().default(sql`'{}'::jsonb`),
    avatar: jsonb('avatar'),
    revision: integer('revision').notNull().default(1),
    updatedBy: text('updated_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('agent_personalities_agent_uq').on(t.agentId), index('agent_personalities_workspace_idx').on(t.workspaceId)],
);

/**
 * Ticket #1517 (part C of #1345): the VERSIONS of an agent's contract. A row is one SIGNED snapshot of the five things a person agreed
 * to (role, where it works, budget, what it asks first, personality: `@storyos/schemas` agentContractSnapshotSchema). There is NO row
 * for a draft, on purpose: a draft is "the agent's live settings minus the last signed version", worked out when it is read, so no
 * write path (the API, MCP, a bulk edit, an automation, a version restore) can forget to make one, and a row cannot go stale against
 * the settings it describes. docs/architecture/agent-contracts.md has the whole argument.
 *
 * An agent with no row here has no contract and runs on its live settings exactly as it always has: nothing is back-filled.
 * `status` is `signed` for the version in force (at most ONE per agent: the partial unique index) and `superseded` for the ones a
 * later signature replaced. The row is never edited after it is written, except to turn `signed` into `superseded`. `signed_by` is
 * the signing person's user id (a contract is only ever signed from a signed-in session, never by a token). `agent_id` references the
 * agent's record, whose soft delete leaves the versions readable.
 */
export const agentContractStatus = pgEnum('agent_contract_status', ['signed', 'superseded']);
export const agentContracts = pgTable(
  'agent_contracts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    status: agentContractStatus('status').notNull().default('signed'),
    snapshot: jsonb('snapshot').notNull(),
    /** sha256 of the snapshot in canonical form: two signatures of the same settings have the same hash. */
    snapshotHash: text('snapshot_hash').notNull(),
    signedBy: text('signed_by').notNull(),
    signedAt: timestamp('signed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('agent_contracts_agent_version_uq').on(t.agentId, t.version),
    // One version in force per agent: the database refuses a second `signed` row, so two signatures racing cannot both win.
    uniqueIndex('agent_contracts_one_signed_uq').on(t.agentId).where(sql`${t.status} = 'signed'`),
    index('agent_contracts_workspace_idx').on(t.workspaceId),
  ],
);

/**
 * Ticket #1516 (part B of #1345): COACHING NOTES. A person reads what an agent did on a run and saves a note: the text, the run it came
 * from and who wrote it. The block builder (`agents/agent-runtime.ts` personalityBlock) appends them, newest first, to the agent's
 * Personality block from the NEXT run on.
 *
 * Its own table, not a key in `agent_personalities.personality`: a note has its own author, time and run, is added and deleted one at
 * a time (two people coaching at once must not overwrite each other, which a read-modify-write of one jsonb would do), and the personality
 * object is the thing a contract snapshots, while notes are deliberately NOT in a contract and need no signature.
 *
 * `source_run_id` is the Run record the note came from (a record, so a real FK; set null if that run is ever hard-deleted, the note stays).
 * `text` is plain text and is only ever put into a prompt, never parsed into a setting.
 */
export const agentCoachingNotes = pgTable(
  'agent_coaching_notes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    agentRecordId: uuid('agent_record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    sourceRunId: uuid('source_run_id').references(() => records.id, { onDelete: 'set null' }),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('agent_coaching_notes_agent_idx').on(t.agentRecordId, t.createdAt), index('agent_coaching_notes_workspace_idx').on(t.workspaceId)],
);

/**
 * Ticket #1521: what an INSTALLATION (not a workspace) has to remember between boots. A key and one jsonb, nothing else, on purpose:
 * the first user is the status-history backfill (`status_history_backfill`: where it stopped, the counts so far, and when it finished),
 * and a second background job that must run once per installation can add a key instead of a table.
 *
 * Not tenant data: no workspace id, no person, never exported. Rows are read and written only by the server itself.
 */
export const installationState = pgTable('installation_state', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull().default(sql`'{}'::jsonb`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
