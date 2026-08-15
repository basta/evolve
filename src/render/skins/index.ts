/**
 * The skin registry, and which one is on.
 *
 * Module state rather than a parameter threaded through `render`, because the
 * choice is global to the page: the main view and every gallery card have to
 * agree, and a card paints from its own tank without ever seeing the camera.
 *
 * `wire` is the absence of a skin -- the renderer's original batched path, kept
 * as a first-class choice both because it is the fastest thing here and because
 * it is the only one that shows the body as the simulation actually holds it: a
 * graph of cells and springs, nothing else.
 */

import { abyss } from './abyss.ts';
import { carapace } from './carapace.ts';
import { chromatophore } from './chromatophore.ts';
import { haeckel } from './haeckel.ts';
import { scan } from './scan.ts';
import { vitreous } from './vitreous.ts';
import type { Skin } from './skin.ts';

export type { Skin } from './skin.ts';

/** The key that means "no skin": draw bodies the way the renderer always has. */
export const WIRE = 'wire';

export const SKINS: readonly Skin[] = [abyss, vitreous, carapace, chromatophore, haeckel, scan];

/** Buttons and the `?skin=` parameter both work from this, so the order here is
 *  the order they appear in. */
export const SKIN_KEYS: readonly string[] = [WIRE, ...SKINS.map((s) => s.key)];

export const SKIN_LABELS: ReadonlyMap<string, string> = new Map([
  [WIRE, 'wire'],
  ...SKINS.map((s) => [s.key, s.label] as [string, string]),
]);

export const SKIN_BLURBS: ReadonlyMap<string, string> = new Map([
  [WIRE, 'the body as the simulation holds it: cells, springs, nothing added'],
  ...SKINS.map((s) => [s.key, s.blurb] as [string, string]),
]);

let active: Skin | null = null;
let activeKey = WIRE;

export function setSkin(key: string): void {
  const found = SKINS.find((s) => s.key === key) ?? null;
  active = found;
  activeKey = found ? found.key : WIRE;
}

export function currentSkin(): Skin | null {
  return active;
}

export function currentSkinKey(): string {
  return activeKey;
}
