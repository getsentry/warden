import type { ReviewChunk, ReviewHooks, ReviewPullRequest, ReviewResult, WardenPlugin, WardenToolkit } from './index.js';

/**
 * How Warden reviews a pull request when a plugin does not write its own
 * `review`. Chunks are reviewed at the same time; Warden limits how many
 * model calls run at once.
 */
async function review(this: WardenPlugin, pr: ReviewPullRequest, warden: WardenToolkit<unknown>): Promise<ReviewResult> {
  const chunks: ReviewChunk[] = [];
  for (const file of pr.files) {
    const hunks = file.hunks.filter((hunk) => this.select(hunk, file));
    chunks.push(...(await this.chunk(file, hunks, warden)));
  }
  const found = await Promise.all(chunks.map((chunk) => this.reviewChunk(chunk, warden)));
  return { findings: await warden.verify(found.flat()) };
}

/** The hooks a plugin gets for each one it leaves out. */
export const defaultHooks: ReviewHooks = {
  select(hunk) {
    return !hunk.reviewedBefore;
  },
  chunk(file, hunks, warden) {
    return warden.chunk(file, hunks);
  },
  reviewChunk(this: WardenPlugin, chunk, warden) {
    if (!this.skill) {
      throw new Error(`Warden plugin "${this.name}" needs a skill, or its own reviewChunk or review.`);
    }
    return warden.runSkill(this.skill, chunk);
  },
  review,
};
