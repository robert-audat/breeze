// Dependency-free structure helpers for the advisory upstream review.
// The review job only sets up Node (no pnpm install), so this reads the
// block-style YAML used by GitHub workflows by indentation instead of a parser.
// Comment-only lines are ignored: a comment edit is not a behaviour change.

const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => line.trim() === '' || line.trimStart().startsWith('#');
const normalize = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const meaningful = (lines) => lines.filter((line) => !isBlank(line)).map((line) => line.trimEnd());

function scalar(inline) {
  const quoted = /^(['"])(.*)\1$/.exec(inline.trim());
  return quoted ? quoted[2] : inline.replace(/\s+#.*$/, '').trim();
}

function topLevelBlocks(lines) {
  const blocks = new Map();
  let current = null;
  lines.forEach((line, i) => {
    if (isBlank(line) || indentOf(line) > 0) return;
    if (current) current.end = i;
    const match = /^(["']?)([A-Za-z_][\w-]*)\1:/.exec(line);
    current = match ? { start: i, end: lines.length } : null;
    if (match) blocks.set(match[2], current);
  });
  return blocks;
}

// Value of `key:` at exactly `keyIndent` inside one step, including block scalars.
function stepValue(stepLines, keyIndent, key) {
  for (let i = 0; i < stepLines.length; i++) {
    const line = stepLines[i];
    if (i > 0 && (isBlank(line) || indentOf(line) !== keyIndent)) continue;
    const body = i === 0 ? line.trimStart().replace(/^-\s+/, '') : line.trimStart();
    if (!body.startsWith(key + ':')) continue;
    const inline = body.slice(key.length + 1).trim();
    if (!/^[|>][-+]?$/.test(inline)) return scalar(inline);
    const block = [];
    for (let j = i + 1; j < stepLines.length; j++) {
      if (!isBlank(stepLines[j]) && indentOf(stepLines[j]) <= keyIndent) break;
      block.push(stepLines[j]);
    }
    return meaningful(block).join('\n');
  }
  return null;
}

function splitSteps(jobLines) {
  const at = jobLines.findIndex((line) => /^\s+steps:\s*(#.*)?$/.test(line));
  if (at < 0) return { header: jobLines, steps: [] };
  const stepsIndent = indentOf(jobLines[at]);
  let end = jobLines.length;
  for (let i = at + 1; i < jobLines.length; i++) {
    const line = jobLines[i];
    if (isBlank(line)) continue;
    const indent = indentOf(line);
    if (indent < stepsIndent || (indent === stepsIndent && !line.trimStart().startsWith('- '))) { end = i; break; }
  }
  const items = [];
  let itemIndent = null;
  for (let i = at + 1; i < end; i++) {
    const line = jobLines[i];
    if (isBlank(line)) { if (items.length) items[items.length - 1].push(line); continue; }
    if (line.trimStart().startsWith('- ') && (itemIndent === null || indentOf(line) === itemIndent)) {
      itemIndent = indentOf(line);
      items.push([line]);
    } else if (items.length) {
      items[items.length - 1].push(line);
    }
  }
  const seen = new Map();
  const steps = items.map((stepLines, index) => {
    const keyIndent = itemIndent + 2;
    const name = stepValue(stepLines, keyIndent, 'name');
    const uses = stepValue(stepLines, keyIndent, 'uses');
    const run = stepValue(stepLines, keyIndent, 'run');
    let key = name || uses || normalize(run).slice(0, 72) || `step ${index + 1}`;
    const count = (seen.get(key) || 0) + 1;
    seen.set(key, count);
    if (count > 1) key += ` (#${count})`;
    return { key, name, uses, run, text: meaningful(stepLines).join('\n') };
  });
  return { header: [...jobLines.slice(0, at), ...jobLines.slice(end)], steps };
}

export function parseWorkflow(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks = topLevelBlocks(lines);
  const slice = (name) => (blocks.has(name) ? lines.slice(blocks.get(name).start, blocks.get(name).end) : []);
  const jobs = new Map();
  let current = null;
  for (const line of slice('jobs').slice(1)) {
    const match = /^ {2}([A-Za-z0-9_-]+):\s*(#.*)?$/.exec(line);
    if (match) { current = []; jobs.set(match[1], current); continue; }
    if (current) current.push(line);
  }
  const parsed = new Map();
  for (const [id, jobLines] of jobs) {
    const { header, steps } = splitSteps(jobLines);
    parsed.set(id, { header: meaningful(header).join('\n'), steps });
  }
  return { triggers: meaningful(slice('on')).join('\n'), jobs: parsed };
}

export function workflowRuns(text) {
  const runs = new Set();
  for (const job of parseWorkflow(text).jobs.values()) {
    for (const step of job.steps) if (step.run) runs.add(normalize(step.run));
  }
  return runs;
}

// Compare two versions of an upstream workflow. `jobMap` names the CUSTOM
// jobs that mirror each upstream job; without one the CUSTOM file is a
// whole-workflow copy and every upstream job counts as mirrored. A step is
// additionally flagged when a CUSTOM workflow runs the identical command or
// uses the same local action.
export function compareWorkflow(fromText, toText, { customTexts = [], customFiles = [], jobMap } = {}) {
  const from = parseWorkflow(fromText);
  const to = parseWorkflow(toText);
  const customRuns = new Set(customTexts.flatMap((text) => [...workflowRuns(text)]));
  const customSource = customTexts.join('\n');
  const sameCommand = (step) => Boolean(step && (
    (step.run && customRuns.has(normalize(step.run)))
    || (step.uses?.startsWith('./') && customSource.includes(step.uses))));
  const mirroredBy = (job) => (jobMap ? jobMap[job] || [] : customFiles);
  const jobs = [];
  for (const id of new Set([...from.jobs.keys(), ...to.jobs.keys()])) {
    const a = from.jobs.get(id);
    const b = to.jobs.get(id);
    if (a && b && a.header === b.header && JSON.stringify(a.steps) === JSON.stringify(b.steps)) continue;
    if (!a || !b) {
      jobs.push({ job: id, status: a ? 'removed' : 'added', mirroredBy: mirroredBy(id), settingsChanged: false,
        steps: (a || b).steps.map((s) => ({ step: s.key, status: a ? 'removed' : 'added', sameCommandInCustom: sameCommand(s) })) });
      continue;
    }
    const before = new Map(a.steps.map((s) => [s.key, s]));
    const after = new Map(b.steps.map((s) => [s.key, s]));
    const steps = [];
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const x = before.get(key);
      const y = after.get(key);
      if (x && y && x.text === y.text) continue;
      steps.push({ step: key, status: !x ? 'added' : !y ? 'removed' : 'changed', sameCommandInCustom: sameCommand(x) || sameCommand(y) });
    }
    const settingsChanged = a.header !== b.header;
    if (steps.length || settingsChanged) {
      jobs.push({ job: id, status: 'changed', mirroredBy: mirroredBy(id), settingsChanged, steps });
    }
  }
  return { triggersChanged: from.triggers !== to.triggers, jobs };
}

// Repository paths the jobs of a workflow invoke (scripts, local actions,
// configs, Dockerfiles, app sources). Trigger filters and comments are not
// inputs. Glob suffixes are cut to their literal prefix; `owner/action@ref`
// marketplace references are not repository paths.
export function referencedPaths(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const jobs = topLevelBlocks(lines).get('jobs');
  const source = (jobs ? lines.slice(jobs.start, jobs.end) : [])
    .filter((line) => !isBlank(line))
    .map((line) => line.replace(/\s+#.*$/, ''))
    .join('\n');
  const pattern = /(?:\.\/)?((?:scripts|docker|\.github\/(?:actions|codeql|scripts)|apps\/[a-z0-9-]+|packages\/[a-z0-9-]+)\/[A-Za-z0-9_.*/-]+)/g;
  const paths = new Set();
  for (const match of source.matchAll(pattern)) {
    if (source[match.index + match[0].length] === '@') continue;
    const literal = match[1].split('*')[0].replace(/[/.]+$/, '');
    if (literal.includes('/')) paths.add(literal);
  }
  return [...paths].sort();
}
