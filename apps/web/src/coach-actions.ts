// Contextual one-click coach actions and interview topic progress in the Room's coach panel.
// Every action is a boxed `.hb` button so writers never have to memorize slash commands.
import { STRICTNESS, type Stage, TOPICS } from "@sparring/protocol/commands";
import type { FileName } from "./api.ts";

export interface CoachActionsState {
  stage: string;
  covered: readonly string[];
  dumpWords: number;
  articleWords: number;
  said: number;
  running: boolean;
  offline: boolean;
  drafted: boolean;
  strictness: string;
}

export interface CoachActionsHooks {
  /** Sends a line (plain text or slash command) to the coach. */
  send: (text: string) => void;
  /** Switches stage immediately. */
  setStage: (stage: Stage) => void;
  /** Switches the active page tab. */
  showLeaf: (leaf: FileName) => void;
}

const CORE_PASSES = ["filler", "cut", "repeats", "voice", "typos", "tells"] as const;
const EXTRA_PASSES = ["buried-verbs", "passive", "topic-sentences"] as const;

export class CoachActions {
  private lastKey = "";

  constructor(
    private readonly root: HTMLElement,
    private readonly hooks: CoachActionsHooks,
  ) {}

  set(s: CoachActionsState): void {
    const key = JSON.stringify([
      s.stage,
      s.covered,
      s.dumpWords > 0,
      s.articleWords > 0,
      s.said > 0,
      s.running,
      s.offline,
      s.drafted,
      s.strictness,
    ]);
    if (key === this.lastKey) return;
    this.lastKey = key;

    const kids: HTMLElement[] = [];
    const busy = s.running || s.offline;

    if (s.stage === "interview") {
      const strip = document.createElement("div");
      strip.className = "ca-topics mono";
      const have = new Set(s.covered);
      for (const t of TOPICS) {
        const chip = document.createElement("span");
        chip.className = have.has(t) ? "ca-topic on" : "ca-topic muted";
        chip.textContent = have.has(t) ? `✓ ${t}` : t;
        strip.append(chip);
      }
      kids.push(strip);
    }

    const row = document.createElement("div");
    row.className = "ca-row";

    const btn = (
      label: string,
      onClick: () => void,
      opts: { primary?: boolean; disabled?: boolean; title?: string; active?: boolean } = {},
    ) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `hb${opts.primary ? " primary" : ""}`;
      b.textContent = label;
      b.disabled = opts.disabled ?? busy;
      if (opts.title) b.title = opts.title;
      if (opts.active) b.setAttribute("aria-pressed", "true");
      b.addEventListener("click", onClick);
      row.append(b);
    };

    switch (s.stage) {
      case "ideas":
        btn(
          "start interview →",
          () => {
            if (s.articleWords === 0) this.hooks.showLeaf("dump");
            this.hooks.setStage("interview");
            if (s.said === 0) this.hooks.send("Ready for the interview.");
          },
          { primary: true, title: "Move to the interview stage and start with question 1" },
        );
        btn("find threads", () => this.hooks.send("Read my dump and point out the main threads."), {
          disabled: busy || s.dumpWords === 0,
          title:
            s.dumpWords === 0
              ? "Add some rough notes in 1 · dump first"
              : "Ask the coach what stands out in your dump",
        });
        break;

      case "interview":
        if (s.said === 0) {
          btn("ask first question →", () => this.hooks.send("Ready for the interview."), {
            primary: true,
          });
        }
        if (s.covered.length >= TOPICS.length) {
          btn("view brief", () => this.hooks.showLeaf("brief"), { disabled: false });
          btn(
            "outline →",
            () => {
              this.hooks.setStage("outline");
              this.hooks.showLeaf("article");
            },
            { disabled: s.offline },
          );
          btn(
            "start drafting →",
            () => {
              this.hooks.setStage("draft");
              this.hooks.showLeaf("article");
            },
            { primary: true, disabled: s.offline },
          );
        }
        break;

      case "outline":
        btn(
          "check outline",
          () => {
            this.hooks.showLeaf("article");
            this.hooks.send("Check my outline against my brief.");
          },
          { primary: true },
        );
        btn(
          "start drafting →",
          () => {
            this.hooks.setStage("draft");
            this.hooks.showLeaf("article");
          },
          { disabled: s.offline },
        );
        break;

      case "draft":
        if (!s.drafted) {
          btn("next section", () => this.hooks.send("/next"));
          btn("section done", () => this.hooks.send("done"));
        }
        btn("critique draft →", () => this.hooks.send("/critique"), { primary: true });
        btn("read as reader", () => this.hooks.send("/reader"));
        break;

      case "critique":
        btn("run critique", () => this.hooks.send("/critique"), { primary: true });
        btn("read as reader", () => this.hooks.send("/reader"));
        btn("polish passes →", () => this.hooks.setStage("polish"), { disabled: s.offline });
        break;

      case "polish":
        btn("run 4 core passes", () => this.hooks.send("/queue filler cut repeats typos"), {
          primary: true,
          title: "Queue filler, cut, repeats, and typos in order",
        });
        for (const p of CORE_PASSES) {
          btn(p, () => this.hooks.send(`/pass ${p}`), { title: `Run /pass ${p}` });
        }
        break;
    }

    if (row.children.length > 0) kids.push(row);

    if (s.stage === "polish") {
      const more = document.createElement("details");
      more.className = "ca-more mono";
      const sum = document.createElement("summary");
      sum.className = "muted";
      sum.textContent = `more passes · strictness: ${s.strictness}`;
      const body = document.createElement("div");
      body.className = "ca-row";
      for (const p of EXTRA_PASSES) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "hb";
        b.textContent = p;
        b.disabled = busy;
        b.addEventListener("click", () => this.hooks.send(`/pass ${p}`));
        body.append(b);
      }
      for (const level of STRICTNESS) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "hb";
        b.textContent = level;
        b.disabled = busy;
        if (s.strictness === level) b.setAttribute("aria-pressed", "true");
        b.addEventListener("click", () => this.hooks.send(`/strict ${level}`));
        body.append(b);
      }
      more.append(sum, body);
      kids.push(more);
    }

    this.root.hidden = kids.length === 0;
    this.root.replaceChildren(...kids);
  }
}
