# Security Evals

Optional suite that answers one question: which known security bugs does
builtin `security-review` miss? Each miss is a gap to fix in security-review.
It runs security-review and any other skills you name (by default the five
`wrdn-*` security skills) over the same real code and scores each one against
the same list of known bugs, as a normal vitest-evals report.

It never runs from `pnpm evals`, the `run-evals` label, or the PR Evals
workflow. It costs real money. Run it on purpose.

## What it scans

- **Corpus entries**: one per finding in
  `packages/docs/src/data/benchmarking/sentry-vulnerability-corpus.json`
  (86 entries, 6 SHAs, 79 files).
- **Cases**: `cases/*.json`, one known finding each, for bugs the corpus
  barely covers (authz, DoS, PII, data exfiltration, code execution). A case
  is just the finding; it does not belong to any skill, and every skill is
  scored on every case. Cases named `<repo>-<pr>-*` with a `noClean` reason
  are harvested from production: a Warden comment that only a `wrdn-*` skill
  posted (no security-review or code-review comment on the same issue), on a
  PR where Warden later detected a fix. `ref` is the commit the comment was on.
  `kind: "bug"` is a known bug at `ref`. `kind: "clean"` is the same code after
  the fix; a hit there is a false positive.

Every entry pins `repository`, `ref`, and `targets`. Skills scan the targets
inside a full worktree of that ref, so Read and Grep can trace callers, base
classes, and permission checks the way they do in production.

## Running it

```bash
# Every default skill over every entry
pnpm evals:security

# One skill, relay cases only
pnpm evals:security --skills wrdn-dos-review --entries 'relay-*'
```

`pnpm evals:security --help` lists every flag. Each one maps to a
`WARDEN_SECURITY_EVALS_*` env var. Defaults match the production lane: pi
runtime, `openrouter/x-ai/grok-4.5` at high effort, and
`openrouter/openai/gpt-5.6-luna` at high effort for auxiliary work. `maxTurns`
defaults to 100, as in the corpus runbook, so a turn cap does not read as a
miss.

Setup runs once. Each repository the entries pin, plus
getsentry/warden-skills for `wrdn-*` skills, is cloned (blobless) into
`.cache/repos/<owner>/<name>` in parallel, and each clone gets one `git fetch`
for every pinned SHA it lacks. A case from a new repository needs no setup;
`--repo owner/name=<path>` reuses a clone you already have. A clone or fetch
problem fails the run before anything is scored.

Model calls go through Roach like `packages/evals`. Roach replays every call
it has recorded, so a rerun with no change to the skill, model, or entry costs
almost nothing, and only what changed calls a model. Set `ROACH_TOKEN` to use
it, or `ROACH_MODE=off` to call models directly. `roach.json` normalizes the
worktree, checkout, and skill paths, and sends git to GitHub around the proxy.

Roach runs the tests of one process one at a time, so the suite runs as one
vitest project per worker (`--parallel`, default 4). Each project takes its own
set of refs, so one process owns each worktree. Inside a project, entries run
in ref order, every selected skill runs on an entry before the next, and in
CI (`--remove-worktrees`) a worktree is deleted once its last entry is done,
so disk use stays bounded.

In CI, the **Security Evals** workflow runs security-review alone every
Monday. Run it by hand for other skills. It restores the cached clones, runs
the suite, and uploads vitest's JSON report.

## How it scores

There is one eval per entry and skill. Only findings in the entry's target
files reach the judge, which applies the corpus rule: same bug, roughly the
same location. Another bug in the same file does not count. No findings in
the targets is a miss with no judge call.

- A `bug` entry scores 1 when the skill caught it.
- A `clean` entry scores 1 when the skill stayed quiet.

Scores never fail an eval, so Roach keeps the recordings of misses too. Only a
failed skill run, failed chunk, or failed judge call fails an eval, and it
counts as an error, never a miss.

After the vitest-evals report, a summary (also in the job summary) gives each
skill's catch rate on bugs, the bugs it missed with the skills that did catch
them, the fixed code it flagged, and its errors. A security-review miss is a
gap.

Single runs are noisy: two production-config security-review corpus runs
agreed on 32 of the 46 entries either one found. Rerun before treating one
gap as real.

## Adding a case

A good case is a real bug that was fixed and is traceable inside the
repository at that ref. Synthetic code and
bugs that need another service to explain do not belong here.

```bash
pnpm evals:security:add https://github.com/getsentry/sentry/pull/<n>
```

It writes `cases/<name>.json` (the bug, at the fix commit's parent)
and `<name>-fixed.json` (the clean twin, at the fix). Targets are the non-test
`.py` and `.ts` files the fix modified; it prints anything it skipped. A
commit URL works too. The name comes from the PR title; `--name <slug>` picks
your own. `GITHUB_TOKEN` avoids rate limits.

Then:

1. Write `summary` in both files: one sentence naming the bug and where it
   lives. The judge matches findings against it.
2. `pnpm -C packages/security-evals test`. The suite validator checks the
   schema, unique ids, no overlap with the corpus, no TODO summary, and a
   clean twin or a `noClean` reason. It runs in CI with no model and no clone.
3. Run it for real: `pnpm evals:security --entries <name>,<name>-fixed`.
   A case no skill finds is still a valid case; say so in the PR.

Drop the clean twin only when the fix is not pinnable, and say why in
`noClean` on the bug case.

## Known gaps

- Code execution bugs are thin (3 cases): fixed, attacker-reachable command,
  template, or deserialization bugs are rare in getsentry history; most
  "injection" fixes are workflow YAML or latent hardening with no untrusted
  input.
- The corpus has almost no DoS or exfiltration entries. Cases have to carry
  those skills.
- Harvested cases come from public repositories only. Private-repo findings
  (getsentry/getsentry) are not checked in.
