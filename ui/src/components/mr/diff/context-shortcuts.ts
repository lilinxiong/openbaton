type Direction = "before" | "after";
type VerticalBounds = { top: number; bottom: number };

/** Prefer the nearest visible button to the center of the scrolling viewport. */
export function nearestVisibleContextButton<T extends VerticalBounds>(
  buttons: readonly T[],
  viewport: VerticalBounds,
): T | undefined {
  const center = (viewport.top + viewport.bottom) / 2;
  let nearest: T | undefined;
  let distance = Infinity;
  for (const button of buttons) {
    if (button.bottom <= viewport.top || button.top >= viewport.bottom) continue;
    const nextDistance = Math.abs((button.top + button.bottom) / 2 - center);
    if (nextDistance < distance) {
      nearest = button;
      distance = nextDistance;
    }
  }
  return nearest;
}

export function activateContextButton(direction: Direction): boolean {
  const body = document.querySelector(".mr-diff-body");
  if (!body) return false;
  const buttons = Array.from(
    body.querySelectorAll<HTMLButtonElement>(`button[data-context-direction="${direction}"]`),
  ).filter((button) => !button.disabled);
  const viewport = body.getBoundingClientRect();
  const nearest = nearestVisibleContextButton(
    buttons.map((button) => {
      const { top, bottom } = button.getBoundingClientRect();
      return { button, top, bottom };
    }),
    viewport,
  );
  if (!nearest) return false;
  nearest.button.click();
  return true;
}
