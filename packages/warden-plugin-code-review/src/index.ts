import { defineWardenPlugin } from '@sentry/warden-plugin-api';

/**
 * The Warden code-review plugin: the `code-review` skill, which reports
 * behavior bugs only, so it never reads a hunk that changes no code.
 */
const codeReviewPlugin = defineWardenPlugin({
  name: 'code-review',
  skills: ['code-review'],
  hooks: { select: (hunk) => !hunk.commentOnly },
});

export default codeReviewPlugin;
