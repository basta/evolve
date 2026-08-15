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

/**
 * Dirs that have to load in a plain `node` process, with no bundler and no
 * loader hook. Node strips types rather than compiling them, so anything that
 * needs code *generated* for it will not load -- and the pool's worker threads
 * hit exactly that path.
 */
const NODE_DIRS = ['src/sim', 'src/core', 'src/headless', 'src/gpu'];

/** Constructor parameter properties: `constructor(private readonly x: T)`. */
const PARAM_PROPERTY = /constructor\s*\([^)]*\b(private|public|protected|readonly)\s/s;

describe('erasable typescript', () => {
  it('uses no syntax that node cannot simply strip', () => {
    const problems: string[] = [];
    for (const file of NODE_DIRS.flatMap(sourceFiles)) {
      const text = readFileSync(file, 'utf8');
      if (PARAM_PROPERTY.test(text)) {
        problems.push(
          `${file}: constructor parameter property. Assign the field in the body ` +
            `instead -- parameter properties cannot be erased, so this file will ` +
            `not load under node's type stripping, which is how pool.ts's workers ` +
            `load it.`,
        );
      }
      // enum and namespace need generated code too; `as const` and plain
      // objects are the substitutes this project already uses.
      for (const [pattern, why] of [
        [/^\s*(export\s+)?enum\s/m, 'use an `as const` object instead of `enum`'],
        [/^\s*(export\s+)?namespace\s/m, 'use a module instead of `namespace`'],
      ] as [RegExp, string][]) {
        if (pattern.test(text)) problems.push(`${file}: ${why}`);
      }
    }
    expect(problems.join('\n')).toBe('');
  });
});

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
