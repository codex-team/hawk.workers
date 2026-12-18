# Worker entry point

`index.ts` connects the Hawk worker to the [application](application/) and supplies the [infrastructure adapters](infrastructure/).
Keep shared rules in the [domain](domain/) so they can run without Hawk or a database.
