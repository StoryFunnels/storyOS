import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PublishRow } from './publishing-card';
import { accountName, channelLabel, nextAttemptSentence, progressPercent, publishedLink, showTryAgain, stateLabel } from './publishing-model';
import { RETRY_BODY, type SocialPublish } from './use-social';

const base: SocialPublish = {
  channel: 'youtube',
  target: 'youtube_channel',
  account: { connection_id: 'c1', connection_name: 'Studio channel', account_id: 'UC' + 'a'.repeat(22) },
  state: 'running',
  publish_id: 'p1',
  attempt: 1,
  max_attempts: 5,
  next_attempt_at: null,
  will_retry: false,
  error: null,
  post_url: null,
  progress: null,
  can_retry: false,
  updated_at: '2026-12-09T10:00:00.000Z',
};
const html = (over: Partial<SocialPublish>, retrying = false, retryError: string | null = null) =>
  renderToStaticMarkup(createElement(PublishRow, { p: { ...base, ...over }, onRetry: () => {}, retrying, retryError }));

describe('the Publishing card wording (ticket #1359)', () => {
  it('names the channel and the state; a video is "Uploading", a post "Posting"', () => {
    expect(channelLabel('youtube')).toBe('YouTube');
    expect(channelLabel('mastodon')).toBe('Mastodon');
    expect(stateLabel({ state: 'running', channel: 'youtube', will_retry: false })).toBe('Uploading');
    expect(stateLabel({ state: 'running', channel: 'x', will_retry: false })).toBe('Posting');
    expect(stateLabel({ state: 'queued', channel: 'youtube', will_retry: true })).toBe('Waiting to try again');
    expect(stateLabel({ state: 'awaiting_approval', channel: 'youtube', will_retry: false })).toBe('Waiting for approval');
  });
  it('turns bytes sent into a whole percent, clamped, and nothing when there is no upload', () => {
    expect(progressPercent({ sent_bytes: 25, total_bytes: 100 })).toBe(25);
    expect(progressPercent({ sent_bytes: 99.9, total_bytes: 100 })).toBe(99);
    expect(progressPercent({ sent_bytes: 500, total_bytes: 100 })).toBe(100);
    expect(progressPercent(null)).toBeNull();
    expect(progressPercent({ sent_bytes: 5, total_bytes: 0 })).toBeNull();
  });
  it('Try again only when the API says this person can, and only for a failed row that has something to retry', () => {
    expect(showTryAgain({ state: 'failed', can_retry: true, publish_id: 'p1' })).toBe(true);
    expect(showTryAgain({ state: 'failed', can_retry: false, publish_id: 'p1' })).toBe(false);
    expect(showTryAgain({ state: 'running', can_retry: true, publish_id: 'p1' })).toBe(false);
    expect(showTryAgain({ state: 'failed', can_retry: true, publish_id: null })).toBe(false);
  });
  it('links only a published row, and only to a web address', () => {
    expect(publishedLink({ state: 'published', post_url: 'https://youtu.be/abc' })).toBe('https://youtu.be/abc');
    expect(publishedLink({ state: 'running', post_url: 'https://youtu.be/abc' })).toBeNull();
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.com', null]) expect(publishedLink({ state: 'published', post_url: bad })).toBeNull();
  });
  it('says when a waiting attempt will run (a quota wait among them), and says nothing otherwise', () => {
    expect(nextAttemptSentence({ state: 'queued', will_retry: true, next_attempt_at: '2026-12-10T08:00:00.000Z' })).toMatch(/^Will try again .+\.$/);
    expect(nextAttemptSentence({ state: 'queued', will_retry: false, next_attempt_at: '2026-12-10T08:00:00.000Z' })).toBeNull();
    expect(nextAttemptSentence({ state: 'running', will_retry: true, next_attempt_at: '2026-12-10T08:00:00.000Z' })).toBeNull();
  });
  it('names the account by its connection, else by the channel id', () => {
    expect(accountName(base)).toBe('Studio channel');
    expect(accountName({ account: { connection_id: null, connection_name: null, account_id: 'UCx' } })).toBe('UCx');
    expect(accountName({ account: { connection_id: null, connection_name: null, account_id: null } })).toBeNull();
  });
});

describe('a Publishing row (ticket #1359 AC2)', () => {
  it('shows the progress bar with sent of total while uploading', () => {
    const out = html({ progress: { sent_bytes: 5 * 1024 * 1024, total_bytes: 20 * 1024 * 1024 } });
    expect(out).toContain('role="progressbar"');
    expect(out).toContain('aria-valuenow="25"');
    expect(out).toContain('Uploading');
    expect(out).not.toContain('Try again');
  });
  it('shows the video link when published, with no progress bar', () => {
    const out = html({ state: 'published', post_url: 'https://youtu.be/abc', progress: null });
    expect(out).toContain('href="https://youtu.be/abc"');
    expect(out).toContain('Watch on YouTube');
    expect(out).toContain('rel="noopener noreferrer"');
    expect(out).not.toContain('progressbar');
  });
  it("shows the API's own sentence for a failure, and Try again ONLY when can_retry is true", () => {
    const err = { code: 'quota_exceeded', message: "YouTube's daily upload quota is used up; it resets at midnight Pacific." };
    const yes = html({ state: 'failed', error: err, can_retry: true });
    expect(yes).toContain(err.message.replace("'", '&#x27;'));
    expect(yes).toContain('>Try again<');
    const no = html({ state: 'failed', error: err, can_retry: false });
    expect(no).toContain('daily upload quota');
    expect(no).not.toContain('Try again');
  });
  it('shows the retry that is in flight and its refusal', () => {
    const failed = { state: 'failed' as const, error: { code: 'x', message: 'Boom.' }, can_retry: true };
    expect(html(failed, true)).toContain('Trying again…');
    expect(html(failed, false, 'It already went out.')).toContain('It already went out.');
  });
  it('shows the next attempt time while a quota wait is scheduled', () => {
    const out = html({ state: 'queued', will_retry: true, next_attempt_at: '2026-12-10T08:00:00.000Z' });
    expect(out).toContain('Waiting to try again');
    expect(out).toContain('Will try again');
  });
});

describe('the retry request (ticket #1359)', () => {
  it('sends an object body, because the API rejects a missing one with 422', () => {
    expect(RETRY_BODY).toEqual({});
    expect(typeof RETRY_BODY).toBe('object');
  });
});
