# Hawk Harness

This proposal groups tasks into [workflows](src/application/workflows/) that share [agents](src/application/agents/) and [tools](src/application/tools/).
A Hawk worker passes a manual request to Harness, which runs the selected workflow and tracks its progress.
The [source files](src/) and [tests](tests/) are placeholders, so the worker is not registered yet.
