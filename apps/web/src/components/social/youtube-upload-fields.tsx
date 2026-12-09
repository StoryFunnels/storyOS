'use client';

import Link from 'next/link';
import { Info } from 'lucide-react';
import type { Field } from '@/components/table-view/use-table-data';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  YOUTUBE_PRIVACY,
  YOUTUBE_TAGS_LIMIT,
  YOUTUBE_TITLE_LIMIT,
  isYoutubeNotEnabled,
  lengthFor,
  tagsLength,
  titleLength,
  videoFields,
  youtubeProblems,
  type YoutubePrivacy,
} from './post-social-model';
import { useSocialAccounts } from './use-social';

export interface YoutubeUploadValues {
  connection_id: string;
  account_id?: string;
  video_field_id?: string;
  title?: string;
  text: string;
  tags?: string;
  privacy?: YoutubePrivacy;
}

const hint = (over: boolean) => cn('text-meta tabular-nums', over ? 'font-medium text-error' : 'text-muted');

/**
 * Ticket #1359 (API: ticket #60) — what a YouTube upload needs: the channel (picked, never defaulted: nothing uploads to an unnamed one),
 * the attachment field holding the video, a title, the description, tags and privacy. Private is shown as the default and Public is a
 * deliberate choice. Each limit is YouTube's, and each missing piece is said beside its own field in the API's own terms.
 */
export function YoutubeUploadFields({
  ws,
  fields,
  value,
  onChange,
}: {
  ws: string;
  fields: Field[];
  value: YoutubeUploadValues;
  onChange: (patch: Partial<YoutubeUploadValues>) => void;
}) {
  const channels = useSocialAccounts(ws, value.connection_id, true);
  const problems = youtubeProblems(value, fields);
  const title = titleLength(value.title ?? '');
  const description = lengthFor('youtube_channel', value.text);
  const tags = tagsLength(value.tags ?? '');
  const message = channels.error instanceof Error ? channels.error.message : undefined;

  // The deployment switch is off: the API says so on the picker, and the target is not offered, only the reason.
  if (isYoutubeNotEnabled(message)) {
    return (
      <div className="flex items-start gap-1.5 rounded border border-border-default bg-hover px-2 py-1.5 text-meta text-muted" role="status">
        <Info className="mt-0.5 h-3 w-3 shrink-0" />
        <span>{message}. An administrator turns it on for this deployment.</span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <label className="flex flex-col gap-0.5 text-meta text-muted">
        <span>Channel</span>
        <select
          aria-label="Channel"
          aria-invalid={Boolean(problems.account_id)}
          className="h-7 rounded border border-border-default bg-card px-1 text-label text-ink"
          value={value.account_id ?? ''}
          disabled={!value.connection_id || channels.isPending}
          onChange={(e) => onChange({ account_id: e.target.value || undefined })}
        >
          <option value="">{channels.isPending && value.connection_id ? 'Loading channels…' : 'Choose a channel…'}</option>
          {(channels.data?.accounts ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {a.handle ? ` (${a.handle})` : ''}
            </option>
          ))}
        </select>
        {message && (
          <span className="text-error" role="alert">
            {message}
          </span>
        )}
        {(channels.data?.warnings ?? []).map((w) => (
          <span key={w.code} className="text-muted" role="status">
            {w.message}
          </span>
        ))}
        {!message && value.connection_id && problems.account_id && <span className="text-error">{problems.account_id}</span>}
      </label>

      <label className="flex flex-col gap-0.5 text-meta text-muted">
        <span>Video</span>
        <select
          aria-label="Video"
          aria-invalid={Boolean(problems.video_field_id)}
          className="h-7 rounded border border-border-default bg-card px-1 text-label text-ink"
          value={value.video_field_id ?? ''}
          onChange={(e) => onChange({ video_field_id: e.target.value || undefined })}
        >
          <option value="">Choose the field that holds the video…</option>
          {videoFields(fields).map((f) => (
            <option key={f.id} value={f.id}>
              {f.displayName} (first file)
            </option>
          ))}
        </select>
        {problems.video_field_id && <span className="text-error">{problems.video_field_id}</span>}
      </label>

      <label className="flex flex-col gap-0.5 text-meta text-muted">
        <span>Title</span>
        <Input
          className="h-7"
          aria-label="Title"
          aria-invalid={Boolean(problems.title)}
          placeholder="Title — {Field Name} fills in from the record"
          value={value.title ?? ''}
          onChange={(e) => onChange({ title: e.target.value || undefined })}
        />
        <span className={hint(title.over)} role="status">
          {title.length} / {YOUTUBE_TITLE_LIMIT}
          {problems.title && title.length > 0 ? ` — ${problems.title}` : ''}
        </span>
        {title.length === 0 && problems.title && <span className="text-error">{problems.title}</span>}
      </label>

      <label className="flex flex-col gap-0.5 text-meta text-muted">
        <span>Description</span>
        <Textarea
          size="sm"
          className="min-h-20"
          aria-label="Description"
          placeholder="Description — {Field Name} fills in from the record"
          value={value.text}
          onChange={(e) => onChange({ text: e.target.value })}
        />
        <span className={hint(description.over)} role="status">
          {description.length} / {description.limit} bytes{description.over ? ` — ${problems.text}` : ''}. Counts the text as typed; {'{fields}'} are
          filled in when it runs.
        </span>
      </label>

      <label className="flex flex-col gap-0.5 text-meta text-muted">
        <span>Tags (optional, comma separated)</span>
        <Input
          className="h-7"
          aria-label="Tags"
          aria-invalid={Boolean(problems.tags)}
          placeholder="launch, tutorial — {Field Name} fills in"
          value={value.tags ?? ''}
          onChange={(e) => onChange({ tags: e.target.value || undefined })}
        />
        <span className={hint(tags.over)} role="status">
          {tags.length} / {YOUTUBE_TAGS_LIMIT} for all the tags together
        </span>
      </label>

      <label className="flex flex-col gap-0.5 text-meta text-muted">
        <span>Who can watch</span>
        <select
          aria-label="Privacy"
          className="h-7 rounded border border-border-default bg-card px-1 text-label text-ink"
          value={value.privacy ?? 'private'}
          onChange={(e) => onChange({ privacy: e.target.value === 'private' ? undefined : (e.target.value as YoutubePrivacy) })}
        >
          {YOUTUBE_PRIVACY.map((p) => (
            <option key={p.value} value={p.value}>
              {p.value === 'private' ? 'Private (default)' : p.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

/** Shown in place of the YouTube fields when the account list has no YouTube connection to post through. */
export function YoutubeConnectNote({ ws, operatorConfig }: { ws: string; operatorConfig: boolean }) {
  return (
    <div className="flex items-start gap-1.5 rounded border border-border-default bg-hover px-2 py-1.5 text-meta text-muted">
      <Info className="mt-0.5 h-3 w-3 shrink-0" />
      {operatorConfig ? (
        <span>An administrator needs to add the YouTube app keys.</span>
      ) : (
        <span>
          To upload videos from here,{' '}
          <Link href={`/w/${ws}/settings/connections`} target="_blank" className="underline underline-offset-2 hover:no-underline">
            connect a YouTube account
          </Link>{' '}
          for uploads first.
        </span>
      )}
    </div>
  );
}
