import * as twitterText from 'twitter-text';
import type { Field } from '@/components/table-view/use-table-data';

/**
 * Ticket #826 — the rules behind the post_social editor and the approval preview, as plain
 * functions so they are testable and cannot drift between the two surfaces.
 */
/**
 * `twitter-text` is CommonJS. Node's ESM interop (the unit tests) exposes `parseTweet` as a named
 * export; webpack's browser bundle exposes it only on the default/namespace object, where a plain
 * `import { parseTweet }` is `undefined` and the preview crashed on first render. Resolve it from
 * whichever shape the bundler gave us.
 */
type TweetParser = (text: string) => { weightedLength: number };
const parseTweet: TweetParser = (
  (twitterText as unknown as { parseTweet?: TweetParser; default?: { parseTweet?: TweetParser } }).parseTweet ??
  (twitterText as unknown as { default?: { parseTweet?: TweetParser } }).default?.parseTweet
) as TweetParser;

export type SocialTarget = 'linkedin_org' | 'linkedin_member' | 'x' | 'youtube_channel';

export const TARGET_LABEL: Record<SocialTarget, string> = {
  linkedin_org: 'LinkedIn company page',
  linkedin_member: 'LinkedIn profile',
  x: 'X',
  youtube_channel: 'YouTube channel',
};

/** The provider a target posts through. Mirrors the server's own save-time check (actions.service.ts). */
export function providerForTarget(target: SocialTarget): 'linkedin' | 'x' | 'youtube' {
  if (target === 'youtube_channel') return 'youtube';
  return target === 'x' ? 'x' : 'linkedin';
}

/** The targets a connection of this provider can post as. */
export function targetsFor(provider: string): SocialTarget[] {
  if (provider === 'x') return ['x'];
  if (provider === 'linkedin') return ['linkedin_org', 'linkedin_member'];
  if (provider === 'youtube') return ['youtube_channel'];
  return [];
}

/** For YouTube the text is the DESCRIPTION, which YouTube limits in BYTES (5000), not characters; `lengthFor` counts bytes for it. */
export const TARGET_LIMIT: Record<SocialTarget, number> = { linkedin_org: 3000, linkedin_member: 3000, x: 280, youtube_channel: 5000 };

export interface LengthReading {
  length: number;
  limit: number;
  over: boolean;
}

/**
 * How long the text is for the chosen target. X is measured the way X measures it (weighted:
 * a link counts 23, many scripts and emoji count 2), the same function the API uses. This reads
 * the TEMPLATE as typed; `{Field}` tokens are filled in when the post is rendered, so the server's
 * render-time check stays the authority.
 */
export function lengthFor(target: SocialTarget, text: string): LengthReading {
  const limit = TARGET_LIMIT[target];
  const length = target === 'x' ? parseTweet(text).weightedLength : target === 'youtube_channel' ? new TextEncoder().encode(text).length : text.length;
  return { length, limit, over: length > limit };
}

/** Attachment fields, for the image the post carries (its first attachment is what is published). */
export function mediaFields(fields: Field[]): Field[] {
  return fields.filter((f) => f.type === 'attachment');
}

/** Where the published post's URL is written back, and the dedup key: a url or text field. */
export function resultFields(fields: Field[]): Field[] {
  return fields.filter((f) => (f.type === 'url' || f.type === 'text') && !f.isSystem);
}

export interface PostAttachment {
  id: string;
  filename: string;
  mime: string;
  has_thumbnail: boolean;
}

/**
 * The image that WILL go out: the media field's FIRST attachment on the record, read at the moment
 * of looking, because the executor attaches at publish time rather than freezing the file into the
 * approval. A preview of what was attached at compose time would be a different, wrong answer.
 */
export function imageThatWillBePublished(
  value: unknown,
): { attachment: PostAttachment; extra: number } | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const [first, ...rest] = value as PostAttachment[];
  return first ? { attachment: first, extra: rest.length } : null;
}

export interface PostSnapshot {
  type: 'post_social';
  connection_id: string;
  target: SocialTarget;
  text: string;
  link?: string;
  media_field_id?: string;
}

/**
 * The post an approval holds, or null if it holds anything else. An approval's `action_snapshot` is
 * `{ ctx, action }` — the action is one level down, which a first draft of the preview got wrong and
 * which only a live approval revealed (it would have rendered for nobody).
 */
export function postSnapshotOf(approval: { action_snapshot?: { action?: { type?: string } } | null } | undefined): PostSnapshot | null {
  const action = approval?.action_snapshot?.action;
  return action?.type === 'post_social' ? (action as unknown as PostSnapshot) : null;
}

/**
 * Ticket #1359 — the YouTube upload target (API: ticket #60). Limits are YouTube's, as the API states them: a title is 100
 * characters AFTER `{tokens}` are filled in, the description 5000 BYTES, the tags 500 characters in all. Like `lengthFor`, these read the
 * template as typed; the server's render-time check stays the authority.
 */
export const YOUTUBE_TITLE_LIMIT = 100;
export const YOUTUBE_TAGS_LIMIT = 500;

export function titleLength(title: string): LengthReading {
  const length = [...title].length;
  return { length, limit: YOUTUBE_TITLE_LIMIT, over: length > YOUTUBE_TITLE_LIMIT };
}

export function tagsLength(tags: string): LengthReading {
  const length = [...tags].length;
  return { length, limit: YOUTUBE_TAGS_LIMIT, over: length > YOUTUBE_TAGS_LIMIT };
}

export type YoutubePrivacy = 'private' | 'unlisted' | 'public';

/** Private first and the default: an unset privacy IS private on the server, so the form never shows anything else as the starting point. */
export const YOUTUBE_PRIVACY: Array<{ value: YoutubePrivacy; label: string }> = [
  { value: 'private', label: 'Private' },
  { value: 'unlisted', label: 'Unlisted' },
  { value: 'public', label: 'Public — anyone can watch' },
];

/** What an unset approval means for an upload (the server's `heldWhenUnset`): a private upload goes straight out, the others wait. */
export function youtubeApprovalSentence(requireApproval: boolean | undefined): string {
  if (requireApproval === true) return 'Every upload waits for approval, private ones too.';
  if (requireApproval === false) return 'Uploads go out without waiting for approval.';
  return 'Private uploads go straight out. Unlisted and public uploads wait for approval.';
}

/** The YouTube sentence the API gives when the deployment switch is off, on the picker and on save. It is the signal the target is not offered. */
export const YOUTUBE_NOT_ENABLED = 'YouTube publishing is not enabled on this deployment yet';

export function isYoutubeNotEnabled(message: string | undefined): boolean {
  return Boolean(message && message.includes(YOUTUBE_NOT_ENABLED));
}

export const YOUTUBE_OPERATOR_SENTENCE = 'An administrator needs to add the YouTube app keys.';

/** Attachment fields hold the video: the same kind of field the image uses, named for what it is here. */
export function videoFields(fields: Field[]): Field[] {
  return fields.filter((f) => f.type === 'attachment');
}

export interface YoutubeDraft {
  account_id?: string;
  video_field_id?: string;
  title?: string;
  text: string;
  tags?: string;
}

export type YoutubeProblemField = 'account_id' | 'video_field_id' | 'title' | 'text' | 'tags';

/**
 * The 422s the API gives a YouTube upload at save (ticket #60), found while the person is still typing and said BESIDE the field they belong
 * to. It mirrors the server's conditions (names the channel; needs a video; the video field must be an attachment field of this database;
 * needs a title; the three limits); the server stays the authority and its own sentence still shows if it disagrees.
 */
export function youtubeProblems(draft: YoutubeDraft, fields: Field[]): Partial<Record<YoutubeProblemField, string>> {
  const out: Partial<Record<YoutubeProblemField, string>> = {};
  if (!draft.account_id) out.account_id = 'Choose the channel. Nothing is uploaded to an unnamed channel.';
  if (!draft.video_field_id) out.video_field_id = 'Choose the attachment field that holds the video.';
  else if (!videoFields(fields).some((f) => f.id === draft.video_field_id)) out.video_field_id = 'That must be an attachment field on this database.';
  if (!draft.title || draft.title.trim() === '') out.title = 'Add a title.';
  else if (titleLength(draft.title).over) out.title = `Over YouTube's ${YOUTUBE_TITLE_LIMIT} character limit.`;
  if (lengthFor('youtube_channel', draft.text).over) out.text = `Over YouTube's ${TARGET_LIMIT.youtube_channel} byte limit for a description.`;
  if (draft.tags && tagsLength(draft.tags).over) out.tags = `Over YouTube's ${YOUTUBE_TAGS_LIMIT} character limit for all the tags together.`;
  return out;
}
