import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

const repo = mkdtempSync(join(tmpdir(), 'custom-upstream-review-'));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
delete env.GITHUB_STEP_SUMMARY;
const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
const write = (file, text) => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};
const commit = (message) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
const ci = (unitTests) => `name: CI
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
      - run: go vet ./...
`;
const setBaseline = (sha) => write('scripts/custom-release/workflow-baseline.json', JSON.stringify({
  upstreamRelease: 'reviewed', upstreamCommit: sha,
  workflowMappings: { '.github/workflows/ci.yml': ['.github/workflows/custom-ci.yml'] },
}));

// Upstream: U0 reviewed, U1 changes workflows and actions, U2 changes no workflow.
git('init', '-q', '-b', 'upstream');
write('.github/workflows/ci.yml', ci('pnpm test'));
write('.github/workflows/other.yml', 'on: push\njobs:\n  x:\n    steps:\n      - run: echo 0\n');
write('.github/actions/used/action.yml', 'runs:\n  using: composite\n');
write('.github/actions/unused/action.yml', 'runs:\n  using: composite\n');
const u0 = commit('upstream 0');
write('.github/workflows/ci.yml', ci('pnpm test --reporter=dot'));
write('.github/workflows/other.yml', 'on: push\njobs:\n  x:\n    steps:\n      - run: echo 1\n');
write('.github/workflows/new.yml', 'on: push\njobs:\n  y:\n    steps:\n      - run: echo\n');
write('.github/actions/used/action.yml', 'runs:\n  using: node24\n');
write('.github/actions/unused/action.yml', 'runs:\n  using: node24\n');
const u1 = commit('upstream 1');
write('scripts/check.sh', 'echo 2\n');
const u2 = commit('upstream 2');

// Custom: tooling on U0, then the U1 update merged.
git('checkout', '-q', '-b', 'custom', u0);
write('.github/workflows/custom-ci.yml', 'jobs:\n  app-tests:\n    steps:\n      - uses: ./.github/actions/used\n');
mkdirSync(join(repo, 'scripts/custom-release'), { recursive: true });
copyFileSync(join(import.meta.dirname, 'review-upstream-drift.mjs'), join(repo, 'scripts/custom-release/review-upstream-drift.mjs'));
setBaseline(u0);
commit('custom tooling');
git('merge', '-q', '--no-ff', '-m', 'merge upstream 1', u1);
git('update-ref', 'refs/remotes/origin/main', u2);

function review() {
  const reportDir = mkdtempSync(join(tmpdir(), 'custom-upstream-report-'));
  const result = spawnSync('node', ['scripts/custom-release/review-upstream-drift.mjs'], {
    cwd: repo, env: { ...env, REPORT_DIR: reportDir }, encoding: 'utf8',
  });
  const reportFile = join(reportDir, 'report.md');
  const report = existsSync(reportFile) ? readFileSync(reportFile, 'utf8') : '';
  const patch = existsSync(join(reportDir, 'upstream-workflows.patch'));
  rmSync(reportDir, { recursive: true, force: true });
  return { status: result.status, stdout: result.stdout, report, patch };
}

test.after(() => rmSync(repo, { recursive: true, force: true }));

test('fails with a report while a merged upstream update needs CUSTOM review', () => {
  const { status, stdout, report, patch } = review();
  assert.equal(status, 1);
  assert.match(stdout, /::error title=CUSTOM workflows need review::3 upstream change/);
  assert.match(report, /- `\.github\/workflows\/ci\.yml`: check `custom-ci\.yml`; changed: test-api\n/);
  assert.match(report, /- `\.github\/actions\/used\/action\.yml`: check `custom-ci\.yml`/);
  assert.match(report, /- `\.github\/workflows\/new\.yml`: new upstream workflow/);
  assert.match(report, /## Other upstream changes[\s\S]*`\.github\/actions\/unused\/action\.yml`[\s\S]*`\.github\/workflows\/other\.yml`/);
  assert.equal(patch, true);
});

test('passes once the baseline is advanced to the merged update', () => {
  setBaseline(u1);
  const { status, stdout } = review();
  assert.equal(status, 0);
  assert.match(stdout, /No upstream update beyond the reviewed baseline/);
});

test('passes when a merged update changes no workflow used by CUSTOM', () => {
  git('commit', '-q', '-am', 'advance baseline');
  git('merge', '-q', '--no-ff', '-m', 'merge upstream 2', u2);
  const { status, report, patch } = review();
  assert.equal(status, 0);
  assert.match(report, /No upstream workflow mirrored by CUSTOM/);
  assert.equal(patch, false);
});

test('fails when the baseline is not part of the merged upstream history', () => {
  setBaseline('0'.repeat(40));
  const { status, stdout } = review();
  assert.equal(status, 1);
  assert.match(stdout, /::error title=Upstream baseline::/);
});
