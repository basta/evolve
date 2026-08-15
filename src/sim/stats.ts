/**
 * Population measurements.
 *
 * Everything here is read-only observation. Nothing in this file feeds back
 * into the simulation -- in particular `meanApproach`, the statistic that
 * answers "are these things actually swimming toward food yet", is computed
 * for the HUD and the headless log and is never visible to a creature.
 */

import { CellType, Stage } from '../config.ts';
import { cellBase, refreshActive, scalarBase, G } from './types.ts';
import type { World } from './types.ts';

export interface Snapshot {
  tick: number;
  pop: number;
  food: number;
  maxGen: number;
  births: number;
  deaths: number;
  immigrants: number;
  meanCells: number;
  meanMuscles: number;
  meanMouths: number;
  meanSensors: number;
  meanEnergy: number;
  meanGen: number;
  /** px per tick moved toward the food each creature can currently see. */
  meanApproach: number;
  /** px per second the average mature creature is actually travelling. */
  meanSpeed: number;
  /** Fraction of the population that can see anything at all. */
  fracSensing: number;
  meanFreq: number;
  meanAmp: number;
  meanPhase: number;
  meanAbsSteer: number;
}

export function snapshot(w: World): Snapshot {
  refreshActive(w);
  const cr = w.cr;
  const c = w.cell;
  const n = w.activeCount;

  let cells = 0;
  let muscles = 0;
  let mouths = 0;
  let sensors = 0;
  let energy = 0;
  let gen = 0;
  let approach = 0;
  let approachN = 0;
  let speed = 0;
  let speedN = 0;
  let sensing = 0;
  let freq = 0;
  let amp = 0;
  let phase = 0;
  let steer = 0;

  for (let a = 0; a < n; a++) {
    const s = w.active[a];
    cells += cr.cellCount[s];
    energy += cr.energy[s];
    gen += cr.gen[s];
    const gb = scalarBase(s);
    freq += w.scalars[gb + G.freq];
    amp += w.scalars[gb + G.amp];
    phase += w.scalars[gb + G.phase];
    steer += Math.abs(w.scalars[gb + G.steer]);

    if (cr.stage[s] === Stage.Mature) {
      speed += cr.speed[s];
      speedN++;
      muscles += cr.nMuscle[s];
      mouths += cr.nMouth[s];
      sensors += cr.nSensor[s];
      if (cr.hasTarget[s]) {
        approach += cr.approach[s];
        approachN++;
        sensing++;
      }
    } else {
      // Still developing: count what it has so far, by type.
      const base = cellBase(s);
      for (let i = base; i < base + cr.cellCount[s]; i++) {
        const t = c.type[i];
        if (t === CellType.Muscle) muscles++;
        else if (t === CellType.Mouth) mouths++;
        else if (t === CellType.Sensor) sensors++;
      }
    }
  }

  const d = n || 1;
  return {
    tick: w.tick,
    pop: n,
    food: w.food.count,
    maxGen: w.maxGen,
    births: w.births,
    deaths: w.deaths,
    immigrants: w.immigrants,
    meanCells: cells / d,
    meanMuscles: muscles / d,
    meanMouths: mouths / d,
    meanSensors: sensors / d,
    meanEnergy: energy / d,
    meanGen: gen / d,
    meanApproach: approachN > 0 ? approach / approachN : 0,
    meanSpeed: speedN > 0 ? (speed / speedN) * w.cfg.tickRate : 0,
    fracSensing: sensing / d,
    meanFreq: freq / d,
    meanAmp: amp / d,
    meanPhase: phase / d,
    meanAbsSteer: steer / d,
  };
}

export function formatSnapshot(s: Snapshot): string {
  const f = (v: number, p = 2) => v.toFixed(p);
  return (
    `t=${String(s.tick).padStart(9)} pop=${String(s.pop).padStart(3)} ` +
    `food=${String(s.food).padStart(3)} gen=${String(s.maxGen).padStart(4)} ` +
    `b/d=${s.births}/${s.deaths} cells=${f(s.meanCells, 1)} ` +
    `musc=${f(s.meanMuscles, 1)} mouth=${f(s.meanMouths, 1)} sens=${f(s.meanSensors, 1)} ` +
    `E=${f(s.meanEnergy, 1)} v=${f(s.meanSpeed, 1)} approach=${f(s.meanApproach, 4)}`
  );
}
