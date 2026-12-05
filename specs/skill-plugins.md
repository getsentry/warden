# Skill Plugins

A plugin is an npm package that ships skills and, optionally, code that runs
alongside them. Markdown steers the model. Code does the parts that do not
need a model: pointing at risky lines, skipping hunks, picking a model tier,
or reporting a finding a rule can prove.

Skills without code keep working as they do today: local `.agents/skills`,
remote `remote = "owner/repo"` skills, and built-in skills.

## Status

Built:

- `@sentry/warden-plugin-api`: the contract and `defineWardenPlugin`.
- `@sentry/warden-plugin-security`: the `security-review` skill and its
  `leads` hook. It will replace the built-in `security-review` skill. Until
  then its skill files must match the built-in skill, which a test checks.
- Registration through the SDK: `runSkill` and `runLocalSkill` take
  `plugins`. The evals register the security plugin this way.

Not built yet: loading plugins named in `warden.toml`, bundling first-party
plugins into the action, and the `select` and `findings` hooks.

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
  hooks: { leads: securityReviewLeads },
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
call models, the network, or the environment. Warden measures each hook and
caps its output.

| Hook | Input | Output | Status |
|------|-------|--------|--------|
| `leads` | hunk | `{ line, ruleId, message }[]` added to the hunk prompt as pointers, not evidence | Built |
| `select` | hunk | skip, or analyze with a model tier | Next. Replaces the hardcoded `integrity-review` gate in `sdk/integrity-gate.ts` |
| `findings` | hunk | findings that a rule proves without a model, such as a verified secret | Later |

Each new hook needs an eval that shows it helps before it ships. Leads must
not cost recall on hunks without leads: that is the bias check.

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
- Hunk spans carry `warden.plugin.name`, `warden.plugin.lead_count`, and
  `warden.plugin.lead_rules`. Third-party plugins add
  `warden.plugin.version`.

## Measuring

The security corpus compares the built-in skill with the plugin. With
`WARDEN_EVAL_PLUGINS=on` (the default), the evals register
`@sentry/warden-plugin-security` and run its skill. With `off`, they run the
built-in `security-review` skill with no plugins. The skill files match, so
only the hooks differ. The Security Review Evals workflow takes a `plugins`
input, and Sentry Evals records it in run metadata, so two dispatches of the
same ref compare directly. Hunks without leads send identical requests in
both arms, so once Roach has recorded them, both arms replay the same
responses and differences come from hunks with leads. Split results by
`warden.plugin.lead_count` to read flagged and unflagged hunks separately.
