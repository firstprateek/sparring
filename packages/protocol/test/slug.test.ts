import { describe, expect, it } from "vitest";
import { SLUG_MAX, slugProblem, suggestSlug, uniqueSlug } from "../src/slug.ts";

describe("suggestSlug", () => {
  it("takes the first words, lowercase, hyphenated", () => {
    expect(suggestSlug("What if agents forget their sockets?")).toBe("what-if-agents-forget-their");
    expect(suggestSlug("Don't trust   the cache")).toBe("dont-trust-the-cache");
    expect(suggestSlug("Café résumé")).toBe("cafe-resume");
  });

  it("always offers a slug the rule accepts, or nothing", () => {
    for (const t of ["!!!", "", "index", "a".repeat(90), "Ünïcode — dashes — everywhere", "x"]) {
      const s = suggestSlug(t);
      if (s !== "") expect(slugProblem(s)).toBeNull();
    }
    expect(suggestSlug("!!!")).toBe("");
  });
});

describe("uniqueSlug", () => {
  it("returns the suggested slug when unused, or appends -2, -3", () => {
    expect(uniqueSlug("Closing the laptop", new Set())).toBe("closing-the-laptop");
    expect(uniqueSlug("Closing the laptop", new Set(["closing-the-laptop"]))).toBe("closing-the-laptop-2");
    expect(uniqueSlug("Closing the laptop", new Set(["closing-the-laptop", "closing-the-laptop-2"]))).toBe(
      "closing-the-laptop-3",
    );
  });

  it("falls back when the input has no usable characters and always satisfies slugProblem", () => {
    expect(uniqueSlug("!!!", new Set(), "draft-2026-12-01")).toBe("draft-2026-12-01");
    expect(uniqueSlug("!!!", new Set(["draft-2026-12-01"]), "draft-2026-12-01")).toBe("draft-2026-12-01-2");
    const long = "a".repeat(SLUG_MAX);
    const deduped = uniqueSlug(long, new Set([long]));
    expect(slugProblem(deduped)).toBeNull();
  });
});
