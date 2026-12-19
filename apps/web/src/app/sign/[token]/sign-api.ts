// The signer's calls (ticket #1440, API ticket #1439). No account and no cookie: `credentials: 'omit'`, and the session the code earns
// travels as `x-sign-session`. A dead link (revoked, expired, rotated, forged) is ONE 404 for every route, so a 404 here means "this link
// is over" whatever the step, and the page says so the same way the server render does.
import type { SignSubmitInput, SignerPage, SignerSession } from '@storyos/schemas';

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export interface SignerDocument {
  kind: 'record' | 'attachment';
  title: string;
  blocks: unknown;
  file: { filename: string | null; pages: number | null; path: string } | null;
  hash: string | null;
}

/** What a failed call means to the page, decided once. */
export type SignerFailure =
  | { kind: 'dead' }
  | { kind: 'session' }
  | { kind: 'code_invalid'; attemptsLeft: number | null }
  | { kind: 'code_expired' }
  | { kind: 'locked' }
  | { kind: 'rate' }
  | { kind: 'invalid'; issues: string[] }
  | { kind: 'other'; message: string };

export class SignerCallError extends Error {
  constructor(public readonly failure: SignerFailure, message: string) {
    super(message);
    this.name = 'SignerCallError';
  }
}

export function classify(status: number, body: unknown): SignerFailure {
  const e = ((body ?? {}) as { error?: { code?: string; message?: string; meta?: { attempts_left?: number; issues?: unknown }; details?: Array<{ message?: string }> } }).error ?? {};
  if (status === 404) return { kind: 'dead' };
  if (status === 401 || e.code === 'sign_code_required') return { kind: 'session' };
  if (e.code === 'sign_code_invalid') return { kind: 'code_invalid', attemptsLeft: typeof e.meta?.attempts_left === 'number' ? e.meta.attempts_left : null };
  if (e.code === 'sign_code_expired') return { kind: 'code_expired' };
  if (status === 423 || e.code === 'sign_link_locked') return { kind: 'locked' };
  if (status === 429) return { kind: 'rate' };
  if (e.code === 'sign_invalid') {
    const issues = Array.isArray(e.meta?.issues) ? (e.meta?.issues as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    return { kind: 'invalid', issues: issues.length ? issues : [e.message ?? 'Some of what you filled in is not right.'] };
  }
  return { kind: 'other', message: e.details?.find((d) => d.message)?.message ?? e.message ?? 'Something went wrong. Try again.' };
}

async function call<T>(token: string, path: string, init: { method?: 'GET' | 'POST'; session?: string | null; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}/api/v1/public/sign/${encodeURIComponent(token)}${path}`, {
      method: init.method ?? 'GET',
      credentials: 'omit',
      headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.session ? { 'x-sign-session': init.session } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    throw new SignerCallError({ kind: 'other', message: 'Could not reach the server. Check your connection and try again.' }, 'network');
  }
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    const failure = classify(res.status, body);
    throw new SignerCallError(failure, failure.kind === 'other' ? failure.message : failure.kind);
  }
  return (await res.json()) as T;
}

export const getPage = (token: string, session: string | null) => call<SignerPage>(token, '', { session });
export const sendCode = (token: string) => call<{ sent: true; ttl_minutes: number; resend_after_seconds: number }>(token, '/code', { method: 'POST', body: {} });
export const verifyCode = (token: string, code: string) => call<SignerSession>(token, '/verify', { method: 'POST', body: { code } });
export const getDocument = (token: string, session: string) => call<SignerDocument>(token, '/document', { session });
export const submitSignature = (token: string, session: string, body: SignSubmitInput) => call<SignerPage>(token, '/sign', { method: 'POST', session, body });
export const declineRequest = (token: string, session: string, note: string | undefined) => call<unknown>(token, '/decline', { method: 'POST', session, body: note ? { note } : {} });

/** A PDF behind the session: fetched with the header and handed to the page as a blob, because a plain link cannot send it. */
export async function getPdfBlob(token: string, session: string, path: 'document/file' | 'sealed'): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(`${API}/api/v1/public/sign/${encodeURIComponent(token)}/${path}`, { credentials: 'omit', headers: { 'x-sign-session': session } });
  } catch {
    throw new SignerCallError({ kind: 'other', message: 'Could not reach the server. Check your connection and try again.' }, 'network');
  }
  if (!res.ok) {
    const failure = classify(res.status, await res.json().catch(() => null));
    throw new SignerCallError(failure, failure.kind);
  }
  return res.blob();
}

const KEY = (token: string) => `sign-session:${token.slice(0, 24)}`;
export function loadSession(token: string): string | null {
  try {
    const raw = window.sessionStorage.getItem(KEY(token));
    if (!raw) return null;
    const { session, expires_at } = JSON.parse(raw) as { session: string; expires_at: string };
    return Date.parse(expires_at) > Date.now() ? session : null;
  } catch {
    return null;
  }
}
export function saveSession(token: string, s: SignerSession | null) {
  try {
    if (s) window.sessionStorage.setItem(KEY(token), JSON.stringify(s));
    else window.sessionStorage.removeItem(KEY(token));
  } catch {
    /* a private window may refuse storage; the session then lives in memory for this visit only */
  }
}
