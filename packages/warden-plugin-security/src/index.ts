import { defineWardenPlugin } from '@sentry/warden-plugin-api';
import { selectSecurityHunk } from './select.js';

/** The Warden security plugin: the `security-review` skill and its hunk selection. */
const securityPlugin = defineWardenPlugin({
  name: 'security',
  skills: ['security-review'],
  hooks: { select: selectSecurityHunk },
});

export default securityPlugin;
