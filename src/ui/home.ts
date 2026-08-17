/**
 * The setup screen: what you get at `/` before you have asked for anything.
 *
 * It exists because the interesting knobs were reachable from the command line
 * and nowhere else. `npm run evolve -- --repel 0` was one word; the same world
 * in the browser meant editing `config.ts`, which is both slower and worse --
 * an edited default changes the oracle fixture, the tests and every other page,
 * where a query string changes exactly the world you asked for and nothing
 * else.
 *
 * So this screen writes a URL and does nothing else. Every control is a
 * documented headless flag under the same name (`src/app/params.ts`), the URL
 * it builds is shown while you build it, and the equivalent `npm run evolve`
 * line is shown next to it -- because the browser is where you *notice*
 * something and a million ticks across several seeds is the only place you can
 * establish it. Handing a world you set up here to the headless runner is a
 * copied line, not a translation.
 *
 * Nothing on this screen is a fitness function. The costs are what living
 * charges you; they do not score anyone for paying it.
 */

import { defaultConfig } from '../config.ts';
import type { Config } from '../config.ts';
import { GROUPS, SIZE_KEY, configFromParams } from '../app/params.ts';
import type { Field } from '../app/params.ts';

type Mode = 'new' | 'lab' | 'run';

/** Where `npm run evolve -- --record` puts bundles, and what the dev server
 *  serves them from untouched. */
const DEFAULT_RUN = '/runs/w0';

/** The moves a preset is allowed to make. */
interface Setup {
  set(key: string, v: number): void;
  reset(): void;
  setGpu(on: boolean): void;
  setSize(width: number, height: number): void;
  /** What a field would run at right now if nobody had overruled it. */
  derived(key: string): number;
}

interface Preset {
  name: string;
  hint: string;
  apply(s: Setup): void;
}

/**
 * Starting points worth one click, each of them a comparison the README makes.
 *
 * They set values you could set by hand. The point is that the settings that
 * decide this simulation's outcome are not guessable from the sliders, and two
 * of these are the difference between its two stable answers.
 */
const PRESETS: Preset[] = [
  {
    name: 'defaults',
    hint: 'The shipped world: 90 creatures, supply at 1.4x metabolic demand, contact on. Six seeds at these settings went from 0.66 to 5.81 px/s mean speed over a million ticks, with nothing selecting for speed.',
    apply: (s) => s.reset(),
  },
  {
    name: 'no contact',
    hint: 'Bodies pass through each other, as they did before contact existed. Crowding stops being a cost, so any number of animals can sit on one patch of food.',
    apply: (s) => {
      s.reset();
      s.set('repel', 0);
    },
  },
  {
    name: 'lean supply',
    hint: 'Food at bare metabolic demand instead of 1.4x. Measured across seeds this is where populations stop swimming and become sessile mouth-covered blobs -- the other stable way to be alive here, not a failure mode.',
    apply: (s) => {
      s.reset();
      s.set('food', s.derived('food') / 1.4);
    },
  },
  {
    name: 'cheap motion',
    hint: 'A muscle costs what a plain cell costs. Motion is normally four times the price of sitting still, which is most of why swimmers are rare and mouths are common.',
    apply: (s) => {
      s.reset();
      s.set('musclecost', 0);
    },
  },
  {
    name: 'crowd (gpu)',
    hint: '5,000 creatures on the graphics card. A core manages ~83 ticks/s at that population and the device ~2,400, because the device rate is nearly flat in population where a core is linear in it.',
    apply: (s) => {
      s.reset();
      s.setGpu(true);
      s.setSize(6000, 4000);
      s.set('pop', 5000);
    },
  },
];

export function mountHome(root: HTMLElement): void {
  /** Only the fields somebody actually moved. Everything else stays out of the
   *  URL, so a link records what was *asked for* rather than restating the
   *  defaults -- and a default that changes later reaches old links. */
  const touched = new Map<string, number>();
  let mode: Mode = 'new';
  let gpu = false;
  let runPath = DEFAULT_RUN;
  let size: { width: number; height: number } | null = null;

  function params(): URLSearchParams {
    const p = new URLSearchParams();
    if (mode === 'lab') {
      p.set('lab', '');
      return p;
    }
    if (mode === 'run') {
      p.set('run', runPath.trim() || DEFAULT_RUN);
      return p;
    }
    if (gpu) p.set('gpu', '');
    if (size) p.set(SIZE_KEY, `${size.width}x${size.height}`);
    // The seed goes in whether or not anybody chose it, because an empty query
    // string is this screen -- a world at every default has to say *something*
    // to be a world. It is the honest thing to say: the seed is the identity of
    // the run you are about to start, and the CPU sim is a pure function of it.
    if (!touched.has('seed')) p.set('seed', trim(defaultConfig().world.seed));
    for (const f of FIELDS) {
      const v = touched.get(f.key);
      if (v !== undefined) p.set(f.key, trim(v));
    }
    return p;
  }

  /**
   * The config the current URL would build.
   *
   * Every untouched control displays a number read back out of this, so the
   * screen has no defaults of its own to drift: derived food falls out of
   * `configFromParams` exactly as it will when the page loads for real.
   */
  function preview(): Config {
    return configFromParams(params());
  }

  const setup: Setup = {
    set: (key, v) => touched.set(key, v),
    reset: () => {
      touched.clear();
      gpu = false;
      size = null;
    },
    setGpu: (on) => (gpu = on),
    setSize: (width, height) => (size = { width, height }),
    derived: (key) => {
      // Answer as if this field had never been touched, which is the whole
      // question a preset like "lean supply" is asking.
      const held = touched.get(key);
      touched.delete(key);
      const v = fieldFor(key).read(preview());
      if (held !== undefined) touched.set(key, held);
      return v;
    },
  };

  // --- head -----------------------------------------------------------------

  root.replaceChildren();
  const inner = div(root, 'home-inner');

  const brand = document.createElement('h1');
  brand.textContent = 'GERMLINE';
  inner.append(brand);
  const lede = document.createElement('p');
  lede.className = 'lede';
  lede.append(
    'Bodies are not encoded. A genome is a small network that runs inside every cell during a growth phase, and a body is whatever fixed point it reaches. ',
    strong('There is no fitness function anywhere'),
    ' — only physics, energy and death. Everything below changes what living costs, never who is judged good at it.',
  );
  inner.append(lede);

  const modeRow = div(inner, 'seg');
  key(modeRow, 'start');
  const modeBtns: Record<Mode, HTMLButtonElement> = {
    new: segButton(modeRow, 'new world', () => set(() => (mode = 'new'))),
    lab: segButton(modeRow, 'lab tank', () => set(() => (mode = 'lab'))),
    run: segButton(modeRow, 'recorded run', () => set(() => (mode = 'run'))),
  };
  const modeNote = note(inner);

  const engineRow = div(inner, 'seg');
  key(engineRow, 'engine');
  const cpuBtn = segButton(engineRow, 'worker', () => set(() => (gpu = false)));
  const gpuBtn = segButton(engineRow, 'gpu', () => set(() => (gpu = true)));
  const engineNote = note(inner);

  const runRow = div(inner, 'seg');
  key(runRow, 'bundle');
  const runInput = document.createElement('input');
  runInput.type = 'text';
  runInput.className = 'text';
  runInput.value = runPath;
  runInput.spellcheck = false;
  runInput.addEventListener('input', () => set(() => (runPath = runInput.value)));
  runRow.append(runInput);

  // --- the knobs ------------------------------------------------------------

  const knobs = div(inner, 'knobs');
  /** One updater per control, so `refresh` never rebuilds the DOM under a
   *  finger that is still dragging a slider. */
  const controls: ((cfg: Config) => void)[] = [];

  for (const group of GROUPS) {
    const section = div(knobs, 'group');
    const h = document.createElement('h3');
    h.textContent = group.title;
    section.append(h);
    const gh = document.createElement('p');
    gh.className = 'gh';
    gh.textContent = group.hint;
    section.append(gh);

    // The world's size is two numbers behind one key, so it is built here
    // rather than as a `Field` that would have to pretend to be scalar.
    const rows = div(section, 'rows');
    if (group.title === 'world') sizeRow(rows);
    for (const f of group.fields) knobRow(rows, f);
  }

  const presetRow = div(inner, 'presets');
  key(presetRow, 'presets');
  const presetNote = note(inner);
  for (const p of PRESETS) {
    const b = segButton(presetRow, p.name, () => {
      p.apply(setup);
      refresh();
    });
    b.title = p.hint;
    b.addEventListener('pointerenter', () => (presetNote.textContent = p.hint));
    b.addEventListener('focus', () => (presetNote.textContent = p.hint));
  }
  presetRow.addEventListener('pointerleave', () => (presetNote.textContent = ''));

  // --- launch ---------------------------------------------------------------

  const launch = div(inner, 'launch');
  const urlLine = copyLine(launch, 'url');
  const cliLine = copyLine(launch, 'headless');
  const cliNote = document.createElement('p');
  cliNote.className = 'gh';
  cliNote.textContent =
    'The same world without a browser. Add --worlds N to run several seeds one per core, --ticks 2e6 to run them longer, --record runs/w0 to bring the result back here. Trajectories are noisy and non-monotonic: a 300k-tick window routinely shows the opposite of what a million ticks shows.';
  launch.append(cliNote);

  const go = document.createElement('button');
  go.className = 'go';
  go.addEventListener('click', start);
  launch.append(go);

  function start(): void {
    location.href = `${location.pathname}?${queryString()}`;
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && root.classList.contains('on')) start();
  });

  // --- rows -----------------------------------------------------------------

  function sizeRow(parent: HTMLElement): void {
    const row = div(parent, 'knob');
    span(row, 'kn', 'size (px)');
    const wrap = div(row, 'kv');
    const w = numberBox(10);
    const h = numberBox(10);
    wrap.append(w, span(null, 'dim', '×'), h);
    const edit = (): void =>
      set(() => {
        size = {
          width: Math.max(200, Math.round(Number(w.value) || 0)),
          height: Math.max(200, Math.round(Number(h.value) || 0)),
        };
      });
    w.addEventListener('change', edit);
    h.addEventListener('change', edit);
    const tag = tagButton(wrap, () => (size = null));
    hint(
      row,
      'The world is a torus and does not have to fit the screen -- drag to pan, scroll to zoom. Standing food density is held constant as it grows.',
    );

    controls.push((cfg) => {
      fill(w, String(cfg.world.width));
      fill(h, String(cfg.world.height));
      row.classList.toggle('set', size !== null);
      tag.textContent = size ? 'clear' : 'default';
      tag.disabled = size === null;
    });
  }

  function knobRow(parent: HTMLElement, f: Field): void {
    const row = div(parent, 'knob');
    span(row, 'kn', f.label);
    const wrap = div(row, 'kv');

    let input: HTMLInputElement;
    if (f.box) {
      input = numberBox(f.step);
      input.min = String(f.min);
      input.addEventListener('change', () => set(() => touched.set(f.key, Number(input.value))));
    } else {
      input = document.createElement('input');
      input.type = 'range';
      input.min = String(f.min);
      input.max = String(f.max);
      input.step = String(f.step);
      input.addEventListener('input', () => set(() => touched.set(f.key, Number(input.value))));
    }
    wrap.append(input);
    const out = span(wrap, 'val', '');

    // An untouched knob is showing a number nobody chose, and saying so is the
    // difference between "food is 3.95" and "food is whatever this population
    // needs" -- the second of which is the true statement.
    const tag = tagButton(wrap, () => touched.delete(f.key));
    hint(row, f.hint);

    controls.push((cfg) => {
      const v = f.read(cfg);
      const own = touched.has(f.key);
      fill(input, String(v));
      out.textContent = f.format(v);
      row.classList.toggle('set', own);
      tag.textContent = own ? 'clear' : f.derived ? 'auto' : 'default';
      tag.disabled = !own;
      tag.title = own ? 'back to the derived value' : 'nobody has overruled this';
    });
  }

  /** A button that puts one control back to deriving itself. */
  function tagButton(parent: HTMLElement, onClear: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = 'tag';
    b.addEventListener('click', () => set(onClear));
    parent.append(b);
    return b;
  }

  // --- state ----------------------------------------------------------------

  /** Every control changes state and then redraws from it; nothing edits the
   *  screen directly. */
  function set(change: () => void): void {
    change();
    refresh();
  }

  function refresh(): void {
    for (const [k, btn] of Object.entries(modeBtns)) btn.classList.toggle('on', k === mode);
    cpuBtn.classList.toggle('on', !gpu);
    gpuBtn.classList.toggle('on', gpu);

    // A lab tank is one hand-built swimmer in still water, and a recorded run
    // carries its own config in the checkpoint header. In both cases these
    // knobs would be a lie rather than a setting, so they go away.
    const live = mode === 'new';
    engineRow.hidden = !live;
    engineNote.hidden = !live;
    runRow.hidden = mode !== 'run';
    knobs.hidden = !live;
    presetRow.hidden = !live;
    presetNote.hidden = !live;
    cliNote.hidden = !live;
    cliLine.row.hidden = !live;

    modeNote.textContent =
      mode === 'lab'
        ? 'The hand-built swimmer from milestone 1, alone in still water with no food and no evolution. It is the quickest way to eyeball the drag model, which is the most fragile mechanism here: anisotropic drag on surface springs is the only reason undulation produces thrust at all.'
        : mode === 'run'
          ? 'A headless run, recorded. The timeline spans the whole run and dropping the playhead loads that checkpoint and carries on simulating from it -- the ticks between two checkpoints are replayed rather than stored, which is only honest because the CPU sim is deterministic.'
          : 'A fresh ecosystem: one seed cell per founder, grown, then left alone. Food rain and standing density are derived from the size and population below rather than set by hand.';
    engineNote.textContent = gpu
      ? 'The whole tick on the device -- 3x the throughput at 300 creatures and 29x at 5,000. It cannot replay itself, so the page offers no playhead: the statistics graph still covers the run, you just cannot go and stand on a point of it.'
      : 'The simulation in a worker, so ticking never competes with drawing. Deterministic and seekable -- the last few minutes stay rewindable, and r rewinds thirty seconds.';

    const cfg = preview();
    for (const update of controls) update(cfg);

    urlLine.set(`${location.pathname}?${queryString()}`);
    cliLine.set(cli());
    go.textContent =
      mode === 'lab' ? 'open the lab tank ▸' : mode === 'run' ? 'open the run ▸' : 'start ▸';
  }

  /** `?gpu`, not `?gpu=`: the URLs the README documents are flags, and a
   *  `URLSearchParams` round trip would quietly rewrite them. */
  function queryString(): string {
    return [...params()]
      .map(([k, v]) => (v === '' ? k : `${k}=${enc(v)}`))
      .join('&');
  }

  /** The headless command for this world. The shape is always spelled out,
   *  because the runner's own defaults are a bigger, more populous world than
   *  the browser's -- a half-specified command would quietly be a different
   *  experiment. */
  function cli(): string {
    const cfg = preview();
    const flags = [
      `--world ${cfg.world.width}x${cfg.world.height}`,
      `--pop ${cfg.world.maxCreatures}`,
      `--seed ${cfg.world.seed}`,
    ];
    for (const f of FIELDS) {
      if (f.shape) continue;
      const v = touched.get(f.key);
      if (v !== undefined) flags.push(`--${f.key} ${trim(v)}`);
    }
    if (gpu) flags.push('--gpu');
    return `npm run evolve -- ${flags.join(' ')}`;
  }

  refresh();
}

// --- helpers -----------------------------------------------------------------

const FIELDS: Field[] = GROUPS.flatMap((g) => g.fields);

function fieldFor(k: string): Field {
  const f = FIELDS.find((x) => x.key === k);
  if (!f) throw new Error(`no such field: ${k}`);
  return f;
}

/** Query strings are for reading: `0.5`, not `0.5000000000000001`. */
function trim(v: number): string {
  return String(Math.round(v * 1e6) / 1e6);
}

/** Percent-encode, but leave the slashes in a run path alone -- they are the
 *  most legible part of it and are perfectly legal in a query value. */
function enc(v: string): string {
  return encodeURIComponent(v).replace(/%2F/g, '/');
}

/** Never fight the control somebody is currently holding. */
function fill(input: HTMLInputElement, value: string): void {
  if (document.activeElement !== input) input.value = value;
}

function div(parent: HTMLElement | null, cls: string): HTMLElement {
  const d = document.createElement('div');
  d.className = cls;
  parent?.append(d);
  return d;
}

function span(parent: HTMLElement | null, cls: string, text: string): HTMLElement {
  const s = document.createElement('span');
  s.className = cls;
  s.textContent = text;
  parent?.append(s);
  return s;
}

function strong(text: string): HTMLElement {
  const b = document.createElement('b');
  b.textContent = text;
  return b;
}

function key(parent: HTMLElement, text: string): void {
  span(parent, 'k', text);
}

function note(parent: HTMLElement): HTMLElement {
  const p = document.createElement('p');
  p.className = 'note';
  parent.append(p);
  return p;
}

function hint(parent: HTMLElement, text: string): void {
  const p = document.createElement('p');
  p.className = 'kh';
  p.textContent = text;
  parent.append(p);
}

function segButton(parent: HTMLElement, text: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.textContent = text;
  b.addEventListener('click', onClick);
  parent.append(b);
  return b;
}

function numberBox(step: number): HTMLInputElement {
  const i = document.createElement('input');
  i.type = 'number';
  i.className = 'num';
  i.step = String(step);
  return i;
}

/** A line you are going to want in a terminal, so clicking it copies it. */
function copyLine(parent: HTMLElement, name: string): { row: HTMLElement; set(t: string): void } {
  const row = div(parent, 'cmd');
  key(row, name);
  const code = document.createElement('code');
  const flash = span(null, 'copied', '');
  row.append(code, flash);
  row.title = 'click to copy';
  row.addEventListener('click', () => {
    void navigator.clipboard?.writeText(code.textContent ?? '').then(() => {
      flash.textContent = 'copied';
      setTimeout(() => (flash.textContent = ''), 1200);
    });
  });
  return {
    row,
    set: (t) => (code.textContent = t),
  };
}
