// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { Page } from "../src/page.ts";

afterEach(() => {
  document.body.replaceChildren();
});

describe("Page cross-block arrow navigation", () => {
  function setup(text = "first line\nsecond line\n\nthird block") {
    const root = document.createElement("div");
    document.body.append(root);
    const p = new Page(root, () => {});
    p.show(text, "article");
    const blocks = [...root.querySelectorAll<HTMLTextAreaElement>("textarea.para")];
    return { root, p, blocks };
  }

  function press(el: HTMLTextAreaElement, key: string) {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  }

  it("moves to previous block on ArrowUp from first line and ArrowLeft at start", () => {
    const { blocks } = setup();
    const [b0, b1] = blocks as [HTMLTextAreaElement, HTMLTextAreaElement];
    b1.focus();
    b1.setSelectionRange(0, 0);
    expect(press(b1, "ArrowUp").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(b0);
    expect(b0.selectionStart).toBe(b0.value.length);

    b1.focus();
    b1.setSelectionRange(0, 0);
    expect(press(b1, "ArrowLeft").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(b0);
  });

  it("moves to next block on ArrowDown from last line and ArrowRight at end", () => {
    const { blocks } = setup();
    const [b0, b1] = blocks as [HTMLTextAreaElement, HTMLTextAreaElement];
    b0.focus();
    b0.setSelectionRange(b0.value.length, b0.value.length);
    expect(press(b0, "ArrowDown").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(b1);
    expect(b1.selectionStart).toBe(0);

    b0.focus();
    b0.setSelectionRange(b0.value.length, b0.value.length);
    expect(press(b0, "ArrowRight").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(b1);
  });

  it("stays inside a multiline block when ArrowUp/ArrowDown is not at the boundary line", () => {
    const { blocks } = setup();
    const [b0, b1] = blocks as [HTMLTextAreaElement, HTMLTextAreaElement];
    b0.focus();
    b0.setSelectionRange(2, 2);
    expect(press(b0, "ArrowDown").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(b0);

    b1.focus();
    b1.setSelectionRange(2, 2);
    expect(press(b1, "ArrowLeft").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(b1);
  });
});
