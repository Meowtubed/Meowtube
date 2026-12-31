import { isStudio } from "./origins";
import { adminRoute } from "./admin";
import { localRoute } from "./local-app";
import { patchAppScript, youtubeRoute } from "./youtube-client";

const port = Number(Bun.env.PORT ?? 3000);
const studioPort = Number(Bun.env.STUDIO_PORT ?? 3001);
const hostname = Bun.env.HOST ?? "127.0.0.1";
const youtubeOrigin = "https://www.youtube.com";
const studioOrigin = "https://studio.youtube.com";
const innertubeOrigin = "https://youtubei.googleapis.com";
// One process does everything by default. Docker runs it three times, as "web", "studio" and "media".
const service = Bun.env.SERVICE ?? "all";
const mediaUrl = service === "web" || service === "studio" ? Bun.env.MEDIA_URL : undefined;

function localize(text: string, origin: string): string {
	return text
		.replaceAll("https://www.youtube.com", origin)
		.replaceAll("https://studio.youtube.com", origin)
		.replaceAll("https://upload.youtube.com", origin)
		.replaceAll("https://www.gstatic.com/feedback/", `${origin}/gstatic/feedback/`)
		.replaceAll("//www.gstatic.com/feedback/", `${origin}/gstatic/feedback/`)
		.replaceAll("https://youtubei.googleapis.com", origin)
		.replaceAll("https://youtubei-att.googleapis.com", origin)
		.replaceAll("https://accounts.google.com/ServiceLogin", `${origin}/login`)
		.replaceAll("https://www.gstatic.com/youtube/", `${origin}/gstatic/youtube/`)
		.replaceAll("http://www.gstatic.com/youtube/", `${origin}/gstatic/youtube/`)
		.replaceAll("//www.gstatic.com/youtube/", `${origin}/gstatic/youtube/`)
		.replaceAll('"youtubei.googleapis.com"', JSON.stringify(new URL(origin).host))
		.replaceAll('"youtubei-att.googleapis.com"', JSON.stringify(new URL(origin).host));
}

function upstreamUrl(requestUrl: URL): URL {
	if (requestUrl.pathname.startsWith("/gstatic/youtube/")) {
		return new URL(`${requestUrl.pathname.slice("/gstatic".length)}${requestUrl.search}`, "https://www.gstatic.com");
	}
	if (requestUrl.pathname.startsWith("/s/_/creatorstudio/") || requestUrl.pathname.startsWith("/s/07c10fba/") || requestUrl.pathname === "/css") {
		return new URL(`${requestUrl.pathname}${requestUrl.search}`, studioOrigin);
	}
	if (requestUrl.pathname.startsWith("/gstatic/feedback/")) {
		return new URL(`${requestUrl.pathname.slice("/gstatic".length)}${requestUrl.search}`, "https://www.gstatic.com");
	}
	if (requestUrl.pathname.startsWith("/feedback/js/help/prod/service/")) {
		return new URL(requestUrl.href.replace(requestUrl.origin, "https://www.gstatic.com"));
	}
	const upstreamOrigin = requestUrl.pathname.startsWith("/youtubei/v1/") ? innertubeOrigin : youtubeOrigin;
	return new URL(`${requestUrl.pathname}${requestUrl.search}`, upstreamOrigin);
}

function requestHeaders(request: Request, api: boolean): Headers {
	const headers = new Headers(request.headers);
	for (const name of ["host", "cookie", "authorization", "origin", "referer", "content-length", "accept-encoding"]) {
		headers.delete(name);
	}
	if (api) {
		headers.set("origin", youtubeOrigin);
		headers.set("referer", `${youtubeOrigin}/`);
	}
	headers.set("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36");
	return headers;
}

async function proxy(request: Request, localOrigin: string): Promise<Response> {
	const url = new URL(request.url);

	const api = url.pathname.startsWith("/youtubei/v1/");
	const upstream = upstreamUrl(url);
	const init: RequestInit = {
		method: request.method,
		headers: requestHeaders(request, api),
		redirect: "manual",
	};
	if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;

	const response = await fetch(upstream, init);
	const headers = new Headers(response.headers);
	headers.delete("content-length");
	headers.delete("content-encoding");
	headers.delete("content-security-policy-report-only");

	const location = headers.get("location");
	if (location) headers.set("location", location.replaceAll(youtubeOrigin, localOrigin));

	const contentType = headers.get("content-type") ?? "";
	if (contentType.includes("text/") || contentType.includes("javascript") || contentType.includes("json")) {
		let text = localize(await response.text(), localOrigin);
		if (url.pathname.startsWith("/s/_/ytmainappweb/")) {
			const patched = patchAppScript(text);
			if (patched === text && url.pathname.endsWith("/m=base")) console.warn("YouTube's app script changed: the player patch no longer applies, so local videos will not play.");
			text = patched;
		}
		return new Response(text, { status: response.status, headers });
	}
	return new Response(response.body, { status: response.status, headers });
}

if (port === studioPort) throw new Error("PORT and STUDIO_PORT must be different.");

async function fetchRequest(request: Request): Promise<Response> {
	const url = new URL(request.url);
	// Behind an HTTPS proxy the request arrives as HTTP. Origin checks, cookies and links need the address the browser used.
	if (url.protocol === "http:" && request.headers.get("x-forwarded-proto") === "https") {
		url.protocol = "https:";
		request = new Request(url, request);
	}
	if (url.pathname === "/healthz") return new Response("ok");
	// Studio's footer links (terms, policies, copyright) are youtube.com pages; send them there.
	if (request.method === "GET" && /^\/(t|yt)\//.test(url.pathname)) return Response.redirect(`${youtubeOrigin}${url.pathname}${url.search}`, 302);
	try {
		const media = /^\/(media|thumb|upload\/studio|channel_image_upload|post-image-upload)(\/|$)/.test(url.pathname) || (request.method === "POST" && url.pathname === "/api/videos");
		// The Host header goes along, so the media service sees the address the browser used.
		if (media && mediaUrl) return await fetch(new URL(`${url.pathname}${url.search}`, mediaUrl), { method: request.method, headers: request.headers, body: request.body, redirect: "manual", decompress: false });
		if (service === "media") return (media && await localRoute(request, url.origin)) || new Response("Not found", { status: 404 });
		const admin = isStudio(url) ? undefined : await adminRoute(request);
		if (admin) return admin;
		const youtube = isStudio(url) ? undefined : await youtubeRoute(request, proxy);
		if (youtube) return youtube;
		const local = await localRoute(request, url.origin);
		if (local) return local;
		return await proxy(request, url.origin);
	} catch (error) {
		console.error("Request failed", error);
		return new Response("MeowTube could not complete this request. Check the server log and try again.", {
			status: 502,
			headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
		});
	}
}

const listeners = { web: [port], studio: [studioPort], media: [Number(Bun.env.MEDIA_PORT ?? 3002)], all: [port, studioPort] }[service];
if (!listeners) throw new Error(`SERVICE must be web, studio, media or all, not "${service}".`);
for (const listen of listeners) {
	Bun.serve({ hostname, port: listen, fetch: fetchRequest });
	console.log(`MeowTube ${service === "all" ? (listen === studioPort ? "Studio" : "site") : service} listening at http://${hostname}:${listen}`);
}
