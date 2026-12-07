# @sentry/warden-plugin-security

The Warden security plugin. It runs the `security-review` skill with the
default review, and sets one hook, `select`, so the skill never reads a hunk
where it can only return nothing: test-only, fixture, vendored, and migration
code, prose files, and hunks that Warden's lexer proves change only comments
or whitespace.

```ts
const securityPlugin = defineWardenPlugin({
  name: 'security',
  skill: 'security-review',
  root: new URL('..', import.meta.url),
  select(hunk, file) {
    return !hunk.reviewedBefore && selectSecurityHunk(file.path, hunk);
  },
});
```

It will replace the built-in `security-review` skill. Until then,
`skills/security-review/` must match the built-in skill exactly. See
`specs/skill-plugins.md`.
