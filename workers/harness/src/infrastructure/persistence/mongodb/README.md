# MongoDB run store

MongoDB is one option for implementing the [run store](../../../application/ports/).
Check the saved version before writing so a stale worker cannot overwrite newer progress.
