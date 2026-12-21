'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SignField, SignSubmitInput, SignerPage } from '@storyos/schemas';
import { SIGN_CODE_LENGTH } from '@storyos/schemas';
import { FileText } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Segmented } from '@/components/ui/segmented';
import { PublicNotFound } from '@/components/quill/not-found-view';
import { cn } from '@/lib/utils';
import { SIGN_STEPS, fmtDate, fmtShortDay, fmtWhen, termsParagraphs, type SignStep } from '@/components/sign/model';
import {
  SignerCallError,
  declineRequest,
  getDocument,
  getPage,
  getPdfBlob,
  loadSession,
  saveSession,
  sendCode,
  submitSignature,
  verifyCode,
  type SignerDocument,
} from './sign-api';
import { SignaturePad } from './signature-pad';

/**
 * Ticket #1440, mocks 3, 3b and 4: the signer's page. One page driven by the API's `stage`: confirm the email with a six-digit code,
 * read and sign, done. No account. The terms are never in the first response: they load only after the code, with the session it earns.
 * Anything that ends the link (a revoke, an expiry) answers 404 on the next call, and then this page is the shared 404, not an error.
 */
export function SignerClient({ token, initial }: { token: string; initial: SignerPage }) {
  const [page, setPage] = useState<SignerPage>(initial);
  const [session, setSession] = useState<string | null>(null);
  const [dead, setDead] = useState(false);
  const [declined, setDeclined] = useState(false);
  const [ready, setReady] = useState(false);

  /** One place decides what a failed call does to the page; a dead link and a lost session are the two that change it. */
  const onFailure = useCallback((e: unknown): boolean => {
    if (!(e instanceof SignerCallError)) return false;
    if (e.failure.kind === 'dead') { setDead(true); return true; }
    if (e.failure.kind === 'session') { saveSession(token, null); setSession(null); setPage((p) => ({ ...p, stage: p.signer.status === 'signed' ? 'done' : 'code' })); return true; }
    return false;
  }, [token]);

  // A refresh inside the thirty minutes keeps the person where they were: the stored session asks the server for the page again.
  useEffect(() => {
    const stored = loadSession(token);
    if (!stored) { setReady(true); return; }
    getPage(token, stored)
      .then((p) => { setSession(stored); setPage(p); })
      .catch((e) => { if (!onFailure(e)) saveSession(token, null); })
      .finally(() => setReady(true));
  }, [token, onFailure]);

  if (dead) return <main className="min-h-screen bg-app"><PublicNotFound /></main>;

  const { request } = page;
  const step: SignStep = page.stage === 'sign' ? 3 : 1;
  return (
    <main className="min-h-screen bg-app px-3 pb-10 pt-6 text-ink">
      <div className="mx-auto w-full max-w-[35rem]">
        <header className="mb-4 flex items-center justify-center gap-2.5">
          <span aria-hidden className="grid h-7 w-7 place-items-center rounded-md bg-primary text-label font-bold text-[var(--text-on-dark)]">{request.workspace_name.trim().charAt(0).toUpperCase() || '?'}</span>
          <span className="text-body font-semibold">{request.workspace_name}</span>
        </header>
        <div className="rounded-[var(--radius-card)] border border-border-default bg-card p-5 sm:p-6" data-testid="sign-card" data-stage={page.stage}>
          {declined ? (
            <Declined title={request.title} />
          ) : !ready ? (
            <p role="status" className="text-body text-muted">Loading…</p>
          ) : page.stage === 'done' ? (
            <Done token={token} page={page} session={session} onSession={(s) => { setSession(s); }} onFailure={onFailure} />
          ) : page.stage === 'sign' && session ? (
            <>
              <Stepper step={step} />
              <SignStage token={token} page={page} session={session} onDone={setPage} onDeclined={() => setDeclined(true)} onFailure={onFailure} />
            </>
          ) : (
            <>
              <Stepper step={1} />
              <CodeStage
                token={token}
                page={page}
                onVerified={async (s) => {
                  saveSession(token, s);
                  setSession(s.session);
                  try { setPage(await getPage(token, s.session)); } catch (e) { onFailure(e); }
                }}
                onFailure={onFailure}
                onLocked={() => setPage((p) => ({ ...p, code: { ...p.code, locked: true } }))}
              />
            </>
          )}
        </div>
        <p className="mt-4 text-center text-label text-muted">Sent by {request.workspace_name} using StoryOS</p>
      </div>
    </main>
  );
}

function Stepper({ step }: { step: SignStep }) {
  return (
    <ol className="mb-4 flex flex-wrap gap-x-2 text-label text-muted" aria-label="Steps">
      {SIGN_STEPS.map((s) => {
        const done = s.n < step || (step === 3 && s.n === 2);
        const now = s.n === step;
        return (
          <li key={s.n} aria-current={now ? 'step' : undefined} className={cn(now && 'font-semibold text-ink')}>
            {done ? `✓ ${s.n === 1 ? 'Confirmed' : s.label}` : `${s.n} ${s.label}`}
            {s.n < 3 && <span aria-hidden> ·</span>}
          </li>
        );
      })}
    </ol>
  );
}

/* ------------------------------------------------------------------------------------------------ 1. confirm it's you */

function CodeStage({ token, page, purpose = 'sign', onVerified, onFailure, onLocked }: {
  token: string;
  page: SignerPage;
  purpose?: 'sign' | 'download';
  onVerified: (s: { session: string; expires_at: string }) => Promise<void>;
  onFailure: (e: unknown) => boolean;
  onLocked: () => void;
}) {
  const [digits, setDigits] = useState<string[]>(() => Array(SIGN_CODE_LENGTH).fill(''));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(0);
  const [mailed, setMailed] = useState(false);
  const boxes = useRef<Array<HTMLInputElement | null>>([]);
  const asked = useRef(false);
  const locked = page.code.locked;
  const code = digits.join('');

  const mail = useCallback(async () => {
    setError(null);
    try {
      const r = await sendCode(token);
      setMailed(true);
      setWait(r.resend_after_seconds);
    } catch (e) {
      if (onFailure(e)) return;
      if (e instanceof SignerCallError && e.failure.kind === 'rate') { setMailed(true); setWait(30); return; }
      if (e instanceof SignerCallError && e.failure.kind === 'locked') { onLocked(); return; }
      setError(e instanceof SignerCallError && e.failure.kind === 'other' ? e.failure.message : 'Could not send the code. Try again in a moment.');
    }
  }, [token, onFailure, onLocked]);

  // The code goes out as the step opens, as the mock reads ("We sent a 6-digit code"). A refresh inside 30 seconds is answered 429 by
  // the server, which `mail` treats as "one is already on its way".
  useEffect(() => {
    if (asked.current || locked) return;
    asked.current = true;
    void mail();
  }, [mail, locked]);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const put = (i: number, raw: string) => {
    const only = raw.replace(/\D/g, '');
    if (!only) { setDigits((d) => d.map((x, k) => (k === i ? '' : x))); return; }
    setDigits((d) => {
      const next = [...d];
      only.slice(0, SIGN_CODE_LENGTH - i).split('').forEach((ch, k) => { next[i + k] = ch; });
      return next;
    });
    boxes.current[Math.min(i + only.length, SIGN_CODE_LENGTH - 1)]?.focus();
  };

  async function submit() {
    if (code.length !== SIGN_CODE_LENGTH || busy) return;
    setBusy(true);
    setError(null);
    try {
      const s = await verifyCode(token, code);
      await onVerified(s);
    } catch (e) {
      if (onFailure(e)) return;
      if (e instanceof SignerCallError) {
        const f = e.failure;
        if (f.kind === 'code_invalid') setError(f.attemptsLeft === null ? 'That code is not right.' : `That code is not right. ${f.attemptsLeft} ${f.attemptsLeft === 1 ? 'try' : 'tries'} left.`);
        else if (f.kind === 'code_expired') setError('That code has expired. Send a new one.');
        else if (f.kind === 'locked') onLocked();
        else if (f.kind === 'rate') setError('Too many tries. Wait a minute and try again.');
        else setError(f.kind === 'other' ? f.message : 'Something went wrong. Try again.');
      }
      setDigits(Array(SIGN_CODE_LENGTH).fill(''));
      boxes.current[0]?.focus();
    } finally {
      setBusy(false);
    }
  }

  if (locked) {
    return (
      <div role="alert">
        <h1 className="text-xl font-semibold">This link is locked</h1>
        <p className="mt-3 text-body text-ink-secondary">Too many wrong codes were entered. Ask {page.request.requested_by ?? 'the sender'} to send you a reminder: that issues a new link.</p>
      </div>
    );
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h1 className="text-xl font-semibold">Check your email</h1>
      <p className="mt-3 text-body text-ink-secondary">
        {mailed ? 'We sent a ' : 'We are sending a '}{SIGN_CODE_LENGTH}-digit code to <b className="font-semibold text-ink">{page.signer.email_masked}</b> {purpose === 'download' ? `to download “${page.request.title}”` : `to sign “${page.request.title}”`}.
      </p>
      <div className="mt-5 flex justify-between gap-2" role="group" aria-label="Six-digit code">
        {digits.map((d, i) => (
          <input
            key={i}
            ref={(el) => { boxes.current[i] = el; }}
            value={d}
            inputMode="numeric"
            autoComplete={i === 0 ? 'one-time-code' : 'off'}
            maxLength={SIGN_CODE_LENGTH}
            aria-label={`Digit ${i + 1}`}
            onChange={(e) => put(i, e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Backspace' && !digits[i] && i > 0) boxes.current[i - 1]?.focus(); }}
            onFocus={(e) => e.currentTarget.select()}
            className="h-14 w-full min-w-0 rounded-[var(--radius-control)] border border-border-default bg-card text-center text-xl font-semibold text-ink outline-none focus:border-primary-text"
          />
        ))}
      </div>
      {error && <p role="alert" className="mt-3 text-body text-error">{error}</p>}
      <Button type="submit" size="auth" className="mt-4 w-full" disabled={code.length !== SIGN_CODE_LENGTH || busy}>{busy ? 'Checking…' : 'Continue'}</Button>
      <p className="mt-4 text-label text-muted">
        No code?{' '}
        {wait > 0 ? (
          <span>Send it again (in {wait} s). </span>
        ) : (
          <button type="button" onClick={() => void mail()} className="font-semibold text-primary-text hover:underline">Send it again</button>
        )}{' '}
        The code works for {page.code.ttl_minutes} minutes.
      </p>
    </form>
  );
}

/* ------------------------------------------------------------------------------------------------ 3. read and sign */

const todayIso = () => new Date().toISOString().slice(0, 10);

function SignStage({ token, page, session, onDone, onDeclined, onFailure }: {
  token: string;
  page: SignerPage;
  session: string;
  onDone: (p: SignerPage) => void;
  onDeclined: () => void;
  onFailure: (e: unknown) => boolean;
}) {
  const fields = page.signer.fields as SignField[];
  const has = (t: SignField['type']) => fields.some((f) => f.type === t);
  const dateField = fields.find((f): f is Extract<SignField, { type: 'date' }> => f.type === 'date');
  const texts = fields.filter((f): f is Extract<SignField, { type: 'text' }> => f.type === 'text');
  const keyOf = (f: Extract<SignField, { type: 'text' }>) => f.key ?? f.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30);

  const [doc, setDoc] = useState<SignerDocument | null>(null);
  const [docError, setDocError] = useState(false);
  const [pdf, setPdf] = useState<string | null>(null);
  const [mode, setMode] = useState<'typed' | 'drawn'>('typed');
  const [typed, setTyped] = useState(page.signer.name);
  const [drawn, setDrawn] = useState<string | null>(null);
  const [date, setDate] = useState(todayIso());
  const [values, setValues] = useState<Record<string, string>>({});
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState('');

  useEffect(() => {
    let url: string | null = null;
    let live = true;
    getDocument(token, session)
      .then(async (d) => {
        if (!live) return;
        setDoc(d);
        if (d.kind === 'attachment') {
          const blob = await getPdfBlob(token, session, 'document/file');
          if (!live) return;
          url = URL.createObjectURL(blob);
          setPdf(url);
        }
      })
      .catch((e) => { if (!onFailure(e)) setDocError(true); });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [token, session, onFailure]);

  const sigOk = !has('signature') || (mode === 'typed' ? typed.trim().length > 0 : drawn !== null);
  const textsOk = texts.every((f) => !f.required || (values[keyOf(f)] ?? '').trim().length > 0);
  const canSign = !!doc && sigOk && textsOk && (!has('agree') || agree) && !busy;

  async function sign() {
    if (!canSign) return;
    setBusy(true);
    setProblems([]);
    const body: SignSubmitInput = {
      ...(has('signature') ? { signature: mode === 'typed' ? { kind: 'typed' as const, text: typed.trim() } : { kind: 'drawn' as const, image: drawn! } } : {}),
      ...(dateField?.mode === 'pick' ? { date } : {}),
      ...(has('agree') ? { agree: true } : {}),
      values: Object.fromEntries(texts.map((f) => [keyOf(f), (values[keyOf(f)] ?? '').trim()])),
    };
    try {
      onDone(await submitSignature(token, session, body));
    } catch (e) {
      if (onFailure(e)) return;
      if (e instanceof SignerCallError) setProblems(e.failure.kind === 'invalid' ? e.failure.issues : [e.failure.kind === 'other' ? e.failure.message : 'Could not sign. Try again.']);
    } finally {
      setBusy(false);
    }
  }
  async function decline() {
    setBusy(true);
    try {
      await declineRequest(token, session, note.trim() || undefined);
      onDeclined();
    } catch (e) {
      if (!onFailure(e)) setProblems(['Could not decline. Try again.']);
    } finally {
      setBusy(false);
    }
  }

  const { request } = page;
  const by = [request.requested_by ? `From ${request.requested_by}, ${request.workspace_name}` : request.workspace_name, request.due_date ? `due ${fmtShortDay(request.due_date)}` : null].filter(Boolean).join(' · ');
  const paragraphs = doc?.kind === 'record' ? termsParagraphs(doc.blocks) : [];

  return (
    <div>
      <h1 className="text-xl font-semibold">{request.title}</h1>
      <p className="mt-2 text-label text-muted">{by}</p>
      {request.message && <p className="mt-3 rounded-[var(--radius-control)] bg-hover px-3 py-2 text-body text-ink-secondary">{request.message}</p>}

      <div className="mt-4">
        {docError && <p role="alert" className="text-body text-error">Could not load the document. Reload the page to try again.</p>}
        {!doc && !docError && <p role="status" className="text-body text-muted">Loading the document…</p>}
        {doc?.kind === 'record' && (
          <div className="max-h-56 overflow-y-auto rounded-[var(--radius-control)] border border-border-default bg-app px-4 py-3 text-body text-ink-secondary" tabIndex={0} aria-label="The document to sign">
            {paragraphs.map((p, i) => <p key={i} className="mb-1.5 whitespace-pre-wrap">{p}</p>)}
          </div>
        )}
        {doc?.kind === 'attachment' && (
          // The PDF opens in the browser's own viewer, in a tab, not in a frame here: the page's security policy allows no frames, and a
          // phone shows only the first page of an embedded PDF anyway. "Open the PDF" is the read step.
          <div className="flex items-center gap-3 rounded-[var(--radius-control)] border border-border-default bg-app px-4 py-3">
            <FileText className="h-6 w-6 shrink-0 text-muted" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="truncate text-body font-semibold text-ink">{doc.file?.filename ?? 'Document.pdf'}</p>
              <p className="text-label text-muted">{doc.file?.pages ? `${doc.file.pages} ${doc.file.pages === 1 ? 'page' : 'pages'}` : 'PDF'}</p>
            </div>
            {pdf
              ? <a href={pdf} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'secondary' })}>Open the PDF</a>
              : <span role="status" className="text-label text-muted">Loading…</span>}
          </div>
        )}
      </div>

      {has('signature') && (
        <div className="mt-5">
          <p className="mb-1.5 text-label font-semibold text-ink">Your signature</p>
          <Segmented<'typed' | 'drawn'> label="How to sign" value={mode} onChange={setMode} options={[{ value: 'typed', label: 'Type' }, { value: 'drawn', label: 'Draw' }]} />
          <div className="mt-2">
            {mode === 'typed' ? (
              <div className="relative flex h-[110px] items-center justify-center rounded-lg border-[1.5px] border-dashed border-border-strong bg-card px-4">
                <input
                  aria-label="Type your signature"
                  value={typed}
                  maxLength={120}
                  onChange={(e) => setTyped(e.target.value)}
                  className="w-full bg-transparent text-center text-[34px] italic leading-tight text-ink outline-none [font-family:var(--font-quill)]"
                />
                <span aria-hidden className="absolute inset-x-4 bottom-6 h-px bg-border-default" />
              </div>
            ) : (
              <SignaturePad onChange={setDrawn} />
            )}
          </div>
        </div>
      )}

      {(dateField || texts.length > 0) && (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {dateField && (
            <label className="flex flex-col gap-1.5 text-label font-semibold text-ink">
              Date
              {dateField.mode === 'pick'
                ? <Input type="date" max={todayIso()} value={date} onChange={(e) => setDate(e.target.value)} />
                : <Input readOnly value={fmtDate(todayIso())} aria-label="Date (today)" />}
            </label>
          )}
          {texts.map((f) => (
            <label key={keyOf(f)} className="flex flex-col gap-1.5 text-label font-semibold text-ink">
              {f.label}{!f.required && <span className="font-normal text-muted"> (optional)</span>}
              <Input value={values[keyOf(f)] ?? ''} maxLength={500} onChange={(e) => setValues((v) => ({ ...v, [keyOf(f)]: e.target.value }))} />
            </label>
          ))}
        </div>
      )}

      {has('agree') && (
        <label className="mt-4 flex cursor-pointer items-start gap-2.5 text-body text-ink">
          <input
            type="checkbox"
            checked={agree}
            onChange={(e) => setAgree(e.target.checked)}
            className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-[var(--primary)]"
          />
          I have read the document and agree to sign it electronically.
        </label>
      )}

      {problems.length > 0 && <ul role="alert" className="mt-3 list-disc pl-5 text-body text-error">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      <Button size="auth" className="mt-4 w-full" disabled={!canSign} onClick={() => void sign()}>{busy ? 'Signing…' : 'Sign'}</Button>

      {declining ? (
        <div className="mt-4 rounded-[var(--radius-control)] border border-border-default p-3">
          <label className="text-label font-semibold text-ink" htmlFor="decline-note">Why are you declining? (optional)</label>
          <textarea id="decline-note" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} rows={3} className="mt-1.5 w-full rounded-[var(--radius-control)] border border-border-default bg-card px-3 py-2 text-body text-ink outline-none focus:border-border-strong" />
          <p className="mt-1.5 text-label text-muted">{request.requested_by ?? 'The sender'} sees this. Declining ends the request for everyone.</p>
          <div className="mt-3 flex gap-2">
            <Button variant="destructive" disabled={busy} onClick={() => void decline()}>Decline to sign</Button>
            <Button variant="ghost" disabled={busy} onClick={() => setDeclining(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={() => setDeclining(true)} className="mt-4 block w-full text-center text-body font-semibold text-error hover:underline">Decline with a note</button>
      )}
      <p className="mt-4 text-label text-muted">An electronic signature with an audit trail: we record your email, the time, and your device so either side can check it later.</p>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ 4. done */

function Done({ token, page, session, onSession, onFailure }: {
  token: string;
  page: SignerPage;
  session: string | null;
  onSession: (s: string) => void;
  onFailure: (e: unknown) => boolean;
}) {
  const { request, signer } = page;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const waiting = (page.others ?? []).filter((o) => o.status !== 'signed').map((o) => o.name);
  const names = waiting.length <= 1 ? (waiting[0] ?? '') : `${waiting.slice(0, -1).join(', ')} and ${waiting[waiting.length - 1]}`;

  async function download(s: string) {
    setBusy(true);
    setError(null);
    try {
      const blob = await getPdfBlob(token, s, 'sealed');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${request.title}.pdf`.replace(/[\\/:*?"<>|]+/g, '-');
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      if (!onFailure(e)) setError('Could not download the signed copy. Try again.');
    } finally {
      setBusy(false);
    }
  }

  if (confirming && !session) {
    return (
      <CodeStage
        token={token}
        page={page}
        purpose="download"
        onVerified={async (s) => { saveSession(token, s); onSession(s.session); setConfirming(false); await download(s.session); }}
        onFailure={onFailure}
        onLocked={() => setConfirming(false)}
      />
    );
  }
  return (
    <div className="text-center">
      <p aria-hidden className="text-3xl text-[var(--success,#2f8f5b)]">✓</p>
      <h1 className="mt-1 text-xl font-semibold">You signed “{request.title}”</h1>
      {signer.signed_at && <p className="mt-3 text-body text-ink-secondary">Signed {fmtWhen(signer.signed_at)} as {signer.email_masked}.</p>}
      {!request.complete && waiting.length > 0 && (
        <div className="mt-4 rounded-[var(--radius-control)] border border-warning bg-warning-soft px-3 py-2.5 text-left">
          <p className="text-body font-semibold">⏳ Waiting for {names} to sign.</p>
          <p className="text-label text-ink-secondary">We’ll email you the sealed PDF with everyone’s signatures when {waiting.length === 1 ? 'they have' : 'everyone has'}.</p>
        </div>
      )}
      {request.complete && (
        <Button variant="secondary" size="auth" className="mt-4 w-full" disabled={busy} onClick={() => (session ? void download(session) : setConfirming(true))}>
          {busy ? 'Preparing…' : '⬇ Download your signed copy (PDF)'}
        </Button>
      )}
      {error && <p role="alert" className="mt-3 text-body text-error">{error}</p>}
      <p className="mt-4 text-label text-muted">
        {request.complete
          ? `Everyone has signed. This link downloads your signed copy${page.download_until ? ` until ${fmtDate(page.download_until)}` : ''}.`
          : 'You can close this page. This link stops working once everyone has signed.'}
      </p>
    </div>
  );
}

function Declined({ title }: { title: string }) {
  return (
    <div className="text-center" data-testid="sign-declined">
      <h1 className="text-xl font-semibold">You declined “{title}”</h1>
      <p className="mt-3 text-body text-ink-secondary">The sender has been told. Nothing was signed, and this link no longer works. You can close this page.</p>
    </div>
  );
}
