import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DOC_NOT_FOUND_HINT, docHref } from './doc-link';

vi.mock('next/navigation', () => ({ useParams: () => ({ ws: 'w1' }) }));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('ticket #1482 — a document link and its 404', () => {
  it('builds the same route the sidebar links to', () => {
    expect(docHref('w1', 'd1')).toBe('/w/w1/doc/d1');
  });

  it('the 404 hint suggests asking the sender and never confirms the document exists', async () => {
    expect(DOC_NOT_FOUND_HINT).toMatch(/ask them/i);
    expect(DOC_NOT_FOUND_HINT).not.toMatch(/private|exists|only you|owner/i);
    const { QuillNotFound } = await import('@/components/quill/not-found-view');
    const withHint = renderToStaticMarkup(createElement(QuillNotFound, { hint: DOC_NOT_FOUND_HINT }));
    expect(withHint).toContain('data-testid="not-found-hint"');
    expect(withHint).toContain('ask them to check');
    // Every other page keeps the 404 exactly as it was.
    const plain = renderToStaticMarkup(createElement(QuillNotFound));
    expect(plain).not.toContain('not-found-hint');
    expect(plain).toContain('This page doesn’t exist');
  });

  it('the gate hands the hint to the 404, and only the document page asks for it', () => {
    expect(src('../components/quill/entity-gate.tsx')).toMatch(/QuillNotFound hint=\{notFoundHint\}/);
    expect(src('../app/w/[ws]/doc/[doc]/page.tsx')).toMatch(/entityGateView\(state, \(\) => void query\.refetch\(\), DOC_NOT_FOUND_HINT\)/);
  });

  it('every place a document link can be copied from is wired to the private-aware path', () => {
    // Personal row → the dialog; document page → the button that decides; shared row → a plain copy.
    expect(src('../components/personal-section.tsx')).toMatch(/PrivateDocLinkDialog/);
    expect(src('../app/w/[ws]/doc/[doc]/page.tsx')).toMatch(/DocCopyLinkButton/);
    expect(src('../components/sidebar.tsx')).toMatch(/label: 'Copy link'/);
  });

  it('the move offered carries the one-way wording of ticket #768 verbatim', () => {
    expect(src('../components/doc-private-link-dialog.tsx')).toContain(
      'This will be visible to the workspace — you can copy it back later, but it won’t stay in sync.',
    );
  });
});
