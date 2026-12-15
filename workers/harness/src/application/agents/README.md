# Agents

Define each role's task, instructions and expected result.
For example, the planner returns a proposed fix and plans for implementation and verification.
The [workflow](../workflows/) chooses the next stage.

**Open:** whether planning stays in the first stage of Fix error or becomes a separate workflow. `verifier.ts` is needed only if a verification plan asks for a model review.
