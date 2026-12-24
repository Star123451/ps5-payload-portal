/**
 * Lets a controller scroll a region that holds more than fits: it takes focus only while it overflows,
 * and arrows scroll it until its end before they move on.
 */
export function scrollWithArrows(region: HTMLElement, label: string): () => void {
  region.setAttribute("role", "region");
  region.setAttribute("aria-label", label);

  const measure = () => {
    if (region.scrollHeight > region.clientHeight + 1) region.tabIndex = 0;
    else region.removeAttribute("tabindex");
  };
  const sizes = new ResizeObserver(measure);
  sizes.observe(region);
  const content = new MutationObserver(measure);
  content.observe(region, { childList: true, subtree: true, characterData: true });

  region.addEventListener("keydown", (event) => {
    if (event.target !== region) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    const before = region.scrollTop;
    region.scrollTop += step * region.clientHeight * 0.5;
    if (region.scrollTop === before) return;
    event.preventDefault();
    event.stopPropagation();
  });
  return () => {
    sizes.disconnect();
    content.disconnect();
  };
}
