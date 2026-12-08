# @sentry/warden-plugin-security-review-orchestrated

Experimental. Not bundled with Warden, not published, and not on by default.

The same `security-review` criteria as the built-in skill, with a different
review flow. Today Warden starts one agent per hunk, and each one explores
the repository on its own. This plugin starts one lead agent that reads the
whole change, decides what deserves a deeper look, and hands only those
questions to specialists.

## Flow

1. **Drop what never needs a review.** Hunks an earlier run reviewed,
   lockfiles, and generated, vendored, or minified files are left out before
   any model call.
2. **One lead pass.** One `warden.runAgent` reads the pull request title,
   description, file list, and the whole diff with line numbers. It follows
   the code that matters with read-only tools and returns its findings, up to
   `maxQuestions` open questions (each one location, one lens, one question),
   and the files it did not examine closely.
3. **Specialists.** Each question goes to its own `warden.runAgent` that sees
   only the diff around that location, through that lens. Specialists cannot
   ask further questions.
4. **Coverage.** A part whose lead pass failed, or that the lead says it
   skipped, gets a short low-effort sweep. A part the sweep cannot finish
   stays out of `covered`, so the next push reviews it.
5. **Verify.** Every finding goes through `warden.verify` with the
   `security-review` criteria.

Every pass gets the skill's instructions and the reference files that match
its files, written into the prompt: an agent cannot read files under the
plugin's own `skills/` directory.

No new pass starts once `warden.spent()` reaches `maxCostUSD`. Passes left
out that way are not covered.

## Big changes

A lead pass reads at most `maxDiffChars` of diff. A bigger change is split
into parts, each with its own lead pass:

- A file that fits stays whole. A file that does not is cut into Warden's
  slices, and neighbouring slices are joined back up to the limit.
- Files are packed into parts in path order, so files in one directory tend
  to share a part.
- Every lead pass sees the full file list, marked with which part reviews
  each file, so it knows the rest of the change exists and can read any file.
- Questions from every part share one `maxQuestions` limit.

## Options

```toml
[plugins.security-review-orchestrated.options]
leadMaxTurns = 40        # capped by the configured maxTurns
specialistMaxTurns = 20
sweepMaxTurns = 12
maxQuestions = 3
maxCostUSD = 3
maxDiffChars = 120000
```

## Evals

`WARDEN_EVAL_PLUGINS=orchestrated` runs this plugin in the security-review
evals, and the Security Review Evals workflow takes `orchestrated` as its
`plugins` input. `skills/security-review/` must match the built-in skill, so
the A/B compares only the flow.
