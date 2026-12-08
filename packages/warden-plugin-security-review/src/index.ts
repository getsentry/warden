import { defineWardenPlugin } from '@sentry/warden-plugin-api';

/**
 * The Warden security-review plugin: runs the `security-review` skill with
 * every default hook, so it reviews what the built-in skill reviews.
 */
const securityReviewPlugin = defineWardenPlugin({
  name: 'security-review',
  skill: 'security-review',
  root: import.meta.url,
});

export default securityReviewPlugin;
