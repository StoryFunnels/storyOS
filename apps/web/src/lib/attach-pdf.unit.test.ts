import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { actionSchema } from '@storyos/schemas';
import {
  attachPdfLoopWarning,
  attachPdfMissing,
  defaultAttachPdf,
  usesAttachPdf,
  IF_EXISTS_OPTIONS,
  type AttachPdfAction,
} from './attach-pdf';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const UUID = '3f743dcd-d5ca-47c0-a676-72f40934119b';

describe('the Attach a PDF action matches the contract the API accepts (ticket #1349 / #877)', () => {
  it('a finished action of each source parses with the real schema', () => {
    const rec: AttachPdfAction = { ...defaultAttachPdf(), target_field_id: UUID };
    expect(actionSchema.safeParse(rec).success).toBe(true);
    const linked: AttachPdfAction = { ...rec, source: { kind: 'linked_record', relation_field_id: UUID }, filename_template: '{Name} · {date}', if_exists: 'replace' };
    expect(actionSchema.safeParse(linked).success).toBe(true);
  });

  it('an unfinished one is what the schema refuses, and the editor names what is missing', () => {
    expect(actionSchema.safeParse(defaultAttachPdf()).success).toBe(false); // no target yet
    expect(attachPdfMissing(defaultAttachPdf())).toEqual(['Choose the Files field to attach the PDF to.']);
    const noRel: AttachPdfAction = { ...defaultAttachPdf(), source: { kind: 'linked_record', relation_field_id: '' }, target_field_id: UUID };
    expect(attachPdfMissing(noRel)).toEqual(['Choose which relation holds the record to make the PDF of.']);
    expect(attachPdfMissing({ ...noRel, source: { kind: 'record' } })).toEqual([]);
  });

  it('offers exactly the three if-exists choices the API has, skip first (its default)', () => {
    expect(IF_EXISTS_OPTIONS.map((o) => o.value)).toEqual(['skip', 'replace', 'add']);
    expect(defaultAttachPdf().if_exists).toBe('skip');
  });
});

describe('the loop warning (attaching is itself a record update)', () => {
  it('fires only for "any field" + add', () => {
    expect(attachPdfLoopWarning({ anyField: true, ifExists: 'add' })).toContain('any field change');
  });
  it('keeps quiet for everything else — a rule on one field, skip, replace, or a button', () => {
    expect(attachPdfLoopWarning({ anyField: false, ifExists: 'add' })).toBeNull();
    expect(attachPdfLoopWarning({ anyField: true, ifExists: 'skip' })).toBeNull();
    expect(attachPdfLoopWarning({ anyField: true, ifExists: 'replace' })).toBeNull();
    expect(attachPdfLoopWarning({ anyField: true, ifExists: undefined })).toBeNull();
  });
  it('usesAttachPdf finds the action among others', () => {
    expect(usesAttachPdf([{ type: 'send_email' }, { type: 'attach_pdf' }])).toBe(true);
    expect(usesAttachPdf([{ type: 'send_email' }])).toBe(false);
  });
});

describe('wiring', () => {
  const editor = read('../components/table-view/button-actions-editor.tsx');
  const panel = read('../components/automations-panel.tsx');

  it('"Attach a PDF" is offered in the action picker and built by defaultActionFor', () => {
    expect(editor).toContain("{ value: 'attach_pdf', label: 'Attach a PDF' }");
    expect(editor).toContain("if (type === 'attach_pdf') return defaultAttachPdf();");
    expect(editor).toContain('<AttachPdfEditor');
  });

  it('the canvas names the action the same way', () => {
    expect(read('../components/automations/flow-diagram-model.ts')).toContain("attach_pdf: 'Attach a PDF'");
  });

  it('a run row shows the run error whole, as the API wrote it — never cut to 80 characters, never rebuilt', () => {
    expect(panel).toContain('data-testid="run-error"');
    expect(panel).not.toMatch(/run\.error\.slice/);
    expect(read('../components/automations/attach-pdf-editor.tsx')).not.toMatch(/No PDF was made/);
    expect(read('./attach-pdf.ts').replace(/\/\*\*[\s\S]*?\*\//g, '')).not.toMatch(/No PDF was made/);
  });

  it('turning a rule on that the API refuses shows the API\'s sentence', () => {
    expect(panel).toMatch(/onError: \(e\) => toast\.error\(apiErrorMessage\(e, 'Could not change the rule'\)\)/);
  });

  it('a NEW rule holding the action is created switched off when there is no renderer; an edit sends no `enabled`', () => {
    expect(panel).toContain('const createOff = !rule && usesAttachPdf(actions) && pdfStatus.isSuccess && !pdfStatus.data.available;');
    expect(panel).toContain('...(createOff ? { enabled: false } : {})');
  });

  it('the editor says whose access makes the PDF, and gates on the same /capabilities query as Export to PDF', () => {
    const ed = read('../components/automations/attach-pdf-editor.tsx');
    expect(ed).toContain('ATTACH_PDF_ACCESS_COPY');
    expect(ed).toContain("queryKey: ['capabilities']");
    expect(read('./attach-pdf.ts')).toContain('the person who created this rule, not whoever turned it on');
  });

  it('targets are Files fields only and the linked source is relation fields only', () => {
    const ed = read('../components/automations/attach-pdf-editor.tsx');
    expect(ed).toContain("f.type === 'attachment'");
    expect(ed).toContain("f.type === 'relation'");
  });
});
