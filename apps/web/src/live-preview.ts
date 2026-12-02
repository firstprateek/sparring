// Obsidian-style Markdown Live Preview on CodeMirror 6: styles headings, emphasis, code, quotes, links and
// images inline, collapsing Markdown syntax markers on every line the caret is not on, and revealing them
// on the active line so the underlying plain Markdown remains directly editable.
import { markdown } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import type { Extension, Range } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { Strikethrough } from "@lezer/markdown";
import { crossOrigin } from "./config.ts";

export interface LivePreviewOptions {
  /** Resolves a local `assets/<file>` path to a daemon URL; null when unresolved. */
  resolveImage?: (url: string) => string | null;
}

const blobCache = new Map<string, Promise<string | null>>();

function loadCrossOriginBlob(url: string): Promise<string | null> {
  let pending = blobCache.get(url);
  if (!pending) {
    pending = fetch(url, { credentials: "include" })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => (blob ? URL.createObjectURL(blob) : null))
      .catch(() => null);
    blobCache.set(url, pending);
  }
  return pending;
}

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-bullet";
    span.textContent = "•";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

class ImageWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
    readonly resolved: string | null,
    readonly external: boolean,
    readonly pos: number,
  ) {
    super();
  }

  override eq(other: ImageWidget): boolean {
    return (
      other.url === this.url &&
      other.alt === this.alt &&
      other.resolved === this.resolved &&
      other.external === this.external &&
      other.pos === this.pos
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    if (this.external || !this.resolved) {
      const pill = document.createElement("span");
      pill.className = "cm-img-pill cm-md-syntax";
      pill.textContent = this.external
        ? `[external image · paste or drop a file to copy into assets/]`
        : `[image: ${this.alt || this.url}]`;
      pill.addEventListener("mousedown", (e) => {
        e.preventDefault();
        view.focus();
        view.dispatch({ selection: { anchor: this.pos } });
      });
      return pill;
    }

    const wrap = document.createElement("span");
    wrap.className = "cm-img-wrap";
    const img = document.createElement("img");
    img.className = "cm-img";
    img.alt = this.alt;
    img.loading = "lazy";
    if (crossOrigin()) {
      void loadCrossOriginBlob(this.resolved).then((blobUrl) => {
        if (blobUrl && img.isConnected) img.src = blobUrl;
      });
    } else {
      img.src = this.resolved;
    }
    wrap.append(img);
    if (this.alt) {
      const cap = document.createElement("span");
      cap.className = "cm-img-cap";
      cap.textContent = this.alt;
      wrap.append(cap);
    }
    wrap.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.focus();
      view.dispatch({ selection: { anchor: this.pos } });
    });
    return wrap;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function parseImageMarkdown(raw: string): { alt: string; url: string } | null {
  const m = /^!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/.exec(raw);
  if (!m) return null;
  return { alt: (m[1] as string).trim(), url: m[2] as string };
}

function activeLinesOf(view: EditorView): Set<number> {
  const lines = new Set<number>();
  if (!view.hasFocus) return lines;
  const doc = view.state.doc;
  for (const r of view.state.selection.ranges) {
    const startLine = doc.lineAt(r.from).number;
    const endLine = doc.lineAt(r.to).number;
    for (let ln = startLine; ln <= endLine; ln++) lines.add(ln);
  }
  return lines;
}

function buildDecorations(view: EditorView, resolveImage?: (url: string) => string | null): DecorationSet {
  const decos: Range<Decoration>[] = [];
  const doc = view.state.doc;
  const active = activeLinesOf(view);
  const tree = syntaxTree(view.state);
  const singleLine = (from: number, to: number) =>
    to > from && doc.lineAt(from).number === doc.lineAt(to).number;

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        const startLine = doc.lineAt(node.from).number;
        const endLine = doc.lineAt(node.to).number;
        let lineActive = false;
        for (let ln = startLine; ln <= endLine; ln++) {
          if (active.has(ln)) {
            lineActive = true;
            break;
          }
        }

        if (name.startsWith("ATXHeading")) {
          const level = Number(name.slice("ATXHeading".length)) || 2;
          const cls = `cm-md-h cm-md-h${Math.min(6, Math.max(1, level))}`;
          decos.push(Decoration.line({ class: cls }).range(doc.lineAt(node.from).from));
          return;
        }
        if (name === "HeaderMark") {
          const hideEnd =
            node.to < doc.length && doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
          if (!lineActive && singleLine(node.from, hideEnd)) {
            decos.push(Decoration.replace({}).range(node.from, hideEnd));
          } else {
            decos.push(Decoration.mark({ class: "cm-md-syntax" }).range(node.from, node.to));
          }
          return;
        }
        if (name === "StrongEmphasis") {
          decos.push(Decoration.mark({ class: "cm-md-bold" }).range(node.from, node.to));
          return;
        }
        if (name === "Emphasis") {
          decos.push(Decoration.mark({ class: "cm-md-italic" }).range(node.from, node.to));
          return;
        }
        if (name === "Strikethrough") {
          decos.push(Decoration.mark({ class: "cm-md-strike" }).range(node.from, node.to));
          return;
        }
        if (name === "EmphasisMark" || name === "StrikethroughMark") {
          if (!lineActive && singleLine(node.from, node.to)) {
            decos.push(Decoration.replace({}).range(node.from, node.to));
          } else {
            decos.push(Decoration.mark({ class: "cm-md-syntax" }).range(node.from, node.to));
          }
          return;
        }
        if (name === "InlineCode") {
          decos.push(Decoration.mark({ class: "cm-md-code" }).range(node.from, node.to));
          return;
        }
        if (name === "CodeMark") {
          const parent = node.node.parent?.name;
          if (parent === "InlineCode" && !lineActive && singleLine(node.from, node.to)) {
            decos.push(Decoration.replace({}).range(node.from, node.to));
          } else {
            decos.push(Decoration.mark({ class: "cm-md-syntax" }).range(node.from, node.to));
          }
          return;
        }
        if (name === "CodeInfo") {
          decos.push(Decoration.mark({ class: "cm-md-syntax" }).range(node.from, node.to));
          return;
        }
        if (name === "FencedCode" || name === "CodeBlock") {
          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            decos.push(Decoration.line({ class: "cm-md-codeblock" }).range(line.from));
          }
          return;
        }
        if (name === "Blockquote") {
          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            decos.push(Decoration.line({ class: "cm-md-quote" }).range(line.from));
          }
          return;
        }
        if (name === "QuoteMark") {
          const hideEnd =
            node.to < doc.length && doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
          if (!lineActive && singleLine(node.from, hideEnd)) {
            decos.push(Decoration.replace({}).range(node.from, hideEnd));
          } else {
            decos.push(Decoration.mark({ class: "cm-md-syntax" }).range(node.from, node.to));
          }
          return;
        }
        if (name === "ListMark") {
          const markText = doc.sliceString(node.from, node.to);
          const isBullet = markText === "-" || markText === "*" || markText === "+";
          if (!lineActive && isBullet && singleLine(node.from, node.to)) {
            decos.push(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
          } else {
            decos.push(Decoration.mark({ class: "cm-md-syntax" }).range(node.from, node.to));
          }
          return;
        }
        if (name === "HorizontalRule") {
          if (!lineActive) {
            decos.push(Decoration.line({ class: "cm-md-hr" }).range(doc.lineAt(node.from).from));
            decos.push(Decoration.mark({ class: "cm-md-hr-text" }).range(node.from, node.to));
          } else {
            decos.push(Decoration.mark({ class: "cm-md-syntax" }).range(node.from, node.to));
          }
          return;
        }
        if (name === "Link") {
          decos.push(Decoration.mark({ class: "cm-md-link" }).range(node.from, node.to));
          return;
        }
        if (name === "LinkMark" || name === "URL") {
          const parent = node.node.parent?.name;
          if (parent === "Link") {
            if (!lineActive && singleLine(node.from, node.to)) {
              decos.push(Decoration.replace({}).range(node.from, node.to));
            } else {
              decos.push(Decoration.mark({ class: "cm-md-syntax" }).range(node.from, node.to));
            }
          }
          return;
        }
        if (name === "Image") {
          const raw = doc.sliceString(node.from, node.to);
          const parsed = parseImageMarkdown(raw);
          if (!parsed) return false;
          const external = /^https?:/i.test(parsed.url);
          const resolved = external ? null : (resolveImage?.(parsed.url) ?? null);
          const widget = new ImageWidget(parsed.url, parsed.alt, resolved, external, node.from);
          if (!lineActive && singleLine(node.from, node.to)) {
            decos.push(Decoration.replace({ widget }).range(node.from, node.to));
          } else {
            decos.push(Decoration.mark({ class: "cm-md-syntax" }).range(node.from, node.to));
            decos.push(Decoration.widget({ widget, side: 1 }).range(node.to));
          }
          return false;
        }
      },
    });
  }

  return Decoration.set(decos, true);
}

/** Creates the Obsidian-style Markdown Live Preview CodeMirror 6 extension. */
export function livePreviewExtension(opts: LivePreviewOptions = {}): Extension[] {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, opts.resolveImage);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged) {
          this.decorations = buildDecorations(update.view, opts.resolveImage);
        }
      }
    },
    {
      decorations: (v) => v.decorations,
    },
  );

  const linkClick = EditorView.domEventHandlers({
    mousedown(event, view) {
      if (!(event.metaKey || event.ctrlKey)) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return false;
      let node = syntaxTree(view.state).resolveInner(pos, 1);
      while (node && node.name !== "Link" && node.parent) node = node.parent;
      if (node?.name !== "Link") return false;
      const urlNode = node.getChild("URL");
      const href = urlNode ? view.state.doc.sliceString(urlNode.from, urlNode.to).trim() : "";
      if (/^https?:\/\//i.test(href)) {
        event.preventDefault();
        window.open(href, "_blank", "noopener,noreferrer");
        return true;
      }
      return false;
    },
  });

  return [markdown({ extensions: [Strikethrough] }), plugin, linkClick];
}

// ───────────────────────────── formatting commands ─────────────────────────────

/** Wraps or unwraps the active selection (or inserts empty markers with the caret inside). */
export function toggleInlineWrap(view: EditorView, marker: "**" | "*" | "`"): boolean {
  const { from, to } = view.state.selection.main;
  const doc = view.state.doc;
  const mLen = marker.length;
  const selected = doc.sliceString(from, to);

  // Selected text already wrapped inside `from..to`
  if (selected.startsWith(marker) && selected.endsWith(marker) && selected.length >= mLen * 2) {
    const inner = selected.slice(mLen, selected.length - mLen);
    view.dispatch({
      changes: { from, to, insert: inner },
      selection: { anchor: from, head: from + inner.length },
    });
    return true;
  }

  // Markers sit immediately outside `from..to`
  if (
    from >= mLen &&
    to + mLen <= doc.length &&
    doc.sliceString(from - mLen, from) === marker &&
    doc.sliceString(to, to + mLen) === marker
  ) {
    view.dispatch({
      changes: [
        { from: to, to: to + mLen, insert: "" },
        { from: from - mLen, to: from, insert: "" },
      ],
      selection: { anchor: from - mLen, head: to - mLen },
    });
    return true;
  }

  view.dispatch({
    changes: { from, to, insert: `${marker}${selected}${marker}` },
    selection: { anchor: from + mLen, head: from + mLen + selected.length },
  });
  return true;
}

/** Toggles `## ` or `### ` on the current line. */
export function toggleHeading(view: EditorView, level: 2 | 3): boolean {
  const { from } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  const want = `${"#".repeat(level)} `;
  const existing = /^(#{1,6})\s+/.exec(line.text);
  if (existing) {
    const prefixLen = existing[0].length;
    if (existing[1]?.length === level) {
      view.dispatch({
        changes: { from: line.from, to: line.from + prefixLen, insert: "" },
        selection: { anchor: Math.max(line.from, from - prefixLen) },
      });
    } else {
      view.dispatch({
        changes: { from: line.from, to: line.from + prefixLen, insert: want },
        selection: { anchor: Math.max(line.from + want.length, from - prefixLen + want.length) },
      });
    }
    return true;
  }
  view.dispatch({
    changes: { from: line.from, to: line.from, insert: want },
    selection: { anchor: from + want.length },
  });
  return true;
}

/** Toggles `> ` blockquote prefix on the current line. */
export function toggleQuote(view: EditorView): boolean {
  const { from } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  if (line.text.startsWith("> ")) {
    view.dispatch({
      changes: { from: line.from, to: line.from + 2, insert: "" },
      selection: { anchor: Math.max(line.from, from - 2) },
    });
  } else {
    view.dispatch({
      changes: { from: line.from, to: line.from, insert: "> " },
      selection: { anchor: from + 2 },
    });
  }
  return true;
}

/** Inserts `[text](url)` or wraps the selection `[selection](url)`, selecting the placeholder. */
export function insertLink(view: EditorView): boolean {
  const { from, to } = view.state.selection.main;
  const selected = view.state.doc.sliceString(from, to);
  if (selected) {
    const insert = `[${selected}](url)`;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + selected.length + 3, head: from + selected.length + 6 },
    });
  } else {
    view.dispatch({
      changes: { from, to, insert: "[text](url)" },
      selection: { anchor: from + 1, head: from + 5 },
    });
  }
  return true;
}
