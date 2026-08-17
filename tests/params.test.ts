import { describe, expect, it } from 'vitest';
import { FIELDS, SIZE_KEY, configFromParams } from '../src/app/params.ts';
import { defaultConfig, foodCapForWorld } from '../src/config.ts';
import { USAGE, autoFoodRate } from '../src/headless/args.ts';

const at = (query: string) => configFromParams(new URLSearchParams(query));

describe('query string', () => {
  it('with nothing in it is the default world', () => {
    const cfg = at('');
    const base = defaultConfig();
    expect(cfg.world).toEqual(base.world);
    expect(cfg.food.cap).toBe(foodCapForWorld(base));
    expect(cfg.food.ratePerSecond).toBeCloseTo(autoFoodRate(base, base.world.maxCreatures), 6);
  });

  it('derives food from the world it was given, not from the defaults', () => {
    const cfg = at('pop=300&world=3000x2000');
    expect(cfg.world.maxCreatures).toBe(300);
    expect(cfg.world.minPopulation).toBe(33);
    expect(cfg.food.cap).toBe(foodCapForWorld(cfg, 3000, 2000));
    expect(cfg.food.ratePerSecond).toBeCloseTo(autoFoodRate(cfg, 300), 6);
  });

  // The ordering rule: shape first, then derivation, then anything explicit.
  // Getting it backwards would silently discard a food rate somebody chose.
  it('lets an explicit food rate outlive the derivation', () => {
    const cfg = at('pop=300&food=2&foodcap=99');
    expect(cfg.food.ratePerSecond).toBe(2);
    expect(cfg.food.cap).toBe(99);
  });

  it('turns contact off', () => {
    expect(at('repel=0').contact.strength).toBe(0);
    expect(at('').contact.strength).toBe(defaultConfig().contact.strength);
  });

  it('reads a square world and ignores nonsense', () => {
    expect(at(`${SIZE_KEY}=900`).world.width).toBe(900);
    expect(at(`${SIZE_KEY}=900`).world.height).toBe(900);
    expect(at(`${SIZE_KEY}=big`).world.width).toBe(defaultConfig().world.width);
    expect(at('pop=abc').world.maxCreatures).toBe(defaultConfig().world.maxCreatures);
  });

  // The setup screen shows `read` of the config `apply` built, so a field whose
  // two halves point at different places would display one number and run
  // another -- the failure that would be hardest to see and easiest to make.
  it('reads back every field it applies', () => {
    for (const f of FIELDS) {
      // Three steps up from the bottom: a position the control can actually
      // hold, so nothing here is testing rounding.
      const v = f.min + f.step * 3;
      expect(f.read(at(`${f.key}=${v}`)), f.key).toBeCloseTo(v, 6);
    }
  });

  it('spells its keys the way the headless flags do', () => {
    // Not a style point: a URL you set up in the browser is meant to become a
    // command line by copying the words across.
    for (const f of FIELDS) expect(USAGE, f.key).toContain(`--${f.key} `);
  });
});
