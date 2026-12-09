---
name: discogs-nextjs-deploy-local
description: Redeploy the Discogs viewer app to localhost via Docker Compose. Rebuilds images with --no-cache but keeps the Redis `cache` volume (all cached collection/wantlist data), so no re-sync is needed. Use when the user says "deploy", "redeploy", "deploy locally", "rebuild the app", or wants to bring the local docker stack up fresh.
allowed-tools: Bash(docker compose *), Bash(printenv GIT_REPO), Bash(test -f *)
---

# discogs-nextjs-deploy-local

Do a clean image rebuild of the Discogs viewer stack (web, worker and the Redis `cache` service) with Docker Compose, **without** deleting the `cache` volume. All cached user data (collection, wantlist, folders, sync info) lives only in Redis, on that volume, so it survives every redeploy and the user doesn't need to re-sync from Discogs.

If the user _does_ want a factory reset that also deletes the data, they must ask for it explicitly ("wipe volumes", "factory reset", "clear cache and redeploy"). See "Full wipe" at the bottom.

## Repository location

The repo must be cloned to exactly **`$GIT_REPO/music/discogs-nextjs-viewer`**. Below, `REPO` means that path.

## How to run commands (important)

1. **Find the literal path first.** Run `printenv GIT_REPO`. If it prints nothing, stop and tell the user to export `GIT_REPO` (the root folder of their git checkouts) and to clone the repo to `$GIT_REPO/music/discogs-nextjs-viewer`. Otherwise `REPO` is `<that value>/music/discogs-nextjs-viewer` (for example `/git/music/discogs-nextjs-viewer`).
2. **Write `REPO` as the literal absolute path** in every command. Never write `$GIT_REPO`, `~` or `$(…)` in a command: the permission check prompts on any path computed at run time.
3. **Run each command as one plain `docker compose …` invocation.** `docker` runs outside the sandbox, because it needs `/var/run/docker.sock`, but only in that form. So: no `cd`, no relative paths such as `../.env.local`, and no `&&`, `;`, `||` or pipes (`| tail`, `2>/dev/null || true`). A command that breaks these rules runs inside the sandbox and fails with `socket: operation not permitted`.

Run each step below as its own Bash call, in order, and never in parallel.

## Preconditions

- `test -f REPO/.env.local` succeeds. If the file is missing, stop and tell the user; do not go on.
- The Docker daemon is running.

## Steps

1. **Tear down** the stack and remove the images this compose file built. Do **not** add `-v`: the `cache` volume must survive.

    ```bash
    docker compose -f REPO/compose/docker-compose.yml --env-file REPO/.env.local down --rmi local
    ```

    `--rmi local` removes only images built from this compose file (`compose-web`, `compose-worker`), not pulled base images such as `redis`.

2. **Rebuild** all images without cache. This is slow, so use `timeout: 600000` on the Bash tool:

    ```bash
    docker compose -f REPO/compose/docker-compose.yml --env-file REPO/.env.local build --no-cache --quiet
    ```

3. **Start** the stack detached:

    ```bash
    docker compose -f REPO/compose/docker-compose.yml --env-file REPO/.env.local up -d
    ```

4. **Check** the containers:

    ```bash
    docker compose -f REPO/compose/docker-compose.yml --env-file REPO/.env.local ps
    ```

5. **Confirm startup.** Both services are ready within a few seconds of `up -d`: dependencies are installed in the image, and `.dockerignore` keeps the host's `node_modules` out. Check that `web` logs `✓ Ready in …` and `worker` logs `BullMQ Worker is ready to process jobs!`:

    ```bash
    docker compose -f REPO/compose/docker-compose.yml --env-file REPO/.env.local logs --tail 12 web worker
    ```

    If either one shows `Progress: resolved …` lines (a `pnpm install` running at startup), the host's `node_modules` got into the image. Check that `REPO/.dockerignore` still lists `node_modules`, then rebuild.

    The sandbox can't reach `localhost:3000`, so don't try to `curl` it. Use the logs instead.

## After deploy

Tell the user:

- Which containers are up (from `ps`), and that `cache` is healthy.
- The web URL: <http://localhost:3000>
- The sync worker runs in its own container; no separate `pnpm dev:worker` is needed.
- The cached data was kept (the `cache` volume was not deleted); no re-sync is needed.

If a container isn't running, or keeps restarting, show its logs and report the failure:

```bash
docker compose -f REPO/compose/docker-compose.yml --env-file REPO/.env.local logs --tail 100 <service>
```

## Full wipe (only when the user explicitly asks)

Only if the user explicitly asks for a factory reset, clean slate or cleared cache: warn them first. After a wipe, every page is empty until a sync finishes, and the sync takes several minutes and uses Discogs API budget. Then replace step 1 with:

```bash
docker compose -f REPO/compose/docker-compose.yml --env-file REPO/.env.local down -v --rmi local
```

This deletes the `cache` volume (Redis data and the BullMQ queue). Afterwards the user has to start a sync from the app.
