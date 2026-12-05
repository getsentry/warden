import { defineWardenPlugin } from '@sentry/warden-plugin-api';
import { securityReviewLeads } from './leads.js';

/** The Warden security plugin: the `security-review` skill and its leads. */
const securityPlugin = defineWardenPlugin({
  name: 'security',
  skills: ['security-review'],
  hooks: { leads: securityReviewLeads },
});

export default securityPlugin;
