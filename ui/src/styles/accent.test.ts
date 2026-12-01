import { describe, expect, it } from "vitest";

import { DEFAULT_ACCENT, parseAccent } from "./accent";

describe("差し色", () => {
  it("保存した値を読む（知らない値・保存がないときは既定の緑）", () => {
    expect(DEFAULT_ACCENT).toBe("teal");
    expect(parseAccent("blue")).toBe("blue");
    expect(parseAccent("neutral")).toBe("neutral");
    expect(parseAccent(null)).toBe("teal");
    expect(parseAccent("purple")).toBe("purple");
    expect(parseAccent("pink")).toBe("teal");
  });
});
