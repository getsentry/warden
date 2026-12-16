# @sentry/warden-plugin-security-review

The Warden security-review plugin. It runs the `security-review` skill with
every default hook, so it reviews exactly what the built-in skill reviews.
It has the skill's name, so its check run, findings, and `warden.toml`
section keep the names they have today.

```ts
const securityReviewPlugin = defineWardenPlugin({
  name: 'security-review',
  skill: 'security-review',
  root: import.meta.url,
});
```

It will replace the built-in `security-review` skill. Until then,
`skills/security-review/` must match the built-in skill exactly. See
`specs/skill-plugins.md`.
