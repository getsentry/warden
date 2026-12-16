---
spec: https://github.com/getsentry/junior/blob/main/TELEMETRY.spec.md
---

# Telemetry

## Goal

Use this when investigating Warden production incidents in the CLI or GitHub
Action. Start with a Sentry event, trace ID, repository, GitHub Action run,
skill or trigger name, file path, finding ID, or model/tool symptom, then use
the recipes below to find the failing run and next query.

Primary backend: Sentry Logs, Issues, Spans/Traces, and Metrics. Local CLI runs
also write `.warden/logs/*.jsonl`; those logs can carry the Sentry `traceId`
when telemetry is enabled.

## Backing Service vs. Telemetry

Sentry telemetry is the operational investigation surface. It answers why a
run was slow or failed through logs, spans, metrics, and errors. The optional
Warden backing service is a separate product-history surface. It stores
normalized runs, skill executions, usage, costs, findings permitted by the
selected data profile, outcome observations, and reviewed memory lifecycle.

Neither system replaces the other. The backing service does not store trace
content. A run can carry the same `traceId` in JSONL, Sentry, and service
history so an operator can move from a cost or outcome record to the matching
Sentry trace. Service history remains useful when operational trace retention
has ended. Sentry remains the place to inspect model and tool spans.

## Where To Query

| Starting Point | Query Surface | Pivot | Answers | Next Step |
| -------------- | ------------- | ----- | ------- | --------- |
| `trace_id` from CLI summary, JSONL, or `Workflow initialized` | Sentry Traces and Logs | `span_id` | full run timeline, slow/error span | inspect skill or workflow span |
| Sentry `event_id` | Sentry Issues/Event | `trace_id`, `operation`, `warden.trigger.name`, `gen_ai.agent.name` | exception context and owning workflow | query trace logs |
| GitHub repository or Action run | Sentry Spans, Logs, and Metrics | `vcs.owner.name`, `vcs.repository.name`, `cicd.pipeline.run.id`, `github.event.name` | startup outcome, failure stage, and recent runs | open matching trace |
| Skill or trigger name | Sentry Spans, Issues, Metrics | `gen_ai.agent.name`, `warden.trigger.name` | failing skill, model cost, finding count | inspect hunk or agent spans |
| File path or hunk | Sentry Spans | `code.file.path`, `warden.hunk.line_range` | hunk analysis state and extraction failures | inspect agent span |
| Model, tool, or token symptom | Sentry Spans | `gen_ai.*`, `gen_ai.tool.name` | Claude turn, tool, cost, and token behavior | inspect child spans |
| Stale comment or fix-eval symptom | Sentry Spans and Metrics | `warden.fix_eval.finding_id`, `warden.fix_eval.verdict` | whether a finding was evaluated or resolved | inspect fix eval span |

## Investigation Pivots

| Pivot | Meaning | Found In | First Query |
| ----- | ------- | -------- | ----------- |
| `trace_id` | one Warden run trace | CLI verbose summary, JSONL, logs, issues, spans | open trace |
| `span_id` | one workflow, skill, hunk, model, or tool span | logs, spans | inspect span |
| `event_id` | captured Sentry error | Sentry issue/event | open event |
| `vcs.repository.name` | repository name | Action root span, logs, metrics | repo runs |
| `vcs.owner.name` | repository owner or org | Action root span, logs, metrics | repo runs |
| `vcs.repository.url.full` | canonical repository URL | Action root span, logs, metrics | exact repo runs |
| `github.event.name` | Action event name | `cicd.workflow` root span, logs, metrics | action entry |
| `cicd.pipeline.run.id` | GitHub Actions run ID | Action root span, logs, metrics | action run |
| `cicd.pipeline.run.url.full` | GitHub Actions run URL | Action root span, logs, metrics | action run |
| `warden.trigger.name` | matched Warden trigger | trigger exceptions | trigger failures |
| `gen_ai.agent.name` | configured or resolved skill/agent | spans, issues, metrics | skill timeline |
| `code.file.path` | file being analyzed or judged | hunk/file/fix spans | file analysis |
| `gen_ai.conversation.id` | Claude Code SDK session ID | `gen_ai.invoke_agent` span | agent session |
| `warden.fix_eval.finding_id` | finding comment identity | fix evaluation spans | fix verdict |

## Query Recipes

Trace log history after opening a Sentry event, CLI JSONL run, or verbose CLI
summary.

```text
dataset=logs query='trace_id:"<trace_id>"'
fields=timestamp,level,message,trace_id,span_id,vcs.owner.name,vcs.repository.name,gen_ai.agent.name,warden.trigger.name,error.type,exception.message
sort=timestamp
```

Recent initialized GitHub Action workflows for a repository. Startup failures
that occur before workflow initialization appear in the root-span recipe below.

```text
dataset=logs query='message:"Workflow initialized" vcs.owner.name:"<owner>" vcs.repository.name:"<repo>"'
fields=timestamp,trace_id,github.event.name,cicd.pipeline.run.id,cicd.pipeline.run.url.full,warden.trigger.count,release,environment
sort=-timestamp
```

GitHub Action root spans, including input and environment startup failures.

```text
dataset=spans query='span.op:cicd.workflow vcs.owner.name:"<owner>" vcs.repository.name:"<repo>"'
fields=timestamp,trace,span_id,span.duration,github.event.name,cicd.pipeline.run.id,cicd.pipeline.run.url.full,warden.action.outcome,warden.action.stage,warden.error.code,error.type
sort=-timestamp
```

Analysis workflow child span after finding the Action root and copying its
trace ID.

```text
dataset=spans query='trace:"<trace_id>" span.op:workflow.run'
fields=timestamp,trace,span_id,span.duration,warden.trigger.count,warden.finding.count,error.type
sort=-timestamp
```

Skill execution timeline for a slow or failing skill.

```text
dataset=spans query='span.op:skill.run gen_ai.agent.name:"<skill_name>"'
fields=timestamp,trace,span_id,span.duration,gen_ai.agent.name,warden.trigger.name,warden.file.count,warden.finding.count,error.type
sort=-timestamp
```

`warden.trigger.name` is present only for trigger-backed runs. Direct CLI skill
runs have `gen_ai.agent.name` without trigger metadata.

File or hunk analysis for a suspicious path.

```text
dataset=spans query='span.op:skill.analyze_hunk code.file.path:"<path>"'
fields=timestamp,trace,span_id,span.duration,gen_ai.agent.name,warden.hunk.line_range,warden.hunk.failed,warden.finding.count,warden.sdk.num_turns,error.type
sort=-timestamp
```

Agent turns spent on hunks that produced candidate findings. Use it to size a
skill's `maxTurns`.

```text
dataset=spans query='span.op:skill.analyze_hunk gen_ai.agent.name:"<skill_name>" warden.finding.count:>0'
fields=warden.sdk.num_turns,count(),sum(warden.finding.count)
sort=warden.sdk.num_turns
```

Verifier verdict for each candidate finding. Join to the hunk by `trace`,
`code.file.path`, and a `code.line.number` inside `warden.hunk.line_range`, and
to fix evaluation by `warden.finding.id` = `warden.fix_eval.finding_id`.

```text
dataset=spans query='span.op:skill.verify_finding gen_ai.agent.name:"<skill_name>"'
fields=timestamp,trace,span_id,warden.finding.id,code.file.path,code.line.number,warden.verification.verdict
sort=-timestamp
```

Agent/model calls for token or provider symptoms.

```text
dataset=spans query='span.op:gen_ai.invoke_agent gen_ai.agent.name:"<skill_name>"'
fields=timestamp,trace,span_id,span.duration,gen_ai.conversation.id,gen_ai.request.model,gen_ai.response.model,gen_ai.usage.input_tokens,gen_ai.usage.output_tokens,gen_ai.usage.cache_read.input_tokens,gen_ai.usage.cache_creation.input_tokens,error.type
sort=-timestamp
```

Structured auxiliary calls use `span.op:gen_ai.chat` and include
`warden.ai.task` (`extraction`, `deduplication`, `fix_quality`,
`fix_evaluation`, `consolidation`, or `skill_build`) when available.

Tool calls inside a Claude Code SDK turn or structured tool loop.

```text
dataset=spans query='span.op:gen_ai.execute_tool gen_ai.tool.name:"<tool_name>"'
fields=timestamp,trace,span_id,span.duration,gen_ai.agent.name,warden.ai.task,gen_ai.tool.name,error.type
sort=-timestamp
```

Captured trigger or workflow exceptions.

```text
dataset=issues query='warden.trigger.name:"<trigger_name>" OR gen_ai.agent.name:"<skill_name>" OR operation:"<operation>"'
fields=timestamp,event_id,trace_id,operation,warden.trigger.name,gen_ai.agent.name,error.type,exception.message
sort=-timestamp
```

Finding fix evaluation and stale comment resolution.

```text
dataset=spans query='span.op:fix_eval.evaluate warden.fix_eval.finding_id:"<finding_id>"'
fields=timestamp,trace,span_id,span.duration,code.file.path,code.line.number,gen_ai.agent.name,warden.fix_eval.verdict,warden.fix_eval.raw_verdict,warden.fix_eval.used_fallback,error.type
sort=-timestamp
```

Repository-level health and cost.

```text
dataset=metrics query='metric:warden.action.runs OR metric:warden.workflow.runs OR metric:warden.skill.duration OR metric:warden.gen_ai.cost.usd vcs.owner.name:"<owner>" vcs.repository.name:"<repo>"'
fields=timestamp,metric,vcs.owner.name,vcs.repository.name,cicd.pipeline.run.id,warden.action.outcome,warden.action.stage,warden.error.code,gen_ai.agent.name,gen_ai.request.model,value
sort=-timestamp
```

Total findings in a time window, segmented by skill and repository. Use the
Sentry time picker for the window. Query `skill.run` spans so the count uses
the final post-processed findings, not per-hunk candidates.

```text
dataset=spans query='span.op:skill.run warden.finding.count:>0'
fields=timestamp,trace,span_id,span.duration,vcs.owner.name,vcs.repository.name,gen_ai.agent.name,warden.trigger.name,warden.finding.count
aggregate=sum(warden.finding.count) by gen_ai.agent.name,vcs.owner.name,vcs.repository.name
sort=-timestamp
```

Add `gen_ai.agent.name:"<skill_name>"`, `vcs.owner.name:"<owner>"`, or
`vcs.repository.name:"<repo>"` to narrow the same query.

Fix evaluation verdict breakdown for a skill. Use the Sentry time picker for
the window.

```text
dataset=spans query='span.op:fix_eval.evaluate gen_ai.agent.name:"<skill_name>"'
fields=timestamp,trace,span_id,span.duration,vcs.owner.name,vcs.repository.name,gen_ai.agent.name,code.file.path,code.line.number,warden.fix_eval.finding_id,warden.fix_eval.verdict,warden.fix_eval.raw_verdict,warden.fix_eval.used_fallback
aggregate=count() by warden.fix_eval.verdict,warden.fix_eval.used_fallback,gen_ai.agent.name,vcs.owner.name,vcs.repository.name
sort=-timestamp
```

Finding lifecycle from analysis to fix evaluation. First find the evaluation
span by finding ID, then open the trace or query the trace ID with the path and
skill from that span.

```text
dataset=spans query='span.op:fix_eval.evaluate warden.fix_eval.finding_id:"<finding_id>"'
fields=timestamp,trace,span_id,span.duration,vcs.owner.name,vcs.repository.name,gen_ai.agent.name,code.file.path,code.line.number,warden.fix_eval.finding_id,warden.fix_eval.verdict,warden.fix_eval.raw_verdict
sort=-timestamp
```

```text
dataset=spans query='trace:"<trace_id>" (span.op:skill.run OR span.op:skill.analyze_hunk OR span.op:fix_eval.evaluate) gen_ai.agent.name:"<skill_name>"'
fields=timestamp,span.op,span_id,span.duration,code.file.path,warden.hunk.line_range,warden.finding.count,warden.fix_eval.finding_id,warden.fix_eval.verdict,warden.fix_eval.raw_verdict,error.type
sort=timestamp
```

Incremental review outcomes for a skill. A high `not_saved` count, or
`matched` lines whose `carried_hunk_count` stays near zero, means later
pushes re-review code that was already reviewed. `lookup_path` and
`github_calls` show what each lookup cost in GitHub API calls, and
`diff_source` whether the baseline diff came from git or the compare API,
and `fallbacks` why a cheaper step was passed over.

```text
dataset=logs query='message:"Incremental review" gen_ai.agent.name:"<skill_name>"'
fields=timestamp,trace_id,vcs.repository.name,warden.trigger.name,warden.incremental.outcome,warden.incremental.reason,warden.incremental.hunk_count,warden.incremental.carried_hunk_count,warden.incremental.lookup_path,warden.incremental.github_calls,warden.incremental.diff_source,warden.incremental.fallbacks
aggregate=count() by warden.incremental.outcome,warden.incremental.reason
sort=-timestamp
```

## Domains

### Workflow Entry

The CLI or GitHub Action did not start, selected no work, or failed while
building repository context.

Events: `Workflow initialized`, top-level CLI/action fatal error

Spans: `cicd.workflow`, `workflow.run`, `workflow.init`, `config.load`

Metrics: `warden.action.runs`, `warden.workflow.runs`

Attributes: `trace_id`, `vcs.owner.name`, `vcs.repository.name`,
`vcs.repository.url.full`, `warden.source`, `github.event.name`,
`cicd.pipeline.name`, `cicd.pipeline.run.id`,
`cicd.pipeline.run.url.full`, `warden.trigger.count`,
`warden.finding.count`, `warden.action.outcome`, `warden.action.stage`,
`warden.error.code`

### Trigger And GitHub Review

The Action ran, but checks, comments, review posting, or trigger execution
failed.

Events: operation tags `create_core_check`, `fetch_existing_comments`,
`post_thread_reply`, `dismiss_review`, `update_core_check`

Spans: `workflow.setup`, `workflow.execute`, `trigger.execute`,
`workflow.review`

Attributes: `warden.trigger.name`, `gen_ai.agent.name`, `operation`,
`vcs.owner.name`, `vcs.repository.name`

### Skill Analysis

A skill was slow, returned no findings, failed every hunk, or analyzed the
wrong files.

Events: `Skill execution started`, `Skill execution complete`

Spans: `skill.run`, `skill.analyze_file`, `skill.analyze_hunk`

Attributes: `gen_ai.agent.name`, `warden.file.count`, `code.file.path`,
`warden.hunk.count`, `warden.hunk.line_range`, `warden.hunk.failed`,
`warden.finding.count`, `warden.sdk.num_turns`

### Agent And Model

Claude Code SDK execution, Anthropic calls, model choice, tokens, tool use, or
provider failures look wrong.

Events: SDK/runtime errors captured on the owning skill or trigger

Spans: `gen_ai.invoke_agent`, `gen_ai.chat`, `gen_ai.execute_tool`

Attributes: `gen_ai.agent.name`, `gen_ai.conversation.id`,
`gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`,
`gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`,
`gen_ai.usage.cache_creation.input_tokens`,
`gen_ai.tool.name`

### Finding Pipeline

Findings were extracted, deduplicated, verified, merged, or stripped
unexpectedly.

Events: `Suggested fix quality gate`

Spans: skill spans, `skill.verify_finding`, plus auxiliary
`gen_ai.invoke_agent` spans

Metrics: `warden.extraction.attempts`, `warden.extraction.findings`,
`warden.dedup.total`, `warden.dedup.unique`, `warden.dedup.removed`,
`warden.fix_gate.checked`, `warden.fix_gate.stripped_deterministic`,
`warden.fix_gate.stripped_semantic`, `warden.fix_gate.semantic_unavailable`

Attributes: `gen_ai.agent.name`, `warden.extraction.method`,
`warden.finding.id`, `warden.verification.verdict`,
`warden.fix_gate.checked`, `warden.fix_gate.stripped_deterministic`,
`warden.fix_gate.stripped_semantic`, `warden.fix_gate.semantic_unavailable`

### Fix Evaluation And Stale Comments

Existing Warden comments were not resolved, were judged incorrectly, or fix
evaluation failed.

Events: operation tags `fetch_fix_context`, `evaluate_fix_attempts`,
`evaluate_fix_attempt`, `resolve_stale_comments`

Spans: `workflow.resolve`, `fix_eval.run`, `fix_eval.evaluate`

Attributes: `warden.fix_eval.comment_count`, `warden.fix_eval.finding_id`,
`gen_ai.agent.name`, `warden.fix_eval.verdict`,
`warden.fix_eval.raw_verdict`,
`warden.fix_eval.used_fallback`, `code.file.path`, `code.line.number`

### Local Run Logs

A local CLI report exists, but the matching Sentry trace or run metadata is
needed.

Events: JSONL records in `.warden/logs/*.jsonl`

Spans: `skill.run`, `skill.analyze_file`, `skill.analyze_hunk`,
`gen_ai.invoke_agent`

Attributes: `traceId` in JSONL, `runId`, `headSha`, `model`,
`gen_ai.agent.name` in telemetry

## Configuration

| Setting | Controls | Default |
| ------- | -------- | ------- |
| `WARDEN_SENTRY_DSN` | Enables Sentry logs, issues, traces, and metrics | disabled |
| `WARDEN_MODEL` | Fallback model recorded on gen AI spans and JSONL | SDK default when unset |
| `WARDEN_ANTHROPIC_API_KEY` | Anthropic auth for CI and auxiliary calls | falls back to `ANTHROPIC_API_KEY` or Claude auth |
| `ANTHROPIC_API_KEY` | Secondary Anthropic auth source | unset |
| `GITHUB_REPOSITORY` | Action repository scope for `vcs.*` attributes | GitHub Actions only |
| `GITHUB_EVENT_NAME` | Action event and `github.event.name` attribute | GitHub Actions only |
| `GITHUB_RUN_ID` | Action run scope for `cicd.pipeline.run.*` attributes | GitHub Actions only |
| `GITHUB_WORKFLOW` | Action workflow name for `cicd.pipeline.name` | GitHub Actions only |
| `GITHUB_JOB` | Action job name for `cicd.pipeline.task.name` | GitHub Actions only |
| CLI `--output` | Explicit JSONL output location | `.warden/logs/` run file |

## Attribute Notes

- `vcs.*`, `code.*`, and `gen_ai.*` fields follow OpenTelemetry semantic
  conventions where applicable.
- `cicd.*` fields follow OpenTelemetry CI/CD semantic conventions for GitHub
  Actions run metadata where there is a direct match.
- `warden.*` fields are Warden-owned local attributes for concepts that do not
  have OpenTelemetry semantic attributes, such as triggers, hunks, finding
  counts, and fix evaluation.
- `github.event.name` is GitHub-specific because OpenTelemetry does not define
  the workflow trigger event name as a standard CI/CD attribute.
- `gen_ai.request.messages` and `gen_ai.response.text` may contain prompt or
  model text. Use IDs, models, tokens, and status fields for triage unless the
  incident specifically requires content inspection.
- `traceId` in JSONL is the same production pivot as Sentry `trace_id`.

## References

- [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/)
- [OpenTelemetry GenAI agent spans](https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-agent-spans/)
- [OpenTelemetry VCS attributes](https://opentelemetry.io/docs/specs/semconv/registry/attributes/vcs/)
- [OpenTelemetry code attributes](https://opentelemetry.io/docs/specs/semconv/registry/attributes/code/)
- [OpenTelemetry CI/CD attributes](https://opentelemetry.io/docs/specs/semconv/registry/attributes/cicd/)
- [Sentry AI Agents module](https://develop.sentry.dev/sdk/telemetry/traces/modules/ai-agents/)
- [Sentry JavaScript Node SDK logs](https://docs.sentry.io/platforms/javascript/guides/node/logs/)
