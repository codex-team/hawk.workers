# Application

Accept a task, start a run and save progress after each stage.
The orchestrator executes the stage chosen by the [workflow](workflows/) and resumes interrupted work from saved state.

`governance/gate.ts` authorizes capabilities and serializes budget reservations.
A denied authorization throws after auditing. One iteration is one admitted
model or tool attempt, not a workflow stage; workflows must supply their own
limits. The default of eight is a conservative fallback, not an agent benchmark.
Only a human-approved phase may enable writes or checks. Every admitted attempt
must be settled once with actual usage, including failures; provider limits must
enforce reservations before execution. Accounting survives settlement audit errors.

Use one gate per run. Resume from the latest fully settled budget only. Its
iteration count determines the next attempt ID. Report costs in USD to at most
nine decimal places. The gate accounts for reservations and charges in integer
nanodollars and rejects finer precision.
