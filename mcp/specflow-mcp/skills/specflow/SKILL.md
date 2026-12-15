---
name: specflow
description: >-
  Use when the user requests Specflow to create, execute, resume, or rework
  a ticket workflow, asks for its next step, or invokes /specflow or $specflow.
  Applies to standard features, bug fixes, and documentation workflows managed
  by the Specflow MCP server.
---

# Specflow

Use Specflow's persisted workflow state to drive work through reviewed stages.
Read state before deciding what to do; approval, implementation, and advancement
are separate operations. The same workflow applies to Codex, Claude Code and
OpenCode. Use each client's native skill invocation; OpenCode can load
`skill({name: "specflow"})` or use a natural-language request. Installing this skill
does not create a slash command in clients that do not support one. Resolve
supporting files relative to this skill's directory.

## Workspace specifications: shared design and per-repository Dev

For tools that identify a workflow by **specId + scope + optional repoId**, follow
this workspace contract. The repoId/ticketId instructions below are legacy
compatibility guidance, not permission to bypass workspace Start boundaries.
Discover the available scoped tools and inspect their schemas before calling
them; use platform results, never guessed paths, identifiers or workflow state.

- A specification is identified by `{ticketId}--{uuid}`. Ticket ID is a display
  and Jira lookup field, not the unique storage key. Read existing specifications
  before creating a new one. A spec center is a remote document repository; None
  selects local storage. Do not require a product manager to register a local
  coding checkout to create or review shared design.
- Shared design contains **SPEC → REQUIREMENTS**. REQUIREMENTS includes
  acceptance criteria and interface/BO contracts. Obtain its approved context
  through the scoped platform tools; do not invent or manually align contracts.
- Dev contains **DESIGN → DEVELOP → TEST → BUILD → DEPLOY → OPS** separately
  for each coding repo. Select the repoId and read its own progress and bound
  shared version. Respect skipped stages and stop on missing or stale approvals.
- **Approve does not authorize execution.** It publishes the reviewed version
  and opens the next stage. An approval response, next-action hint, file event,
  browser navigation or restored session cannot grant a Start permission. Work
  only with an explicit current-stage permission bound to specId, scope, repoId,
  stage, phase and revision. If it is absent, report Awaiting Start and yield.
  An earlier request to drive the whole ticket does not authorize each subsequent
  stage automatically. A user can Start the current step in Dashboard or through
  the platform's explicit supported start operation.
- Approved DEVELOP plans stay in DEVELOP awaiting **Start implementation**.
  Do not claim tasks or modify source until this phase is authorized. Submit
  current-plan/current-attempt implementation reports for human review; only
  approval of all required reports advances TEST, which again waits for Start.
  Revise/Reject may authorize the current step's redo through the platform.
  Reopen invalidates affected downstream results and waits for Start.
- For SPEC and REQUIREMENTS, use the supplied **SPECFLOW_HOME/cache** directory
  (default `~/.specflow/cache/`) as cwd. The platform provides preset coding
  repositories cached at their main-branch commits, plus spec repository context.
  Read the supplied repository manifest to discover related code; these coding
  caches are read-only and do not require developer-directory mappings. Do not
  clone, update or switch a cache yourself while another task may be reading it.
- For every Dev stage and TEST/BUILD command, use the developer's validated
  **mapped local repository directory** supplied by the platform. A missing
  mapping blocks execution; never substitute a coding cache. Preserve the
  developer's branch and existing edits. Do not automatically create a worktree,
  checkout, reset or stash. An existing user-managed worktree may be the mapping.
- Stage prompts are read-only **spec-center presets** under
  `{rootDir}/prompt-templates/`, alongside coding-repositories.json. All business
  repos of a center share them. Use scoped template/context retrieval and the
  built-in fallback when absent; Dashboard has no edit/generate/Mark curated
  entry. Do not write templates into a coding repo as part of a workspace flow.
- The host saves metadata and artifacts under `specs/{specId}/shared/` or
  `specs/{specId}/dev/{repoId}/`. Public workflow.json contains published state.
  Draft overlays, Agent runtime, recovery records and raw check logs belong to
  that flow's ignored localData. Return outputs through the scoped platform
  operation or managed output schema, not direct JSON edits. The host performs
  exact Git approval commits/pushes; agents never approve, publish or start the
  next stage autonomously. Restart and migration never reissue execution permission.

## Managed Dashboard execution

When the host explicitly supplies a **Specflow managed execution** contract,
perform only its supplied artifact or claimed implementation task. Return the
requested structured result and end the turn. The host calls AppCore for
submission, claims, implementation logging, checks and stage advancement; MCP
tools are intentionally absent in this mode. Do not run the interactive loop,
poll approval, self-approve, or ask the user to type a continuation message.
Read repository instructions and use the supplied approved context. Artifact
turns are read-only. In the managed Codex runner, implementation turns may
edit only the supplied execution directory when the current contract permits it.
Workspace Dev uses the developer's mapped checkout; legacy handoffs can still
supply an existing worktree. Managed
Claude Code and OpenCode turns use read tools and return the supplied structured
file changes: repository-relative paths and COMPLETE UTF-8 contents (null for
deletion). The host validates and applies those changes. They must not edit files
or run commands themselves. Follow the supplied contract and schema for the
active adapter; never infer write permission from the agent's name alone.
Human decisions stay in Dashboard, including completed-subtask review before
TEST. A workflow decision does not authorize command escalation or deployment.

## Legacy repo/ticket tools: connect and identify

Use this section only for legacy repoId/ticketId interfaces. If the platform
exposes scoped specId workflows, use the workspace contract above instead.

1. Discover the Specflow MCP tools exposed in this session and inspect their input
   schemas. Operation names below are MCP operation labels; map them to the actual
   callable names. Do not assume a client-specific namespace. If required tools
   are missing, report which capability is unavailable and the client setup or
   reload needed. Do not substitute JSON edits, direct AppCore calls, or invented
   tool results for platform operations.
2. Resolve the user's target repository, using the current Git root when none is
   specified. Match its resolved path to `list_repos`; use that entry's `id`. Never
   hardcode a repository ID. For Dashboard handoff context, match both its explicit
   canonical Repository ID and Repository path against `list_repos`. Verify the
   supplied Working directory against the ticket's registered worktree; use that
   directory for source changes without registering it as a new repository. Read
   the ticket again before editing. Do not edit while Dashboard automation is
   enabled or still stopping. Pausing execution alone does not disable automation
   or transfer execution ownership. Continue in IDE only previews context; opening
   or copying it does not pause execution or change execution mode. If the repository
   is not registered, ask the user to add it in
   Dashboard; do not silently choose a different repository.
3. Extract the ticket ID and feature description; ask once if the ID is missing.
   Check `list_specs`/`get_spec` before creating anything. For an existing ticket,
   keep its template and plan and read `get_execution_status`.
4. For a new ticket, use `create_spec` with the requested `workflowKind`: standard
   by default, bugfix for an explicitly requested bugfix workflow, documentation
   for an explicitly requested documentation-only workflow. Keep `risk=normal`
   and `autoChecks=false` unless the user selects otherwise.
5. `templateStatus=none` means built-in prompts are available. Proceed to
   `get_stage_prompt`; generate repository templates only when requested.

Read the target repository's AGENTS.md/CLAUDE.md and configured stage prompts.
Use business documents only through the user's configured documentation source.

## Legacy execution state

To return IDE work to Dashboard, first stop IDE edits and commands. Finish and
validly log completed work, then complete its current claim; release your own
unfinished claims instead of marking unfinished work done. Let active platform
checks finish or use the supported recovery flow for interrupted checks. Never
release another agent's live claim. Reread state, then have the user use
**Resume in Dashboard**. `resume_execution` resumes platform execution state; it
does not transfer ownership to Dashboard. Once Dashboard owns the ticket, stop
the interactive IDE loop. Copying context or an old approval is not an ownership
transfer in either direction.

Use `get_execution_status` and its structured `actions`, refreshed after mutations,
as the next-step guide. Combine each action with the current spec, user request,
and tool schema; action objects are hints, not complete tool arguments.

| State or condition | Action |
|---|---|
| `completed` | Report completion and stop. No additional advance or regeneration. Historical `legacyCompletion` tickets also stay completed. |
| `paused` | Report pause and stop execution. Call `resume_execution` only when the user requests continuation/resumption. |
| Interrupted check or `failed` | Inspect the error and evidence output. Correct the cause; explicitly recover/retry when authorized. Do not repeat unsuccessful commands without a change. |
| Active check | Read status and let the check finish; do not start another check or change its artifact revision. |
| `get_stage_prompt` | Generate the current stage artifact using its prompt and approved context, then submit it. |
| `get_approval_status` | Wait for review of the submitted revision using a bounded call. |
| `claim_subtask` / `log_implementation` | Execute the approved development plan as described below. |
| `submit_implementation_review` | Submit completed implementation reports for Dashboard review. |
| `get_implementation_review` | Read the indicated subtask report; yield while human review is pending. |
| `run_stage_check` | Run the configured platform check and inspect its evidence. |
| `reopen_stage` | Reopen the returned stage with a concrete reason, then redo affected stages in order. The target can precede the current stage. |
| `advance_stage` | Advance the current approved and complete stage, then read the new state. |

For a status-only request, return findings and the next step without starting work,
resuming, or changing state. Empty actions are not permission to advance. When
the actions and user intent cannot be reconciled, report the specific blocker.

Pause prevents new platform execution; it does not terminate commands already
running or stop an external agent editing files. Do not promise an immediate kill.
An existing approval, task completion, or passed check should not be replayed just
because a session restarted. Recover interrupted checks with `resume_execution`,
which does not automatically rerun them or release live claims.

## Generate, submit, and review

- Obtain `get_stage_prompt`. It includes approved upstream snapshots and valid
  implementation logs; use `get_stage_context` for structured access. Required
  missing or stale inputs are blockers, not a reason to invent context.
- Submit artifacts through `record_ai_output`. The platform owns canonical paths
  and immutable history; use `specPath` and returned artifact paths. Do not write
  the canonical spec manually to a guessed `specs/` path.
- For SPEC, capture scope and acceptance criteria with stable IDs and nonempty
  `given`, `when`, `then` fields. For documentation workflows, make the documentation
  scope explicit.
- For REQUIREMENTS, put the full analysis and interface/BO contracts in Markdown
  `content`; there is no separate JSON requirements document. For
  DEPLOY, use `checklistItems` and rollback criteria. For OPS, set `logsSanitized`
  truthfully after reviewing the report. Use only fields the tool schema supports.
- A pending or approved artifact cannot be silently replaced. After rejection or
  a revision request, address `gate.comment` and resubmit the current stage. To
  change previously approved work, use explicit rework.
- After submission, read execution actions: optional low-risk policy approval may
  already have approved TEST/BUILD. Otherwise call `get_approval_status` with
  `waitMs=30000` (maximum 60000; 0 for a snapshot). After two unchanged timeout
  responses, report the pending stage/revision and yield unless the user requested
  continued monitoring. Do not busy-loop or claim that one call waits indefinitely.
- Human review happens in Dashboard and is bound to the reviewed revision. Do not
  self-approve on the user's behalf. After a decision, reread state before acting.

Skip stages marked `skipped` by the selected template. Do not manufacture approvals
or run a fixed eight-stage loop. DEPLOY/OPS artifacts do not authorize pushing,
publishing, sending notifications, or deploying; perform external actions only
within the user's explicit authorization.

## DEVELOP: approved plan, then implementation

Before coding, register a nonempty plan with `set_develop_subtasks`: use stable IDs,
descriptions, `dependsOn`, and repository-relative `files` declarations. When the
tool schema supports `title`, provide a short, meaningful task name (prefer under
60 characters); keep full instructions in `description`. Preserve existing task
IDs and titles when updating a plan. Do not rewrite an approved plan just to
shorten task names: older tasks display a shortened description automatically. Link each
task to one acceptance criterion ID using `requirementRef`; use `testRefs` for
planned/actual tests. Register referenced criteria in SPEC first. Submit the plan
with `record_ai_output` and wait for its current revision to be approved. Changing
the task list invalidates plan approval.
Use exactly one persisted criterion ID per `requirementRef`, never comma-separated
IDs or ranges. For existing tickets without criteria, omit the optional reference
or use the empty value permitted by the supplied schema; do not invent IDs.

After plan approval, implement outstanding tasks; do not immediately advance or
submit another DEVELOP artifact. For each task:

1. Read the current spec and task. Skip completed tasks. Claim a ready pending task
   with `claim_subtask`; obtain `claimId` from that task in the returned spec.
   Dependencies must be complete and declared files must not conflict with running
   tasks. Work sequentially unless parallel agent execution is authorized.
2. For a running claim from a resumed session, establish that it belongs to this
   work before using it. Do not take over another agent's active work. Read
   `get_implementation_logs` when reconciling interrupted work: raw logs include
   history, so only matching `subtaskId`, `developRevision`, and `taskAttempt` count.
3. Implement and verify the claimed work using ordinary code tools. Record
   `log_implementation` with the current `claimId`, actual changed/created files,
   summary, statistics, and relevant artifacts. Describe what was actually built.
   File-only changes may use an empty artifacts object when changed files are
   recorded; an entirely empty implementation is invalid.
4. Call `set_subtask_completed` with `completed=true` and the current `claimId`.
   Prefer this idempotent operation over `toggle_subtask`. If the same claim already
   has a current revision/attempt log and the implementation is verified, complete
   it without rewriting code or duplicating its log. Reconcile ambiguous tool
   timeouts by rereading state before retrying.
5. If work is abandoned or must be retried, use `release_subtask` with its claimId,
   then claim again. A new attempt needs a new log. Release affected running
   dependents before resetting upstream completion or changing the plan.

When every task is complete and validly logged, submit implementation review and
wait for each current subtask report to receive human approval in Dashboard.
Completion does not authorize entering TEST. Review tokens bind plan revision,
task attempt and source fingerprint; code changes require fresh review. Address
implementation revision comments from task review history and redo affected
tasks using their new attempt. Follow `advance_stage` only after valid approvals. Keep the
approved plan artifact intact; implementation logs provide the completion record.
Use `get_traceability` before integration review to find missing requirement/file/
test links. Do not invent references to make the traceability report look complete.

Dashboard supports **Review all reports**, **Approve all pending**, **Revise all
pending**, and **Reject all pending**, as well as individual review. Only the
human uses these review controls; never call browser/HTTP approval routes on their
behalf. After any batch decision, reread the entire task list, current reviews,
review history and next actions. Batch revision/rejection uses a shared comment
and resets affected tasks and their dependents for rework. Reclaim only ready
tasks using their returned attempts, preserve still-valid completed work, keep
the approved plan, and submit fresh implementation reports after rework. A batch
decision applies to the reviewed report versions, not future reports or code.
Preserving completed work does not preserve its approval: batch revision/rejection
clears all current task reviews, including tasks whose completion remains valid.
After rework, resubmit all missing reports and wait for fresh approvals as required
by the returned state; do not redo unaffected code just to recreate its report.

## TEST and BUILD: platform evidence

Read `.specflow/checks.json` and the current tool schema. Run `run_stage_check` for
the current TEST/BUILD stage. It executes configured argv and persists actual exit
code, output, coverage, timing, and a source fingerprint. Ordinary shell checks
may help diagnose failures, but do not satisfy the platform gate.

TEST requires exit 0 and actual Istanbul coverage-summary `total.lines` coverage
of at least 80%; BUILD requires exit 0. The test report must be a fresh JSON file
under repository `coverage/`, without symlink traversal. Missing configuration or
unsupported reports (for example raw JaCoCo XML) need a repository-specific check
configuration/converter that emits actual measured line totals in the supported
format. Do not invent coverage or substitute test-pass rate for line coverage.

Inspect evidence before proceeding. Failure, timeout, truncated output, missing
coverage, or source drift blocks approval/advance. AI metrics are descriptive only;
`buildSuccess=true` cannot satisfy BUILD. Repository checks cannot overlap across
tickets. On a busy check, wait/read status rather than launching a competing one.

Submit an accurate result artifact after checking evidence, unless the current
artifact is already pending/approved. A pending result may have its check rerun
without resubmission; request revision/rework if its text needs changing. Approved
results require rework before a new check. After code changes, follow the earliest
invalid evidence action: at BUILD, stale TEST evidence requires reopening TEST.

## Rework

For a requested scope change or a recovery action, use `reopen_stage` with the
reached target stage and a specific reason. It preserves historical artifacts and
approvals but invalidates affected downstream work, task completion, and evidence.
Never reuse stale outputs as approved inputs or patch JSON to restore approval.
Finish/recover affected checks and explicitly release affected task claims first.
Resume from the returned current stage. Already completed legacy tickets enter
rework only for an actual requested change; do not migrate or regenerate them merely
to replace their historical evidence with new checks.
