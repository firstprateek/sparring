// The /api/* routes: the inbox, create an article (with its AHP session and chat, from an idea or not), read its
// snapshot, save its files, stash on `take disk`, act on a letter line, mark notes seen, check pasted text
// against the coach's words (`pastes`). The REST guard (login, Host, Origin) wraps
// this in main.ts. `authorship` is the one call that flips an article between coached and drafted; the coach
// does it, since the draft turn is its to start. `shelf` is the page from before the draft. `meta` stores the
// publish sheet's fields; `publish` is the preflight (GET) and the start of a publish job (POST). `backup` is the
// nightly backup's state (GET) and a run of it now (POST).

import type { BackupState } from "@sparring/protocol/backup";
import type { CorpusEntry } from "@sparring/protocol/overlap";
import { postMeta } from "@sparring/protocol/publish";
import { type Articles, ASSET_MAX_BYTES, FILES, type FileName, HttpError, sessionUri } from "./articles.ts";
import type { Publisher } from "./publish.ts";

/** What the routes need from the coach. */
export interface Flipper {
  flip(slug: string, to: "coached" | "drafted"): Promise<Record<string, unknown>>;
  /** Everything the coach said in an article, and the writer's own words to hold against it. */
  corpus?(slug: string): Promise<{ entries: CorpusEntry[]; own: string[] }>;
  /** The article got a title: the session takes it. */
  titled?(slug: string, title: string): void;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function body(req: Request): Promise<Record<string, unknown>> {
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) {
    throw new HttpError(415, { error: "send application/json" });
  }
  try {
    const b = await req.json();
    if (b && typeof b === "object" && !Array.isArray(b)) return b as Record<string, unknown>;
  } catch {}
  throw new HttpError(400, { error: "body is not a JSON object" });
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new HttpError(400, { error: `${name} must be a string` });
  return v;
};

const fileOf = (name: string): FileName => {
  if (!(FILES as readonly string[]).includes(name)) throw new HttpError(404, { error: "no such file" });
  return name as FileName;
};

/** What the routes need from the backup. */
export interface BackupRunner {
  state(): BackupState;
  run(): Promise<BackupState>;
}

/** A backup that takes longer than this is answered as `running`; the client asks again. Under Bun's idle limit. */
const BACKUP_WAIT_MS = 45_000;

export function restHandler(
  articles: Articles,
  coach?: Flipper,
  publisher?: Publisher,
  backup?: BackupRunner,
  backupWaitMs = BACKUP_WAIT_MS,
) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent); // ["api", ...]
    const m = req.method;
    try {
      if (parts[1] === "inbox") {
        if (parts.length === 2) {
          if (m === "GET") return json(await articles.inbox());
          if (m === "POST") {
            const b = await body(req);
            return json(await articles.addIdea(str(b.text, "text")), 201);
          }
        }
        if (parts.length === 4 && parts[3] === "drop" && m === "POST") {
          await body(req);
          const id = parts[2] as string;
          const idea = await articles.idea(id);
          if (!idea) throw new HttpError(404, { error: "no such idea in inbox.md" });
          await articles.takeIdea(id);
          return json({ ok: true });
        }
      }
      if (parts[1] === "backup" && parts.length === 2 && (m === "GET" || m === "POST")) {
        if (!backup) throw new HttpError(503, { error: "the backup is not attached to this daemon" });
        if (m === "GET") return json(backup.state());
        await body(req);
        const run = backup.run();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const slow = new Promise<null>((r) => {
          timer = setTimeout(r, backupWaitMs, null);
        });
        const done = await Promise.race([run, slow]);
        clearTimeout(timer);
        return json(done ?? backup.state());
      }
      if (parts[1] === "articles") {
        if (parts.length === 2 && m === "POST") {
          const b = await body(req);
          const provider = b.provider === undefined ? undefined : str(b.provider, "provider");
          if (provider !== undefined && provider !== "claude" && provider !== "demo") {
            throw new HttpError(400, { error: "provider is claude or demo" });
          }
          const inboxId =
            b.inboxId === undefined || b.inboxId === null ? undefined : str(b.inboxId, "inboxId");
          const title = b.title === undefined || b.title === null ? undefined : str(b.title, "title");
          const dumpArg = b.dump === undefined || b.dump === null ? undefined : str(b.dump, "dump");
          // An inbox idea becomes the dump: looked up first, taken out of inbox.md once the article exists.
          const idea = inboxId === undefined ? undefined : await articles.idea(inboxId);
          if (inboxId !== undefined && !idea) throw new HttpError(404, { error: "no such idea in inbox.md" });
          const dumpSeed = idea ? `${idea.text}\n` : dumpArg ? `${dumpArg.replace(/\n+$/, "")}\n` : undefined;
          const row = await articles.create(str(b.slug, "slug"), provider, undefined, {
            ...(dumpSeed ? { dump: dumpSeed } : {}),
            ...(title ? { title } : {}),
          });
          const warnings: string[] = [];
          if (idea) {
            await articles.takeIdea(idea.id).catch((e: unknown) => {
              warnings.push(`the idea is still in inbox.md · ${e instanceof Error ? e.message : e}`);
            });
          }
          const sessionError = articles.sessionErrors.get(row.slug);
          if (sessionError) warnings.push(`the coach session did not start · ${sessionError}`);
          return json(
            {
              id: row.id,
              slug: row.slug,
              commit: articles.row(row.slug).last_commit,
              session: sessionUri(row.id),
              chat: articles.row(row.slug).chat,
              ...(warnings.length > 0 ? { warnings } : {}),
            },
            201,
          );
        }
        const slug = parts[2];
        if (slug !== undefined) {
          if (parts.length === 3 && m === "GET") return json(await articles.snapshot(slug));
          if (parts.length === 4 && parts[3] === "meta" && m === "PUT") {
            const b = await body(req);
            const have = await articles.meta(slug);
            // A key that is left out keeps what is stored, so one field can be saved alone.
            const next = postMeta({
              title: b.title === undefined ? have.title : str(b.title, "title"),
              description: b.description === undefined ? have.description : str(b.description, "description"),
              date: b.date === undefined ? have.date : str(b.date, "date"),
              answers: b.answers === undefined ? have.answers : b.answers,
            });
            if (b.answers !== undefined && (!Array.isArray(b.answers) || b.answers.length !== 3))
              throw new HttpError(400, { error: "answers must be three strings" });
            const res = await articles.saveMeta(slug, next);
            if (res.meta.title !== have.title) coach?.titled?.(slug, res.meta.title);
            return json(res);
          }
          if (parts.length === 4 && parts[3] === "publish" && (m === "GET" || m === "POST")) {
            articles.row(slug);
            if (!publisher) throw new HttpError(503, { error: "publishing is not attached to this daemon" });
            if (m === "GET") return json(await publisher.preflight(slug));
            const b = await body(req);
            const ticked = Array.isArray(b.ticked)
              ? b.ticked.filter((x): x is string => typeof x === "string")
              : null;
            if (!ticked) throw new HttpError(400, { error: "ticked must be a list of hashes" });
            return json(
              await publisher.publish(slug, {
                article_commit: str(b.article_commit, "article_commit"),
                ticked,
                ...(typeof b.origin_sha === "string" ? { origin_sha: b.origin_sha } : {}),
              }),
              202,
            );
          }
          if (parts.length === 4 && parts[3] === "assets" && m === "POST") {
            const b = await body(req);
            const name = b.name === undefined ? "image.png" : str(b.name, "name");
            const raw = str(b.data_base64, "data_base64").replace(/\s+/g, "");
            if (!raw || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
              throw new HttpError(400, { error: "data_base64 must be valid base64" });
            }
            const maxChars = Math.ceil(ASSET_MAX_BYTES / 3) * 4 + 4;
            if (raw.length > maxChars) throw new HttpError(413, { error: "image is over 10 MB" });
            const saved = await articles.saveAsset(slug, name, Buffer.from(raw, "base64"));
            return json(
              {
                ...saved,
                url: `/api/articles/${encodeURIComponent(slug)}/assets/${encodeURIComponent(saved.name)}`,
              },
              201,
            );
          }
          if (parts.length === 5 && parts[3] === "assets" && (m === "GET" || m === "HEAD")) {
            const asset = await articles.readAsset(slug, parts[4] as string);
            const etag = `"${asset.size.toString(36)}-${Math.round(asset.mtimeMs).toString(36)}"`;
            const headers = new Headers({
              "content-type": asset.mime,
              "content-length": String(asset.bytes.length),
              "cache-control": "private, no-cache",
              "x-content-type-options": "nosniff",
              etag,
            });
            const match = req.headers.get("if-none-match");
            if (match?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
              return new Response(null, { status: 304, headers });
            }
            return new Response(m === "HEAD" ? null : new Uint8Array(asset.bytes), { status: 200, headers });
          }
          if (parts.length === 4 && m === "PUT" && parts[3] !== "stash") {
            const file = fileOf(parts[3] as string);
            const b = await body(req);
            const res = await articles.save(
              slug,
              file,
              str(b.text, "text"),
              str(b.base_sha, "base_sha"),
              b.commit === true,
            );
            return json(res);
          }
          if (parts.length === 5 && parts[3] === "letter" && m === "POST") {
            const b = await body(req);
            const id = parts[4] as string;
            const line = articles.letterLine(slug, id);
            if (!line) throw new HttpError(404, { error: "no such letter line" });
            if (b.action === "dismiss") {
              articles.dropLetter(slug, id);
              return json({ ok: true });
            }
            if (b.action === "restore") {
              if (line.kind !== "quarantine")
                throw new HttpError(409, { error: "only a quarantine line restores" });
              const res = await articles.restoreQuarantine(slug);
              articles.dropLetter(slug, id);
              return json(res);
            }
            throw new HttpError(400, { error: "action is dismiss or restore" });
          }
          if (parts.length === 5 && parts[3] === "comments" && parts[4] === "seen" && m === "POST") {
            const b = await body(req);
            const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === "string") : null;
            if (!ids) throw new HttpError(400, { error: "ids must be a list of note ids" });
            articles.markSeen(slug, ids.slice(0, 200));
            return json({ ok: true });
          }
          if (parts.length === 4 && parts[3] === "session" && m === "POST") {
            articles.row(slug);
            try {
              await articles.ensureSession(slug);
              articles.sessionErrors.delete(slug);
            } catch (e) {
              throw new HttpError(500, {
                error: `the coach session did not start · ${e instanceof Error ? e.message : e}`,
              });
            }
            return json({ ok: true });
          }
          if (parts.length === 4 && parts[3] === "authorship" && m === "POST") {
            const b = await body(req);
            articles.row(slug);
            if (b.to !== "coached" && b.to !== "drafted")
              throw new HttpError(400, { error: "to is coached or drafted" });
            if (b.confirm !== true) throw new HttpError(400, { error: "confirm must be true" });
            if (!coach) throw new HttpError(503, { error: "no coach is attached" });
            return json(await coach.flip(slug, b.to));
          }
          if (parts.length === 4 && parts[3] === "pastes" && m === "POST") {
            const b = await body(req);
            const text = str(b.text, "text");
            const row = articles.row(slug);
            // With no coach attached there is no chat: the notes and the brief questions are the corpus.
            const corpus = coach?.corpus
              ? await coach.corpus(slug)
              : { entries: articles.coachWritten(row), own: [await articles.read(slug, "dump")] };
            const res = articles.recordPaste(slug, text, corpus);
            return json({
              spans: res.spans.map(({ text, words, source }) => ({ text, words, source })),
              pastes: res.pastes.map(({ text, source }) => ({ text, source })),
            });
          }
          if (parts.length === 4 && parts[3] === "shelf" && m === "GET")
            return json(await articles.shelf(slug));
          if (parts.length === 4 && parts[3] === "stash" && m === "POST") {
            const b = await body(req);
            const commit = await articles.stash(slug, fileOf(str(b.file, "file")), str(b.text, "text"));
            return json({ ref: `refs/sparring/stash/${slug}`, commit });
          }
        }
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      if (e instanceof HttpError) return json(e.body, e.status);
      console.error(e);
      return json({ error: "internal error" }, 500);
    }
  };
}
