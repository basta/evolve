/**
 * CHROMATOPHORE -- living skin.
 *
 * Opaque flesh, shaded in three bands so the body reads as round, with pigment
 * cells scattered across it. Each pigment spot expands and contracts on the
 * animal's own gait wave -- the same `sin(freq*t + distSeed*phase)` the muscles
 * run on -- so the pattern flushes along the body in step with the swimming
 * stroke, the way a squid's does.
 *
 * The three pigment families are the three morphogens. `chemA`, `chemB` and
 * `chemC` are the chemical state development left in each cell, and they decide
 * how much of each colour that patch of skin carries. Two siblings with the
 * same outline can be patterned completely differently, and the difference is
 * heritable, because the chemistry is what the genome computes.
 *
 * The eyes are the reason this one is worth watching: a sensor cell's pupil
 * points at `targetX/targetY`, the food the creature is actually steering
 * toward, so you can see an animal notice something before it turns.
 *
 * The shading survives all the way out -- three bands are three strokes, the
 * same cost at any zoom -- so from across the world a population still reads as
 * bodies with weight rather than as diagrams.
 */

import { CellType } from '../../config.ts';
import { cellBase, springBase } from '../../sim/types.ts';
import type { World } from '../../sim/types.ts';
import type { Skin } from './skin.ts';
import {
  FINE,
  MID,
  NEAR,
  TAU,
  activation,
  blobPath,
  blobStroke,
  clamp,
  gait,
  hash2,
  surfaceCells,
  outward,
} from './shared.ts';

/** Pigment spots per cell. Nine over ~19 cells is nearly two hundred discs on a
 *  body -- enough to read as skin rather than as dots, and still nothing next to
 *  what the physics does in the same frame. */
const SPOTS = 9;

export const chromatophore: Skin = {
  key: 'flesh',
  label: 'flesh',
  blurb: 'living skin — pigment cells flush along the body on its own gait wave',

  water: '#0a1016',
  surround: '#05080c',
  food: '#79a44e',
  dot: (hue) => `hsl(${hue}, 50%, 52%)`,

  body(ctx, w, s, ox, oy, scale) {
    const c = w.cell;
    const sp = w.spring;
    const cr = w.cr;
    const h = cr.hue[s];
    const cb = cellBase(s);
    const ce = cb + cr.cellCount[s];
    const sb = springBase(s);
    const se = sb + cr.springCount[s];

    ctx.strokeStyle = 'rgba(0,0,0,0.40)';
    blobStroke(ctx, w, s, ox + 1.6, oy + 2.6, 8.6);

    // Three bands, widest darkest: the cheapest shading that survives an
    // arbitrary silhouette, and it does not care what shape development chose.
    ctx.strokeStyle = `hsl(${h}, 38%, 14%)`;
    blobStroke(ctx, w, s, ox, oy, 8.8);
    ctx.strokeStyle = `hsl(${h}, 42%, 24%)`;
    blobStroke(ctx, w, s, ox, oy, 7.4);
    ctx.strokeStyle = `hsl(${h + 8}, 45%, 33%)`;
    blobStroke(ctx, w, s, ox - 0.8, oy - 1.1, 5.4);

    if (scale < MID) return;

    // Muscle bands showing through the skin as it tightens. One stroke away
    // from the near tier; there, one per band, each with its own load.
    ctx.lineCap = 'round';
    if (scale < NEAR) {
      ctx.strokeStyle = `hsla(${h - 10}, 50%, 10%, 0.22)`;
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      for (let k = sb; k < se; k++) {
        if (!sp.muscle[k]) continue;
        ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
        ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
      }
      ctx.stroke();
      midOrgans(ctx, w, s, ox, oy, h);
      return;
    }

    ctx.save();
    blobPath(ctx, w, s, ox, oy, 8.6);
    ctx.clip();

    // Subsurface scatter: the rim of a fleshy body is thin enough for the light
    // behind it to come through warm. It goes first, because the inner pass of
    // the pair is opaque -- drawn later it silently paints over every pigment
    // cell and every speck of grain, which is exactly what it did, and why a
    // body at maximum zoom came out as a flat field of colour with texture that
    // was demonstrably being drawn.
    if (scale >= FINE) {
      ctx.strokeStyle = `hsla(${h + 20}, 80%, 55%, 0.2)`;
      blobStroke(ctx, w, s, ox, oy, 8.7);
      ctx.strokeStyle = `hsl(${h}, 42%, 24%)`;
      blobStroke(ctx, w, s, ox, oy, 7.9);
    }

    for (let k = sb; k < se; k++) {
      if (!sp.muscle[k]) continue;
      const drive = Math.abs(activation(w, k));
      ctx.strokeStyle = `hsla(${h - 10}, 50%, ${8 + 10 * drive}%, ${0.12 + 0.25 * drive})`;
      ctx.lineWidth = 3 + 2 * drive;
      ctx.beginPath();
      ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
      ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
      ctx.stroke();
    }

    // Pigment. Per-spot work, so the near tier only; at mid the skin is the
    // banded shading and the organs, which is what carries at that size anyway.
    {
      for (let i = cb; i < ce; i++) {
        const x = c.x[i] + ox;
        const y = c.y[i] + oy;
        const chem = [c.chemA[i], c.chemB[i], c.chemC[i]];
        for (let d = 0; d < SPOTS; d++) {
          const family = d % 3;
          const load = chem[family];
          if (load < 0.12) continue;
          const a = hash2(i, d) * TAU;
          const rr = Math.sqrt(hash2(i, d + 31)) * 7.6;
          const px = x + Math.cos(a) * rr;
          const py = y + Math.sin(a) * rr;
          // Expansion: the gait wave at this cell, offset per spot so the skin
          // ripples rather than blinking all at once.
          const e = 0.5 + 0.5 * gait(w, s, c.distSeed[i], hash2(i, d + 61) * TAU);
          const size = (0.5 + 1.7 * load) * (0.35 + 0.65 * e);
          // Pigment, not confetti. These stay close to the flesh colour on
          // purpose: at full saturation a body reads as a scatter of coloured
          // discs rather than as mottled skin, and the gait wave underneath
          // disappears into the noise.
          ctx.fillStyle =
            family === 0
              ? `hsla(${h + 14}, 65%, ${16 + 10 * load}%, 0.75)`
              : family === 1
                ? `hsla(${h + 42}, 70%, ${44 + 10 * load}%, 0.5)`
                : `hsla(${h - 38}, 55%, 9%, 0.7)`;
          ctx.beginPath();
          ctx.arc(px, py, size, 0, TAU);
          ctx.fill();
        }

        // Iridophores: the cold blue-green sheen, only where chemC is high.
        if (c.chemC[i] > 0.55) {
          ctx.fillStyle = `hsla(175, 90%, 78%, ${0.12 + 0.3 * (c.chemC[i] - 0.55)})`;
          for (let d = 0; d < 3; d++) {
            const a = hash2(i, d + 90) * TAU;
            const rr = Math.sqrt(hash2(i, d + 120)) * 7;
            ctx.beginPath();
            ctx.arc(x + Math.cos(a) * rr, y + Math.sin(a) * rr, 0.9, 0, TAU);
            ctx.fill();
          }
        }
      }

      // Skin grain, and blood in the thin edges. Only once a body is large
      // enough that a two-hundred-speck stipple is texture rather than noise --
      // at which point at most a couple of animals are on screen and it is
      // free. This is the tier the close-up exists for.
      if (scale >= FINE) {
        // Speck size is set on screen, not in world units: grain is a property
        // of the surface being looked at closely, and in world units it either
        // vanishes or turns into blotches depending on the zoom.
        for (const [key, colour, dot] of [
          [7, 'rgba(255, 240, 225, 0.16)', 2.6],
          [13, 'rgba(0, 0, 0, 0.22)', 3.2],
        ] as [number, string, number][]) {
          const size = dot / scale;
          ctx.fillStyle = colour;
          ctx.beginPath();
          for (let i = cb; i < ce; i++) {
            for (let d = 0; d < 26; d++) {
              const a = hash2(i, d * 3 + key) * TAU;
              const rr = Math.sqrt(hash2(i, d * 3 + key + 1)) * 8.6;
              const px = c.x[i] + ox + Math.cos(a) * rr;
              const py = c.y[i] + oy + Math.sin(a) * rr;
              ctx.moveTo(px + size, py);
              ctx.arc(px, py, size, 0, TAU);
            }
          }
          ctx.fill();
        }
        // Dermal relief: the body is built out of cells, so its surface is
        // beaded rather than smooth. A lit disc offset toward the light and a
        // shaded one away from it, per cell, two paths for the whole animal --
        // and the thing that stops a large body reading as a flat colour field
        // between its pigment spots.
        ctx.fillStyle = 'rgba(255, 236, 214, 0.055)';
        ctx.beginPath();
        for (let i = cb; i < ce; i++) {
          ctx.moveTo(c.x[i] + ox - 1.1 + 6.4, c.y[i] + oy - 1.5);
          ctx.arc(c.x[i] + ox - 1.1, c.y[i] + oy - 1.5, 6.4, 0, TAU);
        }
        ctx.fill();
        ctx.fillStyle = 'rgba(0, 0, 0, 0.07)';
        ctx.beginPath();
        for (let i = cb; i < ce; i++) {
          ctx.moveTo(c.x[i] + ox + 1.6 + 6.9, c.y[i] + oy + 2.1);
          ctx.arc(c.x[i] + ox + 1.6, c.y[i] + oy + 2.1, 6.9, 0, TAU);
        }
        ctx.fill();
      }

      // Papillae: raised bumps on the outline, lit from up-left like the bands.
      const outline = surfaceCells(w, s);
      for (let i = cb; i < ce; i++) {
        if (!outline[i - cb]) continue;
        const [nx, ny] = outward(w, s, i);
        const x = c.x[i] + ox + nx * 5.5;
        const y = c.y[i] + oy + ny * 5.5;
        ctx.fillStyle = `hsla(${h + 10}, 45%, 42%, 0.5)`;
        ctx.beginPath();
        ctx.arc(x, y, 2.2, 0, TAU);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,0.16)';
        ctx.beginPath();
        ctx.arc(x - 0.7, y - 0.8, 1, 0, TAU);
        ctx.fill();
      }
    }
    ctx.restore();

    // Organs sit on top of the skin, not under it.
    for (let i = cb; i < ce; i++) {
      const x = c.x[i] + ox;
      const y = c.y[i] + oy;
      const t = c.type[i];

      if (t === CellType.Mouth) {
        // A pore that dilates as the gut clears and closes after a meal. Kept
        // small: the sessile body plan is nearly all mouth, and at any larger
        // radius those animals read as perforated rather than as covered in
        // them.
        const ready = clamp((w.tick - cr.nextEat[s]) / w.cfg.energy.digestTicks, 0, 1);
        ctx.fillStyle = `hsl(${h + 5}, 45%, ${19 + 9 * ready}%)`;
        ctx.beginPath();
        ctx.arc(x, y, 3.4, 0, TAU);
        ctx.fill();
        ctx.fillStyle = `hsla(${h - 5}, 60%, 7%, 0.9)`;
        ctx.beginPath();
        ctx.arc(x, y, 0.8 + 1.7 * ready, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = `hsla(${h + 30}, 65%, 60%, 0.45)`;
        ctx.lineWidth = 0.6;
        ctx.beginPath();
        ctx.arc(x, y, 3.4, 0, TAU);
        ctx.stroke();
      } else if (t === CellType.Sensor) {
        // Sclera, then a pupil aimed at whatever the creature has locked on to.
        // Kept small and slightly warm, with a dark rim: a big disc of pure
        // white on a coloured body reads as a cartoon eye stuck on rather than
        // as an eye set into flesh.
        ctx.fillStyle = `hsla(${h + 30}, 22%, 88%, 0.95)`;
        ctx.beginPath();
        ctx.arc(x, y, 3.6, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = `hsla(${h}, 45%, 12%, 0.55)`;
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.arc(x, y, 3.6, 0, TAU);
        ctx.stroke();
        let gx = 0;
        let gy = 0;
        if (cr.hasTarget[s]) {
          const dx = cr.targetX[s] - c.x[i];
          const dy = cr.targetY[s] - c.y[i];
          const d = Math.hypot(dx, dy);
          if (d > 1e-3) {
            gx = (dx / d) * 1.7;
            gy = (dy / d) * 1.7;
          }
        }
        ctx.fillStyle = '#0b0d10';
        ctx.beginPath();
        ctx.arc(x + gx, y + gy, 1.8, 0, TAU);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.beginPath();
        ctx.arc(x + gx - 0.6, y + gy - 0.7, 0.55, 0, TAU);
        ctx.fill();
      }
    }
  },
};

/**
 * Mouths and eyes at the mid tier, one path each.
 *
 * These two are worth keeping when nothing else survives: a body covered in
 * open pores and a body with two eyes on it are different animals, and that
 * difference is legible long before any pigment is. Every eye of one creature
 * looks at the same target, so the pupils still track -- they just share a fill.
 */
function midOrgans(
  ctx: CanvasRenderingContext2D,
  w: World,
  s: number,
  ox: number,
  oy: number,
  h: number,
): void {
  const c = w.cell;
  const cr = w.cr;
  const cb = cellBase(s);
  const ce = cb + cr.cellCount[s];
  const ready = clamp((w.tick - cr.nextEat[s]) / w.cfg.energy.digestTicks, 0, 1);

  let anyMouth = false;
  ctx.beginPath();
  for (let i = cb; i < ce; i++) {
    if (c.type[i] !== CellType.Mouth) continue;
    anyMouth = true;
    const r = 1.4 + 1.8 * ready;
    ctx.moveTo(c.x[i] + ox + r, c.y[i] + oy);
    ctx.arc(c.x[i] + ox, c.y[i] + oy, r, 0, TAU);
  }
  if (anyMouth) {
    ctx.fillStyle = `hsla(${h - 5}, 55%, 9%, 0.85)`;
    ctx.fill();
  }

  let anyEye = false;
  ctx.beginPath();
  for (let i = cb; i < ce; i++) {
    if (c.type[i] !== CellType.Sensor) continue;
    anyEye = true;
    ctx.moveTo(c.x[i] + ox + 3.6, c.y[i] + oy);
    ctx.arc(c.x[i] + ox, c.y[i] + oy, 3.6, 0, TAU);
  }
  if (!anyEye) return;
  ctx.fillStyle = 'rgba(238, 243, 236, 0.95)';
  ctx.fill();

  ctx.beginPath();
  for (let i = cb; i < ce; i++) {
    if (c.type[i] !== CellType.Sensor) continue;
    let gx = 0;
    let gy = 0;
    if (cr.hasTarget[s]) {
      const dx = cr.targetX[s] - c.x[i];
      const dy = cr.targetY[s] - c.y[i];
      const d = Math.hypot(dx, dy);
      if (d > 1e-3) {
        gx = (dx / d) * 1.5;
        gy = (dy / d) * 1.5;
      }
    }
    ctx.moveTo(c.x[i] + ox + gx + 1.8, c.y[i] + oy + gy);
    ctx.arc(c.x[i] + ox + gx, c.y[i] + oy + gy, 1.8, 0, TAU);
  }
  ctx.fillStyle = '#0b0d10';
  ctx.fill();
}
