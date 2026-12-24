import { isRecord } from './notion-types';
import type { Json, NtBlock } from './notion-types';

/**
 * Ticket #258 - THE ONE TABLE that says what each Notion block type becomes in StoryOS's editor (BlockNote 0.51), and the walk that applies it.
 * The reference page docs/architecture/notion-block-mapping.md is checked against `BLOCK_TABLE` by a test, so the page and the code cannot drift.
 *
 * THE RULE THE TICKET SETS: a block with no equivalent is DROPPED WITH A REPORT naming what was dropped and where in the source page, never
 * silently. Every block the walk READS lands in exactly one of three buckets, and the report states the three numbers:
 *   mapped    - it became the editor block of the same meaning.
 *   changed   - its CONTENT came across but not its form (a callout becomes a quote, columns are laid one under another, a bookmark becomes a
 *               link, a synced block's live link to its original is gone). Each kind is listed once with how many and where the first one was.
 *   dropped   - nothing of it came across. Each one is named with its page, its position in the page and its block id.
 * The children of a DROPPED block are not read (that would cost API calls for content that cannot land), and the report says so.
 *
 * THE NOTION-HOSTED FILE RULE: an image or file uploaded to Notion has an address that expires within the hour. The walk hands each one to
 * `env.file`, which fetches and stores it; the body gets the StoryOS file address, never Notion's. A file that cannot be fetched is dropped
 * from the body and named in the report. A file the author LINKED from elsewhere (`type: "external"`) is not Notion's, does not expire with
 * Notion, and is not fetched: it becomes a link in the text and is reported by host.
 */

export type HowMapped = 'mapped' | 'changed' | 'dropped';

export interface BlockRule {
  how: HowMapped;
  /** What it becomes, in the words the reference page and the preview use. */
  to: string;
  /** What is lost, when something is. */
  lost?: string;
}

export const BLOCK_TABLE: Record<string, BlockRule> = {
  paragraph: { how: 'mapped', to: 'paragraph' },
  heading_1: { how: 'mapped', to: 'heading level 1 (toggle headings stay toggles)' },
  heading_2: { how: 'mapped', to: 'heading level 2 (toggle headings stay toggles)' },
  heading_3: { how: 'mapped', to: 'heading level 3 (toggle headings stay toggles)' },
  bulleted_list_item: { how: 'mapped', to: 'bullet list item, with its nested items' },
  numbered_list_item: { how: 'mapped', to: 'numbered list item, with its nested items' },
  to_do: { how: 'mapped', to: 'checklist item (checked or not), with its nested items' },
  toggle: { how: 'mapped', to: 'toggle list item, with its body' },
  quote: { how: 'mapped', to: 'quote' },
  code: { how: 'mapped', to: 'code block, with its language', lost: 'a code block\'s caption' },
  divider: { how: 'mapped', to: 'divider' },
  image: { how: 'mapped', to: 'image, copied into StoryOS (an image linked from elsewhere becomes a link, and is reported)' },
  file: { how: 'mapped', to: 'file block, copied into StoryOS' },
  pdf: { how: 'mapped', to: 'file block, copied into StoryOS' },
  video: { how: 'mapped', to: 'video block, copied into StoryOS (a video hosted elsewhere, such as an embedded player, becomes a link)' },
  audio: { how: 'mapped', to: 'audio block, copied into StoryOS' },
  table: { how: 'mapped', to: 'table (the header row is kept)', lost: 'column widths and a header COLUMN' },
  table_row: { how: 'mapped', to: 'a row of the table' },
  child_page: { how: 'mapped', to: 'its own page in the sidebar, under this page (a page inside a database row is dropped and reported)' },
  callout: { how: 'changed', to: 'quote, with the callout\'s icon at the start of the text', lost: 'the box colour and background' },
  column_list: { how: 'changed', to: 'the columns one under another', lost: 'the side-by-side layout' },
  column: { how: 'changed', to: 'its blocks, in order, in the place of the column list', lost: 'the side-by-side layout' },
  bookmark: { how: 'changed', to: 'a paragraph with the link', lost: 'the preview card' },
  embed: { how: 'changed', to: 'a paragraph with the link', lost: 'the embedded view' },
  link_preview: { how: 'changed', to: 'a paragraph with the link', lost: 'the preview card' },
  equation: { how: 'changed', to: 'code block marked latex (the formula source, not a rendered formula)', lost: 'the rendering' },
  synced_block: { how: 'changed', to: 'its content, as ordinary blocks', lost: 'the live sync: an edit in one place no longer shows in the other' },
  child_database: { how: 'dropped', to: 'not imported inside the page', lost: 'an embedded database is not content of the page: select that database itself to import its rows' },
  link_to_page: { how: 'dropped', to: 'not imported', lost: 'a link to another page by id has no address to keep' },
  table_of_contents: { how: 'dropped', to: 'not imported', lost: 'it is generated from the headings, which come across' },
  breadcrumb: { how: 'dropped', to: 'not imported', lost: 'it is generated from the page tree' },
  template: { how: 'dropped', to: 'not imported', lost: 'a template button has no equivalent' },
  ai_block: { how: 'dropped', to: 'not imported', lost: 'an AI block has no equivalent' },
  unsupported: { how: 'dropped', to: 'not imported', lost: 'Notion\'s API does not describe it' },
};

/** Notion block types that are never fetched for their children, because their children are not page content. */
const NO_CHILDREN = new Set(['child_page', 'child_database', 'link_to_page', 'table_of_contents', 'breadcrumb', 'template', 'unsupported', 'ai_block']);

const MAX_DEPTH = 12;

// ───── what the walk returns ─────

export interface EditorBlock {
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: EditorBlock[];
}

export interface DroppedBlock {
  type: string;
  /** Where in the page: "block 3.2" is the second child of the third top-level block. */
  where: string;
  block_id: string;
  why: string;
}

export interface ChangedKind {
  type: string;
  count: number;
  where_first: string;
  how: string;
}

export interface BlockTally {
  mapped: number;
  changed: number;
  dropped: number;
}

export interface WalkResult {
  blocks: EditorBlock[];
  tally: BlockTally;
  dropped: DroppedBlock[];
  changed: ChangedKind[];
  /** `child_page` blocks met in the walk, in order (only when the walk is told to import them). */
  childPages: NtBlock[];
  files: { stored: number; kept_as_links: Array<{ where: string; host: string }>; failed: Array<{ where: string; name: string; why: string }> };
}

export type FileKind = 'image' | 'file' | 'pdf' | 'video' | 'audio';

export type FileOutcome =
  | { ok: true; url: string; name: string }
  | { ok: false; why: string };

export interface WalkEnv {
  /** The children of a block, in order (the caller reads and caches them; every call is counted by the API client). */
  children(block: NtBlock): Promise<NtBlock[]>;
  /** The children of the ORIGINAL a synced copy points at, or null when it cannot be read. */
  syncedOriginal(blockId: string): Promise<NtBlock[] | null>;
  /** Fetch and store a Notion-hosted file. Never called for a file linked from elsewhere. */
  file(input: { kind: FileKind; url: string; name: string; where: string }): Promise<FileOutcome>;
  /** `import`: a child_page is its own page (the caller makes it). `drop`: it is reported as dropped (a page inside a database row). */
  childPages: 'import' | 'drop';
}

// ───── rich text ─────

interface TextNode { type: 'text'; text: string; styles?: Record<string, unknown> }
interface LinkNode { type: 'link'; href: string; content: TextNode[] }
export type Inline = TextNode | LinkNode;

const COLORS = new Set(['gray', 'brown', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink']);

const safeHref = (h: unknown): string | null => (typeof h === 'string' && /^(https?:\/\/|mailto:)/i.test(h.trim()) ? h.trim() : null);

/** Notion rich text to BlockNote inline content: bold, italic, strike, underline, code, colours and links keep; mentions and equations become their plain text. */
export function inlineOf(rich: unknown): Inline[] {
  if (!Array.isArray(rich)) return [];
  const out: Inline[] = [];
  for (const item of rich) {
    if (!isRecord(item)) continue;
    const text = typeof item['plain_text'] === 'string' ? item['plain_text'] : '';
    if (text === '') continue;
    const a = isRecord(item['annotations']) ? item['annotations'] : {};
    const styles: Record<string, unknown> = {};
    if (a['bold'] === true) styles['bold'] = true;
    if (a['italic'] === true) styles['italic'] = true;
    if (a['strikethrough'] === true) styles['strike'] = true;
    if (a['underline'] === true) styles['underline'] = true;
    if (a['code'] === true || item['type'] === 'equation') styles['code'] = true;
    const color = typeof a['color'] === 'string' ? a['color'] : 'default';
    const base = color.replace(/_background$/, '');
    if (COLORS.has(base)) styles[color.endsWith('_background') ? 'backgroundColor' : 'textColor'] = base;
    const node: TextNode = { type: 'text', text, ...(Object.keys(styles).length ? { styles } : {}) };
    const textObj = isRecord(item['text']) ? item['text'] : {};
    const linkObj = isRecord(textObj['link']) ? textObj['link'] : {};
    const href = safeHref(item['href']) ?? safeHref(linkObj['url']);
    out.push(href ? { type: 'link', href, content: [node] } : node);
  }
  return out;
}

export const plainOf = (rich: unknown): string => (Array.isArray(rich) ? rich.filter(isRecord).map((r) => (typeof r['plain_text'] === 'string' ? r['plain_text'] : '')).join('') : '');

const linkParagraph = (url: string, label: string): EditorBlock => ({ type: 'paragraph', content: [{ type: 'link', href: url, content: [{ type: 'text', text: label || url }] }] });

// ───── the walk ─────

class Walk {
  readonly tally: BlockTally = { mapped: 0, changed: 0, dropped: 0 };
  readonly dropped: DroppedBlock[] = [];
  readonly changed = new Map<string, ChangedKind>();
  readonly childPages: NtBlock[] = [];
  readonly files: WalkResult['files'] = { stored: 0, kept_as_links: [], failed: [] };
  constructor(private readonly env: WalkEnv) {}

  private drop(b: NtBlock, where: string, why: string): void {
    this.tally.dropped++;
    this.dropped.push({ type: b.type, where, block_id: b.id, why });
  }

  private change(b: NtBlock, where: string): void {
    this.tally.changed++;
    const rule = BLOCK_TABLE[b.type];
    const how = `${rule?.to ?? 'changed'}${rule?.lost ? ` (lost: ${rule.lost})` : ''}`;
    const have = this.changed.get(b.type);
    if (have) have.count++;
    else this.changed.set(b.type, { type: b.type, count: 1, where_first: where, how });
  }

  /** A block whose form changes but content stays: counted, listed once per kind. */
  private noteChanged(b: NtBlock, where: string, how: string): void {
    this.tally.changed++;
    const key = `${b.type}:${how}`;
    const have = this.changed.get(key);
    if (have) have.count++;
    else this.changed.set(key, { type: b.type, count: 1, where_first: where, how });
  }

  async list(blocks: NtBlock[], prefix: number[], depth: number): Promise<EditorBlock[]> {
    const out: EditorBlock[] = [];
    for (let i = 0; i < blocks.length; i++) out.push(...(await this.one(blocks[i]!, [...prefix, i + 1], depth)));
    return out;
  }

  private async kids(b: NtBlock, at: number[], depth: number): Promise<EditorBlock[]> {
    if (!b.has_children || NO_CHILDREN.has(b.type)) return [];
    return this.list(await this.env.children(b), at, depth + 1);
  }

  private whereOf = (at: number[]) => `block ${at.join('.')}`;

  private async one(b: NtBlock, at: number[], depth: number): Promise<EditorBlock[]> {
    const where = this.whereOf(at);
    if (b.archived) return [];
    if (depth > MAX_DEPTH) {
      this.drop(b, where, `nested deeper than ${MAX_DEPTH} levels; neither it nor what is inside it was read`);
      return [];
    }
    const d = b.data;
    const rich = d['rich_text'];
    const withKids = async (block: EditorBlock): Promise<EditorBlock[]> => {
      const children = await this.kids(b, at, depth);
      return [{ ...block, ...(children.length ? { children } : {}) }];
    };
    switch (b.type) {
      case 'paragraph':
        this.tally.mapped++;
        return withKids({ type: 'paragraph', content: inlineOf(rich) });
      case 'heading_1': case 'heading_2': case 'heading_3':
        this.tally.mapped++;
        return withKids({ type: 'heading', props: { level: Number(b.type.slice(-1)), isToggleable: d['is_toggleable'] === true }, content: inlineOf(rich) });
      case 'bulleted_list_item':
        this.tally.mapped++;
        return withKids({ type: 'bulletListItem', content: inlineOf(rich) });
      case 'numbered_list_item':
        this.tally.mapped++;
        return withKids({ type: 'numberedListItem', content: inlineOf(rich) });
      case 'to_do':
        this.tally.mapped++;
        return withKids({ type: 'checkListItem', props: { checked: d['checked'] === true }, content: inlineOf(rich) });
      case 'toggle':
        this.tally.mapped++;
        return withKids({ type: 'toggleListItem', content: inlineOf(rich) });
      case 'quote':
        this.tally.mapped++;
        return withKids({ type: 'quote', content: inlineOf(rich) });
      case 'callout': {
        this.change(b, where);
        const icon = isRecord(d['icon']) && typeof d['icon']['emoji'] === 'string' ? `${d['icon']['emoji']} ` : '';
        const content = inlineOf(rich);
        return withKids({ type: 'quote', content: icon ? [{ type: 'text', text: icon }, ...content] : content });
      }
      case 'code': {
        this.tally.mapped++;
        const lang = typeof d['language'] === 'string' && d['language'] !== 'plain text' ? d['language'].toLowerCase() : '';
        return [{ type: 'codeBlock', props: { language: lang }, content: [{ type: 'text', text: plainOf(rich) }] }];
      }
      case 'equation':
        this.change(b, where);
        return [{ type: 'codeBlock', props: { language: 'latex' }, content: [{ type: 'text', text: typeof d['expression'] === 'string' ? d['expression'] : '' }] }];
      case 'divider':
        this.tally.mapped++;
        return [{ type: 'divider' }];
      case 'image': case 'file': case 'pdf': case 'video': case 'audio':
        return this.fileBlock(b, where);
      case 'bookmark': case 'embed': case 'link_preview': {
        const url = typeof d['url'] === 'string' ? d['url'] : '';
        if (!safeHref(url)) {
          this.drop(b, where, 'it has no web address to keep');
          return [];
        }
        this.change(b, where);
        return [linkParagraph(url, plainOf(d['caption']))];
      }
      case 'table': {
        this.tally.mapped++;
        const rows = b.has_children ? await this.env.children(b) : [];
        const body = rows.filter((r) => r.type === 'table_row' && !r.archived);
        this.tally.mapped += body.length;
        const cells = (r: NtBlock) => (Array.isArray(r.data['cells']) ? r.data['cells'] : []).map((c) => inlineOf(c));
        const width = Math.max(1, d['table_width'] === undefined ? 0 : Number(d['table_width']) || 0, ...body.map((r) => cells(r).length));
        const padded = body.map((r) => ({ cells: [...cells(r), ...Array.from({ length: Math.max(0, width - cells(r).length) }, () => [] as Inline[])] }));
        if (padded.length === 0) padded.push({ cells: Array.from({ length: width }, () => [] as Inline[]) });
        return [{ type: 'table', content: { type: 'tableContent', ...(d['has_column_header'] === true ? { headerRows: 1 } : {}), rows: padded } }];
      }
      case 'table_row':
        // Only reached when a row sits outside a table: the table case reads its own rows.
        this.drop(b, where, 'a table row outside a table');
        return [];
      case 'column_list': {
        this.change(b, where);
        return this.kids(b, at, depth);
      }
      case 'column': {
        this.change(b, where);
        return this.kids(b, at, depth);
      }
      case 'synced_block': {
        const from = isRecord(d['synced_from']) && typeof d['synced_from']['block_id'] === 'string' ? d['synced_from']['block_id'] : null;
        if (from === null) {
          this.change(b, where);
          return this.kids(b, at, depth);
        }
        const original = await this.env.syncedOriginal(from);
        if (!original) {
          this.drop(b, where, 'a synced copy whose original is not shared with the integration, so its content cannot be read');
          return [];
        }
        this.noteChanged(b, where, 'a synced copy: the original\'s content, as ordinary blocks (the live sync is gone)');
        return this.list(original, at, depth + 1);
      }
      case 'child_page':
        if (this.env.childPages === 'import') {
          this.tally.mapped++;
          this.childPages.push(b);
        } else {
          this.drop(b, where, 'a page inside a database row\'s page: only the row\'s own text is imported');
        }
        return [];
      default: {
        const rule = BLOCK_TABLE[b.type];
        this.drop(b, where, rule?.lost ?? `the block type "${b.type.slice(0, 40)}" is not in the mapping table`);
        return [];
      }
    }
  }

  private async fileBlock(b: NtBlock, where: string): Promise<EditorBlock[]> {
    const d = b.data;
    const kind = b.type as FileKind;
    const caption = plainOf(d['caption']);
    const source = d['type'] === 'file' && isRecord(d['file']) ? d['file'] : d['type'] === 'external' && isRecord(d['external']) ? d['external'] : null;
    const url = source && typeof source['url'] === 'string' ? source['url'] : '';
    if (!url) {
      this.drop(b, where, 'it has no address');
      return [];
    }
    const name = (typeof d['name'] === 'string' && d['name'] ? d['name'] : decodeURIComponent(url.split('?')[0]!.split('/').pop() ?? '') || kind).slice(0, 200);
    if (d['type'] === 'external') {
      let host = 'unknown host';
      try { host = new URL(url).host; } catch { /* keep the word */ }
      this.files.kept_as_links.push({ where, host });
      this.noteChanged(b, where, 'a file linked from another site (not uploaded to Notion): kept as a link, not copied');
      return [linkParagraph(url, caption || name)];
    }
    const got = await this.env.file({ kind, url, name, where });
    if (!got.ok) {
      this.files.failed.push({ where, name, why: got.why });
      this.drop(b, where, `the ${kind} "${name}" could not be copied: ${got.why}`);
      return [];
    }
    this.files.stored++;
    this.tally.mapped++;
    const props = { url: got.url, name: got.name, caption };
    return [kind === 'image' ? { type: 'image', props: { ...props, showPreview: true } } : kind === 'video' ? { type: 'video', props } : kind === 'audio' ? { type: 'audio', props } : { type: 'file', props }];
  }
}

/** Convert one page's body (its top-level blocks) with the table above. */
export async function walkBlocks(top: NtBlock[], env: WalkEnv): Promise<WalkResult> {
  const w = new Walk(env);
  const blocks = await w.list(top, [], 0);
  return { blocks, tally: w.tally, dropped: w.dropped, changed: [...w.changed.values()], childPages: w.childPages, files: w.files };
}

/** The canonical text of a body, for the "was it edited since the import" hash: keys sorted, so jsonb's own key order cannot make two equal bodies differ. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (isRecord(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Json)[k])]));
    return v;
  };
  return JSON.stringify(norm(value));
}
