/**
 * ABYSS -- bioluminescence.
 *
 * The body is almost black. Everything you can see is something it is *doing*:
 * muscle springs burn in proportion to how hard they are pulling this tick,
 * organs glow in their own colours, and a chain of photophores runs along the
 * outline. A dead-still animal is nearly invisible; a swimming one writes its
 * gait across the water as a travelling band of light.
 *
 * Brightness is metabolic. `energy` against the genome's own reproduction
 * threshold sets the master gain, so a starving creature fades and a fat one
 * blazes -- which makes a crowded frame legible in a way a uniform glow is not.
 *
 * All the light is additive (`lighter`), so overlapping bodies pool rather than
 * occlude, and the dark mass is drawn first so glow reads as coming from inside
 * the animal rather than being painted on it. The halo survives all the way out
 * to the dot tier: zoomed right out, a population is a field of lights, which
 * is the same picture at a distance.
 */

import { CellType } from '../../config.ts';
import { G, cellBase, scalarBase, springBase } from '../../sim/types.ts';
import type { World } from '../../sim/types.ts';
import type { Skin } from './skin.ts';
import {
  FINE,
  MID,
  NEAR,
  TAU,
  activation,
  blobStroke,
  bodyRadius,
  clamp,
  gait,
  glow,
  glowSprite,
  hash01,
  hash2,
  hueBucket,
  outward,
  surfaceCells,
} from './shared.ts';

/** Master gain from stored energy, in [0.35, 1]. Never zero: an animal you
 *  cannot see at all reads as a rendering bug rather than as a hungry one. */
function vigour(w: World, s: number): number {
  const thresh = w.scalars[scalarBase(s) + G.repThreshold];
  if (!(thresh > 0)) return 1;
  return 0.35 + 0.65 * clamp(w.cr.energy[s] / thresh, 0, 1);
}

export const abyss: Skin = {
  key: 'abyss',
  label: 'abyss',
  blurb: 'bioluminescent — the body is dark, the light is what it is doing',

  water: '#03060e',
  surround: '#010206',
  food: '#1d7f6d',
  dot: (hue) => `hsl(${hue}, 100%, 66%)`,

  backdrop(ctx, w, s, ox, oy) {
    const h = hueBucket(w.cr.hue[s]);
    const r = bodyRadius(w, s);
    // Kept dim and tight on purpose: additive halos pool where bodies crowd,
    // and at anything stronger a shoal turns the water into brown fog.
    const a = 0.085 * vigour(w, s);
    ctx.globalCompositeOperation = 'lighter';
    glow(
      ctx,
      glowSprite(`hsla(${h}, 90%, 55%, ${a})`, `hsla(${h}, 90%, 50%, 0)`),
      w.cr.cx[s] + ox,
      w.cr.cy[s] + oy,
      r * 1.9,
      `hsla(${h}, 90%, 55%, ${a})`,
    );
  },

  body(ctx, w, s, ox, oy, scale) {
    const c = w.cell;
    const sp = w.spring;
    const cr = w.cr;
    const h = hueBucket(cr.hue[s]);
    const v = vigour(w, s);
    const cb = cellBase(s);
    const ce = cb + cr.cellCount[s];
    const sb = springBase(s);
    const se = sb + cr.springCount[s];

    // The dark mass. Two strokes, wide then narrow, so the silhouette gets a
    // faintly lit rim without needing an outline pass.
    ctx.strokeStyle = `hsla(${h}, 55%, 9%, 0.94)`;
    blobStroke(ctx, w, s, ox, oy, 8.4);
    ctx.strokeStyle = `hsla(${h}, 45%, 5%, 0.96)`;
    blobStroke(ctx, w, s, ox, oy, 7.0);

    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';

    if (scale < NEAR) {
      // Away from the near tier the population is on screen at once, so the
      // muscles are sorted into three brightness bands and stroked as three
      // paths instead of two per spring. The travelling wave still reads --
      // that is the whole point of the skin -- at a twentieth of the cost.
      for (let band = 0; band < 3; band++) {
        const lo = band / 3;
        let any = false;
        ctx.beginPath();
        for (let k = sb; k < se; k++) {
          if (!sp.muscle[k]) continue;
          const drive = Math.abs(activation(w, k));
          if (drive < lo || (band < 2 && drive >= lo + 1 / 3)) continue;
          any = true;
          ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
          ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
        }
        if (!any) continue;
        const drive = (band + 0.5) / 3;
        ctx.strokeStyle = `hsla(${h}, 100%, ${55 + 35 * drive}%, ${(0.25 + 0.6 * drive) * v})`;
        ctx.lineWidth = 0.8 + 1.4 * drive;
        ctx.stroke();
      }
      if (scale >= MID) organs(ctx, w, s, ox, oy, h, v);
      ctx.globalCompositeOperation = 'source-over';
      return;
    }

    // Structure: a dim wire mesh, just enough to read the body plan.
    ctx.strokeStyle = `hsla(${h}, 70%, 45%, ${0.16 * v})`;
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (let k = sb; k < se; k++) {
      if (sp.muscle[k]) continue;
      ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
      ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
    }
    ctx.stroke();

    // Muscle: one stroke per spring, because the whole point is that each one
    // has its own brightness. Contracting runs hot and blue-white, extending
    // falls back toward the lineage hue, so the wave has a direction you can
    // see rather than just a shimmer.
    for (let k = sb; k < se; k++) {
      if (!sp.muscle[k]) continue;
      const a = activation(w, k);
      const drive = Math.abs(a);
      const lit = (0.18 + 0.82 * drive) * v;
      const hue = h + a * 45;
      const ax = c.x[sp.a[k]] + ox;
      const ay = c.y[sp.a[k]] + oy;
      const bx = c.x[sp.b[k]] + ox;
      const by = c.y[sp.b[k]] + oy;

      ctx.strokeStyle = `hsla(${hue}, 100%, 60%, ${0.1 * lit})`;
      ctx.lineWidth = 5.5;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();

      ctx.strokeStyle = `hsla(${hue}, 100%, ${55 + 35 * drive}%, ${0.35 + 0.6 * lit})`;
      ctx.lineWidth = 0.7 + 1.1 * drive;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }

    // Organs. Mouths pulse on the digestion clock, sensors on whether the
    // creature is holding a target, so an animal that is hunting looks
    // different from one that is cruising.
    for (let i = cb; i < ce; i++) {
      const x = c.x[i] + ox;
      const y = c.y[i] + oy;
      const t = c.type[i];
      let hue = h;
      let size = 4.5;
      let bright = 0.5;
      if (t === CellType.Muscle) {
        hue = h + 20;
        bright = 0.55 + 0.45 * Math.abs(gait(w, s, c.distSeed[i]));
        size = 6;
      } else if (t === CellType.Mouth) {
        hue = 340;
        const ready = clamp((w.tick - cr.nextEat[s]) / w.cfg.energy.digestTicks, 0, 1);
        bright = 0.35 + 0.65 * ready;
        size = 7;
      } else if (t === CellType.Sensor) {
        hue = 185;
        bright = cr.hasTarget[s] ? 1 : 0.4;
        size = 6.5;
      } else {
        bright = 0.3;
        size = 3.5;
      }
      const b = bright * v;
      const q = hueBucket(hue);
      glow(
        ctx,
        glowSprite(`hsla(${q}, 100%, 70%, 0.75)`, `hsla(${q}, 100%, 55%, 0)`),
        x,
        y,
        size * (0.6 + 0.6 * b),
        `hsla(${hue}, 100%, 70%, ${b})`,
      );
      // A hard white core, so the organ has a position and not just a haze.
      ctx.fillStyle = `rgba(255,255,255,${0.25 + 0.55 * b})`;
      ctx.beginPath();
      ctx.arc(x, y, t === CellType.Structure ? 0.7 : 1.15, 0, TAU);
      ctx.fill();
    }

    // Photophores: a lamp at the midpoint of every outline spring, blinking on
    // its own offset. The outline made visible without drawing one -- and the
    // most expensive thing here, so it is the near tier only.
    if (scale >= NEAR) {
      const lamp = glowSprite('hsla(190, 100%, 85%, 0.85)', 'hsla(190, 100%, 70%, 0)');
      for (let k = sb; k < se; k++) {
        if (!sp.surface[k]) continue;
        const blink = 0.5 + 0.5 * Math.sin(w.tick * 0.06 + hash01(k) * TAU);
        const mx = (c.x[sp.a[k]] + c.x[sp.b[k]]) * 0.5 + ox;
        const my = (c.y[sp.a[k]] + c.y[sp.b[k]]) * 0.5 + oy;
        glow(ctx, lamp, mx, my, 1.1 + 1.9 * blink * v, `hsla(190, 100%, 85%, ${0.7 * blink})`);
      }
    }

    // Trailing filaments, and motes drifting in the animal's own light.
    //
    // Both are on the tick, so they move with the world's clock and stop when
    // it is paused. The filaments hang off the outline cells and sway on the
    // gait wave, which makes a still body look suspended in water rather than
    // pasted onto it -- the single largest difference between this skin at the
    // near tier and at this one.
    if (scale >= FINE) {
      const outline = surfaceCells(w, s);
      ctx.strokeStyle = `hsla(${h}, 100%, 72%, ${0.16 * v})`;
      ctx.lineWidth = 0.4;
      ctx.beginPath();
      for (let i = cb; i < ce; i++) {
        if (!outline[i - cb]) continue;
        const [nx, ny] = outward(w, s, i);
        const x = c.x[i] + ox;
        const y = c.y[i] + oy;
        // One or two per outline cell, and short. Three long ones each turned
        // a shoal into a thicket of straight lines crossing the whole frame --
        // filaments have to hang off the animal, not radiate from it.
        const n = 1 + Math.floor(hash01(i) * 2);
        for (let f = 0; f < n; f++) {
          const len = 7 + hash2(i, f + 5) * 11;
          const sway = Math.sin(w.tick * 0.035 + hash2(i, f) * TAU + c.distSeed[i]) * len * 0.55;
          ctx.moveTo(x + nx * 7, y + ny * 7);
          ctx.quadraticCurveTo(
            x + nx * (7 + len * 0.5) - ny * sway * 0.85,
            y + ny * (7 + len * 0.5) + nx * sway * 0.85,
            x + nx * (7 + len) - ny * sway,
            y + ny * (7 + len) + nx * sway,
          );
        }
      }
      ctx.stroke();

      const mote = glowSprite('hsla(180, 100%, 88%, 0.6)', 'hsla(180, 100%, 70%, 0)');
      for (let i = cb; i < ce; i++) {
        for (let d = 0; d < 2; d++) {
          const drift = w.tick * 0.02 + hash2(i, d + 200) * TAU;
          const rr = 12 + hash2(i, d + 231) * 20;
          const mx = c.x[i] + ox + Math.cos(drift) * rr;
          const my = c.y[i] + oy + Math.sin(drift * 0.7) * rr * 0.6;
          const size = 0.8 + hash2(i, d + 260) * 1.6;
          glow(ctx, mote, mx, my, size, `hsla(180, 100%, 88%, ${0.4 * v})`);
        }
      }
    }

    ctx.globalCompositeOperation = 'source-over';
  },
};

/**
 * Organs at the mid tier: one path per kind, three fills for the whole body,
 * against two submissions per cell at the near tier.
 *
 * The glow sprites go with them. A blit is cheap on its own but there is one
 * per cell, and at this range the halo it draws is a couple of pixels across --
 * paying twenty of them per body to soften something the size of a full stop is
 * the definition of a bad trade.
 */
function organs(
  ctx: CanvasRenderingContext2D,
  w: World,
  s: number,
  ox: number,
  oy: number,
  h: number,
  v: number,
): void {
  const c = w.cell;
  const cb = cellBase(s);
  const ce = cb + w.cr.cellCount[s];
  const ready = clamp((w.tick - w.cr.nextEat[s]) / w.cfg.energy.digestTicks, 0, 1);
  const kinds: [number, string, number][] = [
    [CellType.Muscle, `hsla(${h + 20}, 100%, 72%, ${0.75 * v})`, 2.6],
    [CellType.Mouth, `hsla(340, 100%, 70%, ${(0.35 + 0.65 * ready) * v})`, 2.9],
    [CellType.Sensor, `hsla(185, 100%, 75%, ${(w.cr.hasTarget[s] ? 0.95 : 0.4) * v})`, 2.7],
  ];
  for (const [type, colour, r] of kinds) {
    let any = false;
    ctx.beginPath();
    for (let i = cb; i < ce; i++) {
      if (c.type[i] !== type) continue;
      any = true;
      ctx.moveTo(c.x[i] + ox + r, c.y[i] + oy);
      ctx.arc(c.x[i] + ox, c.y[i] + oy, r, 0, TAU);
    }
    if (!any) continue;
    ctx.fillStyle = colour;
    ctx.fill();
  }
}
