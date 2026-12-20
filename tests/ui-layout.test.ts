import { describe, expect, it } from "vitest";
import { inspectorStacked, shouldScrollToInspector } from "../ui/src/layout.js";

const box = (left: number, right: number, top: number, bottom: number) => ({ left, right, top, bottom });

// N8: the scroll-to-inspector decision follows the rendered layout, not a copied breakpoint.
describe("N8: inspector scroll follows the actual layout", () => {
  it("side by side (e.g. 1000px wide): never stacked, the page does not move", () => {
    const turns = box(20, 470, 300, 1400);
    const insp = box(502, 980, 300, 900);
    expect(inspectorStacked(turns, insp)).toBe(false);
    expect(shouldScrollToInspector(turns, insp, 800)).toBe(false);
  });

  it("side by side but the list end pushed the sticky inspector's title above the viewport: scroll", () => {
    expect(shouldScrollToInspector(box(20, 470, -900, 600), box(502, 980, -95, 600), 800)).toBe(true);
  });

  it("stacked (phone): scrolls when the inspector is below the fold or above the viewport", () => {
    const turns = box(16, 374, -200, 900);
    expect(inspectorStacked(turns, box(16, 374, 932, 1700))).toBe(true);
    expect(shouldScrollToInspector(turns, box(16, 374, 932, 1700), 812)).toBe(true);
    expect(shouldScrollToInspector(turns, box(16, 374, -400, 300), 812)).toBe(true);
  });

  it("stacked but already near the top of the viewport: no jump", () => {
    const turns = box(16, 374, -900, 40);
    expect(shouldScrollToInspector(turns, box(16, 374, 72, 900), 812)).toBe(false);
  });
});
