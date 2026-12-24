/**
 * Ticket #1505 - the shapes of Asana's public API (1.0) that the importer reads. WRITTEN FROM THE PUBLISHED DOCUMENTATION
 * (developers.asana.com), NOT recorded from a live workspace: the fixtures under test/fixtures/asana are of the same origin until someone
 * records real answers (test/fixtures/asana/README.md lists what is most likely to differ). Every shape is loose on purpose: Asana adds
 * fields and custom-field types without a version bump, and the importer must degrade on an unknown one (report it), not fail on it.
 */
export interface AsWorkspace {
  gid: string;
  name: string;
  is_organization: boolean;
}

export interface AsTeam {
  gid: string;
  name: string;
}

export interface AsProjectRef {
  gid: string;
  name: string;
  /** The team name, when the project is in one (organizations only). */
  team?: { gid: string; name: string } | null;
}

export interface AsSection {
  gid: string;
  name: string;
}

export interface AsCustomFieldDef {
  gid: string;
  name: string;
  /** text | number | enum | multi_enum | date | people | reference, and whatever Asana adds. */
  resource_subtype: string;
  description?: string;
  precision?: number;
  format?: string;
  currency_code?: string;
  is_formula_field?: boolean;
  id_prefix?: string | null;
  enum_options: Array<{ gid: string; name: string; enabled: boolean; color: string | null }>;
}

export interface AsProject {
  gid: string;
  name: string;
  notes: string;
  color: string | null;
  start_on: string | null;
  due_on: string | null;
  owner: { name?: string; email?: string } | null;
  team: { gid: string; name: string } | null;
  workspace: { gid: string; name: string } | null;
  custom_fields: AsCustomFieldDef[];
}

export interface AsPerson {
  gid?: string;
  name?: string;
  email?: string;
}

/** A task as the importer reads it: the documented fields only, everything else absent. */
export interface AsTask {
  gid: string;
  name: string;
  [key: string]: unknown;
}

export interface AsStory {
  gid: string;
  text: string;
  created_by: AsPerson | null;
  created_at: string | null;
}

export interface AsAttachment {
  gid: string;
  name: string;
  resource_subtype: string;
  /** Only for `asana`-hosted files; a short-lived address that is fetched at once and never stored. */
  download_url: string | null;
  size: number | null;
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
