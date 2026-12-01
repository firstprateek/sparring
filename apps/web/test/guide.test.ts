// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { advance, Guide, loadState, STEPS } from "../src/guide.ts";

const at = (title: string) => STEPS.findIndex((s) => s.title === title);

afterEach(() => {
  localStorage.clear();
  document.body.replaceChildren();
});

describe("guide steps", () => {
  it("moves on from a step once its check passes, and not before", () => {
    expect(advance(0, { where: "articles", ideas: 0 }).step).toBe(0);
    expect(advance(0, { where: "articles", ideas: 1 })).toEqual({ step: 1, passed: "Catch an idea" });
  });

  it("passes several finished steps at once and stops at one with no check", () => {
    // Arriving in a Room finishes "Turn it into an article", seen from the Room it opens.
    expect(advance(1, { where: "room" })).toEqual({
      step: at("Three pages, one coach"),
      passed: "Turn it into an article",
    });
    // In a Room there is no inbox count, so the first step waits.
    expect(advance(0, { where: "room" }).step).toBe(0);
  });

  it("counts the interview as started once any topic is covered", () => {
    const step = at("Start the interview");
    expect(advance(step, { where: "room", stage: "ideas", covered: 0 }).step).toBe(step);
    expect(advance(step, { where: "room", stage: "ideas", covered: 2 }).step).toBe(step + 1);
  });

  it("never runs past the last step", () => {
    expect(advance(STEPS.length - 1, { where: "room" }).step).toBe(STEPS.length - 1);
  });
});

describe("the guide card", () => {
  it("stays closed until opened, and remembers where it is", () => {
    const btn = document.createElement("button");
    const g = new Guide("articles", btn);
    expect(document.querySelector(".guide")?.hasAttribute("hidden")).toBe(true);
    btn.click();
    expect(document.querySelector(".guide")?.hasAttribute("hidden")).toBe(false);
    g.update({ where: "articles", ideas: 1 });
    expect(loadState()).toMatchObject({ open: true, seen: true, step: 1 });
    expect(document.querySelector(".g-passed")?.textContent).toBe("✓ Catch an idea");
    (document.querySelector(".g-head button:last-child") as HTMLButtonElement).click();
    expect(loadState().open).toBe(false);
    document.body.replaceChildren();
    new Guide("articles", btn);
    expect(document.querySelector(".guide")?.hasAttribute("hidden")).toBe(true);
  });

  it("points at the step's control and says when the step is on another screen", () => {
    const idea = document.createElement("input");
    idea.id = "idea";
    document.body.append(idea);
    const btn = document.createElement("button");
    new Guide("articles", btn);
    btn.click();
    expect(idea.classList.contains("guide-target")).toBe(true);
    document.body.replaceChildren();
    new Guide("room", null);
    expect(document.querySelector(".g-where")?.textContent).toContain("Articles screen");
  });
});

describe("the critique step", () => {
  const step = at("Get critiqued");

  it("is built: it waits for the coach's notes and moves on once there is one", () => {
    expect(STEPS[step]?.later).toBeUndefined();
    expect(advance(step, { where: "room", stage: "critique", notes: 0 }).step).toBe(step);
    expect(advance(step, { where: "room", stage: "critique", notes: 2 })).toEqual({
      step: step + 1,
      passed: "Get critiqued",
    });
  });

  it("points at the composer and at the notes", () => {
    localStorage.setItem("sparring-guide", JSON.stringify({ open: true, step, seen: true, small: false }));
    const composer = document.createElement("textarea");
    composer.id = "composer";
    const notes = document.createElement("section");
    notes.id = "notes";
    document.body.append(composer, notes);
    const g = new Guide("room", null);
    expect(composer.classList.contains("guide-target")).toBe(true);
    expect(notes.classList.contains("guide-target")).toBe(true);
    expect(document.querySelector(".g-tag")).toBeNull();
    expect(document.querySelector(".g-wait")?.textContent).toBe("moves on when you have done it");
    g.update({ where: "room", notes: 1 });
    expect(loadState().step).toBe(step + 1);
  });
});

describe("the outline, draft and polish steps", () => {
  it("are built: none of them is marked not built yet, and each has a check and a target", () => {
    for (const title of ["Outline it", "Write the article", "Polish"]) {
      const s = STEPS[at(title)];
      expect(s?.later, title).toBeUndefined();
      expect(typeof s?.done, title).toBe("function");
      expect(s?.target, title).toBeTruthy();
    }
    // nothing is still to come
    expect(STEPS.filter((s) => s.later)).toEqual([]);
  });

  it("the outline step waits for two headings on the article page", () => {
    const step = at("Outline it");
    expect(advance(step, { where: "room", stage: "outline", headings: 1 }).step).toBe(step);
    expect(advance(step, { where: "room", stage: "outline", headings: 2 })).toEqual({
      step: step + 1,
      passed: "Outline it",
    });
  });

  it("the draft step waits for 150 words", () => {
    const step = at("Write the article");
    expect(advance(step, { where: "room", stage: "draft", articleWords: 149 }).step).toBe(step);
    expect(advance(step, { where: "room", stage: "draft", articleWords: 150 }).step).toBe(step + 1);
  });

  it("the polish step waits for a pass to have run, and points at the composer, the notes and the letter", () => {
    const step = at("Polish");
    expect(advance(step, { where: "room", stage: "polish", notes: 2, passes: 0 }).step).toBe(step);
    expect(advance(step, { where: "room", stage: "polish", passes: 1 })).toEqual({
      step: step + 1,
      passed: "Polish",
    });
    localStorage.setItem("sparring-guide", JSON.stringify({ open: true, step, seen: true, small: false }));
    const ids = ["composer", "notes", "letter"].map((id) => {
      const el = document.createElement("div");
      el.id = id;
      document.body.append(el);
      return el;
    });
    const g = new Guide("room", null);
    for (const el of ids) expect(el.classList.contains("guide-target")).toBe(true);
    expect(document.querySelector(".g-tag")).toBeNull();
    g.update({ where: "room", passes: 1 });
    expect(loadState().step).toBe(step + 1);
  });
});

describe("the tells step", () => {
  const step = at("Count the tells");

  it("is built: it waits for the Tells table to be opened and moves on once it was", () => {
    expect(step).toBe(at("Polish") + 1);
    expect(STEPS[step]?.later).toBeUndefined();
    expect(advance(step, { where: "room", stage: "polish", tells: false }).step).toBe(step);
    expect(advance(step, { where: "room", stage: "polish", tells: true })).toEqual({
      step: step + 1,
      passed: "Count the tells",
    });
  });

  it("points at the foot's counts and the article tab, with no not-built tag", () => {
    localStorage.setItem("sparring-guide", JSON.stringify({ open: true, step, seen: true, small: false }));
    const foot = document.createElement("span");
    foot.id = "tells-foot";
    const tab = document.createElement("button");
    tab.dataset.leaf = "article";
    document.body.append(foot, tab);
    const g = new Guide("room", null);
    expect(foot.classList.contains("guide-target")).toBe(true);
    expect(tab.classList.contains("guide-target")).toBe(true);
    expect(document.querySelector(".g-tag")).toBeNull();
    expect(document.querySelector(".g-wait")?.textContent).toBe("moves on when you have done it");
    g.update({ where: "room", tells: true });
    expect(loadState().step).toBe(step + 1);
  });
});

describe("the send it step", () => {
  const step = at("Stuck? Send it");

  it("is built: it waits for the article to be drafted and moves on once it is", () => {
    expect(STEPS[step]?.later).toBeUndefined();
    expect(advance(step, { where: "room", stage: "draft", drafted: false }).step).toBe(step);
    expect(advance(step, { where: "room", stage: "draft", drafted: true })).toEqual({
      step: step + 1,
      passed: "Stuck? Send it",
    });
  });

  it("points at the stage menu and the composer, with no not-built tag", () => {
    localStorage.setItem("sparring-guide", JSON.stringify({ open: true, step, seen: true, small: false }));
    const ids = ["stage-btn", "composer"].map((id) => {
      const el = document.createElement("button");
      el.id = id;
      document.body.append(el);
      return el;
    });
    const g = new Guide("room", null);
    for (const el of ids) expect(el.classList.contains("guide-target")).toBe(true);
    expect(document.querySelector(".g-tag")).toBeNull();
    expect(document.querySelector(".g-wait")?.textContent).toBe("moves on when you have done it");
    g.update({ where: "room", drafted: true });
    expect(loadState().step).toBe(step + 1);
    // the step after it is publish, and it is built too
    expect(document.querySelector(".g-title")?.textContent).toBe("Publish");
    expect(document.querySelector(".g-tag")).toBeNull();
  });
});

describe("the publish step", () => {
  const step = at("Publish");

  it("is built: it waits for the pull request and moves on once the article has one", () => {
    expect(STEPS[step]?.later).toBeUndefined();
    expect(STEPS[step]?.where).toBe("room");
    expect(advance(step, { where: "room", stage: "polish", pr: false }).step).toBe(step);
    expect(advance(step, { where: "room", stage: "polish", pr: true })).toEqual({
      step: step + 1,
      passed: "Publish",
    });
  });

  it("points at the stage menu and the composer, says how to publish, and has no not-built tag", () => {
    localStorage.setItem("sparring-guide", JSON.stringify({ open: true, step, seen: true, small: false }));
    const ids = ["stage-btn", "composer"].map((id) => {
      const el = document.createElement("button");
      el.id = id;
      document.body.append(el);
      return el;
    });
    const g = new Guide("room", null);
    for (const el of ids) expect(el.classList.contains("guide-target")).toBe(true);
    expect(document.querySelector(".g-tag")).toBeNull();
    expect(document.querySelector(".g-body")?.textContent).toContain("publish →");
    expect(document.querySelector(".g-body")?.textContent).toContain("/publish");
    expect(document.querySelector(".g-wait")?.textContent).toBe("moves on when you have done it");
    g.update({ where: "room", pr: true });
    expect(loadState().step).toBe(step + 1);
    expect(document.querySelector(".g-title")?.textContent).toBe("That is the loop");
  });

  it("shows on the publish page too: it points at the button there and moves on once the PR is open", () => {
    localStorage.setItem("sparring-guide", JSON.stringify({ open: true, step, seen: true, small: false }));
    const ship = document.createElement("button");
    ship.className = "ship-btn";
    const stage = document.createElement("button");
    stage.id = "stage-btn";
    document.body.append(ship, stage);
    const g = new Guide("publish", null, document.body, "/room.html?slug=a");
    expect(document.querySelector(".g-title")?.textContent).toBe("Publish");
    expect(ship.classList.contains("guide-target")).toBe(true);
    // The Room's targets are not this page's.
    expect(stage.classList.contains("guide-target")).toBe(false);
    expect(document.querySelector(".g-where")).toBeNull();
    expect(document.querySelector(".g-body")?.textContent).toContain("This is the publish sheet");
    expect(document.querySelector(".g-body")?.textContent).toContain("build and open PR");
    expect(document.querySelector(".g-wait")?.textContent).toBe("moves on when you have done it");
    // The sheet redraws its button: the guide points at the new one.
    ship.remove();
    const again = document.createElement("button");
    again.className = "ship-btn";
    document.body.append(again);
    g.retarget();
    expect(again.classList.contains("guide-target")).toBe(true);
    g.update({ where: "publish", pr: false });
    expect(loadState().step).toBe(step);
    g.update({ where: "publish", pr: true });
    expect(loadState().step).toBe(step + 1);
    expect(document.querySelector(".g-title")?.textContent).toBe("That is the loop");
  });

  it("on the publish page, a step done in the article links back to it", () => {
    const polish = at("Polish");
    localStorage.setItem(
      "sparring-guide",
      JSON.stringify({ open: true, step: polish, seen: true, small: false }),
    );
    const composer = document.createElement("textarea");
    composer.id = "composer";
    document.body.append(composer);
    new Guide("publish", null, document.body, "/room.html?slug=a");
    expect(document.querySelector(".g-where")?.textContent).toBe(
      "this step is in the article · back to the article",
    );
    expect(document.querySelector<HTMLAnchorElement>(".g-link")?.getAttribute("href")).toBe(
      "/room.html?slug=a",
    );
    expect(composer.classList.contains("guide-target")).toBe(false);
    // A step on Articles still links there.
    document.body.replaceChildren();
    localStorage.setItem("sparring-guide", JSON.stringify({ open: true, step: 0, seen: true, small: false }));
    new Guide("publish", null, document.body, "/room.html?slug=a");
    expect(document.querySelector(".g-where")?.textContent).toContain("Articles screen");
  });

  it("no step and no command is left unbuilt", async () => {
    const { BUILT_COMMANDS, LISTED, UNLISTED } = await import("@sparring/protocol/commands");
    expect([...LISTED, ...UNLISTED].filter((c) => !BUILT_COMMANDS.has(c.name))).toEqual([]);
    for (const s of STEPS) expect(`${s.title} ${s.body}`).not.toMatch(/not built|coming later/i);
  });
});
