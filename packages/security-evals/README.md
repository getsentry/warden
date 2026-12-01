# Security Evals

Optional suite that answers one question: does each security skill catch bugs
the others miss? It runs builtin `security-review` and the `wrdn-*` security
skills over the same real code and scores every lane against the same list of
known bugs.

It never runs from `pnpm evals`, the `run-evals` label, or the PR Evals
workflow. It costs real money. Run it on purpose.

## What it scans

- **Corpus entries**: one per finding in
  `packages/docs/src/data/benchmarking/sentry-vulnerability-corpus.json`
  (86 entries, 6 SHAs, 79 files).
- **Cases**: `cases/<owning-skill>/*.json`, for bug classes the corpus barely
  covers (authz production catches, DoS, data exfiltration, code execution).
  Cases named `<repo>-<pr>-*` with a `noClean` reason are harvested from
  production: a Warden comment that only the owning `wrdn-*` skill posted (no
  security-review or code-review comment on the same issue), on a PR where
  Warden later detected a fix. `ref` is the commit the comment was on.
  `kind: "bug"` is a known bug at `ref`. `kind: "clean"` is the same code after
  the fix; a hit there is a false positive.

Every entry pins `repository`, `ref`, and `targets`. Skills scan the targets
inside a full worktree of that ref, so Read and Grep can trace callers, base
classes, and permission checks the way they do in production.

## Running it

```bash
# Every lane over every entry
pnpm evals:security

# One candidate lane on its own cases, three passes; other lanes come from the baseline
pnpm evals:security --skills wrdn-dos-review --entries 'wrdn-dos-review/*' --repeats 3
```

The suite clones each repository the selected entries pin, plus
getsentry/warden-skills for `wrdn-*` lanes, into `.cache/repos/<owner>/<name>`
on first use. Clones are blobless, and later runs reuse them. To reuse a clone
you already have, pass `--repo owner/name=<path>` (`--sentry-repo` and
`--skills-repo` are shorthand). A case from a new repository needs no setup.

`pnpm evals:security --help` lists every flag. Each one maps to a
`WARDEN_SECURITY_EVALS_*` env var. Defaults match the production lane: pi
runtime, `openrouter/x-ai/grok-4.5` at high effort, and
`openrouter/openai/gpt-5.6-luna` at high effort for auxiliary work. `maxTurns`
defaults to 100, as in the corpus runbook, so a turn cap does not read as a
miss.

Setup runs once, before any pass. Repositories are cloned in parallel, and
each clone gets one `git fetch` for every pinned SHA it lacks. Then the
warden-skills worktree (ref in `src/options.ts`) is created. A clone or fetch
problem fails the run there, before any entry is scored. Past setup, the only
network is model APIs and the file contents a blobless worktree checkout pulls
on demand.

Entries that share a repository and SHA form one shard, with one
`git worktree add --detach` under `.cache/`, reused across lanes, entries, and
repeats. Shards run in parallel as separate vitest processes, 4 by default
(`--shard-concurrency`), each over its own slice of the shards. Roach needs
the tests of one process to run one at a time, so parallelism is processes,
not concurrent tests. The results of the processes are combined into one
`results.json` and one report.

In CI, the **Security Evals** workflow runs the security-review lane alone
every Monday, so the core skill is tracked against every entry. Run it by hand
for other lanes or repeats. It restores the cached clones, runs the suite, and
uploads `results.json`.

## How it scores

Entries sharing a ref form one shard. Each pass builds one file-mode context
over the shard's targets and runs every selected skill on it. Per lane and
entry, only findings in the entry's target files reach the judge, which
applies the corpus rule: same bug, roughly the same location. Another bug in
the same file does not count. No findings in the targets is a miss with no
judge call.

A failed skill pass, failed chunk, or failed judge call records the entry as
an **error** for that lane, never a miss. Any error fails the run and blocks
that skill's verdict.

Model calls go through Roach like `packages/evals`. Worktree content is pinned,
so recordings replay; `roach.json` normalizes the worktree, checkout, and
skill cache paths.

## Reading results

`.cache/results.json` has sorted keys and no timestamps, so two runs diff
cleanly. The console and the job summary show:

- one verdict per `wrdn-*` lane, first
- per lane: recall, bugs found, bugs only that lane found, clean cases
  flagged, errors, cost, and tokens
- an entry x lane table of hits over repeats, with error counts

Single runs are noisy: two production-config security-review corpus runs
agreed on 32 of the 46 entries either one found. That is why the verdict
wants repeats.

## Proving a skill

Every `wrdn-*` lane gets exactly one verdict against security-review. The
thresholds live in `VERDICT_RULES` in `src/verdict.ts`.

| verdict | when |
| --- | --- |
| `earns-keep` | At least one bug the skill caught in 2 of 3 repeats (or better) that security-review caught in none, both lanes at 3+ repeats. |
| `no-unique-catches` | No such bug, nothing unsettled, and at least 5 bug cases under `cases/<skill>/` with 3+ repeats in both lanes. |
| `insufficient-evidence` | Anything else: an errored entry in either lane, no security-review lane, fewer than 5 owned bug cases, fewer than 3 repeats, or a bug the skill caught that security-review caught only some of the time. |

Corpus entries can produce an `earns-keep`, but only owned cases count toward
the 5. `no-unique-catches` across a real case set is the evidence for
dropping a skill. A bare zero from one pass is not.

## Adding a case

A good case is a real bug that was fixed, squarely in the owning skill's
domain, and traceable inside the repository at that ref. Synthetic code and
bugs that need another service to explain do not belong here.

```bash
pnpm evals:security:add https://github.com/getsentry/sentry/pull/<n> --skill wrdn-dos-review
```

It writes `cases/<skill>/<name>.json` (the bug, at the fix commit's parent)
and `<name>-fixed.json` (the clean twin, at the fix). Targets are the non-test
`.py` and `.ts` files the fix modified; it prints anything it skipped. A
commit URL works too. The name comes from the PR title; `--name <slug>` picks
your own. `GITHUB_TOKEN` avoids rate limits.

Then:

1. Write `summary` in both files: one sentence naming the bug and where it
   lives. The judge matches findings against it.
2. `pnpm -C packages/security-evals test`. The suite validator checks the
   schema, unique ids, no overlap with the corpus, a known skill directory,
   no TODO summary, a clean twin or a `noClean` reason, and that the baseline
   only names entries that exist. It runs in CI with no model and no clone.
3. Run it for real:
   `pnpm evals:security --skills security-review,<skill> --entries <skill>/<name>,<skill>/<name>-fixed --repeats 3`.
   A case no lane ever finds is still a valid case; say so in the PR.

Drop the clean twin only when the fix is not pinnable, and say why in
`noClean` on the bug case.

## Baseline

`baseline/results.json` holds lanes a run does not execute, so a comparison
only pays for the candidate lane. Each lane records its provenance: runtime,
model, effort, auxiliary model and effort, max turns, judge model, warden
version, and skill ref (`builtin` or `getsentry/warden-skills@<sha>`). A lane
whose provenance differs from the current run is dropped with a warning, and
an entry whose ref changed is skipped. A stale baseline never gets compared
against a new skill version. Pass `--baseline none` to skip it.

It is empty right now. Fill it after a clean run:

```bash
pnpm evals:security ... --skills security-review --repeats 3 --output /tmp/sr.json
pnpm -C packages/security-evals baseline:update /tmp/sr.json
```

`baseline:update` replaces the tallies for entries the run covered, resets a
lane whose provenance changed, and refuses results with errors. Update it when
you bump the warden version, the model, or the warden-skills pin, and after
adding cases you want compared for free.

## Known gaps

- Owned bug cases today: wrdn-authz 14, wrdn-dos-review 30, wrdn-data-exfil 9,
  wrdn-code-execution 3, wrdn-pii 28. A skill below 5 reads
  `insufficient-evidence` unless it earns its keep outright. Code execution is
  short because fixed, attacker-reachable command, template, or deserialization
  bugs are rare in getsentry history; most "injection" fixes are workflow YAML
  or latent hardening with no untrusted input.
- The corpus has almost no DoS or exfiltration entries. Cases have to carry
  those skills.
- Harvested cases come from public repositories only. Private-repo findings
  (getsentry/getsentry) are not checked in.
