# Agents

Define each role's task, instructions and expected result.
The planner proposes a fix and outlines the implementation steps.
The [workflow](../workflows/) chooses the next stage.
Before opening a pull request, the workflow always runs the verifier on a separate model. The planner cannot skip this step.
