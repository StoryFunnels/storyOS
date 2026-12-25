/**
 * Ticket #258 - the shapes of Notion's public REST API that the importer reads (developers.notion.com/reference: "Search", "Retrieve a
 * database", "Query a database", "Retrieve a page", "Retrieve a page property item", "Retrieve block children", and the property, property
 * value, block and rich text objects), version 2022-06-28. WRITTEN FROM THE PUBLISHED DOCUMENTATION, not recorded from a live workspace: the
 * fixtures under test/fixtures/notion are of the same origin until someone runs the recording script (test/fixtures/notion/README.md).
 * Everything the importer does not read is absent here. Everything is kept loose on purpose: Notion adds block and property types without a
 * version bump, and the importer must report an unknown one, not fail on it.
 */
export type Json = Record<string, unknown>;

export const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface NtDatabase {
  id: string;
  title: string;
  /** property name -> its schema; every schema carries `id`, `name`, `type` and a key named for the type. */
  properties: Record<string, NtPropertySchema>;
  archived: boolean;
  /** The parent as Notion states it: `workspace`, `page_id`, `block_id`, `database_id`. */
  parent: { type: string; id: string | null };
  url?: string;
}

export interface NtPropertySchema {
  id: string;
  name: string;
  type: string;
  /** The type-named object: `select: { options: [...] }`, `relation: { database_id, type, dual_property }`, `rollup: { function, ... }`. */
  config: Json;
}

export interface NtPage {
  id: string;
  title: string;
  /** True when Notion sent NO title (`title` then reads 'Untitled'): a report line names such a page by its id (ticket #1564). */
  untitled?: true;
  created_time?: string;
  last_edited_time?: string;
  archived: boolean;
  parent: { type: string; id: string | null };
  /** property name -> its value object (`{ id, type, <type>: ... }`). */
  properties: Record<string, Json>;
  url?: string;
}

export interface NtBlock {
  id: string;
  type: string;
  has_children: boolean;
  archived?: boolean;
  last_edited_time?: string;
  /** The type-named object: `paragraph: { rich_text, color }`, `image: { type, file|external, caption }`. */
  data: Json;
  /** Filled by the walk: the block's children, in order (not for `child_page` / `child_database`, which are pages and databases, not content). */
  children: NtBlock[];
}

export interface NtRichText {
  plain_text: string;
  href: string | null;
  type: string;
  annotations: { bold?: boolean; italic?: boolean; strikethrough?: boolean; underline?: boolean; code?: boolean; color?: string };
  /** `text.link.url`, `mention.*`, `equation.expression`, kept raw. */
  raw: Json;
}

export interface NtSearchHit {
  object: 'page' | 'database';
  id: string;
  title: string;
  parent: { type: string; id: string | null };
  archived: boolean;
}
