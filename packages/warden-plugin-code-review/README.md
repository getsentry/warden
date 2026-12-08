# @sentry/warden-plugin-code-review

The Warden code-review plugin. It runs the `code-review` skill with every
default hook, and skips generated, vendored, minified, lockfile, binary, and
snapshot files. Warden classifies each file by rules first, then asks a
cheaper model about the rest. Every other file is reviewed exactly as the
built-in skill reviews it. A repo changes the list with `skipFileKinds` in
`[plugins.code-review]`, or sets `skipFileKinds = []` to review every
file. The plugin has
the skill's name, so its check run, findings, and `warden.toml` section keep
the names they have today.

```ts
const codeReviewPlugin = defineWardenPlugin({
  name: 'code-review',
  skill: 'code-review',
  root: import.meta.url,
  skipFileKinds: ['generated', 'vendored', 'minified', 'lockfile', 'binary', 'snapshot'],
});
```

It will replace the built-in `code-review` skill. Until then,
`skills/code-review/` must match the built-in skill exactly. See
`specs/skill-plugins.md`.
