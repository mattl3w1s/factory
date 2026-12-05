# Context as a productivity system

## Design intent

Local agents are trusted. Narrowing a task's working set is about reducing irrelevant reads, distraction, repeated localization, context pollution, inference cost and time. It is not an attempt to prevent an agent from discovering information. A worker must be able to widen its scope cheaply when the initial view is insufficient.

Keep the task contract and executable acceptance oracle independent of context policy. Changing which files the solver initially sees must not change the requirements or its verification predicates. Write admission policy is a separate mechanism for coherent patches and oracle integrity.

## Current profiles

| Profile | Behavior |
|---|---|
| minimal | No task-specific path recommendations; native solver searches normally. |
| graph | Existing lexical filename/path hints. |
| focused | Up to three matching seed files, prioritizing explicitly mentioned paths, then direct incoming/outgoing import neighbors, capped at eight files. An empty match produces no artificial restriction. |

The focus plan uses no inference. Its algorithm, selected files, reasons, size and indexed file count are recorded in the context.focus event. The assembled prompt recommends starting with those files and explicitly allows unrestricted expansion. Native CLI tools still have their ordinary checkout access. The current index is a heuristic file/import graph, not semantic code intelligence. The numbers are testable defaults, not universal optima.

## Next implementation milestones

1. Build a commit-keyed structural symbol index (SCIP/CodeGraph/Tree-sitter) and evidence graph with cheap query APIs.
2. Add optional Pi tools that default search, file listing, references and dependency queries to the task working set. Direct reads and an explicit broaden-search operation should work immediately, without human approval, escalation or a new model session. Preserve ordinary tools for the unrestricted baseline.
3. Let delegating agents choose child working sets, not merely prescribe fixed roles. Use separate sessions and workspaces for parallel work; share concise artifacts instead of transcripts. A child can widen its view when evidence demands it.
4. Expose equivalent facilities to native Claude/Cursor clients where their official interfaces allow it. Do not build authentication workarounds or claim that CLI prompts enforce actual read scope.
5. Make scope profiles, prefetch, graph ranking and context budgets replaceable. Compare with the plain agent on each model upgrade.

## Evidence

The target is lower total cost and faster verified outcomes without quality loss. Observe actual file reads and search calls where provider telemetry exposes them, working-set size, prompt size, context expansion count, time, token/cache usage, resolution and cost per verified task. Unobservable reads are unknown. Avoid treating fewer reads as success if resolution declines.

Compare paired tasks under the same baseline, model, time limit and oracle. Measure narrow vs broad scope, including tasks with nonlocal dependencies and intentionally misleading localization hints. Retain a focus mechanism only when the result justifies it. A faster future model should be able to ignore or disable every focus treatment without changing acceptance.
