'use client';

import { FileText } from 'lucide-react';
import { toast } from 'sonner';
import type { SignRequestView, SignSignerView } from '@storyos/schemas';
import { Avatar } from '@/components/ui/avatar';
import { useSession } from '@/lib/auth-client';
import { Button, buttonVariants } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { OptionChip } from '@/components/table-view/cells';
import { API_URL } from '@/lib/api';
import { confirmRevokeSignRequest } from '@/lib/settings-confirmations';
import { useSignAction, useSignRequests } from '@/lib/sign-requests-api';
import {
  REQUEST_STATUS_COLOR,
  REQUEST_STATUS_LABEL,
  SIGNER_STATUS_COLOR,
  SIGNER_STATUS_LABEL,
  fmtDate,
  fmtShortDay,
  isLive,
  requestActions,
  signerTrail,
} from './model';

const chip = (label: string, color: string) => <OptionChip option={{ id: label, label, color } as never} />;
const sealedHref = (ws: string, id: string) => `${API_URL}/api/v1/workspaces/${ws}/sign-requests/${id}/sealed`;

/**
 * Ticket #1440, mock 5: "Signatures" on the record. Each request still in play is a card (there can be more than one, and each needs its
 * own Remind and Revoke); everything that has ended sits under "Earlier requests". Shows nothing at all for a record that was never sent for signature, so most records carry no trace of this.
 * Remind, Revoke and Sign now are the sender's; a link is shown only on the signer row that is the viewer's own (the API withholds it
 * for everyone else, and this never builds one).
 */
export function SignaturesPanel({ ws, db, rec, canEdit }: { ws: string; db: string; rec: string; canEdit: boolean }) {
  const list = useSignRequests(ws, db, rec);
  const requests = list.data ?? [];
  if (list.isPending || (!list.isError && requests.length === 0)) return null;
  if (list.isError) return <p role="alert" className="mt-6 text-label text-error">Could not load the signature requests. Reload to try again.</p>;
  const live = requests.filter(isLive);
  const earlier = requests.filter((r) => !isLive(r));
  return (
    <section aria-label="Signatures" className="mt-6 flex flex-col gap-4" data-testid="signatures-panel">
      {live.map((r) => (
        <CurrentRequest key={r.id} ws={ws} db={db} rec={rec} r={r} canEdit={canEdit} />
      ))}
      {earlier.length > 0 && (
        <div>
          <h3 className="mb-2 text-label font-semibold text-muted">{live.length > 0 ? 'Earlier requests' : 'Signatures'}</h3>
          <ul className="overflow-hidden rounded-[var(--radius-card)] border border-border-default bg-card">
            {earlier.map((r) => (
              <EarlierRow key={r.id} ws={ws} r={r} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function CurrentRequest({ ws, db, rec, r, canEdit }: { ws: string; db: string; rec: string; r: SignRequestView; canEdit: boolean }) {
  const confirm = useConfirm();
  const send = useSignAction(ws, db, rec, 'send');
  const remind = useSignAction(ws, db, rec, 'remind');
  const revoke = useSignAction(ws, db, rec, 'revoke');
  const can = requestActions(r);
  const waiting = r.signers.filter((s) => s.status !== 'signed' && s.status !== 'declined').length;
  const run = async (m: typeof send, ok: string, body?: { signer_id?: string }) => {
    try { await m.mutateAsync({ id: r.id, body }); toast.success(ok); } catch (e) { toast.error((e as Error).message); }
  };
  const doRevoke = async () => {
    if (!(await confirm(confirmRevokeSignRequest(r.title, waiting)))) return;
    await run(revoke, 'Request revoked');
  };
  const meta = [r.sent_at ? `Sent ${fmtShortDay(r.sent_at)}` : 'Not sent yet', r.due_date ? `due ${fmtShortDay(r.due_date)}` : null, r.in_order ? 'in order' : null].filter(Boolean).join(' · ');
  return (
    <div className="overflow-hidden rounded-[var(--radius-card)] border border-border-default bg-card">
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-border-default px-4 py-3">
        <h3 className="text-body font-semibold text-ink">Signatures</h3>
        <span className="flex items-center gap-2 text-label text-muted">
          {chip(REQUEST_STATUS_LABEL[r.status], REQUEST_STATUS_COLOR[r.status])}
          {meta}
        </span>
      </header>
      <ul>
        {r.signers.map((s) => (
          <SignerRow key={s.id} s={s} />
        ))}
      </ul>
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border-default px-4 py-3">
        <span className="flex items-center gap-2 text-label text-muted">
          <FileText className="h-4 w-4 shrink-0" aria-hidden /> Sealed PDF appears here when everyone has signed.
        </span>
        {canEdit && (
          <span className="flex items-center gap-2">
            {can.send && <Button disabled={send.isPending} onClick={() => void run(send, 'Sent for signature')}>Send</Button>}
            {can.remind && <Button variant="secondary" disabled={remind.isPending} onClick={() => void run(remind, 'Reminder sent')}>Remind</Button>}
            {can.revoke && <Button variant="ghost" className="text-error" disabled={revoke.isPending} onClick={() => void doRevoke()}>Revoke</Button>}
          </span>
        )}
      </footer>
    </div>
  );
}

function SignerRow({ s }: { s: SignSignerView }) {
  const session = useSession();
  // "you" is the person looking, by the address they signed in with; the link itself (own_sign_url) is a separate matter.
  const own = (session.data?.user as { email?: string } | undefined)?.email?.toLowerCase() === s.email.toLowerCase();
  const canSignNow = s.own_sign_url !== null && (s.status === 'sent' || s.status === 'opened' || s.status === 'verified');
  return (
    <li className="flex items-center gap-3 border-b border-border-default px-4 py-3 last:border-b-0">
      <Avatar userId={s.email} name={s.name} size={32} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-semibold text-ink">
          {s.name}
          {own && <span className="font-normal text-muted"> · you</span>}
        </p>
        <p className="text-label text-muted [overflow-wrap:anywhere]">{signerTrail(s, { withEmail: !own })}</p>
        {s.locked && <p className="text-label text-error">Five wrong codes locked this link. Remind them to issue a new link.</p>}
      </div>
      <span className="shrink-0">{chip(s.locked ? 'Locked' : SIGNER_STATUS_LABEL[s.status], s.locked ? 'red' : SIGNER_STATUS_COLOR[s.status])}</span>
      {canSignNow && (
        <a href={s.own_sign_url ?? undefined} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'secondary' })}>
          Sign now
        </a>
      )}
    </li>
  );
}

function EarlierRow({ ws, r }: { ws: string; r: SignRequestView }) {
  const signed = r.signers.filter((s) => s.status === 'signed').length;
  const decliner = r.signers.find((s) => s.status === 'declined');
  const line =
    r.status === 'signed' ? `Signed by ${signed} of ${r.signers.length} · ${fmtDate(r.completed_at)}`
    : r.status === 'declined' ? `Declined by ${decliner?.name ?? 'a signer'}${decliner?.decline_note ? `: “${decliner.decline_note}”` : ''}`
    : r.status === 'revoked' ? 'Revoked by the sender'
    : r.status === 'voided' ? (r.void_reason === 'record_deleted' ? 'Voided: the record was deleted' : 'Voided: the text changed after it was sent')
    : r.status === 'expired' ? `Expired${r.due_date ? ` on ${fmtDate(r.due_date)}` : ''}`
    : REQUEST_STATUS_LABEL[r.status];
  return (
    <li className="flex flex-wrap items-center gap-3 border-b border-border-default px-4 py-3 last:border-b-0">
      <FileText className="h-5 w-5 shrink-0 text-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-semibold text-ink">{r.title}</p>
        <p className="text-label text-muted">{line}</p>
      </div>
      {chip(REQUEST_STATUS_LABEL[r.status], REQUEST_STATUS_COLOR[r.status])}
      {r.sealed && (
        <a href={sealedHref(ws, r.id)} className={buttonVariants({ variant: 'secondary' })}>
          Sealed PDF
        </a>
      )}
    </li>
  );
}
