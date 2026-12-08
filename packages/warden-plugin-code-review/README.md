# @sentry/warden-plugin-code-review

The Warden code-review plugin. It runs the `code-review` skill with the
default review, and sets one hook, `select`, so the skill never reads a hunk
that Warden's lexer proves changes only comments or whitespace. The skill
reports behavior bugs only, so those hunks can never produce a finding. It
has the skill's name, so its check run, findings, and `warden.toml` section
keep the names they have today.

```ts
const codeReviewPlugin = defineWardenPlugin({
  name: 'code-review',
  skill: 'code-review',
  root: import.meta.url,
  select(hunk) {
    return !hunk.commentOnly;
  },
});
```

It will replace the built-in `code-review` skill. Until then,
`skills/code-review/` must match the built-in skill exactly. See
`specs/skill-plugins.md`.
