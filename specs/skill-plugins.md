# Skill Plugins

A plugin is an npm package that ships skills and, optionally, code that runs
alongside them. Markdown steers the model. Code does the parts that do not
need a model: skipping hunks the skill can only return nothing for, picking a
model tier, or reporting a finding a rule can prove.

Skills without code keep working as they do today: local `.agents/skills`,
remote `remote = "owner/repo"` skills, and built-in skills.

## Status

Built:

- `@sentry/warden-plugin-api`: the contract and `defineWardenPlugin`.
- `@sentry/warden-plugin-security`: the `security-review` skill and its
  `select` hook.
- `@sentry/warden-plugin-code-review`: the `code-review` skill and a `select`
  hook that skips inert hunks.
- Each plugin will replace the built-in skill of the same name. Until then its
  skill files must match the built-in skill, which a test checks.
- Registration through the SDK: `runSkill` and `runLocalSkill` take
  `plugins`. The evals register the plugins this way.

Not built yet: the `units`, `review`, and `run` hooks and their `ctx`,
loading plugins named in `warden.toml`, and bundling first-party plugins into
the action.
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

A skill run has three stages. A plugin can replace the whole run, or one of
the two stages inside it, for the skills it lists:

```text
Warden: event, triggers, scan policy, ignore, incremental skips
  run      files -> findings                  (default: units, then review)
    units  one file's hunks -> review units   (default: select, split, coalesce)
    review one review unit -> findings        (default: one agent loop)
Warden: finding checks, verification, dedupe, report, baseline
```

| Hook | Replaces | Input | Output | Status |
|------|----------|-------|--------|--------|
| `select` | nothing; filters the default `units` | raw hunk | `false` to skip the hunk | Built |
| `units` | hunking | one file's raw hunks | review units | Planned |
| `review` | the skill step | one review unit | findings | Planned |
| `run` | the whole run | every prepared file, for all of the plugin's matched skills | findings | Planned |

Each default is a plain function that Warden also hands to the plugin
through `ctx`: `ctx.units(file)`, `ctx.review(unit)`, and `ctx.run(files)`.
A plugin wraps the default instead of copying it. A triage experiment is a
`review` hook that asks a cheap model first and then calls
`ctx.review(unit)`. A per-file experiment is a `units` hook that returns one
unit per file. The default `run` calls whatever `units` and `review` resolve
to, so a plugin that sets only `units` still gets the default review.

A plugin sets at most one hook per stage. `run` is called once per event with
all of the plugin's skills that the event matched, so a plugin that lists
several skills can explore a file once for all of them. A plugin never sees
another plugin's skills.

### What Warden keeps

These stay in Warden whichever hooks a plugin sets:

- Before: triggers, scan policy, `ignore`, size budgets, and the incremental
  skip set. A plugin only sees files and hunks Warden already allowed.
- Model access: hooks call models only through `ctx`, never directly. Warden
  owns credentials, the model tiers, the run budget, retries, cancellation,
  and usage and cost accounting, so spend stays visible per skill.
- After: Warden checks every returned unit and finding against its schema. A
  finding must name one of the plugin's skills and lines inside the reviewed
  diff, or it is dropped and counted. Verification, dedupe, the report, and
  comments run as they do now.
- Telemetry: each hook call gets a span (`plugin.run`, `plugin.units`,
  `plugin.review`) with `warden.plugin.name` and the skill.

### Purity and baselines

`select` stays pure: no I/O and no model calls, so its answer depends only on
the hunk and its file, and its skips never block an incremental baseline.

`units`, `review`, and `run` are async and can call models through `ctx`. Their
results can change from run to run. A unit they drop without review blocks an
incremental baseline, the same way `hunkGate` skips do, unless the hook
reports it as a deterministic skip.

### Context

`ctx` is a Warden-owned object. Every hook except `select` gets it:

| Member | For |
|--------|-----|
| `ctx.units`, `ctx.review`, `ctx.run` | the default stages, to wrap |
| `ctx.agent(...)` | an agent loop with the repo tools, a skill prompt, and a model tier |
| `ctx.complete(...)` | one model call without tools, such as triage |
| `ctx.readFile(path)` | read-only repo access, inside the scan policy |
| `ctx.skill(name)` | the skill's instructions and its scope: what it looks for and never reports |
| `ctx.log` | log lines and span attributes on the current hook span |

A review unit is a Warden type: a file, one or more hunks with context, and the
lines it covers. `units` builds units only from the hunks it was given.

### Build order

1. `review` with `ctx.review`, `ctx.complete`, and `ctx.skill`. This unlocks
   triage and rule-proven findings, and it moves the agent loop behind a
   function that the other stages reuse.
2. `units` with `ctx.units`. This unlocks per-file units.
3. `run` with `ctx.run` and `ctx.agent`. This unlocks cross-skill
   orchestration, and it needs the first two as its defaults.

### `select`

`select` sees each hunk as the patch has it, before Warden splits large
hunks and joins nearby ones. It skips only guaranteed waste: hunks the skill's
own instructions return nothing for, such as test-only, fixture, vendored, and
migration code, and hunks that change no code. A skip removes the model call,
so a wrong skip is a silent miss. When a rule is not certain, the hunk goes to
the model.

The hunk view carries `inert`: true when Warden lexed both versions of the
file and the hunk changes only comments or insignificant whitespace.
Line breaks, Python indentation, and directive comments such as
`@ts-expect-error` or `# noqa` count as code. Warden lexes TypeScript and
Python only; any other file, and anything the lexer cannot follow, is not
inert. A hook cannot tell a comment from a string line that looks like one,
so plugins use `inert` instead of their own comment rules.

A `select` answer depends only on the hunk and its file, so the same hunk is
skipped on every run. Its skips are reported in `SkillReport.pluginSelect`, not
`hunkGate`, and do not stop a run from being an incremental baseline.

Each new hook needs evidence that it helps before it ships. A `leads` hook
that added rule matches to the hunk prompt was tried and removed: its rules
had to be tuned to the eval corpus to matter, and the evidence it gave the
model was partial and could bias it.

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

- The incremental fingerprint (`action/incremental.ts`) already includes the
  Warden version, which covers first-party plugins. Third-party plugins add
  `name@version` to it, so a plugin upgrade invalidates old baselines.
- The `skill.run` span carries `warden.plugin.name` and
  `warden.plugin.skipped_hunks` when a plugin's `select` hook ran.
  Third-party plugins add `warden.plugin.version`.

## Measuring

A `select` hook is judged on two things: what it saves and what it misses.

- Savings: run the hook over the file paths of production
  `skill.analyze_hunk` spans for the skill, and sum the hunk count and
  duration of the paths it skips. The same spans carry
  `warden.finding.count`, so findings on skipped paths are the misses.
- Recall: the skill's evals must not change. With `WARDEN_EVAL_PLUGINS=on`
  (the default), the security and code-review evals register the plugin and
  run its skill. With `off`, they run the built-in skill with no plugins. The
  skill files match, so only the hook differs. The Security Review Evals and
  Code Review Corpus Evals workflows take a `plugins` input, and Sentry Evals
  records it in run metadata, so two dispatches of the same ref compare
  directly.

## Planned experiments

Production spans from early December 2026 show where review spend goes. Most
spend is on hunks that end with no findings. A file split into several hunks
is explored once per hunk. A hunk that several skills match is explored once
per skill, and a few long `code-review` loops cost a large share. Both
experiments below target that. Each one ships only if the skill's evals keep
their recall. Cost and duration alone do not decide.

### 1. Triage model before review

A cheap model answers one question per skill and file, or per hunk: could
this change contain the kind of problem the skill looks for? A "no" skips
the review. The exact question is still open.

It is a `review` hook that calls `ctx.complete` with the skill scope from
`ctx.skill(name)`, then calls `ctx.review(unit)` on a "yes":

- Rule skips (`select`) still run first and cost nothing. Only the units they
  keep reach triage.
- A triage failure means review, never skip.
- Triage per file needs a per-file unit, so it pairs with a `units` hook that
  returns one unit per file.
- Triage skips depend on a model, so they block an incremental baseline.

Measuring: a triage skip is a silent miss. The eval arms are triage on and
off. Recall must not drop. Savings are the review cost of the skipped units
minus the triage cost.

### 2. Fewer, larger review units

Today each skill runs one fresh agent loop per hunk. Two changes to test:

- Group per file: a `units` hook returns one unit per file, with every hunk
  of the file, instead of one unit per split hunk.
- Orchestrate across skills: a `run` hook explores a file once with
  `ctx.agent`, then checks each matched skill's concerns, or hands targeted
  questions to per-skill loops. It covers the skills that one plugin lists.
  Orchestrating skills from different plugins needs a plugin that ships
  all of them.

Measuring: the code-review and security-review evals, per arm. Larger units
can lower recall when the model spreads its attention, so a drop in recall
rules a variant out even when it costs less.

### How they map to hooks

| Experiment | Hook | Wraps |
|------------|------|-------|
| Triage before review | `review` | asks `ctx.complete`, then `ctx.review(unit)` or no findings |
| Group per file | `units` | returns one unit per file from the given hunks |
| Orchestrate across skills | `run` | one `ctx.agent` per file for all the plugin's skills |
| Rule-proven findings (was `findings`) | `review` | adds rule findings to `ctx.review(unit)` |

Each experiment is a plugin variant. The eval arms register the variant or
the plain plugin, so only the hook differs.

Separate from plugins: an incremental baseline is dropped without a log line
when a run has failed, gate-skipped, or content-skipped hunks. Log or record
why, so repeated full reviews of unchanged pushes can be traced.
