// What each page and each stage is for, in words the Room shows.
import type { Stage } from "@sparring/protocol/commands";
import type { FileName } from "./api.ts";

export const LEAF_HELP: Record<FileName, { help: string; placeholder: string }> = {
  dump: {
    help: "1 · Dump — jot everything you think, in any order. Messy fragments are fine.",
    placeholder: "Start typing. Fragments, lists, arguments with yourself. Blank line = new block.",
  },
  brief: {
    help: "2 · Brief — your thesis, reader, and key quotes from the interview. Edit freely.",
    placeholder: "Fills in as the coach interviews you — or write your thesis and reader directly.",
  },
  article: {
    help: "3 · Article — write the piece here anytime (after a brief, or straight away). The coach never edits this page.",
    placeholder:
      "Start writing anytime — or jot rough notes in 1 · dump first and click start interview → in the coach panel.",
  },
};

/** The article leaf's help line in a drafted article. */
export const DRAFTED_HELP =
  "article · the coach wrote this draft because you said send it. A dotted bar marks each block that is still its words. Rewrite a block and the bar fades, then goes.";

/** The same line while the draft turn runs. */
export const DRAFTING_HELP =
  "article · read-only while the coach writes the draft. Your page moves to the shelf when the draft lands.";

/** Whether the coach has anything to do in a stage yet. */
export const BUILT: ReadonlySet<Stage> = new Set<Stage>([
  "ideas",
  "interview",
  "outline",
  "draft",
  "critique",
  "polish",
]);

export const STAGE_HELP: Record<Stage, string> = {
  ideas: "Jot rough thoughts in 1 · dump, then click start interview → or find threads above.",
  interview:
    "The coach asks about 6 things one at a time (thesis, reader, evidence, counter, uncertainty, scar) and builds your brief.",
  outline: "Add ## headings with one-line notes in 3 · article, then click check outline above.",
  draft:
    "Write the article yourself. Use the quick buttons above to pace sections, or /ask at any paragraph.",
  critique:
    "Click run critique for margin notes tied to exact phrases, or read as reader to test the argument.",
  polish: "Run focused passes one click at a time, or queue the 4 core passes. Click publish → when ready.",
};

export function stageHelp(stage: string): string {
  return STAGE_HELP[stage as Stage] ?? "";
}
