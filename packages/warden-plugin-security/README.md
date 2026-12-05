# @sentry/warden-plugin-security

The Warden security plugin. It ships the `security-review` skill and a `leads`
hook that points the model at risky changed lines. Leads are pointers, never
findings.

It will replace the built-in `security-review` skill once the security corpus
shows that the leads help. Until then, `skills/security-review/` must match
the built-in skill exactly. See `specs/skill-plugins.md`.
