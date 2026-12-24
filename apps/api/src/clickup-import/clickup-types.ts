/**
 * Ticket #1504 - the shapes of ClickUp's public API (v2) that the importer reads: the hierarchy (Workspace > Space > Folder > List), a list's
 * statuses and custom fields, a page of tasks, and a task's comments. WRITTEN FROM THE PUBLISHED DOCUMENTATION (developer.clickup.com), NOT
 * recorded from a live workspace: the fixtures under test/fixtures/clickup are of the same origin until someone runs the recording script
 * (test/fixtures/clickup/README.md). Everything the importer does not read is simply absent, and every shape is loose on purpose: ClickUp adds
 * fields and custom-field types without a version bump, and the importer must degrade on an unknown one (report it), not fail on it.
 */
export interface CuTeam {
  id: string;
  name: string;
}

export interface CuSpace {
  id: string;
  name: string;
}

export interface CuStatus {
  status: string;
  /** open | custom | done | closed (ClickUp's own type: what the status MEANS, whatever its name). */
  type: string;
  orderindex: number;
  color?: string;
}

export interface CuList {
  id: string;
  name: string;
  /** ClickUp's own count of the list's tasks. null when ClickUp did not say (it is never guessed as 0). */
  task_count: number | null;
  statuses: CuStatus[];
  /** Set on a list read on its own (`GET /list/{id}`): where it lives. A folderless list's folder is ClickUp's hidden one (`hidden: true`). */
  space?: { id: string; name?: string };
  folder?: { id: string; name?: string; hidden?: boolean };
}

export interface CuFolder {
  id: string;
  name: string;
  lists: CuList[];
}

export interface CuFieldDef {
  id: string;
  name: string;
  type: string;
  type_config: Record<string, unknown>;
}

export interface CuPerson {
  id?: string | number;
  username?: string;
  email?: string;
}

export interface CuTask {
  id: string;
  name: string;
  [key: string]: unknown;
}

export interface CuComment {
  id: string;
  text: string;
  user: CuPerson | null;
  /** Unix milliseconds, as ClickUp prints it. */
  date: string | null;
}

/** A plain record shape. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
