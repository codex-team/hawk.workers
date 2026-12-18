# Fix planning

The proposed [workflow](workflow.ts) produces a plan for [Fix implementation](../fix-implementation/) without changing the source code.

1. [Load the issue](load-issue.ts). Check access and collect the error details, including the stack trace and release when available.
2. [Inspect the source](inspect-source.ts). Identify the relevant revision and trace the code path that led to the error.
3. [Diagnose the failure](diagnose.ts). Explain the likely cause and cite the evidence. If the cause is unclear, report what is missing and stop.
4. [Write the plan](plan.ts). Describe the proposed fix and the files it affects. Save the plan with the source revision for review.
