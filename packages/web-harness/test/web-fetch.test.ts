import { describe, expect, it, vi } from "vitest";
import {
	type DnsResolver,
	htmlToMarkdown,
	isBlockedIpAddress,
	WebFetchService,
} from "../src/server/tools/web-fetch.ts";

const publicDns: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];

function htmlResponse(html: string, init?: { status?: number; headers?: Record<string, string> }): Response {
	return new Response(html, {
		status: init?.status ?? 200,
		headers: {
			"content-type": "text/html; charset=utf-8",
			...init?.headers,
		},
	});
}

describe("isBlockedIpAddress", () => {
	it("blocks loopback, private, link-local, unspecified IPv4 and IPv6 addresses", () => {
		for (const ip of [
			"127.0.0.1",
			"127.255.255.254",
			"10.0.0.1",
			"100.64.0.1",
			"100.127.255.254",
			"172.16.0.1",
			"172.31.255.254",
			"192.168.1.10",
			"169.254.169.254",
			"224.0.0.1",
			"240.0.0.1",
			"255.255.255.255",
			"0.0.0.0",
			"::1",
			"::",
			"::127.0.0.1",
			"64:ff9b::127.0.0.1",
			"64:ff9b::93.184.216.34",
			"ff02::1",
			"fc00::1",
			"fd12:3456:789a::1",
			"fe80::1",
			"::ffff:127.0.0.1",
			"::ffff:10.0.0.5",
			"::ffff:7f00:1",
		]) {
			expect(isBlockedIpAddress(ip), ip).toBe(true);
		}
	});

	it("allows public IPv4 and IPv6 addresses", () => {
		for (const ip of [
			"93.184.216.34",
			"1.1.1.1",
			"172.15.255.255",
			"172.32.0.1",
			"2606:2800:220:1:248:1893:25c8:1946",
		]) {
			expect(isBlockedIpAddress(ip), ip).toBe(false);
		}
	});
});

describe("htmlToMarkdown", () => {
	it("strips boilerplate tags and converts headings, links, lists, code, tables, and entities", () => {
		const html = `<!doctype html>
<html>
<head><title>Sample Docs</title><style>.x{color:red}</style></head>
<body>
<nav><a href="/home">Nav Home</a></nav>
<main>
  <h1>Welcome &amp; Intro</h1>
  <p>Read the <a href="/guide">guide</a> and use <code>foo &lt; bar</code>.</p>
  <pre><code class="language-ts">const x = 1 &lt; 2;\nconsole.log(x);</code></pre>
  <ul><li>Alpha</li><li>Beta</li></ul>
  <table>
    <tr><th>Name</th><th>Value</th></tr>
    <tr><td>One</td><td>1</td></tr>
  </table>
</main>
<footer>Copyright 2026</footer>
<script>window.evil = true;</script>
<svg><path d="M0 0"/></svg>
</body>
</html>`;
		const md = htmlToMarkdown(html, "https://example.com/docs/index.html");
		expect(md).toContain("# Welcome & Intro");
		expect(md).toContain("[guide](https://example.com/guide)");
		expect(md).toContain("`foo < bar`");
		expect(md).toContain("```ts\nconst x = 1 < 2;\nconsole.log(x);\n```");
		expect(md).toContain("- Alpha\n- Beta");
		expect(md).toContain("| Name | Value |");
		expect(md).toContain("| --- | --- |");
		expect(md).toContain("| One | 1 |");
		expect(md).not.toContain("Nav Home");
		expect(md).not.toContain("Copyright 2026");
		expect(md).not.toContain("window.evil");
		expect(md).not.toContain("M0 0");
		expect(md).not.toContain("color:red");
	});
});

describe("WebFetchService", () => {
	it("blocks SSRF targets on initial URL (literal IPs, localhost, DNS IPv4/IPv6)", async () => {
		const fetcher = vi.fn<typeof fetch>();
		const resolveHost: DnsResolver = async (host) => {
			if (host === "priv4.example") return [{ address: "192.168.0.10", family: 4 }];
			if (host === "priv6.example") return [{ address: "fd00::1", family: 6 }];
			if (host === "mixed.example") {
				return [
					{ address: "93.184.216.34", family: 4 },
					{ address: "169.254.169.254", family: 4 },
				];
			}
			return [{ address: "93.184.216.34", family: 4 }];
		};
		const service = new WebFetchService({ fetcher, resolveHost });

		for (const url of [
			"file:///etc/passwd",
			"ftp://example.com/file",
			"http://127.0.0.1/admin",
			"http://[::1]/admin",
			"http://169.254.169.254/latest/meta-data/",
			"http://0.0.0.0/",
			"http://localhost:8080/",
			"https://priv4.example/secret",
			"https://priv6.example/secret",
			"https://mixed.example/rebind",
		]) {
			await expect(service.fetchPage("s1", { url }), url).rejects.toThrow();
		}
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("follows safe redirects and blocks redirects to SSRF targets", async () => {
		const resolveHost: DnsResolver = async (host) => {
			if (host === "internal.example") return [{ address: "10.0.0.2", family: 4 }];
			return [{ address: "93.184.216.34", family: 4 }];
		};
		const fetcher = vi.fn(async (url: string) => {
			if (url === "https://start.example/") {
				return new Response(null, { status: 302, headers: { location: "https://internal.example/secret" } });
			}
			if (url === "https://safe-start.example/") {
				return new Response(null, { status: 301, headers: { location: "/final" } });
			}
			if (url === "https://safe-start.example/final") {
				return htmlResponse("<h1>Final Page</h1><p>Reached safely.</p>");
			}
			throw new Error(`Unexpected fetch: ${url}`);
		});
		const service = new WebFetchService({ fetcher, resolveHost });

		await expect(service.fetchPage("s1", { url: "https://start.example/" })).rejects.toThrow(/Blocked SSRF/);
		const ok = await service.fetchPage("s1", { url: "https://safe-start.example/" });
		expect(ok.details.finalUrl).toBe("https://safe-start.example/final");
		expect(ok.text).toContain("# Final Page");
	});

	it("validates initial URL once on cache miss", async () => {
		const resolveHost = vi.fn<DnsResolver>(async () => [{ address: "93.184.216.34", family: 4 }]);
		const fetcher = vi.fn(async () => new Response("ok", { headers: { "content-type": "text/plain" } }));
		const service = new WebFetchService({ fetcher, resolveHost });
		await service.fetchPage("s1", { url: "https://once.example/" });
		expect(resolveHost).toHaveBeenCalledTimes(1);
	});

	it("enforces maximum redirect hops", async () => {
		const fetcher = vi.fn(
			async () => new Response(null, { status: 302, headers: { location: "https://loop.example/" } }),
		);
		const service = new WebFetchService({ fetcher, resolveHost: publicDns, maxRedirects: 2 });
		await expect(service.fetchPage("s1", { url: "https://loop.example/" })).rejects.toThrow(/Too many redirects/);
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it("preserves JSON/plaintext/Markdown and supports raw mode for HTML", async () => {
		const fetcher = vi.fn(async (url: string) => {
			if (url.endsWith("/data.json")) {
				return new Response('{"a":1,"b":2}', { headers: { "content-type": "application/json" } });
			}
			if (url.endsWith("/page.html")) {
				return htmlResponse("<h1>Title</h1><p>Body</p>");
			}
			return new Response("# Raw MD\nline2", { headers: { "content-type": "text/markdown" } });
		});
		const service = new WebFetchService({ fetcher, resolveHost: publicDns });

		const json = await service.fetchPage("s1", { url: "https://example.com/data.json" });
		expect(json.text).toContain('{"a":1,"b":2}');

		const md = await service.fetchPage("s1", { url: "https://example.com/readme.md" });
		expect(md.text).toContain("# Raw MD\nline2");

		const raw = await service.fetchPage("s1", { url: "https://example.com/page.html", raw: true });
		expect(raw.text).toContain("<h1>Title</h1><p>Body</p>");
	});

	it("caches per session with TTL and LRU eviction and paginates with offset/limit", async () => {
		let now = 1000;
		const lines = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`);
		const fetcher = vi.fn(async () => new Response(lines.join("\n"), { headers: { "content-type": "text/plain" } }));
		const service = new WebFetchService({
			fetcher,
			resolveHost: publicDns,
			now: () => now,
			cacheTtlMs: 10_000,
			cacheMaxEntries: 2,
		});

		const p1 = await service.fetchPage("s1", { url: "https://example.com/a", offset: 1, limit: 4 });
		expect(p1.details).toMatchObject({ cached: false, totalLines: 10, endLine: 4, nextOffset: 5, truncated: true });
		expect(p1.text).toContain("line-1");
		expect(p1.text).toContain("line-4");
		expect(p1.text).toContain("offset=5");

		const p2 = await service.fetchPage("s1", { url: "https://example.com/a", offset: 5, limit: 6 });
		expect(p2.details).toMatchObject({
			cached: true,
			totalLines: 10,
			endLine: 10,
			nextOffset: null,
			truncated: false,
		});
		expect(p2.text).toContain("line-5");
		expect(p2.text).toContain("line-10");
		expect(fetcher).toHaveBeenCalledTimes(1);

		// Different session does not share cache
		await service.fetchPage("s2", { url: "https://example.com/a" });
		expect(fetcher).toHaveBeenCalledTimes(2);

		// Fill s1 cache beyond max=2 -> /b evicts nothing, /c evicts /a? wait /a was accessed more recently than /b? no: /b, then /c evicts /a
		await service.fetchPage("s1", { url: "https://example.com/b" });
		await service.fetchPage("s1", { url: "https://example.com/a" }); // refresh /a LRU
		await service.fetchPage("s1", { url: "https://example.com/c" }); // evicts /b
		expect(fetcher).toHaveBeenCalledTimes(4);
		await service.fetchPage("s1", { url: "https://example.com/a" }); // still cached
		expect(fetcher).toHaveBeenCalledTimes(4);
		await service.fetchPage("s1", { url: "https://example.com/b" }); // evicted -> refetch
		expect(fetcher).toHaveBeenCalledTimes(5);

		// TTL expiration
		now += 15_000;
		await service.fetchPage("s1", { url: "https://example.com/b" });
		expect(fetcher).toHaveBeenCalledTimes(6);
	});

	it("enforces maxBytes response size limit", async () => {
		const fetcher = vi.fn(async () => new Response("x".repeat(2048), { headers: { "content-type": "text/plain" } }));
		const service = new WebFetchService({ fetcher, resolveHost: publicDns, maxBytes: 1024 });
		await expect(service.fetchPage("s1", { url: "https://example.com/big" })).rejects.toThrow(/maximum size/);
	});

	it("uses Firecrawl fallback for empty JS-shell HTML when configured", async () => {
		const fetcher = vi.fn(async (url: string) => {
			if (url === "https://spa.example/") {
				return htmlResponse('<!doctype html><html><body><div id="root"></div></body></html>');
			}
			if (url === "https://api.firecrawl.dev/v2/scrape") {
				return new Response(
					JSON.stringify({ success: true, data: { markdown: "# Rendered SPA\nLoaded via Firecrawl." } }),
					{ headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		});
		const service = new WebFetchService({
			fetcher,
			resolveHost: publicDns,
			getFirecrawlKey: () => "fc-test-key",
		});
		const result = await service.fetchPage("s1", { url: "https://spa.example/" });
		expect(result.details.fallback).toBe("firecrawl");
		expect(result.text).toContain("# Rendered SPA");
	});
});
