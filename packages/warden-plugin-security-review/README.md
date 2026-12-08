# @sentry/warden-plugin-security-review

The Warden security-review plugin. It runs the `security-review` skill with
the default review, and sets one hook, `select`, so the skill never reads a
hunk where it can only return nothing: test-only, fixture, vendored, and
migration code, and prose files. It still reads hunks that change only
comments, because a comment can hold a secret. It has the skill's name, so
its check run, findings, and `warden.toml` section keep the names they have
today.

```ts
const securityReviewPlugin = defineWardenPlugin({
  name: 'security-review',
  skill: 'security-review',
  root: import.meta.url,
  select(_hunk, file) {
    return selectSecurityHunk(file.path);
  },
});
```

It will replace the built-in `security-review` skill. Until then,
`skills/security-review/` must match the built-in skill exactly. See
`specs/skill-plugins.md`.
