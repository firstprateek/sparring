// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { CoachActions, type CoachActionsState } from "../src/coach-actions.ts";

function setup(initial: Partial<CoachActionsState> = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const send = vi.fn();
  const setStage = vi.fn();
  const showLeaf = vi.fn();
  const ca = new CoachActions(root, { send, setStage, showLeaf });
  const base: CoachActionsState = {
    stage: "ideas",
    covered: [],
    dumpWords: 20,
    articleWords: 0,
    said: 0,
    running: false,
    offline: false,
    drafted: false,
    strictness: "normal",
    ...initial,
  };
  ca.set(base);
  const btn = (label: string) =>
    [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  return { root, ca, base, send, setStage, showLeaf, btn };
}

describe("CoachActions", () => {
  it("starts interview and sends kickoff prompt in ideas stage", () => {
    const { send, setStage, showLeaf, btn } = setup({ stage: "ideas", dumpWords: 0 });
    expect(btn("find threads")?.disabled).toBe(true);
    btn("start interview →")?.click();
    expect(showLeaf).toHaveBeenCalledWith("dump");
    expect(setStage).toHaveBeenCalledWith("interview");
    expect(send).toHaveBeenCalledWith("Ready for the interview.");
  });

  it("shows 6 topic chips in interview and completion buttons at 6/6", () => {
    const { root, ca, base, showLeaf, setStage, btn } = setup({
      stage: "interview",
      covered: ["thesis", "reader"],
      said: 2,
    });
    expect(root.querySelectorAll(".ca-topic.on")).toHaveLength(2);
    expect(root.querySelectorAll(".ca-topic")).toHaveLength(6);
    expect(btn("start drafting →")).toBeUndefined();

    ca.set({
      ...base,
      stage: "interview",
      covered: ["thesis", "reader", "evidence", "counter", "uncertainty", "scar"],
      said: 6,
    });
    btn("view brief")?.click();
    expect(showLeaf).toHaveBeenCalledWith("brief");
    btn("start drafting →")?.click();
    expect(setStage).toHaveBeenCalledWith("draft");
    expect(showLeaf).toHaveBeenCalledWith("article");
  });

  it("offers one-click critique and polish pass buttons", () => {
    const { ca, base, send, btn } = setup({ stage: "draft", said: 1 });
    btn("critique draft →")?.click();
    expect(send).toHaveBeenCalledWith("/critique");

    ca.set({ ...base, stage: "polish", said: 2 });
    btn("run 4 core passes")?.click();
    expect(send).toHaveBeenCalledWith("/queue filler cut repeats typos");
    btn("filler")?.click();
    expect(send).toHaveBeenCalledWith("/pass filler");
  });
});
