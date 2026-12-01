// Articles: the `>` idea field and the inbox (`GET` and `POST /api/inbox`, `→ article` on each idea), every
// article from the AHP root session list and its `_meta.sparring`, `+ new article`, and the keys j, k, enter, n
// and i. There is no REST list; a save made elsewhere reaches the row through root/sessionSummaryChanged. Above
// the foot sits the backup line (backup.ts).
import "@fontsource/source-serif-4/400.css";
import "@fontsource/jetbrains-mono/400.css";
import "./base.css";
import "./index.css";
import "./guide.css";
import type { SessionSummary } from "@microsoft/agent-host-protocol";
import { slugProblem, uniqueSlug } from "@sparring/protocol/slug";
import { ahp, useAhp } from "./ahp/hub.ts";
import { ApiError, api, type Idea } from "./api.ts";
import { BackupFoot } from "./backup.ts";
import { daemonHost } from "./config.ts";
import { Guide } from "./guide.ts";
import { inboxRows, wireSlugField } from "./inbox.ts";
import { Keys } from "./keys.ts";
import { ensureLogin } from "./login.ts";
import { headLine, rowSub, rowTail } from "./rows.ts";
import { ArticleList, metaOf } from "./session.ts";
import { connectionWords } from "./status.ts";
import { wireTheme } from "./theme.ts";
import { UpdateWatch } from "./update.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
wireTheme($<HTMLButtonElement>("theme"));

const els = {
  rows: $("articles"),
  empty: $("empty"),
  listError: $("list-error"),
  headLine: $("head-line"),
  conn: $("conn"),
  newBtn: $<HTMLButtonElement>("new-btn"),
  newForm: $<HTMLFormElement>("new"),
  newTitle: $<HTMLInputElement>("new-title"),
  newInput: $<HTMLInputElement>("new-slug"),
  newError: $("new-error"),
  newGo: $<HTMLButtonElement>("new-go"),
  newCancel: $<HTMLButtonElement>("new-cancel"),
  emptyStart: $<HTMLButtonElement>("empty-start"),
  ideaForm: $<HTMLFormElement>("idea-form"),
  idea: $<HTMLInputElement>("idea"),
  startBtn: $<HTMLButtonElement>("start-btn"),
  saveIdeaBtn: $<HTMLButtonElement>("save-idea-btn"),
  ideaError: $("idea-error"),
  inboxSec: $("inbox-sec"),
  inbox: $("inbox"),
};

const roomUrl = (slug: string, leaf?: "dump") =>
  `/room.html?slug=${encodeURIComponent(slug)}${leaf ? `&leaf=${leaf}` : ""}`;

/** Warnings from making an article, handed to its Room to show (sessionStorage; lost only on a refused store). */
function handWarnings(slug: string, warnings: string[] | undefined): void {
  if (!warnings?.length) return;
  try {
    sessionStorage.setItem(`sparring-warnings:${slug}`, JSON.stringify(warnings));
  } catch {
    // The Room still notices a missing session on its own.
  }
}

const failed = (err: unknown) => (err instanceof ApiError ? err.message : "could not reach the daemon");

const backupFoot = new BackupFoot($("backup"), {
  get: api.backup,
  run: api.runBackup,
  words: failed,
  missing: (e) => e instanceof ApiError && e.status === 404,
});

function span(text: string, cls?: string): HTMLSpanElement {
  const s = document.createElement("span");
  if (cls) s.className = cls;
  s.textContent = text;
  return s;
}

function row(s: SessionSummary): HTMLAnchorElement | null {
  const m = metaOf(s);
  if (!m) return null;
  const a = document.createElement("a");
  a.className = "row";
  a.href = roomUrl(m.slug);
  a.dataset.slug = m.slug;
  const tail = span("", "mono muted tail");
  tail.append(...rowTail(m).map((p) => span(p.text, p.cls)));
  const top = span("", "top");
  top.append(span(s.title && s.title !== m.slug ? s.title : m.slug), tail);
  a.append(top);
  const sub = rowSub(m);
  if (sub) a.append(span(sub, "muted sub"));
  return a;
}

let list: ArticleList | undefined;
let shown = "";

function takenSlugs(): Set<string> {
  const out = new Set<string>();
  for (const s of list?.list() ?? []) {
    const m = metaOf(s);
    if (m) out.add(m.slug);
  }
  return out;
}

function todayStamp(): string {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `draft-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function titleFrom(text: string): string | undefined {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 0 && line.length <= 90 ? line : undefined;
}

function render(): void {
  if (!list) return;
  const sessions = list.list();
  // Rebuild only when something a row shows has changed, so a focused or hovered row is left alone.
  const key = JSON.stringify([
    list.loaded,
    list.error,
    sessions.map((s) => {
      const m = metaOf(s);
      return m ? [s.title, m.slug, rowTail(m), rowSub(m), m.provider, m.tokens] : null;
    }),
  ]);
  if (key === shown) return;
  shown = key;
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.slug;
  els.rows.replaceChildren(...sessions.map(row).filter((r): r is HTMLAnchorElement => r !== null));
  if (focused) els.rows.querySelector<HTMLElement>(`[data-slug="${CSS.escape(focused)}"]`)?.focus();
  els.empty.hidden = !list.loaded || sessions.length > 0;
  els.listError.textContent = list.error
    ? `could not list articles · ${list.error} · it tries again on reconnect`
    : "";
  const head = headLine(sessions.map(metaOf).filter((m) => m !== undefined));
  els.headLine.textContent = head;
}

function renderConn(): void {
  els.conn.textContent = `${daemonHost()} · ${connectionWords(ahp().info)}`;
}

// ───────────────────────────── + new article ─────────────────────────────

let slugEdited = false;

function openNew(): void {
  slugEdited = false;
  els.newBtn.hidden = true;
  els.newForm.hidden = false;
  els.newError.textContent = "";
  els.newTitle.focus();
}
function closeNew(): void {
  slugEdited = false;
  els.newForm.hidden = true;
  els.newBtn.hidden = false;
  els.newTitle.value = "";
  els.newInput.value = "";
  els.newError.textContent = "";
}
els.newBtn.addEventListener("click", openNew);
els.emptyStart.addEventListener("click", () => {
  void startQuick("");
});
els.newCancel.addEventListener("click", () => {
  closeNew();
  els.newBtn.focus();
});
els.newTitle.addEventListener("input", () => {
  if (slugEdited) return;
  const t = els.newTitle.value.trim();
  els.newInput.value = t ? uniqueSlug(t, takenSlugs(), todayStamp()) : "";
  els.newError.textContent = "";
});
els.newInput.addEventListener("input", () => {
  slugEdited = els.newInput.value.trim() !== "";
});
wireSlugField(els.newInput, els.newError, slugProblem);
for (const field of [els.newTitle, els.newInput]) {
  field.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeNew();
      els.newBtn.focus();
    }
  });
}
els.newForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = els.newTitle.value.trim();
  const rawSlug = els.newInput.value.trim();
  const slug = rawSlug || uniqueSlug(title, takenSlugs(), todayStamp());
  const problem = slugProblem(slug);
  if (problem) {
    els.newError.textContent = problem;
    els.newInput.focus();
    return;
  }
  els.newGo.disabled = true;
  els.newGo.textContent = "creating…";
  try {
    handWarnings(slug, (await api.createArticle(slug, title ? { title } : undefined)).warnings);
    location.href = roomUrl(slug, "dump");
  } catch (err) {
    els.newError.textContent = `not created · ${failed(err)}`;
    els.newGo.disabled = false;
    els.newGo.textContent = "create article";
    els.newInput.focus();
  }
});

// ───────────────────────────── ideas ─────────────────────────────

/** Made once the writer is logged in, so the card never sits over the login form. */
let guide: Guide | undefined;
let ideaCount = 0;

function renderInbox(items: Idea[]): void {
  ideaCount = items.length;
  // Leave the list alone while a slug is being typed into one of its rows.
  if (els.inbox.querySelector("form.slug")) {
    guide?.update({ where: "articles", ideas: ideaCount });
    return;
  }
  els.inbox.replaceChildren(
    ...inboxRows(items, {
      check: slugProblem,
      taken: takenSlugs,
      opened: () => guide?.retarget(),
      article: async (idea, slug) => {
        try {
          const title = titleFrom(idea.text);
          handWarnings(
            slug,
            (await api.createArticle(slug, { inboxId: idea.id, ...(title ? { title } : {}) })).warnings,
          );
        } catch (err) {
          throw new Error(failed(err));
        }
        location.href = roomUrl(slug, "dump");
      },
      drop: async (idea) => {
        try {
          await api.dropIdea(idea.id);
        } catch (err) {
          throw new Error(failed(err));
        }
        await loadInbox();
      },
    }),
  );
  els.inboxSec.hidden = items.length === 0;
  guide?.update({ where: "articles", ideas: ideaCount });
  guide?.retarget();
}

async function loadInbox(): Promise<void> {
  try {
    const items = await api.inbox();
    renderInbox(Array.isArray(items) ? items : []);
  } catch (err) {
    showIdeaError(`inbox · ${failed(err)}`);
  }
}

function showIdeaError(text: string): void {
  els.ideaError.textContent = text;
  els.ideaError.hidden = text === "";
}

async function startQuick(text: string): Promise<void> {
  const slug = uniqueSlug(text, takenSlugs(), todayStamp());
  const title = titleFrom(text);
  els.idea.disabled = true;
  els.startBtn.disabled = true;
  els.saveIdeaBtn.disabled = true;
  els.startBtn.textContent = "opening…";
  showIdeaError("");
  try {
    handWarnings(
      slug,
      (
        await api.createArticle(slug, {
          ...(title ? { title } : {}),
          ...(text ? { dump: text } : {}),
        })
      ).warnings,
    );
    location.href = roomUrl(slug, "dump");
  } catch (err) {
    showIdeaError(`not started · ${failed(err)}`);
    els.idea.disabled = false;
    els.startBtn.disabled = false;
    els.saveIdeaBtn.disabled = false;
    els.startBtn.textContent = "start writing →";
    els.idea.focus();
  }
}

els.idea.addEventListener("input", () => showIdeaError(""));
els.startBtn.addEventListener("click", () => void startQuick(els.idea.value.trim()));
els.ideaForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = els.idea.value.trim();
  if (!text) return;
  els.idea.disabled = true;
  els.startBtn.disabled = true;
  els.saveIdeaBtn.disabled = true;
  try {
    await api.addIdea(text);
    els.idea.value = "";
    await loadInbox();
  } catch (err) {
    showIdeaError(`not kept · ${failed(err)}`);
  } finally {
    els.idea.disabled = false;
    els.startBtn.disabled = false;
    els.saveIdeaBtn.disabled = false;
    els.idea.focus();
  }
});
els.idea.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    void startQuick(els.idea.value.trim());
  } else if (e.key === "Escape") {
    e.preventDefault();
    els.idea.blur();
  }
});

// ───────────────────────────── keys ─────────────────────────────

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
  const rows = [...els.rows.querySelectorAll<HTMLAnchorElement>("a.row")];
  const at = rows.indexOf(document.activeElement as HTMLAnchorElement);
  const down = e.key === "j" || e.key === "ArrowDown";
  if (down || e.key === "k" || e.key === "ArrowUp") {
    if (rows.length === 0) return;
    e.preventDefault();
    const next = at < 0 ? (down ? 0 : rows.length - 1) : at + (down ? 1 : -1);
    rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
  } else if (e.key === "Enter" && at >= 0) {
    e.preventDefault();
    location.href = rows[at]?.href ?? location.href;
  } else if (e.key === "n") {
    e.preventDefault();
    openNew();
  } else if (e.key === "i") {
    e.preventDefault();
    els.idea.focus();
  } else if (e.key === "g") {
    e.preventDefault();
    document.getElementById("guide-btn")?.click();
  } else if (e.key === "t") {
    e.preventDefault();
    document.getElementById("theme")?.click();
  }
});

new Keys(
  [
    {
      title: "articles",
      items: [
        { keys: "j  ↓", what: "next article" },
        { keys: "k  ↑", what: "previous article" },
        { keys: "Enter", what: "open the article that has the focus" },
        { keys: "n", what: "new article" },
        { keys: "i", what: "write down an idea" },
        { keys: "Mod+Enter", what: "start writing from the idea field" },
        { keys: "g", what: "show or hide the guide" },
        { keys: "t", what: "change the theme: auto, light, dark" },
      ],
    },
  ],
  document.getElementById("keys-btn"),
);

// ───────────────────────────── start ─────────────────────────────

async function main(): Promise<void> {
  new UpdateWatch().start();
  renderConn();
  await ensureLogin(() => {
    ahp().retryNow();
    void loadInbox();
  });
  guide = new Guide("articles", $<HTMLButtonElement>("guide-btn"), $("guide-slot"));
  guide.update({ where: "articles", ideas: ideaCount });
  void loadInbox();
  void backupFoot.load();
  // The night's run, or one made from a terminal, shows within a minute.
  setInterval(() => void backupFoot.load(), 60_000);
  useAhp();
  const conn = ahp();
  list = new ArticleList(conn);
  list.onChange(render);
  conn.onInfo(renderConn);
  // Ideas added elsewhere (`/idea` in a Room, another device) show on the next reconnect or return to the tab.
  let wasOpen = conn.info.status === "open";
  conn.onInfo((i) => {
    const open = i.status === "open";
    if (open && !wasOpen) void loadInbox();
    wasOpen = open;
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void loadInbox();
      void backupFoot.load();
    }
  });
  setInterval(() => {
    renderConn();
    render(); // save ages move on
    backupFoot.render();
  }, 1000);
  renderConn();
}

void main();
