# Execution environment

Put runtime adapters, environment setup, status checks and cleanup here. Switching from a CLI to a hosted runtime should leave the [role instructions](../agents/README.md) intact.

For example, [governance](../governance/README.md) decides when to stop. The orchestrator requests cancellation. The runtime adapter translates that request into a provider call and reports what happened.
