import {
  type Block,
  type Doc,
  footnotes,
  isPlainTextBlock,
  isTextBlock,
  type MarkdownOptions,
  type MarkdownSyntax,
  math,
  mentions,
  parseMarkdown,
  type Span,
  scanMentions,
  scanTags,
  type TagScanner,
  tags,
} from "@usememos/editor";

/** A single newline is a line break and setext headings are disabled. */
export const MEMO_MARKDOWN: MarkdownOptions = { breaks: true, setext: false };

/** Inline and block syntax used for rendering memos and recognizing notifications. */
export const MEMO_SYNTAX: readonly MarkdownSyntax[] = [math(), footnotes(), tags(), mentions()].flatMap((extension) =>
  extension.markdown ? [extension.markdown] : [],
);

export const parseMemoMarkdown = (markdown: string): Doc => parseMarkdown(markdown, { ...MEMO_MARKDOWN, syntax: MEMO_SYNTAX });

function* blockContainers(block: Block): Generator<readonly Span[]> {
  if (block.type === "table") {
    for (const row of block.rows) for (const cell of row) yield cell;
    return;
  }
  if (isTextBlock(block) && !isPlainTextBlock(block)) yield block.content;
}

/** Scan formatted text runs in document order, skipping links, code, HTML and extension tokens. */
const collectMatches = (blocks: readonly Block[], scan: TagScanner): string[] => {
  const found = new Set<string>();
  for (const block of blocks) {
    for (const content of blockContainers(block)) {
      for (const span of content) {
        if (span.link || span.image || span.token || span.marks.includes("code") || span.marks.includes("html")) continue;
        for (const range of scan(span.text, 0, span.text.length)) found.add(span.text.slice(range.from + 1, range.to));
      }
    }
  }
  return [...found];
};

/** Tags written in a document, as highlighted by the editor. */
export const collectTags = (blocks: readonly Block[]): string[] => collectMatches(blocks, scanTags);

/** Usernames the editor recognizes as mentions, preserving exact spelling. */
export const extractMentionUsernames = (markdown: string): string[] =>
  markdown.includes("@") ? collectMatches(parseMemoMarkdown(markdown).blocks, scanMentions) : [];
