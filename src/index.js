import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

const DEFAULT_VIDEY_URL = "https://videy.co/api/upload";
const DEFAULT_MAX_BYTES = 95 * 1024 * 1024;
const TICKET_TTL_SECONDS = 20 * 60;
const RECORD_TTL_SECONDS = 60 * 60 * 24 * 365;
const encoder = new TextEncoder();

function textResult(value) {
    return {
        content:[{
            type: "text",
            text: JSON.stringify(value, null, 2)
        }]
    };
}
function errorResult(message) {
    return {
        isError: true,
        content:[{
            type: "text",
            text: message
        }]
    };
}
function json(value, status = 200, extraHeaders = {}) {
    return new Response(
        JSON.stringify(value, null, 2),
        {
            status,
            headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
                ...corsHeaders(),
                ...extraHeaders
            }
        }
    );
}
function corsHeaders() {
    return {
        "access-control-allow-origin": env.CORS_ORIGIN || "*",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "Authorization,Content-Type,Content-Length,X-File-Name,X-Video-Title",
        "access-control-max-age": "86400"
    };
}
function safeFilename(value) {
    const name = String(value || "video.mp4").split(/[\\/]/).pop().replace(/[\r\n"]/g, "_").trim();
    return(name || "video.mp4").slice(0, 160);
}
function cleanTitle(value) {
    return String(value || "").replace(/[\r\n]/g, " ").trim().slice(0, 180);
}
function validVideoId(value) {
    return typeof value === "string" && /^[a-zA-Z0-9_-]{5,120}$/.test(value);
}
async function sha256Hex(value) {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function makeId() {
    return crypto.randomUUID().replace(/-/g, "");
}
function timestampWIB() {
    const parts = new Intl.DateTimeFormat(
        "en-CA",
        {
            timeZone: "Asia/Jakarta",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23"
        }
    ).formatToParts(new Date());
    const p = Object.fromEntries(parts.map((x) =>[x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+07:00`;
}
function extractVideoId(data, raw, location) {
    const values = [
        data?.id,
        data?.videoId,
        data?.fileId,
        data?.videyId,
        data?.data?.id,
        data?.data?.videoId,
        data?.data?.fileId,
        data?.data?.videyId,
        data?.result?.id,
        data?.result?.videoId,
        data?.result?.fileId
    ];
    for (const value of values) {
        if (validVideoId(value?.trim?.()))
            return value.trim();
    }
    const text = `${String(raw || "")} ${String(location || "")}`;
    const patterns = [
        /["'](?:videoId|videyId|fileId|id)["']\s*:\s*["']([a-zA-Z0-9_-]{5,120})["']/i,
        /cdn\.videy\.co\/([a-zA-Z0-9_-]{5,120})\.mp4/i,
        /videy\.co\/v\/([a-zA-Z0-9_-]{5,120})/i
    ];
    for (const pattern of patterns) {
        const match = text.match(pattern);
        if (match)
            return match[1];
    }
    return null;
}
function bearer(request) {
    const value = request.headers.get("authorization") || "";
    return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}
function unauthorized() {
    return json({
        ok: false,
        error: "unauthorized"
    }, 401, {
        "www-authenticate": "Bearer"
    });
}
async function putJson(kv, key, value, ttl = RECORD_TTL_SECONDS) {
    await kv.put(key, JSON.stringify(value), {
        expirationTtl: ttl
    });
}
async function getJson(kv, key) {
    const raw = await kv.get(key);
    if (!raw)
        return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function createServer() {
    const server = new McpServer({
        name: "videy-mp4-bridge",
        version: "1.0.0"
    });

    server.registerTool(
        "service_status",
        {
            description: "Show Videy MP4 bridge status, configured upload ceiling, and public endpoint. Does not reveal credentials.",
            inputSchema: {}
        },
        async() => textResult(
            {
                service: "videy-mp4-bridge",
                status: "online",
                provider: "Videy",
                metadataStore: "Cloudflare KV",
                maxVideoBytes: Number(env.MAX_VIDEO_MIB || 95) * 1024 * 1024,
                uploadEndpoint: `${env.PUBLIC_BASE_URL || ""}/ingest`,
                mcpEndpoint: `${env.PUBLIC_BASE_URL || ""}/mcp`,
                timezone: "Asia/Jakarta"
            }
        )
    );

    server.registerTool(
        "create_video_upload",
        {
            description: "Create a one-time 20-minute upload ticket for one MP4. Then POST the raw binary MP4 bytes to the returned HTTP endpoint using the ticket as Bearer token. Do not Base64-encode the video.",
            inputSchema: {
                fileName: z.string().min(1).max(160).describe("Original MP4 filename, including .mp4"),
                title: z.string().max(180).optional().describe("Video title"),
                sizeBytes: z.number().int().positive().max(DEFAULT_MAX_BYTES).describe("Exact MP4 size in bytes")
            }
        },
        async({ fileName, title, sizeBytes }) => {
            if (!env.VIDEOS_KV)
                return errorResult("VIDEOS_KV binding is not configured.");
            const name = safeFilename(fileName);
            if (!name.toLowerCase().endsWith(".mp4"))
                return errorResult("Only .mp4 files are accepted.");
            const ticket = `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g,
            "");
            const ticketId = makeId();
            const ticketHash = await sha256Hex(ticket);
            const now = timestampWIB();
            const status = {
                ticketId,
                status: "pending",
                fileName: name,
                title: cleanTitle(title || name),
                sizeBytes,
                createdAt: now,
                expiresInSeconds: TICKET_TTL_SECONDS
            };
            await putJson(
                env.VIDEOS_KV,
                `ticket-auth:${ticketHash}`, {
                    ticketId,
                    fileName: name,
                    title: status.title,
                    sizeBytes
                }, TICKET_TTL_SECONDS
            );
            await putJson(env.VIDEOS_KV, `ticket-status:${ticketId}`, status, TICKET_TTL_SECONDS);
            const base = String(env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
            return textResult(
                {
                    ok: true,
                    ticketId,
                    uploadUrl: `${base}/ingest`,
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${ticket}`,
                        "Content-Type": "video/mp4",
                        "Content-Length": String(sizeBytes),
                        "X-File-Name": name,
                        "X-Video-Title": status.title
                    }, body: "raw binary MP4 bytes; not Base64; not multipart", expiresInSeconds: TICKET_TTL_SECONDS
                }
            );
        }
    );

    server.registerTool(
        "get_upload_status",
        {
            description: "Get the status of a previously created MP4 upload ticket.",
            inputSchema: {
                ticketId: z.string().min(8).max(80)
            }
        },
        async({ ticketId }) => {
            const record = await getJson(env.VIDEOS_KV, `ticket-status:${ticketId}`);
            return record ? textResult(record) : errorResult("Upload ticket not found or expired.");
        }
    );

    server.registerTool(
        "list_videos",
        {
            description: "List MP4 videos uploaded through this bridge. Returns metadata and Videy CDN URLs.",
            inputSchema: {
                limit: z.number().int().min(1).max(100).default(25),
                cursor: z.string().optional()
            }
        },
        async({ limit, cursor }) => {
            const page = await env.VIDEOS_KV.list({
                prefix: "video:",
                limit,
                ...(cursor ? {
                    cursor
                } : {})
            });
            const items = [];
            for (const key of page.keys) {
                const record = await getJson(env.VIDEOS_KV, key.name);
                if (record)
                    items.push(record);
            }
            items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
            return textResult({
                items,
                cursor: page.list_complete ? null : page.cursor || null
            });
        }
    );

    server.registerTool(
        "search_videos",
        {
            description: "Search recent MP4 metadata by title or filename. Searches up to 1,000 recent records.",
            inputSchema: {
                query: z.string().min(1).max(120),
                limit: z.number().int().min(1).max(50).default(20)
            }
        },
        async({ query, limit }) => {
            const q = query.toLowerCase();
            let cursor;
            const found = [];
            let scanned = 0;
            do {
                const page = await env.VIDEOS_KV.list({
                    prefix: "video:",
                    limit: 100,
                    ...(cursor ? {
                        cursor
                    } : {})
                });
                for (const key of page.keys) {
                    scanned++;
                    const item = await getJson(env.VIDEOS_KV, key.name);
                    if (item && `${item.title} ${item.fileName}`.toLowerCase().includes(q))
                        found.push(item);
                }
                cursor = page.list_complete ? null : page.cursor;
            } while (cursor && scanned < 1000 && found.length < limit);
            found.sort((a,
            b) => String(b.createdAt).localeCompare(String(a.createdAt)));
            return textResult({
                query,
                scanned,
                items: found.slice(0, limit)
            });
        }
    );

    server.registerTool(
        "get_video",
        {
            description: "Get metadata for one video by its bridge video ID.",
            inputSchema: {
                id: z.string().min(8).max(80)
            }
        },
        async({ id }) => {
            const item = await getJson(env.VIDEOS_KV, `video:${id}`);
            return item ? textResult(item) : errorResult("Video not found.");
        }
    );

    server.registerTool(
        "get_video_url",
        {
            description: "Get the direct Videy CDN MP4 URL for a known bridge video ID.",
            inputSchema: {
                id: z.string().min(8).max(80)
            }
        },
        async({ id }) => {
            const item = await getJson(env.VIDEOS_KV, `video:${id}`);
            return item ? textResult({
                id: item.id,
                videoUrl: item.videoUrl,
                title: item.title
            }) : errorResult("Video not found.");
        }
    );

    server.registerTool(
        "delete_video_record",
        {
            description: "Delete only the local Cloudflare KV metadata record. This does not delete the actual MP4 from Videy.",
            inputSchema: {
                id: z.string().min(8).max(80)
            }
        },
        async({ id }) => {
            const item = await getJson(env.VIDEOS_KV, `video:${id}`);
            if (!item)
                return errorResult("Video not found.");
            await env.VIDEOS_KV.delete(`video:${id}`);
            return textResult({
                ok: true,
                deletedMetadataId: id,
                videyVideoDeleted: false
            });
        }
    );

    return server;
}

const mcpHandler = createMcpHandler(createServer, {
    route: "/mcp"
});

async function ingest(request, env) {
    if (!env.VIDEOS_KV)
        return json({
            ok: false,
            error: "VIDEOS_KV binding is not configured"
        }, 503);
    const ticket = bearer(request);
    if (!ticket)
        return unauthorized();

    const ticketHash = await sha256Hex(ticket);
    const authKey = `ticket-auth:${ticketHash}`;
    const ticketData = await getJson(env.VIDEOS_KV,
    authKey);
    if (!ticketData)
        return json({
            ok: false,
            error: "invalid_or_expired_upload_ticket"
        },
        401);

    const length = Number(request.headers.get("content-length") || 0);
    const maxBytes = Math.min(Number(env.MAX_VIDEO_MIB || 95) * 1024 * 1024,
    DEFAULT_MAX_BYTES);
    if (!Number.isFinite(length) || length <= 0)
        return json({
            ok: false,
            error: "content_length_required"
        },
        411);
    if (length !== ticketData.sizeBytes)
        return json({
            ok: false,
            error: "content_length_does_not_match_ticket"
        },
        400);
    if (length > maxBytes)
        return json({
            ok: false,
            error: "video_too_large",
            maxBytes
        },
        413);

    const fileName = safeFilename(request.headers.get("x-file-name") || ticketData.fileName);
    if (!fileName.toLowerCase().endsWith(".mp4"))
        return json({
            ok: false,
            error: "only_mp4_is_supported"
        },
        415);
    const mime = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (mime !== "video/mp4" && mime !== "application/octet-stream") {
        return json({
            ok: false,
            error: "content_type_must_be_video_mp4"
        }, 415);
    }
    if (!request.body)
        return json({
            ok: false,
            error: "empty_body"
        },
        400);

    const statusKey = `ticket-status:${ticketData.ticketId}`;
    const current = await getJson(env.VIDEOS_KV, statusKey);
    if (!current || current.status !== "pending")
        return json({
            ok: false,
            error: "ticket_already_used_or_expired"
        }, 409);

    await putJson(
        env.VIDEOS_KV,
        statusKey,
        {
            ...current,
            status: "processing",
            startedAt: timestampWIB()
        },
        TICKET_TTL_SECONDS
    );

    const upstreamUrl = new URL(env.VIDEY_UPLOAD_URL || DEFAULT_VIDEY_URL);
    if (upstreamUrl.protocol !== "https:" || upstreamUrl.hostname !== "videy.co" || upstreamUrl.pathname !== "/api/upload") {
        await putJson(
            env.VIDEOS_KV,
            statusKey,
            {
                ...current,
                status: "failed",
                error: "invalid_videy_upload_url"
            },
            TICKET_TTL_SECONDS
        );
        return json({
            ok: false,
            error: "VIDEY_UPLOAD_URL must be https://videy.co/api/upload"
        },
        500);
    }
    const visitorId = String(env.VIDEY_VISITOR_ID || "").trim();
    if (!visitorId) {
        await putJson(
            env.VIDEOS_KV,
            statusKey,
            {
                ...current,
                status: "failed",
                error: "VIDEY_VISITOR_ID_not_configured"
            },
            TICKET_TTL_SECONDS
        );
        return json({
            ok: false,
            error: "VIDEY_VISITOR_ID secret is not configured"
        },
        503);
    }
    upstreamUrl.searchParams.set("visitorId", visitorId);

    const boundary = `----MCPVidey${crypto.randomUUID().replace(/-/g, "")}`;
    const fieldName = String(env.VIDEY_UPLOAD_FIELD || "file").replace(/[^a-zA-Z0-9_-]/g, "");
    const prefix = encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: video/mp4\r\n\r\n`
    );
    const suffix = encoder.encode(`\r\n--${boundary}--\r\n`);
    const totalLength = prefix.byteLength + length + suffix.byteLength;

    const body = new ReadableStream(
        {
            async start(controller) {
                controller.enqueue(prefix);
                const reader = request.body.getReader();
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done)
                            break;
                        controller.enqueue(value);
                    }
                    controller.enqueue(suffix);
                    controller.close();
                } catch (error) {
                    controller.error(error);
                    try {
                        await reader.cancel(error);
                    } catch {}
                }
            }
        }
    );

    let upstream;
    let raw = "";
    try {
        upstream = await fetch(
            upstreamUrl.toString(),
            {
                method: "POST",
                headers: {
                    "Accept": "application/json",
                    "User-Agent": "Mozilla/5.0",
                    "Content-Type": `multipart/form-data; boundary=${boundary}`,
                    "Content-Length": String(totalLength)
                },
                body,
                redirect: "follow"
            }
        );
        raw = await upstream.text();
    } catch (error) {
        await putJson(
            env.VIDEOS_KV,
            statusKey,
            {
                ...current,
                status: "failed",
                error: String(error?.message || error).slice(0, 300),
                finishedAt: timestampWIB()
            },
            TICKET_TTL_SECONDS
        );
        return json({
            ok: false,
            error: "videy_upstream_request_failed"
        }, 502);
    }

    let payload = null;
    try {
        payload = JSON.parse(raw);
    } catch {}
    const videyId = extractVideoId(payload, raw, upstream.headers.get("location"));
    if (!upstream.ok || !videyId) {
        await putJson(
            env.VIDEOS_KV,
            statusKey,
            {
                ...current,
                status: "failed",
                upstreamStatus: upstream.status,
                upstreamDetail: raw.slice(0, 800),
                finishedAt: timestampWIB()
            },
            TICKET_TTL_SECONDS
        );
        return json(
            {
                ok: false,
                error: "videy_upload_failed",
                upstreamStatus: upstream.status,
                detail: raw.slice(0, 800)
            },
            502
        );
    }

    const id = makeId();
    const createdAt = timestampWIB();
    const record = {
        id,
        type: "video",
        provider: "videy",
        title: ticketData.title || cleanTitle(request.headers.get("x-video-title")) || fileName,
        videyId,
        videoUrl: `https://cdn.videy.co/${encodeURIComponent(videyId)}.mp4`, fileName, contentType: "video/mp4", size: length, createdAt, timezone: "Asia/Jakarta", status: "uploaded"
    };
    await putJson(env.VIDEOS_KV, `video:${id}`, record);
    await putJson(
        env.VIDEOS_KV,
        statusKey,
        {
            ticketId: ticketData.ticketId,
            status: "completed",
            video: record,
            finishedAt: createdAt
        },
        60 * 60 * 24
    );
    await env.VIDEOS_KV.delete(authKey);
    return json({
        ok: true,
        data: record
    }, 201);
}

export default {
    async fetch(request, workerEnv, ctx) {
        const url = new URL(request.url);
        if (request.method === "OPTIONS")
            return new Response(null, {
                status: 204,
                headers: corsHeaders()
            });

        if (url.pathname === "/health" && request.method === "GET") {
            return json(
                {
                    ok: true,
                    service: "mcp-videy-bridge",
                    provider: "Videy",
                    metadataStore: "Cloudflare KV",
                    maxVideoBytes: Number(workerEnv.MAX_VIDEO_MIB || 95) * 1024 * 1024,
                    mcp: "/mcp"
                }
            );
        }

        if (url.pathname === "/ingest" && request.method === "POST") {
            return ingest(request, workerEnv);
        }

        if (url.pathname === "/mcp") {
            return mcpHandler(request, workerEnv, ctx);
        }

        return json({
            ok: false,
            error: "not_found"
        }, 404);
    }
};
