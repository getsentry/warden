import { defineWardenPlugin } from '@sentry/warden-plugin-api';

/**
 * The Warden code-review plugin: runs the `code-review` skill with every
 * default hook, so it reviews what the built-in skill reviews.
 */
const codeReviewPlugin = defineWardenPlugin({
  name: 'code-review',
  skill: 'code-review',
  root: import.meta.url,
});

export default codeReviewPlugin;
