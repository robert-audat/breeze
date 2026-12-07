import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const repo = mkdtempSync(join(tmpdir(), 'custom-upstream-review-'));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
for (const key of ['BASELINE_REF', 'GITHUB_BASE_REF', 'GITHUB_STEP_SUMMARY', 'REPORT_DIR']) delete env[key];
const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
const write = (file, text) => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};
const commit = (message) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
const ci = (unitTests, lint) => `name: CI
on:
  push:
    branches: [main]
jobs:
  test-api:
    runs-on: ubuntu-latest
    steps:
      - name: Unit tests
        run: ${unitTests}
  lint-agent:
    runs-on: ubuntu-latest
    steps:
      - name: Lint
        run: ${lint}
`;
const baselineJson = (release, commitSha) => JSON.stringify({
  upstreamRelease: release, upstreamCommit: commitSha, blobs: {},
  workflowMappings: { '.github/workflows/ci.yml': ['.github/workflows/custom-ci.yml'] },
  jobMappings: { '.github/workflows/ci.yml': { 'test-api': ['.github/workflows/custom-ci.yml:app-tests'] } },
}, null, 2) + '\n';

// Upstream: U0 (reviewed), U1 (release merged into custom), U2 (pending on main).
git('init', '-q', '-b', 'upstream');
write('.github/workflows/ci.yml', ci('pnpm --filter @breeze/api test', 'go vet ./...'));
write('scripts/check.sh', 'echo v0\n');
write('apps/api/src/trigger-only.ts', 'export const v = 0;\n');
const u0 = commit('upstream v0');
write('.github/workflows/ci.yml', ci('pnpm --filter @breeze/api test --reporter=dot', 'go vet -race ./...'));
write('scripts/check.sh', 'echo v1\n');
write('apps/api/src/trigger-only.ts', 'export const v = 1;\n');
const u1 = commit('upstream v1');
write('scripts/check.sh', 'echo v2\n');
write('.github/workflows/new.yml', 'name: New\non: push\njobs:\n  x:\n    steps:\n      - run: echo\n');
const u2 = commit('upstream v2');

// Custom: C0 on U0 with reviewed baseline U0, then merge U1 and advance the baseline.
git('checkout', '-q', '-b', 'custom', u0);
write('.github/workflows/custom-ci.yml', `name: CUSTOM / CI
on:
  pull_request:
    paths:
      - "apps/api/src/trigger-only.ts"
jobs:
  app-tests:
    runs-on: ubuntu-latest
    steps:
      - name: Unit tests
        run: pnpm --filter @breeze/api test
      - name: Check
        run: bash scripts/check.sh
`);
for (const file of ['review-upstream-drift.mjs', 'workflow-diff.mjs']) {
  mkdirSync(join(repo, 'scripts/custom-release'), { recursive: true });
  copyFileSync(join(import.meta.dirname, file), join(repo, 'scripts/custom-release', file));
}
write('scripts/custom-release/workflow-baseline.json', baselineJson('v0', u0));
const c0 = commit('custom tooling');
git('merge', '-q', '--no-ff', '-m', 'merge upstream v1', u1);
write('scripts/custom-release/workflow-baseline.json', baselineJson('v1', u1));
commit('advance baseline');
git('update-ref', 'refs/remotes/origin/custom', c0);
git('update-ref', 'refs/remotes/origin/main', u2);

function review(extraEnv = {}) {
  const reportDir = mkdtempSync(join(tmpdir(), 'custom-upstream-report-'));
  const stdout = execFileSync('node', ['scripts/custom-release/review-upstream-drift.mjs'], {
    cwd: repo, env: { ...env, REPORT_DIR: reportDir, ...extraEnv }, encoding: 'utf8',
  });
  const report = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8'));
  const markdown = readFileSync(join(reportDir, 'report.md'), 'utf8');
  rmSync(reportDir, { recursive: true, force: true });
  return { stdout, report, markdown };
}

test.after(() => rmSync(repo, { recursive: true, force: true }));

test('pull request review uses the target branch baseline and the integrated range', () => {
  const { stdout, report, markdown } = review({ GITHUB_BASE_REF: 'custom' });
  assert.equal(report.baselineRef, 'refs/remotes/origin/custom');
  assert.equal(report.baselineCommit, u0);
  assert.equal(report.candidateBaselineCommit, u1);
  assert.equal(report.integratedCommit, u1);
  assert.equal(report.mainSha, u2);
  assert.equal(report.pendingCommits, 1);
  assert.match(markdown, /This checkout advances the baseline to \*\*v1\*\*/);

  const ciWorkflow = report.workflows.find((entry) => entry.original === '.github/workflows/ci.yml');
  assert.equal(ciWorkflow.changedInIntegratedRange, true);
  const jobs = Object.fromEntries(ciWorkflow.jobs.map((job) => [job.job, job]));
  assert.deepEqual(jobs['test-api'].mirroredBy, ['.github/workflows/custom-ci.yml:app-tests']);
  assert.deepEqual(jobs['test-api'].steps, [{ step: 'Unit tests', status: 'changed', sameCommandInCustom: true }]);
  assert.deepEqual(jobs['lint-agent'].mirroredBy, []);
  assert.match(stdout, /Mirrored upstream job changed::\.github\/workflows\/ci\.yml job test-api/);
  assert.doesNotMatch(stdout, /job lint-agent/);

  const inputs = report.inputs.find((entry) => entry.workflow === '.github/workflows/custom-ci.yml');
  assert.deepEqual(inputs.integrated, ['scripts/check.sh']);
  assert.deepEqual(inputs.pending, ['scripts/check.sh']);
  assert.deepEqual(report.unmappedWorkflows, []);
  assert.deepEqual(report.pendingUnmappedWorkflows, ['.github/workflows/new.yml']);
});

test('push review of an already reviewed baseline reports nothing integrated', () => {
  const { stdout, report } = review();
  assert.equal(report.baselineRef, 'HEAD');
  assert.equal(report.baselineCommit, u1);
  assert.deepEqual(report.integratedChangesByCategory, {});
  assert.ok(report.workflows.every((entry) => entry.jobs.length === 0));
  assert.deepEqual(report.inputs.find((entry) => entry.workflow === '.github/workflows/custom-ci.yml').integrated, []);
  assert.doesNotMatch(stdout, /::warning/);
});
