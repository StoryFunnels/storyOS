/**
 * Ticket #548 - the shapes of Airtable's public Web API that the importer reads (documented at airtable.com/developers/web/api: "List bases",
 * "Get base schema", "List records", and the field model). WRITTEN FROM THE PUBLISHED DOCUMENTATION, not recorded from a live base: the
 * fixtures under test/fixtures/airtable are of the same origin until someone runs the recording script (test/fixtures/airtable/README.md).
 * Every property the importer does not read is simply absent here, and `options` stays loose on purpose: Airtable adds field types and
 * option keys without a version bump, and the importer must degrade on an unknown one (report it) instead of failing on it.
 */
export interface AtBase {
  id: string;
  name: string;
  permissionLevel?: string;
}

export interface AtField {
  id: string;
  name: string;
  type: string;
  description?: string;
  options?: Record<string, unknown>;
}

export interface AtTable {
  id: string;
  name: string;
  primaryFieldId: string;
  fields: AtField[];
}

export interface AtRecord {
  id: string;
  createdTime?: string;
  fields: Record<string, unknown>;
}

export interface AtAttachment {
  id: string;
  url: string;
  filename: string;
  size?: number;
  type?: string;
}

export interface AtCollaborator {
  id?: string;
  email?: string;
  name?: string;
}

/** A plain record shape: Airtable prints a number the cell does not hold as absent, never as null. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
