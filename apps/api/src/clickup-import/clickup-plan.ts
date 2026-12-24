import { builtInFields, planCustomFields } from './clickup-mapping';
import type { FieldPlan } from './clickup-mapping';
import type { CuFieldDef, CuStatus } from './clickup-types';

/**
 * Ticket #1504 - the plan for ONE list, made from what ClickUp says about it alone (its statuses and its custom fields), so the preview and
 * the real run read the same thing and cannot disagree. Pure: no database, no network.
 *
 * WHERE EVERYTHING GOES: a ClickUp space is a StoryOS space, a folder is a folder in that space's sidebar tree, a list is a DATABASE (a
 * list in no folder sits at the top of the space). A task is a record; a subtask is a record too, linked to its parent by a self relation
 * "Parent task" / "Subtasks" (one-to-many), so a subtask stays a task you can filter, assign and open. A ClickUp status becomes an option of
 * the database's one workflow field.
 */
export interface ListInfo {
  id: string;
  name: string;
  spaceId: string;
  spaceName: string;
  folderId: string | null;
  folderName: string | null;
  /** ClickUp's own count of the list's tasks (subtasks and closed ones included); null when it did not say. */
  taskCount: number | null;
  statuses: CuStatus[];
}

export interface ListPlan {
  info: ListInfo;
  /** Every field the list's database gets, the built-in task properties first, then the custom fields in ClickUp's order. */
  fields: FieldPlan[];
}

export interface DroppedField {
  list: string;
  field: string;
  source: string;
  why: string;
}

export function planList(info: ListInfo, defs: CuFieldDef[], importedListIds: ReadonlySet<string>): ListPlan {
  return { info, fields: [...builtInFields(info.statuses), ...planCustomFields(defs, importedListIds)] };
}

export function droppedOf(plans: ListPlan[]): DroppedField[] {
  return plans.flatMap((p) => p.fields.filter((f) => f.how === 'dropped').map((f) => ({ list: p.info.name, field: f.label, source: f.source, why: f.lost ?? 'not supported' })));
}

export function staticCopiesOf(plans: ListPlan[]): Array<{ list: string; field: string; source: string }> {
  return plans.flatMap((p) => p.fields.filter((f) => f.how === 'static_copy').map((f) => ({ list: p.info.name, field: f.label, source: f.source })));
}
