import { type ContentSource, type InlineNode, parseAst, type Root, type TreeNode, visit } from "@usememos/editor";
import { MEMO_MARKDOWN, MEMO_SYNTAX } from "./memo-syntax";

export { MEMO_MARKDOWN, MEMO_SYNTAX } from "./memo-syntax";

/** A memo's syntax tree, as the composer and the memo view read it. */
export const parseMemoAst = (markdown: string): Root => parseAst(markdown, { ...MEMO_MARKDOWN, syntax: MEMO_SYNTAX });

/**
 * Calls `visitor` for every node in document order, as `visit` does, and gives an inline
 * node the content source its `pos` counts from (its paragraph's or heading's, or its
 * table cell's), for `sourceRange`.
 */
export const visitWithSource = (root: Root, visitor: (node: TreeNode, source?: ContentSource) => void): void => {
  const walk = (nodes: readonly InlineNode[], source: ContentSource | undefined) => {
    for (const inline of nodes) visit(inline, (node) => visitor(node, source));
  };
  visit(root, (node) => {
    visitor(node);
    if (node.type === "paragraph" || node.type === "heading") {
      walk(node.children, node.source);
      return false;
    }
    if (node.type === "table") {
      node.rows.forEach((row, r) => row.forEach((cell, c) => walk(cell, node.sources?.[r]?.[c])));
      return false;
    }
  });
};
