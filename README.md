# Documentary MCP

**Current production Worker:** v0.3.0 (deployed)  
**Current release status:** v0.3.0 is deployed; migrations 0005/0006 are applied to production D1.

A remote, cloud-hosted MCP server for documentary production. Claude Web is the controller; this service stores job state and media in Cloudflare.

## Current production scope: v0.3.0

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

v0.3.0 adds append-only item-level rights evidence, research-run history, one-at-a-time controlled acquisition into the existing private R2 bucket, MIME/signature/size validation, provider host allowlists, idempotency, and acquisition verification. It does not render or edit video.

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
| `record_asset_rights_review` | Record append-only item-level evidence and explicit user confirmation |
| `list_asset_rights_reviews` | Read complete rights review history |
| `list_asset_candidate_research_history` | Read every run associated with a candidate |
| `download_asset_candidate` | Download one approved, rights-verified candidate into private R2 |
| `list_asset_acquisitions` | List successful, blocked, and failed acquisition attempts |
| `verify_asset_storage` | Verify one acquisition against R2 using `head()` |

## Automated security-policy tests

Run the rights-policy regression tests with:

```bash
npm test
```

The tests exercise the same pure policy functions called by the Worker. They cover visual approval, missing/unknown/restricted rights, explicit user confirmation, intended-use mismatch, superseded reviews, stale evidence snapshots, rights-metadata invalidation, provider host allowlists, unsafe URL rejection, and supported image/video file signatures. These tests do not make network requests, download media, or write to D1/R2. Full upstream HTTP/redirect and R2 streaming behavior still requires separate integration checks.

## Asset source and rights policy

- Openverse: image discovery. Optional OAuth credentials are read from Worker secrets `OPENVERSE_CLIENT_ID` and `OPENVERSE_CLIENT_SECRET`; without them, requests remain anonymous and subject to the lower anonymous rate limit. Register an application through the Openverse API docs to obtain credentials. Openverse itself warns that its license metadata may be inaccurate; verify each selected work at its original source page.
- Wikimedia Commons: requests identify this project with a descriptive User-Agent and include MediaWiki `maxlag=5` to avoid adding load when the API is lagging.
- Wikimedia Commons: image and video discovery via the MediaWiki Action API. Use file-page metadata to inspect creator, credit and license fields.
- Library of Congress: photo and film/video discovery via its public JSON API. A Library of Congress result is not automatically cleared for commercial reuse; keep item-level Rights Advisory/Rights and Access information.

Candidate visual approval is not legal approval. Candidate rights stay `pending` or `unknown` until the user confirms the individual asset's rights evidence. Assets marked `restricted` must not be used. Acquisition is limited to allowlisted Library of Congress and Wikimedia media hosts; Openverse downloads remain blocked until a fixed host policy is reviewed.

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
- `OPENVERSE_CLIENT_ID` and `OPENVERSE_CLIENT_SECRET` (optional): registered Openverse API OAuth credentials. If both are present, deployments bind them as Worker secrets; otherwise Openverse remains anonymous.

## D1 migrations

SQL migration history is stored in `migrations/` and tracked in `schema_migrations`. Migration 0003 adds the asset research run and candidate catalog; migration 0004 deduplicates the same provider asset across research runs; migrations 0005 and 0006 add candidate history, rights evidence audit, and acquisition tracking. Migrations 0005/0006 are applied to production D1. The Worker must be deployed from the matching v0.3.0 commit.

## Security and rights

- API keys are stored as Worker secrets, never in source.
- Voice-over upload links are random, hashed in D1, single-use, and expire after 24 hours.
- R2 objects are private; no public bucket access is enabled.
- Original source URLs, creator/attribution fields and license metadata are retained for provenance.
- The system does not make legal determinations; item-level reuse rights must be reviewed and explicitly confirmed by the user.
