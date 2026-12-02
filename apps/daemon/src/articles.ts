// Articles on disk. `~/writing` is a git repo and `<slug>/article.md` in it is the article: the daemon saves
// with a base_sha check, writes atomically and commits through one git queue. SQLite holds the row, never the
// text. `metaFor` builds the `_meta.sparring` an article's AHP session carries.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { wordCount } from "@sparring/protocol/blocks";
import { PASSES, type Stage, type TOPICS } from "@sparring/protocol/commands";
import type { LetterKind, SparringMeta } from "@sparring/protocol/meta";
import type { Note, NoteStatus } from "@sparring/protocol/notes";
import {
  type CorpusEntry,
  type OverlapSpan,
  overlap,
  overlapIndex,
  overlapWords,
} from "@sparring/protocol/overlap";
import { provenance } from "@sparring/protocol/provenance";
import { type PostMeta, type PublishJob, postMeta } from "@sparring/protocol/publish";
import { slugProblem } from "@sparring/protocol/slug";
import { tells } from "@sparring/protocol/tells";
import type { Db } from "./db.ts";
import { GitQueue } from "./git.ts";
import { PROMPTS_DIR } from "./prompt.ts";

export const FILES = ["article", "dump", "brief"] as const;
export type FileName = (typeof FILES)[number];

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error ?? status));
  }
}

export interface ArticleRow {
  id: string;
  slug: string;
  provider: string;
  /** The article's AHP chat, `ahp-chat:/<uuid>`; null until the coach has made it. */
  chat: string | null;
  stage: string;
  strictness: string;
  authorship: string;
  article_sha: string | null;
  last_commit: string | null;
  saved_at: string | null;
  last_line: string | null;
  open_question: string | null;
  created_at: string;
  [k: string]: unknown;
}

/** The AHP session of an article: one per article, named by its id. */
export const sessionUri = (articleId: string) => `ahp-session:/${articleId}`;

export interface SaveResult {
  sha: string;
  /** The commit this save made, or null when it was left for the next commit. */
  commit: string | null;
}

export const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
export const sha256Bytes = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export const ASSET_MAX_BYTES = 10 * 1024 * 1024;
export const ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(png|jpg|jpeg|webp|gif|avif)$/;

const ASSET_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};

/** Sniffs magic bytes for supported raster image formats; null for anything else (including SVG/HTML). */
export function sniffImageFormat(bytes: Buffer): { ext: string; mime: string } | null {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { ext: "png", mime: "image/png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (bytes.length >= 6) {
    const hdr = bytes.subarray(0, 6).toString("ascii");
    if (hdr === "GIF87a" || hdr === "GIF89a") return { ext: "gif", mime: "image/gif" };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = bytes.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis") return { ext: "avif", mime: "image/avif" };
  }
  return null;
}

const now = () => new Date().toISOString();

export interface ArticlesOptions {
  gitName: string;
  gitEmail: string;
  defaultProvider: string;
  /** A save that is not Cmd+S commits only when the article's last commit is at least this old. */
  commitEveryMs?: number;
  /** Where the built-in pass files are: `prompts/passes`. */
  passesDir?: string;
  /** The resume letter is made after this long away (ms): 24 hours. */
  resumeAfterMs?: number;
}

/** What the Room shows on coming back: built from the row and the notes, with no agent. */
export interface Resume {
  stage: string;
  savedAt: string | null;
  /** When the article was last opened before this. */
  awaySince: string;
  openQuestion?: string;
  /** The live notes the writer has not had on screen, in the order they were left. */
  unread: { id: string; kind: string; pass: string; span: string }[];
}

const RESUME_AFTER_MS = 24 * 3600_000;
/** The most pasted spans an article keeps; the oldest go first. */
const PASTES_MAX = 200;
/** A paste longer than this is checked up to here. */
export const PASTE_MAX_CHARS = 100_000;

/** A pasted span that matched the coach's words, as `pastes_json` keeps it. */
export interface Paste {
  text: string;
  /** Where the coach said it: `interview q2`, `note c08`. */
  source: string;
  at: string;
}
const PASS_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export class Articles {
  readonly git: GitQueue;
  private readonly commitEveryMs: number;
  private readonly lastCommitAt = new Map<string, number>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  /** The coach's draft of each drafted article, as its `draft_commit` holds it: the provenance baseline. */
  private readonly baselines = new Map<string, { commit: string; text: string }>();
  /** Set by the coach: makes a new article's session and chat before `create` answers. */
  onCreated: ((row: ArticleRow) => Promise<void>) | undefined;
  /** Set by the coach: a save or a commit changed what `metaFor` reads. */
  onChanged: ((row: ArticleRow) => void) | undefined;
  /** Set by the coach: the same, for a change a reload must not outrun (a dismissed letter line): sent at once. */
  onChangedNow: ((row: ArticleRow) => void) | undefined;
  /** Set by the coach: what `metaFor` takes from the coach itself (the run, a sign-in that is needed). */
  metaExtra: ((row: ArticleRow) => Partial<SparringMeta>) | undefined;
  /** Set by the publisher: the article's last publish job, for `_meta.sparring.publish`. */
  publishMeta: ((row: ArticleRow) => PublishJob | null) | undefined;

  constructor(
    private readonly db: Db,
    readonly dir: string,
    private readonly opts: ArticlesOptions,
  ) {
    this.git = new GitQueue(dir);
    this.commitEveryMs = opts.commitEveryMs ?? 60_000;
  }

  /** Makes `~/writing` a git repo with its own identity and a first commit, when it is not one yet. */
  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await this.git.serial(async () => {
      if (!existsSync(join(this.dir, ".git"))) await this.git.raw(["init", "-q", "-b", "main"]);
      const name = await this.git.raw(["config", "--local", "user.name"], { ok: [0, 1] });
      if (name.code !== 0) await this.git.raw(["config", "--local", "user.name", this.opts.gitName]);
      const email = await this.git.raw(["config", "--local", "user.email"], { ok: [0, 1] });
      if (email.code !== 0) await this.git.raw(["config", "--local", "user.email", this.opts.gitEmail]);
      for (const [file, text] of [
        ["STYLE.md", "# Style\n\n## Do not flag\n"],
        ["inbox.md", ""],
      ] as const) {
        if (!existsSync(join(this.dir, file))) await writeFile(join(this.dir, file), text);
      }
      const head = await this.git.raw(["rev-parse", "--verify", "-q", "HEAD"], { ok: [0, 1] });
      if (head.code !== 0) {
        await this.git.raw(["add", "--", "STYLE.md", "inbox.md"]);
        await this.git.raw(["commit", "-q", "-m", "writing repo"]);
      }
      await this.seedPasses();
    });
    for (const row of this.all()) if (row.authorship === "drafted") await this.draftBaseline(row.slug);
  }

  private get passesDir(): string {
    return this.opts.passesDir ?? join(PROMPTS_DIR, "passes");
  }

  /**
   * Copies each built-in pass that `~/writing/passes/` lacks, and commits the new files. A file the writer has
   * there already, edited or not, is never touched. Inside the git queue.
   */
  private async seedPasses(): Promise<void> {
    const made: string[] = [];
    for (const name of PASSES) {
      const to = join(this.dir, "passes", `${name}.md`);
      if (existsSync(to)) continue;
      const text = await readFile(join(this.passesDir, `${name}.md`), "utf8").catch(() => "");
      if (!text) continue;
      await mkdir(join(this.dir, "passes"), { recursive: true });
      await writeFile(to, text);
      made.push(`passes/${name}.md`);
    }
    if (made.length > 0) await this.commitPaths(made, "pass files");
  }

  all(): ArticleRow[] {
    return this.db.all<ArticleRow>("SELECT * FROM articles ORDER BY created_at");
  }

  byId(id: string): ArticleRow | undefined {
    return this.db.all<ArticleRow>("SELECT * FROM articles WHERE id = ?", id)[0];
  }

  /** The article's folder in the writing repo, absolute. */
  folder(slug: string): string {
    return join(this.dir, slug);
  }

  setChat(id: string, chat: string): void {
    this.db.run("UPDATE articles SET chat = ? WHERE id = ?", chat, id);
  }

  setStage(id: string, stage: Stage): void {
    this.db.run("UPDATE articles SET stage = ? WHERE id = ?", stage, id);
  }

  setStrictness(id: string, strictness: string): void {
    this.db.run("UPDATE articles SET strictness = ? WHERE id = ?", strictness, id);
  }

  /** The last host line, for the Articles row's sub line. */
  setLastLine(id: string, line: string): void {
    this.db.run("UPDATE articles SET last_line = ? WHERE id = ?", line.slice(0, 200), id);
  }

  /**
   * The whole `_meta.sparring` of an article, from its row, its files and its last publish job.
   */
  metaFor(row: ArticleRow): SparringMeta {
    const text = (() => {
      try {
        return readFileSync(this.path(row.slug, "article"), "utf8");
      } catch {
        return "";
      }
    })();
    const notes = JSON.parse(String(row.brief_notes_json ?? "[]")) as { topic?: unknown }[];
    const covered = [...new Set(notes.map((n) => n.topic).filter((x): x is string => typeof x === "string"))];
    const letter = JSON.parse(String(row.letter_json ?? "[]")) as SparringMeta["letter"];
    const live = this.db.all<{ seen_at: string | null }>(
      "SELECT seen_at FROM comments WHERE article_id = ? AND status IN ('open', 'disagreed')",
      row.id,
    );
    const prNumber = typeof row.pr_number === "number" ? row.pr_number : undefined;
    const prUrl = typeof row.pr_url === "string" ? row.pr_url : undefined;
    return {
      slug: row.slug,
      provider: row.provider === "claude" ? "claude" : "demo",
      stage: row.stage as Stage,
      covered,
      authorship: row.authorship === "drafted" ? "drafted" : "coached",
      drafting: typeof row.draft_grant === "string" && row.draft_grant !== "",
      coachQuiet: Number(row.coach_quiet ?? 0) === 1,
      offline: Number(row.offline ?? 0) === 1,
      ...this.provenanceMeta(row, text),
      wordCount: wordCount(text),
      savedAt: row.saved_at ?? null,
      articleSha: row.article_sha ?? null,
      commit: row.last_commit ?? null,
      tells: (({ em, oneSentence, notXButY }) => ({ em, oneSentence, notXButY }))(tells(text)),
      pastedWords: overlapWords(overlap(text, this.pastes(row))),
      openComments: live.length,
      unreadComments: live.filter((c) => c.seen_at === null).length,
      commentsRev: Number(row.comments_rev ?? 0),
      run: null,
      queued: 0,
      letter: letter.slice(-3).map((l) => ({ ...l, kind: l.kind as LetterKind })),
      ...(row.open_question ? { openQuestion: row.open_question.slice(0, 200) } : {}),
      ...(row.last_line ? { lastLine: row.last_line.slice(0, 200) } : {}),
      publish: this.publishMeta?.(row) ?? null,
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(prUrl !== undefined ? { prUrl } : {}),
      tokens: Number(row.tokens_in ?? 0) + Number(row.tokens_out ?? 0),
      ...this.metaExtra?.(row),
    };
  }

  /** `yoursPct` and `blocks` of a drafted article, from the page and the coach's draft. */
  private provenanceMeta(row: ArticleRow, text: string): Pick<SparringMeta, "yoursPct" | "blocks"> {
    const base = row.authorship === "drafted" ? this.baselines.get(row.slug) : undefined;
    if (!base || base.commit !== row.draft_commit) return {};
    const p = provenance(base.text, text);
    return { yoursPct: p.yoursPct, blocks: p.counts };
  }

  row(slug: string): ArticleRow {
    const row = this.db.all<ArticleRow>("SELECT * FROM articles WHERE slug = ?", slug)[0];
    if (!row) throw new HttpError(404, { error: `no article ${slug}` });
    return row;
  }

  /**
   * Checks the slug rule, then makes the folder, its three files, a commit and the row, then (through the coach)
   * the article's session and chat. `id` is given when an AHP client chose the session URI.
   */
  async create(
    slug: string,
    provider?: string,
    id: string = randomUUID(),
    seed: { dump?: string; title?: string } = {},
  ): Promise<ArticleRow> {
    const problem = slugProblem(slug);
    if (problem) throw new HttpError(400, { error: problem });
    if (this.db.all("SELECT 1 FROM articles WHERE slug = ?", slug).length > 0) {
      throw new HttpError(409, { error: `${slug} already exists` });
    }
    const folder = join(this.dir, slug);
    if (existsSync(folder))
      throw new HttpError(409, { error: `${slug} is already a folder in the writing repo` });
    const cleanTitle = (seed.title ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    const commit = await this.git.serial(async () => {
      await mkdir(folder);
      for (const f of FILES) await writeFile(join(folder, `${f}.md`), f === "dump" ? (seed.dump ?? "") : "");
      const meta = { title: cleanTitle, description: "", date: "", answers: ["", "", ""] };
      await writeFile(join(folder, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
      await this.git.raw(["add", "--", slug]);
      await this.git.raw(["commit", "-q", "-m", `new article ${slug}`, "--", slug]);
      return (await this.git.raw(["rev-parse", "HEAD"])).stdout.trim();
    });
    const at = now();
    this.db.run(
      `INSERT INTO articles (id, slug, provider, article_sha, last_commit, saved_at, dump_baseline_commit,
         created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      slug,
      provider ?? this.opts.defaultProvider,
      sha256(""),
      commit,
      at,
      seed.dump ? commit : null,
      at,
    );
    this.lastCommitAt.set(slug, Date.now());
    // The session comes with the article. If making it fails the article still stands: `sessionError` says so,
    // the Room offers `start it` (POST /api/articles/<slug>/session), and the next start makes it too.
    const row = this.row(slug);
    try {
      await this.ensureSession(slug);
      this.sessionErrors.delete(slug);
    } catch (e) {
      console.error(e);
      this.sessionErrors.set(slug, e instanceof Error ? e.message : String(e));
    }
    return row;
  }

  /** Why the last try to make an article's coach session failed, if it did. */
  readonly sessionErrors = new Map<string, string>();

  /** Makes the article's AHP session and chat if it has none. Throws when that fails. */
  async ensureSession(slug: string): Promise<void> {
    await this.onCreated?.(this.row(slug));
  }

  private path(slug: string, file: FileName) {
    return join(this.dir, slug, `${file}.md`);
  }

  /** One of the article's three files as it is on disk; "" when it is missing. */
  read(slug: string, file: FileName): Promise<string> {
    return readFile(this.path(slug, file), "utf8").catch(() => "");
  }

  /** `~/writing/STYLE.md`, or "". */
  style(): Promise<string> {
    return readFile(join(this.dir, "STYLE.md"), "utf8").catch(() => "");
  }

  /**
   * A pass file, `~/writing/passes/<id>.md`, or undefined. The id is a pass name, never a path. A built-in pass
   * whose file the writer deleted or emptied is read from the built-in copy.
   */
  async pass(id: string): Promise<string | undefined> {
    if (!PASS_NAME.test(id)) return undefined;
    const own = await readFile(join(this.dir, "passes", `${id}.md`), "utf8").catch(() => undefined);
    if (own?.trim()) return own;
    if (!(PASSES as readonly string[]).includes(id)) return undefined;
    const builtIn = await readFile(join(this.passesDir, `${id}.md`), "utf8").catch(() => undefined);
    return builtIn?.trim() ? builtIn : undefined;
  }

  /** Every pass that can run: the built-in ones in their order, then the writer's own files by name. */
  passNames(): string[] {
    let own: string[] = [];
    try {
      own = readdirSync(join(this.dir, "passes"))
        .filter((f) => f.endsWith(".md"))
        .map((f) => f.slice(0, -3))
        .filter((n) => PASS_NAME.test(n) && !(PASSES as readonly string[]).includes(n))
        .sort();
    } catch {
      // No folder: only the built-in ones.
    }
    return [...PASSES, ...own];
  }

  /** SHA-256 of article.md as it is on disk now. */
  async diskSha(slug: string): Promise<string> {
    return sha256(await this.read(slug, "article"));
  }

  // ───────────────────────────── the coach's turns ─────────────────────────────

  /**
   * The turn-start commit: commits the article folder if anything changed, and answers the commit that holds the
   * page as it is now (`turns.commit_before`). The tripwire restores from it.
   */
  turnCommit(slug: string): Promise<string> {
    return this.git.serial(async () => {
      await this.commitLocked(slug, "turn");
      return (await this.git.raw(["rev-parse", "HEAD"])).stdout.trim();
    });
  }

  /** `git diff <from> <to> -- <slug>/article.md`, through the queue. */
  async articleDiff(slug: string, from: string, to: string): Promise<string> {
    const r = await this.git.run(["diff", "--no-color", from, to, "--", `${slug}/article.md`], {
      ok: [0, 1, 128],
    });
    return r.code === 0 ? r.stdout : "";
  }

  /**
   * The tripwire fired: article.md changed during a turn and no recorded save explains it. The changed text is
   * committed to `refs/sparring/quarantine/<slug>` (the working tree untouched), then the page is restored from
   * the pre-turn commit. Answers the quarantine commit.
   */
  async quarantine(slug: string, commitBefore: string): Promise<string> {
    const row = this.row(slug);
    return this.git.serial(async () => {
      const changed = await this.read(slug, "article");
      const commit = await this.keepAt(`refs/sparring/quarantine/${slug}`, slug, changed, "quarantine");
      const before = await this.git.raw(["show", `${commitBefore}:${slug}/article.md`], { ok: [0, 128] });
      const text = before.code === 0 ? before.stdout : "";
      await atomicWrite(this.path(slug, "article"), text);
      this.db.run("UPDATE articles SET article_sha = ? WHERE id = ?", sha256(text), row.id);
      this.changed(slug);
      return commit;
    });
  }

  /**
   * `restore it`: the daemon commits the current page, then puts the quarantined text back and commits that.
   * Answers the new commit; 409 when nothing is quarantined.
   */
  async restoreQuarantine(slug: string): Promise<{ sha: string; commit: string | null }> {
    const row = this.row(slug);
    return this.git.serial(async () => {
      const ref = `refs/sparring/quarantine/${slug}`;
      const held = await this.git.raw(["show", `${ref}:${slug}/article.md`], { ok: [0, 128] });
      if (held.code !== 0) throw new HttpError(409, { error: "nothing is quarantined" });
      await this.commitLocked(slug, "before restore");
      await atomicWrite(this.path(slug, "article"), held.stdout);
      const sha = sha256(held.stdout);
      this.db.run("UPDATE articles SET article_sha = ?, saved_at = ? WHERE id = ?", sha, now(), row.id);
      const commit = await this.commitLocked(slug, "restore quarantined");
      this.changed(slug);
      return { sha, commit };
    });
  }

  /** Commits `text` as `<slug>/article.md` on top of `ref` (or HEAD), without touching the working tree. */
  private async keepAt(
    ref: string,
    slug: string,
    text: string,
    what: string,
    file = "article",
  ): Promise<string> {
    const blob = (await this.git.raw(["hash-object", "-w", "--stdin"], { input: text })).stdout.trim();
    const index = join(this.dir, ".git", `sparring-${what}-${randomUUID()}.index`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.git.raw(["read-tree", "HEAD"], { env });
      await this.git.raw(["update-index", "--add", "--cacheinfo", `100644,${blob},${slug}/${file}.md`], {
        env,
      });
      const tree = (await this.git.raw(["write-tree"], { env })).stdout.trim();
      const prev = await this.git.raw(["rev-parse", "--verify", "-q", ref], { ok: [0, 1] });
      const parents = ["-p", prev.code === 0 ? prev.stdout.trim() : "HEAD"];
      const commit = (
        await this.git.raw(["commit-tree", tree, ...parents, "-m", `${what} ${slug}/${file}.md`])
      ).stdout.trim();
      await this.git.raw(["update-ref", ref, commit]);
      return commit;
    } finally {
      await rm(index, { force: true });
    }
  }

  /** A coach turn begins: its `turns` row, `running`. */
  turnStarted(t: {
    turnId: string;
    articleId: string;
    origin: "writer" | "host" | "queue";
    stage: string;
    pass: string;
    commitBefore: string;
  }): void {
    this.db.run(
      `INSERT OR REPLACE INTO turns (turn_id, article_id, origin, status, stage, pass, commit_before, started_at)
       VALUES (?, ?, ?, 'running', ?, ?, ?, ?)`,
      t.turnId,
      t.articleId,
      t.origin,
      t.stage,
      t.pass,
      t.commitBefore,
      now(),
    );
  }

  turnEnded(turnId: string, status: TurnStatus, isQuestion: boolean, violation: boolean): void {
    this.db.run(
      "UPDATE turns SET status = ?, is_question = ?, violation = ?, ended_at = ? WHERE turn_id = ?",
      status,
      isQuestion ? 1 : 0,
      violation ? 1 : 0,
      now(),
      turnId,
    );
  }

  /** At start: every row still `running` becomes `interrupted`. Answers the articles they belong to. */
  interruptRunning(): string[] {
    const ids = this.db
      .all<{ article_id: string }>("SELECT DISTINCT article_id FROM turns WHERE status = 'running'")
      .map((r) => r.article_id);
    this.db.run("UPDATE turns SET status = 'interrupted', ended_at = ? WHERE status = 'running'", now());
    return ids;
  }

  /** The article's coach turns, oldest first, without the one named. */
  coachTurns(articleId: string, except = ""): { turn_id: string; stage: string; status: string }[] {
    return this.db.all(
      "SELECT turn_id, stage, status FROM turns WHERE article_id = ? AND turn_id != ? ORDER BY started_at, rowid",
      articleId,
      except,
    );
  }

  /** The pass of the article's last finished coach turn, or "". `done` after a `/next` turn hands over the section. */
  lastCoachPass(articleId: string, except = ""): string {
    const r = this.db.all<{ pass: string | null }>(
      "SELECT pass FROM turns WHERE article_id = ? AND turn_id != ? AND status = 'done' ORDER BY started_at DESC, rowid DESC LIMIT 1",
      articleId,
      except,
    )[0];
    return r?.pass ?? "";
  }

  /** The ids of the notes still waiting on the writer: open, or disagreed with. */
  openCommentIds(articleId: string): string[] {
    return this.db
      .all<{ id: string }>(
        "SELECT id FROM comments WHERE article_id = ? AND status IN ('open', 'disagreed') ORDER BY rowid",
        articleId,
      )
      .map((r) => r.id);
  }

  // ───────────────────────────── notes ─────────────────────────────

  /** Every note of an article, in the order they were left. */
  comments(articleId: string): Note[] {
    return this.db
      .all<Record<string, unknown>>("SELECT * FROM comments WHERE article_id = ? ORDER BY rowid", articleId)
      .map(noteOf);
  }

  comment(articleId: string, id: string): Note | undefined {
    const r = this.db.all<Record<string, unknown>>(
      "SELECT * FROM comments WHERE article_id = ? AND id = ?",
      articleId,
      id,
    )[0];
    return r ? noteOf(r) : undefined;
  }

  /** How many notes one coach turn has left. */
  commentsInTurn(articleId: string, turnId: string): number {
    return this.db.all("SELECT 1 FROM comments WHERE article_id = ? AND turn_id = ?", articleId, turnId)
      .length;
  }

  /** A new note, already validated: numbered per article (`c01`, `c02`), and `comments_rev` is bumped. */
  addComment(
    articleId: string,
    c: {
      turnId: string | null;
      file: string;
      kind: string;
      pass: string;
      briefLine: string | null;
      span: string;
      blockOrig: string;
      body: string;
    },
  ): Note {
    const last = this.db
      .all<{ id: string }>("SELECT id FROM comments WHERE article_id = ?", articleId)
      .reduce((n, r) => Math.max(n, Number(r.id.slice(1)) || 0), 0);
    const id = `c${String(last + 1).padStart(2, "0")}`;
    this.db.run(
      `INSERT INTO comments (article_id, id, turn_id, file, kind, pass, brief_line, span, block_orig, body,
         status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      articleId,
      id,
      c.turnId,
      c.file,
      c.kind,
      c.pass,
      c.briefLine,
      c.span,
      c.blockOrig,
      c.body,
      now(),
    );
    this.bumpRev(articleId);
    return this.comment(articleId, id) as Note;
  }

  /** Changes a note's status and whatever came with it, and bumps `comments_rev`. */
  setComment(
    articleId: string,
    id: string,
    patch: { status?: NoteStatus; bodyV2?: string; reply?: string; muted?: boolean },
  ): void {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (patch.status !== undefined) {
      sets.push("status = ?", "resolved_at = ?");
      vals.push(patch.status, patch.status === "open" || patch.status === "disagreed" ? null : now());
    }
    if (patch.bodyV2 !== undefined) {
      sets.push("body_v2 = ?");
      vals.push(patch.bodyV2);
    }
    if (patch.reply !== undefined) {
      sets.push("reply = ?");
      vals.push(patch.reply);
    }
    if (patch.muted !== undefined) {
      sets.push("muted = ?");
      vals.push(patch.muted ? 1 : 0);
    }
    if (sets.length === 0) return;
    this.db.run(
      `UPDATE comments SET ${sets.join(", ")} WHERE article_id = ? AND id = ?`,
      ...vals,
      articleId,
      id,
    );
    this.bumpRev(articleId);
  }

  /** `POST comments/seen`: the notes the writer has had on screen. */
  markSeen(slug: string, ids: readonly string[]): void {
    const row = this.row(slug);
    for (const id of ids)
      this.db.run(
        "UPDATE comments SET seen_at = ? WHERE article_id = ? AND id = ? AND seen_at IS NULL",
        now(),
        row.id,
        id,
      );
    this.changed(slug);
  }

  private bumpRev(articleId: string): void {
    this.db.run("UPDATE articles SET comments_rev = comments_rev + 1 WHERE id = ?", articleId);
  }

  setQuiet(id: string, on: boolean): void {
    this.db.run("UPDATE articles SET coach_quiet = ? WHERE id = ?", on ? 1 : 0, id);
  }

  /**
   * `dismiss c11 on purpose`: one line appended to STYLE.md under `## Do not flag`, and committed. The coach
   * reads STYLE.md at spawn and through `read_source`.
   */
  async doNotFlag(line: string): Promise<void> {
    await this.git.serial(async () => {
      const path = join(this.dir, "STYLE.md");
      const text = await readFile(path, "utf8").catch(() => "# Style\n");
      // The same span muted twice (in two articles, say) is one line.
      if (text.split("\n").some((l) => l.trim() === line.trim())) return;
      await atomicWrite(path, appendUnder(text, "## Do not flag", line));
      await this.commitPaths(["STYLE.md"], "do not flag");
    });
  }

  setOffline(id: string, on: boolean): void {
    this.db.run("UPDATE articles SET offline = ? WHERE id = ?", on ? 1 : 0, id);
  }

  /** The coach's last message when it ended in a question, or null. */
  setOpenQuestion(id: string, q: string | null): void {
    this.db.run(
      "UPDATE articles SET open_question = ? WHERE id = ?",
      q === null ? null : q.slice(0, 200),
      id,
    );
  }

  addTokens(id: string, input: number, output: number): void {
    this.db.run(
      "UPDATE articles SET tokens_in = tokens_in + ?, tokens_out = tokens_out + ? WHERE id = ?",
      Math.max(0, Math.round(input)),
      Math.max(0, Math.round(output)),
      id,
    );
  }

  /** What the coach last read of article.md; null when its child is new. */
  setAgentSeen(id: string, commit: string | null): void {
    this.db.run("UPDATE articles SET agent_seen_commit = ? WHERE id = ?", commit, id);
  }

  // ───────────────────────────── drafted mode ─────────────────────────────

  /** The single-use draft grant: a random string while live, null once spent or taken back. */
  setDraftGrant(id: string, grant: string | null): void {
    this.db.run("UPDATE articles SET draft_grant = ? WHERE id = ?", grant, id);
  }

  /** At start: every unspent grant is cleared. Answers the articles that had one. */
  clearGrants(): string[] {
    const ids = this.db
      .all<{ id: string }>("SELECT id FROM articles WHERE draft_grant IS NOT NULL")
      .map((r) => r.id);
    this.db.run("UPDATE articles SET draft_grant = NULL WHERE draft_grant IS NOT NULL");
    return ids;
  }

  /**
   * The accepted `write_draft`, as one job in the git queue. Commits the page as it is (`page_before_commit`) and
   * keeps the stage (`stage_before_draft`); writes article.md from the draft and commits it (`draft_commit`, also
   * `refs/sparring/drafts/<slug>/<n>`, whose parent is the page before it); then, in one statement, sets
   * authorship `drafted`, the stage `draft`, the coach quiet, what the coach last saw, and spends the grant. If
   * any step fails the page is put back from `page_before_commit` and nothing else has changed.
   */
  async writeDraft(slug: string, text: string): Promise<{ n: number; commit: string; stageBefore: string }> {
    return this.git.serial(async () => {
      const row = this.row(slug);
      const path = this.path(slug, "article");
      await this.commitLocked(slug, "before draft");
      const pageBefore = (await this.git.raw(["rev-parse", "HEAD"])).stdout.trim();
      const n = Number(row.draft_n ?? 0) + 1;
      try {
        await atomicWrite(path, text);
        // A draft that is the page word for word changes no file: it is still a commit of its own.
        const commit =
          (await this.commitLocked(slug, `draft ${n}`)) ??
          (
            await this.git.raw(["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", `draft ${n} ${slug}`])
          ).stdout.trim();
        await this.git.raw(["update-ref", `refs/sparring/drafts/${slug}/${n}`, commit]);
        this.db.run(
          `UPDATE articles SET authorship = 'drafted', stage = 'draft', coach_quiet = 1, draft_grant = NULL,
             draft_n = ?, page_before_commit = ?, draft_commit = ?, stage_before_draft = ?,
             agent_seen_commit = ?, article_sha = ?, saved_at = ? WHERE id = ?`,
          n,
          pageBefore,
          commit,
          row.stage,
          commit,
          sha256(text),
          now(),
          row.id,
        );
        this.baselines.set(slug, { commit, text });
        this.changed(slug);
        return { n, commit, stageBefore: row.stage };
      } catch (e) {
        const before = await this.git.raw(["show", `${pageBefore}:${slug}/article.md`], { ok: [0, 128] });
        const old = before.code === 0 ? before.stdout : "";
        await atomicWrite(path, old);
        this.db.run("UPDATE articles SET article_sha = ? WHERE id = ?", sha256(old), row.id);
        await this.commitLocked(slug, "draft rolled back").catch(() => null);
        this.changed(slug);
        throw e;
      }
    });
  }

  /**
   * `coached again`: commits the current page, restores the page from `page_before_commit`, returns the stage to
   * `stage_before_draft`, sets authorship `coached` and turns the quiet off. The coach's draft stays as its ref.
   */
  async backToCoached(slug: string): Promise<{ from: string; stage: string }> {
    return this.git.serial(async () => {
      const row = this.row(slug);
      const pageBefore = typeof row.page_before_commit === "string" ? row.page_before_commit : "";
      if (row.authorship !== "drafted" || !pageBefore)
        throw new HttpError(409, { error: "this article is not drafted" });
      await this.commitLocked(slug, "before coached again");
      const held = await this.git.raw(["show", `${pageBefore}:${slug}/article.md`], { ok: [0, 128] });
      const text = held.code === 0 ? held.stdout : "";
      await atomicWrite(this.path(slug, "article"), text);
      const stage = typeof row.stage_before_draft === "string" ? row.stage_before_draft : row.stage;
      this.db.run(
        `UPDATE articles SET authorship = 'coached', stage = ?, coach_quiet = 0, draft_grant = NULL,
           page_before_commit = NULL, draft_commit = NULL, stage_before_draft = NULL,
           article_sha = ?, saved_at = ? WHERE id = ?`,
        stage,
        sha256(text),
        now(),
        row.id,
      );
      this.baselines.delete(slug);
      await this.commitLocked(slug, "coached again");
      this.changed(slug);
      return { from: row.stage, stage };
    });
  }

  /** `GET shelf`: the page from before the draft, read from git at `page_before_commit`. 404 when nothing is there. */
  async shelf(slug: string): Promise<{ text: string; commit: string }> {
    const row = this.row(slug);
    const commit = typeof row.page_before_commit === "string" ? row.page_before_commit : "";
    if (row.authorship !== "drafted" || !commit)
      throw new HttpError(404, { error: "nothing is on the shelf" });
    const held = await this.git.run(["show", `${commit}:${slug}/article.md`], { ok: [0, 128] });
    return { text: held.code === 0 ? held.stdout : "", commit };
  }

  /** The coach's draft of a drafted article (the provenance baseline), read from git once and kept. */
  async draftBaseline(slug: string): Promise<{ n: number; commit: string; text: string } | null> {
    const row = this.row(slug);
    const commit = typeof row.draft_commit === "string" ? row.draft_commit : "";
    if (row.authorship !== "drafted" || !commit) return null;
    let have = this.baselines.get(slug);
    if (have?.commit !== commit) {
      const held = await this.git.run(["show", `${commit}:${slug}/article.md`], { ok: [0, 128] });
      have = { commit, text: held.code === 0 ? held.stdout : "" };
      this.baselines.set(slug, have);
    }
    return { n: Number(row.draft_n ?? 0), ...have };
  }

  // ───────────────────────────── the letter ─────────────────────────────

  /** Adds a host line to the article's letter (the margin keeps the last three). Answers its id. */
  addLetter(id: string, kind: LetterKind, text: string): string {
    const row = this.byId(id);
    if (!row) return "";
    const letter = JSON.parse(String(row.letter_json ?? "[]")) as SparringMeta["letter"];
    const lid = `l${randomUUID().slice(0, 8)}`;
    const line = { id: lid, kind, text: text.slice(0, 200), at: now() };
    // The same line said again takes the place of the older one, so a dismissed line has no twin behind it.
    const kept = letter.filter((l) => !(l.kind === line.kind && l.text === line.text));
    kept.push(line);
    this.db.run("UPDATE articles SET letter_json = ? WHERE id = ?", JSON.stringify(kept.slice(-10)), id);
    return lid;
  }

  letterLine(slug: string, letterId: string): SparringMeta["letter"][number] | undefined {
    const row = this.row(slug);
    const letter = JSON.parse(String(row.letter_json ?? "[]")) as SparringMeta["letter"];
    return letter.find((l) => l.id === letterId);
  }

  dropLetter(slug: string, letterId: string): void {
    const row = this.row(slug);
    const letter = JSON.parse(String(row.letter_json ?? "[]")) as SparringMeta["letter"];
    const gone = letter.find((l) => l.id === letterId);
    this.db.run(
      "UPDATE articles SET letter_json = ? WHERE id = ?",
      // An older copy of the same line (kept by a daemon from before lines were deduplicated) goes with it.
      JSON.stringify(
        letter.filter((l) => l.id !== letterId && !(gone && l.kind === gone.kind && l.text === gone.text)),
      ),
      row.id,
    );
    // Sent at once: a reload right after the click must not find the line in the session's meta again.
    this.changed(slug, true);
  }

  // ───────────────────────────── pasted words ─────────────────────────────

  /** The pasted spans recorded for an article: each matched the coach's words when it was pasted. */
  pastes(row: ArticleRow): Paste[] {
    try {
      const list = JSON.parse(String(row.pastes_json ?? "[]")) as unknown;
      if (!Array.isArray(list)) return [];
      return list.filter(
        (p): p is Paste => !!p && typeof p.text === "string" && typeof p.source === "string",
      );
    } catch {
      return [];
    }
  }

  /**
   * `POST pastes`: runs the overlap function on pasted text against what the coach said (`corpus`, less the
   * writer's `own` words), records the spans that match, and answers them with everything recorded so far.
   */
  recordPaste(
    slug: string,
    text: string,
    corpus: { entries: readonly CorpusEntry[]; own: readonly string[] },
  ): { spans: OverlapSpan[]; pastes: Paste[] } {
    const row = this.row(slug);
    const spans = overlap(text.slice(0, PASTE_MAX_CHARS), overlapIndex(corpus.entries, corpus.own));
    const have = this.pastes(row);
    if (spans.length === 0) return { spans, pastes: have };
    const known = new Set(have.map((p) => p.text));
    const at = now();
    for (const s of spans) {
      if (known.has(s.text)) continue;
      known.add(s.text);
      have.push({ text: s.text, source: s.source, at });
    }
    const pastes = have.slice(-PASTES_MAX);
    this.db.run("UPDATE articles SET pastes_json = ? WHERE id = ?", JSON.stringify(pastes), row.id);
    this.changed(slug);
    return { spans, pastes };
  }

  /**
   * What the coach wrote outside the chat, for the overlap corpus: every note's body (and its second version)
   * with the quoted spans taken out, since a quote in a note is the writer's own text, and the questions it put
   * in the brief. The `write_draft` input is never part of it.
   */
  coachWritten(row: ArticleRow): CorpusEntry[] {
    const unquoted = (body: string) => body.replace(/"[^"\n]*"|“[^”\n]*”/g, " \n\n ");
    const out: CorpusEntry[] = [];
    for (const n of this.comments(row.id)) {
      out.push({ source: `note ${n.id}`, text: unquoted(n.body) });
      if (n.body_v2) out.push({ source: `note ${n.id} v2`, text: unquoted(n.body_v2) });
    }
    const brief = JSON.parse(String(row.brief_notes_json ?? "[]")) as { question?: unknown }[];
    for (const b of brief)
      if (typeof b.question === "string" && b.question)
        out.push({ source: "brief question", text: b.question });
    return out;
  }

  /**
   * The article's coach turns as the overlap corpus names them: the stage, whether the coach asked, and the
   * commit that holds the page as it was when the turn began.
   */
  turnRows(
    articleId: string,
  ): { turn_id: string; stage: string; is_question: number; commit_before: string | null }[] {
    return this.db.all(
      "SELECT turn_id, stage, is_question, commit_before FROM turns WHERE article_id = ? ORDER BY started_at, rowid",
      articleId,
    );
  }

  // ───────────────────────────── publishing ─────────────────────────────

  /** `<slug>/meta.json`: the title, the description, the date and the three answers. Missing keys are empty. */
  async meta(slug: string): Promise<PostMeta> {
    this.row(slug);
    const raw = await readFile(join(this.dir, slug, "meta.json"), "utf8").catch(() => "{}");
    try {
      return postMeta(JSON.parse(raw));
    } catch {
      return postMeta({});
    }
  }

  /** `PUT meta`: writes meta.json atomically and commits it. Answers what was stored. */
  async saveMeta(slug: string, meta: PostMeta): Promise<{ meta: PostMeta; commit: string | null }> {
    this.row(slug);
    const clean: PostMeta = {
      title: meta.title.replace(/\s+/g, " ").trim().slice(0, 300),
      description: meta.description.replace(/\s+/g, " ").trim().slice(0, 1000),
      date: meta.date.trim().slice(0, 40),
      answers: meta.answers.map((x) => x.trim().slice(0, 2000)) as PostMeta["answers"],
    };
    return this.git.serial(async () => {
      await atomicWrite(join(this.dir, slug, "meta.json"), `${JSON.stringify(clean, null, 2)}\n`);
      const commit = await this.commitLocked(slug, "meta");
      return { meta: clean, commit };
    });
  }

  /**
   * The commit a publish names: whatever waits in the article's folder is committed, and the answer is the last
   * commit that touched the folder. It moves when the page, the brief, the dump or meta.json does.
   */
  publishCommit(slug: string): Promise<string> {
    this.row(slug);
    return this.git.serial(async () => {
      await this.commitLocked(slug, "publish");
      return (await this.git.raw(["rev-list", "-1", "HEAD", "--", slug])).stdout.trim();
    });
  }

  /** A file of the writing repo as a commit holds it, or null when it is not there. */
  async showAt(commit: string, path: string): Promise<string | null> {
    if (!/^[0-9a-f]{7,64}$/.test(commit)) return null;
    const r = await this.git.run(["show", `${commit}:${path}`], { ok: [0, 128] });
    return r.code === 0 ? r.stdout : null;
  }

  /** Binary file bytes from a commit of the writing repo, or null when missing. */
  async showBytesAt(commit: string, path: string): Promise<Buffer | null> {
    if (!/^[0-9a-f]{7,64}$/.test(commit)) return null;
    const r = await this.git.runBytes(["show", `${commit}:${path}`], { ok: [0, 128] });
    return r.code === 0 ? r.stdout : null;
  }

  /** Saves an uploaded image under `<slug>/assets/` after magic-byte validation and commits it. */
  async saveAsset(
    slug: string,
    rawName: string,
    bytes: Buffer,
  ): Promise<{ name: string; path: string; commit: string | null }> {
    this.row(slug);
    if (bytes.length === 0) throw new HttpError(400, { error: "image is empty" });
    if (bytes.length > ASSET_MAX_BYTES) throw new HttpError(413, { error: "image is over 10 MB" });
    const fmt = sniffImageFormat(bytes);
    if (!fmt) {
      throw new HttpError(415, { error: "unsupported image format · use png, jpg, webp, gif or avif" });
    }
    const baseName = rawName.split(/[/\\]/).pop() ?? "";
    const stemRaw = baseName
      .replace(/\.[^.]+$/, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const stem = stemRaw.slice(0, 40) || "image";
    const filename = `${stem}-${sha256Bytes(bytes).slice(0, 8)}.${fmt.ext}`;
    return this.git.serial(async () => {
      const dir = join(this.dir, slug, "assets");
      await mkdir(dir, { recursive: true });
      await atomicWriteBytes(join(dir, filename), bytes);
      const commit = await this.commitLocked(slug, `asset ${filename}`);
      return { name: filename, path: `assets/${filename}`, commit };
    });
  }

  /** Reads an article asset from `<slug>/assets/<name>`, refusing path escapes or missing files. */
  async readAsset(
    slug: string,
    name: string,
  ): Promise<{ bytes: Buffer; mime: string; size: number; mtimeMs: number }> {
    this.row(slug);
    if (!ASSET_NAME_RE.test(name)) throw new HttpError(404, { error: "no such image" });
    const dir = resolve(join(this.dir, slug, "assets"));
    const file = resolve(join(dir, name));
    if (!file.startsWith(dir + sep)) throw new HttpError(404, { error: "no such image" });
    try {
      const realDir = await realpath(dir);
      const realFile = await realpath(file);
      if (!realFile.startsWith(realDir + sep)) throw new HttpError(404, { error: "no such image" });
      const info = await stat(realFile);
      if (!info.isFile()) throw new HttpError(404, { error: "no such image" });
      const bytes = await readFile(realFile);
      const sniffed = sniffImageFormat(bytes);
      const ext = name.split(".").pop()?.toLowerCase() ?? "";
      return {
        bytes,
        mime: sniffed?.mime ?? ASSET_MIME[ext] ?? "application/octet-stream",
        size: info.size,
        mtimeMs: info.mtimeMs,
      };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(404, { error: "no such image" });
    }
  }

  /** The provenance numbers of the coached mode: what was asked, noted and refused. */
  publishCounts(row: ArticleRow): {
    questions: number;
    comments: number;
    done: number;
    dismissed: number;
    disagreed: number;
    violations: number;
  } {
    const turns = this.db.all<{ q: number | null; v: number | null }>(
      "SELECT SUM(is_question) AS q, SUM(violation) AS v FROM turns WHERE article_id = ?",
      row.id,
    )[0];
    const by = new Map<string, number>();
    for (const c of this.db.all<{ status: string; n: number }>(
      "SELECT status, COUNT(*) AS n FROM comments WHERE article_id = ? GROUP BY status",
      row.id,
    ))
      by.set(c.status, Number(c.n));
    return {
      questions: Number(turns?.q ?? 0),
      comments: [...by.values()].reduce((a, b) => a + b, 0),
      done: by.get("done") ?? 0,
      dismissed: by.get("dismissed") ?? 0,
      disagreed: by.get("disagreed") ?? 0,
      violations: Number(turns?.v ?? 0),
    };
  }

  /** The article's PR, as the Articles row and the sheet show it. */
  setPr(id: string, number: number, url: string): void {
    this.db.run("UPDATE articles SET pr_number = ?, pr_url = ? WHERE id = ?", number, url, id);
  }

  /** When the article's PR was merged, from `mergedAt`. */
  setPublishedAt(id: string, at: string): void {
    this.db.run("UPDATE articles SET published_at = ? WHERE id = ?", at, id);
  }

  // ───────────────────────────── brief notes ─────────────────────────────

  /**
   * One `note_brief` entry, already validated: the quote goes into brief.md under `## Quotes` and the question
   * under `## Questions`, committed through the queue; the row's `brief_notes_json` grows and `comments_rev` is
   * bumped. Answers the entries now held.
   */
  async addBriefNote(
    slug: string,
    note: { topic: (typeof TOPICS)[number]; quote: string; question?: string },
  ): Promise<{ topic: string; quote: string; question?: string }[]> {
    const row = this.row(slug);
    return this.git.serial(async () => {
      const path = this.path(slug, "brief");
      let text = await readFile(path, "utf8").catch(() => "");
      const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();
      text = appendUnder(text, "## Quotes", `- ${note.topic}: "${oneLine(note.quote)}"`);
      if (note.question)
        text = appendUnder(text, "## Questions", `- ${note.topic}: ${oneLine(note.question)}`);
      await atomicWrite(path, text);
      await this.commitLocked(slug, "brief note");
      const fresh = this.row(slug);
      const notes = JSON.parse(String(fresh.brief_notes_json ?? "[]")) as {
        topic: string;
        quote: string;
        question?: string;
      }[];
      notes.push({
        topic: note.topic,
        quote: note.quote,
        ...(note.question ? { question: note.question } : {}),
      });
      this.db.run(
        "UPDATE articles SET brief_notes_json = ?, comments_rev = comments_rev + 1 WHERE id = ?",
        JSON.stringify(notes),
        row.id,
      );
      this.changed(slug);
      return notes;
    });
  }

  // ───────────────────────────── the inbox ─────────────────────────────

  /** `~/writing/inbox.md` as ideas: one per non-empty line, `- <ISO time> <text>` when the daemon wrote it. */
  async inbox(): Promise<Idea[]> {
    const text = await readFile(join(this.dir, "inbox.md"), "utf8").catch(() => "");
    return parseInbox(text);
  }

  /** Appends one timestamped idea to inbox.md and commits it. */
  async addIdea(raw: string): Promise<Idea> {
    const text = raw.replace(/\s+/g, " ").trim().slice(0, 2000);
    if (!text) throw new HttpError(400, { error: "an idea needs some text" });
    return this.git.serial(async () => {
      const path = join(this.dir, "inbox.md");
      const before = await readFile(path, "utf8").catch(() => "");
      const line = `- ${now()} ${text}`;
      const sep = before === "" || before.endsWith("\n") ? "" : "\n";
      await atomicWrite(path, `${before}${sep}${line}\n`);
      await this.commitPaths(["inbox.md"], "idea");
      return ideaOf(line) as Idea;
    });
  }

  /** Takes an idea out of inbox.md (it became an article's dump) and commits that. 404 when it is not there. */
  async takeIdea(ideaId: string): Promise<Idea> {
    return this.git.serial(async () => {
      const path = join(this.dir, "inbox.md");
      const text = await readFile(path, "utf8").catch(() => "");
      const lines = text.split("\n");
      const i = lines.findIndex((l) => ideaOf(l)?.id === ideaId);
      if (i < 0) throw new HttpError(404, { error: "no such idea in inbox.md" });
      const idea = ideaOf(lines[i] as string) as Idea;
      lines.splice(i, 1);
      await atomicWrite(path, lines.join("\n"));
      await this.commitPaths(["inbox.md"], "idea to article");
      return idea;
    });
  }

  /** Looks an idea up without taking it. */
  async idea(ideaId: string): Promise<Idea | undefined> {
    return (await this.inbox()).find((i) => i.id === ideaId);
  }

  /** Commits named paths at the repo root (inbox.md), inside the queue. */
  private async commitPaths(paths: string[], message: string): Promise<string | null> {
    await this.git.raw(["add", "--", ...paths]);
    const staged = await this.git.raw(["diff", "--cached", "--quiet", "--", ...paths], { ok: [0, 1] });
    if (staged.code === 0) return null;
    await this.git.raw(["commit", "-q", "-m", message, "--", ...paths]);
    return (await this.git.raw(["rev-parse", "HEAD"])).stdout.trim();
  }

  async snapshot(slug: string) {
    const row = this.row(slug);
    const files = {} as Record<FileName, { text: string; sha: string }>;
    for (const f of FILES) {
      const text = await readFile(this.path(slug, f), "utf8").catch(() => "");
      files[f] = { text, sha: sha256(text) };
    }
    const comments = this.comments(row.id);
    const resume = this.resumeFor(row, comments);
    this.db.run("UPDATE articles SET last_opened_at = ? WHERE id = ?", now(), row.id);
    const commit = (await this.git.run(["rev-parse", "HEAD"])).stdout.trim();
    const { title } = await this.meta(slug);
    return {
      slug,
      title,
      stage: row.stage,
      authorship: row.authorship,
      files,
      commit,
      comments,
      briefNotes: JSON.parse(String(row.brief_notes_json ?? "[]")),
      resume,
      // The coach's draft, the baseline the browser computes provenance against. Null in a coached article.
      draft: await this.draftBaseline(slug),
      // The pasted spans that matched the coach's words: the browser underlines them while they stand.
      pastes: this.pastes(row).map(({ text, source }) => ({ text, source })),
    };
  }

  /**
   * The resume letter, or null: made when the article was last opened 24 hours ago or more, and also when a note
   * was left since it was last opened (passes queued for the night are read in the morning, well inside a day).
   * Never on the first opening.
   */
  private resumeFor(row: ArticleRow, comments: readonly Note[]): Resume | null {
    const last = typeof row.last_opened_at === "string" ? row.last_opened_at : null;
    if (!last) return null;
    const unread = comments.filter(
      (c) => (c.status === "open" || c.status === "disagreed") && c.seen_at === null,
    );
    const away = Date.now() - Date.parse(last) >= (this.opts.resumeAfterMs ?? RESUME_AFTER_MS);
    if (!away && !unread.some((c) => c.created_at > last)) return null;
    return {
      stage: row.stage,
      savedAt: row.saved_at ?? null,
      awaySince: last,
      ...(row.open_question ? { openQuestion: row.open_question.slice(0, 200) } : {}),
      unread: unread.map((c) => ({ id: c.id, kind: c.kind, pass: c.pass, span: c.span.slice(0, 120) })),
    };
  }

  /**
   * Saves one file when the client's base_sha is what is on disk; otherwise writes nothing and answers 409 with
   * the disk text. Commits at once on Cmd+S, otherwise at most once a minute per article.
   */
  async save(
    slug: string,
    file: FileName,
    text: string,
    baseSha: string,
    commitNow = false,
  ): Promise<SaveResult> {
    const row = this.row(slug);
    return this.git.serial(async () => {
      const path = this.path(slug, file);
      const disk = await readFile(path, "utf8").catch(() => "");
      const diskSha = sha256(disk);
      if (diskSha !== baseSha) throw new HttpError(409, { disk_sha: diskSha, disk_text: disk });
      if (disk !== text) await atomicWrite(path, text);
      const sha = sha256(text);
      if (file === "article") {
        this.db.run("UPDATE articles SET article_sha = ?, saved_at = ? WHERE id = ?", sha, now(), row.id);
      }
      const due = Date.now() - (this.lastCommitAt.get(slug) ?? 0) >= this.commitEveryMs;
      let commit: string | null = null;
      if (commitNow || due) commit = await this.commitLocked(slug, commitNow ? "save" : "autosave");
      else this.schedule(slug);
      this.changed(slug);
      return { sha, commit };
    });
  }

  /** Commits the article folder now, through the queue. Returns the new commit, or null when nothing changed. */
  commit(slug: string, message: string): Promise<string | null> {
    return this.git.serial(() => this.commitLocked(slug, message));
  }

  private async commitLocked(slug: string, message: string): Promise<string | null> {
    const timer = this.pending.get(slug);
    if (timer) clearTimeout(timer);
    this.pending.delete(slug);
    await this.git.raw(["add", "--", slug]);
    const staged = await this.git.raw(["diff", "--cached", "--quiet", "--", slug], { ok: [0, 1] });
    this.lastCommitAt.set(slug, Date.now());
    if (staged.code === 0) return null;
    await this.git.raw(["commit", "-q", "-m", `${message} ${slug}`, "--", slug]);
    const commit = (await this.git.raw(["rev-parse", "HEAD"])).stdout.trim();
    this.db.run("UPDATE articles SET last_commit = ? WHERE slug = ?", commit, slug);
    this.changed(slug);
    return commit;
  }

  private changed(slug: string, now = false): void {
    const row = this.db.all<ArticleRow>("SELECT * FROM articles WHERE slug = ?", slug)[0];
    if (!row) return;
    try {
      if (now && this.onChangedNow) this.onChangedNow(row);
      else this.onChanged?.(row);
    } catch (e) {
      console.error(e);
    }
  }

  /** A save that did not commit gets a commit when the minute is up. */
  private schedule(slug: string) {
    if (this.pending.has(slug)) return;
    const wait = Math.max(0, this.commitEveryMs - (Date.now() - (this.lastCommitAt.get(slug) ?? 0)));
    const timer = setTimeout(() => {
      this.pending.delete(slug);
      void this.commit(slug, "autosave").catch(() => undefined);
    }, wait);
    timer.unref?.();
    this.pending.set(slug, timer);
  }

  /** `take disk`: keeps the client's text at refs/sparring/stash/<slug> without touching the working tree. */
  async stash(slug: string, file: FileName, text: string): Promise<string> {
    this.row(slug);
    return this.git.serial(() => this.keepAt(`refs/sparring/stash/${slug}`, slug, text, "stash", file));
  }

  /** Commits whatever is waiting for its minute. Called on shutdown. */
  async flush(): Promise<void> {
    for (const slug of [...this.pending.keys()]) await this.commit(slug, "autosave");
  }
}

export type TurnStatus = "running" | "done" | "interrupted" | "failed";

export interface Idea {
  id: string;
  /** When it was added (ISO), or "" for a line written by hand. */
  date: string;
  text: string;
}

const IDEA_RE = /^- (\d{4}-\d{2}-\d{2}T[\d:.]+Z) (.*)$/;

/** One inbox line as an idea; its id is a hash of the line, so it is stable while the line is. */
export function ideaOf(line: string): Idea | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  const id = sha256(trimmed).slice(0, 12);
  const m = IDEA_RE.exec(trimmed);
  if (m) return { id, date: m[1] as string, text: (m[2] as string).trim() };
  return { id, date: "", text: trimmed.replace(/^[-*]\s+/, "") };
}

export function parseInbox(text: string): Idea[] {
  return text
    .split("\n")
    .map(ideaOf)
    .filter((i): i is Idea => i !== undefined);
}

/**
 * Appends a line at the end of a `## Heading` section of a Markdown file, before the blank lines that close it.
 * The section is added at the end of the file when it is missing.
 */
export function appendUnder(text: string, heading: string, line: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const at = lines.findIndex((l) => l.trim() === heading);
  if (at < 0) {
    while (lines.length && lines.at(-1)?.trim() === "") lines.pop();
    const head = lines.length ? [...lines, ""] : [];
    return `${[...head, heading, "", line].join("\n")}\n`;
  }
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) {
    if (/^#{1,2} /.test(lines[i] as string)) {
      end = i;
      break;
    }
  }
  let insert = end;
  while (insert > at + 1 && lines[insert - 1]?.trim() === "") insert--;
  const before = lines.slice(0, insert);
  if (insert === at + 1) before.push("");
  const after = lines.slice(insert);
  const tail = end < lines.length && (after.length === 0 || after[0]?.trim() !== "") ? ["", ...after] : after;
  return `${[...before, line, ...tail].join("\n")}\n`;
}

/** Temp file in the same folder, fsync, rename: a reader sees the old file or the new one, never half. */
async function atomicWriteBytes(path: string, data: string | Buffer): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const fh = await open(tmp, "w", 0o644);
    try {
      if (typeof data === "string") await fh.writeFile(data, "utf8");
      else await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    if ((e as NodeJS.ErrnoException).code === "ENOSPC") throw new HttpError(507, { error: "disk full" });
    throw e;
  }
}

async function atomicWrite(path: string, text: string): Promise<void> {
  return atomicWriteBytes(path, text);
}

/** A `comments` row as a note. */
function noteOf(r: Record<string, unknown>): Note {
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    id: String(r.id),
    file: String(r.file ?? "article"),
    kind: String(r.kind),
    pass: String(r.pass ?? ""),
    brief_line: str(r.brief_line),
    span: String(r.span),
    block_orig: String(r.block_orig),
    body: String(r.body),
    body_v2: str(r.body_v2),
    status: String(r.status) as NoteStatus,
    muted: Number(r.muted ?? 0) === 1,
    reply: str(r.reply),
    seen_at: str(r.seen_at),
    created_at: String(r.created_at),
    resolved_at: str(r.resolved_at),
  };
}
