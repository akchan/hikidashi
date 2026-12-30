import {
	MAX_ITEM_BYTES,
	decisionSchema,
	decisionsSchema,
	hashSchema,
	newCommentSchema,
	newProposalSchema,
	newReplySchema,
	pushRequestSchema,
	saveEditsSchema,
	sha256,
	type ErrorCode,
	type Me,
} from "@hikidashi/core";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { zValidator } from "@hono/zod-validator";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { NEEDS_ACTOR, type AuthResult } from "./auth.ts";
import { frameResponse } from "./frame.ts";
import { mcpServer } from "./mcp.ts";
import type { Documents, Result } from "./documents.ts";

/**
 * Document operations, typed so that calls look the same whether they are direct or go through a
 * Durable Object
 */
export type Workspace = {
	[K in Exclude<keyof Documents, "expire" | "history">]: (
		...args: Parameters<Documents[K]>
	) => ReturnType<Documents[K]> | Promise<Awaited<ReturnType<Documents[K]>>>;
};
/** What differs between environments (Cloudflare or local Node.js) */
export type Platform = {
	workspace: Workspace;
	authenticate(request: Request): Promise<AuthResult>;
	/** Returns the UI files */
	assets(request: Request): Promise<Response>;
	/** Connects to the WebSocket that announces updates */
	connect(request: Request): Response | Promise<Response>;
	/** Whether this is the development server. Relaxes the restrictions on the UI */
	isDev: boolean;
	/** Disables loading scripts, styles, and fonts from external CDNs inside HTML documents */
	noCdn?: boolean;
};
type AppEnv = {
	Bindings: object;
	Variables: { me: Me; platform: Platform; workspace: Workspace };
};

const PAGE_CSP = [
	"default-src 'self'",
	"img-src 'self' data:",
	"style-src 'self' 'unsafe-inline'",
	"frame-src 'self'",
	"frame-ancestors 'none'",
	"base-uri 'none'",
	"object-src 'none'",
].join("; ");
// Vite injects scripts into the UI under cf dev, so apply only the frame restrictions
const PAGE_CSP_DEV = "frame-src 'self'; frame-ancestors 'none'";

/** Body of an error response. The UI shows its own message for the code */
const failure = (code: ErrorCode, error: string) => ({ error, code });
/** Default request body size limit for JSON API endpoints other than push and blob uploads */
const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;
const bodyTooLarge = failure("too_large", "The request body is too large");

/**
 * Enforces a maximum request body size without calling `new Request(c.req.raw, ...)`, which fails
 * under @hono/node-server when overrideGlobalObjects is false and Content-Length is absent.
 */
function limitBody(maxSize: number, onError: (c: Context) => Response): MiddlewareHandler<AppEnv> {
	return async (c, next) => {
		const raw = c.req.raw;
		if (!raw.body) return next();
		const hasTransferEncoding = raw.headers.has("transfer-encoding");
		const contentLength = raw.headers.get("content-length");
		if (contentLength !== null && !hasTransferEncoding) {
			const parsed = Number.parseInt(contentLength, 10);
			return parsed > maxSize ? onError(c) : next();
		}
		let size = 0;
		const chunks: Uint8Array[] = [];
		const reader = raw.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxSize) {
				await reader.cancel().catch(() => undefined);
				return onError(c);
			}
			chunks.push(value);
		}
		const body = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) {
			body.set(chunk, offset);
			offset += chunk.byteLength;
		}
		c.req.raw = new Request(raw.url, {
			method: raw.method,
			headers: raw.headers,
			body: size > 0 ? body : null,
		});
		return next();
	};
}
const tooLarge = failure("too_large", "The data exceeds the limit of 7.5 MB");
const noDocument = failure("no_document", "The document was not found");

/** Returns invalid input in the same form as other errors */
const onInvalid = (
	result: {
		success: boolean;
		error?: { issues: readonly { path: PropertyKey[]; message: string }[] };
	},
	c: Context,
): Response | undefined => {
	if (result.success) return undefined;
	const detail = (result.error?.issues ?? []).map((i) =>
		[i.path.join("."), i.message].filter(Boolean).join(": "),
	);
	return c.json(failure("invalid_input", `Invalid input (${detail.join("; ")})`), 400);
};

const send = <T>(c: Context, result: Result<T>): Response =>
	result.ok ? c.json(result.value) : c.json(failure(result.code, result.error), result.status);

const browserOnly = createMiddleware<AppEnv>(async (c, next) => {
	if (c.get("me").kind !== "browser") {
		return c.json(
			failure("browser_only", "Only the user, logged in through a browser, can do this"),
			403,
		);
	}
	return next();
});

export function createApp<E extends object>(platformOf: (env: E) => Platform): Hono<AppEnv> {
	const app = new Hono<AppEnv>();

	app.use(async (c, next) => {
		const platform = platformOf(c.env as E);
		const auth = await platform.authenticate(c.req.raw);
		if (!auth.ok) {
			const code: ErrorCode | "" =
				auth.status === 401 ? "not_logged_in" : auth.status === 503 ? "login_unavailable" : "";
			return c.json({ error: auth.error, code }, auth.status);
		}
		c.set("me", auth.me);
		c.set("platform", platform);
		c.set("workspace", platform.workspace);
		// Prevent other sites and sandboxed frames from acting through a logged-in browser
		const origin = c.req.header("Origin");
		const fetchSite = c.req.header("Sec-Fetch-Site");
		const isWrite =
			!["GET", "HEAD"].includes(c.req.method) ||
			c.req.header("Upgrade")?.toLowerCase() === "websocket";
		const expectedOrigin = new URL(c.req.url).origin;
		if (
			isWrite &&
			((origin !== undefined && origin !== expectedOrigin) ||
				(fetchSite !== undefined && fetchSite !== "same-origin") ||
				(auth.me.kind === "browser" && origin === undefined && fetchSite !== "same-origin"))
		) {
			return c.json(failure("other_site", "Requests from other sites are not accepted"), 403);
		}
		return next();
	});

	const defaultLimit = limitBody(DEFAULT_BODY_LIMIT, (c) => c.json(bodyTooLarge, 413));
	app.use("/api/*", async (c, next) => {
		if (!["POST", "PUT"].includes(c.req.method)) return next();
		const isLargeUpload =
			(c.req.method === "POST" && c.req.path === "/api/push") ||
			(c.req.method === "PUT" && /^\/api\/blobs\/[^/]+$/.test(c.req.path));
		if (isLargeUpload) return next();
		return defaultLimit(c, next);
	});

	app.get("/api/me", (c) => c.json(c.get("me")));

	app.get("/api/documents", async (c) => c.json({ documents: await c.get("workspace").list() }));

	app.get("/api/documents/:id", async (c) => {
		const detail = await c.get("workspace").detail(c.req.param("id"), c.get("me"));
		return detail ? c.json(detail) : c.json(noDocument, 404);
	});

	app.get("/api/documents/:id/status", async (c) => {
		const status = await c.get("workspace").status(c.req.param("id"), c.get("me"));
		return status ? c.json(status) : c.json(noDocument, 404);
	});

	app.get(
		"/api/documents/:id/versions/:version",
		zValidator(
			"param",
			z.object({ id: z.string(), version: z.coerce.number().int().positive() }),
			onInvalid,
		),
		async (c) => {
			const { id, version } = c.req.valid("param");
			const found = await c.get("workspace").version(id, version, c.get("me"));
			return found
				? c.json(found)
				: c.json(failure("no_version", "The version was not found"), 404);
		},
	);

	app.post(
		"/api/documents/:id/comments",
		zValidator("json", newCommentSchema, onInvalid),
		async (c) =>
			send(
				c,
				await c.get("workspace").comment(c.req.param("id"), c.req.valid("json"), c.get("me")),
			),
	);
	app.post("/api/comments/:id/replies", zValidator("json", newReplySchema, onInvalid), async (c) =>
		send(
			c,
			await c.get("workspace").reply(c.req.param("id"), c.req.valid("json").body, c.get("me")),
		),
	);
	app.post(
		"/api/documents/:id/proposals",
		zValidator("json", newProposalSchema, onInvalid),
		async (c) =>
			send(
				c,
				await c.get("workspace").propose(c.req.param("id"), c.req.valid("json"), c.get("me")),
			),
	);

	// Only the user, logged in through a browser, can perform the operations below
	app.post(
		"/api/proposals/:id/decision",
		browserOnly,
		zValidator("json", decisionSchema, onInvalid),
		async (c) => {
			const { decision } = c.req.valid("json");
			return send(c, await c.get("workspace").decide(c.req.param("id"), decision, c.get("me")));
		},
	);
	app.post(
		"/api/documents/:id/decisions",
		browserOnly,
		zValidator("json", decisionsSchema, onInvalid),
		async (c) =>
			send(
				c,
				await c.get("workspace").decideAll(c.req.param("id"), c.req.valid("json"), c.get("me")),
			),
	);
	app.post("/api/proposals/:id/reopen", browserOnly, async (c) =>
		send(c, await c.get("workspace").reopen(c.req.param("id"), c.get("me"))),
	);
	app.post(
		"/api/documents/:id/edits",
		browserOnly,
		zValidator("json", saveEditsSchema, onInvalid),
		async (c) =>
			send(
				c,
				await c.get("workspace").saveEdits(c.req.param("id"), c.req.valid("json"), c.get("me")),
			),
	);
	app.post(
		"/api/documents/:id/suggestions",
		browserOnly,
		zValidator("json", saveEditsSchema, onInvalid),
		async (c) =>
			send(
				c,
				await c.get("workspace").suggest(c.req.param("id"), c.req.valid("json"), c.get("me")),
			),
	);
	app.put(
		"/api/comments/:id/resolved",
		browserOnly,
		zValidator("json", z.object({ resolved: z.boolean() }), onInvalid),
		async (c) => {
			const { resolved } = c.req.valid("json");
			return send(c, await c.get("workspace").resolve(c.req.param("id"), resolved, c.get("me")));
		},
	);
	app.post("/api/documents", browserOnly, async (c) =>
		c.json(await c.get("workspace").create(c.get("me")), 201),
	);
	app.put(
		"/api/documents/:id/archived",
		browserOnly,
		zValidator("json", z.object({ archived: z.boolean() }), onInvalid),
		async (c) => {
			const { archived } = c.req.valid("json");
			return send(c, await c.get("workspace").archive(c.req.param("id"), archived, c.get("me")));
		},
	);
	app.post("/api/documents/:id/read", browserOnly, async (c) => {
		await c.get("workspace").markRead(c.req.param("id"));
		return c.json(null);
	});
	app.delete("/api/documents/:id", browserOnly, async (c) =>
		send(c, await c.get("workspace").remove(c.req.param("id"), c.get("me"))),
	);

	app.post(
		"/api/push",
		limitBody(MAX_ITEM_BYTES * 2, (c) => c.json(tooLarge, 413)),
		zValidator("json", pushRequestSchema, onInvalid),
		async (c) => {
			const request = c.req.valid("json");
			if (new TextEncoder().encode(request.content).byteLength > MAX_ITEM_BYTES)
				return c.json(tooLarge, 413);
			if (new Set(request.assets.map((a) => a.ref)).size !== request.assets.length) {
				return c.json(failure("invalid_input", "Several images have the same reference"), 400);
			}
			const pushed = await c.get("workspace").push(request, c.get("me"));
			if (pushed.ok) return c.json(pushed.result, pushed.result.created ? 201 : 200);
			if ("refusal" in pushed) return c.json(pushed.refusal, 409);
			return c.json(
				{
					...failure("missing_files", "Some images have not been uploaded"),
					missing: pushed.missing,
				},
				422,
			);
		},
	);

	app.post(
		"/api/blobs/missing",
		zValidator("json", z.object({ hashes: z.array(hashSchema).max(2000) }), onInvalid),
		async (c) =>
			c.json({ missing: await c.get("workspace").missingBlobs(c.req.valid("json").hashes) }),
	);

	app.put(
		"/api/blobs/:hash",
		limitBody(MAX_ITEM_BYTES, (c) => c.json(tooLarge, 413)),
		zValidator("param", z.object({ hash: hashSchema }), onInvalid),
		async (c) => {
			const { hash } = c.req.valid("param");
			const data = await c.req.arrayBuffer();
			if ((await sha256(new Uint8Array(data))) !== hash)
				return c.json(failure("invalid_input", "The hash does not match the data"), 400);
			await c.get("workspace").putBlob(hash, data);
			return c.body(null, 204);
		},
	);

	app.get(
		"/api/blobs/:hash",
		zValidator("param", z.object({ hash: hashSchema }), onInvalid),
		async (c) => {
			const data = await c.get("workspace").blob(c.req.valid("param").hash);
			if (!data) return c.json(failure("no_file", "The image was not found"), 404);
			// Do not reveal the type, so that the file cannot run as a script when opened directly
			return c.body(data, 200, {
				"Content-Type": "application/octet-stream",
				"Content-Disposition": "attachment",
				"X-Content-Type-Options": "nosniff",
				"Cache-Control": "private, max-age=31536000, immutable",
			});
		},
	);

	app.get(
		"/api/events/log",
		zValidator(
			"query",
			z.object({ after: z.coerce.number().int().nonnegative().optional() }),
			onInvalid,
		),
		async (c) => {
			const { after } = c.req.valid("query");
			if (after === undefined)
				return c.json({ events: [], last: await c.get("workspace").lastEvent() });
			return c.json(await c.get("workspace").events(after));
		},
	);

	app.all("/mcp", async (c) => {
		const me = c.get("me");
		if (me.kind === "browser") {
			return c.json(failure("invalid_input", NEEDS_ACTOR), 400);
		}
		const { origin } = new URL(c.req.url);
		return createMcpHandler(() => mcpServer(c.get("workspace"), me, origin), {
			maxRequestBodySize: MAX_ITEM_BYTES * 2,
		}).fetch(c.req.raw);
	});

	app.get("/api/events", (c) => c.get("platform").connect(c.req.raw));

	app.all("/api/*", (c) => c.json({ error: "There is no such API" }, 404));

	app.get("/frame", (c) => frameResponse({ noCdn: c.get("platform").noCdn }));

	app.all("*", async (c) => {
		const response = await c.get("platform").assets(c.req.raw);
		const headers = new Headers(response.headers);
		headers.set("Content-Security-Policy", c.get("platform").isDev ? PAGE_CSP_DEV : PAGE_CSP);
		headers.set("X-Content-Type-Options", "nosniff");
		headers.set("Referrer-Policy", "no-referrer");
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	});

	app.onError((error, c) => {
		console.error(error);
		return c.json(failure("server_error", "An error occurred on the server"), 500);
	});

	return app;
}
