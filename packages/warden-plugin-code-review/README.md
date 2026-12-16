# @sentry/warden-plugin-code-review

The Warden code-review plugin. It runs the `code-review` skill with every
default hook, so it reviews exactly what the built-in skill reviews. It has
the skill's name, so its check run, findings, and `warden.toml` section keep
the names they have today.

```ts
const codeReviewPlugin = defineWardenPlugin({
  name: 'code-review',
  skill: 'code-review',
  root: import.meta.url,
});
```

It will replace the built-in `code-review` skill. Until then,
`skills/code-review/` must match the built-in skill exactly. See
`specs/skill-plugins.md`.
