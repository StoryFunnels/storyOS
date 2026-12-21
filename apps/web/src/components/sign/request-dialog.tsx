'use client';

import { useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import type { CreateSignRequestInput, SignField } from '@storyos/schemas';
import { SIGN_MAX_SIGNERS } from '@storyos/schemas';
import { Avatar } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Segmented } from '@/components/ui/segmented';
import { Switch } from '@/components/ui/switch';
import { useRecordAttachments } from '@/components/entity/panels';
import { useSession } from '@/lib/auth-client';
import { useCreateSignRequest } from '@/lib/sign-requests-api';
import { cn } from '@/lib/utils';
import { fieldChipLabel, orderSentence } from './model';

type Fixed = 'signature' | 'date' | 'agree';
interface Row {
  key: number;
  name: string;
  email: string;
  fixed: Record<Fixed, boolean>;
  /** Extra text fields, by label. "Job title" is the one the mock offers by name; any other label is the sender's own. */
  texts: string[];
}
const newRow = (key: number, name = '', email = ''): Row => ({ key, name, email, fixed: { signature: true, date: true, agree: true }, texts: [] });
const FIXED_CHIPS: { id: Fixed; label: string; glyph: string }[] = [
  { id: 'signature', label: 'Signature', glyph: '✍' },
  { id: 'date', label: 'Date', glyph: '📆' },
  { id: 'agree', label: 'I agree', glyph: '☑' },
];
const MAX_TEXTS = 5;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The fields the API wants for one row. A signer needs a signature or an agree box or signing means nothing (the API says so too). */
export function rowFields(r: Pick<Row, 'fixed' | 'texts'>): SignField[] {
  const out: SignField[] = [];
  if (r.fixed.signature) out.push({ type: 'signature' });
  if (r.fixed.date) out.push({ type: 'date', mode: 'auto' });
  if (r.fixed.agree) out.push({ type: 'agree' });
  for (const label of r.texts) out.push({ type: 'text', label, required: true });
  return out;
}

/** What is wrong with the form, in the words under the field it belongs to. Empty = it can go. */
export function requestProblems(rows: Pick<Row, 'name' | 'email' | 'fixed' | 'texts'>[], due: string, today: string): string[] {
  const out: string[] = [];
  if (rows.length === 0) out.push('Add at least one signer.');
  const seen = new Set<string>();
  rows.forEach((r, i) => {
    const n = `Signer ${i + 1}`;
    if (!r.name.trim()) out.push(`${n} needs a name.`);
    if (!EMAIL.test(r.email.trim())) out.push(`${n} needs a valid email.`);
    const e = r.email.trim().toLowerCase();
    if (e && seen.has(e)) out.push(`${r.email.trim()} is on the list twice.`);
    seen.add(e);
    if (!r.fixed.signature && !r.fixed.agree) out.push(`${r.name.trim() || n} needs a signature or an “I agree” box.`);
  });
  if (due && due < today) out.push('The due date has already passed.');
  return out;
}

/**
 * Ticket #1440, mock 1: "Request signatures" from a record. What they sign (this record's text, or a PDF attached to it), who signs and
 * what each one fills in, whether they go in order, a due day. "Preview what they see" lays out what each signer will be shown before
 * anything is sent; nothing is created until "Send for signature".
 */
export function RequestSignaturesDialog({ ws, db, rec, recTitle, open, onOpenChange }: { ws: string; db: string; rec: string; recTitle: string | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const session = useSession();
  const me = session.data?.user as { id: string; name: string; email: string } | undefined;
  const attachments = useRecordAttachments(ws, db, rec, open);
  const pdfs = useMemo(() => (attachments.data ?? []).filter((a) => a.mime === 'application/pdf'), [attachments.data]);
  const create = useCreateSignRequest(ws, db, rec);
  const named = recTitle?.trim() || null;
  const shownTitle = named ?? 'this record';

  const [kind, setKind] = useState<'record' | 'attachment'>('record');
  const [pdfId, setPdfId] = useState('');
  const [rows, setRows] = useState<Row[]>(() => [newRow(1)]);
  const [inOrder, setInOrder] = useState(true);
  const [due, setDue] = useState('');
  const [preview, setPreview] = useState(false);
  const [adding, setAdding] = useState<number | null>(null);
  const [fieldLabel, setFieldLabel] = useState('');
  const [tried, setTried] = useState(false);
  const nextKey = rows.reduce((m, r) => Math.max(m, r.key), 0) + 1;

  const effectivePdf = pdfId || pdfs[0]?.id || '';
  const today = new Date().toISOString().slice(0, 10);
  const problems = requestProblems(rows, due, today).concat(kind === 'attachment' && !effectivePdf ? ['Attach a PDF to this record first, or sign the record’s text.'] : []);
  const set = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const toggle = (key: number, f: Fixed) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, fixed: { ...r.fixed, [f]: !r.fixed[f] } } : r)));
  const youIn = !!me && rows.some((r) => r.email.trim().toLowerCase() === me.email.toLowerCase());
  const names = rows.map((r) => (me && r.email.trim().toLowerCase() === me.email.toLowerCase() ? 'you' : r.name.trim().split(' ')[0] || 'Signer'));

  async function send() {
    setTried(true);
    if (problems.length > 0) return;
    const body: CreateSignRequestInput = {
      // Signers see the record's own name (the mock's "NDA · Harbor Bakery"), not the PDF's file name.
      ...(named ? { title: named.slice(0, 200) } : {}),
      terms: kind === 'record' ? { kind: 'record' } : { kind: 'attachment', attachment_id: effectivePdf },
      signers: rows.map((r) => ({ name: r.name.trim(), email: r.email.trim(), fields: rowFields(r) })),
      in_order: inOrder,
      ...(due ? { due_date: due } : {}),
      send: true,
    };
    try {
      await create.mutateAsync(body);
      toast.success(rows.length === 1 ? 'Sent for signature' : `Sent for signature to ${rows.length} people`);
      onOpenChange(false);
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Request signatures"
        titleClassName="mb-0.5 px-5 pt-5"
        className="flex max-h-[calc(100dvh-2rem)] max-w-[34rem] flex-col p-0 max-sm:bottom-0 max-sm:top-auto max-sm:max-w-none max-sm:translate-y-0 max-sm:rounded-b-none"
      >
        <div className="px-5 pb-1">
          <p className="text-body text-muted">Signers get a personal link by email. No account needed.</p>
          <DialogClose aria-label="Close" className="absolute right-4 top-4 rounded p-1 text-muted hover:bg-hover hover:text-ink"><X className="h-4 w-4" /></DialogClose>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4">
          {preview ? (
            <Preview rows={rows} kind={kind} recTitle={shownTitle} pdf={pdfs.find((p) => p.id === effectivePdf)?.filename ?? null} due={due} />
          ) : (
            <>
              <p className="mb-1.5 mt-3 text-label font-semibold text-ink">What they sign</p>
              <Segmented<'record' | 'attachment'> label="What they sign" value={kind} onChange={setKind} options={[{ value: 'record', label: 'This record’s text' }, { value: 'attachment', label: 'Attached PDF' }]} />
              {kind === 'attachment' && (
                pdfs.length > 0 ? (
                  <select aria-label="PDF to sign" value={effectivePdf} onChange={(e) => setPdfId(e.target.value)} className="mt-2 h-9 w-full rounded-[var(--radius-control)] border border-border-default bg-card px-3 text-body text-ink outline-none focus:border-border-strong">
                    {pdfs.map((p) => <option key={p.id} value={p.id}>{p.filename}</option>)}
                  </select>
                ) : (
                  <p className="mt-2 text-label text-muted">{attachments.isPending ? 'Looking for PDFs…' : 'No PDF is attached to this record yet. Attach one, or sign the record’s text.'}</p>
                )
              )}

              <div className="mb-1.5 mt-5 flex items-center justify-between">
                <p className="text-label font-semibold text-ink">Signers</p>
                <label className="flex items-center gap-2 text-label text-muted">In order <Switch aria-label="Signers sign in order" checked={inOrder} onCheckedChange={setInOrder} /></label>
              </div>
              <ol className="overflow-hidden rounded-[var(--radius-card)] border border-border-default">
                {rows.map((r, i) => (
                  <li key={r.key} className="flex gap-3 border-b border-border-default p-3 last:border-b-0">
                    <span className="mt-2 w-3 shrink-0 text-label text-muted">{i + 1}</span>
                    {r.name.trim()
                      ? <Avatar userId={r.email || `new-${r.key}`} name={r.name} size={32} className="mt-0.5" />
                      : <span aria-hidden className="mt-0.5 h-8 w-8 shrink-0 rounded-full border border-dashed border-border-strong" />}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-col gap-1.5 sm:flex-row">
                        <Input aria-label={`Signer ${i + 1} name`} placeholder="Name" value={r.name} onChange={(e) => set(r.key, { name: e.target.value })} />
                        <Input aria-label={`Signer ${i + 1} email`} type="email" placeholder="email@example.com" value={r.email} onChange={(e) => set(r.key, { email: e.target.value })} />
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {FIXED_CHIPS.map((c) => (
                          <FieldChip key={c.id} on={r.fixed[c.id]} onClick={() => toggle(r.key, c.id)}>{c.glyph} {c.label}</FieldChip>
                        ))}
                        {r.texts.map((t) => (
                          <FieldChip key={t} on onClick={() => set(r.key, { texts: r.texts.filter((x) => x !== t) })}>Aa {t}</FieldChip>
                        ))}
                        {adding === r.key ? (
                          <Input autoFocus aria-label="Field label" size="xs" className="w-36" placeholder="Label, then Enter" value={fieldLabel} maxLength={80}
                            onChange={(e) => setFieldLabel(e.target.value)}
                            onBlur={() => { setAdding(null); setFieldLabel(''); }}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') { setAdding(null); setFieldLabel(''); }
                              if (e.key === 'Enter') { e.preventDefault(); const l = fieldLabel.trim(); if (l && !r.texts.includes(l)) set(r.key, { texts: [...r.texts, l] }); setAdding(null); setFieldLabel(''); }
                            }} />
                        ) : r.texts.length < MAX_TEXTS && (
                          <>
                            {!r.texts.includes('Job title') && <FieldChip on={false} onClick={() => set(r.key, { texts: [...r.texts, 'Job title'] })}>Aa Job title</FieldChip>}
                            <FieldChip on={false} onClick={() => setAdding(r.key)}>Aa Field…</FieldChip>
                          </>
                        )}
                      </div>
                    </div>
                    <button type="button" aria-label={`Remove signer ${i + 1}`} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} className="mt-1 h-6 w-6 shrink-0 rounded text-muted hover:bg-hover hover:text-ink"><X className="mx-auto h-3.5 w-3.5" /></button>
                  </li>
                ))}
                <li className="flex items-center gap-4 p-3">
                  {rows.length < SIGN_MAX_SIGNERS && (
                    <button type="button" onClick={() => setRows((rs) => [...rs, newRow(nextKey)])} className="flex items-center gap-1.5 text-body font-semibold text-primary-text hover:underline"><Plus className="h-4 w-4" aria-hidden /> Add signer</button>
                  )}
                  {me && !youIn && rows.length < SIGN_MAX_SIGNERS && (
                    <button type="button" onClick={() => setRows((rs) => [...rs.filter((r) => r.name || r.email), newRow(nextKey, me.name, me.email)])} className="text-body text-muted hover:text-ink hover:underline">Add me</button>
                  )}
                </li>
              </ol>

              <Label className="mb-1.5 mt-5 block" htmlFor="sign-due">Due</Label>
              <Input id="sign-due" type="date" min={today} value={due} onChange={(e) => setDue(e.target.value)} className="w-48" />
              <p className="mt-2 text-label text-muted">{orderSentence(names, inOrder)}{!due && ' With no due day the links work for 30 days.'}</p>
            </>
          )}
          {tried && problems.length > 0 && (
            <ul role="alert" className="mt-4 list-disc pl-5 text-label text-error">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          )}
        </div>

        <footer className="flex items-center justify-between gap-3 border-t border-border-default px-5 py-3">
          <Button variant="secondary" onClick={() => setPreview((p) => !p)}>{preview ? 'Back to the request' : 'Preview what they see'}</Button>
          <Button disabled={create.isPending} onClick={() => void send()}>{create.isPending ? 'Sending…' : 'Send for signature'}</Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

function FieldChip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick}
      className={cn('inline-flex h-7 items-center gap-1 rounded-[var(--radius-chip)] px-2 text-label font-medium', on ? 'bg-hover text-ink' : 'text-muted hover:bg-hover hover:text-ink')}>
      {children}
    </button>
  );
}

/** What each signer is shown, in the order they see it. Words only; the real page is the one at the link. */
function Preview({ rows, kind, recTitle, pdf, due }: { rows: Row[]; kind: 'record' | 'attachment'; recTitle: string; pdf: string | null; due: string }) {
  const doc = kind === 'record' ? `the text of “${recTitle}”` : pdf ? `the PDF “${pdf}”` : 'a PDF';
  return (
    <div className="mt-3 flex flex-col gap-3" data-testid="sign-preview">
      <p className="text-body text-ink-secondary">Every signer gets an email with a personal link{due ? ` that works until ${due}` : ' that works for 30 days'}. On the page they:</p>
      <ol className="list-decimal pl-5 text-body text-ink-secondary">
        <li>Confirm it’s them with a six-digit code we email to the same address.</li>
        <li>Read {doc}.</li>
        <li>Sign, as below, or decline with a note.</li>
      </ol>
      <ul className="overflow-hidden rounded-[var(--radius-card)] border border-border-default">
        {rows.map((r, i) => (
          <li key={r.key} className="border-b border-border-default px-3 py-2.5 last:border-b-0">
            <p className="text-body font-semibold text-ink">{r.name.trim() || `Signer ${i + 1}`} <span className="font-normal text-muted">{r.email}</span></p>
            <p className="text-label text-muted">Fills in: {rowFields(r).map(fieldChipLabel).join(' · ') || 'nothing yet'}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
