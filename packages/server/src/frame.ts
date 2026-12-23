// 資料を表示する隔離した枠。本文は画面側から postMessage で受け取り、document.write で書き込む。
// CSP は応答ヘッダーに付けるので、書き込んだ本文にも効き、資料側からは外せない。

/** 部品（スクリプト・CSS・フォント）の読み込みを許す配布元 */
const CDN = [
	"https://cdn.jsdelivr.net",
	"https://unpkg.com",
	"https://cdnjs.cloudflare.com",
	"https://cdn.plot.ly",
	"https://cdn.tailwindcss.com",
	"https://code.jquery.com",
	"https://d3js.org",
	"https://esm.sh",
].join(" ");

const FRAME_CSP = [
	"sandbox allow-scripts",
	"default-src 'none'",
	`script-src 'unsafe-inline' 'unsafe-eval' data: blob: ${CDN}`,
	`style-src 'unsafe-inline' data: https://fonts.googleapis.com ${CDN}`,
	`font-src data: https://fonts.gstatic.com ${CDN}`,
	"img-src data: blob:",
	"media-src data: blob:",
	"worker-src blob:",
	"connect-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
	"frame-ancestors 'self'",
].join("; ");

const FRAME_HTML = `<!doctype html><meta charset="utf-8"><script>
addEventListener("message", (event) => {
	if (event.source !== parent || typeof event.data?.html !== "string") return;
	document.open();
	document.write(event.data.html);
	document.close();
}, { once: true });
parent.postMessage({ type: "hikidashi:ready" }, "*");
</script>`;

export function frameResponse(): Response {
	return new Response(FRAME_HTML, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": FRAME_CSP,
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
		},
	});
}
