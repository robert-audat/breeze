import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWorkflow, workflowRuns, compareWorkflow, referencedPaths } from './workflow-diff.mjs';

const upstream = `name: CI
on:
  push:
    branches: [main]
    paths:
      - "apps/api/src/trigger-only.ts"
jobs:
  test-api:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      # setup comment
      - name: Unit tests
        run: pnpm --filter @breeze/api test
      - name: Release scripts
        run: |
          set -euo pipefail
          node --test scripts/release/*.test.mjs
  lint-agent: # agent lint
    runs-on: ubuntu-latest
    steps:
      - run: go vet ./...
      - run: go vet ./...
`;

const custom = `name: CUSTOM / CI
on:
  pull_request:
    paths:
      - "scripts/trigger-only.sh"
jobs:
  app-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/restore-trivy-db
      - name: Unit tests
        run: pnpm   --filter @breeze/api test
      - name: Build
        uses: docker/build-push-action@0123456789abcdef
        with:
          file: docker/Dockerfile.api
      # bash scripts/commented-out.sh
      - run: bash scripts/check.sh # runs scripts/inline-comment.sh
      - run: node --test apps/api/src/**/*.test.ts
`;

test('parses triggers, jobs and steps keyed by name, uses or run', () => {
  const parsed = parseWorkflow(upstream);
  assert.match(parsed.triggers, /branches: \[main\]/);
  assert.deepEqual([...parsed.jobs.keys()], ['test-api', 'lint-agent']);
  const testApi = parsed.jobs.get('test-api');
  assert.deepEqual(testApi.steps.map((step) => step.key), ['Checkout', 'Unit tests', 'Release scripts']);
  assert.equal(testApi.steps[2].run.replace(/\s+/g, ' ').trim(), 'set -euo pipefail node --test scripts/release/*.test.mjs');
  assert.match(testApi.header, /timeout-minutes: 30/);
  assert.doesNotMatch(testApi.steps.map((step) => step.text).join('\n'), /setup comment/);
  assert.deepEqual(parsed.jobs.get('lint-agent').steps.map((step) => step.key), ['go vet ./...', 'go vet ./... (#2)']);
});

test('collects normalized run commands', () => {
  assert.ok(workflowRuns(custom).has('pnpm --filter @breeze/api test'));
});

test('ignores comment-only and formatting-free edits', () => {
  const edited = upstream.replace('# setup comment', '# another comment').replace('# agent lint', '');
  assert.deepEqual(compareWorkflow(upstream, edited).jobs, []);
});

test('reports changed steps, settings, triggers and job mirroring', () => {
  const next = upstream
    .replace('pnpm --filter @breeze/api test', 'pnpm --filter @breeze/api test --reporter=dot')
    .replace('timeout-minutes: 30', 'timeout-minutes: 45')
    .replace('branches: [main]', 'branches: [main, release]')
    .replace('      - run: go vet ./...\n      - run: go vet ./...\n', '      - run: go vet ./...\n')
    + '  new-job:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo new\n';
  const result = compareWorkflow(upstream, next, {
    customTexts: [custom],
    customFiles: ['custom-ci.yml'],
    jobMap: { 'test-api': ['custom-ci.yml:app-tests'] },
  });
  assert.equal(result.triggersChanged, true);
  const byJob = Object.fromEntries(result.jobs.map((job) => [job.job, job]));
  assert.deepEqual(Object.keys(byJob).sort(), ['lint-agent', 'new-job', 'test-api']);
  assert.deepEqual(byJob['test-api'].mirroredBy, ['custom-ci.yml:app-tests']);
  assert.equal(byJob['test-api'].settingsChanged, true);
  assert.deepEqual(byJob['test-api'].steps, [{ step: 'Unit tests', status: 'changed', sameCommandInCustom: true }]);
  assert.deepEqual(byJob['lint-agent'].mirroredBy, []);
  assert.deepEqual(byJob['lint-agent'].steps, [{ step: 'go vet ./... (#2)', status: 'removed', sameCommandInCustom: false }]);
  assert.equal(byJob['new-job'].status, 'added');
});

test('treats every job as mirrored without a job map', () => {
  const next = upstream.replace('go vet ./...', 'go vet -race ./...');
  const [job] = compareWorkflow(upstream, next, { customFiles: ['custom-ci.yml'] }).jobs;
  assert.equal(job.job, 'lint-agent');
  assert.deepEqual(job.mirroredBy, ['custom-ci.yml']);
});

test('flags local actions used by the custom workflow', () => {
  const before = 'jobs:\n  scan:\n    steps:\n      - uses: ./.github/actions/restore-trivy-db\n';
  const after = before + '        with:\n          refresh: true\n';
  const [job] = compareWorkflow(before, after, { customTexts: [custom], customFiles: ['custom-ci.yml'] }).jobs;
  assert.equal(job.steps[0].sameCommandInCustom, true);
});

test('lists repository inputs of jobs, not triggers, comments or marketplace actions', () => {
  assert.deepEqual(referencedPaths(custom), [
    '.github/actions/restore-trivy-db',
    'apps/api/src',
    'docker/Dockerfile.api',
    'scripts/check.sh',
  ]);
});
