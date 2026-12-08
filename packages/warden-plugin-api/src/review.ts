import type { ReviewHooks, ReviewPullRequest, ReviewResult, ReviewSlice, WardenPlugin, WardenToolkit } from './index.js';

/**
 * How Warden reviews a pull request when a plugin does not write its own
 * `review`. Hunks an earlier run already reviewed are skipped here, not in
 * `select`, so a custom `review` sees every hunk and decides for itself.
 * Slices are reviewed at the same time; Warden limits how many model calls
 * run at once.
 */
async function review(this: WardenPlugin, pr: ReviewPullRequest, warden: WardenToolkit<unknown>): Promise<ReviewResult> {
  const slices: ReviewSlice[] = [];
  for (const file of pr.files) {
    const hunks = file.hunks.filter((hunk) => !hunk.reviewedBefore && this.select(hunk, file));
    slices.push(...(await this.slice(file, hunks, warden)));
  }
  const found = await Promise.all(slices.map((slice) => this.reviewSlice(slice, warden)));
  return { findings: await warden.verify(found.flat()) };
}

/** The hooks a plugin gets for each one it leaves out. */
export const defaultHooks: ReviewHooks = {
  select() {
    return true;
  },
  slice(file, hunks, warden) {
    return warden.slice(file, hunks);
  },
  async reviewSlice(this: WardenPlugin, slice, warden) {
    if (!this.skill) {
      throw new Error(`Warden plugin "${this.name}" needs a skill, or its own reviewSlice or review.`);
    }
    const result = await warden.runSkill(this.skill, slice);
    return result.status === 'reviewed' ? result.findings : [];
  },
  review,
};
