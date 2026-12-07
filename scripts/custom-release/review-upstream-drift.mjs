#!/usr/bin/env node
// Review an upstream update merged into the custom branch. Exits 1, so GitHub
// notifies the PR author, while the update changes an upstream workflow that a
// CUSTOM workflow mirrors, adds an upstream workflow, or changes a shared
// action a CUSTOM workflow uses, until workflow-baseline.json is advanced.
// It is not a required check and never blocks a merge.
import { readFileSync, readdirSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '../..');
const baselineFile = 'scripts/custom-release/workflow-baseline.json';
const baseline = JSON.parse(readFileSync(join(root, baselineFile), 'utf8'));
const output = resolve(process.env.REPORT_DIR || join(root, '.git/custom-upstream-review'));
// Label every diff hunk with the workflow job (or trigger) it belongs to.
const attributes = join(mkdtempSync(join(tmpdir(), 'upstream-review-')), 'attributes');
writeFileSync(attributes, '*.yml diff=workflow\n*.yaml diff=workflow\n');

function git(...args) {
  const result = spawnSync('git', ['-c', 'core.attributesFile=' + attributes,
    '-c', 'diff.workflow.xfuncname=^  ([A-Za-z0-9_-]+):[[:space:]]*(#.*)?$', ...args],
  { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + result.stderr);
  return result.stdout.trim();
}
const code = (text) => '`' + text + '`';
function label(sha) {
  const tags = git('tag', '--points-at', sha, '--list', 'v*').split('\n').filter(Boolean);
  return code(sha.slice(0, 12)) + (tags.length ? ' (' + tags.join(', ') + ')' : '');
}

const reviewed = baseline.upstreamCommit;
const integrated = git('merge-base', 'HEAD', 'refs/remotes/origin/main');
if (integrated === reviewed) {
  console.log('No upstream update beyond the reviewed baseline ' + baseline.upstreamRelease + '.');
  process.exit(0);
}
if (spawnSync('git', ['merge-base', '--is-ancestor', reviewed, integrated], { cwd: root }).status !== 0) {
  console.log('::error title=Upstream baseline::upstreamCommit ' + reviewed
    + ' is not part of the upstream history this branch contains.');
  process.exit(1);
}

const customWorkflows = readdirSync(join(root, '.github/workflows')).filter((name) => name.startsWith('custom-'));
const customTexts = customWorkflows.map((name) => readFileSync(join(root, '.github/workflows', name), 'utf8'));
const usersOf = (action) => customWorkflows.filter((_, i) => customTexts[i].includes('./' + action));
const changes = git('diff', '--name-status', '--no-renames', reviewed, integrated, '--',
  '.github/workflows', '.github/actions').split('\n').filter(Boolean).map((line) => line.split('\t'));
const review = [];
const other = [];
for (const [status, file] of changes) {
  const action = /^\.github\/actions\/[^/]+/.exec(file)?.[0];
  const custom = baseline.workflowMappings[file] ?? (action ? usersOf(action) : []);
  if (custom.length) review.push({ file, todo: 'check ' + custom.map((name) => code(basename(name))).join(', ') });
  else if (status === 'A' && !action) review.push({ file, todo: 'new upstream workflow: disable it in the fork or add a CUSTOM counterpart' });
  else other.push(file);
}
const jobs = (file) => [...new Set(git('diff', '-U0', reviewed, integrated, '--', file).split('\n')
  .filter((line) => line.startsWith('@@')).map((line) => line.replace(/^@@[^@]*@@\s*/, '')).filter(Boolean))];

const summary = ['# CUSTOM upstream workflow review', '',
  'Upstream update: ' + baseline.upstreamRelease + ' (' + code(reviewed.slice(0, 12)) + ') to ' + label(integrated), ''];
if (review.length) {
  summary.push('## CUSTOM workflows to review', '');
  for (const item of review) {
    const changed = jobs(item.file);
    summary.push('- ' + code(item.file) + ': ' + item.todo + (changed.length ? '; changed: ' + changed.join(', ') : ''));
  }
  summary.push('', 'Carry the needed changes into the CUSTOM files, then set `upstreamRelease` and `upstreamCommit` in '
    + code(baselineFile) + ' to this update in the same PR.', '');
} else {
  summary.push('No upstream workflow mirrored by CUSTOM, and no shared action used by CUSTOM, changed. '
    + 'Advance the baseline in ' + code(baselineFile) + ' when convenient.', '');
}
if (other.length) summary.push('## Other upstream changes (no CUSTOM counterpart)', '', ...other.map((file) => '- ' + code(file)), '');
const patch = review.length ? git('diff', reviewed, integrated, '--', ...review.map((item) => item.file)) : '';
const details = patch ? ['<details><summary>Upstream diff</summary>', '', '```diff',
  patch.length < 500000 ? patch : '[Too large for the summary: download the artifact]', '```', '</details>', ''] : [];

mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'report.md'), [...summary, ...details].join('\n'));
if (patch) writeFileSync(join(output, 'upstream-workflows.patch'), patch + '\n');
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, [...summary, ...details].join('\n'));
console.log(summary.join('\n'));
if (review.length) {
  console.log('::error title=CUSTOM workflows need review::' + review.length + ' upstream change(s) since '
    + baseline.upstreamRelease + '; see the job summary.');
  process.exitCode = 1;
}
