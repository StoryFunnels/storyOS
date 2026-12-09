import { formatDateTime } from '@/lib/format';
import type { PublishState, SocialPublish } from './use-social';

/**
 * Ticket #1359 (from ticket #42, upload progress from #60) — what the record's Publishing card says, as plain functions so the wording is
 * testable and the card holds only layout. Everything comes from `GET .../records/{rec}/social-publishes`; the API already chose
 * the sentences for failures, so they are shown as they came and never rebuilt from a code.
 */
export const CHANNEL_LABEL: Record<string, string> = {
  linkedin: 'LinkedIn',
  x: 'X',
  youtube: 'YouTube',
  facebook: 'Facebook',
  instagram: 'Instagram',
};

export function channelLabel(channel: string): string {
  return CHANNEL_LABEL[channel] ?? channel.charAt(0).toUpperCase() + channel.slice(1);
}

export const STATE_LABEL: Record<PublishState, string> = {
  awaiting_approval: 'Waiting for approval',
  sent_back: 'Sent back',
  expired: 'Approval expired',
  queued: 'Queued',
  running: 'Uploading',
  published: 'Published',
  failed: 'Failed',
};

/** A non-video channel is "Posting", not "Uploading". */
export function stateLabel(p: Pick<SocialPublish, 'state' | 'channel' | 'will_retry'>): string {
  if (p.state === 'running') return p.channel === 'youtube' ? 'Uploading' : 'Posting';
  if (p.state === 'queued' && p.will_retry) return 'Waiting to try again';
  return STATE_LABEL[p.state];
}

/** Whole percent of the upload that is sent; null when there is no upload in progress to show. */
export function progressPercent(progress: SocialPublish['progress']): number | null {
  if (!progress || progress.total_bytes <= 0) return null;
  return Math.min(100, Math.max(0, Math.floor((progress.sent_bytes / progress.total_bytes) * 100)));
}

/** The sentence under a row that is waiting for its next attempt (a quota wait among them); null when it is not waiting. */
export function nextAttemptSentence(p: Pick<SocialPublish, 'state' | 'will_retry' | 'next_attempt_at'>): string | null {
  if (p.state !== 'queued' || !p.will_retry || !p.next_attempt_at) return null;
  const when = formatDateTime(p.next_attempt_at);
  return when ? `Will try again ${when}.` : null;
}

/** "Try again" only when the API says THIS person can: it is computed for the caller, so a viewer is never shown a button that would 403. */
export function showTryAgain(p: Pick<SocialPublish, 'state' | 'can_retry' | 'publish_id'>): boolean {
  return p.state === 'failed' && p.can_retry === true && Boolean(p.publish_id);
}

/** Where the account is named: the connection's name, else the channel id the API gives for a channel. */
export function accountName(p: Pick<SocialPublish, 'account'>): string | null {
  return p.account.connection_name ?? p.account.account_id ?? null;
}

/** The link to the published thing, only for a published row, and only when it is a web address. */
export function publishedLink(p: Pick<SocialPublish, 'state' | 'post_url'>): string | null {
  if (p.state !== 'published' || !p.post_url) return null;
  return /^https?:\/\//i.test(p.post_url) ? p.post_url : null;
}
