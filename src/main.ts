/**
 * Which page this is.
 *
 * An empty query string is the setup screen; anything at all in it -- `?lab`,
 * `?run=`, `?gpu`, or any of the world's own knobs -- is a world, and goes
 * straight there. That rule is what keeps every URL the README documents
 * working: the setup screen is what you get when you have not asked for
 * anything yet, not a gate in front of the simulation.
 *
 * Both halves are dynamic imports, so the setup screen does not drag the
 * renderer, the worker and the run-bundle reader in with it -- and, more to the
 * point, so that landing on `/` does not start a simulation nobody has
 * configured yet.
 */

export {}; // a module, so the top-level awaits below are legal

const params = new URLSearchParams(location.search);

if ([...params.keys()].length === 0) {
  const home = document.getElementById('home') as HTMLElement;
  const { mountHome } = await import('./ui/home.ts');
  mountHome(home);
  home.classList.add('on');
} else {
  document.getElementById('home')?.remove();
  await import('./app/page.ts');
}
