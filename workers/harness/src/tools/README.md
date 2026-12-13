# Tools available to a model

Define tool descriptions, input validation and handlers for capabilities supplied by Harness. Reuse an existing runtime tool if it provides the required controls.

For example, a file reader validates a relative path, checks [permissions](../governance/README.md) and asks a [repository client](../integrations/README.md) for the contents at the selected revision. The client owns the provider's API format.
