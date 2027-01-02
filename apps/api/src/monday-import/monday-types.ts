/**
 * Ticket #1506 - the shapes of monday.com's public GraphQL API (https://developer.monday.com/api-reference) that the importer reads: the boards
 * of an account, a board's groups and columns, a page of items (with their subitems), and the updates (comments) of items. WRITTEN FROM THE
 * PUBLISHED DOCUMENTATION, NOT RECORDED FROM A LIVE ACCOUNT: the fake in test/helpers/monday-fake.ts is of the same origin until someone runs
 * the shared recorder (test/fixtures/monday/README.md says which answers are most likely to differ). Every shape is loose on purpose: monday
 * adds column types and fields between API versions, and the importer must report an unknown one, not fail on it.
 */
export interface MdWorkspaceRef {
  /** `main` for the account's main workspace, which monday prints as a null workspace. */
  id: string;
  name: string;
}

export interface MdGroup {
  id: string;
  title: string;
  /** monday prints a hex colour. */
  color?: string;
}

export interface MdColumn {
  id: string;
  title: string;
  /** `status`, `people`, `board_relation`, ...: monday's own column type id. */
  type: string;
  /** The column's settings as the JSON text monday sends (`settings_str`): status labels, dropdown labels, the boards a relation points at. */
  settings: Record<string, unknown>;
  archived: boolean;
}

export interface MdBoard {
  id: string;
  name: string;
  /** monday's board kind: `board`, `sub_items_board` or `document`. Only `board` is imported. */
  type?: string;
  workspace: MdWorkspaceRef;
  /** monday's own count of the board's items. null when it did not say (it is never guessed as 0). */
  items_count: number | null;
  groups: MdGroup[];
  columns: MdColumn[];
}

/** One cell of an item. `value` is monday's JSON `value` parsed (null when empty or not JSON); `text` is monday's own plain-text rendering. */
export interface MdCell {
  id: string;
  type: string;
  text: string | null;
  value: unknown;
  /** From `... on BoardRelationValue / DependencyValue { linked_item_ids }`. */
  linked_item_ids?: string[];
  /** From `... on FormulaValue / MirrorValue { display_value }`. */
  display_value?: string | null;
}

export interface MdAsset {
  id: string;
  name: string;
  /** Valid for one hour from the moment monday issues it; never stored, never logged. */
  public_url: string | null;
  file_extension?: string | null;
  file_size?: number | null;
}

export interface MdItem {
  id: string;
  name: string;
  created_at: string | null;
  updated_at: string | null;
  group: { id: string; title: string } | null;
  cells: MdCell[];
  assets: MdAsset[];
  subitems: MdItem[];
}

export interface MdUser {
  id: string;
  name: string;
  email: string | null;
}

export interface MdReply {
  id: string;
  text: string;
  created_at: string | null;
  creator: MdUser | null;
}

export interface MdUpdate extends MdReply {
  replies: MdReply[];
  assets: MdAsset[];
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
