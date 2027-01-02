import { builtInFields, listOption, planCustomFields } from './trello-mapping';
import type { BoardMaps, FieldPlan, TrPerson } from './trello-mapping';
import type { TrBoard, TrCustomFieldDef, TrLabel, TrList, TrMember } from './trello-types';

/**
 * Ticket #1490 - the plan for ONE board, made from what Trello says about it alone (its lists, labels, members and custom fields), so the
 * preview and the real run read the same thing and cannot disagree. Pure: no database, no network.
 *
 * WHERE EVERYTHING GOES: a Trello Workspace (or "Trello" for a personal board) is a StoryOS space, a board is a DATABASE, a card is a record.
 * A list is an option of the database's Status field. A hidden unique "Trello ID" field holds the card id: that is what a second run finds
 * its records by.
 */
export interface BoardInfo {
  board: TrBoard;
  lists: TrList[];
  labels: TrLabel[];
  members: TrMember[];
  customFields: TrCustomFieldDef[];
  /** Trello's own count of the cards that will be read (open, plus archived when asked), from the board's card index. Null when not counted. */
  cardCount: number;
  archivedCards: number;
  cardsInArchivedLists: number;
  /** Trello's own badge totals over the cards that will be read: upper bounds for the preview's call estimate. */
  attachmentsBadge: number;
  commentsBadge: number;
}

export interface BoardPlan {
  info: BoardInfo;
  /** The space this board lands in: `org:<id>` or `personal`. */
  spaceKey: string;
  spaceName: string;
  maps: BoardMaps;
  fields: FieldPlan[];
}

export interface DroppedField {
  board: string;
  field: string;
  source: string;
  why: string;
}

export const PERSONAL_SPACE_KEY = 'personal';
export const PERSONAL_SPACE_NAME = 'Trello';

/** The unique Status label of each list: two lists with one name get " (2)", " (3)" so a card can be told which it is in. Archived lists are left out unless asked for. */
export function listLabelsOf(lists: TrList[], includeArchived: boolean): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const l of lists) {
    if (l.closed && !includeArchived) continue;
    const base = listOption(l.name, l.closed).label;
    let label = base;
    for (let n = 2; used.has(label); n++) label = `${base.slice(0, 94)} (${n})`;
    used.add(label);
    out.set(l.id, label);
  }
  return out;
}

export function planBoard(info: BoardInfo, includeArchived: boolean): BoardPlan {
  const listLabels = listLabelsOf(info.lists, includeArchived);
  const members = new Map<string, TrPerson>(info.members.map((m) => [m.id, { name: m.fullName, email: m.email }]));
  const maps: BoardMaps = { listLabels, members };
  const lists = info.lists.filter((l) => listLabels.has(l.id));
  return {
    info,
    spaceKey: info.board.orgId ? `org:${info.board.orgId}` : PERSONAL_SPACE_KEY,
    spaceName: info.board.orgId ? (info.board.orgName ?? 'Trello workspace') : PERSONAL_SPACE_NAME,
    maps,
    fields: [...builtInFields(maps, lists, info.labels, includeArchived), ...planCustomFields(info.customFields)],
  };
}

export const droppedOf = (plans: BoardPlan[]): DroppedField[] =>
  plans.flatMap((p) => p.fields.filter((f) => f.how === 'dropped').map((f) => ({ board: p.info.board.name, field: f.label, source: f.source, why: f.lost ?? 'not supported' })));

/** Boards in the order the importer works through them: by Trello id (oldest first), stable across runs. */
export const orderBoards = <T extends { id: string }>(items: T[]): T[] => [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
