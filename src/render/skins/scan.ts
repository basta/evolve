/**
 * SCAN -- the instrument, not the animal.
 *
 * A phosphor readout: the body as a wireframe under a scanner, with brackets
 * around it, a chromatic fringe on the outline, scanlines drifting across it,
 * and -- once a body is large enough to read -- a label on every cell giving
 * what it is and what chemistry it is holding.
 *
 * Two things here exist in no other skin. Muscle springs are drawn with a
 * *dashed* stroke whose `lineDashOffset` is driven by the tick, so the dashes
 * crawl along each band and the travelling wave becomes something you can
 * follow with your eye rather than infer from brightness. And at the finest
 * tier the morphogen concentrations are printed as numbers next to the cells
 * that hold them, which is the closest this project comes to showing the
 * genome's actual output on the animal it produced.
 *
 * It is the least organic of the six on purpose: the others ask what an animal
 * looks like, this one asks what the simulation knows about it.
 */

import { CellType, CELL_TYPE_NAMES } from '../../config.ts';
import { cellBase, springBase } from '../../sim/types.ts';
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
  clamp,
  surfaceCells,
} from './shared.ts';

const PHOSPHOR = '125, 255, 190';
const AMBER = '255, 190, 90';

export const scan: Skin = {
  key: 'scan',
  label: 'scan',
  blurb: 'instrument readout — dashes crawl along the muscle wave, cells are labelled',

  water: '#04090c',
  surround: '#020506',
  food: 'rgba(125, 255, 190, 0.5)',
  dot: () => `rgba(${PHOSPHOR}, 0.85)`,

  body(ctx, w, s, ox, oy, scale) {
    const c = w.cell;
    const sp = w.spring;
    const cr = w.cr;
    const cx = cr.cx[s] + ox;
    const cy = cr.cy[s] + oy;
    const cb = cellBase(s);
    const ce = cb + cr.cellCount[s];
    const sb = springBase(s);
    const se = sb + cr.springCount[s];

    // Interior: near-opaque, so the wireframe reads against the water rather
    // than dissolving into whatever is behind it.
    ctx.strokeStyle = 'rgba(6, 20, 24, 0.88)';
    blobStroke(ctx, w, s, ox, oy, 8.4);

    // The outline. The chromatic fringe is two extra strokes per body for a
    // sub-pixel offset, so it waits until a body is worth the misregistration;
    // below that it is one phosphor pass and the interior knocked back out.
    ctx.globalCompositeOperation = 'lighter';
    if (scale >= NEAR) {
      ctx.strokeStyle = 'rgba(255, 60, 90, 0.5)';
      blobStroke(ctx, w, s, ox - 0.8, oy, 8.4);
      ctx.strokeStyle = 'rgba(60, 200, 255, 0.5)';
      blobStroke(ctx, w, s, ox + 0.8, oy, 8.4);
    }
    ctx.strokeStyle = `rgba(${PHOSPHOR}, ${scale >= NEAR ? 0.5 : 0.62})`;
    blobStroke(ctx, w, s, ox, oy, 8.4);
    // Back to normal compositing *before* the interior is knocked out. Three
    // additive half-alpha passes over the whole silhouette sum to white, so
    // leaving `lighter` on for this one turns the body into a glowing slab and
    // the outline into nothing -- the same trap the glass skin has, and it is
    // worth naming twice because it looks like a colour mistake rather than a
    // compositing one.
    ctx.globalCompositeOperation = 'source-over';
    ctx.strokeStyle = 'rgba(5, 12, 16, 0.93)';
    blobStroke(ctx, w, s, ox, oy, 7.2);

    if (scale < MID) return;

    ctx.lineCap = 'round';
    ctx.globalCompositeOperation = 'lighter';

    // The structural graph, at the intensity of a trace nobody is looking at.
    if (scale >= NEAR) {
      ctx.strokeStyle = `rgba(${PHOSPHOR}, 0.22)`;
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      for (let k = sb; k < se; k++) {
        if (sp.muscle[k]) continue;
        ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
        ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
      }
      ctx.stroke();
    }

    // Muscle: dashes crawling along the band. The offset is the world's own
    // clock, so every creature on screen crawls in step with its own gait and
    // none of them needs a wall clock to do it.
    ctx.setLineDash([2.4, 2.6]);
    ctx.lineDashOffset = -w.tick * 0.35;
    ctx.strokeStyle = `rgba(${PHOSPHOR}, 0.85)`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let k = sb; k < se; k++) {
      if (!sp.muscle[k]) continue;
      ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
      ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;

    // Load, as a solid underlay beneath the dashes: the harder a band pulls,
    // the more of it is lit. One stroke per spring, so it waits for the tier
    // where a handful of animals are in frame; below that the dashes carry the
    // wave on their own.
    if (scale >= NEAR) {
      for (let k = sb; k < se; k++) {
        if (!sp.muscle[k]) continue;
        const drive = Math.abs(activation(w, k));
        if (drive < 0.15) continue;
        ctx.strokeStyle = `rgba(${AMBER}, ${0.15 + 0.5 * drive})`;
        ctx.lineWidth = 0.6 + 2.4 * drive;
        ctx.beginPath();
        ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
        ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
        ctx.stroke();
      }
    }
    ctx.globalCompositeOperation = 'source-over';

    // Cells: a corner reticle rather than a disc, so nothing here looks like
    // tissue. Every cell of the body in one path. Organs get a filled core.
    ctx.strokeStyle = `rgba(${PHOSPHOR}, 0.75)`;
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    for (let i = cb; i < ce; i++) {
      const x = c.x[i] + ox;
      const y = c.y[i] + oy;
      const r = c.type[i] === CellType.Structure ? 2.4 : 3.4;
      for (let q = 0; q < 4; q++) {
        const sx = q === 0 || q === 3 ? -1 : 1;
        const sy = q < 2 ? -1 : 1;
        ctx.moveTo(x + sx * r, y + sy * r * 0.42);
        ctx.lineTo(x + sx * r, y + sy * r);
        ctx.lineTo(x + sx * r * 0.42, y + sy * r);
      }
    }
    ctx.stroke();

    const cores: [number, string][] = [
      [CellType.Mouth, `rgba(${AMBER}, 0.9)`],
      [CellType.Sensor, 'rgba(90, 220, 255, 0.9)'],
    ];
    // The muscle core is a third fill for something the dashes already say, so
    // it only earns its place once there is room for it.
    if (scale >= NEAR) cores.push([CellType.Muscle, `rgba(${PHOSPHOR}, 0.55)`]);
    for (const [type, colour] of cores) {
      let any = false;
      ctx.beginPath();
      for (let i = cb; i < ce; i++) {
        if (c.type[i] !== type) continue;
        any = true;
        const r = type === CellType.Muscle ? 1.1 : 1.9;
        ctx.moveTo(c.x[i] + ox + r, c.y[i] + oy);
        ctx.arc(c.x[i] + ox, c.y[i] + oy, r, 0, TAU);
      }
      if (!any) continue;
      ctx.fillStyle = colour;
      ctx.fill();
    }

    if (scale < NEAR) return;

    // The frame: corner brackets on the bounding box, and a caption.
    const r = bodyRadius(w, s) + 9;
    const arm = r * 0.34;
    ctx.strokeStyle = `rgba(${PHOSPHOR}, 0.45)`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let q = 0; q < 4; q++) {
      const sx = q === 0 || q === 3 ? -1 : 1;
      const sy = q < 2 ? -1 : 1;
      ctx.moveTo(cx + sx * r, cy + sy * r - sy * arm);
      ctx.lineTo(cx + sx * r, cy + sy * r);
      ctx.lineTo(cx + sx * r - sx * arm, cy + sy * r);
    }
    ctx.stroke();

    // Scanlines, clipped to the body: the one purely atmospheric thing here,
    // and the reason it reads as a screen rather than as a diagram.
    ctx.save();
    blobPath(ctx, w, s, ox, oy, 7.2);
    ctx.clip();
    const step = 3.2;
    const drift = (w.tick * 0.05) % step;
    ctx.strokeStyle = `rgba(${PHOSPHOR}, 0.08)`;
    ctx.lineWidth = 1 / scale > 0.4 ? 1 / scale : 0.4;
    ctx.beginPath();
    for (let y = cy - r - drift; y < cy + r; y += step) {
      ctx.moveTo(cx - r, y);
      ctx.lineTo(cx + r, y);
    }
    ctx.stroke();
    ctx.restore();

    if (!ctx.fillText) return;

    const head = 13 / scale;
    ctx.font = `${head}px ui-monospace, Menlo, Consolas, monospace`;
    ctx.fillStyle = `rgba(${PHOSPHOR}, 0.8)`;
    ctx.textAlign = 'left';
    const energy = cr.energy[s];
    ctx.fillText(`#${cr.id[s]}  gen ${cr.gen[s]}`, cx - r, cy - r - head * 1.5);
    ctx.fillText(
      `${cr.cellCount[s]}c ${cr.nMuscle[s]}m ${cr.nMouth[s]}o ${cr.nSensor[s]}s`,
      cx - r,
      cy - r - head * 0.3,
    );
    ctx.textAlign = 'right';
    ctx.fillStyle = `rgba(${AMBER}, 0.8)`;
    ctx.fillText(`E ${energy.toFixed(0)}`, cx + r, cy - r - head * 1.5);
    ctx.fillText(
      cr.hasTarget[s] ? 'TRACKING' : 'SEARCHING',
      cx + r,
      cy - r - head * 0.3,
    );
    ctx.textAlign = 'start';

    if (scale < FINE) return;

    // Per-cell readouts. Only here, where a cell is ~100 device pixels across
    // and the text is actually legible -- printed at the near tier it is a
    // smear, and printed at the mid tier it is a smear on forty animals.
    const outline = surfaceCells(w, s);
    const tiny = 9 / scale;
    ctx.font = `${tiny}px ui-monospace, Menlo, Consolas, monospace`;
    ctx.lineWidth = 0.35;
    for (let i = cb; i < ce; i++) {
      const x = c.x[i] + ox;
      const y = c.y[i] + oy;
      // Leader lines point away from the body so labels do not sit on top of
      // the wireframe they are describing.
      const out = outline[i - cb] ? 1 : 0.35;
      let dx = x - cx;
      let dy = y - cy;
      const d = Math.hypot(dx, dy) || 1;
      dx /= d;
      dy /= d;
      const lx = x + dx * 7.5 * out;
      const ly = y + dy * 7.5 * out;
      ctx.strokeStyle = `rgba(${PHOSPHOR}, 0.28)`;
      ctx.beginPath();
      ctx.moveTo(x + dx * 4, y + dy * 4);
      ctx.lineTo(lx, ly);
      ctx.stroke();
      ctx.fillStyle = `rgba(${PHOSPHOR}, 0.62)`;
      ctx.textAlign = dx < 0 ? 'right' : 'left';
      const name = CELL_TYPE_NAMES[c.type[i]] ?? '?';
      ctx.fillText(name.slice(0, 4), lx + dx * 1.2, ly + dy * 1.2 - tiny * 0.25);
      ctx.fillStyle = `rgba(${PHOSPHOR}, 0.38)`;
      ctx.fillText(
        `${c.chemA[i].toFixed(2)} ${c.chemB[i].toFixed(2)} ${c.chemC[i].toFixed(2)}`,
        lx + dx * 1.2,
        ly + dy * 1.2 + tiny * 1.05,
      );
    }
    ctx.textAlign = 'start';

    // Depth ring: how far each cell is from the seed, which is the argument of
    // the gait wave and otherwise invisible.
    ctx.strokeStyle = `rgba(90, 220, 255, 0.3)`;
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    for (let i = cb; i < ce; i++) {
      const depth = c.distSeed[i];
      const phase = clamp(depth / 8, 0, 1);
      const rad = 4.6 + 1.6 * phase;
      ctx.moveTo(c.x[i] + ox + rad, c.y[i] + oy);
      ctx.arc(c.x[i] + ox, c.y[i] + oy, rad, 0, TAU * phase);
    }
    ctx.stroke();
  },
};
