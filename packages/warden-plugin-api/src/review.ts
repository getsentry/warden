import type { ReviewHooks, ReviewPullRequest, ReviewResult, ReviewSlice, WardenPlugin, WardenToolkit } from './index.js';

/**
 * How Warden reviews a pull request when a plugin does not write its own
 * `review`. Hunks an earlier run already reviewed are skipped here, not in
 * `include` or `select`, so a custom `review` sees every hunk and decides for
 * itself. Slices are reviewed at the same time; Warden limits how many model
 * calls run at once. A file `include` leaves out counts as covered.
 */
async function review(this: WardenPlugin, pr: ReviewPullRequest, warden: WardenToolkit<unknown>): Promise<ReviewResult> {
  const fresh = pr.files.filter((file) => file.hunks.some((hunk) => !hunk.reviewedBefore));
  const slices: ReviewSlice[] = [];
  for (const file of await this.include(fresh, warden)) {
    const hunks = file.hunks.filter((hunk) => !hunk.reviewedBefore && this.select(hunk, file));
    slices.push(...(await this.slice(file, hunks, warden)));
  }
  const found = await Promise.all(slices.map((slice) => this.reviewSlice(slice, warden)));
  return { findings: await warden.verify(found.flat()) };
}

/** The hooks a plugin gets for each one it leaves out. */
export const defaultHooks: ReviewHooks = {
  async include(files, warden) {
    const skip = new Set(warden.settings.skipFileKinds);
    if (skip.size === 0 || files.length === 0) return files;
    const skipped = new Map((await warden.classifyFiles(files)).filter((file) => skip.has(file.kind)).map((file) => [file.path, file]));
    if (skipped.size === files.length) {
      // Skipping generated output assumes its source is reviewed. With no other file in the
      // change, the output is the only place the change can be reviewed, so keep it.
      for (const file of skipped.values()) if (file.kind === 'generated') skipped.delete(file.path);
    }
    if (skipped.size > 0) {
      warden.log(`Skipping ${skipped.size} of ${files.length} files by kind`);
      for (const file of skipped.values()) warden.log(`Skipped ${file.path} (${file.kind}, by ${file.by}): ${file.reason}`);
    }
    return files.filter((file) => !skipped.has(file.path));
  },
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
