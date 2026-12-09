'use client';

import { SECTION_LABEL } from '@/components/entity/section-label';
import { formatBytes } from '@/components/table-view/attachment-cell';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { accountName, channelLabel, nextAttemptSentence, progressPercent, publishedLink, showTryAgain, stateLabel } from './publishing-model';
import { useRetryPublish, usePublishes, type SocialPublish } from './use-social';

export function PublishRow({ p, onRetry, retrying, retryError }: { p: SocialPublish; onRetry: () => void; retrying: boolean; retryError: string | null }) {
  const percent = progressPercent(p.progress);
  const link = publishedLink(p);
  const wait = nextAttemptSentence(p);
  const account = accountName(p);
  return (
    <li className="flex flex-col gap-1 border-t border-border-default py-2 first:border-t-0">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-body font-medium text-ink">{channelLabel(p.channel)}</span>
        {account && <span className="min-w-0 truncate text-label text-muted">{account}</span>}
        <span
          className={cn('ml-auto text-label', p.state === 'failed' ? 'font-medium text-error' : p.state === 'published' ? 'text-ink' : 'text-muted')}
        >
          {stateLabel(p)}
        </span>
      </div>
      {percent !== null && p.progress && (
        <div className="flex flex-col gap-0.5">
          <div
            role="progressbar"
            aria-label="Upload progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="h-1 overflow-hidden rounded-full bg-hover"
          >
            <div className="h-full bg-ink" style={{ width: `${percent}%` }} />
          </div>
          <span className="text-meta tabular-nums text-muted">
            {formatBytes(p.progress.sent_bytes)} of {formatBytes(p.progress.total_bytes)}
          </span>
        </div>
      )}
      {link && (
        <a href={link} target="_blank" rel="noopener noreferrer" className="w-fit text-label text-info underline underline-offset-2 hover:no-underline">
          {p.channel === 'youtube' ? 'Watch on YouTube' : `Open on ${channelLabel(p.channel)}`}
        </a>
      )}
      {p.state === 'failed' && p.error && (
        <p className="text-label text-error" role="alert">
          {p.error.message}
        </p>
      )}
      {wait && <p className="text-label text-muted">{wait}</p>}
      {p.state === 'failed' && showTryAgain(p) && (
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" disabled={retrying} onClick={onRetry}>
            {retrying ? 'Trying again…' : 'Try again'}
          </Button>
          {retryError && (
            <span className="text-label text-error" role="alert">
              {retryError}
            </span>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Ticket #1359 (from ticket #42) — what a record's posts and uploads to LinkedIn, X and YouTube did: waiting for approval, uploading with its
 * progress, published with the link, or failed with the API's own sentence and, only when the API says this person can, Try again.
 * It shows nothing at all for a record nothing was ever published from.
 */
export function PublishingCard({ ws, db, rec }: { ws: string; db: string; rec: string }) {
  const publishes = usePublishes(ws, db, rec);
  const retry = useRetryPublish(ws, db, rec);
  const items = publishes.data ?? [];
  if (items.length === 0) return null;
  return (
    <section aria-label="Publishing" className="mb-1.5 rounded-[var(--radius-card)] border border-border-default bg-card px-3 py-2">
      <h2 className={cn(SECTION_LABEL, 'mb-1')}>Publishing</h2>
      <ul>
        {items.map((p) => (
          <PublishRow
            key={`${p.target}:${p.account.account_id ?? p.account.connection_id ?? ''}:${p.publish_id ?? p.updated_at}`}
            p={p}
            retrying={retry.isPending && retry.variables === p.publish_id}
            retryError={retry.isError && retry.variables === p.publish_id ? (retry.error as Error).message : null}
            onRetry={() => p.publish_id && retry.mutate(p.publish_id)}
          />
        ))}
      </ul>
    </section>
  );
}
