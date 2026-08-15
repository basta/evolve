/**
 * Getting a WebGPU device, in a browser or in node.
 *
 * The browser has `navigator.gpu`. Node does not, so we go through Google's
 * Dawn bindings (`@kmamal/gpu`), which are an optional dependency: a checkout
 * without them still installs, still tests, and still runs -- it just has no GPU
 * path. Everything below returns null rather than throwing when the GPU is
 * missing, because "no GPU here" is a normal state, not an error.
 *
 * One measured caveat that shapes the whole design, recorded here because it is
 * invisible from the API: Dawn's node binding services async callbacks from a
 * 100ms polling timer. Every `mapAsync` and `onSubmittedWorkDone` therefore
 * takes ~100ms wall-clock in node no matter how small the copy is (measured:
 * 100.3ms for a 64KB readback, and 32 concurrent waits also cost one 100ms tick,
 * so it is a timer and not a queue). Spinning `setImmediate` or `setTimeout(0)`
 * does not shorten it.
 *
 * That is why `GpuSim` runs whole ticks on the GPU and reads back only when
 * someone actually asks for the world. A design that synced once per tick would
 * run at 10 ticks/s in node -- seventy times slower than the CPU it replaced.
 */

/** Minimal shape we need; avoids a hard dependency on @webgpu/types. */
export interface GpuContext {
  device: GPUDevice;
  /** 'browser' or 'node', for diagnostics. */
  origin: string;
  /** Release the device and, in node, the Dawn instance behind it. */
  destroy(): void;
}

let cached: GpuContext | null = null;
let tried = false;
let lastError = '';

/** Why the last acquisition attempt failed, or '' if it did not. */
export function gpuError(): string {
  return lastError;
}

/**
 * Acquire (and memoise) a device. Returns null when no GPU is reachable.
 *
 * Memoised because device creation costs ~200ms and every caller wants the same
 * one; a second device would also mean a second copy of every pool.
 */
export async function getGpu(): Promise<GpuContext | null> {
  if (tried) return cached;
  tried = true;
  try {
    cached = await browserGpu();
    // Only fall through to Dawn if this is not a browser at all. A page that
    // *has* `navigator.gpu` and was refused an adapter has a browser problem --
    // WebGPU switched off, a blocklisted driver -- and telling it that an npm
    // package is missing sends the reader to the wrong machine entirely.
    if (!cached && !hasNavigatorGpu()) cached = await nodeGpu();
    if (!cached) lastError = lastError || 'no WebGPU implementation available';
  } catch (e) {
    lastError = String(e);
    cached = null;
  }
  return cached;
}

function hasNavigatorGpu(): boolean {
  return !!(globalThis as { navigator?: { gpu?: GPU } }).navigator?.gpu;
}

/** Forget the cached device, so the next `getGpu()` tries again. Tests use this
 *  to run with the GPU path disabled without reloading the module. */
export function resetGpu(): void {
  if (cached) cached.destroy();
  cached = null;
  tried = false;
  lastError = '';
}

async function browserGpu(): Promise<GpuContext | null> {
  const nav = (globalThis as { navigator?: { gpu?: GPU } }).navigator;
  if (!nav?.gpu) return null;
  const adapter = await nav.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) {
    // Seen on Chrome/Linux, which ships `navigator.gpu` but hands out no
    // adapter unless WebGPU is switched on -- so say where to go and look
    // rather than leaving a bare negative.
    lastError =
      'navigator.gpu is present but requestAdapter() returned null: ' +
      'WebGPU is switched off or the driver is blocklisted (see chrome://gpu)';
    return null;
  }
  const device = await adapter.requestDevice(deviceDescriptor(adapter));
  return { device, origin: 'browser', destroy: () => device.destroy() };
}

async function nodeGpu(): Promise<GpuContext | null> {
  // The specifier is built at runtime so a browser bundler does not try to
  // resolve a native node addon it will never load.
  const name = ['@kmamal', 'gpu'].join('/');
  let mod: NodeGpuModule;
  try {
    mod = (await import(/* @vite-ignore */ name)) as unknown as NodeGpuModule;
  } catch (e) {
    lastError = `@kmamal/gpu not installed (${String(e).split('\n')[0]})`;
    return null;
  }
  const api = (mod.default ?? mod) as NodeGpuModule;
  const instance = api.create([]);
  const adapter = await instance.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) {
    api.destroy(instance);
    lastError = '@kmamal/gpu loaded but no adapter';
    return null;
  }
  const device = await adapter.requestDevice(deviceDescriptor(adapter));
  return {
    device,
    origin: 'node',
    destroy: () => {
      device.destroy();
      api.destroy(instance);
    },
  };
}

interface NodeGpuModule {
  default?: NodeGpuModule;
  create(flags: string[]): GPU;
  destroy(instance: GPU): void;
}

/**
 * Ask for everything the kernels need, and no more.
 *
 * `maxComputeWorkgroupStorageSize` is the one that matters: a creature's body
 * lives in workgroup memory for the whole physics chain, and the default 16KB
 * limit is not quite enough headroom once the per-slot correction scratch is
 * counted. Asking for what the adapter already reports keeps this from failing
 * on hardware that has it.
 */
function deviceDescriptor(adapter: GPUAdapter): GPUDeviceDescriptor {
  const want = [
    'maxComputeWorkgroupStorageSize',
    'maxStorageBuffersPerShaderStage',
    'maxStorageBufferBindingSize',
    'maxBufferSize',
    'maxComputeInvocationsPerWorkgroup',
  ];
  const requiredLimits: Record<string, number> = {};
  const limits = adapter.limits as unknown as Record<string, number>;
  for (const k of want) {
    const v = limits[k];
    if (typeof v === 'number') requiredLimits[k] = v;
  }
  // Optional, and only ever read by src/gpu/profile.ts: with it, `npm run
  // gpubench -- --stages` reports what each dispatch of the tick actually costs
  // on the device instead of what the wall clock guesses. Absent on some drivers
  // and behind a flag in some browsers, so it is requested, never required.
  const requiredFeatures = adapter.features.has('timestamp-query')
    ? (['timestamp-query'] as GPUFeatureName[])
    : [];
  return { requiredLimits, requiredFeatures, label: 'germline' };
}
