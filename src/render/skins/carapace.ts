/**
 * CARAPACE -- armour plating.
 *
 * Every cell is a bevelled shell plate oriented by `cell.dir` -- the heading
 * development gave it, which is otherwise never drawn -- so the plating follows
 * the growth pattern that built the body rather than a texture laid over it.
 * Two lineages with the same outline but different division directions come out
 * visibly differently plated.
 *
 * The bevel is drawn by lighting the plate edges individually: an edge whose
 * outward normal faces the light gets the bright stroke, one facing away gets
 * the dark one. Six short strokes instead of a gradient per plate, and it is
 * what turns a flat polygon into something with a raised surface.
 *
 * Iridescence rides on the morphogens. `chemA` shifts the plate hue and `chemB`
 * its lightness, so the shell is a direct picture of the chemical field that
 * decided what each cell became -- beetle colouring that means something.
 *
 * Zoomed out the plating is gone and what is left is the shadow and the shell:
 * a hard, lit, opaque body, which is the same animal seen from further away.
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
  blobStroke,
  clamp,
  hash2,
  surfaceCells,
  outward,
  polygon,
} from './shared.ts';

/** Light from up and to the left, the convention every relief follows. */
const LIGHT_X = -0.62;
const LIGHT_Y = -0.78;

export const carapace: Skin = {
  key: 'chitin',
  label: 'chitin',
  blurb: 'armoured — bevelled plates, tendons and bristles, lit from up-left',

  water: '#0b0f14',
  surround: '#06080b',
  food: '#7d7135',
  dot: (hue) => `hsl(${hue}, 45%, 45%)`,

  body(ctx, w, s, ox, oy, scale) {
    const c = w.cell;
    const sp = w.spring;
    const cr = w.cr;
    const h = cr.hue[s];
    const cb = cellBase(s);
    const ce = cb + cr.cellCount[s];
    const sb = springBase(s);
    const se = sb + cr.springCount[s];

    // Cast shadow, then the dark membrane the plates sit in.
    ctx.strokeStyle = 'rgba(0,0,0,0.45)';
    blobStroke(ctx, w, s, ox + 2.2, oy + 2.8, 8.2);
    ctx.strokeStyle = `hsl(${h}, 22%, 9%)`;
    blobStroke(ctx, w, s, ox, oy, 8.2);
    // Zoomed out there are no plates to catch the light, so the shell itself
    // has to: a narrower body-coloured pass offset toward the light source.
    ctx.strokeStyle = `hsl(${h}, ${scale < MID ? 34 : 20}%, ${scale < MID ? 30 : 14}%)`;
    blobStroke(ctx, w, s, ox - 0.6, oy - 0.8, 6.6);

    if (scale < MID) return;

    // Bristles first, so the plates overlap their roots and they read as
    // growing out from under the shell.
    if (scale >= NEAR) {
      ctx.lineCap = 'butt';
      const outline = surfaceCells(w, s);
      for (let i = cb; i < ce; i++) {
        if (!outline[i - cb]) continue;
        const [nx, ny] = outward(w, s, i);
        const x = c.x[i] + ox;
        const y = c.y[i] + oy;
        const n = 2 + Math.floor(hash2(i, 3) * 2);
        for (let b = 0; b < n; b++) {
          const spread = (hash2(i, b) - 0.5) * 1.1;
          const len = 4 + hash2(i, b + 9) * 7;
          const ca = Math.cos(spread);
          const sa = Math.sin(spread);
          const dx = nx * ca - ny * sa;
          const dy = nx * sa + ny * ca;
          const px = x + dx * 5.5;
          const py = y + dy * 5.5;
          ctx.strokeStyle = `hsl(${h + 10}, 35%, 26%)`;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(px + dx * len, py + dy * len);
          ctx.stroke();
          ctx.strokeStyle = `hsl(${h + 25}, 55%, 62%)`;
          ctx.lineWidth = 0.5;
          ctx.beginPath();
          ctx.moveTo(px + dx * len * 0.55, py + dy * len * 0.55);
          ctx.lineTo(px + dx * len, py + dy * len);
          ctx.stroke();
        }
      }
    }

    // Tendons. A muscle band thickens and brightens as it contracts, which at
    // this size looks like a hydraulic line taking load.
    ctx.lineCap = 'round';
    ctx.strokeStyle = `hsl(${h}, 25%, 18%)`;
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    for (let k = sb; k < se; k++) {
      if (sp.muscle[k]) continue;
      ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
      ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
    }
    ctx.stroke();

    if (scale < NEAR) {
      midPlates(ctx, w, s, ox, oy, h);
      return;
    }

    for (let k = sb; k < se; k++) {
      if (!sp.muscle[k]) continue;
      const drive = Math.abs(activation(w, k));
      const ax = c.x[sp.a[k]] + ox;
      const ay = c.y[sp.a[k]] + oy;
      const bx = c.x[sp.b[k]] + ox;
      const by = c.y[sp.b[k]] + oy;
      ctx.strokeStyle = `hsl(${h + 8}, 30%, 12%)`;
      ctx.lineWidth = 4.2;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
      ctx.strokeStyle = `hsl(${h + 18}, ${45 + 25 * drive}%, ${24 + 30 * drive}%)`;
      ctx.lineWidth = 1.3 + 1.9 * drive;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }

    // The plates.
    for (let i = cb; i < ce; i++) {
      const x = c.x[i] + ox;
      const y = c.y[i] + oy;
      const t = c.type[i];
      const rad = t === CellType.Structure ? 6.4 : 7.3;
      const rot = c.dir[i] + hash2(i, 17) * 0.4;
      // Iridescence, wide enough that two plates with different chemistry are
      // obviously different colours rather than two shades of the same one.
      const hue = h + c.chemA[i] * 115 - 45 + (t === CellType.Muscle ? 14 : 0);
      const light = 24 + c.chemB[i] * 20 + (t === CellType.Structure ? 0 : 6);
      const sat = t === CellType.Mouth ? 55 : 28 + c.chemC[i] * 44;

      polygon(ctx, x, y, rad, 6, rot);
      ctx.fillStyle = `hsl(${hue}, ${sat}%, ${light}%)`;
      ctx.fill();

      // Edge lighting: six edges sorted into lit and shaded.
      let litAny = false;
      let darkAny = false;
      ctx.beginPath();
      for (let v = 0; v < 6; v++) {
        const a0 = rot + (v / 6) * TAU;
        const a1 = rot + ((v + 1) / 6) * TAU;
        // Outward normal of this edge: the bisector of its two vertices.
        const mx = (Math.cos(a0) + Math.cos(a1)) * 0.5;
        const my = (Math.sin(a0) + Math.sin(a1)) * 0.5;
        if (mx * LIGHT_X + my * LIGHT_Y <= 0) continue;
        litAny = true;
        ctx.moveTo(x + Math.cos(a0) * rad, y + Math.sin(a0) * rad);
        ctx.lineTo(x + Math.cos(a1) * rad, y + Math.sin(a1) * rad);
      }
      if (litAny) {
        ctx.strokeStyle = `hsla(${hue + 15}, ${sat}%, ${Math.min(88, light + 42)}%, 0.85)`;
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }
      ctx.beginPath();
      for (let v = 0; v < 6; v++) {
        const a0 = rot + (v / 6) * TAU;
        const a1 = rot + ((v + 1) / 6) * TAU;
        const mx = (Math.cos(a0) + Math.cos(a1)) * 0.5;
        const my = (Math.sin(a0) + Math.sin(a1)) * 0.5;
        if (mx * LIGHT_X + my * LIGHT_Y > 0) continue;
        darkAny = true;
        ctx.moveTo(x + Math.cos(a0) * rad, y + Math.sin(a0) * rad);
        ctx.lineTo(x + Math.cos(a1) * rad, y + Math.sin(a1) * rad);
      }
      if (darkAny) {
        ctx.strokeStyle = 'rgba(0,0,0,0.6)';
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }

      // What the plate is for, stamped into it.
      if (t === CellType.Mouth) {
        ctx.fillStyle = 'rgba(0,0,0,0.75)';
        ctx.beginPath();
        ctx.arc(x, y, rad * 0.46, 0, TAU);
        ctx.fill();
        // Mandibles: a ring of teeth that closes as the gut clears.
        const ready = clamp((w.tick - cr.nextEat[s]) / w.cfg.energy.digestTicks, 0, 1);
        ctx.fillStyle = `hsl(${hue + 30}, 30%, ${62 + 20 * ready}%)`;
        for (let d = 0; d < 6; d++) {
          const a = rot + (d / 6) * TAU;
          const rr = rad * (0.46 + 0.2 * (1 - ready));
          ctx.beginPath();
          ctx.arc(x + Math.cos(a) * rr, y + Math.sin(a) * rr, 0.85, 0, TAU);
          ctx.fill();
        }
      } else if (t === CellType.Sensor) {
        // A lens, lit brighter while it is actually holding a target.
        const keen = cr.hasTarget[s] ? 1 : 0.35;
        ctx.fillStyle = `hsla(190, 90%, ${28 + 30 * keen}%, 0.95)`;
        ctx.beginPath();
        ctx.arc(x, y, rad * 0.5, 0, TAU);
        ctx.fill();
        ctx.fillStyle = `rgba(220,255,255,${0.5 + 0.5 * keen})`;
        ctx.beginPath();
        ctx.arc(x - rad * 0.16, y - rad * 0.18, rad * 0.17, 0, TAU);
        ctx.fill();
      } else if (t === CellType.Muscle && scale < FINE) {
        // A chevron across the plate, pointing along the cell's own heading.
        ctx.strokeStyle = 'rgba(0,0,0,0.45)';
        ctx.lineWidth = 1;
        const ca = Math.cos(rot);
        const sa = Math.sin(rot);
        ctx.beginPath();
        for (let d = -1; d <= 1; d += 2) {
          const bx = x + ca * rad * 0.45 * d;
          const by = y + sa * rad * 0.45 * d;
          ctx.moveTo(bx - sa * rad * 0.5, by + ca * rad * 0.5);
          ctx.lineTo(bx + sa * rad * 0.5, by - ca * rad * 0.5);
        }
        ctx.stroke();
      }
    }

    if (scale < FINE) return;

    // Shell micro-texture: pitting across every plate, and a wet specular
    // catch on the lit shoulder of each one. Two paths for the whole body, and
    // they are what turns a flat hexagon into something with a surface once a
    // plate is a hundred pixels across.
    ctx.fillStyle = 'rgba(0, 0, 0, 0.22)';
    ctx.beginPath();
    for (let i = cb; i < ce; i++) {
      const rad = c.type[i] === CellType.Structure ? 6.4 : 7.3;
      for (let d = 0; d < 14; d++) {
        const a = hash2(i, d + 41) * TAU;
        const rr = Math.sqrt(hash2(i, d + 67)) * rad * 0.82;
        const px = c.x[i] + ox + Math.cos(a) * rr;
        const py = c.y[i] + oy + Math.sin(a) * rr;
        const size = 0.28 + hash2(i, d + 89) * 0.5;
        ctx.moveTo(px + size, py);
        ctx.arc(px, py, size, 0, TAU);
      }
    }
    ctx.fill();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.beginPath();
    for (let i = cb; i < ce; i++) {
      const rad = c.type[i] === CellType.Structure ? 6.4 : 7.3;
      const x = c.x[i] + ox + LIGHT_X * rad * 0.36;
      const y = c.y[i] + oy + LIGHT_Y * rad * 0.36;
      if (ctx.ellipse) {
        ctx.moveTo(x + rad * 0.34, y);
        ctx.ellipse(x, y, rad * 0.34, rad * 0.17, Math.atan2(-LIGHT_X, LIGHT_Y), 0, TAU);
      } else {
        ctx.moveTo(x + rad * 0.24, y);
        ctx.arc(x, y, rad * 0.24, 0, TAU);
      }
    }
    ctx.fill();
  },
};

/**
 * Plating at the mid tier: five submissions for a whole body instead of three
 * or four per cell.
 *
 * Every plate goes into one path and is filled in the body's mean colour, and
 * the bevel becomes two paths for the entire animal -- all the lit edges, then
 * all the shaded ones. What is lost is per-plate iridescence, which at this
 * range is a two-pixel difference between neighbouring hexagons; what is kept
 * is the plating itself, the relief, and the lenses, which is what makes the
 * animal read as armoured from across the tank.
 */
function midPlates(
  ctx: CanvasRenderingContext2D,
  w: World,
  s: number,
  ox: number,
  oy: number,
  h: number,
): void {
  const c = w.cell;
  const cb = cellBase(s);
  const ce = cb + w.cr.cellCount[s];

  let chemA = 0;
  let chemB = 0;
  for (let i = cb; i < ce; i++) {
    chemA += c.chemA[i];
    chemB += c.chemB[i];
  }
  const n = Math.max(1, ce - cb);
  const hue = h + (chemA / n) * 115 - 45;
  const light = 24 + (chemB / n) * 20;

  ctx.beginPath();
  for (let i = cb; i < ce; i++) {
    const rad = c.type[i] === CellType.Structure ? 6.4 : 7.3;
    const rot = c.dir[i] + hash2(i, 17) * 0.4;
    const x = c.x[i] + ox;
    const y = c.y[i] + oy;
    for (let v = 0; v < 6; v++) {
      const a = rot + (v / 6) * TAU;
      const px = x + Math.cos(a) * rad;
      const py = y + Math.sin(a) * rad;
      if (v === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }
  ctx.fillStyle = `hsl(${hue}, 40%, ${light}%)`;
  ctx.fill();

  for (const lit of [true, false]) {
    ctx.beginPath();
    for (let i = cb; i < ce; i++) {
      const rad = c.type[i] === CellType.Structure ? 6.4 : 7.3;
      const rot = c.dir[i] + hash2(i, 17) * 0.4;
      const x = c.x[i] + ox;
      const y = c.y[i] + oy;
      for (let v = 0; v < 6; v++) {
        const a0 = rot + (v / 6) * TAU;
        const a1 = rot + ((v + 1) / 6) * TAU;
        const mx = (Math.cos(a0) + Math.cos(a1)) * 0.5;
        const my = (Math.sin(a0) + Math.sin(a1)) * 0.5;
        if (mx * LIGHT_X + my * LIGHT_Y > 0 !== lit) continue;
        ctx.moveTo(x + Math.cos(a0) * rad, y + Math.sin(a0) * rad);
        ctx.lineTo(x + Math.cos(a1) * rad, y + Math.sin(a1) * rad);
      }
    }
    ctx.strokeStyle = lit ? `hsla(${hue + 15}, 45%, ${Math.min(88, light + 42)}%, 0.8)` : 'rgba(0,0,0,0.6)';
    ctx.lineWidth = 1.1;
    ctx.stroke();
  }

  // Mouths and lenses, one path each: the two organs you can pick out of a
  // plated body at a glance.
  let anyMouth = false;
  ctx.beginPath();
  for (let i = cb; i < ce; i++) {
    if (c.type[i] !== CellType.Mouth) continue;
    anyMouth = true;
    ctx.moveTo(c.x[i] + ox + 3.4, c.y[i] + oy);
    ctx.arc(c.x[i] + ox, c.y[i] + oy, 3.4, 0, TAU);
  }
  if (anyMouth) {
    ctx.fillStyle = 'rgba(0,0,0,0.75)';
    ctx.fill();
  }

  let anyLens = false;
  ctx.beginPath();
  for (let i = cb; i < ce; i++) {
    if (c.type[i] !== CellType.Sensor) continue;
    anyLens = true;
    ctx.moveTo(c.x[i] + ox + 3.6, c.y[i] + oy);
    ctx.arc(c.x[i] + ox, c.y[i] + oy, 3.6, 0, TAU);
  }
  if (anyLens) {
    ctx.fillStyle = `hsla(190, 90%, ${w.cr.hasTarget[s] ? 58 : 34}%, 0.95)`;
    ctx.fill();
  }
}
