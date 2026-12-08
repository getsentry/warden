import { defineWardenPlugin } from '@sentry/warden-plugin-api';
import { selectSecurityHunk } from './select.js';

/**
 * The Warden security-review plugin: runs the `security-review` skill with
 * the default review, on the hunks it can find something in. The rest are
 * skipped without a model call.
 */
const securityReviewPlugin = defineWardenPlugin({
  name: 'security-review',
  skill: 'security-review',
  root: import.meta.url,
  select(_hunk, file) {
    return selectSecurityHunk(file.path);
  },
});

export default securityReviewPlugin;
