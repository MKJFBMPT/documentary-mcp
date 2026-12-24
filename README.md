# Documentary MCP

A remote, cloud-hosted MCP server for documentary production. Claude Web is the controller; this service stores job state and media in Cloudflare.

## v0.1 scope

- Remote MCP endpoint at `/mcp` using Cloudflare Agents SDK `createMcpHandler`.
- Bearer API-key authentication.
- D1 job and event tracking.
- R2 voice-over storage.
- One-time, expiring browser upload links for voice-over audio.
- Health endpoint at `/health`.

This is the foundation release. It does **not** yet perform research, asset discovery, editing, or video rendering. Those capabilities will be added in later versions.

## Cloud resources

- Worker: `documentary-mcp`
- D1: `documentary-mcp-db`
- R2: `documentary-mcp-assets`
- Public Worker base URL: `https://documentary-mcp.152mkjishh.workers.dev`

## MCP tools

| Tool | Purpose |
|---|---|
| `system_status` | Check Worker, D1 and R2 |
| `create_documentary_job` | Create job and issue voice-over upload link |
| `create_voiceover_upload` | Create a replacement one-time upload link |
| `get_job_status` | Read job state and recent events |
| `verify_job_storage` | Independently check that the job's media objects exist in R2 |
| `list_recent_jobs` | List recent jobs |

## Upload flow

1. Claude calls `create_documentary_job`.
2. The MCP returns a one-time upload URL.
3. The user opens that URL and uploads the narration audio.
4. The Worker stores the audio in R2 and records its object key in D1.
5. Claude calls `get_job_status` to verify the upload.

Upload links expire after 24 hours and can be used once. The current upload limit is 100 MB.

## Deploy

The project uses the Cloudflare CLI (`cf`), not Wrangler.

1. Install dependencies with `npm install`.
2. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in your environment.
3. Create a secrets JSON file containing `MCP_API_KEY` (never commit this file).
4. Run `npx cf build`.
5. Run `npx cf deploy --secrets-file .secrets.json`.

For automated deployment, add the following GitHub Actions repository secrets. The workflow builds and validates every push; it deploys only when all three secrets are present.

GitHub Actions deploys pushes to `main`. Add these repository secrets before enabling deployment:

- `CLOUDFLARE_API_TOKEN`: restricted Cloudflare API token for Worker deployment.
- `CLOUDFLARE_ACCOUNT_ID`: the target Cloudflare account ID.
- `MCP_API_KEY`: a private key used by Claude's custom connector.

## D1 migrations

The initial schema already exists in the provisioned D1 database. SQL history is kept in `migrations/`. Migration 0002 adds one-time upload tokens and asset metadata.

## Security

- API keys are stored as Worker secrets, never in source.
- Voice-over upload links are random, hashed in D1, single-use, and expire after 24 hours.
- R2 objects are private; no public bucket access is enabled.
