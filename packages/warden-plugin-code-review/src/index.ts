import { defineWardenPlugin } from '@sentry/warden-plugin-api';

/**
 * The Warden code-review plugin: runs the `code-review` skill with the
 * default review. The skill reports behavior bugs only, so it never reads a
 * hunk that changes no code.
 */
const codeReviewPlugin = defineWardenPlugin({
  name: 'code-review',
  skill: 'code-review',
  root: new URL('..', import.meta.url),
  select(hunk) {
    return !hunk.reviewedBefore && !hunk.commentOnly;
  },
});

export default codeReviewPlugin;
