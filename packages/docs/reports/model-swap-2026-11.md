# Can Warden switch models without changing the harness?

Benchmarks of the `security-review` skill, run 2026-11-25 to 2026-11-27. The numbers come from the session log. The raw run outputs were not kept, so findings cannot be re-scored.

## Summary

Not as a cost cut. We tested ten current models as replacements for Grok 4.5, the model `security-review` uses in production. We wanted a model that cost less, found at least as many bugs, and reported as few wrong findings. None did all three.

| Model | Result against Grok 4.5 | Why it is not a replacement |
|---|---|---|
| gpt-6-luna | 12 holdout bugs to Grok's 7, at 1/10 to 1/17 of the cost | 2 of its 29 holdout findings were judged wrong. Grok had 0 of 12. |
| gemini-4-hydrogen | 15 holdout bugs to Grok's 7, none of 34 findings judged wrong | Costs 0.9× to 1.8× Grok, depending on the test set |
| gemini-4-neon, gemini-4-carbon | 22 and 21 holdout bugs | Cost 5.4× and 6.2× Grok |
| gpt-6.2-sol, gpt-6.1-terra, gpt-6.2-astra | 55 and 53 corpus bugs to Grok's 41 (sol, terra) | The provider refused some requests as a cybersecurity risk |
| claude-sonnet-5.5, claude-opus-5.5 | 2 holdout bugs each | Stopped reading after about two turns per file |
| gemini-4-argon | 6 holdout bugs | No better than Grok at 1.4× the cost |

Two models came close. Hydrogen found more bugs with no findings judged wrong, and cost more on recent code. Luna cost far less, and its wrong-finding rate rests on a small sample. We do not recommend replacing Grok yet.

We also changed the skill prompt and the file-read tool. Those changes did not make any model fit either.

## Terms

- **Harness:** everything around the model. That is the skill prompt, the tools, the turn limit, and how Warden splits a review into sessions.
- **Chunk:** the part of a file that Warden reviews in one session. The corpus has 156 chunks in 79 files.
- **Turn:** one model response and the tool calls it makes.
- **Effort:** the reasoning level Warden asks the model for: medium, high, or xhigh.

After first mention, models go by short name: luna, hydrogen, sol, and so on.

## What we tested

The model comparisons used production settings: high effort, the built-in `security-review` skill, a 100-turn limit, and gpt-6-luna as the second model that verifies and merges findings. Only the review model changed. One difference from production: the benchmark reviews whole files, and production reviews pull-request diffs. All models were called through OpenRouter. Costs include the verify and merge calls.

There were three test sets, all from `getsentry/sentry`:

- **Corpus.** The published Sentry vulnerability corpus: 86 known bugs in 79 files. The Grok baseline is its best published run, 41 bugs for $34.88. We did not rerun it.
- **Subset.** 25 of the corpus bugs in 22 files, used to screen models cheaply. We ran Grok on it twice.
- **Holdout.** 25 security fixes merged between 2026-09-28 and 2026-11-23, after every tested model was released. Each fix is in one file. Each model reviewed that file as it was just before the fix.

Scoring was done by Claude Opus agents, not people:

- **Known bugs found.** An agent decided whether a finding matched a known bug: same flaw, same commit, about the same location.
- **Wrong findings.** On the holdout, a judge read the code behind all 294 findings and labelled each one real (an exploitable security bug), plausible (the weakness exists but is minor or depends on something outside the repository), or wrong (incorrect, unreachable, or not a security issue). The judge did not know which model wrote which finding. "Real" can exceed "known bugs found" because models also reported real bugs other than the 25 known ones.
- **Corpus audits.** The same three labels were applied to one luna corpus run and to the hydrogen corpus run. These audits were not blind, and Grok's corpus findings were not audited.

## Results

### Holdout: 25 recent fixes

| Model | Known bugs found (of 25) | Findings | Real | Plausible | Wrong | Cost (USD, whole run) |
|---|---|---|---|---|---|---|
| gemini-4-neon | 22 | 59 | 34 | 23 | 2 | 63.57 |
| gemini-4-carbon | 21 | 51 | 32 | 17 | 2 | 72.99 |
| gemini-4-hydrogen | 15 | 34 | 24 | 10 | 0 | 21.19 |
| gpt-6-luna | 12 | 29 | 17 | 10 | 2 | 0.94 |
| Grok 4.5 (production) | 7 | 12 | 9 | 3 | 0 | 11.83 |
| gemini-4-argon | 6 | 13 | 9 | 3 | 1 | 16.46 |
| claude-opus-5.5 | 2 | 3 | 2 | 1 | 0 | 6.06 |
| claude-sonnet-5.5 | 2 | 4 | 2 | 2 | 0 | 2.37 |

Sol, terra, and astra were not run on the holdout because of the refusals described below.

### Corpus: 86 known bugs

| Model | Known bugs found (of 86) | Findings | Failed chunks (of 156) | Cost (USD, whole run) |
|---|---|---|---|---|
| gpt-6-luna, run 1 | 57 | 94 | 0 | 2.02 |
| gpt-6-luna, run 2 | 50 | 84 | 0 | 2.00 |
| gpt-6-luna, run 3 | 51 | 80 | 0 | 1.91 |
| gpt-6.2-sol | 55 | 153 | 38 | 33.69 |
| gpt-6.1-terra | 53 | 155 | 4 | 14.33 |
| gemini-4-hydrogen | 48 | 80 | 1 | 30.30 |
| Grok 4.5 (published) | 41 | 55 | 0 | 34.88 |

A model got a corpus run if it roughly matched Grok on the subset and its projected corpus cost was below Grok's $34.88. We projected corpus cost as 6.7 times subset cost, the ratio we measured for luna. Subset results for all ten models are in the appendix.

### Model by model

**Luna** came closest. It found more bugs than Grok on the corpus and the holdout, for a tenth of the cost or less. We rejected it because Warden posts every finding to the pull request, and we want a posted finding to be real nearly every time. On the holdout, luna wrote 29 findings to Grok's 12, and 2 were wrong. In the audit of corpus run 3, 7 of 80 were wrong. These samples are too small to show that luna is worse than Grok on this measure. We have no agreed limit for wrong findings, so the rejection is a judgment call.

**Hydrogen** found the most holdout bugs of any model with no findings judged wrong: 15 to Grok's 7. Of its 34 holdout findings, 24 were real and 10 plausible. None of its 80 corpus findings was judged wrong either. It was not cheaper on recent code. The per-file cost logs show it cost more than Grok on 23 of 25 holdout files, with a median of 1.9× per file. It cost less than Grok only on the corpus, where Grok ran long on a few large files.

**Neon and carbon** found the most holdout bugs, three times as many as Grok, at more than five times the cost.

**Sol, terra, and astra** had requests refused by the provider with the message "This content was flagged for possible cybersecurity risk". Sol lost 38 of 156 corpus chunks, nearly all to refusals. Terra lost 4. Astra lost 1 of its subset chunks. We cannot ship a security reviewer that skips code at random. Sol and terra also wrote about 155 findings each on the corpus, and about two thirds matched no known bug. We did not audit those, so we do not know how many are wrong.

**Sonnet and Opus** stopped early. Sonnet used about 2 turns per file where Grok used 7 or 8. Neither had a finding judged wrong, but each found only 2 of the 25 holdout bugs.

**Argon** found 6 holdout bugs to Grok's 7 and cost 1.4× as much.

## Harness changes we tried

### Softer prompt

We rewrote the skill's instructions to investigate less persistently. The vulnerability categories and evidence rules stayed the same.

- On the subset it cut cost by 5% to 33%, depending on the model. Hydrogen saved the least, 5%.
- On the holdout we audited it for neon and luna. Each had 4 findings judged wrong, up from 2 with the original prompt.

### File reads

Three changes, tested on Grok only, two subset runs each:

| Change | Effect on cost |
|---|---|
| Cap each file read at 200 lines | None |
| Tell the model to search for a symbol and read only that range | None |
| Add a tool that returns one function or class by name | None |

Cost, turns, and bugs found stayed within the spread between runs. With a cap on each read, the model appears to page or search until it has read about the same amount. The build did not log tool calls, so we could not confirm that.

### Effort

Tested on luna only, one corpus run each:

| Effort | Known bugs found (of 86) | Cost (USD, whole run) |
|---|---|---|
| medium | 48 | 1.26 |
| high (three runs) | 50–57 | about 2 |
| xhigh | 55 | 2.61 |

Medium cost about 37% less. One run cannot show whether it finds fewer bugs. Effort does not address why luna was rejected. We did not audit wrong findings at medium or xhigh.

## Why cost did not follow price

A lower price per token did not mean a cheaper review. Cost also depended on how much code a model read and when it stopped.

- Sonnet and Grok have the same OpenRouter list price for input, $2.00 per million tokens. Sonnet's runs cost a fifth to a quarter as much because it stopped after about two turns.
- Hydrogen is cheaper per token than Grok. On the first holdout file it read 932k input tokens where Grok read 116k.
- The softer prompt barely changed how much hydrogen read.

A separate analysis of 440 traced production reviews points the same way. Warden runs one session per changed region per skill, and 81% of file reads were of a file that another session in the same run had already read. We estimate those repeat reads at about 23% of cost. They come from how Warden splits sessions, so a model switch would not remove them.

We think a real saving has to come from how Warden structures a review. We have not tested that.

## Limits

- Most models ran once. Luna varied by 7 bugs across three identical corpus runs, and different scoring agents disagreed by about 3 bugs on borderline matches. Differences of a few bugs are noise.
- The holdout has 25 bugs, and wrong-finding counts range from 0 to 4. Each finding had one judge.
- Opus scored the runs and was also a candidate. It wrote 3 holdout findings, so the effect is small.
- Luna verified its own findings when it was the review model. Production would do the same.
- The benchmark reviews whole files. Production reviews pull-request diffs, so cost per pull request may differ.
- Costs are Warden's own accounting at OpenRouter list prices. We did not check them against the invoice.
- The softer prompt's subset scores were judged from finding titles, not full findings.
- A few corpus entries have a summary that does not match their code location.
- We did not test Google's security-specialised model. OpenRouter does not offer it.

## Next steps

1. **Test structural harness changes for cost.** Two candidates: review all of a file's chunks in one session, and reuse a clean review when the code it read has not changed ([#582](https://github.com/getsentry/warden/pull/582)).
2. **Decide whether hydrogen is worth the price.** It is the only candidate that found more bugs than Grok with no findings judged wrong. Replay about 20 recent pull requests in diff mode first to get a production cost.
3. **Set a limit for wrong findings.** Luna was rejected on 2 wrong findings of 29 and 7 of 80. A written limit and a larger audit would make that decision checkable. Luna would cut review-model cost by about 90%.
4. **Keep benchmark outputs.** Save run outputs next to the published results, not in a temporary folder.

## Appendix: subset screening

25 known bugs, high effort, one run each except Grok.

| Model | Known bugs found (of 25) | Cost (USD, whole run) | Notes |
|---|---|---|---|
| Grok 4.5 (two runs) | 14, 17 | 2.98 each | Baseline |
| gpt-6-luna | 17 | 0.30 | |
| claude-sonnet-5.5 | 8 | 0.73 | 9 findings |
| claude-opus-5.5 | 8 | 1.68 | 9 findings |
| gpt-6.1-terra | 13 | 1.86 | 3 failed chunks. Score is approximate. |
| gpt-6.2-sol | 19 | 4.23 | 3 failed chunks |
| gemini-4-hydrogen | 17 | 4.30 | |
| gemini-4-argon | 10 | 5.68 | |
| gemini-4-neon | 20 | 12.50 | |
| gpt-6.2-astra | 19 | 13.74 | 48 findings, 1 failed chunk |
| gemini-4-carbon | 17 | 14.64 | |
