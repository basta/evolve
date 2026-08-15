# GERMLINE

Evolutionary soft-body life. Bodies are not encoded — each genome is a small
neural network (a gene regulatory network) that runs identically inside every
cell during a developmental growth phase, starting from a single seed cell. A
body is whatever fixed point that recursive program reaches.

**There is no fitness function anywhere.** Only physics, energy, and death.

```bash
npm install
npm run dev          # browser sim at http://localhost:5173
npm run dev          # then open /?lab for the hand-built swimmer alone
npm test             # unit tests, including the drag-model regression
npm run bench        # throughput at 90 / 300 / 600 creatures
npm run evolve -- --worlds 8 --ticks 2e6 --pop 300
```

---

## What actually happens

Mean population speed climbs on its own, with nothing selecting for it. Six
seeds at the shipped defaults, 1,000,000 ticks each, mean speed of mature
creatures in px/s:

| seed | 100k | 200k | 300k | 400k | 500k | 600k | 700k | 800k | 900k |  1M | muscles | gen |
| ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | --- | ------- | --- |
| 1    | 0.3  | 0.2  | 1.0  | 0.1  | 0.0  | 1.0  | 0.3  | 1.9  | 4.9  | 6.5 | 1.7     | 707 |
| 2    | 1.7  | 1.0  | 0.1  | 6.6  | 6.0  | 5.3  | 7.3  | 5.4  | 5.6  | 5.7 | 2.5     | 967 |
| 3    | 0.1  | 0.3  | 4.6  | 2.4  | 2.5  | 4.8  | 7.5  | 4.7  | 4.7  | 4.5 | 4.3     | 888 |
| 4    | 1.3  | 2.5  | 3.6  | 0.6  | 2.4  | 5.6  | 3.5  | 6.7  | 7.3  | 7.1 | 1.6     | 695 |
| 5    | 0.2  | 0.5  | 3.7  | 2.7  | 6.5  | 4.4  | 3.6  | 6.3  | 6.1  | 6.0 | 3.6     | 666 |
| 6    | 0.4  | 4.2  | 3.8  | 1.3  | 3.1  | 2.4  | 0.4  | 0.2  | 0.6  | 5.1 | 6.4     | 908 |

**Mean across seeds: 0.66 → 5.81 px/s. Six of six ended faster than they
started; six of six peaked above 3 px/s.** Populations start as random flailers
that barely translate and end up as swimmers, through ~700–970 generations of
nothing but eating, starving and dividing.

Read the rows, not just the ends: seed 1 sits near zero for half a million ticks
before taking off, seed 6 peaks at 4.2 and crashes to 0.2 before recovering.
Lineages that have found a gait get displaced by ones that have not, and the
population re-finds it. Judged on a 300k-tick window you would often conclude
the opposite of what a million ticks shows — which is exactly what the headless
mode is for.

Tilt the economy leaner (supply at ~1.0× metabolic demand instead of 1.4×) and
the same code converges on the opposite answer: large sessile blobs covered in
mouths, zero muscle cells, mean speed 0.0 px/s, that burn almost nothing and
wait for food to land on them. That is not a failure mode, it is the other
stable way to be alive here. Which one a world finds is decided entirely by the
economics you set up, and the food slider moves it across that line live.

**What did *not* emerge: reliable food-directed steering.** Speed rises
robustly; the approach-to-food statistic wanders either side of zero and sensor
cells stay rare. That is consistent with `sense.ts` being the acknowledged v0
hack — a global "find the nearest food, bias the muscles" rule with a single
evolved gain, bolted onto bodies rather than grown by them. Creatures reliably
evolve to move. They do not reliably evolve to aim. Growing sensor→muscle wiring
through the same developmental process that grows the body is the designed-for
next step, and on this evidence it is the one that matters.

---

## How it is put together

```
src/
  config.ts        every tunable in the project, in one object
  core/            rng (counter-based), sine LUT, toroidal math
  sim/             the simulation. No DOM, no wall clock, no Math.random.
    genome.ts        238-float MLP: 8 -> 12 (tanh) -> 10, plus 7 scalar genes
    develop.ts       one growth step: the GRN runs in every unfrozen cell
    body.ts          allocation and wiring; the only code that changes topology
    physics.ts       Verlet + Jacobi solver + muscle waves + anisotropic drag
    food.ts          particles and their counting-sort spatial hash
    sense.ts         nearest-food steering (v0 hack, see below)
    world.ts         the tick: eating, metabolism, death, reproduction
    lab.ts           the hand-built swimmer
  render/          canvas 2D, reads the sim's arrays directly, never writes
  ui/              HUD, controls, inspector — plain DOM
  headless/        single-world runner, worker pool, bench, trajectory recorder
```

The world is a set of preallocated typed arrays. Creature slot `s` owns cells
`[s*22, s*22+n)` and springs `[s*88, s*88+m)`; slots come off a free-list stack,
so a death frees a block and a birth reuses one. Nothing in the tick loop
allocates and nothing touches an object graph. The renderer and the inspector
read those same arrays — no scene graph, no mirroring.

`npm test` includes a check that `src/sim` and `src/core` contain no browser
globals, no wall-clock time, and no `Math.random`.

### Determinism

Randomness is a pure hash of `(seed, stream, counter)` rather than a mutating
state word, so a run replays exactly from its seed and results do not depend on
execution order. Development itself uses no randomness at all: a genome always
builds the same body, which is what makes a body plan heritable.

### Built for a later port

Three choices cost nothing now and make a Rust/wasm or `wgpu` port a mechanical
exercise rather than a rewrite: the spring solver is **Jacobi** (all corrections
computed from one state, applied together) and cells **gather** their
corrections from a fixed-degree adjacency table rather than springs scattering
into cells; cells have a hard **degree cap of 8**, so a gather needs no atomics;
and the RNG is **counter-based**. Physics sits behind a one-method `Engine`
interface with a single CPU implementation — a seam, not a stub.

`npm run record` writes a golden trajectory that such a port would have to
reproduce. It also guards against physics drift from "harmless" refactors today.

---

## Performance

Measured on this machine, single-threaded (`npm run bench`):

| creatures | cells | ticks/s | × realtime |
| --------- | ----- | ------- | ---------- |
| 90        | 1630  | 4733    | 79×        |
| 300       | 5632  | 1032    | 17×        |
| 600       | 11278 | 490     | 8×         |

`npm run evolve --worlds N` runs N independent worlds, one per thread, sharing
nothing and synchronising never, so throughput scales close to linearly with
cores — four worlds of 90 creatures measured 5811 ticks/s aggregate.

Honest note on the target: the design aim was ≥2000 ticks/s at 300 creatures
single-threaded, and this reaches 1032. That is 17× realtime — comfortable for
the stated workload of a handful of worlds and a few million ticks, and roughly
6000 ticks/s aggregate across four worker threads — but a large sweep would want
the Rust port the layout is already prepared for.

Two things dominated profiling and were fixed rather than tolerated: the
nearest-food scan walked whole squares instead of ring perimeters, and eating
ran one spatial query *per mouth* (so the cost landed hardest on starving
animals). Together those were ~58% of runtime.

---

## Deviations from the brief

Each of these was measured, not assumed.

**Steering is curvature, not amplitude.** The brief steers by biasing muscle
amplitude left vs right (`steerMod = 1 + clamp(turn·side)`). Measured on the lab
swimmer, that turns a body at ~4°/s with no consistent sign while changing its
speed threefold — a throttle, not a rudder. Steering now adds a static bend to
muscle rest lengths on the turning side (one flank held short, the other long),
which gives a clean monotonic ±13°/s for about a 20% speed cost.

**Drag acts on the body outline, not every spring.** Summing perpendicular drag
over all the springs of a triangulated body points in every direction at once
and degenerates into ordinary isotropic damping, which propels nothing. Springs
are classified at maturity into surface (a triangle on one side or none) and
buried (triangles on both); only surface springs meet the water. With this, the
hand-built swimmer travels 227px in 900 ticks (95% of it in a straight line);
with isotropic drag at the identical gait it travels 0.2px while still
wriggling through a 20px path.

**Muscle rest length is proportional, not absolute.** The brief writes
`rest = SPACING · (1 + amp·…)`. Diagonal struts are naturally ~1.4× spacing, and
driving their rest length to `SPACING` crushes every body regardless of genome.
`rest = rest0 · (1 + amp·…)` is identical for ordinary body springs.

**Jacobi solver, stiffness 1.0, 2 passes.** The brief's 0.42 was for
Gauss-Seidel. Jacobi with per-cell mass splitting needs 1.0 to hold a body's
shape (~3% mean strain under load). A third pass buys almost nothing (max strain
0.131 vs 0.109) and costs ~20% of the tick.

**A digestion period (`digestTicks`).** Without it, eating is per-mouth
per-tick, and the runaway winner is a 20-cell blob that is almost entirely
mouths: mouth cells cost a quarter of what muscle cells cost, so buying
catch-area always beat buying movement and every sustained population collapsed
onto the same motionless strategy with zero sensors. A gut makes extra mouths
diminishing returns — they widen *where* you can catch food, not how fast you
process it — so going and finding more becomes the only way to scale.

**A satiation ceiling.** A creature stops eating above 2× its reproduction
threshold. Without it, a creature ready to breed while the population sits at
its cap simply keeps eating: observed mean energy reached 42,000 against a
threshold of 150. Starvation stopped applying to anyone established, energy
stopped being a currency, and the food they hoovered up was denied to the
creatures that needed it. A full animal leaving the food where it is fixes all
three.

**A settle phase after growth.** Bodies used to mature the instant the last cell
appeared, freezing rest lengths in whatever strained pose the last division left
— then spent their whole lives holding it. They now go limp for 45 ticks and
freeze the shape they relax into.

**Food defaults.** The brief's 3.5/s at cap 400 puts an average creature exactly
at break-even in the default world: nobody ever banks enough to reproduce, the
population sits on its floor, and immigrants outnumber descendants 6:1. Standing
density (the cap) decides whether food can be *found*; the rain rate decides
whether it runs out. Both are exposed, the slider ranges 0–80/s, and headless
scales the rate to `--pop` unless you pass `--food`.

**`steer` can be negative.** Which way to turn for a given cross-product sign is
not obvious a priori, so lineages discover the polarity instead of being handed
it.

---

## Headless

```
npm run evolve -- [options]

  --worlds N     independent worlds, one per worker thread   (default 1)
  --ticks N      ticks per world                             (default 1e6)
  --pop N        population cap                              (default 300)
  --floor N      population floor for immigration            (default 10)
  --food N       particles per second      (default: scaled to --pop)
  --foodcap N    maximum food in the water  (default: 6 per creature)
  --mut N        mutation rate multiplier                    (default 1)
  --world WxH    world size in px                            (default 3000x2000)
  --seed N       base seed; world k uses seed+k              (default 1)
  --every N      ticks between stat rows                     (default 1000)
  --out FILE     append JSONL as well as printing
  --quiet        JSONL only
```

One row per world per `--every` ticks, with population, food, generations,
births/deaths, mean body composition, mean speed, and mean approach-to-food.

`meanSpeed` and `meanApproach` are **measurements of** the population. Nothing
in the simulation reads them; there is no fitness function for them to be.

---

## Out of scope for v0 (designed for, not built)

Predation (a spike cell type), grown sensor→muscle wiring produced by the same
developmental process instead of the global steering hack in `sense.ts`, sexual
reproduction, and a phylogeny view. The cell-type enum, the per-spring `side`
slot, and the genome layout all leave room without a data-layout change.
