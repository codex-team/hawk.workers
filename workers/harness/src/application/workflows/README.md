# Workflows

[Fix planning](fix-planning/) investigates an issue and stops with a plan for review.
[Fix implementation](fix-implementation/) starts from a selected version of that plan and verifies the resulting patch.

Each workflow defines its own stages, transitions and stopping conditions in `workflow.ts`.
Both workflows can reuse the same [agents](../agents/) and [tools](../tools/).
