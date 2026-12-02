// The REST calls the web client makes. Every non-GET sends JSON, as the REST guard requires. Every call goes to
// the daemon named in config.ts and carries the login cookie; a 401 tells the login form to show.
import type { BackupState } from "@sparring/protocol/backup";
import type { Note } from "@sparring/protocol/notes";
import type { PostMeta, Preflight } from "@sparring/protocol/publish";
import { apiUrl, crossOrigin } from "./config.ts";
import type { Resume } from "./letter.ts";

export type FileName = "article" | "dump" | "brief";

/** One `note_brief` entry: the topic it covers and the writer's words it quotes. */
export interface BriefNote {
  topic: string;
  quote: string;
  question?: string;
}

export interface Snapshot {
  slug: string;
  title?: string;
  stage: string;
  authorship: string;
  files: Record<FileName, { text: string; sha: string }>;
  commit: string;
  briefNotes?: BriefNote[];
  /** The coach's notes on the article, in the order they were left. */
  comments?: Note[];
  /** The resume letter: set when the article was not opened for a day, or notes were left while it was closed. */
  resume?: Resume | null;
  /** The coach's draft of a drafted article: the baseline provenance is computed against. */
  draft?: { n: number; commit: string; text: string } | null;
  /** The pasted spans that matched the coach's words: underlined while they stand on the page. */
  pastes?: PastedSpan[];
}

/** A span of pasted text that is the coach's words, and where the coach said it. */
export interface PastedSpan {
  text: string;
  source: string;
}

/** One line of `~/writing/inbox.md`. */
export interface Idea {
  id: string;
  date: string;
  text: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error ?? `HTTP ${status}`));
  }
}

const unauthorized = new Set<() => void>();

/** Called when a call other than the login itself answers 401. Returns the release. */
export function onUnauthorized(fn: () => void): () => void {
  unauthorized.add(fn);
  return () => unauthorized.delete(fn);
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: crossOrigin() ? "include" : "same-origin" };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(apiUrl(path), init);
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 401 && path !== "/api/login") for (const fn of [...unauthorized]) fn();
    throw new ApiError(res.status, data);
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  me: () => call<{ ok: true }>("GET", "/api/me"),
  login: (token: string) => call<{ ok: true }>("POST", "/api/login", { token }),
  createArticle: (slug: string, opts?: string | { inboxId?: string; title?: string; dump?: string }) => {
    const extra = typeof opts === "string" ? { inboxId: opts } : (opts ?? {});
    return call<{ id: string; slug: string; warnings?: string[] }>("POST", "/api/articles", {
      slug,
      ...(extra.inboxId ? { inboxId: extra.inboxId } : {}),
      ...(extra.title ? { title: extra.title } : {}),
      ...(extra.dump ? { dump: extra.dump } : {}),
    });
  },
  startSession: (slug: string) => call<{ ok: true }>("POST", `/api/articles/${enc(slug)}/session`, {}),
  inbox: () => call<Idea[]>("GET", "/api/inbox"),
  addIdea: (text: string) => call<unknown>("POST", "/api/inbox", { text }),
  dropIdea: (id: string) => call<{ ok: true }>("POST", `/api/inbox/${enc(id)}/drop`, {}),
  letter: (slug: string, id: string, action: "dismiss" | "restore") =>
    call<unknown>("POST", `/api/articles/${enc(slug)}/letter/${enc(id)}`, { action }),
  seen: (slug: string, ids: string[]) =>
    call<{ ok: true }>("POST", `/api/articles/${enc(slug)}/comments/seen`, { ids }),
  snapshot: (slug: string) => call<Snapshot>("GET", `/api/articles/${enc(slug)}`),
  save: (slug: string, file: FileName, text: string, base_sha: string, commit: boolean) =>
    call<{ sha: string; commit: string | null }>("PUT", `/api/articles/${enc(slug)}/${file}`, {
      text,
      base_sha,
      commit,
    }),
  /** The one call that flips an article between coached and drafted. The yes click of a confirm line makes it. */
  authorship: (slug: string, to: "coached" | "drafted") =>
    call<{ authorship: string; drafting?: boolean }>("POST", `/api/articles/${enc(slug)}/authorship`, {
      to,
      confirm: true,
    }),
  /** Pasted text, checked against what the coach said: the spans that match, and every span recorded so far. */
  pastes: (slug: string, text: string) =>
    call<{ spans: (PastedSpan & { words: number })[]; pastes: PastedSpan[] }>(
      "POST",
      `/api/articles/${enc(slug)}/pastes`,
      { text },
    ),
  /** The page from before the coach's draft. */
  shelf: (slug: string) => call<{ text: string; commit: string }>("GET", `/api/articles/${enc(slug)}/shelf`),
  /** The publish sheet's fields. A key left out keeps what is stored. */
  saveMeta: (slug: string, meta: Partial<PostMeta>) =>
    call<{ meta: PostMeta; commit: string | null }>("PUT", `/api/articles/${enc(slug)}/meta`, meta),
  /** The preflight: everything the publish sheet shows. Commits the page and fetches the site; no build. */
  preflight: (slug: string) => call<Preflight>("GET", `/api/articles/${enc(slug)}/publish`),
  /** Starts the publish job on the commit the sheet showed. 409 carries a fresh preflight. */
  publish: (slug: string, body: { article_commit: string; origin_sha: string; ticked: string[] }) =>
    call<{ publish_id: number }>("POST", `/api/articles/${enc(slug)}/publish`, body),
  /** The nightly backup: when it last ran, whether it was pushed, and why not. */
  backup: () => call<BackupState>("GET", "/api/backup"),
  /** Runs a backup now. A slow push is answered with `running: true`; ask `backup` until it is over. */
  runBackup: () => call<BackupState>("POST", "/api/backup", {}),
  stash: (slug: string, file: FileName, text: string) =>
    call<{ commit: string }>("POST", `/api/articles/${enc(slug)}/stash`, { file, text }),
  uploadAsset: (slug: string, name: string, data_base64: string) =>
    call<{ name: string; path: string; url: string; commit: string | null }>(
      "POST",
      `/api/articles/${enc(slug)}/assets`,
      { name, data_base64 },
    ),
};

const LOCAL_ASSET_RE = /^(?:\.\/)?assets\/([A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(?:png|jpg|jpeg|webp|gif|avif))$/;

/** Resolves a local `assets/<file>` markdown image path to its authenticated daemon URL, or null. */
export function assetUrl(slug: string, relPath: string): string | null {
  const m = LOCAL_ASSET_RE.exec(relPath.trim());
  if (!m) return null;
  return apiUrl(`/api/articles/${enc(slug)}/assets/${enc(m[1] as string)}`);
}

/** SHA-256 hex of the UTF-8 bytes, the same hash the daemon uses for base_sha. */
export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
