/**
 * HAECKEL -- a plate from a 19th-century monograph.
 *
 * The water is paper. Every animal is an engraving on it: ink outline, ruled
 * hatching for shade, cross-hatching only on the side away from the light,
 * stippled organs, a fringe of cilia, and a binomial underneath. Food is a
 * scatter of ink specks. Zoomed out it reads as a page of specimens; zoomed in,
 * as one plate.
 *
 * The name is not decoration. Genus is hashed from the creature's *clade* -- the
 * founder it descends from -- and species from its own id, so siblings share a
 * genus, an immigrant founds one, and the label of a body you recognise stays
 * the same every time you come back to it. It is a reading of the lineage in
 * the same sense the colour is.
 *
 * Hatching is clipped to the silhouette and ruled at a fixed spacing on
 * *screen*, the way a nib works, so zooming in shows more engraving over the
 * same body rather than the same picture magnified.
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
  bodyRadius,
  hash01,
  hash2,
  surfaceCells,
  outward,
} from './shared.ts';

const INK = '#191410';
const PAPER = '#efe3c6';

/** Latinate stems. Sixteen of each is 256 names, which over a population of a
 *  hundred collides rarely enough that a repeat reads as a coincidence rather
 *  than as a bug. */
const GENUS = [
  'Aulonia', 'Nassellaria', 'Callimitra', 'Lithocubus', 'Dorataspis', 'Actinomma',
  'Heliodiscus', 'Clathrocanium', 'Podocyrtis', 'Rhizosphaera', 'Stephanoia',
  'Cyrtidosphaera', 'Trochilia', 'Peridinea', 'Eucecryphalus', 'Spyridobotrys',
];
const SPECIES = [
  'mirabilis', 'elegans', 'pulchra', 'regina', 'abyssalis', 'spinosa', 'gracilis',
  'profunda', 'vagans', 'ferox', 'lucida', 'solaris', 'nocturna', 'tenuis',
  'magnifica', 'errans',
];

function binomial(w: World, s: number): string {
  const g = GENUS[Math.min(GENUS.length - 1, Math.floor(hash2(w.cr.clade[s], 11) * GENUS.length))];
  const sp = SPECIES[Math.min(SPECIES.length - 1, Math.floor(hash2(w.cr.id[s], 29) * SPECIES.length))];
  return `${g} ${sp}`;
}

export const haeckel: Skin = {
  key: 'plate',
  label: 'plate',
  blurb: 'ink engraving — hatched, stippled and named, on a page of paper',

  water: '#e3d6b4',
  surround: '#c3b28a',
  food: 'rgba(40, 32, 22, 0.55)',
  dot: () => '#22190f',
  mark: '#3a2c18',

  body(ctx, w, s, ox, oy, scale) {
    const c = w.cell;
    const sp = w.spring;
    const cr = w.cr;
    const cx = cr.cx[s] + ox;
    const cy = cr.cy[s] + oy;
    const R = bodyRadius(w, s) + 12;
    const cb = cellBase(s);
    const ce = cb + cr.cellCount[s];
    const sb = springBase(s);
    const se = sb + cr.springCount[s];
    const near = scale >= NEAR;

    // Cilia and spines, drawn under the outline so their roots disappear into
    // it. Each hair bends on the body's own gait wave, not a clock of its own.
    if (near) {
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(25,20,16,0.75)';
      ctx.lineWidth = 1.3 / scale;
      ctx.beginPath();
      for (let k = sb; k < se; k++) {
        if (!sp.surface[k]) continue;
        const ia = sp.a[k];
        const ib = sp.b[k];
        const mx = (c.x[ia] + c.x[ib]) * 0.5 + ox;
        const my = (c.y[ia] + c.y[ib]) * 0.5 + oy;
        let nx = mx - cx;
        let ny = my - cy;
        const d = Math.hypot(nx, ny) || 1;
        nx /= d;
        ny /= d;
        const len = 9 + hash01(k) * 7;
        // The spring's own `distSeed` is the mean of its endpoints', and it is
        // one of the arrays deliberately left out of the render packet -- so
        // take the mean here rather than ship 32 KB a frame of it.
        const depth = (c.distSeed[ia] + c.distSeed[ib]) * 0.5;
        const wave = Math.sin(w.tick * 0.05 + hash01(k) * TAU + depth) * len * 0.45;
        ctx.moveTo(mx + nx * 8, my + ny * 8);
        ctx.quadraticCurveTo(
          mx + nx * (8 + len * 0.6) - ny * wave * 0.5,
          my + ny * (8 + len * 0.6) + nx * wave * 0.5,
          mx + nx * (8 + len) - ny * wave,
          my + ny * (8 + len) + nx * wave,
        );
      }
      ctx.stroke();

      // Spicules: filled tapered triangles, wide at the root and drawn to a
      // point. A stroked line with a chevron at the end was tried first and
      // reads as an arrow pointing away from the animal -- annotation, not
      // anatomy. A taper cannot be mistaken for anything but a spine.
      ctx.fillStyle = INK;
      ctx.beginPath();
      const outline = surfaceCells(w, s);
      for (let i = cb; i < ce; i++) {
        if (!outline[i - cb] || hash2(i, 5) < 0.45) continue;
        const [nx, ny] = outward(w, s, i);
        const x = c.x[i] + ox;
        const y = c.y[i] + oy;
        const len = 9 + hash2(i, 6) * 10;
        const root = 6.5;
        const half = 1.5;
        ctx.moveTo(x + nx * root - ny * half, y + ny * root + nx * half);
        ctx.lineTo(x + nx * (root + len), y + ny * (root + len));
        ctx.lineTo(x + nx * root + ny * half, y + ny * root - nx * half);
        ctx.closePath();
      }
      ctx.fill();
    }

    // Outline and body: ink wide, paper narrow.
    ctx.strokeStyle = INK;
    blobStroke(ctx, w, s, ox, oy, 8.6);
    ctx.strokeStyle = PAPER;
    blobStroke(ctx, w, s, ox, oy, 7.4);

    if (scale < MID) return;

    if (!near) {
      // Mid tier: no clip, no rules. Hatching is dozens of strokes inside a
      // clip path, and a clip is one of the most expensive things a 2D context
      // does -- at this range it also lands at under a pixel a rule and reads
      // as mud. A single inked pass along the shaded flank buys the same
      // roundness for one submission.
      ctx.strokeStyle = 'rgba(25,20,16,0.16)';
      blobStroke(ctx, w, s, ox + 1.6, oy + 1.8, 6.6);

      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(25,20,16,0.5)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let k = sb; k < se; k++) {
        if (!sp.muscle[k]) continue;
        ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
        ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
      }
      ctx.stroke();

      midOrgans(ctx, w, s, ox, oy);
      return;
    }

    ctx.save();
    blobPath(ctx, w, s, ox, oy, 7.4);
    ctx.clip();

    // Ruled shading. The second set only on the shaded flank, which is what
    // makes the body look round rather than merely textured.
    //
    // Rules are the one thing here measured in *screen* pixels rather than
    // world units. Everything else is part of the animal and should magnify
    // with it; engraving is a mark made by a tool with a fixed nib, and ruling
    // it in world units turns a zoomed-in body into chain-link fencing.
    hatch(ctx, cx, cy, R, -0.62, 5 / scale, 'rgba(25,20,16,0.38)', 1 / scale);
    ctx.save();
    ctx.beginPath();
    ctx.rect(cx + R * 0.05, cy - R, R * 1.2, R * 2);
    ctx.clip();
    hatch(ctx, cx, cy, R, 0.85, 7 / scale, 'rgba(25,20,16,0.3)', 1 / scale);
    // A third set, tighter and only on the deepest shadow, plus stipple: the
    // two things a real engraver reaches for when two crossed sets have run out
    // of darkness. Both are only legible on a body this size.
    if (scale >= FINE) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(cx + R * 0.45, cy - R, R * 0.8, R * 2);
      ctx.clip();
      hatch(ctx, cx, cy, R, 0.1, 6 / scale, 'rgba(25,20,16,0.26)', 1 / scale);
      ctx.restore();
    }
    ctx.restore();

    // Foxing: the brown speckle old paper picks up. Deterministic per cell, so
    // a given animal's page is always aged the same way.
    if (scale >= FINE) {
      ctx.fillStyle = 'rgba(120, 82, 40, 0.16)';
      ctx.beginPath();
      for (let i = cb; i < ce; i++) {
        for (let d = 0; d < 12; d++) {
          const a = hash2(i, d + 71) * TAU;
          const rr = Math.sqrt(hash2(i, d + 97)) * 8.5;
          const px = c.x[i] + ox + Math.cos(a) * rr;
          const py = c.y[i] + oy + Math.sin(a) * rr;
          const size = 0.3 + hash2(i, d + 123) * 1.1;
          ctx.moveTo(px + size, py);
          ctx.arc(px, py, size, 0, TAU);
        }
      }
      ctx.fill();
    }

    // Muscle bands, inked heavier the harder they are pulling: the one part of
    // the plate that moves.
    for (let k = sb; k < se; k++) {
      if (!sp.muscle[k]) continue;
      const drive = Math.abs(activation(w, k));
      ctx.strokeStyle = `rgba(25,20,16,${0.25 + 0.5 * drive})`;
      ctx.lineWidth = 0.6 + 1.6 * drive;
      ctx.beginPath();
      ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
      ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
      ctx.stroke();
    }
    ctx.restore();

    // Organs, in the vocabulary of a plate: rings, stipple and teeth.
    for (let i = cb; i < ce; i++) {
      const t = c.type[i];
      const x = c.x[i] + ox;
      const y = c.y[i] + oy;
      const rad = t === CellType.Structure ? 3.1 : 4.1;

      ctx.fillStyle = PAPER;
      ctx.beginPath();
      ctx.arc(x, y, rad, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = INK;
      ctx.lineWidth = t === CellType.Structure ? 0.5 : 0.8;
      ctx.beginPath();
      ctx.arc(x, y, rad, 0, TAU);
      ctx.stroke();

      if (t === CellType.Mouth) {
        ctx.fillStyle = INK;
        ctx.beginPath();
        ctx.arc(x, y, rad * 0.55, 0, TAU);
        ctx.fill();
        // A ring of teeth around the aperture.
        ctx.strokeStyle = INK;
        ctx.lineWidth = 0.5;
        ctx.beginPath();
        for (let d = 0; d < 9; d++) {
          const a = (d / 9) * TAU + hash01(i);
          ctx.moveTo(x + Math.cos(a) * rad * 0.62, y + Math.sin(a) * rad * 0.62);
          ctx.lineTo(x + Math.cos(a) * rad * 1.05, y + Math.sin(a) * rad * 1.05);
        }
        ctx.stroke();
      } else if (t === CellType.Sensor) {
        // An eye: concentric rings, and a lash of rays while it holds a target.
        ctx.beginPath();
        ctx.arc(x, y, rad * 0.6, 0, TAU);
        ctx.stroke();
        ctx.fillStyle = INK;
        ctx.beginPath();
        ctx.arc(x, y, rad * 0.28, 0, TAU);
        ctx.fill();
        if (cr.hasTarget[s]) {
          ctx.lineWidth = 0.4;
          ctx.beginPath();
          for (let d = 0; d < 8; d++) {
            const a = (d / 8) * TAU;
            ctx.moveTo(x + Math.cos(a) * rad * 1.2, y + Math.sin(a) * rad * 1.2);
            ctx.lineTo(x + Math.cos(a) * rad * 1.8, y + Math.sin(a) * rad * 1.8);
          }
          ctx.stroke();
        }
      } else if (t === CellType.Muscle) {
        // Stipple, denser the more the cell is working.
        const load = 0.4 + 0.6 * Math.abs(Math.sin(w.tick * 0.05 + c.distSeed[i]));
        ctx.fillStyle = `rgba(25,20,16,${0.55 * load})`;
        for (let d = 0; d < 7; d++) {
          const a = hash2(i, d) * TAU;
          const rr = Math.sqrt(hash2(i, d + 20)) * rad * 0.72;
          ctx.beginPath();
          ctx.arc(x + Math.cos(a) * rr, y + Math.sin(a) * rr, 0.4, 0, TAU);
          ctx.fill();
        }
      }
    }

    // The caption.
    if (ctx.fillText) {
      const base = cy + bodyRadius(w, s) + 17;
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(25,20,16,0.9)';
      ctx.font = 'italic 6px Georgia, "Times New Roman", serif';
      ctx.fillText(binomial(w, s), cx, base);
      ctx.font = '4.4px Georgia, "Times New Roman", serif';
      ctx.fillStyle = 'rgba(25,20,16,0.6)';
      ctx.fillText(`fig. ${cr.id[s]} — gen. ${cr.gen[s]}`, cx, base + 6.5);
      ctx.textAlign = 'start';
    }
  },
};

/**
 * Organs at the mid tier: every ring in one path, every inked aperture in
 * another.
 *
 * A plate reads by its marks, and at this size the marks that survive are the
 * open rings of the body and the solid dots of the mouths. Teeth, stipple,
 * lashes and the caption are all sub-pixel here and cost a submission each.
 */
function midOrgans(
  ctx: CanvasRenderingContext2D,
  w: World,
  s: number,
  ox: number,
  oy: number,
): void {
  const c = w.cell;
  const cb = cellBase(s);
  const ce = cb + w.cr.cellCount[s];

  ctx.beginPath();
  for (let i = cb; i < ce; i++) {
    if (c.type[i] === CellType.Structure) continue;
    ctx.moveTo(c.x[i] + ox + 4.1, c.y[i] + oy);
    ctx.arc(c.x[i] + ox, c.y[i] + oy, 4.1, 0, TAU);
  }
  ctx.fillStyle = PAPER;
  ctx.fill();
  ctx.strokeStyle = INK;
  ctx.lineWidth = 0.8;
  ctx.stroke();

  let anyDark = false;
  ctx.beginPath();
  for (let i = cb; i < ce; i++) {
    const t = c.type[i];
    if (t !== CellType.Mouth && t !== CellType.Sensor) continue;
    anyDark = true;
    const r = t === CellType.Mouth ? 2.3 : 1.2;
    ctx.moveTo(c.x[i] + ox + r, c.y[i] + oy);
    ctx.arc(c.x[i] + ox, c.y[i] + oy, r, 0, TAU);
  }
  if (anyDark) {
    ctx.fillStyle = INK;
    ctx.fill();
  }
}

/** Parallel rules across a disc of radius `R`, at `angle`, `step` apart. */
function hatch(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  R: number,
  angle: number,
  step: number,
  colour: string,
  width: number,
): void {
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  ctx.strokeStyle = colour;
  ctx.lineWidth = width;
  ctx.beginPath();
  for (let t = -R; t <= R; t += step) {
    const bx = cx - dy * t;
    const by = cy + dx * t;
    ctx.moveTo(bx - dx * R, by - dy * R);
    ctx.lineTo(bx + dx * R, by + dy * R);
  }
  ctx.stroke();
}
