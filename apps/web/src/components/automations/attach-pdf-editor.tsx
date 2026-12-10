'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Segmented } from '@/components/ui/segmented';
import { unavailableReason, type PdfExportStatus } from '@/lib/pdf-export';
import {
  ATTACH_PDF_ACCESS_COPY,
  DEFAULT_FILENAME_TEMPLATE,
  FILENAME_TEMPLATE_MAX,
  IF_EXISTS_OPTIONS,
  attachPdfLoopWarning,
  attachPdfMissing,
  type AttachPdfAction,
  type AttachPdfIfExists,
} from '@/lib/attach-pdf';

interface FieldLite {
  id: string;
  displayName: string;
  type: string;
  isSystem?: boolean;
}

/** `/capabilities` → pdf_export, the same query (and key) the document's Export to PDF control asks. */
export function usePdfExportStatus() {
  return useQuery({
    queryKey: ['capabilities'],
    queryFn: async (): Promise<PdfExportStatus> => {
      const { data, error } = await api.GET('/api/v1/capabilities');
      if (error || !data) throw error ?? new Error('no capabilities');
      return (data as { pdf_export: PdfExportStatus }).pdf_export;
    },
    staleTime: 20_000,
  });
}

/**
 * The "Attach a PDF" action: make a PDF of this record (or the one record it links to) and attach it to a Files field.
 * Sources are exactly the two the ruling allows; there is no document picker and no template source.
 */
export function AttachPdfEditor({
  fields,
  action,
  onChange,
  anyFieldTrigger,
}: {
  fields: FieldLite[];
  action: AttachPdfAction;
  onChange: (next: AttachPdfAction) => void;
  /** The rule's trigger is "a record is updated" with no field chosen. Absent for a button. */
  anyFieldTrigger?: boolean;
}) {
  const caps = usePdfExportStatus();
  const files = fields.filter((f) => f.type === 'attachment' && !f.isSystem);
  const relations = fields.filter((f) => f.type === 'relation' && !f.isSystem);
  const missing = attachPdfMissing(action);
  const loop = attachPdfLoopWarning({ anyField: Boolean(anyFieldTrigger), ifExists: action.if_exists });
  const unavailable = caps.isSuccess && !caps.data.available;
  const noFilesField = files.length === 0;

  return (
    <div className="flex flex-col gap-1.5">
      {unavailable && (
        <p role="status" data-testid="attach-pdf-unavailable" className="flex gap-2 text-label text-warning-text">
          <span aria-hidden className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-warning" />
          <span>
            {unavailableReason(caps.data)} You can save this rule switched off; it cannot be turned on until PDF export works.
          </span>
        </p>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-label text-muted">Make a PDF of</span>
        <Segmented
          label="Source of the PDF"
          options={[
            { value: 'record', label: 'this record' },
            { value: 'linked_record', label: 'the linked record' },
          ]}
          value={action.source.kind}
          onChange={(kind) =>
            onChange({ ...action, source: kind === 'record' ? { kind: 'record' } : { kind: 'linked_record', relation_field_id: relations[0]?.id ?? '' } })
          }
        />
      </div>

      {action.source.kind === 'linked_record' && (
        <div className="flex flex-col gap-1">
          <Select
            size="sm"
            aria-label="Relation that holds the record"
            value={action.source.relation_field_id}
            onChange={(e) => onChange({ ...action, source: { kind: 'linked_record', relation_field_id: e.target.value } })}
          >
            <option value="">Choose the relation…</option>
            {relations.map((f) => (
              <option key={f.id} value={f.id}>
                {f.displayName}
              </option>
            ))}
          </Select>
          <p className="text-label text-muted">It must hold exactly one record. With none, or with several, the run stops and says so; nothing is chosen for you.</p>
        </div>
      )}

      <div className="flex flex-col gap-1">
        <Select
          size="sm"
          aria-label="Files field to attach it to"
          value={action.target_field_id}
          onChange={(e) => onChange({ ...action, target_field_id: e.target.value })}
        >
          <option value="">{noFilesField ? 'No Files field on this database' : 'Attach it to which Files field…'}</option>
          {files.map((f) => (
            <option key={f.id} value={f.id}>
              {f.displayName}
            </option>
          ))}
        </Select>
        {noFilesField && <p className="text-label text-muted">Add a Files field to this database first; the PDF has to go somewhere.</p>}
      </div>

      <Input
        aria-label="File name"
        maxLength={FILENAME_TEMPLATE_MAX}
        placeholder={`File name, e.g. ${DEFAULT_FILENAME_TEMPLATE}`}
        title="Use {Field} tokens and {date}. Empty means the default."
        value={action.filename_template ?? ''}
        onChange={(e) => onChange({ ...action, filename_template: e.target.value || undefined })}
      />

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-label text-muted">If a file with that name is already there</span>
        <Segmented
          label="If a file with that name is already there"
          options={IF_EXISTS_OPTIONS}
          value={action.if_exists ?? 'skip'}
          onChange={(v: AttachPdfIfExists) => onChange({ ...action, if_exists: v })}
        />
      </div>

      {loop && (
        <p role="status" data-testid="attach-pdf-loop" className="flex gap-2 text-label text-warning-text">
          <span aria-hidden className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-warning" />
          <span>{loop}</span>
        </p>
      )}
      {missing.map((m) => (
        <p key={m} className="text-label text-muted">
          {m}
        </p>
      ))}
      <p className="text-label text-muted">{ATTACH_PDF_ACCESS_COPY}</p>
    </div>
  );
}
