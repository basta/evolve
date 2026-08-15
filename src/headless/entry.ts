/**
 * "Was this module run directly, or imported?"
 *
 * The headless entry points double as libraries -- pool.ts imports run.ts, and
 * tuning scripts import both -- so each needs to run its CLI only when it is
 * the process entry point. Getting this wrong means importing a module silently
 * launches a million-tick simulation.
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function isEntry(importMetaUrl: string): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(resolve(argv1));
  } catch {
    return false;
  }
}

/** Loader argument for worker threads, resolved from this module rather than
 *  the process working directory so workers start correctly no matter where
 *  the command was invoked from. */
export function workerExecArgv(): string[] {
  try {
    return ['--import', import.meta.resolve('tsx')];
  } catch {
    return ['--import', 'tsx'];
  }
}
