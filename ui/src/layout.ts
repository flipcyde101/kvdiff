/** The few fields of a DOMRect the layout checks read (a plain object in tests). */
export interface Box {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

/**
 * Whether the inspector sits below the turn list (stacked) instead of beside it. Read from the
 * rendered boxes, not a breakpoint copied from the stylesheet, so the two cannot drift apart:
 * side by side, the inspector starts at or right of the turn column's right edge.
 */
export function inspectorStacked(turnsCol: Box, inspector: Box): boolean {
  return inspector.left < turnsCol.right - 1;
}

/**
 * Whether selecting a turn should scroll the page to the inspector. Stacked: when its top is not
 * already in the upper third of the viewport. Side by side the inspector is sticky and stays in
 * view, so the page moves only when the end of the list has pushed the inspector's title above
 * the viewport.
 */
export function shouldScrollToInspector(turnsCol: Box, inspector: Box, viewportHeight: number): boolean {
  if (!inspectorStacked(turnsCol, inspector)) return inspector.top < 0;
  return inspector.top < 0 || inspector.top > viewportHeight * 0.33;
}
