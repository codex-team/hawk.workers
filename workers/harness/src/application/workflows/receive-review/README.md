# Receive review

This directory reserves a place for the second workflow. Two decisions affect its inputs and output.

- Does it process feedback on an existing pull request or inspect a proposed diff and produce its own findings?
- Who decides whether a finding starts a new Fix error run?

Keep the decision to start a fix explicit. A review finding alone does not grant permission to change code.
