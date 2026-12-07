#!/usr/bin/env node
// Advisory only. Report the upstream changes this checkout integrates since the
// last reviewed baseline, how they change the upstream workflows that CUSTOM
// workflows mirror, and which inputs invoked by CUSTOM workflows changed.
// Never modify a baseline or suppress any required check.
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { compareWorkflow, referencedPaths } from './workflow-diff.mjs';

const root = resolve(import.meta.dirname, '../..');
const upstream = 'refs/remotes/origin/main';
const baselineFile = 'scripts/custom-release/workflow-baseline.json';
// On a pull request the reviewed baseline is read from the target branch, so a
// PR that also advances the baseline is still reviewed from the previous one.
const baselineRef = process.env.BASELINE_REF
  || (process.env.GITHUB_BASE_REF ? 'refs/remotes/origin/' + process.env.GITHUB_BASE_REF : 'HEAD');
const output = resolve(process.env.REPORT_DIR || join(root, '.git/custom-upstream-review'));
mkdirSync(output, { recursive: true });

function git(args, allowed = [0]) {
  const result = spawnSync('git', args, {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || !allowed.includes(result.status)) {
    throw new Error('git ' + args.join(' ') + ': ' + (result.error?.message || result.stderr || result.status));
  }
  return result.stdout;
}
function at(ref, file) {
  const result = spawnSync('git', ['show', ref + ':' + file], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  return result.status === 0 && !result.error ? result.stdout : null;
}
function local(file) {
  return existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null;
}
function isAncestor(a, b) {
  return spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root }).status === 0;
}
function changed(from, to) {
  if (from === to) return [];
  return git(['diff', '--no-ext-diff', '--name-only', '-z', from, to]).split('\0').filter(Boolean);
}
function classify(file) {
  if (/^\.github\/workflows\/(?!custom-).+\.ya?ml$/.test(file)) return 'Original workflows';
  if (file.startsWith('.github/actions/')) return 'Shared local actions';
  if (/(^|\/)(vitest|jest|playwright|eslint)[^/]*config\.[^/]+$/.test(file)
    || /(^|\/)__tests__\/.*setup/.test(file)) return 'Test configurations';
  if (/(^|\/)(__tests__\/|[^/]+\.(test|spec)\.[cm]?[jt]sx?$)/.test(file))
    return 'Application and endpoint tests';
  if (/^apps\/api\/src\/routes\//.test(file)
    || /^apps\/(web|portal)\/src\/(pages\/api|lib\/api)\//.test(file))
    return 'API and endpoint implementation';
  if (/(^|\/)(Dockerfile[^/]*|docker-compose[^/]*)$/.test(file)
    || /^scripts\/(release|security)\//.test(file)
    || file === 'scripts/guided-setup.sh') return 'Build, release and security tooling';
  if (/^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.node-version)$/.test(file)
    || /^apps\/(api|web|portal)\/package\.json$/.test(file))
    return 'Dependency and runtime inputs';
  return null;
}
function byCategory(files, describe = (file) => file) {
  const groups = {};
  for (const file of files) (groups[classify(file)] ||= []).push(describe(file));
  return groups;
}
function quote(file) { return String.fromCharCode(96) + file + String.fromCharCode(96); }
function shorten(value) { return value.slice(0, 12); }
function cap(text) {
  const max = 4 * 1024 * 1024;
  return text.length > max
    ? text.slice(0, max) + '\n\n[TRUNCATED: generate the full diff locally with git]\n'
    : text;
}
function label(sha) {
  const tags = git(['tag', '--points-at', sha, '--list', 'v*']).split('\n').filter(Boolean);
  return quote(shorten(sha)) + (tags.length ? ' (' + tags.join(', ') + ')' : '');
}

const candidateText = local(baselineFile);
if (!candidateText) throw new Error(baselineFile + ' is missing');
const candidate = JSON.parse(candidateText);
const baseline = JSON.parse(at(baselineRef, baselineFile) ?? candidateText);
const reviewed = baseline.upstreamCommit;
if (!/^[a-f0-9]{40}$/.test(reviewed || '')) {
  throw new Error('workflow-baseline.json needs a manually reviewed upstreamCommit');
}
git(['cat-file', '-e', reviewed + '^{commit}']);
const mainSha = git(['rev-parse', upstream + '^{commit}']).trim();
const headSha = git(['rev-parse', 'HEAD^{commit}']).trim();
const integrated = git(['merge-base', 'HEAD', upstream]).trim();
const ancestor = isAncestor(reviewed, upstream);
const reviewedInCheckout = isAncestor(reviewed, 'HEAD');
const advances = candidate.upstreamCommit !== reviewed;

const integratedAll = changed(reviewed, integrated);
const pendingAll = changed(integrated, mainSha);
const integratedChanges = integratedAll.filter(classify);
const pendingChanges = pendingAll.filter(classify);
const pendingCommits = Number(git(['rev-list', '--count', integrated + '..' + mainSha]).trim());

// Upstream workflows mirrored by CUSTOM workflows, compared job by job.
const mappings = candidate.workflowMappings || {};
const jobMappings = candidate.jobMappings || {};
const scratch = mkdtempSync(join(tmpdir(), 'breeze-workflow-diff-'));
const workflows = [];
const patchPairs = [];
try {
  for (const [original, customFiles] of Object.entries(mappings)) {
    const fromText = at(reviewed, original);
    const toText = at(integrated, original);
    const customTexts = customFiles.map(local).filter((text) => text !== null);
    const comparison = fromText !== null && toText !== null && fromText !== toText
      ? compareWorkflow(fromText, toText, { customTexts, customFiles, jobMap: jobMappings[original] })
      : { triggersChanged: false, jobs: [] };
    workflows.push({
      original, customFiles,
      originalPresent: toText !== null,
      customPresent: customTexts.length === customFiles.length,
      changedInIntegratedRange: fromText !== toText,
      changedInPendingRange: toText !== at(mainSha, original),
      triggersChanged: comparison.triggersChanged,
      jobs: comparison.jobs,
    });
    for (const custom of customFiles) {
      const customText = local(custom);
      if (toText === null || customText === null) {
        patchPairs.push('## ' + original + ' --> ' + custom + '\n[File missing in integrated upstream or checkout]\n');
        continue;
      }
      const before = join(scratch, 'upstream.yml');
      const after = join(scratch, 'custom.yml');
      writeFileSync(before, toText);
      writeFileSync(after, customText);
      const diff = git(['diff', '--no-ext-diff', '--no-index', '--', before, after], [0, 1]);
      patchPairs.push('## ' + original + ' --> ' + custom + '\n' + (diff || '[Identical]\n'));
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// Repository inputs that CUSTOM workflows invoke (scripts, local actions,
// configs, Dockerfiles). An upstream change there reaches CUSTOM jobs directly.
const touches = (files, path) => files.some((file) => file === path || file.startsWith(path));
const customWorkflowFiles = readdirSync(join(root, '.github/workflows'))
  .filter((name) => /^custom-.+\.ya?ml$/.test(name)).sort()
  .map((name) => '.github/workflows/' + name);
const matchesMain = (path) => spawnSync('git', ['diff', '--quiet', mainSha, '--', path], { cwd: root }).status === 0;
const inputs = customWorkflowFiles.map((file) => {
  const paths = referencedPaths(local(file));
  const pending = paths.filter((path) => touches(pendingAll, path));
  return {
    workflow: file,
    integrated: paths.filter((path) => touches(integratedAll, path)),
    pending: pending.filter((path) => !matchesMain(path)),
    pendingAlreadyCarried: pending.filter(matchesMain),
  };
});

const mapped = new Set(Object.keys(mappings));
const unmapped = (files) => files.filter((file) => classify(file) === 'Original workflows' && !mapped.has(file));
const unmappedWorkflows = unmapped(integratedChanges);
const pendingUnmappedWorkflows = unmapped(pendingChanges);
const mirroredJobChanges = workflows.flatMap((entry) => entry.jobs
  .filter((job) => job.mirroredBy.length)
  .map((job) => ({ original: entry.original, ...job })));
const checkoutDiffers = new Set(git(['diff', '--no-ext-diff', '--name-only', '-z', integrated]).split('\0'));
const integratedGroups = byCategory(integratedChanges, (file) => ({
  file, checkout: checkoutDiffers.has(file) ? 'differs from upstream' : 'same as upstream',
}));
const pendingGroups = byCategory(pendingChanges);

const upstreamPatch = integratedChanges.length
  ? git(['diff', '--no-ext-diff', '--unified=3', reviewed, integrated, '--', ...integratedChanges])
  : '[No relevant upstream changes integrated by this checkout]\n';
writeFileSync(join(output, 'upstream-changes.patch'), cap(upstreamPatch));
writeFileSync(join(output, 'workflow-pair-comparisons.patch'), cap(patchPairs.join('\n')));
writeFileSync(join(output, 'upstream-changed-files.tsv'), [
  ...integratedChanges.map((file) => 'integrated\t' + classify(file) + '\t' + file),
  ...pendingChanges.map((file) => 'pending\t' + classify(file) + '\t' + file),
].join('\n') + '\n');

const summary = [
  '# CUSTOM upstream compatibility review (advisory only)', '',
  'Differences are review prompts, not merge blockers or automatic baseline acknowledgements.', '',
  '- Reviewed baseline: **' + baseline.upstreamRelease + '** (' + quote(shorten(reviewed)) + '), read from ' + quote(baselineRef),
  ...(advances ? ['- This checkout advances the baseline to **' + candidate.upstreamRelease + '** ('
    + quote(shorten(candidate.upstreamCommit || '')) + ')'] : []),
  '- Upstream integrated by this checkout: ' + label(integrated),
  '- Mirror main: ' + label(mainSha) + ', ' + pendingCommits + ' commit(s) not yet integrated',
  '- Checkout: ' + quote(shorten(headSha)),
  '- Reviewed baseline is ancestor of mirror: ' + (ancestor ? 'yes' : '**NO: inspect history**'),
  '- Reviewed baseline is contained in this checkout: ' + (reviewedInCheckout ? 'yes' : '**NO: inspect history**'),
  '- Relevant upstream changes integrated: **' + integratedChanges.length + '**; pending: ' + pendingChanges.length,
  '- Mirrored upstream jobs changed: **' + mirroredJobChanges.length + '**', '',
  '## Mirrored upstream workflows (integrated range)', '',
];
for (const entry of workflows) {
  const target = entry.customFiles.map((file) => quote(basename(file))).join(', ');
  if (!entry.originalPresent || !entry.customPresent) {
    summary.push('- ' + quote(entry.original) + ' -> ' + target + ': **missing file**');
    continue;
  }
  if (!entry.changedInIntegratedRange) {
    summary.push('- ' + quote(entry.original) + ' -> ' + target + ': no change'
      + (entry.changedInPendingRange ? ' (changes pending upstream)' : ''));
    continue;
  }
  summary.push('- ' + quote(entry.original) + ' -> ' + target + ': **changed**'
    + (entry.triggersChanged ? ', triggers changed' : ''));
  for (const job of entry.jobs) {
    const owner = job.mirroredBy.length
      ? 'mirrored by ' + job.mirroredBy.map(quote).join(', ')
      : 'not mirrored';
    summary.push('  - job ' + quote(job.job) + ' (' + job.status + ', ' + owner + '): '
      + job.steps.length + ' step change(s)' + (job.settingsChanged ? ', job settings changed' : ''));
    if (!job.mirroredBy.length) continue;
    for (const step of job.steps.slice(0, 40)) {
      summary.push('    - ' + step.status + ': ' + step.step + (step.sameCommandInCustom ? ' **[same command in CUSTOM]**' : ''));
    }
    if (job.steps.length > 40) summary.push('    - ... ' + (job.steps.length - 40) + ' more in report.json');
  }
}
summary.push('', '## Inputs invoked by CUSTOM workflows', '');
const changedInputs = inputs.filter((entry) => entry.integrated.length || entry.pending.length || entry.pendingAlreadyCarried.length);
if (!changedInputs.length) summary.push('No script, local action, config or Dockerfile invoked by a CUSTOM workflow changed upstream.');
for (const entry of changedInputs) {
  const name = quote(basename(entry.workflow));
  if (entry.integrated.length) summary.push('- ' + name + ' integrated: ' + entry.integrated.map(quote).join(', '));
  if (entry.pending.length) summary.push('- ' + name + ' pending: ' + entry.pending.map(quote).join(', '));
  if (entry.pendingAlreadyCarried.length) {
    summary.push('- ' + name + ' pending, checkout already matches main: ' + entry.pendingAlreadyCarried.map(quote).join(', '));
  }
}
summary.push('', '## Unmapped upstream workflows', '');
if (!unmappedWorkflows.length && !pendingUnmappedWorkflows.length) summary.push('None changed.');
for (const file of unmappedWorkflows) summary.push('- ' + quote(file) + ': changed in the integrated range, no CUSTOM mapping');
for (const file of pendingUnmappedWorkflows) summary.push('- ' + quote(file) + ': changes pending upstream, no CUSTOM mapping');
summary.push('', '## Integrated upstream changes by category', '');
if (!integratedChanges.length) summary.push('No relevant upstream changes integrated since the reviewed baseline.');
for (const [kind, items] of Object.entries(integratedGroups)) {
  summary.push('### ' + kind + ' (' + items.length + ')', '');
  for (const item of items.slice(0, 100)) summary.push('- ' + quote(item.file) + ': checkout ' + item.checkout);
  if (items.length > 100) summary.push('- ... ' + (items.length - 100) + ' additional changes in the artifact');
  summary.push('');
}
summary.push('## Pending upstream changes (not integrated)', '');
if (!pendingChanges.length) summary.push('None.');
for (const [kind, files] of Object.entries(pendingGroups)) summary.push('- ' + kind + ': ' + files.length);
summary.push('', '## Human review checklist', '',
  '- [ ] Review each changed job mirrored by a CUSTOM job and carry needed changes into the CUSTOM workflow.',
  '- [ ] Review changed inputs invoked by CUSTOM workflows and unmapped upstream workflows.',
  '- [ ] Review endpoint and app-test changes, test discovery, and runtime dependencies.',
  '- [ ] Adapt CUSTOM code through a separately reviewed PR when necessary.',
  '- [ ] Advance the reviewed commit and baseline hashes only after review and integration.', '',
  'Download the artifact for the integrated upstream patch, workflow-pair diffs, changed-file inventory and JSON.', '');
writeFileSync(join(output, 'report.md'), summary.join('\n'));
writeFileSync(join(output, 'report.json'), JSON.stringify({
  policy: 'advisory-only',
  baselineRelease: baseline.upstreamRelease, baselineCommit: reviewed, baselineRef,
  candidateBaselineRelease: candidate.upstreamRelease, candidateBaselineCommit: candidate.upstreamCommit,
  integratedCommit: integrated, mainSha, headSha, pendingCommits,
  baselineAncestor: ancestor, baselineInCheckout: reviewedInCheckout,
  integratedChangesByCategory: integratedGroups, pendingChangesByCategory: pendingGroups,
  workflows, inputs, unmappedWorkflows, pendingUnmappedWorkflows,
}, null, 2) + '\n');
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join('\n'));
}
if (integratedChanges.length > 0) {
  console.log('::notice title=Upstream compatibility review::' + integratedChanges.length
    + ' relevant upstream change(s) integrated. See the review artifact.');
}
for (const job of mirroredJobChanges) {
  console.log('::warning title=Mirrored upstream job changed::' + job.original + ' job ' + job.job
    + ' (mirrored by ' + job.mirroredBy.join(', ') + ') changed; review the CUSTOM counterpart.');
}
for (const entry of inputs.filter((item) => item.integrated.length)) {
  console.log('::warning title=CUSTOM workflow input changed::' + entry.workflow + ' invokes changed upstream file(s): '
    + entry.integrated.join(', '));
}
if (unmappedWorkflows.length) {
  console.log('::warning title=Unmapped upstream workflows::' + unmappedWorkflows.length
    + ' integrated workflow change(s) have no mapping; inspect review report.');
}
if (!ancestor) console.log('::warning title=Baseline history::Reviewed commit is not ancestor of main.');
if (!reviewedInCheckout) {
  console.log('::warning title=Baseline history::Reviewed commit is not contained in this checkout; update the branch from '
    + baselineRef + ' before trusting the integrated range.');
}
for (const entry of workflows.filter((item) => !item.originalPresent || !item.customPresent)) {
  console.log('::warning title=Missing workflow mapping::' + entry.original + ' -> ' + entry.customFiles.join(', '));
}
console.log('CUSTOM upstream review: ' + integratedChanges.length + ' relevant integrated file(s), '
  + pendingChanges.length + ' pending; ' + mirroredJobChanges.length + ' mirrored job change(s).');
