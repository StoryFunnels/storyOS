/**
 * Ticket #1490 - the shapes of Trello's public REST API (version 1) that the importer reads. WRITTEN FROM THE PUBLISHED DOCUMENTATION
 * (developer.atlassian.com/cloud/trello), NOT recorded from a live account: the fake in test/helpers/trello-fake.ts and the notes in
 * test/fixtures/trello/README.md are of the same origin until someone records real answers. Every shape is loose on purpose: Trello adds
 * fields and custom field types without notice, and the importer degrades on an unknown one (reports it) instead of failing on it.
 */
export interface TrBoardRef {
  id: string;
  name: string;
  closed: boolean;
  orgId: string | null;
}

export interface TrOrganization {
  id: string;
  name: string;
}

export interface TrBoard {
  id: string;
  name: string;
  desc: string;
  closed: boolean;
  url: string | null;
  orgId: string | null;
  orgName: string | null;
}

export interface TrList {
  id: string;
  name: string;
  closed: boolean;
  pos: number;
}

export interface TrLabel {
  id: string;
  name: string;
  color: string | null;
}

export interface TrMember {
  id: string;
  fullName: string;
  username: string | null;
  /** Trello shows an email only when the token has the account scope AND the person allows it; mostly absent. */
  email: string | null;
}

export interface TrCustomFieldDef {
  id: string;
  name: string;
  /** text | number | date | checkbox | list, and whatever Trello adds. */
  type: string;
  options: Array<{ id: string; text: string; color: string | null }>;
}

/** A card as the importer reads it: the documented fields only, everything else absent. */
export interface TrCard {
  id: string;
  name: string;
  [key: string]: unknown;
}

export interface TrChecklist {
  id: string;
  name: string;
  items: Array<{ id: string; name: string; done: boolean }>;
}

export interface TrAttachment {
  id: string;
  name: string;
  url: string;
  isUpload: boolean;
  bytes: number | null;
}

export interface TrComment {
  id: string;
  date: string | null;
  text: string;
  cardId: string;
  cardShortLink: string | null;
  authorName: string;
  authorEmail: string | null;
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
