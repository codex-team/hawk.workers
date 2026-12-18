# End-to-end tests

Check that [Fix planning](../../src/application/workflows/fix-planning/) returns a plan without editing the source or opening a pull request.
Start [Fix implementation](../../src/application/workflows/fix-implementation/) with the selected plan version.
Expect exactly one test pull request after successful verification and authorization, or a clear explanation of why the run stopped.
Even when the planner adds no checks, the verifier must run. A missing or failed verdict must prevent publication.
