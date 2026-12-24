# Governance MVP

This package is the policy boundary for every Harness capability. A caller must
authorize a tool before invoking it and check the budget before starting an
attempt. The default is human-initiated, development-only, read-only access.

Included in the MVP:

- allowlisted read-only tools;
- explicit project, environment and workspace-path scope;
- default denial of writes, shell, package installation and auto-run;
- iteration, token, cost and consecutive-failure circuit limits.

The planner may propose writes, but it cannot grant itself permission. The
orchestrator must create a new policy when a human explicitly approves a write
phase. Production access, credentials, notifications and publication remain
separate adapter-level decisions.

`createPolicy(workspaceRoot, { projectId })` requires a nonempty project ID and
an existing workspace, and resolves its real path. The read-only allowlist
accepts only read-only tool names; other capabilities require explicit flags.
Authorization checks the real target (or the nearest existing ancestor for new
files) and denies inaccessible or dangling links. File adapters must recheck
containment when opening files and prevent concurrent link replacement; a
prior authorization decision alone cannot prevent filesystem races.

Context redaction recognizes phone numbers in `phone`, `phoneNumber`,
`phone_number`, `mobile`, and `telephone` fields (including JSON). Unlabelled
numbers are preserved because they may be timestamps, release IDs, or other
diagnostic evidence. This heuristic does not identify all PII in free text.

Call `beginAttempt({ tokens, costUsd })` with an explicit maximum reservation
and enforce that maximum through provider request limits. It returns an attempt
ID. Always call `finishAttempt(id, actualUsage, succeeded)` after execution,
including failed calls. Reservations count against the budget until settled;
settlement records actual usage once and updates the failure counter. Admission
is serialized and fails closed on audit errors. Completion keeps actual usage
even if its audit write fails. A provider overrun is recorded and rejected;
the gate cannot undo spending already incurred by a provider.

Run the standalone tests with
`node node_modules/jest/bin/jest.js --config workers/harness/jest.config.js --runInBand`.
