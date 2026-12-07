# Skill Plugins

A plugin is an npm package that ships skills and, optionally, code that runs
alongside them. Markdown steers the model. Code does the parts that do not
need a model, such as skipping hunks the skill would never report on.

Skills without code keep working as they do today: local `.agents/skills`,
remote `remote = "owner/repo"` skills, and built-in skills.

## Status

Built:

- `@sentry/warden-plugin-api`: the contract and `defineWardenPlugin`.
- `@sentry/warden-plugin-security`: the `security-review` skill and its
  `select` hook.
- `@sentry/warden-plugin-code-review`: the `code-review` skill and a `select`
  hook that skips comment-only hunks.
- Each plugin will replace the built-in skill of the same name. Until then its
  skill files must match the built-in skill, which a test checks.
- Registration through the SDK: `runSkill` and `runLocalSkill` take
  `plugins`. The evals register the plugins this way.

Not built yet: the `chunk`, `review`, and `analyze` hooks, loading plugins
named in `warden.toml`, and bundling first-party plugins into the action.
Two planned experiments build on plugins; see [Planned experiments](#planned-experiments).

## Naming

| What | npm package | Directory | Plugin `name` |
|------|-------------|-----------|---------------|
| Contract | `@sentry/warden-plugin-api` | `packages/warden-plugin-api` | |
| First-party plugin | `@sentry/warden-plugin-<name>` | `packages/warden-plugin-<name>` | `<name>` |
| Third-party plugin | `warden-plugin-<name>` or `@scope/warden-plugin-<name>` | | `<name>` |

`<name>` is the domain, such as `security`. Skill names stay as they are, so
`@sentry/warden-plugin-security` ships the `security-review` skill.

## Package

```text
packages/warden-plugin-security/
├── package.json      # depends on @sentry/warden-plugin-api
├── skills/
│   └── security-review/
│       └── SKILL.md
└── src/index.ts      # default export: defineWardenPlugin({...})
```

```ts
import { defineWardenPlugin } from '@sentry/warden-plugin-api';

export default defineWardenPlugin({
  name: 'security',
  skills: ['security-review'],
  hooks: { select: selectSecurityHunk },
});
```

- `@sentry/warden-plugin-api` holds only types, `defineWardenPlugin`, and
  validation. Plugins depend on it, never on `@sentry/warden`.
- `defineWardenPlugin` checks the name and hook shapes when the module loads,
  so a bad plugin fails at startup, not mid-run.
- Skills come from the package `skills/` directory, and `skills` lists them.
  A plugin's hooks apply only to those skills, so one plugin cannot change
  how another skill reviews code. Two plugins cannot list the same skill.
- A package with `skills/` and no code is a valid plugin.

## Hooks

Warden reviews a pull request in three steps for each skill. A plugin can
replace all of them, or just one, for the skills it ships:

```text
Warden: triggers, ignore rules, size limits, code already reviewed
  analyze  changed files -> findings     (default: chunk, then review)
    chunk  one file's hunks -> chunks    (default: select, split, merge)
    review one chunk -> findings         (default: run the skill as an agent)
Warden: check findings, verify, dedupe, post comments
```

A chunk is what one review sees: one or more hunks from the same file, with
the lines around them.

| Hook | Replaces | Gets | Returns | Status |
|------|----------|------|---------|--------|
| `select` | nothing; drops hunks before the default `chunk` | one hunk | `false` to skip it | Built |
| `chunk` | how hunks become chunks | one file's hunks | chunks | Planned |
| `review` | the skill step | one chunk | findings | Planned |
| `analyze` | all three steps | the changed files, for all of the plugin's skills that matched | findings | Planned |

### Wrap the default, don't copy it

Every hook except `select` gets a `warden` object as its second argument. It
holds the default for each step, so a plugin can add to it:

- Quick check first: a `review` hook asks a cheap model whether the chunk
  could matter, then calls `warden.review(chunk)` or returns nothing.
- One chunk per file: a `chunk` hook returns one chunk with all of the
  file's hunks.
- One pass for several skills: an `analyze` hook reads each file once and
  reviews it for every skill the plugin ships.

The default `analyze` uses whatever `chunk` and `review` the plugin set, so a
plugin can change one step and keep the rest. A plugin sets each hook at most
once, and never sees another plugin's skills.

### The `warden` object

| Member | Does |
|--------|------|
| `warden.analyze`, `warden.chunk`, `warden.review` | the default steps |
| `warden.runAgent(...)` | runs a prompt as an agent that can read the repo |
| `warden.ask(...)` | asks a model one question, with no tools |
| `warden.readFile(path)` | reads a repo file that the ignore rules allow |
| `warden.skill(name)` | the skill's instructions and a short line on what it looks for |
| `warden.log(...)` | adds a log line to the hook's trace |

### What stays in Warden

Whatever hooks a plugin sets:

- Before the hooks: triggers, ignore rules, size limits, and code already
  reviewed. A plugin only sees what Warden lets through.
- Models: hooks call models only through `warden`. Warden holds the keys,
  picks the model, enforces the budget, retries, and records cost per skill.
- After the hooks: Warden drops and counts any finding that does not name one
  of the plugin's skills or points outside the reviewed lines. Verification,
  dedupe, and comments work as they do now.
- Traces: each hook call gets a span with the plugin and skill name.

### Same answer every time

`select` must give the same answer for the same hunk: no file reads, no
network, no models. That is why its skips never force a full review on the
next push.

`chunk`, `review`, and `analyze` can call models, so their answers can change.
If one of them skips code without reviewing it, the next push reviews that
code again, the same as when a hunk is skipped today for any other reason.

### Build order

1. `review`. It unlocks the quick check and rule-based findings, and moves
   today's agent run behind a function the other steps can reuse.
2. `chunk`. It unlocks one chunk per file.
3. `analyze`. It unlocks one pass for several skills, and needs the first two
   as its defaults.

### `select`

`select` sees each hunk as it is in the patch, before Warden splits big hunks
or merges nearby ones. It should skip only hunks that can never produce a
finding: code the skill's own instructions say to ignore, such as tests,
fixtures, vendored code, and migrations, and changes to comments only. A
wrong skip is a missed finding that nobody sees, so when in doubt, keep the
hunk.

Each hunk has a `commentOnly` flag: true when the change touches only comments or
whitespace. Warden sets it by parsing the old and new file, because a hook
that sees only the hunk cannot tell a comment from a string that looks like
one. Line breaks, Python indentation, and tool comments such as
`@ts-expect-error` or `# noqa` count as code. Warden parses TypeScript and
Python. Other languages are never flagged.

`select` skips are listed in `SkillReport.pluginSelect`, apart from other
skips.

Each new hook ships only with evidence that it helps. A `leads` hook that
added rule matches to the prompt was tried and removed: its rules only helped
when tuned to the eval cases, and its partial hints could mislead the model.

## Registration and trust

`warden.toml` names the plugins to load, the same way it names skills today:

```toml
[[plugins]]
package = "@acme/warden-secrets"
version = "1.4.2"
```

- First-party `@sentry/warden-*` plugins are bundled into `@sentry/warden`
  and the action. Their version is the Warden version.
- Third-party plugins need an exact version, because the action has no
  lockfile. The action installs them with `npm install --ignore-scripts` into
  a cache keyed by `name@version`.
- The CLI uses the project's `node_modules` when the package is there, so the
  project's lockfile pins it. Otherwise it uses the same install cache.
- Skills from a loaded plugin are enabled and configured with `[[skills]]`
  and triggers, as today.

A plugin runs with the same access as Warden. In a repo's own `pull_request`
workflow that adds no new access: a branch that can change `warden.toml` can
also change the workflow, and fork pull requests get no secrets. An
org-required workflow with a base config is different: the repo cannot
change the workflow, but its `warden.toml` comes from the pull request head.
So with a base config, a plugin named only in the repo `warden.toml` loads
its skills as markdown and its code does not run. Code runs for plugins that
the base config names. This matches the existing rule that repo config
cannot weaken org-enforced base skills.

Remote git skills (`remote = "owner/repo"`) stay markdown only.

## Caching and telemetry

- Warden skips code that an earlier run already reviewed. The key it uses
  (`action/incremental.ts`) includes the Warden version, which covers
  first-party plugins. Third-party plugins add `name@version`, so upgrading a
  plugin reviews everything again.
- The `skill.run` span carries `warden.plugin.name` and
  `warden.plugin.skipped_hunks` when a plugin's `select` hook ran.
  Third-party plugins add `warden.plugin.version`.

## Measuring

A hook is judged on two things: what it saves and what it misses.

- Savings: run the hook over the file paths of production
  `skill.analyze_hunk` spans for the skill, and sum the hunk count and
  duration of the paths it skips. The same spans carry
  `warden.finding.count`, so findings on skipped paths are the misses.
- Misses: the skill's evals must find the same issues. With `WARDEN_EVAL_PLUGINS=on`
  (the default), the security and code-review evals register the plugin and
  run its skill. With `off`, they run the built-in skill with no plugins. The
  skill files match, so only the hook differs. The Security Review Evals and
  Code Review Corpus Evals workflows take a `plugins` input, and Sentry Evals
  records it in run metadata, so two dispatches of the same ref compare
  directly.

## Planned experiments

Production traces from early December 2026 show where review money goes. Most
of it is spent on hunks that end with no findings. A file split into several
hunks is read once per hunk, a hunk that several skills match is read once
per skill, and a few long `code-review` runs cost a large share. The
experiments below target that. Each ships only if the skill's evals still find
the same issues. Lower cost alone is not enough.

| Experiment | Hook | How |
|------------|------|-----|
| Quick check before review | `review` | `warden.ask` whether the chunk could matter, then `warden.review(chunk)` or nothing |
| One chunk per file | `chunk` | one chunk with all of the file's hunks |
| One pass for several skills | `analyze` | one `warden.runAgent` per file for every skill the plugin ships |
| Findings a rule can prove | `review` | rule findings added to `warden.review(chunk)` |

### Quick check before review

A cheap model answers one question for each skill and chunk: could this
change contain the kind of problem the skill looks for? A "no" skips the
review. The exact question is still open.

- `select` runs first and costs nothing. Only the hunks it keeps get checked.
- If the check fails, Warden reviews. It never skips on an error.
- Checking a whole file at once needs the one-chunk-per-file `chunk` hook.
- The answer comes from a model, so a skipped chunk is reviewed again on the
  next push.

Measuring: a "no" that was wrong is a missed finding. Compare the evals with
the check on and off. Savings are the review cost skipped minus the cost of
the checks.

### Fewer, bigger reviews

Today each skill starts a fresh agent for every hunk. Two changes to test:

- One chunk per file: one review per skill and file, instead of one per hunk.
- One pass for several skills: an `analyze` hook reads a file once, then
  checks it for each skill, or asks each skill a narrow question. It covers
  only the skills one plugin ships, so running two skills in one pass means
  one plugin ships both.

Measuring: compare the code-review and security-review evals for each
variant. A bigger review can miss things because the model's attention is
spread thinner, so a variant that finds less is out even if it costs less.

Each experiment is its own plugin variant. The evals run with the variant or
with the plain plugin, so only the hook differs.

Separate from plugins: when a run cannot be used to skip code next time, such
as after a failed hunk, Warden drops it without saying why. It should log the
reason, so repeated full reviews of the same unchanged code can be traced.
