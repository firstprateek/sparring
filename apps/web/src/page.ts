// The page: a CodeMirror 6 editor with Obsidian-style Markdown Live Preview, block-level gutter marks
// (`?` for brief quotes, solid bars for live notes, dotted provenance bars in drafted mode), inline pasted-word
// underlines, and drag/drop/paste image uploads.
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  Compartment,
  EditorState,
  type Extension,
  type Range,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  placeholder as cmPlaceholder,
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutter,
  keymap,
} from "@codemirror/view";
import { joinBlocks, splitBlocks } from "@sparring/protocol/blocks";
import {
  insertLink,
  livePreviewExtension,
  toggleHeading,
  toggleInlineWrap,
  toggleQuote,
} from "./live-preview.ts";

export interface PageOptions {
  /** Each block gets a gutter column for marks. */
  gutter?: boolean;
  /** Show the minimal Markdown formatting & image toolbar above the page. */
  toolbar?: boolean;
  /** A note's bar was clicked. */
  onMark?: (noteId: string) => void;
  /** Text was pasted into the page. */
  onPaste?: (text: string) => void;
  /** Resolves a local `assets/<file>` image path to its authenticated daemon URL. */
  resolveImage?: (url: string) => string | null;
  /** Uploads a pasted, dropped, or picked image file and returns its `assets/<file>` path. */
  uploadImage?: (file: File) => Promise<{ path: string }>;
  /** Called when an image upload fails. */
  onImageError?: (message: string) => void;
}

/** A span of a block's text. */
export interface Span {
  start: number;
  end: number;
}

/** What a block's gutter shows: `?` for a brief quote, or the bar of the note on it. */
export type Mark = { kind: "q" } | { kind: "note"; id: string; label: string };

/** A block's provenance bar: the coach's words, the coach's words edited, or none. */
export type Prov = "coach" | "edited" | null;

export interface DocBlock {
  index: number;
  text: string;
  from: number;
  to: number;
}

const PROV_SAYS = { coach: "written by the coach", edited: "written by the coach, edited by you" };

/** Splits `doc` into blank-line-separated blocks matching `splitBlocks(doc)` with exact character offsets. */
export function locateBlocks(doc: string): DocBlock[] {
  const norm = doc.replace(/\r\n?/g, "\n");
  const lead = /^(\n+)/.exec(norm)?.[1]?.length ?? 0;
  const trimmedEnd = norm.replace(/\s+$/, "").length;
  if (lead >= trimmedEnd) return [{ index: 0, text: "", from: 0, to: 0 }];
  const body = norm.slice(lead, trimmedEnd);
  const sep = /\n(?:[ \t]*\n)+/g;
  const out: DocBlock[] = [];
  let start = 0;
  let index = 0;
  for (const m of body.matchAll(sep)) {
    const end = m.index ?? 0;
    out.push({ index: index++, text: body.slice(start, end), from: lead + start, to: lead + end });
    start = end + m[0].length;
  }
  out.push({ index: index++, text: body.slice(start), from: lead + start, to: lead + body.length });
  return out;
}

const metaEffect = StateEffect.define<number>();
const tickEffect = StateEffect.define<number | null>();
const hitEffect = StateEffect.define<number | null>();

class BlockGutterMarker extends GutterMarker {
  constructor(
    readonly blockIndex: number,
    readonly mark: Mark | null,
    readonly prov: Prov,
    readonly ticked: boolean,
    readonly onMark?: (id: string) => void,
  ) {
    super();
  }

  override eq(other: BlockGutterMarker): boolean {
    return (
      other.blockIndex === this.blockIndex &&
      other.prov === this.prov &&
      other.ticked === this.ticked &&
      other.mark?.kind === this.mark?.kind &&
      (other.mark?.kind !== "note" ||
        (this.mark?.kind === "note" &&
          other.mark.id === this.mark.id &&
          other.mark.label === this.mark.label))
    );
  }

  override toDOM(): HTMLElement {
    const gut = document.createElement("div");
    gut.className = this.ticked ? "gut ticked" : "gut";
    gut.dataset.block = String(this.blockIndex);
    if (this.prov) {
      const bar = document.createElement("span");
      bar.className = this.prov === "edited" ? "prov mixed" : "prov";
      bar.setAttribute("aria-hidden", "true");
      gut.append(bar);
    }
    if (this.mark?.kind === "q") {
      const q = document.createElement("span");
      q.className = "qmark";
      q.setAttribute("aria-hidden", "true");
      q.textContent = "?";
      gut.append(q);
    } else if (this.mark?.kind === "note") {
      const bar = document.createElement("button");
      bar.type = "button";
      bar.className = "mark";
      bar.dataset.note = this.mark.id;
      bar.title = this.mark.label;
      bar.setAttribute("aria-label", `Open the note on this paragraph · ${this.mark.label}`);
      const id = this.mark.id;
      bar.addEventListener("click", (e) => {
        e.stopPropagation();
        this.onMark?.(id);
      });
      gut.append(bar);
    }
    return gut;
  }
}

export class Page {
  private mark: ((block: string) => Mark | null) | null = null;
  private prov: ((block: string) => Prov) | null = null;
  private under: ((block: string) => Span[]) | null = null;
  private metaRev = 0;
  private underAt = -1;
  private readOnly = false;
  private allowImages = true;
  private suppressInput = false;
  private landing: { timer: ReturnType<typeof setTimeout> | undefined } | null = null;
  private hitTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly gutterEnabled: boolean;
  private readonly readOnlyComp = new Compartment();
  private readonly placeholderComp = new Compartment();
  private readonly view: EditorView;
  private readonly toolbarEl: HTMLElement | null = null;
  private readonly imageBtn: HTMLButtonElement | null = null;
  private readonly editorHost: HTMLElement;
  private uploadSeq = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly onInput: (text: string) => void,
    private readonly opts: PageOptions = {},
  ) {
    this.gutterEnabled = opts.gutter === true;
    this.root.replaceChildren();

    if (opts.toolbar) {
      const { bar, imageBtn, fileInput } = this.buildToolbar();
      this.toolbarEl = bar;
      this.imageBtn = imageBtn;
      this.root.append(bar, fileInput);
    }

    this.editorHost = document.createElement("div");
    this.editorHost.className = this.gutterEnabled ? "cm-host has-gutter" : "cm-host";
    this.root.append(this.editorHost);

    const tickField = StateField.define<number | null>({
      create: () => null,
      update(val, tr) {
        for (const e of tr.effects) if (e.is(tickEffect)) return e.value;
        return val;
      },
    });

    const hitField = StateField.define<number | null>({
      create: () => null,
      update(val, tr) {
        for (const e of tr.effects) if (e.is(hitEffect)) return e.value;
        return val;
      },
    });

    const pageDecoField = StateField.define<DecorationSet>({
      create: (state) => this.buildPageDecos(state, null, null),
      update: (value, tr) => {
        const metaChanged = tr.effects.some((e) => e.is(metaEffect) || e.is(tickEffect) || e.is(hitEffect));
        if (!tr.docChanged && !metaChanged) return value;
        return this.buildPageDecos(tr.state, tr.state.field(tickField), tr.state.field(hitField));
      },
      provide: (f) => EditorView.decorations.from(f),
    });

    const extensions: Extension[] = [
      history(),
      EditorView.lineWrapping,
      keymap.of([
        { key: "Mod-b", run: (v) => (this.readOnly ? false : toggleInlineWrap(v, "**")) },
        { key: "Mod-i", run: (v) => (this.readOnly ? false : toggleInlineWrap(v, "*")) },
        { key: "Mod-e", run: (v) => (this.readOnly ? false : toggleInlineWrap(v, "`")) },
        { key: "Mod-k", run: (v) => (this.readOnly ? false : insertLink(v)) },
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      this.readOnlyComp.of([EditorState.readOnly.of(false), EditorView.editable.of(true)]),
      this.placeholderComp.of([]),
      tickField,
      hitField,
      pageDecoField,
      ...livePreviewExtension(opts.resolveImage ? { resolveImage: opts.resolveImage } : {}),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !this.suppressInput && !this.landing) {
          this.onInput(this.text());
        }
      }),
      EditorView.domEventHandlers({
        paste: (event) => {
          if (this.readOnly || this.landing) return false;
          const files = imageFilesFrom(event.clipboardData);
          if (files.length > 0 && this.allowImages && this.opts.uploadImage) {
            event.preventDefault();
            void this.uploadFiles(files);
            return true;
          }
          const pasted = event.clipboardData?.getData("text/plain") ?? "";
          if (pasted) setTimeout(() => this.opts.onPaste?.(pasted), 0);
          return false;
        },
        drop: (event) => {
          if (this.readOnly || this.landing) return false;
          const files = imageFilesFrom(event.dataTransfer);
          if (files.length > 0 && this.allowImages && this.opts.uploadImage) {
            event.preventDefault();
            const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos !== null) this.view.dispatch({ selection: { anchor: pos } });
            void this.uploadFiles(files);
            return true;
          }
          return false;
        },
      }),
    ];

    if (this.gutterEnabled) {
      extensions.push(
        gutter({
          class: "gut-col",
          lineMarker: (view, line) => {
            const doc = view.state.doc.toString();
            const blocks = locateBlocks(doc);
            const block = blocks.find((b) => {
              const startLine = view.state.doc.lineAt(b.from);
              return startLine.from === line.from;
            });
            if (!block) return null;
            const m = this.mark?.(block.text) ?? null;
            const p = this.prov?.(block.text) ?? null;
            const ticked = view.state.field(tickField) === block.index;
            if (!m && !p && !ticked) return null;
            return new BlockGutterMarker(block.index, m, p, ticked, this.opts.onMark);
          },
          lineMarkerChange: (update) =>
            update.docChanged ||
            update.transactions.some((tr) => tr.effects.some((e) => e.is(metaEffect) || e.is(tickEffect))),
        }),
      );
    }

    this.view = new EditorView({
      state: EditorState.create({ doc: "", extensions }),
      parent: this.editorHost,
    });
  }

  private buildToolbar() {
    const bar = document.createElement("div");
    bar.className = "ed-bar mono";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Formatting");

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "image/png,image/jpeg,image/webp,image/gif,image/avif";
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.addEventListener("change", () => {
      const files = [...(fileInput.files ?? [])];
      fileInput.value = "";
      if (files.length > 0 && !this.readOnly && !this.landing) void this.uploadFiles(files);
    });

    const addBtn = (id: string, label: string, title: string, run: () => void): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "hb ed-btn";
      b.dataset.fmt = id;
      b.textContent = label;
      b.title = title;
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => {
        if (this.readOnly || this.landing) return;
        run();
        this.view.focus();
      });
      bar.append(b);
      return b;
    };

    addBtn("h2", "H2", "Heading 2", () => toggleHeading(this.view, 2));
    addBtn("h3", "H3", "Heading 3", () => toggleHeading(this.view, 3));
    addBtn("bold", "B", "Bold (Cmd+B)", () => toggleInlineWrap(this.view, "**"));
    addBtn("italic", "I", "Italic (Cmd+I)", () => toggleInlineWrap(this.view, "*"));
    addBtn("code", "`", "Inline code (Cmd+E)", () => toggleInlineWrap(this.view, "`"));
    addBtn("quote", "“", "Blockquote", () => toggleQuote(this.view));
    addBtn("link", "link", "Insert link (Cmd+K)", () => insertLink(this.view));
    const imageBtn = addBtn("image", "image", "Insert image (or paste / drop)", () => {
      if (this.allowImages && this.opts.uploadImage) fileInput.click();
    });

    return { bar, imageBtn, fileInput };
  }

  private buildPageDecos(
    state: EditorState,
    tickedBlock: number | null,
    hitBlock: number | null,
  ): DecorationSet {
    const decos: Range<Decoration>[] = [];
    const doc = state.doc.toString();
    const blocks = locateBlocks(doc);

    for (const block of blocks) {
      const p = this.gutterEnabled ? (this.prov?.(block.text) ?? null) : null;
      const lineAttrs: Record<string, string> = {};
      if (p) lineAttrs["aria-description"] = PROV_SAYS[p];
      const classes: string[] = [];
      if (tickedBlock === block.index) classes.push("cm-ticked");
      if (hitBlock === block.index) classes.push("cm-hit");
      if (classes.length > 0) lineAttrs.class = classes.join(" ");

      if (Object.keys(lineAttrs).length > 0) {
        const startLine = state.doc.lineAt(block.from).number;
        const endLine = state.doc.lineAt(block.to).number;
        for (let ln = startLine; ln <= endLine; ln++) {
          const line = state.doc.line(ln);
          decos.push(Decoration.line({ attributes: lineAttrs }).range(line.from));
        }
      }

      if (this.gutterEnabled && this.under) {
        const spans = this.under(block.text);
        for (const s of spans) {
          const from = block.from + s.start;
          const to = block.from + s.end;
          if (to > from && to <= state.doc.length) {
            decos.push(
              Decoration.mark({
                class: "cm-pasted",
                attributes: { title: "these are the coach's words" },
              }).range(from, to),
            );
          }
        }
      }
    }

    return Decoration.set(decos, true);
  }

  private refreshMeta(): void {
    this.metaRev++;
    this.view.dispatch({ effects: metaEffect.of(this.metaRev) });
  }

  /** Enables or hides image insertion in the toolbar & drop/paste handler (used on non-article leaves). */
  setAllowImages(on: boolean): void {
    this.allowImages = on;
    if (this.imageBtn) this.imageBtn.hidden = !on;
  }

  /** Which spans of each block are underlined (the words pasted from the coach); null clears them. */
  setUnder(under: ((block: string) => Span[]) | null): void {
    this.under = under;
    this.refreshMeta();
  }

  /**
   * Puts the selection on a span of the block with this text, scrolls it into view and ticks its gutter. False
   * when no block has that text any more.
   */
  select(block: string, start: number, end: number): boolean {
    const want = block.replace(/\s+$/, "");
    const found = locateBlocks(this.view.state.doc.toString()).find(
      (b) => b.text.replace(/\s+$/, "") === want,
    );
    if (!found) return false;
    const from = Math.min(this.view.state.doc.length, found.from + start);
    const to = Math.min(this.view.state.doc.length, found.from + end);
    this.view.dispatch({
      selection: { anchor: from, head: to },
      effects: [EditorView.scrollIntoView(from, { y: "center" }), tickEffect.of(found.index)],
    });
    this.view.focus();
    return true;
  }

  /** Takes the tick out of the gutter. */
  clearTick(): void {
    this.view.dispatch({ effects: tickEffect.of(null) });
  }

  /** Moves the selection to the next underlined span, round and round. False when nothing is underlined. */
  nextUnder(): boolean {
    if (!this.under) return false;
    const blocks = locateBlocks(this.view.state.doc.toString());
    const all = blocks.flatMap((b) => (this.under?.(b.text) ?? []).map((s) => ({ b, s })));
    if (all.length === 0) return false;
    this.underAt = (this.underAt + 1) % all.length;
    const { b, s } = all[this.underAt] as (typeof all)[number];
    const from = b.from + s.start;
    const to = b.from + s.end;
    this.view.dispatch({
      selection: { anchor: from, head: to },
      effects: [EditorView.scrollIntoView(from, { y: "center" }), tickEffect.of(b.index)],
    });
    this.view.focus();
    return true;
  }

  /** Shows a file in the editor. The placeholder shows while the file is empty. */
  show(text: string, label: string, placeholder = ""): void {
    this.stopReveal();
    const docText = text.replace(/\n$/, "");
    this.suppressInput = true;
    try {
      this.view.dispatch({
        changes: { from: 0, to: this.view.state.doc.length, insert: docText },
        effects: [
          this.placeholderComp.reconfigure(placeholder ? cmPlaceholder(placeholder) : []),
          tickEffect.of(null),
          hitEffect.of(null),
        ],
      });
      this.view.contentDOM.setAttribute("aria-label", label);
    } finally {
      this.suppressInput = false;
    }
    this.refreshMeta();
  }

  /**
   * Lands a draft block by block, one every `stepMs` (all at once when it is 0, as under reduced motion). The
   * page is read-only until the last block is in, so nothing typed can be saved over half a draft.
   */
  showReveal(text: string, label: string, stepMs: number, done: () => void = () => {}): void {
    const blocks = splitBlocks(text);
    if (stepMs <= 0 || blocks.length <= 1) {
      this.show(text, label);
      done();
      return;
    }
    this.stopReveal();
    this.applyReadOnly(true);
    this.view.contentDOM.setAttribute("aria-label", label);
    const state: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined };
    this.landing = state;
    let i = 0;
    const next = () => {
      if (this.landing !== state) return;
      const chunk = blocks.slice(0, i + 1).join("\n\n");
      this.suppressInput = true;
      try {
        this.view.dispatch({
          changes: { from: 0, to: this.view.state.doc.length, insert: chunk },
          effects: EditorView.scrollIntoView(chunk.length, { y: "nearest" }),
        });
      } finally {
        this.suppressInput = false;
      }
      this.refreshMeta();
      i++;
      if (i < blocks.length) {
        state.timer = setTimeout(next, stepMs);
        return;
      }
      this.landing = null;
      this.applyReadOnly(this.readOnly);
      done();
    };
    next();
  }

  /** True while a draft is landing. */
  get revealing(): boolean {
    return this.landing !== null;
  }

  private stopReveal(): void {
    if (this.landing) clearTimeout(this.landing.timer);
    this.landing = null;
  }

  private applyReadOnly(on: boolean): void {
    this.view.dispatch({
      effects: this.readOnlyComp.reconfigure([EditorState.readOnly.of(on), EditorView.editable.of(!on)]),
    });
    if (this.toolbarEl) {
      for (const b of this.toolbarEl.querySelectorAll<HTMLButtonElement>("button.ed-btn")) {
        b.disabled = on;
      }
    }
  }

  /** While the coach drafts, the page can be read and not typed in. */
  setReadOnly(on: boolean): void {
    this.readOnly = on;
    if (!this.landing) this.applyReadOnly(on);
  }

  /** The provenance bar of each block, in a drafted article; null clears every bar. */
  setProv(prov: ((block: string) => Prov) | null): void {
    this.prov = prov;
    this.refreshMeta();
  }

  /** Which blocks carry a mark, and which; null clears every mark. Applied now and after every edit. */
  setMarks(mark: ((block: string) => Mark | null) | null): void {
    this.mark = mark;
    this.refreshMeta();
  }

  /** The index of the first block that holds a span, or -1. */
  find(span: string): number {
    return locateBlocks(this.view.state.doc.toString()).findIndex((b) => b.text.includes(span));
  }

  /** Scrolls a block into view and lights it for a moment. */
  reveal(index: number): void {
    const b = locateBlocks(this.view.state.doc.toString())[index];
    if (!b) return;
    if (this.hitTimer) clearTimeout(this.hitTimer);
    this.view.dispatch({
      effects: [EditorView.scrollIntoView(b.from, { y: "center" }), hitEffect.of(index)],
    });
    this.hitTimer = setTimeout(() => {
      this.view.dispatch({ effects: hitEffect.of(null) });
    }, 1600);
  }

  /** Replaces one block's text (the phone's focused edit), as if the writer had typed it. */
  setBlock(index: number, text: string): boolean {
    const b = locateBlocks(this.view.state.doc.toString())[index];
    if (!b) return false;
    this.view.dispatch({ changes: { from: b.from, to: b.to, insert: text } });
    return true;
  }

  text(): string {
    return joinBlocks(splitBlocks(this.view.state.doc.toString()));
  }

  /** The text of the block the caret is in, or ""/null when empty. */
  caretBlock(): string | null {
    const pos = this.view.state.selection.main.head;
    const blocks = locateBlocks(this.view.state.doc.toString());
    const found =
      blocks.find((b) => pos >= b.from && pos <= b.to) ?? blocks.findLast((b) => pos >= b.from) ?? null;
    if (!found || found.text.trim() === "") return null;
    return found.text;
  }

  focus(): void {
    this.view.focus();
  }

  focusEnd(): void {
    const end = this.view.state.doc.length;
    this.view.dispatch({ selection: { anchor: end } });
    this.view.focus();
  }

  /** Requests CodeMirror to re-measure after the container becomes visible. */
  resize(): void {
    this.view.requestMeasure();
  }

  /** Destroys the underlying CodeMirror EditorView and clears pending timers. */
  destroy(): void {
    this.stopReveal();
    if (this.hitTimer) clearTimeout(this.hitTimer);
    this.view.destroy();
  }

  /** Exposes the underlying CodeMirror EditorView for tests and focus inspection. */
  get editor(): EditorView {
    return this.view;
  }

  private async uploadFiles(files: File[]): Promise<void> {
    if (!this.opts.uploadImage) return;
    for (const file of files) {
      const token = `![uploading ${file.name.replace(/[[\]]/g, "")} · ${++this.uploadSeq}]()`;
      const { from, to } = this.view.state.selection.main;
      const doc = this.view.state.doc.toString();
      const before = doc.slice(0, from);
      const after = doc.slice(to);
      const prefix =
        before.length === 0 || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
      const suffix =
        after.length === 0 || after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
      const insert = `${prefix}${token}${suffix}`;
      this.view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + insert.length },
      });
      try {
        const res = await this.opts.uploadImage(file);
        const cur = this.view.state.doc.toString();
        const at = cur.indexOf(token);
        if (at >= 0) {
          const alt = file.name
            .replace(/\.[^.]+$/, "")
            .replace(/[-_]+/g, " ")
            .trim();
          this.view.dispatch({
            changes: { from: at, to: at + token.length, insert: `![${alt}](${res.path})` },
          });
        }
      } catch (e) {
        const cur = this.view.state.doc.toString();
        const at = cur.indexOf(token);
        if (at >= 0) {
          this.view.dispatch({ changes: { from: at, to: at + token.length, insert: "" } });
        }
        this.opts.onImageError?.(`image not uploaded · ${e instanceof Error ? e.message : e}`);
      }
    }
  }
}

function imageFilesFrom(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const fromFiles = [...(dt.files ?? [])].filter((f) => isSupportedImageFile(f));
  if (fromFiles.length > 0) return fromFiles;
  const out: File[] = [];
  for (const item of [...(dt.items ?? [])]) {
    if (item.kind === "file") {
      const f = item.getAsFile();
      if (f && isSupportedImageFile(f)) out.push(f);
    }
  }
  return out;
}

function isSupportedImageFile(file: File): boolean {
  if (/^image\/(png|jpeg|webp|gif|avif)$/i.test(file.type)) return true;
  return /\.(png|jpe?g|webp|gif|avif)$/i.test(file.name);
}

/** Safari has no field-sizing: grow a standalone textarea (like the coach composer) to its content. */
export function autosize(ta: HTMLTextAreaElement): void {
  ta.style.height = "auto";
  ta.style.height = `${ta.scrollHeight}px`;
}
