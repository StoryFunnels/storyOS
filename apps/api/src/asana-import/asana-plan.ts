import { builtInFields, planCustomFields } from './asana-mapping';
import type { FieldPlan } from './asana-mapping';
import type { AsProject } from './asana-types';

/**
 * Ticket #1505 - the plan for ONE project, made from what Asana says about it alone (its sections and its custom field settings), so the
 * preview and the real run read the same thing and cannot disagree. Pure: no database, no network.
 *
 * WHERE EVERYTHING GOES: an Asana workspace (or organization) is a StoryOS space, a team is a folder in it, a project is a DATABASE, a task
 * and a subtask are records. A section is an option of the database's Status field. Every project also gets a record in one "Asana projects"
 * database of its space, and every task is linked to the project record of EACH project it is in: that is how a task in two projects stays
 * ONE record and still belongs to both.
 */
export interface ProjectInfo {
  gid: string;
  name: string;
  workspaceGid: string;
  workspaceName: string;
  teamGid: string | null;
  teamName: string | null;
  /** Asana's own count of the project's tasks (top level); null when it did not say. */
  taskCount: number | null;
  sections: string[];
  project: AsProject;
}

export interface ProjectPlan {
  info: ProjectInfo;
  fields: FieldPlan[];
}

export interface DroppedField {
  project: string;
  field: string;
  source: string;
  why: string;
}

export function planProject(info: ProjectInfo): ProjectPlan {
  return { info, fields: [...builtInFields(info.gid, info.sections), ...planCustomFields(info.project.custom_fields)] };
}

export const droppedOf = (plans: ProjectPlan[]): DroppedField[] =>
  plans.flatMap((p) => p.fields.filter((f) => f.how === 'dropped').map((f) => ({ project: p.info.name, field: f.label, source: f.source, why: f.lost ?? 'not supported' })));

export const staticCopiesOf = (plans: ProjectPlan[]): Array<{ project: string; field: string; source: string }> =>
  plans.flatMap((p) => p.fields.filter((f) => f.how === 'static_copy').map((f) => ({ project: p.info.name, field: f.label, source: f.source })));

/** Projects in the order the importer works through them, and the order that decides a task's HOME: oldest project (lowest gid) first, stable across runs. */
export const orderProjects = <T extends { gid: string }>(items: T[]): T[] => [...items].sort((a, b) => (BigInt(a.gid) < BigInt(b.gid) ? -1 : BigInt(a.gid) > BigInt(b.gid) ? 1 : 0));
