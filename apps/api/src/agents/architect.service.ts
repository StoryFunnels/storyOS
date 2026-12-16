import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { architectPlanSchema, markdownToBlocks, packAgentSchema } from '@storyos/schemas';
import type { PlanAgent, PlanAgentWriteGate } from '@storyos/schemas';
import type { ArchitectBuildResult, ArchitectPlan, InstalledTriggerState, PlanField, PlanState, PlanTrigger } from '@storyos/schemas';
import { AgentWriteGatesService } from '../action-gates/agent-write-gates.service';
import { assertSpaceCanHoldDatabases, spaceCanHoldDatabases } from '../access/access.service';
import { AiCreditsService } from '../billing/ai-credits.service';
import { decideField, decideRelation, decideState, fieldKeptReason, isSystemDatabase, optionsMissing } from './plan-decisions';
import { isReadOnlySystemDatabase } from '../common/system-databases';
import { DatabasesService } from '../databases/databases.service';
import { FieldsService } from '../fields/fields.service';
import { RecordsService } from '../records/records.service';
import { RelationsService } from '../relations/relations.service';
import { SpacesService } from '../workspaces/spaces.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { RUN_CLASS_LABEL } from './agent-runtime';
import type { RunClass } from './agent-runtime';
import { AgentsService } from './agents.service';
import { knownScenarios, pickProposer } from './architect-proposer';
import type { PlanProposer, ProposeContext } from './architect-proposer';
import { defaultManagedAiClient } from './managed-ai-client';

/** How many existing agent/binding records a build scans when deduplicating. */
const MAX_SCAN = 200;

/** A field as `DatabasesService.get` returns it. */
interface LiveField {
  id: string;
  displayName: string;
  apiName: string;
  type: string;
  options?: Array<{ id: string; label: string }>;
}

const norm = (s: string) => s.trim().toLowerCase();

/**
 * #1112 — what a build has created SO FAR. `ArchitectBuildResult` plus the one kind of change it has no list for: options added to a field
 * that already existed. Filled in place while the build runs, so a caller that catches a failure still sees everything built before it.
 */
export type ArchitectBuildProgress = ArchitectBuildResult & { addedOptions?: Array<{ fieldId: string; optionId: string }> };

/**
 * The Architect (#213 propose / #214 build, ADR-0010 §6 —
 * docs/decisions/ADR-0010-agentic-os-engine.md).
 *
 * ADR-0010 §6 is emphatic about what this is *not*: "it is not a second engine…
 * It needs no engine privilege the CRUD API does not already expose." So this
 * service holds no schema of its own, touches no drizzle table directly, and
 * owns no bespoke write path. It is a **client** of the same services a person
 * with an HTTP client drives — SpacesService, DatabasesService, FieldsService,
 * RelationsService, RecordsService, and AgentsService.createBinding — which is
 * precisely why everything it builds is ordinary, hand-editable workspace
 * config afterwards. If you can't edit it in the UI, the Architect built it
 * wrong.
 *
 * The split between the halves is the point:
 *
 *   propose (#213) — reads the workspace, emits a plan, **writes nothing**.
 *   build   (#214) — takes an approved plan back and executes it via CRUD.
 *
 * They are two calls with a human in between, not one call with a flag, because
 * the reviewable artefact *is* the deliverable of #213.
 */
@Injectable()
export class ArchitectService {
  /**
   * The planning seam (#213/#246). Swappable in tests and mirrored on
   * `AgentsService.runtimeFor` — see architect-proposer.ts for why the two seams
   * are shaped alike, what the default proposer honestly is (template
   * matching, not language understanding), and what `ManagedAiProposer`/
   * `YourOwnAiProposer` (#246) actually do.
   *
   * A bound arrow (not a bare reference to `pickProposer`) so the AI-credits
   * service and the managed-model client — both real Nest-injected/env-backed
   * dependencies `pickProposer` itself has no DI access to — are threaded
   * through on every call.
   */
  proposerFor: (ctx: ProposeContext) => PlanProposer = (ctx) =>
    pickProposer(ctx, { aiCredits: this.aiCredits, managedAiClient: defaultManagedAiClient() });

  constructor(
    private readonly spaces: SpacesService,
    private readonly databases: DatabasesService,
    private readonly fields: FieldsService,
    private readonly relations: RelationsService,
    private readonly records: RecordsService,
    private readonly agents: AgentsService,
    private readonly aiCredits: AiCreditsService,
    /** #1104 — creates the per-agent write gates a plan declares (and reads them back for an export). */
    private readonly writeGates: AgentWriteGatesService,
  ) {}

  // ── #213: propose ───────────────────────────────────────────────────────────

  /**
   * Turn a plain-language goal into a concrete, reviewable plan — and build
   * NOTHING (#213, ADR-0010 §6).
   *
   * "Builds nothing" is the entire reason this is a separate ticket, so it is
   * worth being explicit about how it is achieved rather than merely intended:
   * every call below is a read (`databases.list`), and the DEFAULT proposer is
   * a pure function. In particular this does NOT call `agents.ensurePack()` —
   * that provisions three databases, and calling it here would make the
   * propose-builds-nothing AC false the first time anyone previewed a plan.
   *
   * `mode`/`suppliedDraft` (#246) are the caller's up-front proposer choice —
   * see `ProposeContext`'s doc comment for why that has to be the caller's
   * choice rather than inferred from the goal. Omitted (the default for every
   * caller before #246) is byte-for-byte the same behavior as before: the free
   * scenario-template matcher, still exercised by the unmodified lead-intake
   * e2e test.
   */
  async propose(
    membership: Membership,
    goal: string,
    options?: { mode?: RunClass; suppliedDraft?: unknown },
  ): Promise<ArchitectPlan> {
    const ctx: ProposeContext = {
      workspaceId: membership.workspaceId,
      goal,
      mode: options?.mode,
      suppliedDraft: options?.suppliedDraft,
    };
    const proposer = this.proposerFor(ctx);
    const draft = await proposer.propose(ctx);
    if (!draft) {
      throw new UnprocessableEntityException(
        `The Architect has no plan for that goal. It matches goals against a small library of ` +
          `scenario templates (${knownScenarios().join(', ')}) rather than interpreting them — ` +
          `try naming the workflow, e.g. "when a lead arrives, draft a reply and follow up".`,
      );
    }

    // ── create-new vs reuse-existing (the #213 AC) ─────────────────────────────
    // Resolved HERE, against the workspace's live databases, and never by the
    // proposer: whether a "Leads" database already exists is a fact about the
    // workspace, not about the goal. Matching is by name, case-insensitively —
    // the same find-by-name idempotency rule `ensurePack` uses, so the Architect
    // and the pack agree on what "already there" means.
    const live = await this.databases.list(membership);
    // Ticket #1421 — a read-only system database (Time off) is never what a plan's database "is": the plan would add fields to it.
    const byName = new Map(live.filter((d) => !isReadOnlySystemDatabase(d)).map((d) => [norm(d.name), d]));

    const plan = {
      ...draft,
      databases: draft.databases.map((d) => ({
        ...d,
        action: byName.has(norm(d.name)) ? ('reuse' as const) : ('create' as const),
      })),
    };

    // Parsed on the way out so `propose` and `build` are provably talking about
    // the same shape — a plan that would fail build's validation must never
    // leave propose.
    return architectPlanSchema.parse(plan);
  }

  // ── #214: build ─────────────────────────────────────────────────────────────

  /**
   * Execute an approved plan through the ordinary CRUD services (#214).
   *
   * `rawPlan` is `unknown` on purpose: the plan has been out of the building —
   * shown to a human, possibly hand-edited, round-tripped through JSON — so it
   * is re-validated at this boundary rather than trusted because propose once
   * emitted something like it. (Same reasoning as `applyProposedAction`
   * re-parsing a staged payload in agents.service.ts.)
   *
   * Idempotent wherever that is cheap: everything is found-by-name first, so a
   * re-build of the same plan reuses instead of duplicating.
   */
  async build(
    membership: Membership,
    rawPlan: unknown,
    /** #1095 — build every planned database into THIS existing space; none is created and the plan's own space names are ignored. */
    options: {
      targetSpace?: { id: string; name: string };
      /**
       * #1156 — match each planned database only among the databases of the space it is going into (the target space, else the space
       * its plan names), never workspace-wide. A pack install sets this: a pack is its own space's content, and a database of the same
       * name in some other space is somebody else's, not "already installed". Left off, a plan keeps reusing by name anywhere — that is
       * the reviewed "reuse my Leads database" an agent-proposed plan carries.
       */
      scopeToHomeSpace?: boolean;
      /**
       * #1156 — with `scopeToHomeSpace`: databases (by normalised name) the person EXPLICITLY chose to reuse from another space. Looked up
       * only after the home space has no match, so it never overrides the default.
       */
      adopt?: Map<string, { id: string }>;
      /** #1156 — with `scopeToHomeSpace`: normalised planned name -> the id of the database an earlier install of this pack recorded for it. */
      trackedIds?: Map<string, string>;
      /**
       * #1112 — filled IN PLACE as the build creates things, so a caller still holds the partial ledger when the build throws partway.
       * Without it the result only exists once the whole build has returned, and a failure leaves the caller no way to know what the
       * build had already created.
       */
      progress?: ArchitectBuildProgress;
      /**
       * #1192 - the state each trigger this build CREATES gets. A PACK install sets it (a state-bound trigger installs OFF unless a person
       * switched it on in the review). Left off, a trigger is created ON: that is the Architect's own plan, which a person approved in full
       * before this ran (ADR-0010 section 6), not a file somebody else wrote.
       */
      triggerState?: (planned: PlanTrigger, label: string) => InstalledTriggerState;
    } = {},
  ): Promise<ArchitectBuildResult> {
    const parsed = architectPlanSchema.safeParse(rawPlan);
    if (!parsed.success) {
      // 422, never a 500: a malformed plan is a bad request about a legitimate
      // resource, and the reviewer needs to know *which* part is wrong.
      throw new UnprocessableEntityException(
        `This is not a valid Architect plan: ${parsed.error.issues
          .map((i) => `${i.path.join('.') || '(root)'} ${i.message}`)
          .join('; ')}`,
      );
    }
    const plan = this.withPackAgentExtras(parsed.data, rawPlan);
    this.assertWriteGateDatabasesDeclared(plan);

    const result: ArchitectBuildProgress = options.progress ?? ({} as ArchitectBuildProgress);
    Object.assign(result, {
      addedOptions: [],
      summary: plan.summary,
      scenario: plan.scenario,
      spaces: [],
      databases: [],
      fields: [],
      relations: [],
      states: [],
      agents: [],
      triggers: [],
    });

    // The pack has to exist before an agent record can: this is the ONE provisioning call, and it belongs to build, not propose.
    //
    // Ticket #1096 — the Agentic OS space and its Agents/Runs/Agent Triggers databases exist because SOMETHING NEEDS THEM, so a
    // build provisions them only when the plan has an agent or a trigger. A pack of databases and views alone must not leave a
    // space and three databases the install never asked for. (#1095 made this so for installs that target a space; this is every
    // install.) Anything that later needs the databases goes through `AgentsService.ensurePack` itself.
    const needsAgentOs = plan.agents.length > 0 || plan.triggers.length > 0;
    // Ticket #1173 — before ANYTHING is written (the Agentic OS pack below is a write): a planned space that names only a personal
    // space is refused up front, so a refused build leaves nothing behind. `ensureSpace` is the backstop for the same rule.
    if (!options.targetSpace) {
      const all = await this.spaces.list(membership);
      for (const d of plan.databases) this.sharedSpaceNamed(all, d.space);
    }
    const agentOs = needsAgentOs ? await this.agents.ensurePack(membership) : null;

    const dbIds = await this.buildDatabases(membership, plan, result, options.targetSpace, options.scopeToHomeSpace, options.adopt, options.trackedIds);
    await this.buildRelations(membership, plan, dbIds, result);
    await this.buildStates(membership, plan, dbIds, result);
    const agentIds = await this.buildAgents(membership, plan, agentOs?.agentsDb.id ?? '', dbIds, result);
    await this.buildTriggers(membership, plan, dbIds, agentIds, agentOs?.triggersDb.id ?? '', result, options.triggerState);

    return result;
  }

  // ── build steps ─────────────────────────────────────────────────────────────

  /** Live fields of a database, read through the ordinary introspection route. */
  private async liveFields(membership: Membership, databaseId: string): Promise<LiveField[]> {
    const detail = await this.databases.get(membership, databaseId, { inheritRollupFormats: false });
    return detail.fields as unknown as LiveField[];
  }

  /**
   * Ticket #1173 — the space a planned name refers to, among spaces that CAN hold databases. The caller's own personal space is in
   * `spaces.list` and is named "Personal", so a name lookup that ignored the flag would land databases there. A name that matches
   * ONLY a personal space is refused (422), never silently re-homed; one that also matches a shared space resolves to the shared one.
   */
  private sharedSpaceNamed<S extends { name: string; personal: boolean | null }>(all: S[], name: string): S | undefined {
    const sameName = all.filter((s) => norm(s.name) === norm(name));
    const shared = sameName.find((s) => spaceCanHoldDatabases(s));
    if (!shared && sameName[0]) assertSpaceCanHoldDatabases(sameName[0]);
    return shared;
  }

  private async ensureSpace(
    membership: Membership,
    name: string,
    result: ArchitectBuildResult,
    targetSpace?: { id: string; name: string },
  ): Promise<string> {
    if (targetSpace) {
      // #1095 — the caller chose the space: it is reused, never looked up by name and never created.
      if (!result.spaces.some((s) => s.id === targetSpace.id)) result.spaces.push({ name: targetSpace.name, action: 'reused', id: targetSpace.id });
      return targetSpace.id;
    }
    const already = result.spaces.find((s) => norm(s.name) === norm(name));
    if (already) return already.id;

    const all = await this.spaces.list(membership);
    const existing = this.sharedSpaceNamed(all, name);
    if (existing) {
      result.spaces.push({ name, action: 'reused', id: existing.id });
      return existing.id;
    }
    const created = await this.spaces.create(membership.workspaceId, { name }, { userId: membership.userId }); // ticket #1425: the creator's teams own a new space
    result.spaces.push({ name, action: 'created', id: created.id });
    return created.id;
  }

  /**
   * #1156 — "the live database a pack's planned database is", looked for ONLY in the space it goes into: the target space when the
   * caller chose one (#1095), otherwise the existing space named `plannedSpace` (the space `ensureSpace` would reuse). A space that does
   * not exist yet holds nothing, so nothing matches and the database is created. Shared by `buildDatabases` and the pack preview, so what
   * preview reports is what install does.
   */
  async homeSpaceMatcher(membership: Membership, targetSpace?: { id: string }, trackedIds?: Map<string, string>) {
    const live = await this.databases.list(membership);
    const spaces = targetSpace ? [] : await this.spaces.list(membership);
    return (plannedName: string, plannedSpace: string) => {
      // #1173 — a personal space is never "the space this planned database goes into" (a pre-guard row in one is not reused as a match).
      const spaceId = targetSpace?.id ?? spaces.find((s) => spaceCanHoldDatabases(s) && norm(s.name) === norm(plannedSpace))?.id;
      if (!spaceId) return undefined;
      // #1156 — the database this install recorded for that name wins, whatever it is called now; a same-named one is found only after.
      const tracked = trackedIds?.get(norm(plannedName));
      const own = tracked ? live.find((d) => d.id === tracked && d.spaceId === spaceId && !isSystemDatabase(d)) : undefined;
      // #1166 — a system database is never what a pack's database "is", whatever it is called.
      return own ?? live.find((d) => d.spaceId === spaceId && norm(d.name) === norm(plannedName) && !isSystemDatabase(d));
    };
  }

  /** Add a planned field unless one of that display name is already there. */
  private async ensureField(
    membership: Membership,
    databaseId: string,
    dbName: string,
    field: PlanField,
    result: ArchitectBuildResult,
  ): Promise<LiveField> {
    const live = await this.liveFields(membership, databaseId);
    const decision = decideField(live, field.name, field.type);
    const label = `${dbName}.${field.name}`;
    if (decision.action === 'reuse') {
      const existing = live.find((f) => norm(f.displayName) === norm(field.name))!;
      // ticket #1222 - a same-named field of another type is kept, and the result says so rather than reading as a plain reuse.
      result.fields.push({ name: label, action: 'reused', id: existing.id, ...(decision.clash ? { reason: fieldKeptReason(field.name, decision.clash) } : {}) });
      return existing;
    }
    const created = (await this.fields.create(databaseId, {
      display_name: field.name,
      type: field.type,
      description: field.description, // #704
      // A plan may carry type config (precision, include_time). The proposer
      // never emits any, but a pack manifest — which is an ArchitectPlan — does,
      // and hardcoding `{}` here silently dropped it.
      config: field.config ?? {},
      options: field.options,
    }, membership)) as unknown as LiveField;
    result.fields.push({ name: label, action: 'created', id: created.id });
    return created;
  }

  private async buildDatabases(
    membership: Membership,
    plan: ArchitectPlan,
    result: ArchitectBuildResult,
    targetSpace?: { id: string; name: string },
    scopeToHomeSpace = false,
    adopt?: Map<string, { id: string }>,
    trackedIds?: Map<string, string>,
  ): Promise<Map<string, string>> {
    const live = await this.databases.list(membership);
    // Ticket #1421 — a read-only system database (Time off) is never what a plan's database "is": the plan would add fields to it.
    const byName = new Map(live.filter((d) => !isReadOnlySystemDatabase(d)).map((d) => [norm(d.name), d]));
    const inHomeSpace = scopeToHomeSpace ? await this.homeSpaceMatcher(membership, targetSpace, trackedIds) : undefined;
    const ids = new Map<string, string>();

    for (const planned of plan.databases) {
      // #1157 — `adopt` (a database this pack's install tracked, or the person chose to reuse) wins over a same-named one in the home space.
      const existing = inHomeSpace ? ((adopt?.get(norm(planned.name)) as (typeof live)[number] | undefined) ?? inHomeSpace(planned.name, planned.space)) : byName.get(norm(planned.name));

      if (planned.action === 'reuse' && !existing) {
        // The plan was written against a workspace that no longer looks like
        // this — someone deleted or renamed the database between propose and
        // build. Refuse: silently creating it would ignore the very decision the
        // reviewer approved ("reuse my Leads database"), and could scatter data
        // across a second one.
        throw new UnprocessableEntityException(
          `The plan reuses a database named "${planned.name}", but no such database exists in ` +
            `this workspace any more. Re-propose the plan so it can be reviewed against what ` +
            `is actually here.`,
        );
      }

      let databaseId: string;
      if (existing) {
        // Note this covers `action: 'create'` too. A database of that name
        // appearing between propose and build (a parallel build, or someone
        // making it by hand) does not license a duplicate — "reuse, don't
        // duplicate" is an AC, and it is enforced against live state, not
        // against what the plan hoped.
        databaseId = existing.id;
        result.databases.push({ name: planned.name, action: 'reused', id: existing.id });
      } else {
        const spaceId = await this.ensureSpace(membership, planned.space, result, targetSpace);
        const created = await this.databases.create(membership, {
          space_id: spaceId,
          name: planned.name,
        });
        databaseId = created.id;
        result.databases.push({ name: planned.name, action: 'created', id: created.id });
      }
      ids.set(norm(planned.name), databaseId);

      for (const field of planned.fields) {
        await this.ensureField(membership, databaseId, planned.name, field, result);
      }
    }
    return ids;
  }

  /** A database the plan refers to by name, or 422 if the plan never declared it. */
  private resolveDb(ids: Map<string, string>, name: string, what: string): string {
    const id = ids.get(norm(name));
    if (!id) {
      throw new UnprocessableEntityException(
        `${what} refers to a database "${name}" that the plan does not declare.`,
      );
    }
    return id;
  }

  private async buildRelations(
    membership: Membership,
    plan: ArchitectPlan,
    dbIds: Map<string, string>,
    result: ArchitectBuildResult,
  ): Promise<void> {
    for (const planned of plan.relations) {
      const fromId = this.resolveDb(dbIds, planned.from, 'A relation');
      const toId = this.resolveDb(dbIds, planned.to, 'A relation');
      const label = `${planned.from}.${planned.from_field} → ${planned.to}`;

      // A relation is identified by its field on the "many" side. If that field
      // is already there the relation exists — creating it again would 422 on
      // the display-name uniqueness guard anyway, and reuse is the right answer.
      const live = await this.liveFields(membership, fromId);
      // ticket #1222 - one decision (shared with the pack preview): reuse the relation that is there, or STOP naming the same-named field
      // that is not a relation, before anything more is written - never a raw "a field named X already exists" from the relation service.
      const decision = decideRelation(
        { name: planned.from, fields: live, field: planned.from_field },
        { name: planned.to, fields: toId === fromId ? live : await this.liveFields(membership, toId), field: planned.to_field },
      );
      if (decision.action === 'blocked') throw new UnprocessableEntityException(decision.reason);
      if (decision.action === 'reuse') {
        const existing = live.find((f) => f.type === 'relation' && norm(f.displayName) === norm(planned.from_field))!;
        result.relations.push({ name: label, action: 'reused', id: existing.id });
        continue;
      }

      const relation = await this.relations.create(membership, {
        database_a_id: fromId,
        database_b_id: toId,
        cardinality: planned.cardinality,
        field_a_name: planned.from_field,
        field_b_name: planned.to_field,
      });
      result.relations.push({ name: label, action: 'created', id: relation.id });
    }
  }

  /**
   * The workflow states: a select field per (database, field), with its options.
   *
   * A state is a select (ADR-0010 §5) — the dispatcher only fires on discrete
   * option transitions — so a same-named field of another type is a hard stop
   * rather than something to work around.
   */
  private async buildStates(
    membership: Membership,
    plan: ArchitectPlan,
    dbIds: Map<string, string>,
    result: ArchitectBuildResult,
  ): Promise<void> {
    for (const planned of plan.states) {
      const databaseId = this.resolveDb(dbIds, planned.database, 'A state');
      const label = `${planned.database}.${planned.field}`;
      const live = await this.liveFields(membership, databaseId);
      const decision = decideState(live, planned.field, planned.options);
      const existing = live.find((f) => norm(f.displayName) === norm(planned.field));

      if (decision.action === 'create') {
        const created = (await this.fields.create(databaseId, {
          display_name: planned.field,
          type: 'select',
          description: planned.description, // #704
          config: {},
          // #1105 — a declared category is stored; omitted stays undefined, which a plain select keeps as none (as before)
          options: planned.options.map((o) => ({ label: o.label, color: o.color, category: o.category })),
        })) as unknown as LiveField;
        result.states.push({ name: label, action: 'created', id: created.id });
        continue;
      }

      if (decision.action === 'blocked') {
        throw new UnprocessableEntityException(
          `"${label}" already exists as a ${decision.live_type} field, but a workflow state must be a ` +
            `select field. Rename or remove it, then build again.`,
        );
      }

      // Reused: add only the states it is missing. Untouched existing options
      // matter — this is somebody's live workflow, and the plan is additive.
      await this.ensureOptions(databaseId, existing!, planned, result);
      result.states.push({ name: label, action: 'reused', id: existing!.id });
    }
  }

  private async ensureOptions(
    databaseId: string,
    field: LiveField,
    planned: PlanState,
    result: ArchitectBuildProgress,
  ): Promise<void> {
    const missing = new Set(optionsMissing(field.options, planned.options).map(norm));
    for (const option of planned.options) {
      if (!missing.has(norm(option.label))) continue;
      const added = await this.fields.addOption(databaseId, field.id, {
        label: option.label,
        color: option.color ?? 'gray',
        category: option.category, // #1105 — only for an option that is MISSING; an existing one is never rewritten
      });
      // #1112 — an option added to somebody's EXISTING field is a change to something this build did not create: remembered so a failed install can take it back out.
      result.addedOptions?.push({ fieldId: field.id, optionId: added.id });
    }
  }

  /**
   * ticket #1106 — `architectPlanSchema` is the Architect's own shape and has no `ai_mode` or `skills` on an agent, so parsing a pack
   * manifest as a plan strips them. A manifest IS a plan (see packs.ts), so rather than widen the Architect's schema this puts back, by
   * position, exactly the two keys a PACK agent adds, validated by the pack's own agent schema. A plain Architect plan has neither: no-op.
   */
  private withPackAgentExtras(plan: ArchitectPlan, rawPlan: unknown): ArchitectPlan {
    const rawAgents = (rawPlan as { agents?: unknown } | null)?.agents;
    if (!Array.isArray(rawAgents)) return plan;
    const extras = packAgentSchema.pick({ ai_mode: true, skills: true });
    return {
      ...plan,
      agents: plan.agents.map((agent, i) => {
        const parsed = extras.safeParse(rawAgents[i]);
        return parsed.success ? { ...agent, ...parsed.data } : agent;
      }),
    };
  }

  /**
   * The PACK-DEFINED part of an agent record: what a pack ships and a pack update may bring up to date (#977): goal, instructions,
   * scopes and approval policy. The name, the target databases (workspace-specific ids) and the enabled flag are the workspace's own and
   * are never part of an update. One function for create and update so the two cannot disagree about what an agent is made of.
   */
  agentContentValues(planned: PlanAgent, optionId: (apiName: string, label: string) => string | null): Record<string, unknown> {
    return {
      goal: markdownToBlocks(planned.goal),
      instructions: planned.instructions ? markdownToBlocks(planned.instructions) : null,
      scopes: planned.scopes.map((s) => optionId('scopes', s)).filter((id): id is string => Boolean(id)),
      approval_policy: planned.approval_policy.map((p) => optionId('approval_policy', p)).filter((id): id is string => Boolean(id)),
      ...this.packAgentRuntimeValues(planned, optionId),
    };
  }

  /**
   * ticket #1106 — the two pack-declared parts that decide HOW an agent runs: its AI mode and the skills it loads at run time.
   * Written only when the manifest DECLARES them: an omitted `ai_mode` or an empty `skills` list leaves the key out entirely, so an agent
   * a pack author said nothing about keeps what it had (unset mode = Non-AI, as before) and a person's own choice is never overwritten by a
   * pack that never mentioned it. A plain `PlanAgent` (the Architect's) carries neither, so for it this is `{}`.
   */
  private packAgentRuntimeValues(
    planned: PlanAgent & { ai_mode?: keyof typeof RUN_CLASS_LABEL; skills?: string[] },
    optionId: (apiName: string, label: string) => string | null,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (planned.ai_mode) {
      const id = optionId('ai_mode', RUN_CLASS_LABEL[planned.ai_mode]);
      if (id) out['ai_mode'] = id;
    }
    if (planned.skills && planned.skills.length > 0) out['skills'] = planned.skills.join('\n');
    return out;
  }

  /** The values to write onto an EXISTING agent record to bring it to `planned` (a pack update, #977). */
  async agentUpdateValues(membership: Membership, planned: PlanAgent, agentsDbId: string): Promise<Record<string, unknown>> {
    const agentFields = await this.liveFields(membership, agentsDbId);
    const optionId = (apiName: string, label: string): string | null =>
      agentFields.find((f) => f.apiName === apiName)?.options?.find((o) => o.label === label)?.id ?? null;
    return this.agentContentValues(planned, optionId);
  }

  /**
   * #1104 — a write gate is a safety feature, so one that cannot be resolved must refuse the build rather than be dropped
   * quietly (an agent the author meant to be supervised would install unsupervised). Names are checked up front, before
   * anything is created, so the refusal does not leave a half-built workspace behind.
   */
  private assertWriteGateDatabasesDeclared(plan: ArchitectPlan): void {
    const declared = new Set(plan.databases.map((d) => norm(d.name)));
    for (const agent of plan.agents) {
      for (const gate of agent.write_gates ?? []) {
        if (gate.database && !declared.has(norm(gate.database))) {
          throw new UnprocessableEntityException(
            `Agent "${agent.name}" has a write gate on database "${gate.database}", which this plan does not declare`,
          );
        }
      }
    }
  }

  /** Creates the gates a freshly created agent was declared with: names resolved to ids, replace-all, so a re-run cannot stack duplicates. */
  private async installWriteGates(
    membership: Membership,
    agentId: string,
    gates: PlanAgentWriteGate[],
    dbIds: Map<string, string>,
  ): Promise<void> {
    const resolved: Array<{ operations: Array<'create' | 'update'>; databaseId: string | null; fields: string[] | null }> = [];
    for (const gate of gates) {
      const databaseId = gate.database ? (dbIds.get(norm(gate.database)) ?? null) : null;
      if (gate.database && !databaseId) {
        throw new UnprocessableEntityException(`Write gate database "${gate.database}" could not be resolved`);
      }
      let apiNames: string[] | null = null;
      if (gate.fields && databaseId) {
        const live = await this.liveFields(membership, databaseId);
        apiNames = gate.fields.map((name) => {
          const hit = live.find((f) => norm(f.displayName) === norm(name) || f.apiName === name);
          if (!hit) throw new UnprocessableEntityException(`Write gate field "${name}" does not exist on database "${gate.database}"`);
          return hit.apiName;
        });
      }
      resolved.push({ operations: gate.operations, databaseId, fields: apiNames });
    }
    await this.writeGates.replaceForAgent(membership.workspaceId, agentId, resolved, membership.userId);
  }

  /**
   * #1104 — the inverse, for an export: each agent's gates as plan gates, database and field NAMES instead of ids. A gate on
   * a database outside `dbNames` (the slice being exported) cannot be expressed in this pack and is left out; a gated agent
   * whose gates are all outside gets no key at all, exactly like an ungated one.
   */
  async exportWriteGates(
    workspaceId: string,
    agentIds: string[],
    dbs: Map<string, { name: string; fields: Array<{ apiName: string; displayName: string }> }>,
  ): Promise<Map<string, PlanAgentWriteGate[]>> {
    const out = new Map<string, PlanAgentWriteGate[]>();
    const all = (await this.writeGates.list(workspaceId)).filter((g) => g.enabled && agentIds.includes(g.agentId));
    for (const g of all) {
      let database: string | undefined;
      let fieldNames: string[] | undefined;
      if (g.databaseId) {
        const db = dbs.get(g.databaseId);
        if (!db) continue;
        database = db.name;
        if (g.fields) {
          fieldNames = g.fields.map((api) => db.fields.find((f) => f.apiName === api)?.displayName ?? api);
        }
      }
      const list = out.get(g.agentId) ?? [];
      list.push({
        operations: g.operations as Array<'create' | 'update'>,
        ...(database ? { database } : {}),
        ...(fieldNames ? { fields: fieldNames } : {}),
      });
      out.set(g.agentId, list);
    }
    return out;
  }

  /**
   * The agent records themselves (ADR-0010 §1) — created through the ordinary
   * records API on the Agents database, exactly as a person would create them.
   */
  private async buildAgents(
    membership: Membership,
    plan: ArchitectPlan,
    agentsDbId: string,
    dbIds: Map<string, string>,
    result: ArchitectBuildResult,
  ): Promise<Map<string, string>> {
    const ids = new Map<string, string>();
    if (plan.agents.length === 0) return ids;

    const agentFields = await this.liveFields(membership, agentsDbId);
    const optionId = (apiName: string, label: string): string | null =>
      agentFields
        .find((f) => f.apiName === apiName)
        ?.options?.find((o) => o.label === label)?.id ?? null;

    const existingAgents = await this.records.list(agentsDbId, { limit: MAX_SCAN });

    for (const planned of plan.agents) {
      const existing = existingAgents.data.find((r) => norm(r.title) === norm(planned.name));
      if (existing) {
        // An agent of that name is already defined. Its owner may have tuned its
        // scopes or gates by hand since — overwriting that from a template would
        // be the opposite of "ordinary, hand-editable workspace config".
        result.agents.push({ name: planned.name, action: 'reused', id: existing.id });
        ids.set(norm(planned.name), existing.id);
        continue;
      }

      // Every name the plan mentions is a database it declared, so target
      // databases resolve to real ids rather than hopeful strings.
      const targets = planned.target_databases
        .map((name) => dbIds.get(norm(name)))
        .filter((id): id is string => Boolean(id));

      const created = await this.records.create(
        membership.workspaceId,
        agentsDbId,
        {
          name: planned.name,
          ...this.agentContentValues(planned, optionId),
          target_databases: targets.join(', '),
          // Build happens only after a human approved the plan (ADR-0010 §6), and
          // the plan they approved says what this agent does and what it must ask
          // about. A wired-but-disabled agent would just be a second, invisible
          // approval step — and the gates are where the seatbelt lives, not here.
          enabled: true,
        },
        membership.userId,
        0,
        'agent',
      );
      // Recorded BEFORE the gates are written: a gate that fails to install must not hide an agent this build already created (#1112).
      result.agents.push({ name: planned.name, action: 'created', id: created.id });
      ids.set(norm(planned.name), created.id);
      // #1104 — only for an agent this build CREATED. An existing agent of that name (above) keeps whatever its owner set.
      if (planned.write_gates !== undefined) await this.installWriteGates(membership, created.id, planned.write_gates, dbIds);
    }
    return ids;
  }

  /**
   * The bindings (ADR-0010 §5), created through `AgentsService.createBinding` —
   * the same validated path the public endpoint uses, so the Architect cannot
   * write a binding a person could not.
   */
  private async buildTriggers(
    membership: Membership,
    plan: ArchitectPlan,
    dbIds: Map<string, string>,
    agentIds: Map<string, string>,
    triggersDbId: string,
    result: ArchitectBuildResult,
    triggerState?: (planned: PlanTrigger, label: string) => InstalledTriggerState,
  ): Promise<void> {
    if (plan.triggers.length === 0) return;
    const existingBindings = await this.records.list(triggersDbId, { limit: MAX_SCAN });

    for (const planned of plan.triggers) {
      const databaseId = this.resolveDb(dbIds, planned.database, 'A trigger');
      const agentId = agentIds.get(norm(planned.agent));
      if (!agentId) {
        throw new UnprocessableEntityException(
          `A trigger refers to an agent "${planned.agent}" that the plan does not declare.`,
        );
      }

      const live = await this.liveFields(membership, databaseId);
      const field = live.find((f) => norm(f.displayName) === norm(planned.state_field));
      if (!field || field.type !== 'select') {
        throw new UnprocessableEntityException(
          `A trigger binds to "${planned.database}.${planned.state_field}", which is not a select ` +
            `field on that database.`,
        );
      }
      const option = field.options?.find((o) => norm(o.label) === norm(planned.state_option));
      if (!option) {
        throw new UnprocessableEntityException(
          `A trigger binds to the state "${planned.state_option}", which is not an option of ` +
            `"${planned.database}.${planned.state_field}".`,
        );
      }

      const label = `${planned.agent} ← ${planned.database}.${planned.state_field} = ${planned.state_option}`;
      const duplicate = existingBindings.data.find(
        (b) =>
          b.values['database'] === databaseId &&
          b.values['state_field'] === field.id &&
          b.values['state_option'] === option.id &&
          ((b.values['agent'] as Array<{ id: string }> | undefined) ?? []).some(
            (l) => l.id === agentId,
          ),
      );
      if (duplicate) {
        result.triggers.push({ name: label, action: 'reused', id: duplicate.id });
        continue;
      }

      // #1192 - only a trigger this build CREATES gets a state; a `reused` one (above) is left exactly as its owner has it.
      const state: InstalledTriggerState = triggerState ? triggerState(planned, label) : { enabled: true };
      const created = await this.agents.createBinding(
        membership,
        {
          agent: agentId,
          database_id: databaseId,
          state_field_id: field.id,
          state_option_id: option.id,
          human_gate: planned.human_gate,
          enabled: state.enabled,
          // ticket #1324 follow-up: the trigger's own filter (a pack's Do Not Contact guard). Validated by createBinding against the live database.
          ...(planned.condition ? { condition: planned.condition } : {}),
        },
        'agent',
      );
      result.triggers.push({
        name: label,
        action: 'created',
        id: created.id,
        ...(triggerState ? { enabled: state.enabled, ...(state.switched_off_because ? { switched_off_because: state.switched_off_because } : {}), ...(planned.human_gate ? { human_gate: true } : {}) } : {}),
      });
    }
  }
}
