import { env } from '../config/env';
import type { EmailInput, RenderedEmail } from './email.types';
import { QUILL_HEADER_CSS, quillHeaderHtml } from './quill-header';

/**
 * Brand tokens (docs/design/design-system.md) mirrored here as literal hex —
 * email HTML can't read CSS custom properties, so these are a deliberate,
 * commented copy of apps/web/src/app/globals.css's `:root` / `:root[data-theme='dark']`
 * values, not a rediscovery of the palette. Keep the two in sync if the design
 * system's tokens change.
 */
const LIGHT = {
  pageBg: '#faf7f1', // --bg-app (cream)
  cardBg: '#ffffff', // --bg-card
  border: '#e8e5df', // --border-default
  textPrimary: '#0f1729', // --text-primary (navy)
  textSecondary: '#3d3a30', // --text-secondary
  textMuted: '#6b6658', // --text-muted
  ctaBg: '#0f1729', // --primary (navy) — same pairing button.tsx's `primary` variant uses
  ctaText: '#faf7f1', // --text-on-dark (cream)
} as const;

const DARK = {
  pageBg: '#0f131b', // --bg-app dark (navy)
  cardBg: '#171c26', // --bg-card dark
  border: '#262d39', // --border-default dark
  textPrimary: '#f3efe7', // --text-primary dark (cream)
  textSecondary: '#d0cabc', // --text-secondary dark
  textMuted: '#9a9488', // --text-muted dark
  ctaBg: '#35427a', // --primary dark
  ctaText: '#faf7f1', // --text-on-dark (unchanged across themes)
} as const;

/** Escapes caller-supplied strings (display names, workspace names, record
 * titles, comment excerpts) before they're interpolated into `bodyHtml` or a
 * heading. Never apply this to our own static copy/markup below — it isn't
 * user input, and escaping it would just show the entities to the recipient.
 * Exported (MN-256) so send-email.action.ts's markdown-to-HTML render escapes
 * a rendered {Field}/{payload} token's raw value before it lands in a body. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface BrandedEmailOptions {
  /** Main heading shown at the top of the card. Caller must pre-escape any
   * interpolated untrusted value. */
  heading: string;
  /** Inner HTML body (one or more <p> blocks). Caller must pre-escape any
   * interpolated untrusted value; static copy/markup is fine as-is. */
  bodyHtml: string;
  /** Optional call-to-action button. `url` is not escaped (it's ours or a
   * server-issued token link, never free-form user text) but IS attribute-safe
   * since it never contains quotes in practice; label is caller-controlled copy. */
  cta?: { label: string; url: string };
  /** Hidden preview text shown in the inbox list (defaults to `heading`). It's
   * embedded straight into the HTML `<body>`, not a mail header — caller must
   * pre-escape any interpolated untrusted value here too, same as heading/bodyHtml.
   * (Don't default this to a caller's plain-text `subject` string built from raw,
   * unescaped values — build it from the already-escaped pieces instead.) */
  preheader?: string;
}

/**
 * Renders StoryOS's branded HTML email shell (MN-147): table-based,
 * inline-styled light theme as the default/fallback (renders consistently in
 * Gmail, Outlook, and Apple Mail, none of which can be relied on to load an
 * external stylesheet), plus a `<style>` block with a
 * `prefers-color-scheme: dark` override for clients that honor it (Apple
 * Mail, iOS Mail, Gmail's app dark mode). Wordmark header ("Story" in navy/
 * cream, "OS" in gold — matching apps/web/public/brand/logo.svg's own text
 * treatment) was replaced by the shared Quill header card (ticket #1266, see
 * quill-header.ts), optional CTA button, muted
 * footer, hidden preheader text.
 *
 * The `<img>` points at PNG rasters exported from the SVG brand assets
 * (apps/web/public/brand/logo.png / logo-dark.png, `@2x` variants for
 * retina) — inline SVG in `<img>` doesn't render reliably across email
 * clients (notably Outlook desktop), so a raster fallback is required. The
 * PNGs are served as static files from apps/web's `public/` dir at `WEB_URL`,
 * the same way apps/web/src/app/(auth)/auth-card.tsx references
 * `/brand/mark.svg` as a plain path. Two `<img>` tags (light/dark) are
 * swapped with the same `!important` display toggle the dark-mode CSS below
 * already uses for text — image-blocking clients fall back to the `alt`
 * text, styled inline to still resemble the wordmark.
 *
 * Exported (MN-256) so send-email.action.ts's automation-sent mail gets the
 * SAME branded shell every other transactional email uses, instead of a
 * second, drifting HTML template.
 */
export function renderBrandedEmail(opts: BrandedEmailOptions): string {
  const webUrl = env().WEB_URL.replace(/\/$/, '');
  const preheader = opts.preheader ?? opts.heading;
  const year = new Date().getFullYear();
  const font = "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

  const ctaBlock = opts.cta
    ? `
      <tr>
        <td style="padding: 8px 0 4px;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="max-width: 100%;">
            <tr>
              <td class="eo-cta-bg" style="border-radius: 8px; background: ${LIGHT.ctaBg};">
                <a href="${opts.cta.url}" class="eo-cta-text"
                   style="display: inline-block; padding: 12px 22px; font-family: ${font}; font-size: 15px; font-weight: 600; color: ${LIGHT.ctaText}; text-decoration: none; border-radius: 8px; max-width: 100%; box-sizing: border-box; overflow-wrap: anywhere; word-break: break-word;">
                  ${opts.cta.label}
                </a>
              </td>
            </tr>
          </table>
        </td>
      </tr>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<style>
  @media (prefers-color-scheme: dark) {
    .eo-page { background: ${DARK.pageBg} !important; }
    .eo-card { background: ${DARK.cardBg} !important; border-color: ${DARK.border} !important; }
    .eo-heading { color: ${DARK.textPrimary} !important; }
    .eo-body, .eo-body p, .eo-body strong { color: ${DARK.textSecondary} !important; }
    .eo-muted { color: ${DARK.textMuted} !important; }
    .eo-footer { color: ${DARK.textMuted} !important; }
    .eo-cta-bg { background: ${DARK.ctaBg} !important; }
    .eo-cta-text { color: ${DARK.ctaText} !important; }
  }
  ${QUILL_HEADER_CSS}
</style>
</head>
<body class="eo-page" style="margin: 0; padding: 0; background: ${LIGHT.pageBg}; overflow-wrap: anywhere; word-break: break-word;">
  <span style="display: none; max-height: 0; overflow: hidden; opacity: 0;">${preheader}</span>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="eo-page" style="background: ${LIGHT.pageBg};">
    <tr>
      <td align="center" style="padding: 32px 16px;">
        <!--[if mso]><table role="presentation" width="480" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; max-width: 480px;">
          <tr>
            <td align="center" style="padding: 8px 0 20px;">
              <a href="${webUrl}" style="text-decoration: none;">${quillHeaderHtml(webUrl)}</a>
            </td>
          </tr>
          <tr>
            <td class="eo-card" style="background: ${LIGHT.cardBg}; border: 1px solid ${LIGHT.border}; border-radius: 12px; padding: 32px; overflow-wrap: anywhere; word-break: break-word;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td class="eo-heading" style="font-family: ${font}; font-size: 20px; font-weight: 700; color: ${LIGHT.textPrimary}; padding-bottom: 12px;">
                    ${opts.heading}
                  </td>
                </tr>
                <tr>
                  <td class="eo-body" style="font-family: ${font}; font-size: 15px; line-height: 1.6; color: ${LIGHT.textSecondary};">
                    ${opts.bodyHtml}
                  </td>
                </tr>
                ${ctaBlock}
              </table>
            </td>
          </tr>
          <tr>
            <td align="center" class="eo-footer" style="padding: 20px 8px; font-family: ${font}; font-size: 12px; line-height: 1.5; color: ${LIGHT.textMuted};">
              © ${year} StoryOS · <a href="${webUrl}" style="color: ${LIGHT.textMuted};">${webUrl.replace(/^https?:\/\//, '')}</a><br>
              You're receiving this because of activity on your StoryOS account.
            </td>
          </tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function renderInvite(role: string, acceptUrl: string, workspaceName: string): RenderedEmail {
  const safeWorkspace = escapeHtml(workspaceName);
  const safeRole = escapeHtml(role);
  const subject = `You're invited to ${workspaceName}`;
  const text = [
    `You've been invited to join ${workspaceName} as ${role}.`,
    '',
    `Accept your invite: ${acceptUrl}`,
    '',
    'This invite link expires in 7 days.',
  ].join('\n');
  const html = renderBrandedEmail({
    heading: `You're invited to ${safeWorkspace}`,
    // Escaped, like heading/bodyHtml: the preheader is hidden HTML too, not plain text.
    preheader: `You've been invited to join ${safeWorkspace} as ${safeRole}.`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0 0 12px;">You've been invited to join <strong>${safeWorkspace}</strong> as a <strong>${safeRole}</strong>.</p>
      <p class="eo-muted" style="margin: 0; color: ${LIGHT.textMuted}; font-size: 13px;">This invite link expires in 7 days.</p>
    `,
    cta: { label: 'Accept invite', url: acceptUrl },
  });
  return { subject, text, html };
}

function renderMention(
  actorName: string,
  recordTitle: string,
  excerpt: string,
  url: string,
): RenderedEmail {
  const safeActor = escapeHtml(actorName);
  const safeTitle = escapeHtml(recordTitle);
  const safeExcerpt = escapeHtml(excerpt);
  const subject = `${actorName} mentioned you on "${recordTitle}"`;
  const text = [`${actorName} mentioned you on "${recordTitle}":`, '', `"${excerpt}"`, '', `Open: ${url}`].join('\n');
  const html = renderBrandedEmail({
    heading: `${safeActor} mentioned you`,
    // Escaped — the plain-text `subject` above is for the mail header, not HTML.
    preheader: `${safeActor} mentioned you on "${safeTitle}"`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0 0 12px;"><strong>${safeActor}</strong> mentioned you on "<strong>${safeTitle}</strong>":</p>
      <p class="eo-muted" style="margin: 0 0 12px; padding: 12px; background: ${LIGHT.pageBg}; border-radius: 8px; color: ${LIGHT.textMuted};">${safeExcerpt}</p>
    `,
    cta: { label: 'Open the record', url },
  });
  return { subject, text, html };
}

/** #273 — a watcher's `record_changed`, mailed. `summary` is `RecordsService.
 *  renderChangeSummary`'s own "Field: a → b · …" string, possibly empty. */
function renderRecordChanged(
  actorName: string,
  recordTitle: string,
  summary: string,
  url: string,
): RenderedEmail {
  const safeActor = escapeHtml(actorName);
  const safeTitle = escapeHtml(recordTitle);
  const safeSummary = escapeHtml(summary);
  const subject = `${actorName} updated "${recordTitle}"`;
  const text = [
    `${actorName} updated "${recordTitle}"${summary ? `:\n\n${summary}` : '.'}`,
    '',
    `Open: ${url}`,
  ].join('\n');
  const html = renderBrandedEmail({
    heading: `${safeActor} updated a record you're watching`,
    preheader: `${safeActor} updated "${safeTitle}"`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0 0 12px;"><strong>${safeActor}</strong> updated "<strong>${safeTitle}</strong>"${
        summary
          ? ':</p>' +
            `<p class="eo-muted" style="margin: 0 0 12px; padding: 12px; background: ${LIGHT.pageBg}; border-radius: 8px; color: ${LIGHT.textMuted};">${safeSummary}</p>`
          : '.</p>'
      }
    `,
    cta: { label: 'Open the record', url },
  });
  return { subject, text, html };
}

function renderVerifyEmail(url: string): RenderedEmail {
  const subject = 'Confirm your email';
  const text = [
    'Confirm your email address to finish setting up your StoryOS account.',
    '',
    `Confirm your email: ${url}`,
  ].join('\n');
  const html = renderBrandedEmail({
    heading: 'Confirm your email',
    preheader: 'Confirm your email address to finish setting up your StoryOS account.',
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0;">Confirm your email address to finish setting up your StoryOS account.</p>
    `,
    cta: { label: 'Confirm your email', url },
  });
  return { subject, text, html };
}

function renderResetPassword(url: string): RenderedEmail {
  const subject = 'Reset your password';
  const text = [
    "We received a request to reset your StoryOS password. If this wasn't you, you can safely ignore this email.",
    '',
    `Reset your password: ${url}`,
  ].join('\n');
  const html = renderBrandedEmail({
    heading: 'Reset your password',
    preheader: 'Reset your StoryOS password.',
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0;">We received a request to reset your StoryOS password. If this wasn't you, you can safely ignore this email.</p>
    `,
    cta: { label: 'Reset your password', url },
  });
  return { subject, text, html };
}

function renderTrialReminder(workspaceName: string, daysRemaining: number, billingUrl: string): RenderedEmail {
  const safeWorkspace = escapeHtml(workspaceName);
  const dayWord = daysRemaining === 1 ? 'day' : 'days';
  const subject =
    daysRemaining === 1
      ? `Your ${workspaceName} trial ends tomorrow`
      : `Your ${workspaceName} trial ends in ${daysRemaining} days`;
  const text = [
    `Your StoryOS Pro trial for ${workspaceName} ends in ${daysRemaining} ${dayWord}.`,
    '',
    `Review your plan: ${billingUrl}`,
    '',
    "If you don't add a plan before then, the workspace moves to Free automatically — no action needed if that's fine with you.",
  ].join('\n');
  const html = renderBrandedEmail({
    heading: daysRemaining === 1 ? 'Your trial ends tomorrow' : `Your trial ends in ${daysRemaining} days`,
    preheader: `Your StoryOS Pro trial for ${safeWorkspace} ends in ${daysRemaining} ${dayWord}.`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0 0 12px;">Your StoryOS Pro trial for <strong>${safeWorkspace}</strong> ends in <strong>${daysRemaining} ${dayWord}</strong>.</p>
      <p class="eo-muted" style="margin: 0; color: ${LIGHT.textMuted}; font-size: 13px;">If you don't add a plan before then, the workspace moves to Free automatically — no action needed if that's fine with you.</p>
    `,
    cta: { label: 'Review your plan', url: billingUrl },
  });
  return { subject, text, html };
}

function renderAutoReloadFailed(workspaceName: string, billingUrl: string): RenderedEmail {
  const safeWorkspace = escapeHtml(workspaceName);
  const subject = `Auto-reload turned off for ${workspaceName}`;
  const text = [
    `StoryOS AI credit auto-reload for ${workspaceName} failed too many times in a row and has been turned off.`,
    '',
    "This usually means the saved card was declined or needs updating (some banks require you to re-authorize off-session charges).",
    '',
    `Update your payment method: ${billingUrl}`,
    '',
    'Runs will pause once the current balance reaches zero until you top up or re-enable auto-reload.',
  ].join('\n');
  const html = renderBrandedEmail({
    heading: 'Auto-reload turned off',
    preheader: `Auto-reload for ${safeWorkspace} failed too many times and has been turned off.`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0 0 12px;">StoryOS AI credit auto-reload for <strong>${safeWorkspace}</strong> failed too many times in a row, so we've turned it off rather than keep retrying.</p>
      <p class="eo-muted" style="margin: 0 0 12px; color: ${LIGHT.textMuted}; font-size: 13px;">This usually means the saved card was declined or needs re-authorizing for off-session charges.</p>
      <p class="eo-muted" style="margin: 0; color: ${LIGHT.textMuted}; font-size: 13px;">Runs will pause once the current balance reaches zero until you top up or re-enable auto-reload.</p>
    `,
    cta: { label: 'Update payment method', url: billingUrl },
  });
  return { subject, text, html };
}

function renderInviteAccepted(
  workspaceName: string,
  memberEmail: string,
  role: string,
  membersUrl: string,
): RenderedEmail {
  const safeWorkspace = escapeHtml(workspaceName);
  const safeEmail = escapeHtml(memberEmail);
  const safeRole = escapeHtml(role);
  const subject = `${memberEmail} joined ${workspaceName}`;
  const text = [
    `${memberEmail} accepted your invite to ${workspaceName} as ${role}.`,
    '',
    `View members: ${membersUrl}`,
  ].join('\n');
  const html = renderBrandedEmail({
    heading: `${safeEmail} joined ${safeWorkspace}`,
    preheader: `${safeEmail} accepted your invite to ${safeWorkspace} as ${safeRole}.`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0;"><strong>${safeEmail}</strong> accepted your invite to <strong>${safeWorkspace}</strong> as a <strong>${safeRole}</strong>.</p>
    `,
    cta: { label: 'View members', url: membersUrl },
  });
  return { subject, text, html };
}

const ONBOARDING_NUDGE_COPY: Record<
  'guest_invited' | 'second_database' | 'form_published',
  { subject: string; heading: string; body: string; cta: string }
> = {
  guest_invited: {
    subject: 'Invite a client or teammate — it\'s free',
    heading: 'Invite a guest for free',
    body: "Viewers and guests are always free on StoryOS — any paying team can invite unlimited external collaborators at zero cost. If you're working with a client or contractor, give them their own scoped view instead of screen-sharing or exporting.",
    cta: 'Invite a guest',
  },
  second_database: {
    subject: 'Set up a second database',
    heading: 'Most teams use more than one database',
    body: 'A single database covers one thing well, but most StoryOS workspaces end up with a few — one per project, client, or process. Adding a second is a good next step if you\'re still finding your footing.',
    cta: 'Create a database',
  },
  form_published: {
    subject: 'Turn a database into a public form',
    heading: 'Collect submissions with a public form',
    body: "Any database can become a public form or client portal in a couple of clicks — no separate tool, and submissions land straight in your workspace. It's also how new visitors discover StoryOS when you share the link.",
    cta: 'Create a form',
  },
};

function renderOnboardingNudge(
  milestone: 'guest_invited' | 'second_database' | 'form_published',
  ctaUrl: string,
): RenderedEmail {
  const copy = ONBOARDING_NUDGE_COPY[milestone];
  const text = [`${copy.body}`, '', `${copy.cta}: ${ctaUrl}`].join('\n');
  const html = renderBrandedEmail({
    heading: copy.heading,
    preheader: copy.body,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0;">${escapeHtml(copy.body)}</p>
    `,
    cta: { label: copy.cta, url: ctaUrl },
  });
  return { subject: copy.subject, text, html };
}

function renderUsageThreshold(
  workspaceName: string,
  metricLabel: string,
  percentUsed: number,
  billingUrl: string,
): RenderedEmail {
  const safeWorkspace = escapeHtml(workspaceName);
  const safeMetric = escapeHtml(metricLabel);
  const subject = `${workspaceName} has used ${percentUsed}% of its ${metricLabel} for this month`;
  const text = [
    `${workspaceName} has used ${percentUsed}% of its monthly ${metricLabel} allowance.`,
    '',
    `Review your plan: ${billingUrl}`,
  ].join('\n');
  const html = renderBrandedEmail({
    heading: `${percentUsed}% of your ${safeMetric} allowance used`,
    preheader: `${safeWorkspace} has used ${percentUsed}% of its monthly ${safeMetric} allowance.`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0;"><strong>${safeWorkspace}</strong> has used <strong>${percentUsed}%</strong> of its monthly <strong>${safeMetric}</strong> allowance.</p>
    `,
    cta: { label: 'Review your plan', url: billingUrl },
  });
  return { subject, text, html };
}

const SALES_SIGNAL_COPY: Record<
  'free_seats_blocked' | 'pro_five_seats' | 'fifth_database',
  { subject: string; heading: string; body: (workspaceName: string) => string; cta: string }
> = {
  free_seats_blocked: {
    subject: 'Your team is outgrowing the Free plan',
    heading: 'Ready for another teammate?',
    body: (name) =>
      `You tried to add someone new to ${name}, but the Free plan tops out at 2 members. Pro removes that ceiling — seats beyond the first few are billed per member, so you only pay for the team you actually have.`,
    cta: 'Upgrade to Pro',
  },
  pro_five_seats: {
    subject: "You've outgrown Pro's per-seat pricing",
    heading: 'Business covers this team size for less',
    body: (name) =>
      `${name} just reached 5 members on Pro's per-seat pricing. Business includes 5 seats in its flat price — at this size it's the same team for less, not a bigger bill for more.`,
    cta: 'Compare plans',
  },
  fifth_database: {
    subject: 'Your workspace is growing',
    heading: "You're getting real use out of StoryOS",
    body: (name) =>
      `${name} has grown to 5 databases — that's the kind of workspace where a bit of help paying for it can be worth exploring, whether that's a plan with more headroom or just talking through what you're building.`,
    cta: 'See your options',
  },
};

function renderSalesSignal(
  workspaceName: string,
  reason: 'free_seats_blocked' | 'pro_five_seats' | 'fifth_database',
  billingUrl: string,
): RenderedEmail {
  const copy = SALES_SIGNAL_COPY[reason];
  const body = copy.body(workspaceName);
  const text = [body, '', `${copy.cta}: ${billingUrl}`].join('\n');
  const html = renderBrandedEmail({
    heading: copy.heading,
    preheader: body,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0;">${escapeHtml(body)}</p>
    `,
    cta: { label: copy.cta, url: billingUrl },
  });
  return { subject: copy.subject, text, html };
}

/** Ticket #1436 - one template for the four Time off approval emails: only the sentence and the button differ. */
function renderTimeOffRequest(i: Extract<EmailInput, { kind: 'time-off-request' }>): RenderedEmail {
  const who = i.deciderName ?? 'Your approver';
  const copy = {
    requested: { subject: `${i.personName} asked for time off: ${i.days}`, heading: 'Time off needs your answer', body: `${i.personName} asked for time off (${i.days}) in ${i.workspaceName}. It counts once you approve it.`, cta: 'Review the request' },
    reminder: { subject: `Reminder: ${i.personName}'s time off is still waiting for you`, heading: 'Still waiting for your answer', body: `${i.personName}'s request for ${i.days} in ${i.workspaceName} has waited three working days.`, cta: 'Review the request' },
    approved: { subject: `Your time off was approved: ${i.days}`, heading: 'Your time off was approved', body: `${who} approved your time off (${i.days}) in ${i.workspaceName}.`, cta: 'Open Time off' },
    declined: { subject: `Your time off was declined: ${i.days}`, heading: 'Your time off was declined', body: `${who} declined your time off (${i.days}) in ${i.workspaceName}.`, cta: 'Open Time off' },
  }[i.stage];
  const note = i.note ? `Note: ${i.note}` : '';
  const text = [copy.body, ...(note ? ['', note] : []), '', `${copy.cta}: ${i.url}`].join('\n');
  const html = renderBrandedEmail({
    heading: escapeHtml(copy.heading),
    preheader: copy.body,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi there,</p>
      <p style="margin: 0 0 12px;">${escapeHtml(copy.body)}</p>
      ${note ? `<p style="margin: 0;">${escapeHtml(note)}</p>` : ''}
    `,
    cta: { label: copy.cta, url: i.url },
  });
  return { subject: copy.subject, text, html };
}


/**
 * Ticket #1439 - the five Sign request emails. Plain about what this is: an electronic signature with an audit trail. The invite
 * and the reminder carry the signer's personal link, the code mail carries the six digits: all three are `sensitive`, so the
 * log-only driver prints no body for them.
 */
function renderSignRequest(i: Extract<EmailInput, { kind: 'sign-request' }>): RenderedEmail {
  const doc = i.documentTitle;
  const facts = [i.pages ? `${i.pages} ${i.pages === 1 ? 'page' : 'pages'}` : null, i.dueDate ? `sign by ${i.dueDate}` : null].filter(Boolean).join(' · ');
  const noAccount = 'You do not need an account. We will email you a six-digit code to confirm that this address is yours before you can sign.';
  const small = 'This is an electronic signature with an audit trail. Not expecting this? Ignore this email: nothing is signed until you confirm the code and sign.';
  const copy = (() => {
    switch (i.stage) {
      case 'invite':
        return { subject: `${i.requesterName} asks you to sign ${doc}`, heading: `${i.requesterName} asks you to sign`, lines: [`${i.requesterName} (${i.workspaceName}) asked you to sign "${doc}".`, ...(facts ? [facts] : []), ...(i.message ? [`Their note: ${i.message}`] : []), noAccount, small], cta: 'Review and sign', sensitive: true };
      case 'reminder':
        return { subject: `Reminder: ${i.requesterName} is waiting for your signature on ${doc}`, heading: 'Still waiting for your signature', lines: [`${i.requesterName} (${i.workspaceName}) is still waiting for you to sign "${doc}".`, ...(facts ? [facts] : []), noAccount, small], cta: 'Review and sign', sensitive: true };
      case 'code':
        return { subject: `Your code to sign ${doc}`, heading: 'Your signing code', lines: [`Your code is ${i.code}. It works for ${i.codeMinutes ?? 10} minutes and only for the link you opened.`, 'If you did not ask for it, ignore this email: nobody can sign without it.'], cta: null, sensitive: true };
      case 'declined':
        return { subject: `${i.declinedBy ?? 'A signer'} declined to sign ${doc}`, heading: `${i.declinedBy ?? 'A signer'} declined to sign`, lines: [`${i.declinedBy ?? 'A signer'} declined to sign "${doc}" in ${i.workspaceName}. The other links no longer work.`, ...(i.note ? [`Their note: ${i.note}`] : [])], cta: 'Open the record', sensitive: false };
      case 'completed':
        return { subject: `Signed by everyone: ${doc}`, heading: 'Everyone has signed', lines: [`"${doc}" (${i.workspaceName}) has been signed by every party.`, i.attachments?.length ? 'The sealed PDF is attached: the document, every signature and a signature certificate with the date, time and email of each signer. Keep it.' : 'The sealed PDF is being prepared and will be on the record.', 'This is an electronic signature with an audit trail.'], cta: i.url ? 'Open the record' : null, sensitive: false };
    }
  })();
  const text = [`Hi ${i.recipientName},`, '', ...copy.lines, ...(copy.cta && i.url ? ['', `${copy.cta}: ${i.url}`] : [])].join('\n');
  const html = renderBrandedEmail({
    heading: escapeHtml(copy.heading),
    preheader: copy.lines[0],
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hi ${escapeHtml(i.recipientName)},</p>
      ${copy.lines.map((l, n) => (i.stage === 'code' && n === 0 ? `<p style="margin: 0 0 12px; font-size: 28px; letter-spacing: 6px; font-weight: 700;">${escapeHtml(i.code ?? '')}</p><p style="margin: 0 0 12px;">It works for ${i.codeMinutes ?? 10} minutes and only for the link you opened.</p>` : `<p style="margin: 0 0 12px;">${escapeHtml(l)}</p>`)).join('')}
    `,
    ...(copy.cta && i.url ? { cta: { label: copy.cta, url: i.url } } : {}),
  });
  return { subject: copy.subject, text, html, ...(copy.sensitive ? { sensitive: true } : {}) };
}

/** One small render function per email kind (MN-103), each producing StoryOS's
 * branded HTML shell (MN-147) — the seam callers (invites/comments/auth) never
 * have to touch when the template changes. */
export function renderEmail(input: EmailInput): RenderedEmail {
  switch (input.kind) {
    case 'my-work-digest':
      return {
        subject: input.subject,
        html: input.html,
        text: input.text,
        // RFC 8058: a mail app's own Unsubscribe button POSTs to this URL; the same signed link the footer carries.
        headers: {
          'List-Unsubscribe': `<${input.unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      };
    case 'time-off-request':
      return renderTimeOffRequest(input);
    case 'sign-request':
      return renderSignRequest(input);
    case 'invite':
      return renderInvite(input.role, input.acceptUrl, input.workspaceName);
    case 'mention':
      return renderMention(input.actorName, input.recordTitle, input.excerpt, input.url);
    case 'record-changed':
      return renderRecordChanged(input.actorName, input.recordTitle, input.summary, input.url);
    case 'verify-email':
      return renderVerifyEmail(input.url);
    case 'reset-password':
      return renderResetPassword(input.url);
    case 'trial-reminder':
      return renderTrialReminder(input.workspaceName, input.daysRemaining, input.billingUrl);
    case 'auto-reload-failed':
      return renderAutoReloadFailed(input.workspaceName, input.billingUrl);
    case 'invite-accepted':
      return renderInviteAccepted(input.workspaceName, input.memberEmail, input.role, input.membersUrl);
    case 'onboarding-nudge':
      return renderOnboardingNudge(input.milestone, input.ctaUrl);
    case 'usage-threshold':
      return renderUsageThreshold(input.workspaceName, input.metricLabel, input.percentUsed, input.billingUrl);
    case 'sales-signal':
      return renderSalesSignal(input.workspaceName, input.reason, input.billingUrl);
  }
}
