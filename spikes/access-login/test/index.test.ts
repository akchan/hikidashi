import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

it("rejects a request without an Access JWT", async () => {
	const response = await exports.default.fetch("https://example.com/");
	expect(response.status).toBe(403);
});

it("rejects a malformed Access JWT", async () => {
	const response = await exports.default.fetch("https://example.com/", {
		headers: { "Cf-Access-Jwt-Assertion": "a.b.c" },
	});
	expect(response.status).toBe(403);
});

it.each(["/sandbox", "/sandbox/frame", "/sandbox/pixel.png", "/sandbox/style.css", "/sandbox/api"])(
	"rejects %s without an Access JWT",
	async (path) => {
		const response = await exports.default.fetch(`https://example.com${path}`);
		expect(response.status).toBe(403);
	},
);
