/**
 * Transactional email kinds (MN-103). Each variant carries exactly the data its
 * template needs — no raw subject/body at the call site — so the rendering
 * (templates.ts) is the only place that knows what an email says, and MN-147
 * (branded HTML) can swap that layer out without touching any call site below.
 */
export type EmailInput =
  | {
      /** Ticket #1251 — the My work digest. Rendered by `my-work-digest/digest-render.ts` (the template is long and has its own tests);
       * this kind only carries the finished message and the one-click unsubscribe URL for the List-Unsubscribe headers. */
      kind: 'my-work-digest';
      to: string;
      subject: string;
      html: string;
      text: string;
      unsubscribeUrl: string;
    }
  | {
      /** Ticket #1436 - Time off approvals: a request waits for you, a request was decided, or a request has waited 3 working days. */
      kind: 'time-off-request';
      to: string;
      stage: 'requested' | 'approved' | 'declined' | 'reminder';
      /** Who the days are for (the requester), and the days in words ("13 Jan - 15 Jan"). */
      personName: string;
      days: string;
      /** Who decided (approved/declined only). */
      deciderName?: string;
      note?: string;
      workspaceName: string;
      url: string;
    }
  | { kind: 'invite'; to: string; role: string; acceptUrl: string; workspaceName: string }
  | {
      kind: 'mention';
      to: string;
      actorName: string;
      recordTitle: string;
      excerpt: string;
      url: string;
    }
  | {
      /** #273 — a watcher's `record_changed` notification, mailed. */
      kind: 'record-changed';
      to: string;
      actorName: string;
      recordTitle: string;
      /** `RecordsService.renderChangeSummary`'s output — "Field: a → b · …",
       *  possibly empty (a change with nothing summarizable still watches). */
      summary: string;
      url: string;
    }
  | { kind: 'verify-email'; to: string; url: string }
  | { kind: 'reset-password'; to: string; url: string }
  | {
      /** Day-23/day-29 proactive trial-expiry heads-up (#263). */
      kind: 'trial-reminder';
      to: string;
      workspaceName: string;
      daysRemaining: number;
      billingUrl: string;
    }
  | {
      /** Auto-reload's off-session charge exhausted its retries and was
       * disabled (#265) — sent once per disablement, not per failed attempt. */
      kind: 'auto-reload-failed';
      to: string;
      workspaceName: string;
      billingUrl: string;
    }
  | {
      /** #650 AC3 — sent to the inviter when their invite is accepted. */
      kind: 'invite-accepted';
      to: string;
      workspaceName: string;
      memberEmail: string;
      role: string;
      membersUrl: string;
    }
  | {
      /** #650 AC1 — a workspace hasn't reached one of three real activation
       * milestones (see OnboardingNudgeService); one kind, one `milestone`
       * discriminant, since the three only differ in copy/CTA, not shape. */
      kind: 'onboarding-nudge';
      to: string;
      milestone: 'guest_invited' | 'second_database' | 'form_published';
      ctaUrl: string;
    }
  | {
      /** #650 AC3 — a metered usage counter crossed a warn-before-the-cap
       * threshold (see EntitlementsService.recordNonAiRun). Sent once per
       * metric per billing period, at the exact call whose atomic increment
       * lands on the threshold count. */
      kind: 'usage-threshold';
      to: string;
      workspaceName: string;
      metricLabel: string;
      percentUsed: number;
      billingUrl: string;
    }
  | {
      /** #650 AC2 — a workspace's usage pattern looks like a Business/
       * Enterprise-track account (see SalesSignalService). Soft and
       * informational, never a hard paywall; sent once per workspace
       * lifetime, to its admin(s). `reason` picks the copy — the three
       * triggers differ in what happened, not in tone or CTA. */
      kind: 'sales-signal';
      to: string;
      workspaceName: string;
      reason: 'free_seats_blocked' | 'pro_five_seats' | 'fifth_database';
      billingUrl: string;
    };

export type EmailKind = EmailInput['kind'];

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  /** Extra message headers (ticket #1251). */
  headers?: Record<string, string>;
}
