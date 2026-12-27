// Page for testing whether a sandboxed iframe can load images and CSS protected by Access
// Tests displaying sandboxed HTML with embedded assets.
const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const CSS = "#probe{color:rgb(1,2,3)}";

// Runs inside the frame. Returns the results to the parent with postMessage.
const FRAME_SCRIPT = `
const id = document.documentElement.dataset.case;
const result = {};
const attempt = async (name, run) => {
	try { result[name] = await run(); } catch (e) { result[name] = "blocked:" + e.name; }
};
const image = (src) => new Promise((resolve) => {
	const img = new Image();
	img.onload = () => resolve(img.naturalWidth > 0);
	img.onerror = () => resolve(false);
	img.src = src;
	setTimeout(() => resolve("timeout"), 8000);
});
addEventListener("load", async () => {
	const src = document.querySelector("img").src;
	await attempt("image", () => image(src));
	await attempt("css", () => getComputedStyle(document.getElementById("probe")).color === "rgb(1, 2, 3)");
	await attempt("origin", () => self.origin);
	await attempt("readParentDom", () => parent.document.title);
	await attempt("readCookie", () => document.cookie.length);
	await attempt("readApi", async () => (await (await fetch(document.documentElement.dataset.api, { credentials: "include" })).text()).slice(0, 40));
	if (document.documentElement.dataset.external) {
		await attempt("sendExternalFetch", async () => { await fetch("https://example.com/", { mode: "no-cors" }); return "sent"; });
		await attempt("sendExternalImage", () => image("https://www.cloudflare.com/favicon.ico"));
	}
	parent.postMessage({ id, result }, "*");
	if (document.documentElement.dataset.navigate) location.href = "https://example.com/";
});`;

type FrameOptions = {
	id: string;
	origin: string;
	image: string;
	style: string;
	head?: string;
	attributes?: string;
};

function frameHtml({ id, origin, image, style, head = "", attributes = "" }: FrameOptions): string {
	return `<!doctype html><html data-case="${id}" data-api="${origin}/sandbox/api" ${attributes}><head><meta charset="utf-8">${head}${style}</head><body><p id="probe">probe</p><img alt="" src="${image}"><script>${FRAME_SCRIPT}</script></body></html>`;
}

const link = (href: string) => `<link rel="stylesheet" href="${href}">`;

function pageHtml(origin: string): string {
	const asset = (name: string, id: string) => `${origin}/sandbox/${name}?case=${id}`;
	const direct = (id: string) =>
		frameHtml({ id, origin, image: asset("pixel.png", id), style: link(asset("style.css", id)) });
	const embeddedCsp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">`;
	const templates = {
		srcdoc: direct("srcdoc"),
		control: direct("control"),
		embedded: frameHtml({
			id: "embedded",
			origin,
			image: "__IMAGE__",
			style: "<style>__STYLE__</style>",
			head: embeddedCsp,
			attributes: 'data-external="1" data-navigate="1"',
		}),
		blob: frameHtml({ id: "blob", origin, image: "__IMAGE__", style: link("__STYLE__") }),
	};
	const json = JSON.stringify(templates).replaceAll("<", String.raw`\u003c`);
	return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>hikidashi sandbox 検証</title>
<style>body{font:14px system-ui;margin:24px}iframe{width:120px;height:60px}pre{background:#f4f4f4;color:#111;padding:12px;white-space:pre-wrap}</style></head>
<body><h1>隔離した枠の検証</h1><p id="state">実行中（最大15秒）</p><div id="frames"></div><pre id="out"></pre>
<script>
const templates = ${json};
const results = {}, violations = [];
const expected = ["srcdoc", "served", "embedded", "blob", "control"];
let done = false;
const finish = () => {
	if (done) return;
	done = true;
	for (const id of expected) results[id] ??= "no response";
	document.getElementById("state").textContent = "完了。下の内容をコピーして送ってください。";
	document.getElementById("out").textContent = JSON.stringify({ results, violations, ua: navigator.userAgent }, null, 1);
};
addEventListener("message", (event) => {
	if (!expected.includes(event.data?.id)) return;
	results[event.data.id] = event.data.result;
	if (expected.every((id) => results[id])) setTimeout(finish, 1500);
});
addEventListener("securitypolicyviolation", (event) => violations.push(event.effectiveDirective + " " + event.blockedURI));
const add = (sandbox, set) => {
	const frame = document.createElement("iframe");
	frame.setAttribute("sandbox", sandbox);
	set(frame);
	document.getElementById("frames").append(frame);
};
const text = async (path) => (await fetch(path)).text();
const blob = async (path) => (await fetch(path)).blob();
const dataUrl = (value) => new Promise((resolve) => {
	const reader = new FileReader();
	reader.onload = () => resolve(reader.result);
	reader.readAsDataURL(value);
});
(async () => {
	add("allow-scripts", (f) => (f.srcdoc = templates.srcdoc));
	add("allow-scripts", (f) => (f.src = "/sandbox/frame"));
	add("allow-scripts allow-same-origin", (f) => (f.srcdoc = templates.control));
	const png = await blob("/sandbox/pixel.png?case=parent");
	const css = await text("/sandbox/style.css?case=parent");
	const url = await dataUrl(png);
	add("allow-scripts", (f) => (f.srcdoc = templates.embedded.replace("__IMAGE__", url).replace("__STYLE__", css)));
	add("allow-scripts", (f) => (f.srcdoc = templates.blob
		.replace("__IMAGE__", URL.createObjectURL(png))
		.replace("__STYLE__", URL.createObjectURL(new Blob([css], { type: "text/css" })))));
})().catch((error) => { results.error = String(error); finish(); });
setTimeout(finish, 15000);
</script></body></html>`;
}

function respond(body: BodyInit, type: string, headers: Record<string, string> = {}): Response {
	return new Response(body, {
		headers: {
			"Content-Type": type,
			// Keep caching from affecting the results
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			...headers,
		},
	});
}

/** Pass only authenticated requests. Returns undefined if no path matches. */
export function handleSandbox(url: URL): Response | undefined {
	const { origin, pathname } = url;
	switch (pathname) {
		case "/sandbox": {
			// A srcdoc frame inherits its parent's CSP, so restrict only where frames can navigate
			return respond(pageHtml(origin), "text/html; charset=utf-8", {
				"Content-Security-Policy": "frame-src 'self'",
			});
		}
		case "/sandbox/frame": {
			const html = frameHtml({
				id: "served",
				origin,
				image: `${origin}/sandbox/pixel.png?case=served`,
				style: `<link rel="stylesheet" href="${origin}/sandbox/style.css?case=served">`,
			});
			return respond(html, "text/html; charset=utf-8", {
				"Content-Security-Policy": "sandbox allow-scripts",
			});
		}
		case "/sandbox/pixel.png": {
			return respond(
				Uint8Array.from(atob(PNG_BASE64), (char) => char.codePointAt(0) ?? 0),
				"image/png",
			);
		}
		case "/sandbox/style.css": {
			return respond(CSS, "text/css; charset=utf-8");
		}
		case "/sandbox/api": {
			return respond(
				JSON.stringify({ private: "この文字が枠の中から読めてはいけない" }),
				"application/json",
			);
		}
		default: {
			return undefined;
		}
	}
}
