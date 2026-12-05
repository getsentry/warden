# Skill Plugins

A plugin is an npm package that ships skills and, optionally, code that runs
alongside them. Markdown steers the model. Code does the parts that do not
need a model: pointing at risky lines, skipping hunks, picking a model tier,
or reporting a finding a rule can prove.

Skills without code keep working as they do today: local `.agents/skills`,
remote `remote = "owner/repo"` skills, and built-in skills.

## Status

This PR builds one hook (`leads`) and one plugin (`security-review`) inside
`@sentry/warden`, bound with `metadata.warden-plugin`, plus an eval A/B switch.
The package layout, `@sentry/warden-plugin-api`, and loading third-party
packages below are the target design. They follow once the A/B shows that
leads help.

## Package

```text
@sentry/warden-security-review/
├── package.json      # peerDependency on @sentry/warden-plugin-api
├── skills/
│   └── security-review/
│       └── SKILL.md
└── dist/index.js     # default export: defineWardenPlugin({...})
```

```ts
import { defineWardenPlugin } from '@sentry/warden-plugin-api';

export default defineWardenPlugin({
  name: 'security-review',
  api: 1,
  hooks: {
    leads: (hunk) => securityLeads(hunk),
  },
});
```

- `@sentry/warden-plugin-api` holds only types, `defineWardenPlugin`, and
  validation. Plugins depend on it, never on `@sentry/warden`.
- `defineWardenPlugin` checks the name and hook shapes when the module loads,
  so a bad plugin fails at startup, not mid-run.
- `api` is the hook contract version. Warden refuses a plugin built for a
  contract it does not support.
- Skills come from the package `skills/` directory. A plugin's hooks apply
  only to its own skills, so one plugin cannot change how another skill
  reviews code.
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

## Trust

Warden runs on pull requests with model keys in the job. Today a pull request
can change prompts but never makes Warden run its code: agent tools are
read-only and confined to the checkout. Plugins keep that rule.

| Plugin source | Where it is declared | Code runs |
|---------------|----------------------|-----------|
| First-party (`@sentry/warden-*`) | Bundled into `@sentry/warden` and the action | Yes, pinned by the Warden version |
| Third-party npm | Action `plugins` input in the workflow, or the org base config | Yes, exact version, installed with `--ignore-scripts` |
| Third-party npm | Repo `warden.toml` | No. Its skills load as markdown. |
| Remote git skills | `remote = "owner/repo"` | Never. Markdown only. |

- The workflow file and the org base config are reviewed and come from a
  trusted ref. `warden.toml` comes from the pull request head.
- The CLI resolves plugins from the project's `node_modules`, so the
  project's lockfile pins the version and integrity.
- `warden.toml` can enable, disable, and configure skills from any loaded
  plugin. It cannot load code.

## Caching and telemetry

- The incremental fingerprint (`action/incremental.ts`) already includes the
  Warden version, which covers first-party plugins. Third-party plugins add
  `name@version` to it, so a plugin upgrade invalidates old baselines.
- Hunk spans carry `warden.plugin.name`, `warden.plugin.enabled`,
  `warden.plugin.lead_count`, and `warden.plugin.lead_rules`. Third-party
  plugins add `warden.plugin.version`.

## Measuring

`WARDEN_EVAL_PLUGINS=off` runs the same commit without plugin hooks. The
Security Review Evals workflow takes a `plugins` input, and Sentry Evals
records it in run metadata, so two dispatches of the same ref compare
directly. Hunks without leads send identical requests in both arms, so once
Roach has recorded them, both arms replay the same responses and differences
come from hunks with leads. Split results by `warden.plugin.lead_count` to
read flagged and unflagged hunks separately.
