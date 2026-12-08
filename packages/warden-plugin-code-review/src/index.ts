import { defineWardenPlugin } from '@sentry/warden-plugin-api';

/**
 * The Warden code-review plugin: runs the `code-review` skill with every
 * default hook, and skips generated, vendored, minified, lockfile, binary,
 * and snapshot files.
 */
const codeReviewPlugin = defineWardenPlugin({
  name: 'code-review',
  skill: 'code-review',
  root: import.meta.url,
  skipFileKinds: ['generated', 'vendored', 'minified', 'lockfile', 'binary', 'snapshot'],
});

export default codeReviewPlugin;
