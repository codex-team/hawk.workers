# External clients

Translate service requests, responses and errors here. A Hawk client might load an event for a selected project. A repository client might fetch a file at a specific revision or read CI results for a commit.

A client can serve callers that never involve a model. Put model-facing input schemas in [tools](../tools/README.md) and evidence selection in [context](../context/README.md). Keep agent runtime controls in [execution](../execution/README.md).
