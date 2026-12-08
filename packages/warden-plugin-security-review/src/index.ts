import { defineWardenPlugin } from '@sentry/warden-plugin-api';

/**
 * The Warden security-review plugin: runs the `security-review` skill with
 * every default hook, and skips generated, vendored, minified, lockfile,
 * binary, snapshot, and docs files. It keeps config and tests.
 */
const securityReviewPlugin = defineWardenPlugin({
  name: 'security-review',
  skill: 'security-review',
  root: import.meta.url,
  skipFileKinds: ['generated', 'vendored', 'minified', 'lockfile', 'binary', 'snapshot', 'docs'],
});

export default securityReviewPlugin;
