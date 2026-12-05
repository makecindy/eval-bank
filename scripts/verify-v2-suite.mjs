import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const [suiteFile, enginePath] = process.argv.slice(2);
if (!suiteFile || !enginePath) {
  console.error('Usage: node scripts/verify-v2-suite.mjs <suite.json> <eval-lab/node/engine.cjs>');
  process.exit(2);
}

const { dispatch } = require(path.resolve(enginePath));
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const suite = JSON.parse(await fs.readFile(suiteFile, 'utf8'));
const summary = [];

for (const q of suite.questions) {
  const qDir = path.join(repoRoot, 'questions', q.id, q.revision);
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `eval-v2-verify-${q.id}-`));
  try {
    const draft = await dispatch('draft', {
      root: tmpRoot,
      id: q.id,
      revision: q.revision,
      records: [{ sessionId: `suite-${suite.id}`, text: `Verification run for ${q.id}@${q.revision}` }],
    });
    for (const part of ['question.json', 'candidate', 'reference', 'controls', 'author']) {
      await fs.cp(path.join(qDir, part), path.join(draft.directory, part), { recursive: true });
    }
    const cal = await dispatch('calibrate', { root: tmpRoot, id: q.id, revision: q.revision });
    assert.equal(cal.ok, true, `Calibration failed for ${q.id}@${q.revision}: ${JSON.stringify(cal)}`);

    // Verify freeze + prepare + grade on reference and tamper rejection on protected TASK.md.
    const frozen = await dispatch('freeze', { root: tmpRoot, checkId: cal.checkId });
    assert.equal(frozen.key, `custom:${q.id}@${q.revision}`);

    const prepTamper = await dispatch('prepare', {
      root: tmpRoot,
      question: frozen.key,
      model: 'tamper-check',
      harness: 'codex',
      effort: 'high',
      provider: 'verify',
    });
    await fs.appendFile(path.join(prepTamper.workspace, 'TASK.md'), '\n<!-- tampered -->\n');
    const gradedTamper = await dispatch('grade', {
      root: tmpRoot,
      runId: prepTamper.runId,
      receipt: { channel: 'Orca Worker', sessionId: 's-tamper', workerId: 'w-tamper', completedAt: 2000, startedAt: 1000, acceptedAt: 500 },
    });
    assert.equal(gradedTamper.status, 'environment_invalid', `Submission gate failed to reject TASK.md tamper for ${q.id}@${q.revision}`);

    summary.push({
      key: `${q.id}@${q.revision}`,
      ok: cal.ok,
      candidate: cal.results[0].scoreExact,
      reference: cal.results[1].scoreExact,
      incomplete: cal.results[2].scoreExact,
      referenceMetrics: cal.results[1].metrics || null,
      tamperRejected: true,
    });
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

console.log(JSON.stringify({ suite: suite.id, verified: summary.length, results: summary }, null, 2));
