import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, independentReview, report, reviewOutputPath, validReview, writeReport } from '../../.github/pr-review/pilot.mjs';

const repo = { full_name: 'Santiagovargas32/ogid' };
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const merge = 'c'.repeat(40);
const path = '.github/workflows/ci.yml';
const names = [
  'Run actions/checkout@v7', 'Run actions/setup-node@v7', 'Use pinned npm',
  'Run npm ci', 'Run npm ci --prefix ../integrations/ogid-mcp', 'Run npm run check',
  'Run npm --prefix ../integrations/ogid-mcp run check',
  'Run npm --prefix ../integrations/ogid-mcp run inventory:check',
  'Run npm test', 'Test bounded host observers', 'Run npm --prefix ../integrations/ogid-mcp test',
  'Run npm run build', 'Audit backend runtime dependencies', 'Audit MCP runtime dependencies',
];

export function fixture({ state = 'success', stale = false, missing = false, truncated = false,
  changedDuringCollection = false, mergeRun = false, unprovenMerge = false,
  branch = 'pilot/example', wrongWorkflow = false, wrongAttempt = false, stalePrBase = false, wrongComparisonBase = false,
  shortHunk = false, extraJob = false, prematureFailure = false,
  duplicateCheckout = false, pendingCheckout = false, customPatch = null } = {}) {
  const reportedSha = mergeRun && !unprovenMerge ? merge : head;
  const pr = { number: 42, state: 'open', changed_files: 1, merge_commit_sha: merge,
    head: { repo, ref: branch, sha: stale ? merge : head }, base: { repo, ref: 'main', sha: stalePrBase ? merge : base } };
  const run = { id: 123, event: mergeRun ? 'pull_request' : 'push', head_branch: branch, path, head_sha: reportedSha,
    repository: repo, head_repository: repo, run_attempt: 1, pull_requests: [{ number: 42 }],
    status: state === 'pending' || prematureFailure ? 'in_progress' : 'completed',
    conclusion: prematureFailure ? 'failure' : state };
  const steps = names.map((name, index) => ({ name, number: index + 2, status: 'completed',
    conclusion: name === 'Run npm test' ? state : 'success' }));
  if (duplicateCheckout) steps.push({ ...steps[0], number: 31 });
  if (pendingCheckout) steps[0].status = 'in_progress';
  const files = [{ filename: 'example.js', status: 'modified', additions: 1, deletions: 1,
    patch: truncated ? '@@ -4 +4 @@\n-const ready = false;'
      : `${shortHunk ? '@@ -4,2 +4,2 @@' : '@@ -4 +4 @@'}\n-const ready = false;\n+const ready = true;` }];
  if (customPatch) Object.assign(files[0], customPatch);
  let prReads = 0;
  const responses = {
    '/pulls/42': () => { prReads++; return pr; },
    [`/git/ref/heads/${branch}`]: { object: { sha: stale ? merge : head } },
    '/git/ref/heads/main': () => ({ object: { sha: changedDuringCollection && prReads === 2 ? merge : base } }),
    [`/compare/${base}...${head}`]: { files, base_commit: { sha: wrongComparisonBase ? merge : base }, merge_base_commit: { sha: base } },
    '/actions/runs/123': run,
    [`/git/commits/${merge}`]: { sha: merge, parents: [{ sha: base }, { sha: head }] },
    [`/contents/${path}?ref=${reportedSha}`]: { sha: wrongWorkflow ? base : '21df441e8382737352abfa28f5dc12b75a51e13c' },
    '/actions/runs/123/attempts/1/jobs?per_page=100': missing ? null : {
      total_count: 1, jobs: [{ name: 'test', id: 222, run_id: 123, head_sha: reportedSha,
        run_attempt: wrongAttempt ? 2 : 1, status: run.status, conclusion: run.conclusion, steps },
      ...(extraJob ? [{ name: 'unexpected', id: 223 }] : [])],
    },
  };
  return async request => {
    assert.ok(Object.hasOwn(responses, request), request);
    return typeof responses[request] === 'function' ? responses[request]() : responses[request];
  };
}

export function reviewFixture(snapshot) {
  return { receipt: { provider: 'fixture' }, review: { findings: [],
    criteria: snapshot.manifest.criteria.map(item => {
      const status = item.id === 'diff' ? 'aprobado' : item.status;
      const link = snapshot.manifest.evidence[item.id]?.url;
      return { id: item.id, status, reason: 'Evidencia de prueba', evidence: link ? [link] : [] };
    }),
  } };
}

test('Fixture 1: CI verde enlazado al head y revisión validable', async () => {
  const snapshot = await collect(fixture(), 42, head, 123, false);
  const result = report(snapshot, reviewFixture(snapshot), snapshot);
  assert.equal(result.status, 'aprobado');
  assert.equal(result.evidence.ci.testedSha, head);
  assert.equal(result.evidence.ci.checkout, 'head');
  assert.equal(result.evidence.ci.checks.length, 14);
  assert.ok(result.evidence.ci.checks.every(check => check.status === 'aprobado' && check.url.endsWith(':1')));
  assert.equal(result.evidence.diff.sha256.length, 64);
});

test('Fixture 2: un check fallido bloquea con diff aprobado por el revisor', async () => {
  const snapshot = await collect(fixture({ state: 'failure' }), 42, head, 123, false);
  const result = report(snapshot, reviewFixture(snapshot), snapshot);
  assert.equal(result.criteria.find(item => item.id === 'diff').status, 'aprobado');
  assert.equal(result.status, 'bloqueado');
});

test('Fixture 3: pendiente, ausente, SHA cambiado, blob o intento ajenos', async () => {
  for (const options of [{ state: 'pending' }, { missing: true }, { stale: true }, { truncated: true },
    { wrongWorkflow: true }, { wrongAttempt: true }, { changedDuringCollection: true }]) {
    const snapshot = await collect(fixture(options), 42, head, 123, false);
    assert.equal(report(snapshot, null, snapshot).status, 'no_verificado');
  }
  const before = await collect(fixture(), 42, head, 123, false);
  const after = await collect(fixture({ stale: true }), 42, head, 123, false);
  const result = report(before, reviewFixture(before), after);
  assert.equal(result.status, 'no_verificado');
  assert.equal(result.stale, true);
  assert.equal(result.findings.length, 0);
  assert.equal(report(before, reviewFixture(before), null).status, 'no_verificado');
});

test('Fixture 4: CI verde no verifica las puertas operativas requeridas', async () => {
  const snapshot = await collect(fixture(), 42, head, 123, true);
  const observation = reviewFixture(snapshot);
  const result = report(snapshot, observation, snapshot);
  assert.equal(result.status, 'no_verificado');
  assert.deepEqual(result.pending, ['restauracion', 'operacion-15+60', 'navegador', 'semantica-32+4']);
  observation.review.criteria[2].status = 'aprobado';
  assert.equal(validReview(observation.review, snapshot), false);
});

test('Merge acreditado por el run y padres exactos. El head de un run PR es insuficiente', async () => {
  const verified = await collect(fixture({ mergeRun: true }), 42, head, 123, false);
  assert.equal(verified.manifest.evidence.ci.testedSha, merge);
  assert.equal(verified.manifest.evidence.ci.checkout, 'merge');
  const unverified = await collect(fixture({ mergeRun: true, unprovenMerge: true }), 42, head, 123, false);
  assert.equal(unverified.manifest.evidence.ci.status, 'no_verificado');
  assert.equal(unverified.manifest.evidence.ci.testedSha, null);
});

test('Un hallazgo necesita texto exacto en una línea cambiada y un criterio fallido', async () => {
  const snapshot = await collect(fixture(), 42, head, 123, false);
  const observation = reviewFixture(snapshot);
  observation.review.criteria[1].status = 'fallido';
  observation.review.findings.push({ severity: 'alta', path: 'example.js', side: 'head', line: 4,
    evidence: 'const ready = true;', reason: 'Razón de prueba' });
  assert.equal(report(snapshot, observation, snapshot).status, 'bloqueado');
  observation.review.findings[0].line = 5;
  assert.equal(report(snapshot, observation, snapshot).status, 'no_verificado');
});

test('La referencia de la rama prevalece sobre la base cacheada en el PR', async () => {
  const snapshot = await collect(fixture({ stalePrBase: true }), 42, head, 123, false);
  assert.equal(snapshot.manifest.pr.base, base);
  assert.equal(snapshot.manifest.pr.reportedBase, merge);
  assert.equal(snapshot.manifest.evidence.ci.status, 'aprobado');
});

test('El adaptador aislado separa instrucciones de datos y exige salida completa', async t => {
  const snapshot = await collect(fixture(), 42, head, 123, false);
  const review = reviewFixture(snapshot).review;
  const response = { id: 'fixture-response', model: 'fixture-model', status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(review) }] }] };
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(body.store, false);
    assert.deepEqual(body.tools, []);
    assert.deepEqual(JSON.parse(body.input), snapshot);
    assert.match(body.instructions, /datos no confiables/);
    assert.equal(body.text.format.strict, true);
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    assert.equal(options.body.includes('fixture-key'), false);
    return Response.json(response);
  });
  const result = await independentReview(snapshot, 'fixture-model', 'fixture-key');
  assert.equal(validReview(result.review, snapshot), true);
  response.status = 'incomplete';
  const incomplete = await independentReview(snapshot, 'fixture-model', 'fixture-key');
  assert.equal(incomplete.review, null);
  assert.equal(report(snapshot, incomplete, snapshot).status, 'no_verificado');
  assert.equal(request.mock.callCount(), 2);
});

test('Rechaza comparación de otra base, contexto truncado y contadores de jobs contradictorios', async () => {
  const wrongBase = await collect(fixture({ wrongComparisonBase: true }), 42, head, 123, false);
  assert.equal(wrongBase.diff, null);
  assert.equal(wrongBase.manifest.evidence.ci, null);
  assert.equal(report(wrongBase, null, wrongBase).status, 'no_verificado');
  const shortHunk = await collect(fixture({ shortHunk: true }), 42, head, 123, false);
  assert.equal(shortHunk.diff, null);
  assert.equal(shortHunk.manifest.evidence.ci.status, 'aprobado');
  assert.equal(validReview(reviewFixture(shortHunk).review, shortHunk), false);
  const extraJob = await collect(fixture({ extraJob: true }), 42, head, 123, false);
  assert.equal(extraJob.manifest.evidence.ci.status, 'no_verificado');
  assert.equal(report(extraJob, null, extraJob).status, 'no_verificado');
});

test('Conclusión de fallo de run/job no terminal no bloquea sin un paso fallido completado', async () => {
  const pending = await collect(fixture({ prematureFailure: true }), 42, head, 123, false);
  assert.equal(pending.manifest.evidence.ci.status, 'no_verificado');
  assert.equal(report(pending, null, pending).status, 'no_verificado');
  const withFailedStep = await collect(fixture({ prematureFailure: true, state: 'failure' }), 42, head, 123, false);
  assert.equal(withFailedStep.manifest.evidence.ci.status, 'fallido');
});

test('El reintento conserva el informe inconcluso y no reemplaza un informe concluyente', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ogid-pilot-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'candidate.json');
  const previous = { stale: true, status: 'no_verificado' };
  const final = { stale: false, status: 'aprobado' };
  await writeReport(output, async () => previous);
  await assert.rejects(() => writeReport(output, async () => { throw new Error('inconcluso'); }), /inconcluso/);
  assert.deepEqual(await readdir(dir), ['candidate.json']);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), previous);
  await writeReport(output, async () => final);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), final);
  const backups = (await readdir(dir)).filter(n => n.startsWith('candidate.json.previous-'));
  assert.equal(backups.length, 1);
  assert.deepEqual(JSON.parse(await readFile(join(dir, backups[0]), 'utf8')), previous);
  await assert.rejects(() => writeReport(output, async () => previous), /informe concluyente/);
});

test('Solo un checkout único, completado y exitoso acredita el SHA probado', async () => {
  for (const options of [{ duplicateCheckout: true }, { pendingCheckout: true }]) {
    const snapshot = await collect(fixture(options), 42, head, 123, false);
    assert.equal(snapshot.manifest.evidence.ci.status, 'no_verificado');
    assert.equal(snapshot.manifest.evidence.ci.testedSha, null);
    assert.equal(snapshot.manifest.evidence.ci.checks[0].status, 'no_verificado');
  }
});

test('Valida orden y no solapamiento de hunks en ambos lados con anclajes vacíos', async () => {
  const change = '-const before = 1;\n+const after = 2;';
  for (const [secondBase, secondHead] of [[4, 5], [5, 4], [3, 5], [5, 3]]) {
    const patch = `@@ -4 +4 @@\n${change}\n@@ -${secondBase} +${secondHead} @@\n${change}`;
    const snapshot = await collect(fixture({ customPatch: { patch, additions: 2, deletions: 2 } }), 42, head, 123, false);
    assert.equal(snapshot.diff, null, patch);
  }
  for (const [patch, additions, deletions] of [
    [`@@ -4 +4 @@\n${change}\n@@ -5 +5 @@\n${change}`, 2, 2],
    ['@@ -0,0 +1 @@\n+new\n@@ -1 +1,0 @@\n-old', 1, 1],
    ['@@ -0,0 +1 @@\n+first\n@@ -0,0 +2 @@\n+second', 2, 0],
    ['@@ -1 +0,0 @@\n-first\n@@ -2 +0,0 @@\n-second', 0, 2],
  ]) {
    const snapshot = await collect(fixture({ customPatch: { patch, additions, deletions } }), 42, head, 123, false);
    assert.ok(snapshot.diff, patch);
  }
});

test('Un informe se identifica por PR, head y base vigente; no se pisan informes concluyentes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ogid-pilot-scopes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const snapshot = await collect(fixture({ stalePrBase: true }), 42, head, 123, false);
  assert.equal(snapshot.manifest.pr.base, base);
  assert.equal(snapshot.manifest.pr.reportedBase, merge);
  const old = reviewOutputPath(dir, 42, head, snapshot.manifest.pr.base);
  const newBase = reviewOutputPath(dir, 42, head, merge);
  const otherPr = reviewOutputPath(dir, 43, head, base);
  assert.equal(new Set([old, newBase, otherPr, reviewOutputPath(dir, 42, head, null)]).size, 4);
  const evidence = { status: 'aprobado' };
  await writeReport(old, async () => evidence);
  await writeReport(newBase, async () => ({ status: 'bloqueado' }));
  await writeReport(otherPr, async () => evidence);
  assert.deepEqual(JSON.parse(await readFile(old, 'utf8')), evidence);
});

test('Un lock existente se conserva y no se trabaja hasta una recuperación explícita', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ogid-pilot-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'candidate.json');
  const lock = `${output}.lock`;
  await writeFile(lock, 'parcial del escritor', { flag: 'wx' });
  let started = false;
  await assert.rejects(() => writeReport(output, async () => { started = true; }), /activo o abandonado/);
  assert.equal(started, false);
  assert.equal(await readFile(lock, 'utf8'), 'parcial del escritor');
  await rename(lock, `${lock}.archived`); // Simulates manual recovery after all writers have stopped.
  await writeReport(output, async () => ({ status: 'aprobado' }));
  assert.equal(await readFile(`${lock}.archived`, 'utf8'), 'parcial del escritor');
});
