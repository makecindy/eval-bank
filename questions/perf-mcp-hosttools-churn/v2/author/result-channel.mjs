/**
 * Trusted result channel (author side, loaded before any submission code).
 *
 * The grader passes a fresh random nonce on stdin. This module reads it before the evaluator
 * imports the submission, captures the clock / memory / GC / process hooks the evaluator
 * needs, and hands them out exactly once. Before importing or invoking submission code, the
 * evaluator calls `markSubmissionStart()` and `installCrashGuard(makeFailure)` so any
 * candidate syntax/runtime/unhandled crash or timeout is deterministically graded as a
 * zero-score failure rather than `environment_invalid`.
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
const rawOn = process.on.bind(process);
const rawExit = process.exit.bind(process);
let taken = false;

export function takeResultChannel() {
  if (taken) throw new Error('result channel already taken');
  taken = true;
  let started = false;
  let emitted = false;

  const emit = (result) => {
    if (emitted) return;
    emitted = true;
    write(1, `EVAL-RESULT ${nonce} ${stringify(result)}\n`);
  };

  const markSubmissionStart = () => {
    if (started) return;
    started = true;
    write(1, `EVAL-SUBMISSION-STARTED ${nonce}\n`);
  };

  const installCrashGuard = (makeFailure) => {
    const handle = (kind, err) => {
      if (emitted) return;
      const msg = err && typeof err === 'object' && 'stack' in err
        ? String(err.stack || err.message || err)
        : String(err);
      emit(makeFailure(`${kind}: ${msg.slice(0, 1200)}`));
      rawExit(0);
    };
    rawOn('uncaughtException', (err) => handle('uncaughtException', err));
    rawOn('unhandledRejection', (err) => handle('unhandledRejection', err));
  };

  return Object.freeze({
    now,
    memoryUsage,
    gc() {
      if (!gc) throw new Error('gc is not exposed');
      gc();
    },
    markSubmissionStart,
    installCrashGuard,
    emit,
  });
}
