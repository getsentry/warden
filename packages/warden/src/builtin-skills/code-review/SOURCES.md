# Code Review Skill Sources

## Source Inventory

| Source | Trust tier | Confidence | Usage constraints | Decisions |
|--------|------------|------------|-------------------|-----------|
| Existing built-in `security-review` skill | Local prior art | High | Use structure and evidence gating only; do not import security scope. | Mirror source-boundary-sink style as trigger-contract-impact for correctness bugs. |
| Local `architecture-review` and `code-simplifier` skills | Local prior art | Medium | Use boundaries to avoid overlap with style and architecture feedback. | Make exclusions explicit so code review reports only bugs. |
| Common production correctness review failure modes | Engineering practice | Medium | Keep examples generic, transformed, and evidence-gated. | Cover logic, state, async, error handling, contracts, persistence, UI, build, and workflow bugs. |
| Warden package skill loader and packaging tests | Repository behavior | High | Use for validation scope only. | Add tests that the new built-in skill resolves and is included in the npm package. |
| Anthropic `/code-review` plugin ([code-review.md](https://github.com/anthropics/claude-plugins-official/blob/main/plugins/code-review/commands/code-review.md)) and [claude-code-security-review](https://github.com/anthropics/claude-code-security-review) | External prior art | High | Use the evidence bar and exclusions; do not copy multi-agent orchestration. | Report only issues introduced by the change; exclude pre-existing issues, linter-caught issues, nitpicks, and input-dependent speculation. |
| Pullfrog reviewer ([modes.ts](https://github.com/pullfrog/pullfrog)) | External prior art | Medium | Use the in-scope test only. | A finding is in scope when its root cause is in lines the change added or modified. |
| Qodo PR-Agent ([pr_reviewer_prompts.toml](https://github.com/qodo-ai/pr-agent/blob/main/pr_agent/settings/pr_reviewer_prompts.toml)) | External prior art | High | Use the trigger requirement and exclusions. | Require a realistic trigger; do not speculate that other code breaks unless the code path is named; do not flag intentional design. |
| Cursor [BugBot](https://cursor.com/docs/bugbot), [CodeRabbit](https://docs.coderabbit.ai/pr-reviews/review-style.md), [Greptile](https://www.greptile.com/blog/make-llms-shut-up) | External prior art | Medium | Product docs only; no public prompts. | Leave style to linters; deduplicate comments; self-rated severity is unreliable, so severity stays tied to impact. |
| [Google eng-practices](https://google.github.io/eng-practices/review/reviewer/looking-for.html) | Engineering practice | High | Use functionality guidance only; design and complexity review stay out of scope. | Edge cases, concurrency, and tests that would fail when the code is broken. |
| GitHub issue #317 severity feedback | Maintainer issue feedback | High | Use only the generalized severity lesson; do not encode repo-specific private context. | Score tests, golden files, and config bugs by production blast radius when they hide or authorize shipped breakage. |

## Coverage Matrix

| Dimension | Coverage Status | Notes |
|-----------|-----------------|-------|
| Bug class definitions and prerequisites | Complete | `SKILL.md` defines reportable categories and requires a concrete trigger, violated contract, and impact. |
| Reachability and reproducibility evidence | Complete | Findings must prove the changed path is reachable and the failure is triggered by a specific input, state, ordering, or configuration. |
| False-positive controls | Complete | Exclusions block style, architecture, maintainability, security, performance-only, test-coverage-only, and pattern-only findings. |
| Severity and confidence calibration | Complete | Severity is tied to user-visible or operational impact, including high-impact public discovery/config breakage, with lower severity for unproven preconditions. |
| Language and workflow caveats | Complete for initial scope | References cover JS/TS, Python, and GitHub Actions workflow correctness. Other languages use the core contract until repeated examples justify references. |

## Source-Backed Decisions

1. Security and correctness review should stay separate.
   - Reason: Warden already has a dedicated `security-review` skill with exploitability criteria.
   - Decision: `code-review` excludes auth, injection, XSS, SSRF, secrets, unsafe crypto, and workflow privilege issues.
2. Adversarial review still needs an evidence gate.
   - Reason: aggressive prompts easily produce style or speculative findings.
   - Decision: every finding must include trigger, expected behavior, actual behavior, and impact.
3. References should be conditional and language-specific.
   - Reason: the built-in security skill keeps `SKILL.md` concise by routing only relevant details.
   - Decision: create JS/TS, Python, and GitHub workflow references rather than a large catch-all reference.
4. Build and workflow breakage are correctness bugs.
   - Reason: Warden reviews code changes that can break published packages, CI, and releases.
   - Decision: include deterministic build, packaging, test, and workflow failures when the changed code proves the failure.
5. Tests and golden files inherit severity from the shipped behavior they protect.
   - Reason: a changed test can lock in broken output for a public route or config surface while looking like a low-impact test-only edit.
   - Decision: do not automatically classify test/tooling findings as low when they mask or authorize high-impact production breakage.

6. Shape the skill like `security-review`, with a bounded investigation.
   - Reason: `code-review` used about twice the agent turns per hunk of `security-review`. Its "extremely adversarial, every reachable angle" framing had no stop point, and long runs often ended on bugs unrelated to the change.
   - Decision: start from what the change does differently, check each direct dependent of it, and stop once every dependent is checked. A first bug does not end the check, since stopping there dropped a second, expected bug in eval runs.
7. Use the exclusions external reviewers share.
   - Reason: the Anthropic, Qodo, Pullfrog, and CodeRabbit prompts and docs agree on excluding pre-existing issues, intended behavior, speculation, linter output, and duplicates.
   - Decision: list each in "What Not To Report", and add "incomplete changes" as its own category, since a contract updated on one side only is a common missed-bug shape.

## Open Gaps

- Add eval fixtures after real review results identify the highest-value correctness bug classes for this skill.
- Add more language references only when repeated findings need language-specific calibration.
- Collect sanitized positive and negative review examples before creating `references/evidence/`.
