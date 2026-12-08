# Eval Maintainer Notes

Warden evals are behavioral checks for the agent pipeline. They are not unit
tests, prompt snapshots, or repeated benchmark loops.

## Commands

```bash
pnpm evals
pnpm evals -t code-review
pnpm evals -t security-review
pnpm evals -t verification
pnpm evals:scaffold https://github.com/getsentry/sentry/pull/12345
```

CI runs evals for changes under `packages/evals/`, the eval workflow, package
metadata, or the lockfile. Add the `run-evals` label to a same-repository PR to
force a run when runtime or prompt changes need benchmark coverage. Fork PRs do
not get eval secrets.

Each CI run also uploads its results to [Sentry Evals](https://evals.sentry.dev)
with `src/sentry-evals.ts`: `pnpm evals` as the `warden` dataset, the weekly
security corpus as `warden-security-corpus`, and the weekly code-review corpus
as `warden-code-review-corpus`. The upload needs the
`SENTRY_EVALS_API_KEY` secret and is skipped without it.

The judge also matches each finding to an expected bug. Findings that match
none are counted as `unmatchedFindings` in the judge's metadata, with their
titles, and uploaded as the `unmatched_findings` attribute. They are
unverified: a false positive, or a real bug the scenario doesn't list. The
upload also sends `WardenEvalJudge.precision`, the share of a case's findings
that match an expected bug, as its own score so runs compare on it. Pass or
fail still comes only from the judge score.

Each finding also carries the agent turns of the hunk that produced it, as
`findingTurns` in the case output, matched by file and line to the case's hunk
traces. The judge copies the turns of the finding that met each `should_find`
into `matchedFindingTurns`, and the upload sends the largest as the
`matched_finding_turns` attribute, so Sentry Evals can compare turns across
`tier` values such as `must_have` and `nice_to_have`.

With `WARDEN_SENTRY_DSN` set, as in CI, each case also sends its spans to Sentry
in the `evals` environment, as one trace and one conversation across all its
hunks. The upload sends that conversation ID, so each case on Sentry Evals links
to its agent trace in Sentry. `roach.json` keeps `.sentry.io` off the proxy.

## Recordings

Evals send model traffic through [Roach](https://github.com/getsentry/roach).
`roach.json` names the model hosts (Anthropic, OpenRouter, OpenAI) and the
request values that change between runs, such as temp repo paths. Roach
replays a request when it has a recording for it, and sends it live and
records it when it does not.

- `ROACH_TOKEN` lets a run write recordings. CI sets it. Without it, a run only
  replays, and a request with no recording fails its test.
- Replay does not send the API key upstream, so any `WARDEN_<PROVIDER>_API_KEY`
  value works for a full replay.
- `ROACH_MODE=off` sends everything live and records nothing. Use it when you
  change prompts or fixtures locally and have no token.
- `ROACH_MODE=record` sends everything live and replaces the recordings.

The raw Vitest eval command can exit non-zero when individual evals miss. CI
still records the JSON report, publishes a vitest-evals job summary and workflow
annotations for per-case reporting, and publishes the aggregate
`Evaluation Results` check. At or above the `0.75` baseline the check is green;
below it the check is neutral, and CI does not fail. Missing or empty results
still fail.

Individual misses are useful harness debt. For a verified real bug, write the
expected `should_find` for the bug Warden should catch even if the current
pipeline fails, drops the candidate in verification, finds only an adjacent
duplicate, or uses the wrong severity. Do not tune assertions to the current
output just to get a passing eval. Remove or skip a bug fixture only when the
source finding is not actually a reachable bug under the target skill.

## Eval Layers

- `packages/evals/*.yaml`: small full-pipeline suites using test skills.
- `packages/evals/code-review/*.json`: one full-pipeline code-review scenario per file.
- `packages/evals/security-review/*.json`: one full-pipeline security-review scenario per file.
- `packages/evals/verification/*.json`: one candidate finding sent directly to `verifyFindings`.
- `packages/evals/fixtures/*`: checked-in fixture source code. Eval runs copy these files
  into temporary git repos under the OS temp directory, preserving paths under
  `packages/evals/fixtures/`.
- `packages/evals/src/e2e.eval.ts`: generic YAML full-pipeline suites.
- `packages/evals/src/code-review.eval.ts`: code-review correctness benchmark scenarios.
- `packages/evals/src/security-review.eval.ts`: security-review benchmark scenarios.
- `packages/evals/src/verify.eval.ts`: verifier-only scenarios.

Eval names should read as `<skill>/<case>`. Runtime and model belong to the
suite configuration, not the case identity. Avoid category names that hide the
real skill under test.

## Adding Full-Pipeline Evals

1. Add or scaffold a scenario JSON file under `packages/evals/<category>/`.
2. Add focused, checked-in fixture files under `packages/evals/fixtures/<scenario>/`.
   GitHub scaffolds use
   `packages/evals/fixtures/<scenario>/github/<owner>/<repo>/<repo-relative-path>` to
   preserve source context while eval output uses `<scenario>/<repo-relative-path>`.
   Scaffolded source repositories are still passed to prompts as repository context.
   They also record `notes.repository`, `notes.source_ref`, and
   `notes.source_files` so the original source state can be reproduced with
   `git clone`, `git checkout`, and `git show <ref>:<sourcePath>`.
   The scaffolder also copies the root LICENSE-like file into `supporting_files`
   so source provenance travels with the fixture without entering the eval diff.
3. Write a specific `should_find` assertion for the verified bug, not for the
   current Warden output, and add useful `should_not_find` guards.
4. Run the narrow case first with `pnpm evals -t <scenario>`.
5. Run the suite with `pnpm evals -t <category>`.

Use `pnpm evals:scaffold <github-pr-url>` for vulnerability-fix PRs. It copies
base-side PR files by default and creates a JSON stub with a TODO `should_find`.
That stub is expected to fail until the assertion is replaced. Review and
tighten it before committing.

## Adding Verification Evals

Use verifier-only evals when discovery found a real candidate but verification
dropped it, or when verification must reject a known false positive.

Each `packages/evals/verification/*.json` file contains:

- `files`: repo context for the verifier to inspect
- `candidate`: the exact finding object to verify
- `expect.verdict`: `keep` or `reject`

Run with:

```bash
pnpm evals -t verification
```

## Reading Pi Performance

Use full-pipeline evals to classify misses:

- no candidate in logs: discovery/runtime miss
- candidate rejected in logs: verifier miss
- finding present but judge fails: assertion or reporting mismatch

Do not optimize by testing prompt text. Change behavior, then rerun the same
eval slice.

Eval suites use `skipIf` when neither `WARDEN_EVAL_MODEL` nor an Anthropic key
is set (see `src/provider.ts`). Full-pipeline
evals should always register the Warden judge, and verifier-only evals should
always register the verifier verdict judge.
