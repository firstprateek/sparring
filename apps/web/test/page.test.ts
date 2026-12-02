// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { locateBlocks, Page } from "../src/page.ts";

const pages: Page[] = [];
const origDispatch = document.dispatchEvent.bind(document);
beforeEach(() => {
  // happy-dom fires `selectionchange` synchronously during Selection.collapse(), re-entering CodeMirror's EditorView.update.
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
  document.body.replaceChildren();
});

describe("Page on CodeMirror 6", () => {
  function setup(
    text = "first line\nsecond line\n\nthird block",
    opts: ConstructorParameters<typeof Page>[2] = {},
  ) {
    const root = document.createElement("div");
    document.body.append(root);
    const typed: string[] = [];
    const p = new Page(root, (t) => typed.push(t), opts);
    pages.push(p);
    p.show(text, "article");
    return { root, p, typed };
  }

  it("locates blank-line-separated blocks with exact character offsets", () => {
    const doc = "one\n\ntwo\nthree\n\nfour";
    expect(locateBlocks(doc)).toEqual([
      { index: 0, text: "one", from: 0, to: 3 },
      { index: 1, text: "two\nthree", from: 5, to: 14 },
      { index: 2, text: "four", from: 16, to: 20 },
    ]);
  });

  it("reports edits, supports setBlock, caretBlock, and focusEnd", () => {
    const { p, typed } = setup("alpha\n\nbeta\n");
    expect(p.text()).toBe("alpha\n\nbeta\n");
    expect(p.setBlock(1, "gamma")).toBe(true);
    expect(p.text()).toBe("alpha\n\ngamma\n");
    expect(typed.at(-1)).toBe("alpha\n\ngamma\n");
    expect(p.setBlock(5, "nope")).toBe(false);

    p.focusEnd();
    expect(p.editor.state.selection.main.head).toBe(p.editor.state.doc.length);
    expect(p.caretBlock()).toBe("gamma");
  });

  it("collapses Markdown markers on inactive lines and renders inline images", async () => {
    const { root, p } = setup("## Heading\n\nA **bold** word and ![diagram](assets/fig-1.png)\n", {
      resolveImage: (u) => (u === "assets/fig-1.png" ? "/api/articles/a/assets/fig-1.png" : null),
    });
    // Unfocused: syntax markers on heading & bold are collapsed, and image widget is rendered
    expect(root.querySelector(".cm-md-h2")?.textContent).toBe("Heading");
    expect(root.querySelector(".cm-md-bold")?.textContent).toBe("bold");
    const img = root.querySelector<HTMLImageElement>("img.cm-img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("/api/articles/a/assets/fig-1.png");
    expect(img?.alt).toBe("diagram");
    expect(root.querySelector(".cm-img-cap")?.textContent).toBe("diagram");

    // Focused on line 1: heading's raw `## ` syntax reveals while line 3's image stays rendered
    p.editor.dispatch({ selection: { anchor: 3 } });
    p.focus();
    await vi.waitFor(() => expect(root.querySelector(".cm-md-h2")?.textContent).toBe("## Heading"));
    expect(root.querySelector("img.cm-img")?.getAttribute("src")).toBe("/api/articles/a/assets/fig-1.png");

    // External URLs render a non-fetching pill without an <img> tag
    p.show("![ext](https://example.com/a.png)\n", "article");
    expect(root.querySelector("img.cm-img")).toBeNull();
    expect(root.querySelector(".cm-img-pill")?.textContent).toContain("external image");
  });

  it("applies formatting toolbar buttons (H2, bold, italic, code, quote, link)", () => {
    const { root, p } = setup("hello world\n", { toolbar: true });
    p.editor.dispatch({ selection: { anchor: 6, head: 11 } });
    root.querySelector<HTMLButtonElement>('[data-fmt="bold"]')?.click();
    expect(p.text()).toBe("hello **world**\n");

    // Toggle bold off again
    root.querySelector<HTMLButtonElement>('[data-fmt="bold"]')?.click();
    expect(p.text()).toBe("hello world\n");

    root.querySelector<HTMLButtonElement>('[data-fmt="h2"]')?.click();
    expect(p.text()).toBe("## hello world\n");

    root.querySelector<HTMLButtonElement>('[data-fmt="h3"]')?.click();
    expect(p.text()).toBe("### hello world\n");

    root.querySelector<HTMLButtonElement>('[data-fmt="quote"]')?.click();
    expect(p.text()).toBe("> ### hello world\n");
  });

  it("uploads pasted image files and inserts ![alt](assets/...) markdown", async () => {
    const uploadImage = vi.fn(async () => ({ path: "assets/shot-1234abcd.png" }));
    const { p } = setup("Opening paragraph.\n", { toolbar: true, uploadImage });
    p.focusEnd();

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
    const e = new Event("paste", { bubbles: true, cancelable: true }) as Event & {
      clipboardData: unknown;
    };
    e.clipboardData = {
      files: [file],
      items: [{ kind: "file", getAsFile: () => file }],
      getData: () => "",
    };
    p.editor.contentDOM.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);

    await vi.waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(p.text()).toContain("![shot](assets/shot-1234abcd.png)"));
  });

  it("removes placeholder and reports error when image upload fails", async () => {
    const onImageError = vi.fn();
    const uploadImage = vi.fn(async () => {
      throw new Error("unsupported format");
    });
    const { p } = setup("Opening.\n", { toolbar: true, uploadImage, onImageError });
    p.focusEnd();

    const file = new File([new Uint8Array([1, 2, 3])], "bad.png", { type: "image/png" });
    const e = new Event("drop", { bubbles: true, cancelable: true }) as Event & {
      dataTransfer: unknown;
    };
    e.dataTransfer = { files: [file], items: [] };
    p.editor.contentDOM.dispatchEvent(e);

    await vi.waitFor(() => expect(onImageError).toHaveBeenCalledTimes(1));
    expect(p.text()).toBe("Opening.\n");
    expect(onImageError.mock.calls[0]?.[0]).toContain("unsupported format");
  });
});
