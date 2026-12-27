// The sandboxed frame that displays documents. It receives the content from the UI through
// postMessage and writes it with document.write.
// The CSP is set in the response header, so it also applies to the written content and the document
// cannot remove it.

/** Origins from which scripts, CSS, and fonts may be loaded */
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

function frameCsp(noCdn: boolean): string {
	return [
		"sandbox allow-scripts",
		"default-src 'none'",
		noCdn
			? "script-src 'unsafe-inline' 'unsafe-eval' data: blob:"
			: `script-src 'unsafe-inline' 'unsafe-eval' data: blob: ${CDN}`,
		noCdn
			? "style-src 'unsafe-inline' data:"
			: `style-src 'unsafe-inline' data: https://fonts.googleapis.com ${CDN}`,
		noCdn ? "font-src data:" : `font-src data: https://fonts.gstatic.com ${CDN}`,
		"img-src data: blob:",
		"media-src data: blob:",
		"worker-src blob:",
		"connect-src 'none'",
		"form-action 'none'",
		"base-uri 'none'",
		"frame-ancestors 'self'",
	].join("; ");
}

const FRAME_CSP = frameCsp(false);
const FRAME_CSP_NO_CDN = frameCsp(true);

const FRAME_HTML = `<!doctype html><meta charset="utf-8"><script>
addEventListener("message", (event) => {
	if (event.source !== parent || typeof event.data?.html !== "string") return;
	document.open();
	document.write(event.data.html);
	document.close();
}, { once: true });
parent.postMessage({ type: "hikidashi:ready" }, "*");
</script>`;

export function frameResponse(options?: { noCdn?: boolean | undefined }): Response {
	return new Response(FRAME_HTML, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": options?.noCdn ? FRAME_CSP_NO_CDN : FRAME_CSP,
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
		},
	});
}
