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

Not built yet: loading plugins named in `warden.toml`, bundling first-party
plugins into the action, model tiers for `select`, and the `findings` hook.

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

Hooks get Warden-owned, read-only views and return plain data. They do not
call models, the network, or the environment, and their answer depends only
on their input.

| Hook | Input | Output | Status |
|------|-------|--------|--------|
| `select` | raw hunk | `false` to skip the hunk | Built. Model tiers and replacing the hardcoded `integrity-review` gate in `sdk/integrity-gate.ts` come next |
| `findings` | hunk | findings that a rule proves without a model, such as a verified secret | Later |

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
