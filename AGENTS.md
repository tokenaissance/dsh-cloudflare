# LayerFS

- Project: `dsh-cloudflare/dsh-cloudflare` in the SQLite Store `dsh-cloudflare` on `docker`.
- Sandbox: `dsh-cloudflare` on `docker`. The image has Node 24 and Git.
- Use the `setup` Branch until its changes reach the Git upstream.
- Commit Linux dependencies in `runtime/node_modules` on the setup Branch.
- Run `corepack pnpm install --frozen-lockfile --config.auto-install-peers=false` in `runtime`.
- Remove the generated `.pnpm-store` before a Workspace commit.
- Do not commit secrets, build output, logs, or caches.
- The type check uses DSH 0.4.0-rc.1 packages from npm.
- Deliver changes through a Git clone outside LayerFS.
- The user decides upgrades, removals, and compaction.
