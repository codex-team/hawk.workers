# Run diagnostics

Define trace events, timing, token usage and failure categories here. A tool event could carry run and step identifiers, tool name, duration and outcome. Omit raw prompts, payloads and model responses by default.

The worker should be able to resume from [run state](../run/README.md) even when diagnostic records expire. Spending limits belong in [governance](../governance/README.md).
