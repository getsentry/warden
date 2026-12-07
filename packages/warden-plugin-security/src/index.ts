import { defineWardenPlugin } from '@sentry/warden-plugin-api';
import { selectSecurityHunk } from './select.js';

/**
 * The Warden security plugin: runs the `security-review` skill with the
 * default review, on the hunks it can find something in. The rest are
 * skipped without a model call.
 */
const securityPlugin = defineWardenPlugin({
  name: 'security',
  skill: 'security-review',
  root: new URL('..', import.meta.url),
  select(hunk, file) {
    return !hunk.reviewedBefore && selectSecurityHunk(file.path, hunk);
  },
});

export default securityPlugin;
