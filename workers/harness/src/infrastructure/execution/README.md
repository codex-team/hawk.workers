# Execution

Create an isolated workspace for a patch, run approved checks and clean up afterward.
Keep publishing credentials outside the sandbox.

File adapters must recheck real-path containment when opening files and prevent
concurrent link replacement. Authorization rejects parent traversal and outside
or dangling links, but cannot prevent later filesystem races. Checks require an
explicit permission and approved sandbox restrictions.

**Open:** `sandbox.ts`, the isolation technology.
