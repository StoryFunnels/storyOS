import { copyMarkdownText } from '@/components/entity/markdown-actions';

/**
 * Ticket #1482 — the link to a standalone document.
 *
 * A document in a PERSONAL space is private from admins too, so its link opens as "This page doesn't exist" for everyone else
 * (the 404 is deliberate: it must not reveal that a private document exists). That makes the sender's side the only place that
 * can help, which is why copying such a link says so and offers to move the document (see `PrivateDocLinkDialog`).
 */
export function docHref(ws: string, doc: string): string {
  return `/w/${ws}/doc/${doc}`;
}

/** Put the document's full URL on the clipboard. Resolves true when it landed (copyMarkdownText toasts its own failure). */
export async function copyDocLink(ws: string, doc: string): Promise<boolean> {
  return copyMarkdownText(`${window.location.origin}${docHref(ws, doc)}`);
}

/** What the reader's 404 for a document says: it suggests the way forward without confirming the document exists. */
export const DOC_NOT_FOUND_HINT = 'If someone sent you this link, ask them to check that it’s shared with you.';
