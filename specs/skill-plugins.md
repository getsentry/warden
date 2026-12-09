# Plugins

Warden gives you two ways to build a reviewer:

- **A skill** (`SKILL.md`). You write what to look for, and Warden's default
  review does the rest: it picks hunks, groups them, runs the skill as an
  agent on each group, then checks the findings. Use a skill unless you need
  to change how the review runs.
- **A plugin**. Code that changes how the review runs. A review is a few
  steps, and each one is a hook with a default: `select` picks hunks,
  `slice` groups them, `reviewSlice` reviews one group, and `review` runs
  the whole thing. A plugin sets the hooks it wants to change and keeps the
  rest. It can change one step, such as which hunks to skip, or write its
  own `review` and do anything: a quick check first, one pass per file,
  several concerns in one pass, or plain rules.

If the default review does what you want, write a skill.

A hunk is what git gives you: one `@@` block of a file's diff. A slice is
what one `reviewSlice` call reads: one hunk, part of a big one, or nearby
hunks joined together.

Warden's job for a plugin is the parts every reviewer needs: a clean view of
the pull request, code tools, model access with a budget, and checking,
deduping, and posting the findings.

## Status

Each step of the [build order](#build-order) is its own pull request. The
experiments are not built yet.

## Decisions

- The plugin API lands with no change in behavior. The first-party plugins
  are pure ports: each has the same name as the skill it replaces and keeps
  every default hook, so with plugins on it reviews exactly what the
  built-in skill reviews. Better `select` behavior, such as a decision model
  that picks the hunks worth reviewing, is later work.
- Both first-party plugin packages are public and publish to npm with each
  Warden release, so `@sentry/warden` can depend on them.
- Budgets belong where model calls happen, not on the plugin as a whole. See
  [Budgets](#budgets).
- Plugins run on schedule triggers. See [Schedule runs](#schedule-runs).
- Decisions go through `warden.decide`, not `warden.ask`. `ask` stays a
  plain question with a text answer. `decide` takes one state and typed
  questions and returns probabilities, the shape decision models such as
  TypeSafe's Jev use, so a decision model can back it later without changing
  plugins.

## Naming

| What | npm package | Directory | Plugin `name` |
|------|-------------|-----------|---------------|
| Contract | `@sentry/warden-plugin-api` | `packages/warden-plugin-api` | |
| First-party plugin | `@sentry/warden-plugin-<name>` | `packages/warden-plugin-<name>` | `<name>` |
| Third-party plugin | `warden-plugin-<name>` or `@scope/warden-plugin-<name>` | | `<name>` |

`<name>` is the area, such as `security-review`. A plugin is one reviewer, so its
`name` is also the reviewer's name: in `warden.toml`, check runs, findings,
and traces.

## What a plugin looks like

Most plugins change one step. This one skips test files, and keeps the
default review for everything else:

```ts
import { defineWardenPlugin, noul } from '@sentry/warden-plugin-api';

export default defineWardenPlugin({
  name: 'security',
  // The package directory, where the plugin's own skills/ live.
  root: import.meta.url,
  // The skill the default reviewSlice runs on each slice.
  skill: 'security-review',

  select(hunk, file) {
    return !file.path.includes('/test/');
  },
});
```

A plugin that needs its own flow writes `review`. It can still call the
other hooks, so the flow stays easy to follow:

```ts
import { defineWardenPlugin, noul } from '@sentry/warden-plugin-api';
import { z } from 'zod';

export default defineWardenPlugin({
  name: 'security-quick',
  root: import.meta.url,
  skill: 'security-review',
  // The plugin's own settings. Any object with a `parse` method works, such
  // as a zod schema.
  options: z.object({ quickCheck: z.boolean().default(true) }),

  async review(pr, warden) {
    const findings = [];
    for (const file of pr.files) {
      if (warden.options.quickCheck) {
        const { answers } = await warden.decide({
          state: { path: file.path, diff: file.hunks.map((hunk) => hunk.lines.join('\n')).join('\n') },
          questions: { risky: noul('The changes to this file could introduce a security bug') },
          // What to use when the model fails or its answer does not parse.
          fallback: { risky: 1 },
        });
        if (answers.risky.noul < 0.1) continue;
      }
      const hunks = file.hunks.filter((hunk) => !hunk.reviewedBefore && this.select(hunk, file));
      for (const slice of await this.slice(file, hunks, warden)) {
        findings.push(...(await this.reviewSlice(slice, warden)));
      }
    }
    return { findings: await warden.verify(findings) };
  },
});
```

The default `review` is this loop, from
`packages/warden-plugin-api/src/review.ts`:

```ts
async function review(this: WardenPlugin, pr: ReviewPullRequest, warden: WardenToolkit<unknown>): Promise<ReviewResult> {
  const slices: ReviewSlice[] = [];
  for (const file of pr.files) {
    const hunks = file.hunks.filter((hunk) => !hunk.reviewedBefore && this.select(hunk, file));
    slices.push(...(await this.slice(file, hunks, warden)));
  }
  const found = await Promise.all(slices.map((slice) => this.reviewSlice(slice, warden)));
  return { findings: await warden.verify(found.flat()) };
}
```

A test keeps this copy the same as the code.

| Hook | Does | Default |
|------|------|---------|
| `select(hunk, file)` | keep or skip a hunk | keep every hunk |
| `slice(file, hunks, warden)` | group a file's kept hunks into slices | `warden.slice(file, hunks)`: split big hunks, join nearby small ones |
| `reviewSlice(slice, warden)` | review one slice and return findings | `warden.runSkill(this.skill, slice)`: run the plugin's skill as an agent, and return its findings when it reviewed the slice |
| `review(pr, warden)` | review the pull request and return findings | the loop above |

- A plugin is one reviewer. A `[plugins.<name>]` section in `warden.toml`
  loads it and turns it on. See [Configuration](#configuration).
- `review` runs once per run, not once per hunk. The default reviews all
  slices at the same time; Warden limits how many model calls run at once.
- Write hooks as methods, not arrow functions, so `this` is the plugin.
- A plugin can ship `SKILL.md` files and other prompt files in its package.
  `skill` and `warden.runSkill` look in its `skills/` directory first.
- `@sentry/warden-plugin-api` holds only types, the default hooks,
  `defineWardenPlugin`, and validation. Plugins depend on it, never on
  `@sentry/warden`.
- `defineWardenPlugin` checks the name and shape when the module loads, so a
  bad plugin fails at startup, not mid-run. Two loaded plugins cannot share a
  name.
- To try two versions of a reviewer side by side, such as in an experiment,
  publish them as two plugins with different names.

## What Warden gives a reviewer

### The pull request (`pr`)

What Warden lets through, already filtered by triggers, ignore rules, and
size limits. A reviewer never sees a file the config excludes.

| Field | Is |
|-------|----|
| `pr.title`, `pr.body`, `pr.base`, `pr.head` | the pull request and its two commits |
| `pr.scheduled` | true on a schedule run. See [Schedule runs](#schedule-runs) |
| `pr.files` | changed files: path, status, language, and hunks |
| `file.hunks` | diff hunks, each with line numbers, lines, and `reviewedBefore` |
| `file.before()`, `file.after()` | the whole file on each side, read when asked. `before()` is rebuilt from `after()` and the diff, so it needs no git history and follows renames |

`reviewedBefore` is true when an earlier run already reviewed the hunk with
this reviewer. The default `review` skips those hunks before it calls
`select`. `pr.files` still holds them, so a plugin with its own `review` sees
every hunk and decides for itself.

### The toolkit (`warden`)

| Member | Does |
|--------|------|
| `warden.readFile(path)` | reads a file at the head commit: `{ ok: true, text }`, or `{ ok: false, reason }` when it is missing, ignored, outside the repo, or too large |
| `warden.search(text)` | finds lines with `text` at the head commit, within the ignore rules: `{ matches, truncated }` |
| `warden.ask(question, options)` | asks a model one question, with no tools |
| `warden.decide(request)` | asks typed questions about one state in one call, and returns an answer with probabilities for each |
| `warden.runAgent(prompt, options)` | runs a prompt as an agent that can read the repo |
| `warden.slice(file, hunks)` | splits big hunks and joins nearby small ones, the way Warden does for skills |
| `warden.runSkill(skill, slice)` | reviews one slice with a skill's agent, the way Warden does for skills, and says whether it was `reviewed`, `skipped`, or `failed` |
| `warden.verify(findings, skill)` | Warden's check of a reviewer's findings: merge duplicates, drop the ones a second look does not confirm, and join one problem found in several places |
| `warden.log(...)` | adds a line to the reviewer's trace |
| `warden.spent()` | what this reviewer has spent on models so far: `{ inputTokens, outputTokens, costUSD }` |
| `warden.options` | the plugin's own settings from `warden.toml`, already checked |
| `warden.models` | the model settings that apply to this reviewer: `agent` (model, turns, effort) and `auxiliary` (the cheaper model for one-off questions) |
| `warden.settings` | the shared settings that apply to this reviewer, such as `paths`, `failOn`, `minConfidence`, and `verification` |

- `warden.slice` and `warden.runSkill` are the default `slice` and
  `reviewSlice`. Hunks passed to `warden.slice` must come from `file.hunks`.
  `warden.runSkill` takes any slice for a file in `pr.files`, including one
  a plugin built itself.
- `skill` is looked up in the plugin's own `skills/` directory first (the
  plugin passes its package directory as `root`), then as a built-in skill
  name or a path.
- `warden.runSkill` says what happened to the slice:
  `{ status: 'reviewed', findings }`, `{ status: 'skipped', reason }` when
  the skill's own filter left it out before any model call, or
  `{ status: 'failed', code, message }` when the agent could not review it.
  `code` is Warden's error code, such as `max_turns`, `provider_unavailable`,
  or `aborted`. Warden records skipped and failed slices in the report, so the
  default `reviewSlice` returns no findings for them. One failed slice does not
  stop the others, and when every slice the agent tried failed, the run fails.
  `runSkill` throws only when the whole run must stop, such as a wrong model
  login.
- `warden.verify` checks findings against the skill you name, the plugin's
  `skill` when you name none, or a generic "is this a real problem" bar when
  the plugin has no skill. The second look is skipped when `verification` is
  off; merging duplicates still runs.
- `warden.ask` returns the model's answer as text. `warden.runAgent` returns
  the agent's final answer as text. Both throw when the model call fails,
  after Warden's retries. Auth and provider failures also count toward the
  run's stop switch, the same as for skills.
- `warden.decide` takes `state` (text, or an object shown as JSON),
  `questions` by name, and optional `fallback`, `model`, `effort`, and
  `kind`:
  - Questions are `choice(instructions, criteria)` (pick a label),
    `score(instructions, criteria)` (place the state on levels from 0 up),
    and `noul(instructions)` (how likely a statement is to be true). Image
    questions are left out until a reviewer needs them.
  - A choice answer has `choice`, `probabilities` per label, and
    `confidence`, the chosen label's probability. A score answer has
    `score`, the expected level, `probabilities` per level, and
    `confidence`. A noul answer has `noul`, from 0 to 1. Answers come back
    under the questions' names.
  - Today the auxiliary model answers. Warden asks it for a probability per
    option, scales them to add up to 1, and reads the answer from them. A
    backend for a decision model can replace this without changing plugins.
  - With `fallback`, a safe answer per question, `decide` returns it with
    `fallback: true` and `confidence: 0` when the call fails or the answer
    does not parse. It still throws when the whole run must stop: a wrong
    model login, a bad model name, an abort, or the stop switch. A plugin's
    own `model` is checked when it decides, since preflight checks only the
    configured models.
  - A malformed request throws before any model call: no questions, fewer
    than two labels or levels, or a fallback that does not fit its question.
  - Each call gets a `reviewer.decide` span. Its cost goes to `spent()` and
    the report under `decide`.
- A successful `ask` or `decide` resets the stop switch's count of provider
  failures in a row, the same as an agent run.
- Errors are loud. A tool returns a result with a reason for normal outcomes,
  such as a missing file, and throws for real failures, such as git failing
  or hunks that did not come from `pr.files`. Warden logs findings it drops
  for pointing outside the changed files.

### Budgets

A budget applies where a model call happens, not to the plugin as a whole.
A plugin that never calls a model needs none.

- **Agent loops** (`warden.runAgent`, and `warden.runSkill`, which the
  default `reviewSlice` uses) stop at `maxTurns`. It comes from the same
  shared settings as the model: the trigger, then `[plugins.<name>.agent]`,
  then `[defaults.agent]`. A plugin can ask `runAgent` for fewer turns, never
  more.
- **One-off questions** (`warden.ask`), **decisions** (`warden.decide`), and **verification** are single model
  calls with no turns. Their cost is recorded like every other call.
- **The whole run** keeps its shared limit on model calls at once and its
  stop switch (abort and the provider circuit breaker).
- **A plugin's own cost limit** is the plugin's choice. It reads
  `warden.spent()` before its next model call and stops when it is past a
  limit it takes from its own `options`. Warden does not cap a plugin's
  total cost.

Every agent loop wraps up at its turn limit without any setup. The agent
hears nothing about its budget until the limit is near. Then it is warned
to finish, and if it is still calling tools at the limit, it gets one more
turn without tools, and that answer is the loop's result. The loop fails with
`max_turns` only when that last turn still calls tools or returns nothing.
This lives in the Pi runtime, so `warden.runAgent`, `warden.runSkill`,
verification, and auxiliary tool loops all get it. The Claude runtime's SDK
enforces `maxTurns` itself: there is no warning or extra turn, and the loop
fails with `max_turns`. A cost limit per agent loop can join the same check
later, as a sibling of `maxTurns` in the same `agent` settings.

### Schedule runs

A plugin with a `schedule` trigger runs the same `review` as on a pull
request. Warden builds `pr` the same way it does for skills on a schedule:

- `pr.scheduled` is true. `pr.title` is "Scheduled Analysis", `pr.body` is
  empty, and `pr.base` and `pr.head` are the same commit.
- `pr.files` are the files in the trigger's `paths`, after ignore rules and
  size limits. Each one is an added file with one hunk that holds the whole
  file. `file.before()` returns nothing.
- `reviewedBefore` is always false, and nothing is recorded for a next push.
- Findings go into the trigger's GitHub issue, not comments or a check run.

So the default `review` reviews every file in scope. A plugin that wants a
different view on a schedule checks `pr.scheduled`. Like skills, a plugin
with a schedule trigger must set `paths`.

### What the reviewer returns

- `findings`: the same finding shape skills produce (severity, title,
  description, location).
- `covered`: optional. The files and hunks the reviewer actually looked at,
  as files from `pr.files` with fewer hunks. It defaults to every hunk in
  `pr.files`. Warden uses it to decide what the next push can skip.

Incremental review records a whole run or nothing: the next push skips the
hunks of a recorded run. So a run that leaves any hunk out of `covered` is
not recorded, and the next push reviews the whole pull request again, not
just the hunks left out. Warden logs this, with the count.

## What stays in Warden

Whatever a reviewer does, these run outside its hooks:

- **Before it runs:** triggers, ignore rules, size limits, and the config
  that turns it on.
- **Models:** reviewers call models only through `warden`. Warden holds the
  keys, picks the model unless the reviewer asks for one, enforces the
  budget, retries, and records cost per reviewer. See [Budgets](#budgets).
- **After it returns:** Warden checks the findings' shape, drops and counts
  any finding that points outside the pull request's changed files, and
  fails the run when every slice the agent tried failed. It applies
  `reportOn`, `minConfidence`, and `maxFindings`, dedupes against other
  reviewers and existing comments, posts comments and the check run, and
  records what was covered so the next push can skip it.
- **Traces:** the reviewer gets a span with the plugin name, and
  every model call inside it is a child span.

Two steps sit inside the default `review` instead, because they need the
reviewer's findings before Warden sees them:

- `warden.verify` merges a reviewer's own duplicate findings before the
  second look, so Warden does not pay to check the same finding twice.
  Dedupe across reviewers still happens after.
- The second look itself is a tool, not a fixed step. The default `review`
  calls `warden.verify`, and a plugin with its own `review` calls it when it
  wants to.

## Build order

1. **Plugin API** (getsentry/warden#617). `@sentry/warden-plugin-api`: the
   reviewer types, `defineWardenPlugin`, and the default hooks, including the
   default `review` loop.
2. **Reviewer entry point** (getsentry/warden#619). The `warden` toolkit,
   `runReviewer`, and `runLocalReviewer`. A `SKILL.md` skill runs through a
   built-in reviewer whose hooks are all defaults, so plugins and skills
   share one code path.
3. **The two first-party plugins** (getsentry/warden#628).
   `@sentry/warden-plugin-security-review` and
   `@sentry/warden-plugin-code-review` set `skill` and keep every default
   hook, so they change nothing about a review. Each is named after the
   skill it replaces. Until a plugin replaces the built-in skill of the same name, its
   skill files must match the built-in skill, which a test checks. The evals
   run each plugin when plugins are on and the built-in skill when they are
   off.
4. **Load from `warden.toml`** (getsentry/warden#624): the
   `[plugins.<name>]` section, shared settings, `options`, and schedule
   triggers. Both first-party plugins are bundled into `@sentry/warden` and
   the action. A plugin's check run and findings are named after the plugin,
   which is the name of the skill it replaces. The incremental fingerprint
   includes the plugin, so the first run after switching from the built-in
   skill still reviews everything once.
5. **Docs** (getsentry/warden#629): the plugins page on the docs site.
6. **Experiments.** Each is a variant of one of those reviewers (see
   [Planned experiments](#planned-experiments)).
7. **Decisions** (getsentry/warden#634). `warden.decide` with `choice`,
   `score`, and `noul` questions, answered by the auxiliary model. No change
   in how reviews run.

## Configuration

Each plugin gets its own section in `warden.toml`. The section loads the
plugin, holds the settings every reviewer shares, and holds the plugin's own
settings under `options`:

```toml
[plugins.security-review]
# Optional. Defaults to @sentry/warden-plugin-<name>.
package = "@sentry/warden-plugin-security-review"

# Shared settings. Same names and meaning as on [[skills]] today.
paths = ["src/**"]
ignorePaths = ["src/vendor/**"]
failOn = "high"
reportOn = "medium"
minConfidence = "medium"

[plugins.security-review.agent]
model = "anthropic/claude-sonnet-4-6"

[[plugins.security-review.triggers]]
type = "pull_request"
actions = ["opened", "synchronize"]

# The plugin's own settings. Checked by the plugin's `options` schema.
[plugins.security-review.options]
quickCheck = true
```

- **Shared settings are Warden's job.** Triggers, `paths`, `ignorePaths`,
  `failOn`, `reportOn`, `minConfidence`, `maxFindings`, `incremental`,
  `verification`, and the `agent` and `auxiliary` model settings mean the
  same thing for a plugin as for a skill. Warden reads them, applies the
  ones it owns (paths before the reviewer runs, the output settings after),
  and hands the rest to the reviewer as `warden.settings` and
  `warden.models`. No plugin parses or enforces these itself.
- **Model settings fall back like they do today:** the trigger, then the
  plugin section, then `[defaults]`. `warden.ask` and `warden.runAgent` use
  them unless the reviewer asks for something else, so a plugin works with
  whatever provider and model the repo already set up.
- **Plugin settings are the plugin's job.** Everything under `options` goes
  to the plugin's `options` schema when the config loads. A bad value fails
  the run at startup with the plugin name and the key, not mid-review. The
  reviewer reads the checked result as `warden.options`. A plugin with no
  `options` schema rejects an `options` section.
- **On and off.** A plugin section turns its reviewer on. Removing the
  section turns it off. There is nothing to pick inside a plugin.
- **One name.** The section name must match the plugin's `name`, and it
  cannot also be the name of a `[[skills]]` entry, because both become the
  check run name.
- **Schedule triggers need `paths`.** As for skills, a section with a
  `schedule` trigger must say which files it reviews.

## Registration and trust

- First-party `@sentry/warden-plugin-*` plugins are bundled into
  `@sentry/warden` and the action. Their version is the Warden version.
  A first-party section cannot set `version`.
- Third-party plugins need an exact version in their section, such as
  `version = "1.4.2"`, because the action has no lockfile. The action
  installs them with `npm install --ignore-scripts` into a cache keyed by
  `name@version`, under `WARDEN_STATE_DIR` or `~/.local/warden`. Offline, a
  plugin that is not in the cache fails the run.
- The CLI uses the project's `node_modules` when the package is there, so the
  project's lockfile pins it. The version there must match the section.
  Otherwise it uses the same install cache.
- Warden loads every plugin and checks its `options` before any review
  starts, so a missing package or a bad option fails the run up front.

A plugin runs with the same access as Warden. In a repo's own `pull_request`
workflow that adds no new access: a branch that can change `warden.toml` can
also change the workflow, and fork pull requests get no secrets. An
org-required workflow with a base config is different: the repo cannot
change the workflow, but its `warden.toml` comes from the pull request head.
So with a base config, only plugins that the base config names run code. A
plugin named only in the repo `warden.toml` does not load, and the plugin's
`options` come from the base config. This matches the existing rule that
repo config cannot weaken org-enforced base skills.

Remote git skills (`remote = "owner/repo"`) stay markdown only.

## Caching and telemetry

- Warden skips code that an earlier run already reviewed. The key it uses
  (`action/incremental.ts`) includes the Warden version, which covers
  first-party plugins. Plugins also add their package, version, and options,
  so upgrading a plugin or changing its options reviews everything again.
- A reviewer's `covered` list is what gets recorded. A reviewer that skips a
  file on a model's say-so should leave it out of `covered`, so the next push
  looks again.
- When a run cannot be recorded for the next push, such as after a failed
  hunk, Warden logs why, so repeated full reviews of the same unchanged code
  show up in the action log.
- The `skill.run` span carries `warden.plugin.name` and, for third-party
  plugins, `warden.plugin.version`.

## Measuring

A reviewer is judged on what it finds, then on what it costs.

- **Findings:** the reviewer's evals must find the same issues as the
  built-in skill it replaces. With `WARDEN_EVAL_PLUGINS=on` (the default),
  the security and code-review evals register the plugin. With `off`, they
  run the built-in skill with no plugins. The Security Review Evals and Code
  Review Corpus Evals workflows take a `plugins` input, and Sentry Evals
  records it in run metadata, so two dispatches of the same ref compare
  directly.
  `orchestrated` runs the experimental
  `@sentry/warden-plugin-security-review-orchestrated` reviewer in the
  security evals. The Security Review Evals workflow also takes `sample`, a
  number of evenly spaced cases to run instead of the whole corpus.
- **Cost and time:** the same evals record cost and duration per arm. For a
  wider view, production `skill.analyze_hunk` spans show cost and findings by
  file path, so a rule can be checked against what it would have skipped.

A variant that finds less is out, even if it costs less.

## Planned experiments

Production traces from early December 2026 show where review money goes. Most
of it is spent on hunks that end with no findings. A file split into several
hunks is read once per hunk, a hunk that several skills match is read once
per skill, and a few long `code-review` runs cost a large share. Each
experiment is a reviewer variant that targets one of these:

| Experiment | How the reviewer does it |
|------------|--------------------------|
| Skip what can never matter | drop tests, fixtures, vendored code, and migrations, as a `select` hook, with the default `review` |
| Quick check before review | `warden.decide` whether each file could contain what the reviewer looks for, then the default steps on the yes files |
| One pass per file | one `warden.runAgent` per file, with all of its hunks, instead of one per hunk |
| Several concerns in one pass | one reviewer that reads each file once and checks it for several concerns, such as security and bugs |
| Findings a rule can prove | rule findings added to the reviewer's own |

### Quick check before review

A cheap model answers one question for each file: could this change contain
the kind of problem this reviewer looks for? A "no" skips the review. The
exact question is still open.

- Cheap rules run first and cost nothing. Only the files they keep get
  checked.
- If the check fails, the reviewer reviews. It never skips on an error.
- The answer comes from a model, so a skipped file stays out of `covered` and
  is checked again on the next push.

A "no" that was wrong is a missed finding. Compare the evals with the check
on and off. Savings are the review cost skipped minus the cost of the checks.

### Fewer, bigger reviews

Today each skill starts a fresh agent for every hunk. Two variants to test:

- One pass per file: one review per file, instead of one per hunk.
- Several concerns in one pass: a reviewer reads a file once, then checks it
  for each concern, or asks a narrow question for each.

A bigger review can miss things because the model's attention is spread
thinner, so compare the code-review and security-review evals for each
variant.
