# MCP Videy Bridge

Remote MCP server on Cloudflare Workers. It reuses the Videy upload behavior found in the supplied `videy.js` file, but removes the old chat/Markdown vault and exposes video operations as MCP tools.

**No S3 and no R2.** Videy hosts the MP4. Cloudflare KV stores only video metadata and short-lived upload-ticket state.

## Architecture

1. An MCP client calls `create_video_upload`.
2. The MCP tool returns a one-time upload ticket and a raw-binary HTTP endpoint.
3. The client/browser relay POSTs the MP4 bytes to `/ingest` with the ticket.
4. The Worker wraps the incoming stream in a multipart request and forwards it to `https://videy.co/api/upload`.
5. The Worker extracts the Videy video ID, stores metadata in KV, and updates ticket status.
6. MCP tools can list, search, inspect, and retrieve video URLs.

MCP tool calls are the control plane. Raw MP4 bytes travel through the separate HTTP ingest endpoint because MCP JSON tool arguments are not a reliable large-binary transport.

## Important attachment limitation

This Worker does **not** reach into a Gemini browser session or fetch a private Gemini chat attachment automatically. The attachment must first be made available to a client-side relay, browser download flow, or another authorized process that can POST the raw MP4 bytes to `/ingest`. A private attachment URL that requires browser cookies will not be accessible to this Worker unless the relay supplies the actual bytes.

## Videy behavior reused from the supplied Worker

- Upload endpoint: `https://videy.co/api/upload`
- Multipart field: `file` (configurable)
- `visitorId` query parameter
- Extracts the returned video ID from JSON, response text, or redirect location
- Produces `https://cdn.videy.co/{videoId}.mp4`
- Original worker's declared upload ceiling: 95 MiB

Videy's upload endpoint is not treated as a guaranteed public/stable API. It is an upstream behavior copied from the existing working Worker and should be re-tested after deployment.

## MCP tools

- `service_status`: service configuration and limits (does not expose secrets)
- `create_video_upload`: create a one-time upload ticket
- `get_upload_status`: check pending/completed/failed ticket status
- `list_videos`: list saved video metadata with KV cursor pagination
- `search_videos`: search recent metadata by title or filename
- `get_video`: retrieve metadata for one video ID
- `get_video_url`: return the CDN URL for a video ID
- `delete_video_record`: delete metadata from KV only; it does **not** delete the actual video from Videy

## HTTP routes

- `GET /health`: public health check
- `POST /ingest`: authenticated by one-time bearer upload ticket; body is raw MP4 bytes
- `POST /mcp`: Streamable HTTP MCP endpoint; requires `Authorization: Bearer <API_TOKEN>`
- `GET /mcp`: handled by the MCP SDK; use an MCP client, not a normal browser

### Raw upload request

Headers:

```http
Authorization: Bearer <ONE_TIME_UPLOAD_TICKET>
Content-Type: video/mp4
Content-Length: <exact byte count>
X-File-Name: render.mp4
X-Video-Title: My rendered video
```

Body: raw MP4 bytes, **not** Base64 and not multipart.

Example:

```bash
curl -X POST "https://YOUR-WORKER.workers.dev/ingest" \
  -H "Authorization: Bearer ONE_TIME_UPLOAD_TICKET" \
  -H "Content-Type: video/mp4" \
  -H "Content-Length: $(wc -c < render.mp4)" \
  -H "X-File-Name: render.mp4" \
  -H "X-Video-Title: Render test" \
  --data-binary @render.mp4
```

The upload ticket is one-time and expires after 20 minutes. Do not put the permanent `API_TOKEN` in a browser page or share it with Gemini. Create tickets through an authenticated MCP client, then give the short-lived ticket only to the relay doing that upload.

## Setup

### 1. Create a KV namespace

```bash
npx wrangler kv namespace create VIDEOS_KV
npx wrangler kv namespace create VIDEOS_KV --preview
```

Copy the returned IDs into `wrangler.toml` as `id` and `preview_id`.

### 2. Install and configure

```bash
npm install
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` and set `API_TOKEN` and `VIDEY_VISITOR_ID`.

Set `PUBLIC_BASE_URL` in `wrangler.toml` to the final Worker URL.

For production secrets:

```bash
npx wrangler secret put API_TOKEN
npx wrangler secret put VIDEY_VISITOR_ID
```

### 3. Run locally

```bash
npm run dev
```

Check:

```bash
curl http://localhost:8787/health
```

### 4. Deploy

```bash
npm run deploy
```

### 5. Connect an MCP client

Use the `/mcp` endpoint with Streamable HTTP and the bearer token:

```text
https://YOUR-WORKER.workers.dev/mcp
```

The example client configuration is in `mcp-client.example.json`.

You can also inspect tools with:

```bash
npx @modelcontextprotocol/inspector@latest
```

Set the Inspector connection URL to `http://localhost:8787/mcp` for local development or the deployed `/mcp` URL for production. Add the bearer token as an Authorization header.

## Limits and operational notes

- The default maximum is 95 MiB, matching the supplied Worker. Cloudflare's incoming request body limit is plan-dependent; the documented Free/Pro limit is 100 MB. The Videy upstream may impose a separate limit.
- The Worker streams raw request bytes into a multipart envelope instead of converting the entire file to Base64 or calling `request.arrayBuffer()`.
- The upload path requires `Content-Length` so it can reject oversized uploads before forwarding.
- KV is metadata storage, not video storage. MP4 bytes are hosted by Videy.
- KV list/search is metadata-only. `search_videos` scans up to the first 1,000 recent metadata records.
- The old `visitorId` default from the supplied source is deliberately not hard-coded. Configure your own value as a secret.
- No endpoint for deleting a Videy-hosted video was present in the supplied source. `delete_video_record` removes only the KV record.
- Add rate limiting/Cloudflare WAF rules before exposing this publicly.
