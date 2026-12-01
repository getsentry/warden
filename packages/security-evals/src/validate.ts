import { SUMMARY_TODO, type CaseFile, type SuiteEntry } from './entries.js';

const sameTargets = (a: string[], b: string[]): boolean =>
  a.length === b.length && [...a].sort().every((target, index) => target === [...b].sort()[index]);

/**
 * Check everything about the suite that needs no model and no clone. Returns
 * one message per problem; an empty list means cases and corpus agree.
 */
export function validateSuite(args: {
  cases: CaseFile[];
  corpus: SuiteEntry[];
}): string[] {
  const { cases, corpus } = args;
  const problems: string[] = [];

  const ids = [...corpus.map((entry) => entry.id), ...cases.map((file) => file.id)];
  for (const id of new Set(ids.filter((id, index) => ids.indexOf(id) !== index))) {
    problems.push(`${id}: duplicate entry id`);
  }

  for (const { id, data } of cases) {
    if (data.summary.trim() === SUMMARY_TODO || data.summary.trim().startsWith('TODO')) {
      problems.push(`${id}: summary is still the TODO placeholder`);
    }
    for (const entry of corpus) {
      const shared = data.targets.filter((target) => entry.targets.includes(target));
      if (entry.repository === data.repository && entry.ref === data.ref && shared.length > 0) {
        problems.push(`${id}: duplicates corpus entry ${entry.id} (${shared.join(', ')} at ${data.ref.slice(0, 8)})`);
      }
    }
  }

  const clean = cases.filter((file) => file.data.kind === 'clean');
  for (const { id, data } of cases.filter((file) => file.data.kind === 'bug')) {
    for (const other of clean) {
      if (other.data.repository === data.repository && other.data.ref === data.ref
        && other.data.targets.some((target) => data.targets.includes(target))) {
        problems.push(`${id}: clean case ${other.id} pins the same code`);
      }
    }
    const twins = clean.filter((other) => other.data.source === data.source
      && other.data.repository === data.repository && other.data.ref !== data.ref
      && sameTargets(other.data.targets, data.targets));
    const [twin] = twins;
    if (!twin && !data.noClean) {
      problems.push(`${id}: no clean twin (same source and targets at the fixed ref) and no noClean reason`);
    }
    if (twin && data.noClean) {
      problems.push(`${id}: has clean twin ${twin.id} and a noClean reason; drop noClean`);
    }
    for (const twin of twins.filter((other) => other.data.summary !== data.summary)) {
      problems.push(`${id}: clean twin ${twin.id} has a different summary; they describe the same bug`);
    }
  }

  return problems;
}
