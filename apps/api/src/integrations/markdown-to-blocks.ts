/**
 * Minimal markdown → BlockNote block JSON, for importers (MN-070). Covers the
 * common subset issue trackers emit: headings, bullet/numbered/checkbox lists,
 * fenced code, blockquotes, horizontal rules, paragraphs — with inline bold,
 * italic, inline code and links. Not a full CommonMark parser; unknown syntax
 * degrades to plain text so nothing is ever lost.
 *
 * Blocks are id-less PartialBlocks: BlockNote assigns ids on load.
 */

type Styles = { bold?: true; italic?: true; code?: true };
type InlineText = { type: 'text'; text: string; styles: Styles };
type InlineLink = { type: 'link'; href: string; content: InlineText[] };
type Inline = InlineText | InlineLink;
export interface Block {
  type: string;
  props?: Record<string, unknown>;
  content?: Inline[] | string;
  children?: Block[];
}

/** Parse a single line of inline markdown into text/link runs. */
function parseInline(text: string): InlineText[] | Inline[] {
  const out: Inline[] = [];
  // Links first: [label](url). Everything between is styled text.
  const linkRe = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(text)) !== null) {
    if (m.index > last) out.push(...styleRuns(text.slice(last, m.index)));
    out.push({ type: 'link', href: m[2]!, content: styleRuns(m[1]!) });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(...styleRuns(text.slice(last)));
  return out.length > 0 ? out : [{ type: 'text', text: '', styles: {} }];
}

/** Split a plain string into styled text runs (bold / italic / code). */
function styleRuns(input: string): InlineText[] {
  const runs: InlineText[] = [];
  // Order matters: code spans are literal, so pull them first.
  const tokenRe = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*]+\*)|(_[^_]+_)/;
  let rest = input;
  while (rest.length > 0) {
    const m = tokenRe.exec(rest);
    if (!m) {
      runs.push({ type: 'text', text: rest, styles: {} });
      break;
    }
    if (m.index > 0) runs.push({ type: 'text', text: rest.slice(0, m.index), styles: {} });
    const tok = m[0];
    if (tok.startsWith('`')) runs.push({ type: 'text', text: tok.slice(1, -1), styles: { code: true } });
    else if (tok.startsWith('**') || tok.startsWith('__')) runs.push({ type: 'text', text: tok.slice(2, -2), styles: { bold: true } });
    else runs.push({ type: 'text', text: tok.slice(1, -1), styles: { italic: true } });
    rest = rest.slice(m.index + tok.length);
  }
  return runs.length > 0 ? runs : [{ type: 'text', text: input, styles: {} }];
}

export interface MarkdownToBlocksOptions {
  /**
   * Ticket #1478 (part 2) - image address -> its copy in StoryOS. An `![alt](address)` whose address is in the map becomes a real image
   * block pointing at the copy; every other image, and every other address, is left exactly as it was written (a "!" run and a link).
   */
  images?: ReadonlyMap<string, string>;
}

/** `![alt](url)`: the alt may be empty (the link syntax above needs a label, so `![](url)` used to stay plain text). */
const IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

const imageBlock = (url: string, alt: string): Block => ({ type: 'image', props: alt ? { url, caption: alt } : { url } });

/**
 * One line of markdown as one or more blocks. With no copied image in it this is exactly `[make(text)]`. With one, the image becomes an image
 * block (BlockNote has no inline image): in a paragraph the text around it stays paragraphs, in order; in a list item the images become the
 * item's children, so the list is not broken; after a heading they follow it. A line that was only an image leaves no empty wrapper behind.
 */
function lineBlocks(text: string, make: (text: string) => Block, images: ReadonlyMap<string, string> | undefined, as: 'flow' | 'item' | 'heading'): Block[] {
  if (!images || images.size === 0 || !text.includes('![')) return [make(text)];
  const parts: Array<string | Block> = [];
  let last = 0;
  let any = false;
  for (const m of text.matchAll(IMAGE_RE)) {
    const copy = images.get(m[2]!);
    if (!copy || text[m.index - 1] === '[') continue; // an image that is the label of a link stays a link: splitting it would break the link
    any = true;
    parts.push(text.slice(last, m.index), imageBlock(copy, m[1]!));
    last = m.index + m[0].length;
  }
  if (!any) return [make(text)];
  parts.push(text.slice(last));
  const words = parts.filter((p): p is string => typeof p === 'string').join(' ').replace(/\s+/g, ' ').trim();
  const pictures = parts.filter((p): p is Block => typeof p !== 'string');
  if (as === 'flow') return parts.flatMap((p) => (typeof p !== 'string' ? [p] : p.trim() ? [make(p.trim())] : []));
  if (!words) return pictures;
  return as === 'item' ? [{ ...make(words), children: pictures }] : [make(words), ...pictures];
}

export function markdownToBlocks(markdown: string, options: MarkdownToBlocksOptions = {}): Block[] {
  const images = options.images;
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed === '') {
      i++;
      continue;
    }

    // Fenced code block
    const fence = /^```(\w*)\s*$/.exec(trimmed);
    if (fence) {
      const lang = fence[1] || undefined;
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!.trim())) {
        code.push(lines[i]!);
        i++;
      }
      i++; // closing fence
      blocks.push({ type: 'codeBlock', props: lang ? { language: lang } : {}, content: code.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'paragraph', content: [] });
      i++;
      continue;
    }

    // Heading
    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      blocks.push(...lineBlocks(heading[2]!, (t) => ({ type: 'heading', props: { level: heading[1]!.length }, content: parseInline(t) as Inline[] }), images, 'heading'));
      i++;
      continue;
    }

    // Blockquote (collapse consecutive > lines into paragraphs)
    if (/^>\s?/.test(trimmed)) {
      blocks.push(...lineBlocks(trimmed.replace(/^>\s?/, ''), (t) => ({ type: 'paragraph', content: parseInline(t) as Inline[] }), images, 'flow'));
      i++;
      continue;
    }

    // Checkbox list item
    const check = /^[-*]\s+\[([ xX])\]\s+(.*)$/.exec(trimmed);
    if (check) {
      blocks.push(
        ...lineBlocks(check[2]!, (t) => ({ type: 'checkListItem', props: { checked: check[1]!.toLowerCase() === 'x' }, content: parseInline(t) as Inline[] }), images, 'item'),
      );
      i++;
      continue;
    }

    // Bullet list item
    const bullet = /^[-*+]\s+(.*)$/.exec(trimmed);
    if (bullet) {
      blocks.push(...lineBlocks(bullet[1]!, (t) => ({ type: 'bulletListItem', content: parseInline(t) as Inline[] }), images, 'item'));
      i++;
      continue;
    }

    // Numbered list item
    const numbered = /^\d+[.)]\s+(.*)$/.exec(trimmed);
    if (numbered) {
      blocks.push(...lineBlocks(numbered[1]!, (t) => ({ type: 'numberedListItem', content: parseInline(t) as Inline[] }), images, 'item'));
      i++;
      continue;
    }

    // Paragraph: gather consecutive non-blank, non-special lines
    const para: string[] = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i]!.trim();
      if (
        next === '' ||
        /^```/.test(next) ||
        /^#{1,3}\s/.test(next) ||
        /^[-*+]\s/.test(next) ||
        /^\d+[.)]\s/.test(next) ||
        /^>\s?/.test(next) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(next)
      ) {
        break;
      }
      para.push(lines[i]!);
      i++;
    }
    blocks.push(...lineBlocks(para.join(' ').trim(), (t) => ({ type: 'paragraph', content: parseInline(t) as Inline[] }), images, 'flow'));
  }

  return blocks;
}
