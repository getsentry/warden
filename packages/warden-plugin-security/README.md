# @sentry/warden-plugin-security

The Warden security plugin. It ships the `security-review` skill and a `select`
hook that keeps hunks from the model when the skill can only return nothing:
test-only, fixture, vendored, and migration code, prose files, and hunks that
Warden's lexer proves change only comments or whitespace.

It will replace the built-in `security-review` skill. Until then,
`skills/security-review/` must match the built-in skill exactly. See
`specs/skill-plugins.md`.
