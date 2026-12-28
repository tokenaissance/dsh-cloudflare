# Local testing

These checks cover single-user sessions. They do not create Cloudflare resources.

Install the dependencies, then run:

```sh
cd runtime
corepack pnpm typecheck
corepack pnpm test
cd worker
corepack pnpm smoke
corepack pnpm smoke:recovery
```

`smoke` checks identity, writer leases, event order, and stale-lease isolation. `smoke:recovery` uses the DSH session provider to create a session and write an event. The test simulates a process exit without lease release. It restarts Miniflare, waits 31 seconds, and opens the session to read the event.

`tests/dsh-http-e2e.mjs` uses the DSH Web API to create and verify a session. Start the DSH container with a connection to local Miniflare. Run the script inside the container with Node in `create` mode. Record the session ID from its output. Restart the container. Run the script in `verify <session ID>` mode. The script checks unauthenticated access, the token exchange, and the session list. It reads the token from `/tmp/dsh-token` inside the container and does not print it.

The container restart test verifies session records only. The tests do not verify recovery of workspace files, attachments, or credentials. They also do not verify external model access, actual Cloudflare Access, container outbound interception, or deployment.
