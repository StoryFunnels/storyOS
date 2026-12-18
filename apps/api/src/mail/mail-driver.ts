import { createTransport } from 'nodemailer';
import type { Transporter } from 'nodemailer';

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Extra message headers (ticket #1251: List-Unsubscribe on the My work digest). */
  headers?: Record<string, string>;
  /** Files sent with the message (ticket #1439: the sealed PDF). */
  attachments?: Array<{ filename: string; content: Buffer; contentType: string }>;
  /** Ticket #1439: carries a one-time code or a personal link; the log-only driver prints no body for it. */
  sensitive?: boolean;
}

export interface MailDriver {
  readonly name: string;
  send(message: MailMessage): Promise<void>;
}

/** Minimal fetch surface so the driver is testable without a network (mirrors
 * SlackFetcher in integrations/slack.service.ts). */
export type ResendFetcher = (
  url: string,
  init: { headers: Record<string, string>; body: string },
) => Promise<{ status: number; text: () => Promise<string> }>;

const defaultResendFetcher: ResendFetcher = (url, init) =>
  fetch(url, { method: 'POST', headers: init.headers, body: init.body });

/** Exported (MN-256) so send-email.action.ts's own Resend sender — which needs
 * to/cc/reply_to fields ResendMailDriver's single-recipient MailMessage shape
 * doesn't carry — hits the same endpoint without a second copy of the string. */
export const RESEND_ENDPOINT = 'https://api.resend.com/emails';

/**
 * MN-256: the nodemailer transport builder SmtpMailDriver already used inline
 * — pulled out and exported so both the `smtp` connection provider's
 * healthCheck (connections/providers/smtp.ts) and send-email.action.ts's own
 * sender build the SAME transport shape from a bag of connection creds,
 * rather than three copies of this `createTransport(...)` call existing.
 */
/**
 * `servername` (#1044): when `host` is an IP address the caller already resolved and checked, the name TLS must verify the
 * certificate against (and send as SNI). Without it, a pinned address would fail certificate checks or skip the name.
 */
export function buildSmtpTransport(opts: { host: string; port: number; user?: string; pass?: string; servername?: string }): Transporter {
  return createTransport({
    host: opts.host,
    port: opts.port,
    secure: opts.port === 465,
    auth: opts.user ? { user: opts.user, pass: opts.pass } : undefined,
    ...(opts.servername ? { tls: { servername: opts.servername } } : {}),
  });
}

/** Sends via Resend's HTTP API (MN-103) — the standard transactional-email path
 * going forward. Swappable `fetcher` for tests; never touches a real network key. */
export class ResendMailDriver implements MailDriver {
  readonly name = 'resend';
  fetcher: ResendFetcher = defaultResendFetcher;

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(message: MailMessage): Promise<void> {
    const res = await this.fetcher(RESEND_ENDPOINT, {
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: this.from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(message.headers ? { headers: message.headers } : {}),
        ...(message.attachments?.length
          ? { attachments: message.attachments.map((a) => ({ filename: a.filename, content: a.content.toString('base64') })) }
          : {}),
      }),
    });
    if (res.status >= 300) {
      throw new Error(`Resend API error: HTTP ${res.status} — ${await res.text()}`);
    }
  }
}

/** Existing nodemailer/SMTP transport (pre-MN-103 behavior), kept for deploys
 * that configure SMTP_HOST directly — including ones already pointing it at
 * Resend's own SMTP relay (smtp.resend.com). */
export class SmtpMailDriver implements MailDriver {
  readonly name = 'smtp';
  private readonly transporter: Transporter;

  constructor(
    opts: { host: string; port: number; user?: string; pass?: string },
    private readonly from: string,
  ) {
    this.transporter = buildSmtpTransport(opts);
  }

  async send(message: MailMessage): Promise<void> {
    await this.transporter.sendMail({
      from: this.from,
      to: message.to,
      subject: message.subject,
      html: message.html,
      text: message.text,
      ...(message.headers ? { headers: message.headers } : {}),
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
    });
  }
}

/** No email provider configured — logs so invite/verification/reset flows stay
 * usable in dev (admins can still copy an accept link; verification links are
 * readable in the server log). Never throws. */
export class LogMailDriver implements MailDriver {
  readonly name = 'log';

  constructor(private readonly warn: (message: string) => void) {}

  async send(message: MailMessage): Promise<void> {
    // A one-time code or a personal link must not land in a log file: say that the mail was not sent, and nothing else.
    this.warn(
      message.sensitive
        ? `Email delivery not configured — to ${message.to} [${message.subject}] (body withheld: it carries a code or a personal link)`
        : `Email delivery not configured — to ${message.to} [${message.subject}] ${message.text}`,
    );
  }
}
