// Answers page loads with the offline screen when the server can't. The server swaps in its logo for __LOGO__.
const LOGO = "__LOGO__";

const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YouTube</title>
<style>
:root{color-scheme:light dark;--bg:#f9f9f9;--bar:#fff;--text:#0f0f0f;--dim:#606060;--line:#ccc;--link:#065fd4}
@media(prefers-color-scheme:dark){:root{--bg:#0f0f0f;--bar:#0f0f0f;--text:#f1f1f1;--dim:#aaa;--line:#303030;--link:#3ea6ff}}
body{margin:0;font-family:Roboto,Arial,sans-serif;background:var(--bg);color:var(--text)}
header{height:56px;display:flex;align-items:center;gap:40px;padding:0 20px;background:var(--bar)}
header svg{height:20px;width:auto}
.search{flex:0 1 640px;margin:0 auto;height:38px;line-height:38px;padding-left:16px;border:1px solid var(--line);border-radius:20px;color:var(--dim)}
nav{position:fixed;top:56px;bottom:0;left:0;width:72px;background:var(--bar)}
nav a{display:block;padding:24px 0;text-align:center;font-size:10px;color:var(--text);text-decoration:none}
main{min-height:calc(100vh - 56px);margin-left:72px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 16px}
#art{width:192px;height:195px}
h1{font-weight:400;font-size:24px;margin:24px 0 8px}
p{margin:0 0 24px;font-size:14px}
button{font:500 14px Roboto,Arial,sans-serif;text-transform:uppercase;color:var(--link);background:none;border:1px solid var(--link);border-radius:2px;padding:10px 16px;cursor:pointer}
</style>
<header>${LOGO}<div class="search" aria-hidden="true">Search</div></header>
<nav><a href="/">Home</a><a href="/shorts">Shorts</a><a href="/feed/subscriptions">Subscriptions</a></nav>
<main><img id="art" alt="" hidden><h1>Connect to the internet</h1><p>You're offline. Check your connection.</p><button type="button" onclick="location.reload()">Retry</button></main>
<script>
caches.match("/offline-art").then(async (art) => { if (art) { const image = document.getElementById("art"); image.src = URL.createObjectURL(await art.blob()); image.hidden = false; } });
// Come back by itself once the server answers again.
setInterval(() => fetch("/healthz", { cache: "no-store" }).then((r) => { if (r.ok && navigator.onLine) location.reload(); }, () => {}), 5000);
</script>`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => { if (event.request.mode === "navigate") event.respondWith(load(event.request)); });

async function load(request) {
	// The limit covers the wait for an answer only, so a long download is not cut off.
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 20000);
	try {
		const response = await fetch(request, { signal: controller.signal });
		if (![502, 503, 504].includes(response.status) || response.headers.has("x-maintenance")) return response;
	} catch {
		// Unreachable: fall through to the offline screen.
	} finally {
		clearTimeout(timer);
	}
	return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
}
