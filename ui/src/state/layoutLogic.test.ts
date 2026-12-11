import { describe, expect, it } from "vitest";

import { clampPanelWidth, draggedPanelWidth, toggledBoth } from "./layoutLogic";

describe("パネルの幅", () => {
  it("範囲に収める（数でなければ既定）", () => {
    expect(clampPanelWidth("left", 100)).toBe(180);
    expect(clampPanelWidth("left", 999)).toBe(480);
    expect(clampPanelWidth("right", 333.4)).toBe(333);
    expect(clampPanelWidth("right", Number.NaN)).toBe(300);
  });

  it("左は右へ、右は左へ動かすと広くなる", () => {
    expect(draggedPanelWidth("left", 240, 40)).toBe(280);
    expect(draggedPanelWidth("left", 240, -100)).toBe(180);
    expect(draggedPanelWidth("right", 300, -40)).toBe(340);
    expect(draggedPanelWidth("right", 300, 40)).toBe(260);
  });
});

describe("Tab での開閉", () => {
  it("どちらかが出ていれば両方を隠し、両方とも隠れていれば出す", () => {
    expect(toggledBoth(false, false)).toBe(true);
    expect(toggledBoth(true, false)).toBe(true);
    expect(toggledBoth(true, true)).toBe(false);
  });
});
