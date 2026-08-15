/**
 * The right dock's tab strip.
 *
 * It exists because two panels now want the same corner, and because deciding
 * which one is visible has to happen in exactly one place. The inspector used
 * to show and hide itself -- fine when it was alone, but it would mean a canvas
 * click, or the creature you were watching dying, could pull a panel out from
 * under someone who was reading the other one.
 *
 * Selecting no tab closes the dock, so the default view is still an unobstructed
 * ocean.
 */

export class Tabs {
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private current = '';

  constructor(
    strip: HTMLElement,
    private readonly dock: HTMLElement,
    private readonly panels: Record<string, HTMLElement>,
    private readonly onChange: (key: string) => void,
  ) {
    strip.replaceChildren();
    for (const key of Object.keys(panels)) {
      const b = document.createElement('button');
      b.textContent = key;
      // Clicking the open tab closes the dock -- the same affordance as the
      // inspector's old × , without a second control to explain.
      b.addEventListener('click', () => this.show(this.current === key ? '' : key));
      strip.append(b);
      this.buttons.set(key, b);
    }
    this.show('');
  }

  get active(): string {
    return this.current;
  }

  show(key: string): void {
    this.current = key;
    for (const [k, b] of this.buttons) b.classList.toggle('on', k === key);
    for (const [k, panel] of Object.entries(this.panels)) panel.classList.toggle('open', k === key);
    this.dock.classList.toggle('open', key !== '');
    this.onChange(key);
  }
}
