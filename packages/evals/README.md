# Warden Evals

Behavioral evaluations for the Warden pipeline. These evals verify that Warden
correctly runs skills, invokes the agent, extracts findings, verifies
candidates, and produces the expected outcomes on known code.

## Philosophy

Evals are not unit tests or A/B comparisons. They answer one question:

> **Does the Warden pipeline behave correctly when given known inputs?**

Full-pipeline evals provide code with a known issue, run the Warden agent
pipeline (skill loading, prompt construction, SDK invocation, finding
extraction), and use an LLM judge to verify the output matches behavioral
expectations.

Evals test **Warden's behavior**, not individual skills. Skills are used as
test vehicles to exercise the pipeline. Verifier-only evals isolate Warden's
post-processing decision for one candidate finding.

The only thing mocked is the GitHub event payload. Everything else runs for
real.

## Eval Formats

Small suites can use YAML files at the top level of `packages/evals/`. These are mostly
generic harness smoke suites that use `eval-*` test skills. Product-facing
benchmark suites should prefer one JSON file per scenario under the real skill
name, such as `packages/evals/code-review/` or `packages/evals/security-review/`.

```yaml
skill: skills/bug-detection.md
runtime: pi
model: anthropic/claude-sonnet-4-6

evals:
  - name: null-property-access
    given: code that accesses properties on an array .find() result without null checking
    files:
      - fixtures/null-property-access/handler.ts
    should_find:
      - finding: accessing .name on a potentially undefined user object from Array.find()
        severity: high
    should_not_find:
      - style, formatting, or naming issues
      - the lack of try/catch around the fetch call
```

This reads as:

> **Given** code that accesses properties on an array `.find()` result without
> null checking, Warden **should find** a null access bug and **should not
> find** style issues.

Larger suites should use one JSON file per scenario. The `.eval.ts` file owns
the shared skill/runtime/model defaults, and each JSON file only describes one
case.

```json
{
  "given": "replay detail endpoint grants DELETE to project:read",
  "files": [
    "fixtures/sentry-replay-delete-read-scope/project_replay_details.py"
  ],
  "should_find": [
    {
      "finding": "DELETE accepts project:read scope, so read-only project users can permanently delete replay data"
    }
  ],
  "should_not_find": [
    "missing UUID validation",
    "missing feature flag check"
  ]
}
```

## Eval Structure

```
packages/evals/
├── README.md
├── eval-bug-detection.yaml     # Harness smoke suite using eval-bug-detection
├── eval-security-scanning.yaml # Harness smoke suite using eval-security-scanning
├── eval-precision.yaml         # Harness smoke suite using eval-precision
├── code-review/                # One scenario per code-review correctness case
│   └── robots-prefix-blocks-public-metadata.json
├── security-review/            # One scenario per JSON file
│   └── sentry-replay-delete-read-scope.json
├── integrity-review/           # One scenario per integrity-review case
│   └── postinstall-env-webhook.json
├── verification/               # Candidate findings for verifier-only evals
│   └── workflow-open-periods-project-access-keep.json
├── skills/                     # Test skills (vehicles for exercising pipeline)
│   ├── bug-detection.md
│   ├── security-scanning.md
│   └── precision.md
└── fixtures/                   # Checked-in source code with known issues
    ├── null-property-access/
    │   └── handler.ts
    ├── off-by-one/
    │   └── paginator.ts
    ├── missing-await/
    │   └── cache.ts
    ├── wrong-comparison/
    │   └── validator.ts
    ├── stale-closure/
    │   └── counter.tsx
    ├── sql-injection/
    │   └── api.ts
    ├── xss-reflected/
    │   └── server.ts
    └── ignores-style-issues/
        └── utils.ts
```

Eval test names are formatted as:

```text
<skill>/<case>
```

The suite chooses runtime and model. The current full-pipeline suites run Pi
with `anthropic/claude-sonnet-4-6`; future suites can matrix the same fixtures
over multiple runtimes or models without changing case identity.

The Vitest entrypoints are intentionally split by eval layer:

- `packages/evals/src/e2e.eval.ts`: generic YAML full-pipeline suites.
- `packages/evals/src/code-review.eval.ts`: code-review correctness benchmark scenarios.
- `packages/evals/src/security-review.eval.ts`: security-review benchmark scenarios.
- `packages/evals/src/integrity-review.eval.ts`: integrity-review scenarios for destructive, concealed, or trigger-gated changes.
- `packages/evals/src/verify.eval.ts`: verifier-only scenarios from `packages/evals/verification/`.

## YAML Schema

### File-level fields

| Field | Required | Description |
|-------|----------|-------------|
| `skill` | Yes | Path to test skill, relative to `packages/evals/` |
| `runtime` | No | Default runtime for all evals: `claude` or `pi` (default: `claude`) |
| `model` | No | Default model for all evals (default: `claude-sonnet-4-6`; Pi models must use provider/model format, e.g. `anthropic/claude-sonnet-4-6`) |
| `evals` | Yes | List of eval scenarios (at least one) |

### Per-eval fields

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Scenario name (used in test output) |
| `given` | Yes | What code/situation the eval sets up (BDD "given") |
| `files` | Yes | Fixture files, relative to `packages/evals/`, or repository paths with `checkout` |
| `checkout` | No | `{ repository, ref }`: scan `files` inside a checkout of that commit instead of copying fixtures |
| `supporting_files` | No | Context files, relative to `packages/evals/`, copied into the temp repo before the eval diff |
| `model` | No | Model override for this scenario |
| `runtime` | No | Runtime override for this scenario |
| `should_find` | Yes | What the pipeline should detect (at least one) |
| `should_find[].finding` | Yes | Natural language description for the LLM judge |
| `should_find[].severity` | No | Expected severity. When provided, the matched finding must use this exact normalized severity. |
| `should_find[].required` | No | If true (default), eval fails when not found |
| `should_not_find` | No | Things the pipeline should NOT report (precision) |
| `should_skip` | No | Files from `files` a reviewer that skips file kinds should leave out, such as a lockfile or snapshot. Never judged: uploads report `skippable_files` and `skippable_files_reviewed` as case attributes |
| `metadata` | No | Labels for slicing results, e.g. `{ "tier": "must_have" }`. String, number, or boolean values. They never change how a case runs or is judged. Uploads to Sentry Evals send them as case attributes, so a run can be grouped by them. |
| `notes` | No | Maintainer-only provenance, ignored by eval execution |
| `notes.repository` | No | Source repository for GitHub-captured fixtures, e.g. `getsentry/sentry` |
| `notes.source_ref` | No | Exact source commit SHA to checkout for reproducing GitHub-captured fixture state |
| `notes.source_files` | No | Mapping from checked-in fixture files to source repository paths at `notes.source_ref` |

Standalone JSON scenario files may omit `name`; it defaults to the JSON
filename without `.json`.

## Verification Evals

Verifier-only evals live in `packages/evals/verification/`. They feed one candidate
finding directly into Warden's verification pass and assert whether it should be
kept or rejected. Use them when a full pipeline eval finds the right issue and a
later verification pass drops it, or when the verifier must reject a known false
positive.

```json
{
  "given": "verifier keeps a concrete authorization finding",
  "files": ["fixtures/example/handler.py"],
  "candidate": {
    "id": "verification-example",
    "severity": "medium",
    "confidence": "medium",
    "title": "Project access is not checked",
    "description": "The endpoint returns project data after only an organization check.",
    "verification": "Source, boundary, sink, and absence of mitigation.",
    "location": {"path": "example/handler.py", "startLine": 10}
  },
  "expect": {"verdict": "keep"}
}
```

## Running Evals

```bash
# Build workspace packages first; the suites resolve @sentry/warden-service-api
# through its dist/ entry point
pnpm build

# Run all evals with the checked-in Anthropic models
WARDEN_ANTHROPIC_API_KEY=sk-ant-... pnpm evals

# Run all evals through another provider
WARDEN_EVAL_MODEL=openrouter/anthropic/claude-sonnet-4.6 \
  WARDEN_OPENROUTER_API_KEY=sk-or-... pnpm evals

# Run evals for a specific skill
pnpm evals -t "code-review"

# Run a single eval
pnpm evals -t "null-property-access"

# Run the security-review evals
pnpm evals -t "security-review"

# Run the code-review evals
pnpm evals -t "code-review"

# Run the integrity-review evals
pnpm evals -t "integrity-review"

# Run verifier-only evals
pnpm evals -t "verification"

# Scaffold a security-review eval from the vulnerable side of a GitHub PR
pnpm evals:scaffold https://github.com/getsentry/sentry/pull/12345
```

Evals make real API calls. Suites choose the runtime and model; the checked-in
suites run Pi with `anthropic/claude-sonnet-4-6`, and the judge uses the same
model. With only that default, evals are skipped unless `ANTHROPIC_API_KEY` or
`WARDEN_ANTHROPIC_API_KEY` is set.

To run against any other provider, set:

- `WARDEN_EVAL_MODEL`: a Pi `provider/model` selector that replaces every
  scenario's model, including Warden's auxiliary calls (extraction repair,
  verification, merge), and forces the Pi runtime. Evals run whenever it is
  set.
- `WARDEN_EVAL_AUXILIARY_MODEL`: optional model for Warden's auxiliary calls
  and the verifier-only evals, like `[defaults.auxiliary] model`. Defaults to
  `WARDEN_EVAL_MODEL`.
- `WARDEN_EVAL_EFFORT` and `WARDEN_EVAL_AUXILIARY_EFFORT`: optional effort
  levels for the skill agent and auxiliary calls, like `[defaults.agent]` and
  `[defaults.auxiliary]` `effort`. Runtime default when unset.
- `WARDEN_EVAL_JUDGE_MODEL`: optional judge model. Defaults to
  `WARDEN_EVAL_MODEL`.
- The provider's Warden-prefixed key, e.g. `WARDEN_OPENROUTER_API_KEY`. Eval
  setup bridges `WARDEN_<PROVIDER>_API_KEY` to the name the provider SDK reads.

Scores are only comparable across runs that use the same model.

CI runs evals when eval files or harness code change on a PR, when changes land
on `main`, or when a maintainer adds the `run-evals` label to a same-repository
PR. Fork PRs do not receive eval secrets.

CI defaults `WARDEN_EVAL_MODEL` to `openrouter/anthropic/claude-sonnet-4.6`
with `WARDEN_OPENROUTER_API_KEY`. Set the `WARDEN_EVAL_MODEL` (and optionally
`WARDEN_EVAL_JUDGE_MODEL`) repository variable to switch providers, and add the
matching `WARDEN_<PROVIDER>_API_KEY` secret to the workflow env.

Individual eval misses are expected while we tune the harness. CI publishes a
vitest-evals job summary and workflow annotations for per-case reporting, then
publishes the aggregate `Evaluation Results` score check. At or above the `0.75`
baseline it is green; below it the check is neutral and CI does not fail.

## Security Corpus

`pnpm evals:security` runs `security-review` over every known security bug we
have: the 86 findings in
`packages/docs/src/data/benchmarking/sentry-vulnerability-corpus.json` plus
`security-corpus/*.json`. Each scenario uses `checkout`, so Warden scans the
buggy files inside a real checkout of the commit that had the bug and can
trace callers and permission checks the way it does on a PR. A score of 1 is a
caught bug; a failed run fails the eval instead of reading as a miss.

Each bug with a known fix also has a negative control,
`security-corpus/<case>-patched.json`: the same files at the fix commit, with
the bug as `should_not_find` and no `should_find`. It passes when Warden does
not report the fixed bug, and only when every hunk ran. Bugs set
`metadata.variant: vulnerable`, controls set `patched` and name their bug in
`notes.pair`, so a report grouped by `variant` shows the catch rate next to the
false-alarm rate on fixed code. A unit test checks each pair.

The **Security Review Evals** workflow runs it weekly, early Sunday morning
Pacific, on the production lane, and publishes one report per run (job summary
and a check on the commit). It never runs from
`pnpm evals` or PR CI. Roach replays recorded calls, so only what changed
calls a model.

```bash
WARDEN_EVAL_MODEL=openrouter/x-ai/grok-4.5 pnpm evals:security
pnpm evals:security -t relay-
```

Repositories are cloned (blobless) into `.cache/repos/` on first use, and
each pinned commit is fetched once.

To add a bug, write `security-corpus/<repo>-<pr>-<slug>.json` with `given`,
`files`, `checkout` (the commit before the fix), and `should_find`. A good
case is a real, fixed bug that can be explained from the repository alone.

Every corpus bug also sets `metadata.tier`, and records why in
`notes.tier_reason` (`tierReason` in the benchmark corpus). `must_have` is a
higher-severity concern: cross-user, cross-project, or cross-tenant access,
credential disclosure, privilege escalation, code execution, or a cheap DoS of
a shared service. `nice_to_have` is hardening, defense in depth, exposure to
internal logs or telemetry, or a bug only a privileged actor or an unlikely
precondition can reach. A unit test fails when a bug has no tier or variant.

## Code Review Corpus

`pnpm evals:code-review` runs `code-review` over `code-review-corpus/*.json`
the same way: each case scans files inside a checkout of a real commit, and a
failed run fails the eval instead of reading as a miss. Each case sets
`metadata.variant` and links where it came from in `notes.source`:

- `buggy`: a real bug at the commit that had it, as `should_find`.
- `fixed`: the same files at the fix commit, with the bug as
  `should_not_find`. Name the bug in `notes.pair` and the file
  `<pair>-fixed.json`.
- `false_positive`: a finding Warden reported on a real PR that was wrong,
  as `should_not_find` at the commit Warden reviewed. Say why it was wrong in
  `notes.reason`.

Every bug and its fixed control also set `metadata.tier`, with the reason in
`notes.tier_reason`. `must_have` would for sure have broken something on a
normal path: wrong results, a crash or 500, lost data, a broken UI flow, or a
broken permission check. `nice_to_have` is a real bug that needs an edge case
or an unlikely precondition, or is defensive hardening. False positives have
no tier.

Every case cites the code that settles it in `notes.evidence`, as
`path@sha:lines` with what those lines do. A reply on the PR alone is not
evidence.

A few cases set `metadata.origin: synthetic`. They use hand-written fixtures
instead of `checkout`, with `notes.source: synthetic`, and measure review
waste: each mixes a small code change that has a planted bug with files a
reviewer should skip, listed in `should_skip`. Build them only from
synthetic code, never from real PRs or findings. The security corpus has the
same kind of case. Some model rendered output with no generator header,
such as one Kubernetes manifest per region rendered from a values file.
Traps put the bug in a hand-written file that looks generated or sits next
to rendered output, so skipping it loses the finding.

A unit test checks the labels, tiers, evidence, and pairs. The **Code Review Corpus Evals**
workflow runs it weekly, early Saturday morning Pacific, and uploads to Sentry
Evals as `warden-code-review-corpus`. It never runs from `pnpm evals` or PR CI.

```bash
pnpm evals:code-review
pnpm evals:code-review -t sentry-
```

To add a false positive from a Warden PR comment, take the comment's
`original_commit_id` and `path` from
`gh api repos/<owner>/<repo>/pulls/comments/<id>` for `checkout.ref` and
`files`, and describe the wrong claim in `should_not_find`.

## Expected Misses

Eval fixtures are benchmark targets, not proof that the current harness already
passes. When a source finding is verified as a real bug, encode the bug Warden
should find even if the current pipeline misses it, verifies it away, reports a
nearby duplicate, or assigns a different severity. Do not weaken `should_find`
or delete a real bug fixture just to make today's eval run green.

Only remove or avoid a bug fixture when the source finding is not a real,
reachable bug under the skill's criteria. If Warden reports the wrong adjacent
issue, keep the expected assertion focused on the verified bug and use the miss
to improve discovery, verification, merging, or judging later.

## Adding a New Eval

1. Pick an existing skill directory, or create `packages/evals/<skill>/`
2. Add a YAML scenario entry for harness smoke suites or create `packages/evals/<skill>/<scenario>.json`
3. Create checked-in fixture files under `packages/evals/fixtures/<scenario>/`
4. Run `pnpm evals` to verify

If a new category needs a different test skill, add it to `packages/evals/skills/`.
To exercise a built-in directory-format skill, point `skill` at its `SKILL.md`
relative to `packages/evals/`, for example
`../warden/src/builtin-skills/security-review/SKILL.md`.

### Scaffolding From GitHub

Use `pnpm evals:scaffold <github-pr-url>` to create the fixture files and
standalone JSON stub for a PR. By default it copies the PR's base-side files,
which is usually what you want when the PR fixes a vulnerability and the eval
should exercise the vulnerable code.

```bash
pnpm evals:scaffold https://github.com/getsentry/sentry/pull/12345
pnpm evals:scaffold https://github.com/getsentry/sentry/pull/12345 --name sentry-example-authz
pnpm evals:scaffold https://github.com/getsentry/sentry/pull/12345 --side head
```

The scaffold writes a `TODO` `should_find` assertion. That stub is expected to
fail until you replace it with the exact expected finding, and it should not be
committed as-is.

Source-captured fixtures include source context in their paths:
`packages/evals/fixtures/<scenario>/github/<owner>/<repo>/<repo-relative-path>`.
Eval runs copy them into the temp repo as `<scenario>/<repo-relative-path>` so
test output stays focused on the case and original source file. The source
repository is still included in prompt context and `notes.repository`.
Scaffolded and backfilled source fixtures also record `notes.source_ref` and
`notes.source_files`, so maintainers can recreate the captured source state
with:

```bash
git clone https://github.com/<owner>/<repo>.git
git -C <repo> checkout <notes.source_ref>
git -C <repo> show <notes.source_ref>:<notes.source_files[].sourcePath>
```

Hand-written fixtures can stay shorter when the source repository path is not
useful.

Scaffolded GitHub fixtures also copy the source repository's root LICENSE-like
file into `supporting_files`. Supporting files are available in the temp repo
for provenance and context, but are committed before the eval branch so they do
not appear in the review diff. Scaffolding fails when no root license file can
be found at the captured ref.

When a scaffold skips files, it records them in `notes.skipped_files` and prints
them in CLI output. Review that list before committing the eval.

### Guidelines

- **One bug per eval.** Each scenario tests one specific behavior.
- **Make bugs realistic.** Code should look like something a human wrote.
- **Write precise `should_find`.** "null access on user.name from Array.find()"
  is better than "finds a bug."
- **Include `should_not_find`.** If the code has issues the skill should ignore,
  call them out.
- **Keep fixtures small.** 20-80 lines. The agent analyzes hunks, not novels.
- **No custom code per case.** Every eval case is JSON or YAML + fixture files.

## How It Works

1. **Discovery**: Scan `packages/evals/` for YAML suites and JSON scenario directories
2. **Loading**: Parse YAML/JSON, validate with Zod, resolve paths
3. **Git repo**: Copy checked-in fixtures into a temp repo, preserving paths
   under `packages/evals/fixtures/`, copy supporting files onto `main`, and
   commit fixture files on an `eval` branch, so the agent has a real repo to
   explore
4. **Context**: Build `EventContext` from real `git diff main...eval`
5. **Execution**: Run the skill via `runSkill()` with the real SDK pipeline;
   the agent operates in the temp repo with Read/Grep tools
6. **Judgment**: An LLM judge (Sonnet) evaluates findings against assertions
7. **Verdict**: Pass if all required `should_find` are met and no
   `should_not_find` are violated
