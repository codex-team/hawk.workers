# Hawk Harness

This proposal groups tasks into [workflows](src/application/workflows/) that share [agents](src/application/agents/) and [tools](src/application/tools/).
A Hawk worker passes a manual request to Harness, which runs the selected workflow and tracks its progress.
The [source files](src/) and [tests](tests/) are placeholders, so the worker is not registered yet.

A line starting with **Open** in a directory README marks placeholders for contracts the team has not agreed on yet. Their paths show where the code would go, not a decision.
