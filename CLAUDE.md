Well w# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev                       # http://localhost:5173 -- bare / is the setup screen, /?lab the hand-built swimmer scene
npm test                          # full suite (~20s)
npx vitest run tests/swim.test.ts # one file
npx vitest run -t "anisotropic"   # one test by name
npm run typecheck                 # tsc --noEmit
npm run build                     # typecheck + vite build
npm run bench                     # ticks/s at 90 / 300 / 600 creatures
npm run record                    # regenerate tests/fixtures/trajectory.json (see Oracle below)
npm run evolve -- --worlds 8 --ticks 2e6 --pop 300   # headless; see src/headless/args.ts USAGE
npm run evolve -- --gpu --pop 5000 --ticks 1e7 --every 25000   # the same, on the device
npm run gpubench                  # ticks/s, CPU against GPU; --stages for per-dispatch timings
npm run gpucompare                # is the GPU engine the same biology? (see below)
```

## What this is

An artificial-life sim in which **bodies are not encoded directly**. A genome is a
238-float MLP (8 → 12 tanh → 10) plus 7 scalar genes; that same network runs
inside every cell during a developmental growth phase starting from one seed
cell, and a body is whatever fixed point it reaches.

**There is no fitness function anywhere, and adding one would defeat the
project.** Only physics, energy and death select. `meanSpeed` and `meanApproach`
in `stats.ts` are measurements *of* the population — nothing in the simulation
may read them. Likewise there is no "is this body valid?" check: development is
constructed so it can only produce connected bodies. Fix invalidity at the
construction site, never with a post-hoc filter.

## Architecture

```
src/config.ts   every tunable in one object; defaultConfig() / configWith(overrides)
src/core/       rng (counter-based), sine LUT, toroidal math
src/sim/        the simulation — no DOM, no wall clock, no Math.random
src/render/     canvas 2D; reads the sim's arrays directly, never writes
src/ui/         HUD, controls, inspector, setup screen — plain DOM
src/app/        the world page, its Source, and params.ts: the query string, which
                spells every knob like the headless flag of the same name
src/gpu/        the WGSL port: the whole tick on the device (see below)
src/headless/   single-world runner, worker pool, bench, trajectory recorder
```

**SoA typed-array pools.** The world (`src/sim/types.ts`) is preallocated typed
arrays. Creature slot `s` owns cells `[s*MAX_CELLS, …)` and springs
`[s*SPRING_STRIDE, …)`; slots come off a free-list stack. Nothing in the tick
loop allocates or touches an object graph. `src/sim/body.ts` is the **only** code
permitted to change topology (`addCell`, `addSpring`, `allocCreature`,
`freeCreature`, `mature`); everything else reads.

**Tick order** (`Sim.tick` in `world.ts`): engine.step → buildFoodHash → rainFood
→ grow → senseAll → eatAndBurn → reproduce → topUpPopulation. `CpuEngine.step`
owns the clock (`w.tick++`) because tick is the phase argument of every muscle —
exactly one place may advance it.

**Physics** (`physics.ts`): Verlet integrate → updateMuscles → N × (springPass +
gatherPass) → dragPass → wrapBodies. The solver is **Jacobi**, not Gauss-Seidel:
springs deposit per-slot corrections and cells *gather* them from a fixed-degree
(8) adjacency table. That plus the counter-based RNG is what makes this portable
to wasm/`wgpu` without atomics; keep it that way. Physics sits behind the
one-method `Engine` interface in `engine.ts` — that is the port seam.

**Anisotropic drag applies to surface springs only.** Springs are classified at
maturity into surface (a triangle on one side or none) and buried. Summing
perpendicular drag over *all* springs of a triangulated body degenerates into
isotropic damping and propels nothing (measured: 227px travelled vs 0.2px). This
is the single most fragile mechanism in the codebase — `tests/swim.test.ts` and
the `?lab` scene exist to guard it.

**There is a second engine, and it is not a drop-in.** `src/gpu/` runs the whole
tick in WGSL and keeps the world on the device; `?gpu` in the browser and
`--gpu` headless. It is 3× faster at 300 creatures and 29× at 5,000, because
its rate is nearly flat in population where the CPU's is linear. What it gives
up is **determinism**: bucket insertion, the food claim and free-list pops all
resolve in hardware scheduling order, so it cannot replay itself, cannot pass
`tests/oracle.test.ts`, and reports `canSeek: false` so the page hides the
playhead rather than reconstructing a past that never happened. It is validated
statistically instead — `npm run gpucompare` scores each statistic in units of
the across-CPU-seed spread, and **four seeds is the floor** (at two, the
denominator is noise and a fine engine reads as 7 sigmas out). Changes to sim
behaviour must land in both engines or in neither; each kernel's doc comment
names the CPU behaviour it mirrors and where it deliberately does not. Backticks inside those WGSL doc comments
terminate the enclosing TS template literal — use `///` prose without them.

**Development is deterministic** — `growthStep` takes no RNG. A genome always
builds the same body; that is what makes a body plan heritable. Randomness lives
only in mutation, food rain and immigration, and is a pure hash of
`(seed, stream, counter)`, so runs replay exactly and results do not depend on
execution order.

## Rules the tests enforce

- `tests/purity.test.ts` scans `src/sim` and `src/core` for `Math.random`,
  `Date.now`, `performance.now`, `window`, `document`, `requestAnimationFrame`,
  `canvas`, and for imports from `../render/` or `../ui/`. The sim must run in a
  worker and eventually in Rust.
- `tests/oracle.test.ts` replays a recorded golden trajectory. A failure means
  the simulation's behaviour changed — regenerate with `npm run record` only when
  you *meant* to change it, never to make the test go green.
- `tests/world.test.ts` audits every pool for leaks across 25k ticks of churn.

## Working on this

- Tunables belong in `config.ts`, not inline. Several defaults deliberately
  deviate from the original brief (stiffness 1.0 for Jacobi, curvature steering
  rather than amplitude, `digestTicks`, satiation ceiling, food rate). Each
  carries the measurement that justified it in a comment — README "Deviations
  from the brief" has the long form. Don't revert one to the brief's value
  without re-measuring.
- A tunable worth reaching from outside `config.ts` goes in `src/app/params.ts`:
  one entry there is a query key, a control on the setup screen and the value the
  page builds, all from the same `read`/`apply` pair. The key must be spelled like
  the headless flag that does the same thing — `tests/params.test.ts` asserts the
  flag exists in `args.ts`'s `USAGE`, because the setup screen prints an
  `npm run evolve` line by copying those words across.
- Evaluate behavioural changes over **≥1M ticks across several seeds**.
  Trajectories are noisy and non-monotonic; a 300k-tick window routinely shows
  the opposite of what a million ticks shows. `npm run evolve --worlds N` runs
  independent worlds one per thread for exactly this.
- The ecology is bistable — motile swimmers vs. sessile mouth-covered blobs —
  and which one a world finds is decided by food economics. A "regression" to
  zero speed is usually the other attractor, not a bug.
- TypeScript is configured with `isolatedModules`/`verbatimModuleSyntax`: use
  `as const` objects instead of `const enum`, and `import type` for types.
- `src/headless/entry.ts`'s `isEntry()` guards CLI side effects; importing a
  headless module must not start a run.

## Out of scope for v0 (designed for, not built)

Predation (spike cell type), grown sensor→muscle wiring replacing the global
steering hack in `sense.ts`, sexual reproduction, phylogeny view. The cell-type
enum, per-spring `side` slot and genome layout leave room without a data-layout
change. Note the honest negative result in the README: speed evolves reliably,
food-directed steering does not — grown wiring is the next thing that matters.
