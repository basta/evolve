/**
 * Canvas 2D renderer.
 *
 * Reads the simulation's typed arrays directly -- there is no scene graph and
 * nothing is mirrored into objects for drawing. The renderer is a pure observer:
 * it never writes to the world, and the simulation runs identically without it.
 *
 * Colour carries two independent channels: cell fill is *type* (what an organ
 * does) and the springs and glow are *lineage hue* (who it is related to), so
 * clades read as colour families and body plans read as arrangements.
 */

import { CellType, Stage } from '../config.ts';
import { cellBase, refreshActive, springBase } from '../sim/types.ts';
import type { World } from '../sim/types.ts';

export const TYPE_COLORS = ['#9fb3c8', '#f2789f', '#ffb454', '#56d8e0'] as const;

export interface View {
  scale: number;
  offsetX: number;
  offsetY: number;
}

/** Fit the whole world into the canvas, letterboxed, preserving aspect. */
export function fitView(w: World, canvasW: number, canvasH: number): View {
  const scale = Math.min(canvasW / w.cfg.world.width, canvasH / w.cfg.world.height);
  return {
    scale,
    offsetX: (canvasW - w.cfg.world.width * scale) / 2,
    offsetY: (canvasH - w.cfg.world.height * scale) / 2,
  };
}

export function screenToWorld(v: View, sx: number, sy: number): [number, number] {
  return [(sx - v.offsetX) / v.scale, (sy - v.offsetY) / v.scale];
}

export function render(
  ctx: CanvasRenderingContext2D,
  w: World,
  v: View,
  selected: number,
  canvasW: number,
  canvasH: number,
): void {
  ctx.fillStyle = '#05080f';
  ctx.fillRect(0, 0, canvasW, canvasH);

  ctx.save();
  ctx.translate(v.offsetX, v.offsetY);
  ctx.scale(v.scale, v.scale);

  // The water itself, so the wrap boundary is legible.
  ctx.fillStyle = '#0a1220';
  ctx.fillRect(0, 0, w.cfg.world.width, w.cfg.world.height);

  drawFood(ctx, w);

  refreshActive(w);
  for (let a = 0; a < w.activeCount; a++) drawCreature(ctx, w, w.active[a]);
  if (selected >= 0 && w.cr.alive[selected]) drawSelection(ctx, w, selected);

  ctx.restore();
}

function drawFood(ctx: CanvasRenderingContext2D, w: World): void {
  const f = w.food;
  ctx.fillStyle = '#2f6b53';
  ctx.beginPath();
  for (let i = 0; i < f.alive.length; i++) {
    if (!f.alive[i]) continue;
    const x = f.x[i];
    const y = f.y[i];
    ctx.moveTo(x + 1.7, y);
    ctx.arc(x, y, 1.7, 0, Math.PI * 2);
  }
  ctx.fill();
}

function drawCreature(ctx: CanvasRenderingContext2D, w: World, s: number): void {
  const cr = w.cr;
  const c = w.cell;
  const sp = w.spring;
  const hue = cr.hue[s];
  const developing = cr.stage[s] !== Stage.Mature;

  const sb = springBase(s);
  const se = sb + cr.springCount[s];
  const base = cellBase(s);
  const end = base + cr.cellCount[s];

  // Springs: the lineage-coloured skeleton. Muscle springs are brighter, so a
  // creature's gait is visible as a wave travelling along its body.
  ctx.lineCap = 'round';
  if (developing) {
    // A body still unfolding is drawn faint and dashed -- you can watch cells
    // arrive and get pushed out to full spacing.
    ctx.setLineDash([2, 3]);
    ctx.strokeStyle = `hsla(${hue}, 45%, 62%, 0.35)`;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let k = sb; k < se; k++) {
      ctx.moveTo(c.x[sp.a[k]], c.y[sp.a[k]]);
      ctx.lineTo(c.x[sp.b[k]], c.y[sp.b[k]]);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    ctx.strokeStyle = `hsla(${hue}, 40%, 45%, 0.5)`;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let k = sb; k < se; k++) {
      if (sp.muscle[k]) continue;
      ctx.moveTo(c.x[sp.a[k]], c.y[sp.a[k]]);
      ctx.lineTo(c.x[sp.b[k]], c.y[sp.b[k]]);
    }
    ctx.stroke();

    ctx.strokeStyle = `hsla(${hue}, 70%, 62%, 0.85)`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let k = sb; k < se; k++) {
      if (!sp.muscle[k]) continue;
      ctx.moveTo(c.x[sp.a[k]], c.y[sp.a[k]]);
      ctx.lineTo(c.x[sp.b[k]], c.y[sp.b[k]]);
    }
    ctx.stroke();
  }

  const alpha = developing ? 0.55 : 1;
  ctx.globalAlpha = alpha;
  for (let t = 0; t < TYPE_COLORS.length; t++) {
    let any = false;
    ctx.beginPath();
    for (let i = base; i < end; i++) {
      if (c.type[i] !== t) continue;
      any = true;
      const r = t === CellType.Structure ? 2.6 : 3.1;
      ctx.moveTo(c.x[i] + r, c.y[i]);
      ctx.arc(c.x[i], c.y[i], r, 0, Math.PI * 2);
    }
    if (any) {
      ctx.fillStyle = TYPE_COLORS[t];
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

function drawSelection(ctx: CanvasRenderingContext2D, w: World, s: number): void {
  const cr = w.cr;
  const c = w.cell;
  const base = cellBase(s);
  const end = base + cr.cellCount[s];
  let r = 12;
  for (let i = base; i < end; i++) {
    const d = Math.hypot(c.x[i] - cr.cx[s], c.y[i] - cr.cy[s]);
    if (d > r) r = d;
  }
  ctx.strokeStyle = '#e8f1ff';
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 4]);
  ctx.beginPath();
  ctx.arc(cr.cx[s], cr.cy[s], r + 7, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);

  // Show what it is steering toward, if anything.
  if (cr.hasTarget[s]) {
    ctx.strokeStyle = 'rgba(232, 241, 255, 0.25)';
    ctx.beginPath();
    ctx.moveTo(cr.cx[s], cr.cy[s]);
    ctx.lineTo(cr.targetX[s], cr.targetY[s]);
    ctx.stroke();
  }
}
