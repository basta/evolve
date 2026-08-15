/**
 * What a skin is.
 *
 * Not a close-up mode: a complete look, responsible for the whole picture at
 * every zoom. It sets the colour of the water and of the food in it, it says
 * what a body reduces to when it is a single dot on the far side of the world,
 * and it draws bodies at whatever detail the current scale earns. Culling,
 * wrapped copies and which tier is in force stay the renderer's job.
 *
 * `backdrop` is separate from `body` because it is drawn for every visible
 * creature before any body is, so an animal's own halo cannot paint over its
 * neighbour.
 *
 * `scale` is device pixels per world unit, and every skin branches on the
 * `NEAR` / `MID` thresholds in `shared.ts` rather than inventing its own.
 */

import type { World } from '../../sim/types.ts';

export interface Skin {
  /** Stable key: the `?skin=` value and what the button sends. */
  key: string;
  label: string;
  /** One line, shown as the button's tooltip. */
  blurb: string;

  /** The water, the letterbox around it, and the food particles in it. One
   *  fillStyle each, so a skin's palette costs nothing at any zoom. */
  water?: string;
  surround?: string;
  food?: string;
  /** Colour of the renderer's own overlays -- the selection ring and its line
   *  to a target. A skin that repaints the water has to say what shows up on
   *  it; the default is near-white, which vanishes on pale water. */
  mark?: string;
  /** Colour of a whole body reduced to one dot, given its lineage hue. Bodies
   *  are batched by quantised hue at that range, so this is called a dozen
   *  times a frame, not once per creature. */
  dot?(hue: number): string;

  backdrop?(
    ctx: CanvasRenderingContext2D,
    w: World,
    s: number,
    ox: number,
    oy: number,
    scale: number,
  ): void;
  body(
    ctx: CanvasRenderingContext2D,
    w: World,
    s: number,
    ox: number,
    oy: number,
    scale: number,
  ): void;
}
