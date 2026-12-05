/**
 * Trusted result channel (author side, loaded before any submission code).
 *
 * The grader passes a fresh random nonce on stdin. This module reads it before the evaluator
 * imports the submission, captures the clock / memory / GC functions the evaluator measures
 * with, and hands them out exactly once. The evaluator writes its result as the only line
 * tagged with the nonce; the grader accepts exactly one such line. A submission therefore
 * cannot print a result of its own, re-import this module to reuse the emitter, or patch
 * `performance.now` / `process.memoryUsage` to bend measurements. Run under
 * `--frozen-intrinsics` so `Math`, `JSON`, `Array.prototype` and friends cannot be patched either.
 * Reading process memory through a debugger is outside this guard (see docs/versioning.md).
 */
import { readFileSync, writeSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const nonce = (() => {
  if (process.stdin.isTTY) return '';
  try {
    return readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
})();
const write = writeSync;
const stringify = JSON.stringify;
const now = performance.now.bind(performance);
const memoryUsage = process.memoryUsage.bind(process);
const gc = typeof globalThis.gc === 'function' ? globalThis.gc : null;
let taken = false;

export function takeResultChannel() {
  if (taken) throw new Error('result channel already taken');
  taken = true;
  return {
    now,
    memoryUsage,
    gc() {
      if (!gc) throw new Error('gc is not exposed');
      gc();
    },
    emit(result) {
      write(1, `EVAL-RESULT ${nonce} ${stringify(result)}\n`);
    },
  };
}
