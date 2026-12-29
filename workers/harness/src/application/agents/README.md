# Agents

Define each role's task, instructions and expected result.
The planner proposes a fix and outlines the implementation steps.
The [workflow](../workflows/) chooses the next stage.
Before opening a pull request, the workflow always runs the verifier on a separate model. The planner cannot skip this step.

## Planner

The planner produces a fix plan from the issue, repository revision, diagnosis, evidence, and optional reviewer feedback.

Each invocation makes one model call. The workflow controls context collection, retries, and budget limits.

### Results

- `ready` — Save the proposed plan for review.
- `needs_context` — Preserve the requests in a private artifact
  and collect additional context before replanning.
- `blocked` — Stop planning and preserve the reason.

### Feedback

The workflow may provide a previous plan and a reviewer's reason for requesting a revision.

The implementation steps apply to the recommended solution.

**Open:** How the workflow handles selection of an alternative solution and whether it requires replanning.

**Open:** Whether verifier feedback can trigger replanning.