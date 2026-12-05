# @sentry/warden-plugin-code-review

The Warden code-review plugin. It ships the `code-review` skill and a `select`
hook that keeps hunks from the model when Warden's lexer proves they change
only comments or whitespace. The skill reports behavior bugs only, so those
hunks can never produce a finding.

It will replace the built-in `code-review` skill. Until then,
`skills/code-review/` must match the built-in skill exactly. See
`specs/skill-plugins.md`.
