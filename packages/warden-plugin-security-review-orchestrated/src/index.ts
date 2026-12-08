import { defineWardenPlugin } from '@sentry/warden-plugin-api';
import { optionsSchema } from './options.js';
import { orchestratedReview } from './review.js';

export type { OrchestratedOptions } from './options.js';

/**
 * Experimental orchestrated security review: one lead agent reads the whole
 * change and hands a few open questions to specialists, instead of one
 * agent per hunk. Same `security-review` criteria and verification as the
 * built-in skill. Not bundled or on by default.
 */
const securityReviewOrchestratedPlugin = defineWardenPlugin({
  name: 'security-review-orchestrated',
  skill: 'security-review',
  root: import.meta.url,
  options: optionsSchema,
  review: orchestratedReview,
});

export default securityReviewOrchestratedPlugin;
