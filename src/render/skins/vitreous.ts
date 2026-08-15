/**
 * VITREOUS -- a glass animal.
 *
 * Larval fish, salps and ctenophores are transparent because in open water
 * there is nothing to hide behind, and the result looks like blown glass with
 * the organs suspended inside it. That is the idea here: the body is a thick
 * translucent gel, everything structural shows through it, and the only bright
 * things are the edge where the light bends and the specular sweep across the
 * top.
 *
 * The colour fringe on the rim is dispersion -- the silhouette drawn three
 * times, offset by less than a pixel, in three hues. It costs two extra strokes
 * and it is the single thing that stops the body reading as flat tint. It
 * survives to the far tier, because at a distance the fringe is the only thing
 * left that says glass.
 *
 * Everything drawn inside is clipped to the silhouette, so an organ near the
 * edge is cut by the membrane instead of poking through it.
 */

import { CellType } from '../../config.ts';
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
  gait,
  hash2,
  organRadius,
} from './shared.ts';

/** The water this skin paints, and the same colour at the alpha that knocks the
 *  inside of a body back down to it. Keep the two in step. */
const WATER = '#061424';
const WATER_WASH = 'rgba(6, 20, 36, 0.72)';

export const vitreous: Skin = {
  key: 'glass',
  label: 'glass',
  blurb: 'transparent gel — organs suspended in a body you can see through',

  water: WATER,
  surround: '#030a14',
  food: '#4aa88c',
  dot: (hue) => `hsl(${hue}, 70%, 78%)`,

  body(ctx, w, s, ox, oy, scale) {
    const c = w.cell;
    const sp = w.spring;
    const cr = w.cr;
    const h = cr.hue[s];
    const cx = cr.cx[s] + ox;
    const cy = cr.cy[s] + oy;
    const r = bodyRadius(w, s);
    const cb = cellBase(s);
    const ce = cb + cr.cellCount[s];
    const sb = springBase(s);
    const se = sb + cr.springCount[s];

    // The halo of light bent around the body, before anything opaque. Near tier
    // only: at 0.05 alpha it is a whole extra submission per body for something
    // that is a couple of pixels wide once the population is on screen.
    if (scale >= NEAR) {
      ctx.strokeStyle = `hsla(${h + 20}, 90%, 72%, 0.05)`;
      blobStroke(ctx, w, s, ox, oy, 11.5);
    }

    // Dispersion: the same silhouette three times, a fraction apart.
    ctx.strokeStyle = `hsla(${h - 45}, 95%, 72%, 0.22)`;
    blobStroke(ctx, w, s, ox - 1, oy - 1, 9.2);
    ctx.strokeStyle = `hsla(${h + 45}, 95%, 72%, 0.22)`;
    blobStroke(ctx, w, s, ox + 1, oy + 1, 9.2);
    ctx.strokeStyle = `hsla(${h}, 95%, 84%, 0.4)`;
    blobStroke(ctx, w, s, ox, oy, 9.2);

    // And then the middle is taken back out again, in the colour of the water.
    //
    // This is the whole trick, and it is not obvious: translucent layers *add*,
    // so a stack of them is densest where the most of them overlap -- the
    // interior -- and a body built that way comes out as a solid tinted blob
    // with a pale edge, the exact opposite of glass. Painting the inside back
    // toward the background leaves only the annulus the narrow pass did not
    // cover, which is a real rim, and the animal goes back to being something
    // you look through.
    ctx.strokeStyle = WATER_WASH;
    blobStroke(ctx, w, s, ox, oy, 7.6);
    ctx.strokeStyle = `hsla(${h}, 70%, 60%, 0.1)`;
    blobStroke(ctx, w, s, ox, oy, 7.4);

    if (scale < MID) return;

    if (scale < NEAR) {
      // Mid tier: the fibres in one stroke and the organs in one path each.
      // No clip either -- the membrane extends 9px around every spring and
      // nothing drawn here reaches that far, so clipping would only buy the
      // right to be slower.
      ctx.lineCap = 'round';
      ctx.strokeStyle = `hsla(${h + 30}, 70%, 90%, 0.22)`;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let k = sb; k < se; k++) {
        if (!sp.muscle[k]) continue;
        ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
        ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
      }
      ctx.stroke();

      for (const [type, colour, rad] of [
        [CellType.Muscle, `hsla(${h + 25}, 70%, 75%, 0.34)`, 4.6],
        [CellType.Mouth, 'hsla(345, 80%, 74%, 0.42)', 4.8],
        [CellType.Sensor, 'hsla(185, 85%, 78%, 0.5)', 4.8],
      ] as [number, string, number][]) {
        let any = false;
        ctx.beginPath();
        for (let i = cb; i < ce; i++) {
          if (c.type[i] !== type) continue;
          any = true;
          ctx.moveTo(c.x[i] + ox + rad, c.y[i] + oy);
          ctx.arc(c.x[i] + ox, c.y[i] + oy, rad, 0, TAU);
        }
        if (!any) continue;
        ctx.fillStyle = colour;
        ctx.fill();
      }
      return;
    }

    ctx.save();
    // Clip to a hair inside the membrane, so nothing internal touches the rim.
    blobPath(ctx, w, s, ox, oy, 7.2);
    ctx.clip();

    // Connective fibres, and the muscle bands that are pulling right now.
    ctx.lineCap = 'round';
    ctx.strokeStyle = `hsla(${h}, 45%, 88%, 0.16)`;
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    for (let k = sb; k < se; k++) {
      if (sp.muscle[k]) continue;
      ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
      ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
    }
    ctx.stroke();

    for (let k = sb; k < se; k++) {
      if (!sp.muscle[k]) continue;
      const drive = Math.abs(activation(w, k));
      ctx.strokeStyle = `hsla(${h + 30}, 70%, 90%, ${0.1 + 0.38 * drive})`;
      ctx.lineWidth = 1.1 + 1.5 * drive;
      ctx.beginPath();
      ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
      ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
      ctx.stroke();
    }

    // Organs: a soft body of tissue, a denser nucleus, a glint on top. The
    // glint is always up-left, matching the specular sweep, which is what makes
    // a flat disc read as a bead inside a curved surface.
    for (let i = cb; i < ce; i++) {
      const t = c.type[i];
      const x = c.x[i] + ox;
      const y = c.y[i] + oy;
      const rad = organRadius(t) + 1.4;
      ctx.fillStyle =
        t === CellType.Muscle
          ? `hsla(${h + 25}, 70%, 72%, 0.30)`
          : t === CellType.Mouth
            ? 'hsla(345, 80%, 72%, 0.34)'
            : t === CellType.Sensor
              ? 'hsla(185, 85%, 75%, 0.36)'
              : `hsla(${h}, 30%, 85%, 0.16)`;
      ctx.beginPath();
      ctx.arc(x, y, rad, 0, TAU);
      ctx.fill();

      if (t !== CellType.Structure) {
        // A muscle nucleus swells and shrinks on the gait; the others are still.
        const pulse = t === CellType.Muscle ? 1 + 0.25 * gait(w, s, c.distSeed[i]) : 1;
        ctx.fillStyle =
          t === CellType.Mouth
            ? 'rgba(255, 205, 220, 0.55)'
            : t === CellType.Sensor
              ? 'rgba(200, 250, 255, 0.7)'
              : `hsla(${h + 20}, 60%, 90%, 0.42)`;
        ctx.beginPath();
        ctx.arc(x, y, rad * 0.45 * pulse, 0, TAU);
        ctx.fill();
      }

      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      ctx.beginPath();
      ctx.arc(x - rad * 0.34, y - rad * 0.34, rad * 0.18, 0, TAU);
      ctx.fill();
    }

    // Vacuoles and caustics. A real gel is full of inclusions, and light that
    // has been through a curved surface lands in bright curved lines rather
    // than evenly -- both of which only exist as a *texture* when a body is
    // large enough to have an inside, which is what this tier is for.
    if (scale >= FINE) {
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      ctx.strokeStyle = 'rgba(255,255,255,0.14)';
      ctx.lineWidth = 0.25;
      for (let i = cb; i < ce; i++) {
        for (let d = 0; d < 5; d++) {
          const a = hash2(i, d + 11) * TAU;
          const rr = Math.sqrt(hash2(i, d + 37)) * 7;
          const bx = c.x[i] + ox + Math.cos(a) * rr;
          const by = c.y[i] + oy + Math.sin(a) * rr;
          const size = 0.5 + hash2(i, d + 53) * 1.5;
          ctx.beginPath();
          ctx.arc(bx, by, size, 0, TAU);
          ctx.fill();
          ctx.stroke();
        }
      }

      // Caustic arcs, struck along the muscle springs and bowed away from
      // them, so the light in the gel follows the structure it passed through.
      ctx.strokeStyle = 'rgba(210, 255, 255, 0.16)';
      ctx.lineWidth = 0.6;
      ctx.beginPath();
      for (let k = sb; k < se; k++) {
        const ia = sp.a[k];
        const ib = sp.b[k];
        const ax = c.x[ia] + ox;
        const ay = c.y[ia] + oy;
        const bx = c.x[ib] + ox;
        const by = c.y[ib] + oy;
        const mx = (ax + bx) * 0.5;
        const my = (ay + by) * 0.5;
        const bow = 2.5 + hash2(k, 3) * 3;
        ctx.moveTo(ax, ay);
        ctx.quadraticCurveTo(mx - (by - ay) * 0.06 - bow, my + (bx - ax) * 0.06, bx, by);
      }
      ctx.stroke();
    }

    // The specular sweep. Angled with the body: the long axis runs from the
    // seed cell to the centroid, which is the closest thing a body has to a
    // direction without asking the physics for one.
    const seed = cr.seedCell[s];
    const axis = Math.atan2(cy - (c.y[seed] + oy), cx - (c.x[seed] + ox));
    if (ctx.ellipse) {
      ctx.fillStyle = 'rgba(255,255,255,0.20)';
      ctx.beginPath();
      ctx.ellipse(cx - r * 0.22, cy - r * 0.3, r * 0.62, r * 0.16, axis - 0.35, 0, TAU);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.13)';
      ctx.beginPath();
      ctx.ellipse(cx + r * 0.28, cy + r * 0.34, r * 0.34, r * 0.09, axis + 0.3, 0, TAU);
      ctx.fill();
    }
    // Steering, as a bright band along the flank being held short. Inside the
    // clip: an arc struck outside the membrane looks like a stray curve in the
    // water rather than like light on the animal, which is what it was before.
    const turn = cr.turn[s];
    if (Math.abs(turn) > 0.05) {
      const side = turn > 0 ? 1 : -1;
      const lit = clamp(Math.abs(turn), 0, 1);
      ctx.strokeStyle = `hsla(${h + 60}, 95%, 88%, ${0.12 + 0.3 * lit})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(cx, cy, r - 1, axis - side * 1.5, axis + side * 0.2, side < 0);
      ctx.stroke();
    }
    ctx.restore();
  },
};
