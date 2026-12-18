# Fix implementation

The proposed [workflow](workflow.ts) starts with a plan from [Fix planning](../fix-planning/).

1. [Load the plan](load-plan.ts). Read the selected plan version and prepare an isolated workspace at the recorded source revision.
2. [Implement the fix](implement.ts). Apply the planned changes and save the resulting patch.
3. [Verify the patch](verify.ts). Run the [checks](../../../domain/verification/) against the saved patch and record the results.
4. [Finalize the run](finalize.ts). Open a pull request only if this patch passed verification and publication is authorized. Otherwise, report what remains unresolved.

If the patch fails a check, return to implementation and verify the revised patch.
If the sandbox fails, retry the same checks on the same patch. Both retries count toward the [run limits](../../../domain/governance/).
