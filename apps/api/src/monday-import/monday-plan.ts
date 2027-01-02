import { planColumns } from './monday-mapping';
import type { ColumnPlan, FieldPlan } from './monday-mapping';
import { groupField } from './monday-mapping';
import type { MdBoard } from './monday-types';

/**
 * Ticket #1506 - the plan for ONE board, made from what monday says about it alone (its groups and its columns, and the columns of its
 * subitem board), so the preview and the real run read the same thing and cannot disagree. Pure: no database, no network.
 *
 * WHERE EVERYTHING GOES: a monday workspace is a StoryOS space (the account's main workspace is a space called "Main workspace"), a board
 * is a DATABASE, a group is an option of the database's "Group" field, an item is a record. The subitems of a board are the records of a
 * SECOND database ("<board> subitems", the columns of monday's hidden subitem board), each linked to its parent item by a one-to-many
 * relation "Parent item" / "Subitems". A status label becomes an option of the first status column's workflow field.
 */
export interface BoardInfo {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  /** monday's own count of the board's items. null when it did not say. */
  itemsCount: number | null;
}

export interface SubPlan {
  boardId: string;
  name: string;
  fields: FieldPlan[];
  archived: string[];
}

export interface BoardPlan {
  info: BoardInfo;
  /** The board's group field first, then its columns in monday's order. */
  fields: FieldPlan[];
  archived: string[];
  /** The subitem database, when the board has subitems and the import was asked for them. */
  sub: SubPlan | null;
  /** True when the board has a subitems column whose board monday did not name: the subitems cannot be read. */
  subitemsUnreachable: boolean;
}

export interface DroppedField {
  table: string;
  field: string;
  source: string;
  why: string;
}

export const subName = (boardName: string): string => `${boardName.slice(0, 90)} subitems`;

export function planBoard(board: MdBoard, subBoard: MdBoard | null, importedBoardIds: ReadonlySet<string>, wantSubitems: boolean): BoardPlan {
  const main: ColumnPlan = planColumns(board.columns, { importedBoardIds, subitems: true });
  const sub = wantSubitems && subBoard ? planColumns(subBoard.columns, { importedBoardIds, subitems: false }) : null;
  return {
    info: { id: board.id, name: board.name, workspaceId: board.workspace.id, workspaceName: board.workspace.name, itemsCount: board.items_count },
    fields: [groupField(board.groups), ...main.fields],
    archived: main.archived,
    sub: sub && subBoard ? { boardId: subBoard.id, name: subName(board.name), fields: sub.fields, archived: sub.archived } : null,
    subitemsUnreachable: wantSubitems && main.subitemBoardId === null && board.columns.some((c) => c.type === 'subtasks'),
  };
}

export function droppedOf(plans: BoardPlan[]): DroppedField[] {
  const out: DroppedField[] = [];
  for (const p of plans) {
    for (const f of p.fields) if (f.how === 'dropped') out.push({ table: p.info.name, field: f.label, source: f.source, why: f.lost ?? 'not supported' });
    if (p.sub) for (const f of p.sub.fields) if (f.how === 'dropped') out.push({ table: p.sub.name, field: f.label, source: f.source, why: f.lost ?? 'not supported' });
  }
  return out;
}

export function staticCopiesOf(plans: BoardPlan[]): Array<{ table: string; field: string; source: string }> {
  const out: Array<{ table: string; field: string; source: string }> = [];
  for (const p of plans) {
    for (const f of p.fields) if (f.how === 'static_copy') out.push({ table: p.info.name, field: f.label, source: f.source });
    if (p.sub) for (const f of p.sub.fields) if (f.how === 'static_copy') out.push({ table: p.sub.name, field: f.label, source: f.source });
  }
  return out;
}

// ───── the relations a set of plans needs ─────

export interface RelationSpec {
  key: string;
  kind: 'parent' | 'rel' | 'dep';
  /** The table the links are written FROM (a table key: the board id, or `sub:<board id>` for a subitem database). */
  srcTable: string;
  dstTable: string;
  nameA: string;
  nameB: string;
  cardinality: 'one_to_many' | 'many_to_many';
  label: string;
  /** The columns whose links feed it: `flip` means the column sits on the destination side, so its links are turned round. */
  columns: Array<{ board: string; columnId: string; flip: boolean }>;
}

export const subTable = (boardId: string) => `sub:${boardId}`;

const nameCap = (s: string) => s.slice(0, 100);

/**
 * The relations the plans need, and nothing else. A connect-boards column on board X pointing at board Y, with ONE column on Y pointing back
 * at X (and no other between the pair), is the two sides of ONE relation: monday keeps the two columns in step, so they are one relation here
 * and the links of both are written to it. Any other connect-boards column is a relation of its own (named for its column), and a dependency
 * column is a relation between a board and itself.
 */
export function relationSpecsOf(plans: BoardPlan[]): RelationSpec[] {
  const names = new Map(plans.map((p) => [p.info.id, p.info.name]));
  const specs: RelationSpec[] = [];
  const rels: Array<{ board: string; col: RelationColumn }> = [];
  for (const p of plans) {
    if (p.sub) specs.push({ key: `parent:${p.info.id}`, kind: 'parent', srcTable: subTable(p.info.id), dstTable: p.info.id, nameA: 'Parent item', nameB: 'Subitems', cardinality: 'one_to_many', label: `Parent item / Subitems of "${p.info.name}"`, columns: [] });
    for (const f of p.fields) if (f.how === 'relation' && f.relation) rels.push({ board: p.info.id, col: f.relation });
  }
  const used = new Set<string>();
  const id = (r: { board: string; col: RelationColumn }) => `${r.board}:${r.col.columnId}`;
  const betweenCount = (x: string, y: string) => rels.filter((r) => r.col.kind === 'board_relation' && r.board === x && r.col.targets.includes(y)).length;
  for (const a of rels) {
    if (used.has(id(a))) continue;
    if (a.col.kind === 'dependency') {
      used.add(id(a));
      specs.push({ key: `dep:${a.board}:${a.col.columnId}`, kind: 'dep', srcTable: a.board, dstTable: a.board, nameA: nameCap(a.col.title), nameB: nameCap(`${a.col.title} (reverse)`), cardinality: 'many_to_many', label: `Dependency column "${a.col.title}" of "${names.get(a.board)}"`, columns: [{ board: a.board, columnId: a.col.columnId, flip: false }] });
      continue;
    }
    const [target] = a.col.targets;
    // The pair: exactly one column each way between two different boards.
    if (a.col.targets.length === 1 && target !== a.board && betweenCount(a.board, target!) === 1 && betweenCount(target!, a.board) === 1) {
      const b = rels.find((r) => r.col.kind === 'board_relation' && r.board === target && r.col.targets.length === 1 && r.col.targets[0] === a.board);
      if (b && !used.has(id(b))) {
        used.add(id(a));
        used.add(id(b));
        const [first, second, flip] = a.board < b.board ? [a, b, false] : [b, a, true];
        void flip;
        specs.push({
          key: `pair:${first.board}:${first.col.columnId}|${second.board}:${second.col.columnId}`, kind: 'rel', srcTable: first.board, dstTable: second.board,
          nameA: nameCap(first.col.title), nameB: nameCap(second.col.title), cardinality: 'many_to_many',
          label: `"${first.col.title}" of "${names.get(first.board)}" and "${second.col.title}" of "${names.get(second.board)}" (one relation, both columns)`,
          columns: [{ board: first.board, columnId: first.col.columnId, flip: false }, { board: second.board, columnId: second.col.columnId, flip: true }],
        });
        continue;
      }
    }
    used.add(id(a));
    for (const t of a.col.targets) {
      const same = t === a.board;
      specs.push({
        key: `rel:${a.board}:${a.col.columnId}:${t}`, kind: 'rel', srcTable: a.board, dstTable: t,
        nameA: nameCap(a.col.title), nameB: nameCap(same ? `${a.col.title} (reverse)` : `${a.col.title} (from ${names.get(a.board) ?? 'board'})`), cardinality: 'many_to_many',
        label: `Connect-boards column "${a.col.title}" from "${names.get(a.board)}" to "${names.get(t) ?? t}"`, columns: [{ board: a.board, columnId: a.col.columnId, flip: false }],
      });
    }
  }
  return specs;
}

type RelationColumn = NonNullable<FieldPlan['relation']>;
