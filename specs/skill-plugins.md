# Skill Plugins

A skill plugin is code that runs alongside a skill's markdown. This is the
baseline: one hook, one plugin, and an A/B switch so the eval suites can show
whether the code makes the skill more effective before the API grows.

## Binding

A skill names its plugin in SKILL.md frontmatter:

```yaml
metadata:
  warden-plugin: security-review
```

Only plugins built into Warden (`packages/warden/src/plugins/`) can be named.
An unknown name is dropped with a loader warning. Repository content never
executes as plugin code, so a pull request cannot run code in the action by
editing a skill.

## Hook: `leads`

`leads(hunk)` returns deterministic pointers at changed lines: a rule id, the
new-side line, and one neutral sentence on what to check. It must be pure: no
I/O and no model calls.

Leads go into the hunk's user prompt as a `<pattern_leads>` section, after the
hunk. The system prompt is unchanged, so prompt caching still holds. The
section frames leads as places to read, not evidence, and says lines without a
lead are not cleared. The skill's evidence bar still decides every finding.

Hunks with no leads get the same prompt as before, byte for byte.

## Built-in plugins

| Plugin | Rules |
|--------|-------|
| `security-review` | Bandit, Semgrep, and deepsec-style syntactic checks over added Python, JS/TS, and Rust lines: unscoped ORM lookups by id, read scopes on write methods, sign-in-only permission classes, fail-open error paths, `==` on secrets, skipped verification, sensitive values in logs and telemetry, runtime-URL requests, request-driven redirects and paths, shell commands, dynamic code, unsafe deserializers, raw SQL, HTML escape hatches, and uncapped decompression |

## Measuring

`WARDEN_EVAL_PLUGINS=off` runs the same commit without plugins. The Security
Review Evals workflow takes a `plugins` input, and Sentry Evals records the
value in each run's metadata, so two dispatches of the same ref compare
directly. Hunks without leads send identical requests in both arms, so once
Roach has recorded them, both arms replay the same responses and differences
come from hunks with leads.

Each analyzed hunk span carries `warden.plugin.lead_count` and
`warden.plugin.lead_rules`, so results split by flagged and unflagged hunks.
Read both: a plugin that helps flagged cases but loses unflagged ones is
biasing the model.

## Not yet

Hooks such as gating hunks, routing hunks to a model tier, deterministic
findings, and plugin-provided tools wait for evidence that leads pay off. The
`integrity-review` gate in `sdk/integrity-gate.ts` predates this and still
binds by skill name.
