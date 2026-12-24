# Documentary MCP

**Current deployed release:** v0.2.5  
**Next design:** [v0.3 Asset Acquisition Architecture & Rights Safeguards](docs/V0.3_ASSET_ACQUISITION_ARCHITECTURE.md) (architecture only; download implementation is not enabled).

A remote, cloud-hosted MCP server for documentary production. Claude Web is the controller; this service stores job state and media in Cloudflare.

## Current scope: v0.2.5

- Remote MCP endpoint at `/mcp` using Cloudflare Agents SDK `createMcpHandler`.
- Bearer API-key authentication for Claude Web.
- D1 job and event tracking.
- R2 voice-over storage and independent object verification.
- One-time, expiring browser upload links for voice-over audio.
- Free-first asset discovery from Openverse, Wikimedia Commons and the Library of Congress.
- Normalized asset candidate metadata, provider status and source/rights provenance in D1.
- Library of Congress image variants are normalized into preview thumbnails and best-available image URLs. Each format reports endpoint, elapsed time, timeout threshold and failure type when a request fails.
- Visual candidate review state and explicit, user-confirmed rights-review state.
- Bounded visual previews returned as MCP image content.

The current v0.2.5 scope discovers and catalogs candidate assets, returns persisted media URLs, and deduplicates the same provider asset across research runs. It does not yet download research assets or render video. No new paid service or API key is required for the initial providers.

## MCP tools

| Tool | Purpose |
|---|---|
| `system_status` | Check Worker, D1 and R2 |
| `create_documentary_job` | Create job and issue voice-over upload link |
| `create_voiceover_upload` | Create a replacement one-time upload link |
| `get_job_status` | Read job state and recent events |
| `verify_job_storage` | Independently check that the job's recorded media objects exist in R2 |
| `list_recent_jobs` | List recent jobs |
| `search_documentary_assets` | Search free-first sources and store normalized candidates in D1 |
| `list_asset_candidates` | List candidates with source and rights metadata |
| `preview_asset_batch` | Return up to 10 candidate thumbnails for Claude's visual review |
| `review_asset_candidates` | Record visual approve/reject decisions; does not clear rights |
| `set_asset_rights_status` | Record an explicitly user-confirmed item-level rights decision |

## Asset source and rights policy

- Openverse: image discovery. Openverse itself warns that its license metadata may be inaccurate; verify each selected work at its original source page.
- Wikimedia Commons: image and video discovery via the MediaWiki Action API. Use file-page metadata to inspect creator, credit and license fields.
- Library of Congress: photo and film/video discovery via its public JSON API. A Library of Congress result is not automatically cleared for commercial reuse; keep item-level Rights Advisory/Rights and Access information.

Candidate visual approval is not legal approval. Candidate rights stay `pending` or `unknown` until the user confirms the individual asset's rights evidence. Assets marked `restricted` must not be used. No asset download tool is enabled in this release.

## Upload flow

1. Claude calls `create_documentary_job`.
2. The MCP returns a one-time upload URL.
3. The user opens that URL and uploads the narration audio.
4. The Worker stores the audio in R2 and records its object key in D1.
5. Claude calls `get_job_status` and `verify_job_storage` to verify metadata and object existence.

Upload links expire after 24 hours and can be used once. The current upload limit is 100 MB.

## Deploy

The project uses the Cloudflare CLI (`cf`), not Wrangler.

1. Install dependencies with `npm install`.
2. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in your environment.
3. Create a secrets JSON file containing `MCP_API_KEY` (never commit this file).
4. Run `npx cf build`.
5. Run `npx cf deploy --secrets-file .secrets.json`.

For automated deployment, add the following GitHub Actions repository secrets. The workflow builds and validates every push; it deploys only when all three secrets are present.

- `CLOUDFLARE_API_TOKEN`: restricted Cloudflare token for Worker deployment.
- `CLOUDFLARE_ACCOUNT_ID`: target Cloudflare account identifier.
- `MCP_API_KEY`: private bearer key used by Claude's custom connector.

## D1 migrations

SQL migration history is stored in `migrations/` and tracked in `schema_migrations`. Migration 0003 adds the asset research run and candidate catalog; migration 0004 deduplicates the same provider asset across research runs. v0.3 proposed migrations are documented separately and have not been applied.

## Security and rights

- API keys are stored as Worker secrets, never in source.
- Voice-over upload links are random, hashed in D1, single-use, and expire after 24 hours.
- R2 objects are private; no public bucket access is enabled.
- Original source URLs, creator/attribution fields and license metadata are retained for provenance.
- The system does not make legal determinations; item-level reuse rights must be reviewed and explicitly confirmed by the user.
