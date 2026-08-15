/**
 * The simulation must not know a browser exists.
 *
 * Everything under src/sim and src/core has to run headless, in a worker, and
 * eventually inside a Rust or wasm port. A stray `window`, `performance.now()`
 * or `Math.random()` would break all three -- and `Math.random` in particular
 * would silently destroy reproducibility, which is the property the whole
 * headless tuning workflow rests on.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SIM_DIRS = ['src/sim', 'src/core'];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (name.endsWith('.ts')) out.push(path);
  }
  return out;
}

const BANNED: [RegExp, string][] = [
  [/\bMath\.random\b/, 'Math.random breaks reproducibility; use the counter-based Rng'],
  [/\bDate\.now\b/, 'wall-clock time has no place in a fixed-timestep simulation'],
  [/\bperformance\.now\b/, 'wall-clock time has no place in a fixed-timestep simulation'],
  [/\bwindow\b/, 'the simulation must run headless'],
  [/\bdocument\b/, 'the simulation must run headless'],
  [/\brequestAnimationFrame\b/, 'the simulation must run render-independent'],
  [/\bcanvas\b/i, 'rendering belongs in src/render'],
  // The simulation runs *inside* a worker; it must not know it is in one. If
  // the pools ever became SharedArrayBuffer-backed, or a tick started posting
  // messages, the same code would stop being portable to a Rust or wasm port --
  // and `createWorld` would quietly become allocator-aware.
  [/\bSharedArrayBuffer\b/, 'the pools must stay plain typed arrays'],
  [/\bAtomics\b/, 'the Jacobi solver is designed to need no atomics'],
  [/\bpostMessage\b/, 'the worker boundary lives in src/worker'],
  [/\bself\b/, 'the worker boundary lives in src/worker'],
  [/\bnew Worker\b/, 'the worker boundary lives in src/worker'],
];

describe('simulation purity', () => {
  const files = SIM_DIRS.flatMap(sourceFiles);

  it('finds the simulation sources', () => {
    expect(files.length).toBeGreaterThan(8);
  });

  it('contains no browser globals, wall-clock time, or unseeded randomness', () => {
    const problems: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Comments explain these rules; they are allowed to name them.
        const stripped = line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '');
        for (const [pattern, why] of BANNED) {
          if (pattern.test(stripped)) problems.push(`${file}:${i + 1} ${why}\n    ${line.trim()}`);
        }
      }
    }
    expect(problems.join('\n')).toBe('');
  });

  it('imports nothing from the renderer or the UI', () => {
    const problems: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      if (/from '\.\.\/(render|ui)\//.test(text)) problems.push(file);
    }
    expect(problems).toEqual([]);
  });
});
