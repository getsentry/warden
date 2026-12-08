# @sentry/warden-plugin-security-review

The Warden security-review plugin. It runs the `security-review` skill with
every default hook, and skips generated, vendored, minified, lockfile,
binary, snapshot, and docs files. It keeps source, config, and tests,
because CI workflows, IAM, and test helpers can hold security bugs. Warden
classifies each file by rules first, then asks a cheaper model about the
rest. A repo changes the list with `skipFileKinds` in
`[plugins.security-review]`, or sets `skipFileKinds = []` to review every
file. The plugin has the skill's name, so its check run, findings, and `warden.toml` section
keep the names they have today.

```ts
const securityReviewPlugin = defineWardenPlugin({
  name: 'security-review',
  skill: 'security-review',
  root: import.meta.url,
  skipFileKinds: ['generated', 'vendored', 'minified', 'lockfile', 'binary', 'snapshot', 'docs'],
});
```

It will replace the built-in `security-review` skill. Until then,
`skills/security-review/` must match the built-in skill exactly. See
`specs/skill-plugins.md`.
