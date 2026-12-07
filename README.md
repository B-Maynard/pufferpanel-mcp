# pufferpanel-mcp

An MCP server that lets an AI agent manage a [PufferPanel](https://github.com/pufferpanel/pufferpanel) v3 install:
create and configure servers, set CurseForge modpacks and update them, change settings and variables,
edit config files, run backups, manage scheduled tasks, and grant user access.

It talks to the panel's REST API with an OAuth2 client, so it works with any panel you can reach over HTTP(S).

## Setup

1. **Create an OAuth client in the panel.** Use a dedicated panel user for the agent rather than your own
   admin account, and give that user only the server permissions it needs. Copy the client ID and secret.
2. **Build the server**
   ```bash
   cd pufferpanel-mcp
   npm install
   npm run build
   ```
3. **Register it with your MCP client.** For Claude Code:
   ```bash
   claude mcp add --transport stdio pufferpanel \
     --env PUFFERPANEL_URL=https://panel.example.com \
     --env PUFFERPANEL_CLIENT_ID=... \
     --env PUFFERPANEL_CLIENT_SECRET=... \
     --env CURSEFORGE_API_KEY=... \
     -- node /absolute/path/to/pufferpanel-mcp/dist/index.js
   ```
   Or add it to `.mcp.json` / your client's config:
   ```json
   {
     "mcpServers": {
       "pufferpanel": {
         "command": "node",
         "args": ["/absolute/path/to/pufferpanel-mcp/dist/index.js"],
         "env": {
           "PUFFERPANEL_URL": "https://panel.example.com",
           "PUFFERPANEL_CLIENT_ID": "...",
           "PUFFERPANEL_CLIENT_SECRET": "...",
           "CURSEFORGE_API_KEY": "..."
         }
       }
     }
   }
   ```
   `CURSEFORGE_API_KEY` is optional. Without it, modpacks can still be set by ID, but the version lookups are skipped.

Use `https://` for the panel URL. The client secret travels with every token request, and the server warns
on plain `http://` to any host other than localhost.

## Running in Docker, reachable over Tailscale

The image runs the server over Streamable HTTP at `/mcp` instead of stdio, so other machines on your tailnet
can connect to it. Compose starts a Tailscale sidecar that joins your tailnet, and the MCP container shares its
network. Nothing is published on the host, so the only way in is the tailnet.

1. **Create a Tailscale auth key** at https://login.tailscale.com/admin/settings/keys. Reusable is fine.
2. **Configure it:**
   ```bash
   cp .env.example .env
   # fill in PUFFERPANEL_URL, PUFFERPANEL_CLIENT_ID, PUFFERPANEL_CLIENT_SECRET, TS_AUTHKEY
   # and a token for MCP_AUTH_TOKEN:  openssl rand -hex 32
   ```
   `PUFFERPANEL_URL` must be reachable from the container. `localhost` on the Docker host does not work, since the
   container has its own network. Use the panel's LAN, Tailscale, or public address.
3. **Start it:**
   ```bash
   docker compose up -d --build
   docker compose logs -f mcp
   ```
4. **Connect from any tailnet machine.** The node is named `TS_HOSTNAME` (default `pufferpanel-mcp`). Send
   `Authorization: Bearer <MCP_AUTH_TOKEN>` with each request:
   ```bash
   claude mcp add --transport http pufferpanel http://pufferpanel-mcp:3000/mcp \
     --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
   ```
   `http://pufferpanel-mcp:3000/mcp` works with MagicDNS. Otherwise use the node's `100.x` address. Traffic is
   encrypted by WireGuard, so plain HTTP is fine on the tailnet.

To let the agent upload files, put them in `./uploads` (or set `PUFFERPANEL_UPLOAD_HOST_DIR`). The folder is
mounted read-only at `/uploads`.

The server speaks stdio unless `MCP_TRANSPORT=http` is set, so the local setup above is unchanged. HTTP mode
requires `MCP_AUTH_TOKEN` (at least 16 characters). `/healthz` answers without auth and returns only `{"status":"ok"}`.
Sessions that sit idle for 30 minutes are dropped.

Treat `MCP_AUTH_TOKEN` like the panel secret. Anyone with it can manage every server the OAuth client can reach,
so keep the panel user's permissions narrow.

## Tools

| Area | Tools |
|---|---|
| Servers | `pp_list_servers`, `pp_get_server`, `pp_get_server_status`, `pp_power`, `pp_rename_server`, `pp_create_server`, `pp_install_server`, `pp_delete_server`, `pp_list_nodes` |
| Console | `pp_read_console`, `pp_send_command` |
| Settings | `pp_get_definition`, `pp_update_definition`, `pp_get_variables`, `pp_set_variables` |
| Modpacks | `pp_get_modpack`, `pp_search_modpacks`, `pp_list_modpack_files`, `pp_set_modpack` |
| Files | `pp_list_files`, `pp_read_file`, `pp_write_file`, `pp_delete_file` |
| Backups | `pp_list_backups`, `pp_create_backup`, `pp_restore_backup`, `pp_delete_backup` |
| Tasks | `pp_list_tasks`, `pp_run_task` |
| Access | `pp_list_server_users`, `pp_set_server_user`, `pp_remove_server_user` |
| Uploads | `pp_list_uploads`, `pp_upload`, `pp_extract_archive` |
| Templates | `pp_list_templates`, `pp_get_template` |

### Typical flows

- **Set up a modpack server:** `pp_search_modpacks` → `pp_list_modpack_files` → `pp_create_server` with the
  `minecraft-curseforge` template and `variables: { projectId, fileId, memory, eula }`, `install: true`.
- **Update a modpack:** `pp_get_modpack` (shows whether a newer release exists) → `pp_power stop` →
  `pp_set_modpack`. It backs up first and runs the install.
- **Change a setting:** `pp_get_variables` → `pp_set_variables` (for example `memory`). Stop and restart the
  server for the change to apply. For install-time variables, reinstall too.
- **Edit a config file:** `pp_read_file` → edit → `pp_write_file`. The whole file is replaced.
- **Install a pack from files you provide:** put the server pack or mod files in your upload folder
  (`PUFFERPANEL_UPLOAD_DIR`), then `pp_list_uploads` → `pp_upload` (a folder, or a zip/tar.gz) →
  `pp_extract_archive` if it is an archive. The extract result lists likely start scripts. Set the run command with
  `pp_update_definition` (for example `{ "run": { "command": "sh extracted/run.sh" } }`), accept the EULA with
  `pp_write_file` on `eula.txt` if needed, then start the server.

## Uploading server files

Uploads send raw bytes, so jars, zips, and other binaries work. There is no size limit on files or uploads. The agent can only send files from the folder you
set in `PUFFERPANEL_UPLOAD_DIR`. Paths are resolved first, so `..` and symlinks that point outside the folder are
refused, and symlinks inside it are skipped. Uploads and extracts need the server stopped. A folder is copied in
under its own name, like `cp -r`. Existing files are not overwritten unless `overwrite: true` is passed. The whole
upload is checked for conflicts before any bytes are sent. Extraction replaces files with the same names.

Verified against v3.0.9: a 3 MB binary round-tripped byte-for-byte, a 16 MB file streamed, and zip and tar.gz packs
were extracted and their start script ran.

## Safety model

- Destructive tools (`pp_delete_server`, `pp_delete_file`, `pp_restore_backup`, `pp_delete_backup`,
  `pp_remove_server_user`) refuse unless the caller passes `confirm: true`. The server instructions tell agents
  to get the user's agreement first.
- Definition edits, modpack changes, and restores require the server to be stopped. The tools check this first
  and return a clear error, so the agent never half-applies a change.
- `pp_set_modpack` and `pp_install_server` take a backup first by default (`backup: true`). Pass `backup: false`
  only if you have another copy.
- `pp_set_modpack` rejects servers without a CurseForge install step, so a mistyped server ID can't turn an
  ordinary server into a modpack server.
- With a CurseForge key, `fileId: 0` resolves to a concrete file ID before saving, and the tool rejects files
  the author has blocked from third-party download.
- Errors from the panel come back as readable text, with the OAuth secret never included.

## Known issues

- **Backups crash the whole panel on recent `v3` branch builds.** On the `v3` branch, commit `a8e95f76`
  (2026-09-04, "Refactor codebase to use the filesystem for all os calls") left `servers/server.go` with a
  `backupServer` field that nothing assigns. `StartBackup` then dereferences nil in a goroutine, and the process
  panics. I reproduced this on branch HEAD (`bf2c420`). The v3.0.9 release and the commit just before `a8e95f76`
  do not have the bug, and backups worked on v3.0.9 in testing. If you run a branch build from after
  `a8e95f76`, pass `backup: false` and avoid `pp_create_backup` until it is fixed upstream.
- **A server with no `run.stop` command cannot be stopped gracefully.** The panel sends the configured stop
  command, and with none set nothing happens. `pp_power` warns in that case. Use `kill` or set `run.stop`.
- **`GET /data` only returns user-editable variables**, even for admins. This server reads the full variable
  set from the definition, so modpack `projectId`/`fileId` are visible.
- **CurseForge search endpoints are unverified against the live API.** I had no CurseForge key to test with. The
  search and file-listing calls follow the public CurseForge v1 API (game 432, class 4471) and are covered by
  unit tests with a stub, not a live call. The modpack install path itself has not been run against CurseForge
  either. The failure path was tested live (no key set → install reports `failed`).

## Testing

```bash
npm test            # build + unit and HTTP transport tests (no network; uses a fake panel)
npm run test:e2e    # drives a live panel over stdio; creates and deletes its own servers and templates
```

The e2e test needs `PP_E2E_URL`, `PP_E2E_CLIENT_ID`, `PP_E2E_CLIENT_SECRET`, and `PP_E2E_USER_EMAIL` (an existing
second panel user for the access-grant step). Set `PP_E2E_CF_KEY` to also exercise CurseForge lookups.

Verified against PufferPanel **v3.0.9** (release): all 19 e2e steps pass.

## Layout

- `src/index.ts`: entry point; picks stdio or HTTP from `MCP_TRANSPORT`
- `src/http.ts`: Streamable HTTP transport with bearer auth, per-session servers, and `/healthz`
- `Dockerfile`, `docker-compose.yml`: container image and the Tailscale sidecar setup
- `src/panel-client.ts`: OAuth2 client-credentials auth with token refresh, and error mapping
- `src/curseforge.ts`: optional CurseForge client (search, files, latest release)
- `src/operations.ts`: state checks, backups, and install with console-based progress
- `src/uploads.ts`: local upload folder confinement, planning, and streaming
- `src/modpacks.ts`: modpack detection and the set-modpack workflow
- `src/tools/*.ts`: MCP tool definitions, grouped by area
