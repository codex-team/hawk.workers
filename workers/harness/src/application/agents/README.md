# Agents

Define each role's task, instructions and expected result.
The planner proposes a fix and outlines the implementation steps.
The [workflow](../workflows/) chooses the next stage.
Before opening a pull request, the workflow always runs the verifier on a separate model. The planner cannot skip this step.

The verifier expects the workflow to handle each verdict:

- `approved`: open a pull request only for the patch with the returned `patchId`.
- `needs_context`: load what `missingInfo` names and verify the same patch again. If it is still missing, stop and report it.
- `rejected`: send all `issues` to the implementer and verify the revised patch.

**Open:** who creates the patch ID, which component loads the missing information, and how many revisions a run allows.
