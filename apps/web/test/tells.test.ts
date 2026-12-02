// @vitest-environment happy-dom
// Tells and pasted words in the browser: the Tells table's rows and hits, the underline a pasted coach sentence
// carries in the page's mirror and loses when it is rewritten, the caret a hit or `pasted N` moves, and a paste
// of several paragraphs becoming blocks.
import { overlap, overlapIndex } from "@sparring/protocol/overlap";
import { TELLS_CAVEAT, tells } from "@sparring/protocol/tells";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { locateBlocks, Page } from "../src/page.ts";
import { hitSummary, TellsView, tellRows } from "../src/tells-view.ts";

const ARTICLE =
  "## The lid\n\nI closed the laptop at six. The agent kept talking — or so the transcript said.\n\nThat is the test I want for every agent runtime now.\n\nThe daemon was not broken, it was very confident. It retried, logged and slept for an hour.\n";
const DUMP = "I saw it fail. I was there for the whole long ugly night of it.\n";
const COACH = "What is the one sentence you want a reader to walk away with?";

const pages: Page[] = [];
const origDispatch = document.dispatchEvent.bind(document);
beforeEach(() => {
  document.dispatchEvent = (e: Event) => {
    if (e.type === "selectionchange") {
      setTimeout(() => origDispatch(e), 0);
      return true;
    }
    return origDispatch(e);
  };
});

afterEach(() => {
  for (const p of pages.splice(0)) p.destroy();
  document.dispatchEvent = origDispatch;
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("the Tells table", () => {
  it("has seven rows, the last two beside the dump's", () => {
    const rows = tellRows(tells(ARTICLE, DUMP));
    expect(rows.map((r) => [r.label, r.n])).toEqual([
      ["em-dash", "1"],
      ["single-sentence ¶", "1"],
      ["not-X-but-Y", "1"],
      ["genuinely", "0"],
      ["rule-of-three", "1"],
      ["sentence-length σ", rows[5]?.n],
      ["first-person", "40%"],
    ]);
    expect(rows[2]?.beside).toBe('¶4 "not broken, it was very confident"');
    expect(rows[3]?.beside).toBe("");
    expect(rows[5]?.beside).toBe("dump 3.5");
    expect(rows[6]?.beside).toBe("dump 100%");
  });

  it("says the paragraphs when a row has several hits", () => {
    const t = tells("One — two.\n\nThree — four — five.\n");
    expect(hitSummary(t.hits.em)).toBe("¶1, ¶2");
  });

  it("opens a row to its hits, and a hit jumps to its span", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const jump = vi.fn();
    const close = vi.fn();
    const view = new TellsView(root, { jump, close });
    const t = tells(ARTICLE, DUMP);
    view.set(t);
    expect(root.querySelector(".tells-caveat")?.textContent).toBe(TELLS_CAVEAT);
    // a row with no hits is plain text; a row with hits is a button
    const buttons = [...root.querySelectorAll<HTMLButtonElement>("button.tells-row")];
    expect(buttons.map((b) => b.textContent)).toEqual([
      "em-dash",
      "single-sentence ¶",
      "not-X-but-Y",
      "rule-of-three",
    ]);
    expect(root.querySelector(".tells-hit")).toBeNull();
    buttons[2]?.click();
    const hits = [...root.querySelectorAll<HTMLButtonElement>("button.tells-hit")];
    expect(hits.map((b) => b.textContent)).toEqual(['¶4 "not broken, it was very confident"']);
    hits[0]?.click();
    expect(jump).toHaveBeenCalledWith(t.hits.notXButY[0]);
    // the count that was clicked in the foot opens its row
    view.expand("em");
    expect(root.querySelector(".tells-hit")?.textContent).toBe('¶2 "—"');
    // fixing the page takes the row's hits with it
    view.set(tells(ARTICLE.replace(" — or so", ", or so"), DUMP));
    expect(root.querySelector(".tells-hit")).toBeNull();
    root.querySelector<HTMLButtonElement>(".tells-close")?.click();
    expect(close).toHaveBeenCalled();
  });
});

function page(onPaste?: (text: string) => void) {
  const root = document.createElement("div");
  document.body.append(root);
  const typed: string[] = [];
  const p = new Page(root, (t) => typed.push(t), { gutter: true, ...(onPaste ? { onPaste } : {}) });
  pages.push(p);
  const blocks = () => locateBlocks(p.editor.state.doc.toString());
  const underlined = () => [...root.querySelectorAll(".cm-pasted")].map((u) => u.textContent);
  const type = (index: number, text: string) => {
    p.setBlock(index, text);
  };
  const selectedText = () => {
    const sel = p.editor.state.selection.main;
    return p.editor.state.doc.sliceString(sel.from, sel.to);
  };
  return { root, p, typed, blocks, underlined, type, selectedText };
}

describe("the paste underline", () => {
  const index = overlapIndex([{ source: "interview q1", text: COACH.replace(/\?$/, "") }]);
  const under = (b: string) => overlap(b, index);

  it("underlines a pasted coach sentence, and nothing of the writer's own", () => {
    const { root, p, underlined } = page();
    p.show(
      `My own opening paragraph, typed by hand.\n\nSo I asked myself: ${COACH} Then I wrote.\n`,
      "article",
    );
    p.setUnder(under);
    expect(underlined()).toEqual(["What is the one sentence you want a reader to walk away with"]);
    const span = root.querySelector<HTMLElement>(".cm-pasted");
    expect(span?.title).toBe("these are the coach's words");
  });

  it("goes when the sentence is rewritten, and stays on what is left of a partial rewrite", () => {
    const { root, p, underlined, type } = page();
    p.show(`${COACH}\n`, "article");
    p.setUnder(under);
    expect(underlined()).toHaveLength(1);
    type(0, "What is the single line you want a reader to walk away with?");
    expect(underlined()).toEqual(["you want a reader to walk away with"]);
    type(0, "Which line should stay with whoever reads this?");
    expect(underlined()).toEqual([]);
    expect(root.querySelector(".cm-pasted")).toBeNull();
    // no rule, no underline
    type(0, COACH);
    expect(underlined()).toHaveLength(1);
    p.setUnder(null);
    expect(underlined()).toEqual([]);
  });

  it("steps the caret through the underlined spans, round and round", () => {
    const { root, p, blocks, selectedText } = page();
    p.show(`${COACH}\n\nMine.\n\nAgain: ${COACH}\n`, "article");
    expect(p.nextUnder()).toBe(false);
    p.setUnder(under);
    expect(p.nextUnder()).toBe(true);
    const [first, , third] = blocks();
    expect(selectedText()).toBe(COACH.slice(0, -1));
    expect(p.editor.state.selection.main.from).toBe(first?.from);
    expect(root.querySelector(".gut.ticked")?.getAttribute("data-block")).toBe("0");
    p.nextUnder();
    expect(p.editor.state.selection.main.from).toBe((third?.from ?? 0) + 7);
    expect(root.querySelector(".gut.ticked")?.getAttribute("data-block")).toBe("2");
    p.nextUnder();
    expect(root.querySelector(".gut.ticked")?.getAttribute("data-block")).toBe("0");
    p.clearTick();
    expect(root.querySelector(".gut.ticked")).toBeNull();
  });

  it("selects a tell's span in its block", () => {
    const { root, p, selectedText } = page();
    p.show(ARTICLE, "article");
    const hit = tells(ARTICLE).hits.notXButY[0];
    expect(hit).toBeDefined();
    if (!hit) return;
    expect(
      p.select(
        "The daemon was not broken, it was very confident. It retried, logged and slept for an hour.",
        hit.start,
        hit.end,
      ),
    ).toBe(true);
    expect(selectedText()).toBe("not broken, it was very confident");
    expect(root.querySelector(".gut.ticked")?.getAttribute("data-block")).toBe("3");
    expect(p.select("a block that is gone", 0, 3)).toBe(false);
  });

  it("reports a paste, and turns pasted paragraphs into blocks", () => {
    vi.useFakeTimers();
    const pasted: string[] = [];
    const { p, blocks, typed } = page((t) => pasted.push(t));
    p.show("Mine.\n", "article");
    const text = `${COACH}\n\nA second pasted paragraph.`;
    const end = p.editor.state.doc.length;
    p.editor.dispatch({ changes: { from: end, to: end, insert: " " }, selection: { anchor: end + 1 } });
    const e = new Event("paste", { bubbles: true }) as Event & { clipboardData: unknown };
    e.clipboardData = { files: [], items: [], getData: () => text };
    p.editor.contentDOM.dispatchEvent(e);
    vi.runAllTimers();
    expect(pasted).toEqual([text]);
    expect(blocks().map((b) => b.text)).toEqual([`Mine. ${COACH}`, "A second pasted paragraph."]);
    expect(typed.at(-1)).toBe(`Mine. ${COACH}\n\nA second pasted paragraph.\n`);
    expect(p.text()).toBe(typed.at(-1));
  });
});
