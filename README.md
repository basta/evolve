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
    contact.ts       bodies take up space: overlapping creatures push apart
    food.ts          particles and their counting-sort spatial hash
    sense.ts         nearest-food steering (v0 hack, see below)
    world.ts         the tick: eating, metabolism, death, reproduction
    lab.ts           the hand-built swimmer
    persist.ts       saving and restoring a world, exactly
    layout.ts        the pool inventory a save enumerates
    query.ts         read-only queries (picking) that need no Sim
  render/          canvas 2D, reads the sim's arrays directly, never writes
    camera.ts        pan/zoom; culling and LOD live in the renderer
  worker/          the sim off the main thread, and the render packet
  app/             what the page talks to: a Source, and the run-bundle reader
  ui/              HUD, controls, inspector, timeline — plain DOM
  headless/        single-world runner, worker pool, bench, recorder, archives
```

The world is a set of preallocated typed arrays. Creature slot `s` owns cells
`[s*22, s*22+n)` and springs `[s*88, s*88+m)`; slots come off a free-list stack,
so a death frees a block and a birth reuses one. Nothing in the tick loop
allocates and nothing touches an object graph. The renderer and the inspector
read those same arrays — no scene graph, no mirroring.

`npm test` includes a check that `src/sim` and `src/core` contain no browser
globals, no wall-clock time, no `Math.random`, and nothing that would tie them
to a worker (`postMessage`, `Atomics`, `SharedArrayBuffer`). The simulation runs
*inside* a worker and must not know it.

### Looking at it

The browser view is a camera over a world that no longer has to fit the screen.
Drag to pan, scroll to zoom under the cursor, shift-drag to feed, click a
creature to inspect it; `+`/`-`/`0` zoom in, out and to fit, `[`/`]` change how
bodies are drawn. `?pop=`, `?world=WxH` and `?seed=` size the world, with food
density and rain rate derived rather than set by hand.

Off-screen work is skipped: creatures are culled by centroid and radius, and
food is walked through the simulation's own bucket hash so particles outside the
view are never visited. That saves nothing when the whole world is on screen, so
detail is dropped by zoom instead — springs first, then whole bodies, which
collapse to one dot each batched into a handful of fills. Cells are batched by
*type* across every visible body at all zoom levels, which is free: it took the
default view of a 600-creature world from 2,945 canvas path submissions to
1,602 without changing a pixel.

### Skins

Seven ways of drawing the same world, on a live switch (`skin` row in the
controls, `[` and `]`, or `?skin=`): **wire**, the original cells-and-springs
diagram; **abyss**, bioluminescent, where the body is dark and the light is what
it is doing; **glass**, a transparent gel with the organs suspended in it;
**chitin**, bevelled armour plating; **flesh**, living skin with pigment cells;
**plate**, a 19th-century engraving on paper, each specimen named; and **scan**,
an instrument readout where dashes crawl along each muscle band and every cell
is labelled with what it is and what chemistry it holds. The simulation is
identical whichever is on — a skin never writes, and `?skin=` does not reach the
worker.

A skin is a *reading* of the simulation rather than a texture over it, which is
the only reason it is worth zooming in on. Plate colour and orientation are
`chemA`/`chemB` and `cell.dir`, the chemistry and heading development left in
each cell. Pigment expands on `sin(freq·t + distSeed·phase)`, the same wave that
drives the muscles, so skin flushes in step with the swimming stroke. A muscle
band brightens in proportion to `rest/rest0`, how hard it is pulling this tick.
Bioluminescence dims with `energy` against the genome's own reproduction
threshold, so a starving animal fades. Pupils point at `targetX/targetY`, the
food the creature is actually steering toward, so you can watch one notice
something before it turns. A plate's genus is hashed from its *clade* and its
species from its id, so siblings share a genus and an immigrant founds one.

Every skin draws at every zoom, because a body that is a plated animal at one
zoom and a wire diagram at the next is jarring; what changes across the three
thresholds in `skins/shared.ts` is how much of itself it draws. The top one,
`FINE`, is the close-up proper: shell pitting and specular catches, skin grain
and dermal relief, vacuoles and caustics in a glass body, paper foxing and a
third set of engraving rules, drifting motes and trailing filaments, and the
per-cell readouts on `scan`. It is affordable because at that zoom the view
holds one animal and everything else has been culled before a path is opened —
and the camera's ceiling was raised from 12 to 24 device pixels per world unit
so that you can actually get there. That is a
performance boundary, not a taste one. At the zoomed-out view the whole
population is on screen and culling saves nothing, so each body gets three or
four silhouette strokes, one banded pass over the muscles and one path per organ
kind — measured at 0.9 to 5.2 canvas submissions per body above what the wire
renderer costs, against 30 to 60 when the tier was first written per-cell.
Measured in the browser at 40 creatures with the whole world in frame: 61–81 fps
across all six, against wire's 76. `tests/skins.test.ts` asserts the budget as
submissions per body rather than as a wall-clock number, so it means the same
thing on a machine it was never run on.

The silhouette is one round-capped stroke over the spring graph, which *is* the
union of discs and capsules and composites once, so it works with alpha where a
pile of fills would darken at every crossing. Glass takes the middle back out
again in the colour of the water: translucent layers add, so a stack of them is
densest in the interior, and a body built that way comes out as a solid tinted
blob with a pale edge — the exact opposite of glass.

The simulation itself runs in a worker and is mirrored into a *shadow* `World`
through a render packet, so drawing can never take time from ticking — and a
slow tick (a die-off sends `injectImmigrant` through up to 60 developmental
auditions) is one late packet rather than a dropped frame.

The packet is the one place a skin can fail silently, and did. It carries only
the pools the drawing side reads, and for the wire renderer that was six of
them; a skin also wants the morphogens, the cell headings, the surface flags and
both spring lengths. Without them nothing crashes — you get a body whose muscles
are all at rest, whose plates are all aligned and whose skin has no pigment,
which looks entirely plausible until you put it beside the real thing. So
`packet.test.ts` now renders the live world and the shadow world through every
skin and compares the canvas calls, colours included. Two arrays stayed out of
the packet on purpose: `cell.nbr`/`cell.deg` (63 KB a frame, and the only thing
skins wanted them for — which cells are on the outline — falls out of the
surface springs) and `spring.distSeed` (the mean of its endpoints').

**The timeline under a live world is the same widget a recorded run gets**, over
the last few minutes instead of the whole run: drag the playhead back and the
world goes there and carries on from it (`r` jumps back 30s, `l` returns to the
present). Nothing is recorded frame by frame. The worker keeps a ring of
whole-world checkpoints every 10 simulated seconds (~440 KB each in a default
world, up to 1 GB of them — 6.6 simulated hours; a 300-creature world gets 2)
and *recomputes* the ticks between them, ~35 ms to land anywhere. What you watch
back is the run itself rather than a video of it, which is also why it can
simply carry on being the run when it catches up.

Determinism covers the world but not you, so feeding the water and moving a
slider are recorded alongside the checkpoints and re-applied on the tick they
landed on; a checkpoint carries the slider positions too, because
`loadIntoWorld` restores the pools but cannot swap the config the pools were
shaped from. Doing either *during* a replay forks: the recorded future stops
being what happens, so it is dropped rather than replayed later over a run it no
longer belongs to. `tests/rewind.test.ts` asserts the whole thing by comparing
saved worlds byte for byte, rng counter included — a replay that consumed one
draw too many is not a near miss, it is a different run.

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

**Decomposition is off by default.** The brief has each cell of a dead creature
become food with probability 0.45. That was survivable when it was paired with
`food.energy` 36 — a corpse returned about one meal. Raising food energy to 300
(below) multiplied the payout by 8.3x without anyone re-deriving this, and a
corpse now returns ~2,660 energy, about nine meals, **from a creature that only
died because it hit zero**. Growing a body costs nothing either, so this is one
half of a ledger with no other half. That conservation hole, not the ecology
statistics, is the reason for the default.

The ecological effect is real but smaller than it first looked. Over 1M ticks x
4 seeds at pop 200 in a 2500x1600 world, the outcome is bimodal, so the spread
matters more than the mean:

| decomposition | cells | mouths | speed (median) | clumping | fully sessile |
| --- | --- | --- | --- | --- | --- |
| on (0.45) | 13.2 | 10.6 | 6.9 px/s | 0.82 | 1 of 4 seeds |
| off (0) | 9.9 | 7.5 | 11.0 px/s | 0.92 | 0 of 4 seeds |

That is a shift in the distribution, not a switch, and four seeds against four
is suggestive rather than significant. Turning it off does not abolish the
mouth-heavy body either — one seed still reached 17.5 mouths, drifting at
3 px/s rather than stopped.

Three things that look like fixes and are not:

- **Shrinking it** to 0.053, so a corpse is worth one meal, moves the corpse
  share of food only from 30% to 21%. The pool refills to `food.cap` regardless,
  so the constant mostly changes how much decomposition gets *refused*.
- **Scattering** corpse food to random positions changes nothing, so it is not
  locality.
- **Cutting `food.cap`** to a quarter is decisively worse: 4 of 4 seeds sessile
  at 0.6 px/s with the tightest clumping measured (0.36), because a smaller pool
  makes each corpse pulse a larger share of it — the corpse share of all food
  rises to 66%.

Honest caveat: none of this improves *steering*. `approach/speed` is ~3.5%
either way, so creatures without decomposition are faster, not better aimed.

The mechanic is still there, on `--decompose` and on a slider in the browser, so
the comparison is one command or one drag away.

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

### Looking at a finished run

```
npm run evolve -- --worlds 4 --ticks 1e6 --pop 300 --record runs
npm run dev          # then open /?run=/runs/w0
```

A bundle is the stat series for the whole run plus N full world snapshots. The
timeline spans the run; drop the playhead on it and that world loads and carries
on simulating from there. Behind the graph is a shaded *change band* — the mean
absolute z-scored first difference across the selected series — which is where
to look for the ticks something was happening in a run too long to watch.

It is worth being clear that this is not a fitness signal and not a recording.
It is not a fitness signal because nothing in `src/sim` can see it; like
`meanSpeed` and `meanApproach` it is a measurement *of* the population, and it
exists to help a human navigate.

It is not a recording because storing one would not fit. A million ticks is
16,667 simulated seconds — 4.6 hours of motion at 60Hz. Measured, at 300
creatures:

| what is stored | every tick | every 4 | every 60 | every 1000 |
| --- | --- | --- | --- | --- |
| full world state | 1.41 TB | — | — | — |
| cell positions, f32 | 45 GB | 11.3 GB | 751 MB | 45 MB |
| cell positions, i16 + delta | 17 GB | 4.2 GB | 282 MB | 17 MB |

CPU is not the obstacle — copying 45 KB of positions per tick is ~4 µs against a
~970 µs tick. Storage is, and the last column is the trap: 45 MB is affordable
but puts frames 16.7 simulated seconds apart, which is a slideshow.

So frames are regenerated rather than stored. The RNG is counter-based, its
counter is part of a save, and development consumes no randomness — so a world
restored from a checkpoint replays the run bit for bit, and `tests/archive.test.ts`
holds that to account by seeking to a recorded tick and demanding every one of
the 18 measurements match. A snapshot is 1.42 MB at 300 creatures, 0.57 MB
gzipped, and takes 2 ms to write.

The cost of that choice is seek latency, and it is what should decide how large
a run you record:

| population | ticks/s | 200 MB buys | spacing over 1M ticks | worst-case seek |
| --- | --- | --- | --- | --- |
| 300 | 1032 | ~350 checkpoints | ~2,900 ticks | ~2.8 s |
| 600 | 490 | ~170 | ~5,900 | ~12 s |
| 1200 | 196 | ~90 | ~11,000 | ~57 s |
| 2000 | 130 | ~55 | ~18,000 | ~140 s |

Big worlds are for looking at; worlds you intend to *scrub* want pop <= 600.

`meanSpeed` and `meanApproach` are **measurements of** the population. Nothing
in the simulation reads them; there is no fitness function for them to be.

---

## Out of scope for v0 (designed for, not built)

Predation (a spike cell type), grown sensor→muscle wiring produced by the same
developmental process instead of the global steering hack in `sense.ts`, sexual
reproduction, and a phylogeny view. The cell-type enum, the per-spring `side`
slot, and the genome layout all leave room without a data-layout change.
