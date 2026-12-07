# Plugins

Warden gives you two ways to build a reviewer:

- **A skill** (`SKILL.md`). You write what to look for, and Warden's default
  review does the rest: it picks hunks, groups them, runs the skill as an
  agent on each group, then checks the findings. Use a skill unless you need
  to change how the review runs.
- **A plugin**. Code that changes how the review runs. A review is a few
  steps, and each one is a hook with a default: `select` picks hunks,
  `chunk` groups them, `reviewChunk` reviews one group, and `review` runs
  the whole thing. A plugin sets the hooks it wants to change and keeps the
  rest. It can change one step, such as which hunks to skip, or write its
  own `review` and do anything: a quick check first, one pass per file,
  several concerns in one pass, or plain rules.

If the default review does what you want, write a skill.

Warden's job for a plugin is the parts every reviewer needs: a clean view of
the pull request, code tools, model access with a budget, and checking,
deduping, and posting the findings.

## Status

Built:

- `@sentry/warden-plugin-api`: the contract, the default hooks, and
  `defineWardenPlugin`.
- `@sentry/warden-plugin-security` and `@sentry/warden-plugin-code-review`:
  each ships its skill and an old-style `select` hook that skips hunks the
  skill would never report on. Until a plugin replaces the built-in skill of
  the same name, its skill files must match the built-in skill, which a test
  checks.
- Registration through the SDK: `runSkill` and `runLocalSkill` take
  `plugins`. The evals register the plugins this way.
- The reviewer hooks and the `warden` toolkit. The SDK runs a reviewer with
  `runReviewer` and `runLocalReviewer`, and turns its result into the same
  report a skill produces, so comments, check runs, dedupe, and incremental
  review work the same way.
- Skills run as reviewers. A `SKILL.md` skill runs through a built-in
  reviewer whose hooks are all defaults, so the CLI, the action, and the SDK
  review skills and plugins with the same loop. The default `review` shown
  above is the code that reviews every skill.

The old `select` hook (`hooks.select` next to a `skills` list) is a stopgap.
It reaches into the skill loop instead of being a step of the plugin's own
review. It goes away when the two plugins set the new `select` hook and keep
the default `review`. See [Build order](#build-order).

Not built yet: the `[plugins.<name>]` section in `warden.toml` with
per-plugin `options`, and bundling first-party plugins into the action.

## Naming

| What | npm package | Directory | Plugin `name` |
|------|-------------|-----------|---------------|
| Contract | `@sentry/warden-plugin-api` | `packages/warden-plugin-api` | |
| First-party plugin | `@sentry/warden-plugin-<name>` | `packages/warden-plugin-<name>` | `<name>` |
| Third-party plugin | `warden-plugin-<name>` or `@scope/warden-plugin-<name>` | | `<name>` |

`<name>` is the area, such as `security`. A plugin is one reviewer, so its
`name` is also the reviewer's name: in `warden.toml`, check runs, findings,
and traces.

## What a plugin looks like

Most plugins change one step. This one skips hunks that only touch comments
or tests, and keeps the default review for everything else:

```ts
import { defineWardenPlugin } from '@sentry/warden-plugin-api';

export default defineWardenPlugin({
  name: 'security',
  // The package directory, where the plugin's own skills/ live.
  root: import.meta.url,
  // The skill the default reviewChunk runs on each chunk.
  skill: 'security-review',

  select(hunk, file) {
    if (hunk.reviewedBefore || hunk.commentOnly) return false;
    return !file.path.includes('/test/');
  },
});
```

A plugin that needs its own flow writes `review`. It can still call the
other hooks, so the flow stays easy to follow:

```ts
import { defineWardenPlugin } from '@sentry/warden-plugin-api';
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
        const answer = await warden.ask(`Could ${file.path} have a security bug? Answer yes or no.`);
        if (!answer.toLowerCase().startsWith('yes')) continue;
      }
      const hunks = file.hunks.filter((hunk) => this.select(hunk, file));
      for (const chunk of await this.chunk(file, hunks, warden)) {
        findings.push(...(await this.reviewChunk(chunk, warden)));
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
  const chunks: ReviewChunk[] = [];
  for (const file of pr.files) {
    const hunks = file.hunks.filter((hunk) => this.select(hunk, file));
    chunks.push(...(await this.chunk(file, hunks, warden)));
  }
  const found = await Promise.all(chunks.map((chunk) => this.reviewChunk(chunk, warden)));
  return { findings: await warden.verify(found.flat()) };
}
```

A test keeps this copy the same as the code.

| Hook | Does | Default |
|------|------|---------|
| `select(hunk, file)` | keep or skip a hunk | skip hunks an earlier run already reviewed |
| `chunk(file, hunks, warden)` | group a file's kept hunks into chunks | `warden.chunk(file, hunks)`: split big hunks, join nearby small ones |
| `reviewChunk(chunk, warden)` | review one chunk and return findings | `warden.runSkill(this.skill, chunk)`: run the plugin's skill as an agent |
| `review(pr, warden)` | review the pull request and return findings | the loop above |

- A plugin is one reviewer. A `[plugins.<name>]` section in `warden.toml`
  loads it and turns it on. See [Configuration](#configuration).
- `review` runs once per run, not once per hunk. The default reviews all
  chunks at the same time; Warden limits how many model calls run at once.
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
| `pr.files` | changed files: path, status, language, and hunks |
| `file.hunks` | diff hunks, each with line numbers, lines, `commentOnly`, and `reviewedBefore` |
| `file.before()`, `file.after()` | the whole file on each side, read when asked. `before()` is rebuilt from `after()` and the diff, so it needs no git history and follows renames |

`commentOnly` is true when a hunk changes only comments or whitespace. Warden
sets it by parsing the old and new file, because code that sees only the hunk
cannot tell a comment from a string that looks like one. Line breaks, Python
indentation, and tool comments such as `@ts-expect-error` or `# noqa` count as
code. Warden parses TypeScript and Python. Other languages are never flagged.
Warden parses a file only when a reviewer reads `commentOnly`.

`reviewedBefore` is true when an earlier run already reviewed the hunk with
this reviewer. The default `select` skips those hunks.

### The toolkit (`warden`)

| Member | Does |
|--------|------|
| `warden.readFile(path)` | reads a file at the head commit: `{ ok: true, text }`, or `{ ok: false, reason }` when it is missing, ignored, outside the repo, or too large |
| `warden.search(text)` | finds lines with `text` at the head commit, within the ignore rules: `{ matches, truncated }` |
| `warden.ask(question, options)` | asks a model one question, with no tools |
| `warden.runAgent(prompt, options)` | runs a prompt as an agent that can read the repo |
| `warden.chunk(file, hunks)` | splits big hunks and joins nearby small ones, the way Warden does for skills |
| `warden.runSkill(skill, chunk)` | reviews one chunk with a skill's agent, the way Warden does for skills |
| `warden.verify(findings, skill)` | Warden's check of a reviewer's findings: merge duplicates, drop the ones a second look does not confirm, and join one problem found in several places |
| `warden.log(...)` | adds a line to the reviewer's trace |
| `warden.options` | the plugin's own settings from `warden.toml`, already checked |
| `warden.models` | the model settings that apply to this reviewer: `agent` (model, turns, effort) and `auxiliary` (the cheaper model for one-off questions) |
| `warden.settings` | the shared settings that apply to this reviewer, such as `paths`, `failOn`, `minConfidence`, and `verification` |

- `warden.chunk` and `warden.runSkill` are the default `chunk` and
  `reviewChunk`. Hunks passed to `warden.chunk` must come from `file.hunks`.
  `warden.runSkill` takes any chunk for a file in `pr.files`, including one
  a plugin built itself.
- `skill` is looked up in the plugin's own `skills/` directory first (the
  plugin passes its package directory as `root`), then as a built-in skill
  name or a path.
- `warden.runSkill` records a chunk the agent could not review as failed and
  returns no findings for it, like the default review always has. When every
  chunk the agent tried failed, the run fails.
- `warden.verify` checks findings against the skill you name, the plugin's
  `skill` when you name none, or a generic "is this a real problem" bar when
  the plugin has no skill. The second look is skipped when `verification` is
  off; merging duplicates still runs.
- `warden.ask` returns the model's answer as text. `warden.runAgent` returns
  the agent's final answer as text. Both throw when the model call fails,
  after Warden's retries. Auth and provider failures also count toward the
  run's stop switch, the same as for skills.
- Errors are loud. A tool returns a result with a reason for normal outcomes,
  such as a missing file, and throws for real failures, such as git failing
  or hunks that did not come from `pr.files`. Warden logs findings it drops
  for pointing outside the changed files.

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
  budget, retries, and records cost per reviewer. Today the budget is the
  turn limit, the run's shared limit on model calls at once, and the run's
  stop switch (abort and the provider circuit breaker). There is no cost cap
  per reviewer yet.
- **After it returns:** Warden checks the findings' shape, drops and counts
  any finding that points outside the pull request's changed files, and
  fails the run when every chunk the agent tried failed. It applies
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

1. **Reviewer hooks.** `review`, `select`, `chunk`, and `reviewChunk`, each
   with a default, and the `warden` toolkit: `runSkill`, `chunk`, `verify`,
   `ask`, `runAgent`, and file access. The default `review` is a short loop
   over the other hooks.
2. **Skills run as reviewers.** A `SKILL.md` skill runs through a built-in
   reviewer whose hooks are all defaults, so plugins and skills share one
   code path.
3. **Port the two plugins.** The security and code-review plugins set
   `select` to their current rules and keep the default `review`. Behavior
   and evals should not change. Then remove the old `select` hook. Their check runs
   change from `security-review` and `code-review` to the plugin names, so
   the first run after the switch reviews everything again.
4. **Experiments.** Each is a variant of one of those reviewers (see
   [Planned experiments](#planned-experiments)).
5. **Load from `warden.toml`**: the `[plugins.<name>]` section, shared
   settings, and `options`. Bundle first-party plugins into the action.

## Configuration

Each plugin gets its own section in `warden.toml`. The section loads the
plugin, holds the settings every reviewer shares, and holds the plugin's own
settings under `options`:

```toml
[plugins.security]
package = "@sentry/warden-plugin-security"

# Shared settings. Same names and meaning as on [[skills]] today.
paths = ["src/**"]
ignorePaths = ["src/vendor/**"]
failOn = "high"
reportOn = "medium"
minConfidence = "medium"

[plugins.security.agent]
model = "anthropic/claude-sonnet-4-6"

[[plugins.security.triggers]]
type = "pull_request"
actions = ["opened", "synchronize"]

# The plugin's own settings. Checked by the plugin's `options` schema.
[plugins.security.options]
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

## Registration and trust

- First-party `@sentry/warden-plugin-*` plugins are bundled into
  `@sentry/warden` and the action. Their version is the Warden version.
- Third-party plugins need an exact version in their section, such as
  `version = "1.4.2"`, because the action has no lockfile. The action installs them with `npm install --ignore-scripts` into
  a cache keyed by `name@version`.
- The CLI uses the project's `node_modules` when the package is there, so the
  project's lockfile pins it. Otherwise it uses the same install cache.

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
  first-party plugins. Third-party plugins add `name@version`, so upgrading a
  plugin reviews everything again.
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
| Skip what can never matter | drop tests, fixtures, vendored code, migrations, and comment-only hunks, as a `select` hook (today's rules), with the default `review` |
| Quick check before review | `warden.ask` whether each file could contain what the reviewer looks for, then the default steps on the yes files |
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
