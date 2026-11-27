import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { COMBINING_MARK_RANGES, DEFAULT_IGNORABLE_RANGES, FULLY_QUALIFIED_EMOJI, XID_CONTINUE_RANGES } from "@/utils/tag-unicode-data";

// Digest in the Memos 26.11.2 markdown/parser/tag_unicode_tables.go.
const upstreamUnicodeDigest = "a5ac7d15cb353b0a0fd6571da68ec89a5681d3b1d68a74ac1c6e583b3761ea66";

describe("tag Unicode data", () => {
  it("matches the Unicode tables used by upstream Memos", () => {
    const hash = createHash("sha256");
    for (const [type, ranges] of [
      ["xid", XID_CONTINUE_RANGES],
      ["ignorable", DEFAULT_IGNORABLE_RANGES],
      ["combining", COMBINING_MARK_RANGES],
    ] as const) {
      for (let i = 0; i < ranges.length; i += 2) {
        hash.update(`${type}:${ranges[i].toString(16)}-${ranges[i + 1].toString(16)}\n`);
      }
    }
    const emoji = FULLY_QUALIFIED_EMOJI.map(
      (glyph) => `emoji:${[...glyph].map((character) => character.codePointAt(0)?.toString(16)).join(",")}\n`,
    ).sort();
    hash.update(emoji.join(""));

    expect(hash.digest("hex")).toBe(upstreamUnicodeDigest);
  });
});
