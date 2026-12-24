import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type {
  AgentCandidate,
  AgentCandidatesResponse,
  HireAgentRequest,
  HireAgentResponse,
  PrepareHireResponse,
} from '@storyos/schemas';
import { agentPersonalitySchema } from '@storyos/schemas';
import { AccessService, ACCESS_RANK } from '../access/access.service';
import { AgentPersonalityStore } from '../agents/agent-personality.store';
import { AgentsService } from '../agents/agents.service';
import { ArchitectService } from '../agents/architect.service';
import type { AuthContext } from '../auth/auth.guard';
import { AgentWriteGatesService } from '../action-gates/agent-write-gates.service';
import type { Db } from '../db/client';
import { DB } from '../db/db.module';
import { databases, fields, packInstalls } from '../db/schema';
import { DatabasesService } from '../databases/databases.service';
import { PacksService } from '../packs/packs.service';
import { RecordsService } from '../records/records.service';
import { runnerCounts } from '../runners/runner-counts';
import type { Membership } from '../workspaces/workspace-access.guard';
import { CANDIDATE_DEFS, HIRE_APPROVAL_POLICY, HIRE_GATE_OPERATIONS, type CandidateDef } from './candidates';

/** The sentences the API and the tests share (the tests quote these, never a copy). */
export const HIRE_BY_AGENT = 'An agent cannot hire an agent: a person hires, and the person manages the agent.';
export const HIRE_NO_DATABASE = 'Choose at least one database for this agent to work in. Nothing is chosen for you.';
export const HIRE_SYSTEM_DATABASE = 'A system database (Members, Agents, Runs ...) cannot be chosen: pick one of your own databases.';
export const HIRE_PACK_NEEDS_ADMIN = 'This agent comes with a pack that is not installed yet, and installing a pack takes a workspace admin. Ask an admin to hire it.';
export const HIRE_AGENTS_NEED_ADMIN = 'Agents are not set up in this workspace yet, and setting them up takes a workspace admin. Ask an admin to hire the first agent.';
export const NO_RUNNER_WARNING =
  'None of your own Runners is connected, so this agent has no AI to run on yet. It can be hired now, but it will not do any work until a Runner is connected (Settings, Runners).';

interface Problem {
  status: 403 | 404 | 409 | 422;
  message: string;
}

interface Chosen {
  id: string;
  name: string;
}

function throwProblem(p: Problem): never {
  if (p.status === 403) throw new ForbiddenException(p.message);
  if (p.status === 404) throw new NotFoundException(p.message);
  if (p.status === 409) throw new ConflictException(p.message);
  throw new UnprocessableEntityException(p.message);
}

interface DbShape {
  id: string;
  name: string;
  types: Set<string>;
}

/**
 * ticket #1526 - the list of agents a person can hire, a dry run of one hire, and the hire itself.
 *
 * THE RULES THAT MUST HOLD (each one has a test that fails when it is removed, see test/agent-hire.test.ts):
 *  1. The person CHOOSES the databases. The agent's target list is built from the ids that passed `resolveChosen` and from nothing else
 *     (plus, for a pack that was not installed, the databases that very install created, which the person confirmed with
 *     `confirm_pack_install`). Every id is checked against the CALLER: in this workspace, not a system database, writable by them.
 *  2. A hire creates a NEW agent every time. Hiring twice gives two agents; the second one's name is numbered if the first is taken.
 *  3. Record writes are held for approval from the first moment: the agent is created switched OFF, its write gates and personality are
 *     installed, and only then is it switched on. If any step fails the agent is deleted: an agent without its gates never exists enabled.
 *  4. A pack that is not installed is installed only on `confirm_pack_install: true`, by an admin, and only after prepare said what it adds.
 *  5. An agent credential (a token minted for an agent, a Runner's per-run credential) cannot hire.
 */
@Injectable()
export class AgentHireService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
    private readonly databasesSvc: DatabasesService,
    private readonly records: RecordsService,
    private readonly agents: AgentsService,
    private readonly architect: ArchitectService,
    private readonly packs: PacksService,
    private readonly writeGates: AgentWriteGatesService,
    private readonly personalities: AgentPersonalityStore,
  ) {}

  // ── the list ────────────────────────────────────────────────────────────────

  async list(membership: Membership, narrowTo: string[] = []): Promise<AgentCandidatesResponse> {
    const [shapes, installed, ai] = await Promise.all([this.writableDatabases(membership), this.installedPackSlugs(membership.workspaceId), this.aiReadiness(membership)]);
    const narrow = new Set(narrowTo);
    const candidates = CANDIDATE_DEFS.map((def) => this.present(def, shapes.filter((s) => narrow.size === 0 || narrow.has(s.id)), installed));
    return { candidates, ai };
  }

  private present(def: CandidateDef, shapes: DbShape[], installed: Set<string>): AgentCandidate {
    const needs = def.needs.map((n) => {
      const matching = shapes.filter((s) => n.fields.every((f) => f.types.some((t) => s.types.has(t))));
      return { id: n.id, say: n.say, met: matching.length > 0, databases: matching.map((s) => ({ id: s.id, name: s.name })) };
    });
    const packInstalled = def.pack ? installed.has(def.pack.slug) : true;
    return {
      key: def.key,
      name: def.name,
      role: def.role,
      summary: def.summary,
      works_in: def.works_in,
      source: def.source,
      raven: def.raven,
      sample_work: def.sample_work,
      personality: def.personality,
      scopes: def.scopes,
      approval_policy: [...HIRE_APPROVAL_POLICY],
      writes_held: [...HIRE_GATE_OPERATIONS],
      asks_first: def.asks_first,
      capabilities: def.capabilities.map((c) => c.say),
      limits: def.limits,
      needs,
      pack: def.pack
        ? {
            slug: def.pack.slug,
            name: def.pack.name,
            installed: packInstalled,
            adds: packInstalled ? { databases: [], views: [], automations: [], agents: [], triggers: [] } : def.pack.adds,
          }
        : null,
      status: !packInstalled ? 'needs_pack' : needs.some((n) => !n.met) ? 'needs_setup' : 'ready',
    };
  }

  // ── prepare ─────────────────────────────────────────────────────────────────

  async prepare(membership: Membership, auth: AuthContext | undefined, key: string, body: HireAgentRequest): Promise<PrepareHireResponse> {
    const plan = await this.plan(membership, auth, key, body);
    return {
      candidate: plan.def.key,
      would_create: {
        name: plan.name,
        scopes: plan.def.scopes,
        approval_policy: [...HIRE_APPROVAL_POLICY],
        writes_held: [...HIRE_GATE_OPERATIONS],
        ai_mode: 'Your own AI',
        databases: plan.chosen,
        tools: plan.def.tools,
        raven: plan.def.raven,
        has_personality: plan.def.personality !== null,
      },
      pack: plan.candidate.pack,
      needs: plan.candidate.needs,
      needs_confirm_pack_install: plan.needsConfirm,
      blocking: plan.problems.map((p) => p.message),
      warnings: plan.warnings,
      can_hire: plan.problems.length === 0,
    };
  }

  // ── hire ────────────────────────────────────────────────────────────────────

  async hire(membership: Membership, auth: AuthContext | undefined, key: string, body: HireAgentRequest): Promise<HireAgentResponse> {
    const plan = await this.plan(membership, auth, key, body);
    const first = plan.problems[0];
    if (first) throwProblem(first);
    const def = plan.def;
    const warnings = [...plan.warnings];

    // 1. The pack, only when it is not installed and the person confirmed. After this point databases the install CREATED are the person's
    //    confirmed ones; a database it merely reused was not chosen and is not added.
    let packInstall: HireAgentResponse['pack_install'] = null;
    let targets: Chosen[] = [...plan.chosen];
    if (def.pack && plan.packNotInstalled) {
      const result = await this.packs.install(membership, def.pack.manifest);
      const created = result.databases.filter((d) => d.action === 'created').map((d) => ({ id: d.id, name: d.name }));
      targets = this.dedupe([...targets, ...created]);
      packInstall = { slug: def.pack.slug, installed_now: true, databases_created: created };
    } else if (def.pack) {
      packInstall = { slug: def.pack.slug, installed_now: false, databases_created: [] };
    }
    if (targets.length === 0) throw new UnprocessableEntityException(HIRE_NO_DATABASE);

    // 2. The agents database (an admin sets it up if this is the first agent; a pack install above may already have).
    const { agentsDb } = await this.agents.ensurePack(membership);
    const name = await this.freeName(agentsDb.id, body.name ?? def.name);

    // 3. The agent record, switched OFF; gates and personality; only then ON.
    const optionIds = async (apiName: string) => this.agents.optionIdsByLabel(agentsDb.id, apiName);
    const [scopeIds, policyIds, modeIds] = await Promise.all([optionIds('scopes'), optionIds('approval_policy'), optionIds('ai_mode')]);
    const optionId = (apiName: string, label: string): string | null =>
      (apiName === 'scopes' ? scopeIds : apiName === 'approval_policy' ? policyIds : apiName === 'ai_mode' ? modeIds : new Map<string, string>()).get(label) ?? null;
    const content = this.architect.agentContentValues(
      { name, goal: def.goal, instructions: def.instructions, scopes: def.scopes, approval_policy: [...HIRE_APPROVAL_POLICY], target_databases: [], ai_mode: 'your_own_ai', skills: def.skills } as Parameters<ArchitectService['agentContentValues']>[0],
      optionId,
    );
    const source = auth?.source ?? 'human';
    const created = await this.records.create(
      membership.workspaceId,
      agentsDb.id,
      {
        name,
        ...content,
        target_databases: targets.map((t) => t.id).join(', '),
        ...(def.tools.length > 0 ? { tools: def.tools.join(', ') } : {}),
        enabled: false,
      },
      membership.userId,
      0,
      source,
      undefined,
      undefined,
      membership,
    );
    try {
      await this.writeGates.replaceForAgent(
        membership.workspaceId,
        created.id,
        targets.map((t) => ({ operations: [...HIRE_GATE_OPERATIONS], databaseId: t.id, fields: null })),
        membership.userId,
      );
      if (def.personality) {
        await this.personalities.save(
          membership.workspaceId,
          created.id,
          { personality: agentPersonalitySchema.parse(def.personality), ...(def.raven ? { avatar: { kind: 'builtin' as const, key: def.raven } } : {}) },
          membership.userId,
        );
      }
      await this.records.update(membership.workspaceId, agentsDb.id, created.id, { enabled: true }, membership.userId, 0, source, undefined, undefined, membership);
    } catch (error) {
      // Rule 3: no half-built agent survives. Its gates go with it, so a later agent of the same record never inherits them.
      await this.writeGates.replaceForAgent(membership.workspaceId, created.id, [], membership.userId).catch(() => undefined);
      await this.records.softDelete(membership.workspaceId, agentsDb.id, created.id, membership.userId, 0, source).catch(() => undefined);
      throw error;
    }

    return {
      agent: { id: created.id, name, number: created.number ?? null },
      candidate: def.key,
      databases: targets,
      scopes: def.scopes,
      approval_policy: [...HIRE_APPROVAL_POLICY],
      writes_held: [...HIRE_GATE_OPERATIONS],
      avatar: def.raven,
      personality_applied: def.personality !== null,
      pack_install: packInstall,
      warnings,
      next_steps: [
        'Assign one of your Runners to this agent (PUT /workspaces/{ws}/runner-assignments/{agent}), so it has an AI to run on.',
        'Give it a record to work on (POST /workspaces/{ws}/agents/{agent}/delegate, or delegate_to_agent). Nothing triggers it by itself.',
        'Every record it creates or changes waits in Approvals for you.',
      ],
    };
  }

  // ── the shared plan ─────────────────────────────────────────────────────────

  private async plan(membership: Membership, auth: AuthContext | undefined, key: string, body: HireAgentRequest) {
    // 5. An agent credential cannot hire (a refusal about WHO, so it is the same in prepare and in hire).
    if (auth?.source === 'agent') throw new ForbiddenException(HIRE_BY_AGENT);
    const def = CANDIDATE_DEFS.find((c) => c.key === key);
    if (!def) throw new NotFoundException('Candidate not found');

    const chosen = await this.resolveChosen(membership, body.databases);
    const [shapes, installed, ai] = await Promise.all([this.writableDatabases(membership), this.installedPackSlugs(membership.workspaceId), this.aiReadiness(membership)]);
    const chosenShapes = shapes.filter((s) => chosen.some((c) => c.id === s.id));
    const candidate = this.present(def, chosenShapes.length > 0 ? chosenShapes : [], installed);
    const packNotInstalled = !!def.pack && !installed.has(def.pack.slug);
    const needsConfirm = packNotInstalled && body.confirm_pack_install !== true;

    const problems: Problem[] = [];
    const warnings: string[] = [];
    if (packNotInstalled) {
      warnings.push(`Hiring ${def.name} installs the ${def.pack!.name} pack first. It adds: ${this.describeAdds(def.pack!.adds)}.`);
      if (membership.role !== 'admin') problems.push({ status: 403, message: HIRE_PACK_NEEDS_ADMIN });
      else if (needsConfirm) problems.push({ status: 409, message: `${def.name} comes with the ${def.pack!.name} pack, which is not installed. Hiring installs it and adds: ${this.describeAdds(def.pack!.adds)}. Send confirm_pack_install: true to go ahead.` });
    }
    // The agents database: provisioned by an admin with the first agent, writable by the caller afterwards.
    const { agentsDb } = await this.agents.findPackDbs(membership.workspaceId);
    if (!agentsDb) {
      warnings.push('Agents are not set up in this workspace yet: hiring sets up the Agents space first.');
      if (membership.role !== 'admin') problems.push({ status: 403, message: HIRE_AGENTS_NEED_ADMIN });
    } else {
      await this.databasesSvc.assertAccess(membership, agentsDb.id, 'contributor');
    }
    if (chosen.length === 0 && !(packNotInstalled && body.confirm_pack_install === true)) problems.push({ status: 422, message: HIRE_NO_DATABASE });
    if (chosen.length > 0) {
      for (const need of def.needs) {
        const ok = chosenShapes.some((s) => need.fields.every((f) => f.types.some((t) => s.types.has(t))));
        if (!ok) problems.push({ status: 422, message: `The databases you chose do not fit: ${need.say}.` });
      }
    }
    if (!ai.ready) warnings.push(NO_RUNNER_WARNING);
    const name = agentsDb ? await this.freeName(agentsDb.id, body.name ?? def.name) : (body.name ?? def.name);
    return { def, chosen, candidate, packNotInstalled, needsConfirm, problems, warnings, name };
  }

  /** Every id the caller named: in THIS workspace, not a system database, and one the caller may write to. Anything else is the same 404 as an id that does not exist. */
  private async resolveChosen(membership: Membership, ids: string[]): Promise<Chosen[]> {
    const out: Chosen[] = [];
    for (const id of [...new Set(ids)]) {
      const { database } = await this.databasesSvc.assertAccess(membership, id, 'contributor');
      if (database.isSystem) throw new UnprocessableEntityException(HIRE_SYSTEM_DATABASE);
      out.push({ id: database.id, name: database.name });
    }
    return out;
  }

  private dedupe(list: Chosen[]): Chosen[] {
    return [...new Map(list.map((c) => [c.id, c])).values()];
  }

  private describeAdds(adds: { databases: string[]; views: string[]; automations: string[]; agents: string[]; triggers: string[] }): string {
    const part = (label: string, list: string[]) => (list.length > 0 ? `${list.length} ${label} (${list.join('; ')})` : null);
    return [part('databases', adds.databases), part('views', adds.views), part('automations', adds.automations), part('agents', adds.agents), part('triggers', adds.triggers)].filter(Boolean).join(', ') || 'nothing else';
  }

  /** A name no agent has yet: "Fern", then "Fern 2", "Fern 3". */
  private async freeName(agentsDbId: string, wanted: string): Promise<string> {
    const existing = await this.records.list(agentsDbId, { limit: 200 });
    const taken = new Set(existing.data.map((r) => r.title.trim().toLowerCase()));
    if (!taken.has(wanted.trim().toLowerCase())) return wanted;
    for (let n = 2; n < 1000; n += 1) {
      const candidate = `${wanted} ${n}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    throw new ConflictException('There are too many agents with that name; give this one a name of its own.');
  }

  // ── reads ───────────────────────────────────────────────────────────────────

  private async installedPackSlugs(workspaceId: string): Promise<Set<string>> {
    const rows = await this.db.select({ slug: packInstalls.slug }).from(packInstalls).where(and(eq(packInstalls.workspaceId, workspaceId), isNull(packInstalls.uninstalledAt)));
    return new Set(rows.map((r) => r.slug));
  }

  /** The caller's own, non-system databases that they may write to, with their field types: what a need is checked against. */
  private async writableDatabases(membership: Membership): Promise<DbShape[]> {
    const visible = await this.access.visibleDatabaseIds(membership);
    const rows = await this.db.query.databases.findMany({
      where: and(eq(databases.workspaceId, membership.workspaceId), eq(databases.isSystem, false), isNull(databases.deletedAt)),
      columns: { id: true, name: true, spaceId: true },
    });
    const readable = visible ? rows.filter((d) => visible.has(d.id)) : rows;
    const roles = await this.access.effectiveForDatabases(membership, readable);
    const writable = readable.filter((d) => {
      const role = roles.get(d.id);
      return role !== null && role !== undefined && ACCESS_RANK[role] >= ACCESS_RANK.contributor;
    });
    if (writable.length === 0) return [];
    const fieldRows = await this.db
      .select({ databaseId: fields.databaseId, type: fields.type })
      .from(fields)
      .where(and(inArray(fields.databaseId, writable.map((d) => d.id)), isNull(fields.deletedAt)));
    const types = new Map<string, Set<string>>();
    for (const f of fieldRows) (types.get(f.databaseId) ?? types.set(f.databaseId, new Set()).get(f.databaseId)!).add(f.type);
    return writable.map((d) => ({ id: d.id, name: d.name, types: types.get(d.id) ?? new Set<string>() }));
  }

  private async aiReadiness(membership: Membership) {
    const counts = await runnerCounts(this.db, membership.workspaceId, membership.userId, new Date());
    const ready = counts.connected_count > 0;
    return { ready, connected_runners: counts.connected_count, message: ready ? null : NO_RUNNER_WARNING };
  }
}
