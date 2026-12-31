import { cookieDomain, isStudio, siteOrigin, studioOrigin } from "./origins";
import { GENDERS } from "./audience";
import { analyticsJoin } from "./explore";
import { channel, requestJson } from "./youtube-client";
import { insightsBrowse, insightsResolve } from "./insights";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { db, mediaDirectory } from "./db";
import { take } from "./limits";
import { blockedName, hasBlockedWord, settings } from "./settings";
import { contentFilter, isShort } from "./shorts";
import { contentId, countryCodes, appeal, blockedFor, blockedIn, claimsOn, removalOf, strikesOf, strikeCard, studioStrikes, uploadBlock, type Strike } from "./strikes";
import { commentCount, hiddenUsers, likeCount, playlist, playlistsOf, playlistVideoIds, setInPlaylist, unhideUser, wallet } from "./social";
import { saveSettings, videoSettings } from "./video-settings";
import { uploadName } from "./posts";
import { studioCommentAction, studioComments, studioMentions, studioViewerPosts } from "./studio-comments";
import { cachedStudioBundle, cachedStudioStyles, channelPageSettings, imageUrl, localChannelId, PRONOUNS, saveStudioSettings, STUDIO_BUNDLE_PATH, studioChannelData, studioDashboard, studioPage } from "./studio-client";

const SESSION_COOKIE = "meow_session";
const SESSION_AGE_SECONDS = 60 * 60 * 24 * 30;
const maxUploadBytes = () => settings().videoMb * 1024 * 1024;
const tooLarge = () => `Videos must be ${settings().videoMb} MB or smaller.`;
const LANGUAGES = "en ar bn zh-Hans zh-Hant nl fil fr de el he hi id it ja ko ms fa pl pt ro ru es sw sv ta th tr uk ur vi zxx".split(" ");
const videoTypes: Record<string, string> = {
	"video/mp4": ".mp4",
	"video/webm": ".webm",
	"video/quicktime": ".mov",
	"video/x-m4v": ".m4v",
};

const PRIVACY_VALUES = new Set(["VIDEO_PRIVACY_PUBLIC", "VIDEO_PRIVACY_UNLISTED", "VIDEO_PRIVACY_PRIVATE"]);

export type UserRow = { id: string; username: string };
export type VideoRow = {
	id: string;
	user_id: string;
	username: string;
	title: string;
	description: string;
	content_type: string;
	file_size: number;
	created_at: string;
	file_name: string;
	privacy: string;
	draft: number;
	duration_ms: number;
	is_short: number;
	license: string;
	has_thumbnail: number;
	views: number;
};

function json(value: unknown, status = 200, headers?: HeadersInit): Response {
	return Response.json(value, { status, headers: { "cache-control": "no-store", ...Object.fromEntries(new Headers(headers)) } });
}

function cookieValue(request: Request, name: string): string | undefined {
	for (const part of (request.headers.get("cookie") ?? "").split(";")) {
		const [key, ...value] = part.trim().split("=");
		if (key === name) return value.join("=");
	}
	return undefined;
}

async function tokenHash(token: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return Buffer.from(digest).toString("hex");
}

export async function currentUser(request: Request): Promise<UserRow | null> {
	const token = cookieValue(request, SESSION_COOKIE);
	if (!token) return null;
	const hash = await tokenHash(token);
	return (db.query(`
		SELECT users.id, users.username FROM sessions
		JOIN users ON users.id = sessions.user_id
		WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.banned = 0
	`).get(hash, Date.now()) as UserRow | null) ?? null;
}

async function createSession(userId: string, url: URL): Promise<string> {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const token = Buffer.from(bytes).toString("base64url");
	await db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
		.run(await tokenHash(token), userId, Date.now() + SESSION_AGE_SECONDS * 1000);
	return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_AGE_SECONDS}${cookieDomain(url)}${url.protocol === "https:" ? "; Secure" : ""}`;
}

function clearSession(url: URL): string {
	return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieDomain(url)}${url.protocol === "https:" ? "; Secure" : ""}`;
}

function html(body: string, title: string): Response {
	return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · MeowTube</title><style>
:root{color-scheme:dark;font:16px/1.5 system-ui,sans-serif;background:#0f0f0f;color:#f1f1f1}*{box-sizing:border-box}body{margin:0}a{color:#8ab4f8;text-decoration:none}a:hover{text-decoration:underline}button,input,textarea{font:inherit}button{border:0;border-radius:999px;padding:10px 18px;background:#f1f1f1;color:#111;font-weight:650;cursor:pointer}button:disabled{opacity:.6;cursor:wait}input,textarea{width:100%;padding:11px 13px;border:1px solid #444;border-radius:10px;background:#181818;color:#fff}textarea{min-height:110px;resize:vertical}.top{height:64px;display:flex;align-items:center;gap:22px;padding:0 28px;border-bottom:1px solid #272727}.brand{color:#fff;font-size:20px;font-weight:750}.wrap{width:min(1100px,calc(100% - 36px));margin:40px auto}.card{background:#181818;border:1px solid #2b2b2b;border-radius:16px;padding:22px}.auth{max-width:440px;margin:9vh auto}.auth h1,.wrap h1{margin-top:0}.field{display:grid;gap:6px;margin:16px 0}.muted{color:#aaa}.error{color:#ff9898;min-height:24px}.success{color:#8fe0a1}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:18px;margin-top:24px}.video{overflow:hidden;padding:0}.thumb{aspect-ratio:16/9;background:#090909}.thumb video{width:100%;height:100%;object-fit:cover}.video-copy{padding:14px}.video-copy h2{font-size:17px;line-height:1.3;margin:0 0 7px}.upload{display:grid;grid-template-columns:1fr 1.3fr;gap:24px;align-items:start}.player{width:100%;max-height:72vh;background:#000;border-radius:14px}.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}@media(max-width:700px){.upload{grid-template-columns:1fr}.top{padding:0 16px}.wrap{margin:24px auto}}
</style></head><body>${body}</body></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

const regions = new Intl.DisplayNames(["en"], { type: "region" });
const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
// Current two-letter country codes; retired and supranational ones are dropped.
const COUNTRIES = new Map(letters.flatMap((a) => letters.map((b) => a + b))
	.filter((code) => !/^(EU|EZ|UN|QO|X[A-Z]|ZZ)$/.test(code) && new Intl.Locale(`und-${code}`).region === code && regions.of(code) !== code)
	.map((code) => [code, regions.of(code)!] as const)
	.sort((a, b) => a[1].localeCompare(b[1])));

// What a viewer chooses to share, for the audience breakdowns in Studio. All of it is optional.
async function aboutYou(request: Request): Promise<Response> {
	const url = new URL(request.url);
	const user = await currentUser(request);
	if (!user) return Response.redirect(`${url.origin}/login`, 302);
	const year = new Date().getFullYear();
	if (request.method === "POST") {
		if (request.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
		const data = await request.formData();
		const born = Number(data.get("birth_year"));
		const gender = String(data.get("gender"));
		const country = String(data.get("country"));
		db.query("UPDATE users SET birth_year = ?, gender = ?, country = ? WHERE id = ?")
			.run(Number.isInteger(born) && born >= year - 120 && born <= year - 13 ? born : null, Object.hasOwn(GENDERS, gender) ? gender : "", COUNTRIES.has(country) ? country : "", user.id);
		return new Response(null, { status: 303, headers: { location: "/about-you?saved=1" } });
	}
	const about = db.query("SELECT birth_year, gender, country FROM users WHERE id = ?").get(user.id) as { birth_year: number | null; gender: string; country: string };
	const options = (entries: Iterable<[string, string]>, selected: string) => `<option value="">Prefer not to say</option>${[...entries].map(([value, label]) => `<option value="${value}"${value === selected ? " selected" : ""}>${label.replaceAll("&", "&amp;")}</option>`).join("")}`;
	return html(`<main class="auth card"><a class="brand" href="/">▶ MeowTube</a><h1>About you</h1>
<p class="muted">Optional. Creators see this only as totals for their videos, but with few viewers a total can still point to you.</p>
<form method="post" action="/about-you">
<label class="field">Year of birth<input name="birth_year" type="number" min="${year - 120}" max="${year - 13}" value="${about.birth_year ?? ""}"></label>
<label class="field">Gender<select name="gender">${options(Object.entries(GENDERS), about.gender)}</select></label>
<label class="field">Country<select name="country">${options(COUNTRIES, about.country)}</select></label>
<p class="muted" role="status">${url.searchParams.has("saved") ? "Saved." : ""}</p><button>Save</button></form></main>`, "About you");
}

// MeowCoins are a score that looks like money, so the page says what they are not.
async function coinsPage(request: Request): Promise<Response> {
	if (!settings().coins) return new Response("Not found", { status: 404 });
	const user = await currentUser(request);
	if (!user) return Response.redirect(`${new URL(request.url).origin}/login`, 302);
	return html(`<main class="auth card"><a class="brand" href="/">▶ MeowTube</a><h1>MeowCoins</h1>
<p style="font-size:40px;margin:8px 0">🪙 ${wallet(user.id).coins.toLocaleString("en-US")}</p>
<p>Play money. It is not real currency and can't be bought, sold, sent, spent or cashed out.</p>
<p class="muted">YouTube Partners earn 1 MeowCoin each time another signed-in person opens one of their videos.</p></main>`, "MeowCoins");
}

// The post box asks where to upload, then sends the whole picture there and wants an id back.
async function postImageUpload(request: Request): Promise<Response> {
	const user = await currentUser(request);
	if (!user || request.headers.get("origin") !== new URL(request.url).origin) return new Response("Forbidden", { status: 403 });
	// shortcut: one chunk per picture, which the 16 MB limit and this granularity guarantee.
	if (request.headers.get("x-goog-upload-command") === "start") {
		return new Response("", { headers: { "x-goog-upload-url": `${new URL(request.url).origin}/post-image-upload`, "x-goog-upload-status": "active", "x-goog-upload-chunk-granularity": String(32 * 1024 * 1024) } });
	}
	const id = crypto.randomUUID();
	const source = join(mediaDirectory, `${uploadName(user.id, id)}.upload`);
	const file = await request.blob();
	let image = false;
	if (file.size && file.size <= 16 * 1024 * 1024) {
		await Bun.write(source, file);
		image = await convertImage(source, uploadName(user.id, id), "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease");
		await unlink(source).catch(() => {});
	}
	const headers = { "x-goog-upload-status": "final" };
	return image ? Response.json({ encryptedBlobId: id }, { headers }) : Response.json({ error: "Use a JPEG, PNG, GIF or BMP picture up to 16 MB." }, { status: 400, headers });
}

async function hiddenUsersPage(request: Request): Promise<Response> {
	const url = new URL(request.url);
	const user = await currentUser(request);
	if (!user) return Response.redirect(`${url.origin}/login`, 302);
	if (request.method === "POST") {
		if (request.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
		unhideUser(user.id, String((await request.formData()).get("user")));
		return new Response(null, { status: 303, headers: { location: "/hidden-users" } });
	}
	// Usernames are limited to letters, numbers and punctuation at sign-up, so they need no escaping.
	const rows = hiddenUsers(user.id).map((row) => `<form class="row" method="post"><input type="hidden" name="user" value="${row.id}"><span style="flex:1">${row.username}</span><button>Unhide</button></form>`);
	return html(`<main class="auth card"><a class="brand" href="/">▶ MeowTube</a><h1>Hidden users</h1><p class="muted">Their comments don't show on your videos, except to themselves.</p>${rows.join("<br>") || "<p>Nobody is hidden.</p>"}</main>`, "Hidden users");
}

export function maintenancePage(message: string): Response {
	const escaped = message.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
	const page = html(`<main class="auth card"><span class="brand">▶ MeowTube</span><h1>Down for maintenance</h1><p>${escaped || "We'll be back soon."}</p><p class="muted"><a href="/login">Staff sign in</a></p></main>`, "Maintenance");
	// The header tells the offline screen this answer is meant to be seen.
	return new Response(page.body, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "600", "x-maintenance": "1" } });
}

function authPage(kind: "join" | "login"): Response {
	const joining = kind === "join";
	const signup = settings().signup;
	if (joining && signup === "closed") return html(`<main class="auth card"><a class="brand" href="/">▶ MeowTube</a><h1>Sign-ups are closed</h1><p class="muted">This server isn't taking new accounts.</p><p><a href="/login">Log in</a></p></main>`, "Sign-ups are closed");
	return html(`<main class="auth card"><a class="brand" href="/">▶ MeowTube</a><h1>${joining ? "Create your account" : "Log in"}</h1>
<p class="muted">Your MeowTube account is stored on this server.</p><form id="auth-form">
<label class="field">Username<input name="username" autocomplete="username" minlength="3" maxlength="24" pattern="[A-Za-z0-9_]+" required></label>
<label class="field">Password<input name="password" type="password" autocomplete="${joining ? "new-password" : "current-password"}" minlength="10" maxlength="200" required></label>
${joining && signup === "invite" ? '<label class="field">Invite code<input name="invite" autocomplete="off" maxlength="64" required></label>' : ""}
<p id="message" class="error" role="status"></p><button>${joining ? "Create account" : "Log in"}</button></form>
<p>${joining ? 'Already joined? <a href="/login">Log in</a>' : 'New here? <a href="/join">Create an account</a>'}</p></main>
<script>
const form=document.querySelector("#auth-form"),message=document.querySelector("#message");
form.addEventListener("submit",async event=>{event.preventDefault();message.textContent="";const values=Object.fromEntries(new FormData(form));
try{const response=await fetch("${joining ? "/api/accounts" : "/api/sessions"}",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(values)});const result=await response.json();if(!response.ok)throw new Error(result.error||"Could not continue");location.href=new URLSearchParams(location.search).get("next")==="/studio"?"/studio":"/"}catch(error){message.textContent=error.message||"Could not reach MeowTube"}});
</script>`, joining ? "Create account" : "Log in");
}

function localStudioPage(): Response {
	return html(`<header class="top"><a class="brand" href="/">▶ MeowTube</a><a href="/studio">Studio</a><a href="/videos">Videos</a><span style="flex:1"></span><span id="who" class="muted"></span><button id="logout" hidden>Log out</button></header>
<main class="wrap"><section id="welcome" class="card"><h1>MeowTube Studio</h1><p class="muted">Create an account to upload videos and build your channel.</p><div class="row"><a href="/join"><button>Create account</button></a><a href="/login">Log in</a></div></section>
<section id="studio" hidden><div class="row"><div><h1>Your video studio</h1><p class="muted">Upload a video to publish it on MeowTube.</p></div></div>
<div class="upload"><form id="upload-form" class="card"><h2>Upload video</h2><label class="field">Title<input name="title" maxlength="120" required></label><label class="field">Description<textarea name="description" maxlength="5000"></textarea></label><label class="field">Video file<input name="file" type="file" accept="video/mp4,video/webm,video/quicktime,video/x-m4v" required></label><p class="muted">MP4, WebM, MOV, or M4V · up to ${settings().videoMb} MB</p><p id="upload-message" class="error" role="status"></p><button id="upload-button">Upload</button></form><aside class="card"><h2>About this server</h2><p class="muted">Accounts and video details live in the local MeowTube database. Uploaded video files stay in the local media folder.</p></aside></div></section>
<section><h2>Videos on MeowTube</h2><div id="videos" class="grid"></div><p id="empty" class="muted"></p></section></main>
<script>
const escPath=value=>encodeURIComponent(value);const who=document.querySelector("#who"),welcome=document.querySelector("#welcome"),studio=document.querySelector("#studio"),logout=document.querySelector("#logout"),empty=document.querySelector("#empty"),videos=document.querySelector("#videos");
function card(video){const article=document.createElement("article");article.className="card video";const link=document.createElement("a");link.href="/watch/"+escPath(video.id);const thumb=document.createElement("div");thumb.className="thumb";const player=document.createElement("video");player.src="/media/"+escPath(video.id);player.preload="metadata";thumb.append(player);const copy=document.createElement("div");copy.className="video-copy";const title=document.createElement("h2");title.textContent=video.title;const creator=document.createElement("div");creator.className="muted";creator.textContent=video.username+" · "+new Date(video.created_at).toLocaleDateString();copy.append(title,creator);link.append(thumb,copy);article.append(link);return article}
async function load(){const [sessionResponse,videoResponse]=await Promise.all([fetch("/api/me"),fetch("/api/videos")]);const session=await sessionResponse.json(),list=await videoResponse.json();if(session.user){who.textContent="Signed in as @"+session.user.username;welcome.hidden=true;studio.hidden=false;logout.hidden=false}else{welcome.hidden=false;studio.hidden=true}videos.replaceChildren(...list.videos.map(card));empty.textContent=list.videos.length?"":"No videos uploaded yet. Be the first to add one."}
document.querySelector("#upload-form").addEventListener("submit",async event=>{event.preventDefault();const form=event.currentTarget,data=new FormData(form),file=data.get("file"),message=document.querySelector("#upload-message"),button=document.querySelector("#upload-button");if(!file||!file.size)return;button.disabled=true;message.textContent="Uploading…";try{const response=await fetch("/api/videos",{method:"POST",headers:{"content-type":file.type,"x-video-title":encodeURIComponent(data.get("title")),"x-video-description":encodeURIComponent(data.get("description"))},body:file});const result=await response.json();if(!response.ok)throw new Error(result.error||"Upload failed");form.reset();message.className="success";message.textContent="Upload complete.";await load()}catch(error){message.className="error";message.textContent=error.message||"Upload failed"}finally{button.disabled=false}});
logout.addEventListener("click",async()=>{await fetch("/api/sessions/current",{method:"DELETE"});location.reload()});load().catch(error=>empty.textContent=error.message||"Could not load videos.");
</script>`, "Studio");
}

function decodeHeader(value: string | null): string | null {
	if (value === null) return null;
	try { return decodeURIComponent(value); } catch { return null; }
}

function cleanVideo(row: VideoRow) {
	return { id: row.id, username: row.username, title: row.title, description: row.description, content_type: row.content_type, file_size: Number(row.file_size), created_at: row.created_at };
}

function videoById(id: string): VideoRow | null {
	return db.query(`SELECT videos.*, users.username FROM videos JOIN users ON users.id = videos.user_id WHERE videos.id = ?`).get(id) as VideoRow | null;
}

// Creator video entity, field names as Studio's `mask` requests them.
const regionName = new Intl.DisplayNames(["en"], { type: "region" });

// What Studio's "Claim overview" lists for a video: its claims, and the takedown behind a copyright strike.
function receivedClaim(claim: Strike) {
	const countries = countryCodes(claim.blocked_countries);
	if (claim.kind === "copyright-strike") return {
		claimId: claim.id, videoId: contentId(claim), type: "CLAIM_TYPE_AUDIOVISUAL", status: "RECEIVED_CLAIM_STATUS_ACTIVE",
		asset: { metadata: { web: { title: claim.reason } } },
		claimPolicy: { primaryPolicy: { policyType: "POLICY_TYPE_TAKEDOWN" } },
		takedownClaimActions: { options: claim.appeal_status ? [] : ["TAKEDOWN_CLAIM_OPTION_COUNTER"], copyrightTakedown: { isStrikeActive: true, claimantName: "MeowTube" } },
	};
	return {
		claimId: claim.id, videoId: claim.video_id, type: "CLAIM_TYPE_AUDIOVISUAL", status: "RECEIVED_CLAIM_STATUS_ACTIVE",
		asset: { metadata: { web: { title: claim.reason } } },
		matchDetails: { longestMatchStartTimeSeconds: "0", longestMatchDurationSeconds: "8" },
		claimPolicy: { primaryPolicy: { policyType: countries.length ? "POLICY_TYPE_BLOCK" : "POLICY_TYPE_MONETIZE", ...(countries.length ? { territories: { entries: countries.map((territory) => ({ territory, included: true })) } } : {}) } },
		nontakedownClaimActions: claim.appeal_status
			? { dispute: { disputeStatus: claim.appeal_status === "pending" ? "DISPUTE_STATUS_ONGOING_DISPUTE" : "DISPUTE_STATUS_DISPUTE_REJECTED" } }
			: { optionsInfo: [{ option: "NON_TAKEDOWN_CLAIM_OPTION_DISPUTE" }] },
	};
}

// A removal outranks a claim on the same video.
function restrictions(row: VideoRow) {
	const removal = removalOf(row.user_id, row.id);
	if (!removal) {
		if (!claimsOn(row.user_id, row.id).length) return {};
		const countries = blockedIn(row.user_id, row.id);
		const copyright = { detail: countries.length ? "COPYRIGHT_RESTRICTION_DETAIL_PARTIAL_BLOCK" : "COPYRIGHT_RESTRICTION_DETAIL_M10N_TRACK_POLICY", actions: ["DEFAULT_RESOLUTION_ACTION_VIEW_DETAIL"], ...(countries.length ? { properties: { localizedBlockedCountries: countries.map((code) => regionName.of(code)).join(", ") } } : {}) };
		return { allRestrictions: { summary: {
			severity: countries.length ? "VIDEO_RESTRICTIONS_SEVERITY_MEDIUM" : "VIDEO_RESTRICTIONS_SEVERITY_LOW",
			impacts: [countries.length ? "VIDEO_RESTRICTION_IMPACT_VIEWABILITY_PARTIALLY_BLOCKED" : "VIDEO_RESTRICTION_IMPACT_MONETIZATION_POTENTIAL_LIMITATION"],
			causes: [{ copyright }],
		} } };
	}
	const cause = removal.kind === "copyright-strike" ? { copyright: { detail: "COPYRIGHT_RESTRICTION_DETAIL_TAKEDOWN", actions: ["DEFAULT_RESOLUTION_ACTION_VIEW_DETAIL"] } } : { removedForTou: {} };
	return { allRestrictions: { summary: { severity: "VIDEO_RESTRICTIONS_SEVERITY_HIGH", impacts: ["VIDEO_RESTRICTION_IMPACT_VIEWABILITY_REMOVED"], causes: [cause] } } };
}

function creatorVideo(row: VideoRow, channelId: string, origin: string) {
	// Studio has its own address; links to the video belong on the main site's.
	const watch = `${siteOrigin(origin)}/watch?v=${row.id}`;
	const seconds = String(Math.floor(Date.parse(row.created_at) / 1000));
	const still = row.has_thumbnail ? imageUrl(row.id) : null;
	// No size: Studio hides an image whose real size differs from the one declared.
	const thumbnail = still ? { thumbnails: [{ url: `${origin}${still}` }] } : { thumbnails: [] };
	return {
		videoId: row.id, channelId, title: row.title, lengthSeconds: Math.round(row.duration_ms / 1000), status: "VIDEO_STATUS_PROCESSED", privacy: row.privacy,
		contentType: row.is_short ? "CREATOR_CONTENT_TYPE_SHORTS" : "CREATOR_CONTENT_TYPE_VIDEO", origin: "VIDEO_ORIGIN_UPLOAD", timeCreatedSeconds: seconds, timePublishedSeconds: row.draft ? "0" : seconds,
		watchUrl: watch, shareUrl: watch,
		thumbnailDetails: thumbnail,
		permissions: { overallPermissions: ["READ", "WATCH", "WRITE", "DELETE", "CAPTIONS_READ", "CAPTIONS_WRITE", "COMMENT_SETTINGS_WRITE", "RATING_SETTINGS_WRITE", "MONETIZATION_WRITE"].map((name) => `CREATOR_VIDEO_PERMISSION_${name}`) },
		responseStatus: { statusCode: "CREATOR_ENTITY_STATUS_OK" },
		draftStatus: row.draft ? "DRAFT_STATUS_PRIVATE" : "DRAFT_STATUS_NONE",
		visibility: { effectiveVisibility: "VIDEO_EFFECTIVE_VISIBILITY_USER_CONFIG", userSetVisibility: row.draft ? "VIDEO_USER_SET_VISIBILITY_DRAFT" : row.privacy.replace("VIDEO_PRIVACY_", "VIDEO_USER_SET_VISIBILITY_") },
		description: row.description,
		license: row.license ? "VIDEO_LICENSE_CREATIVE_COMMONS" : "VIDEO_LICENSE_STANDARD",
		// The details page's defaults, then whatever has been saved over them.
		commentSettings: { commentsEnabledState: "VIDEO_COMMENTS_ENABLED_STATE_ON" }, commentFilter: "VIDEO_COMMENT_FILTER_NONE", defaultCommentSortOrder: "VIDEO_COMMENT_SORT_ORDER_TOP",
		allowRatings: true, allowEmbed: true, ageRestriction: "VIDEO_AGE_RESTRICTION_NONE", publishing: { notifySubscribers: "VIDEO_SUBSCRIBER_NOTIFICATION_ENABLED" },
		...videoSettings(row.id),
		// Fills the Notices column in Studio's content list.
		...restrictions(row),
		copyrightSummary: {},
		videoDurationMs: String(row.duration_ms),
		publicMetrics: { viewCount: String(row.views), commentCount: String(commentCount(row.id)), likeCount: String(likeCount(row.id)), dislikeCount: "0" },
	};
}

// The struck video, or a stand-in carrying its title once it has been deleted.
function struckVideo(strike: Strike, channelId: string, origin: string) {
	const row = db.query("SELECT * FROM videos WHERE id = ? AND user_id = ?").get(strike.video_id, strike.user_id) as VideoRow | null;
	return creatorVideo(row ?? ({ id: contentId(strike), title: strike.video_title || "No video attached", description: "", duration_ms: 0, views: 0, privacy: "VIDEO_PRIVACY_PRIVATE", created_at: strike.issued_at, has_thumbnail: 0, draft: 0 } as unknown as VideoRow), channelId, origin);
}

async function run(args: string[]): Promise<{ out: string; code: number }> {
	const child = Bun.spawn(args, { stdout: "pipe", stderr: "ignore" });
	const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	return { out: out.trim(), code };
}

// The magic-byte check keeps ffmpeg away from playlists and other non-images.
async function convertImage(source: string, name: string, filter: string): Promise<boolean> {
	const head = Buffer.from(await Bun.file(source).slice(0, 8).arrayBuffer()).toString("hex");
	if (!/^(ffd8ff|89504e470d0a1a0a|47494638|424d)/.test(head)) return false;
	return (await run(["ffmpeg", "-y", "-v", "error", "-i", source, "-frames:v", "1", "-vf", filter, "-q:v", "2", join(mediaDirectory, `${name}.jpg`)])).code === 0;
}

const thumbnailFilter = "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black";

// Turns a finished image upload into media/<name>.jpg.
async function saveImage(userId: string, blobId: unknown, name: string, filter: string): Promise<boolean> {
	const session = typeof blobId === "string" ? db.query("SELECT id, file_name, finished FROM studio_upload_sessions WHERE id = ? AND user_id = ? AND finished > 0").get(blobId, userId) as { id: string; file_name: string; finished: number } | null : null;
	if (!session) return false;
	// finished = 2 means already applied. Studio resends the same id with later saves, so a repeat has to succeed.
	if (session.finished === 2) return true;
	const source = join(mediaDirectory, session.file_name);
	const code = await convertImage(source, name, filter) ? 0 : 1;
	await unlink(source).catch(() => {});
	db.query("UPDATE studio_upload_sessions SET finished = ? WHERE id = ?").run(code === 0 ? 2 : 0, session.id);
	return code === 0;
}

// Only the fields present in the request change. Each failure is reported under its own status key, as Studio expects.
async function updateChannel(user: UserRow, body: Record<string, any>): Promise<Record<string, unknown>> {
	const failed: Record<string, unknown> = {};
	const fail = (field: string) => { failed[`${field}UpdateStatus`] = { errorCode: "UPDATE_FAILED" }; };
	const set = (column: "display_name" | "handle" | "description" | "links" | "business_email", value: string) => db.query(`UPDATE users SET ${column} = ? WHERE id = ?`).run(value, user.id);
	if (body.titleUpdate) {
		const name = String(body.titleUpdate.brandTitle?.original ?? "").trim();
		if (name && name.length <= 100 && !blockedName(name)) set("display_name", name); else fail("title");
	}
	if (body.handleUpdate) {
		const handle = String(body.handleUpdate.handle ?? "").replace(/^@/, "");
		if (/^[\w.-]{3,30}$/.test(handle) && !handleTaken(handle, user.id)) set("handle", handle); else fail("handle");
	}
	if (body.descriptionUpdate) {
		const description = String(body.descriptionUpdate.description?.original ?? "").slice(0, 1000);
		if (hasBlockedWord(description)) fail("description"); else set("description", description);
	}
	if (body.pronounsUpdate) {
		const { pronounsOptions, visibility } = body.pronounsUpdate.pronouns ?? {};
		const words = Array.isArray(pronounsOptions) ? pronounsOptions.filter((word: string) => PRONOUNS.includes(word)).slice(0, 4) : [];
		db.query("UPDATE users SET pronouns = ? WHERE id = ?").run(JSON.stringify({ words, visibility: visibility === "PRONOUNS_VISIBILITY_SUBSCRIBERS_ONLY" ? visibility : "PRONOUNS_VISIBILITY_PUBLIC" }), user.id);
	}
	if (body.businessEmailUpdate) set("business_email", String(body.businessEmailUpdate.businessEmail ?? "").slice(0, 254));
	if (body.channelLinksUpdate) {
		const links = (body.channelLinksUpdate.updateInfo?.channelLinks ?? []).slice(0, 14)
			.map((link: any) => ({ url: String(link?.url ?? "").slice(0, 500), title: String(link?.title ?? "").slice(0, 100), status: "CHANNEL_LINK_STATUS_OK" }));
		set("links", JSON.stringify(links));
	}
	for (const [field, name, filter] of [["avatarImage", `avatar-${user.id}`, "scale=800:800:force_original_aspect_ratio=increase,crop=800:800"], ["bannerImage", `banner-${user.id}`, "scale='min(2560,iw)':-2"]] as const) {
		const update = body[`${field}Update`];
		if (update?.delete) await unlink(join(mediaDirectory, `${name}.jpg`)).catch(() => {});
		else if (update && !await saveImage(user.id, update.encryptedBlobId, name, filter)) fail(field);
	}
	return { ...creatorContext(), ...failed, channelPageSettingsData: channelPageSettings(user), updatedChannelEntity: studioChannelData(user, videoCountFor(user.id)) };
}

export function handleTaken(handle: string, userId: string): boolean {
	return blockedName(handle) || !!db.query("SELECT 1 FROM users WHERE id != ? AND (lower(handle) = lower(?) OR (handle IS NULL AND lower(username) = lower(?)))").get(userId, handle, handle);
}

// Duration, shape and a poster frame, all from ffmpeg. A failure leaves the video without them rather than failing the upload.
async function probeMedia(videoPath: string, thumbnailPath: string | null): Promise<{ durationMs: number; short: boolean; hasThumbnail: boolean }> {
	let durationMs = 0, short = false;
	try {
		const probe = await run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "format=duration:stream=width,height:stream_side_data=rotation", "-of", "json", videoPath]);
		const info = JSON.parse(probe.out);
		const stream = info.streams?.[0];
		durationMs = Math.round(Number(info.format?.duration) * 1000) || 0;
		short = isShort(stream?.width ?? 0, stream?.height ?? 0, Number(stream?.side_data_list?.find((data: any) => data.rotation)?.rotation ?? 0), durationMs);
	} catch {}
	let hasThumbnail = false;
	if (thumbnailPath) try {
		const at = String(Math.min(1, durationMs / 2000));
		const frame = await run(["ffmpeg", "-y", "-v", "error", "-ss", at, "-i", videoPath, "-frames:v", "1", "-vf", thumbnailFilter, "-q:v", "3", thumbnailPath]);
		hasThumbnail = frame.code === 0 && await Bun.file(thumbnailPath).exists();
		// Shorts shelves are tall, so they get a frame without the black side bars.
		if (short) await run(["ffmpeg", "-y", "-v", "error", "-ss", at, "-i", videoPath, "-frames:v", "1", "-vf", "scale=720:-2", "-q:v", "3", thumbnailPath.replace(/\.jpg$/, "-vertical.jpg")]);
	} catch {}
	return { durationMs, short, hasThumbnail };
}

// Why a video of this length isn't accepted, if it isn't. A length that can't be read doesn't get past a limit.
function lengthRefusal(durationMs: number): string | undefined {
	const minutes = settings().videoMinutes;
	if (minutes && !(durationMs > 0 && durationMs <= minutes * 60_000)) return `Videos must be ${minutes} ${minutes === 1 ? "minute" : "minutes"} or shorter.`;
}

async function removeRefused(id: string, fileName: string) {
	db.query("DELETE FROM videos WHERE id = ?").run(id);
	for (const name of [fileName, `${id}.jpg`, `${id}-vertical.jpg`]) await unlink(join(mediaDirectory, name)).catch(() => {});
}

// Runs once a video has both its row and its whole file; Studio can register it before the upload ends.
// Returns why the video was refused, if it was.
async function finishVideo(sessionId: string): Promise<string | undefined> {
	const session = db.query("SELECT studio_upload_sessions.file_name AS part, received_size, videos.id, videos.file_name, has_thumbnail FROM studio_upload_sessions JOIN videos ON videos.id = video_id WHERE studio_upload_sessions.id = ? AND finished = 1").get(sessionId) as { part: string; received_size: number; id: string; file_name: string; has_thumbnail: number } | null;
	if (!session) return;
	await rename(join(mediaDirectory, session.part), join(mediaDirectory, session.file_name));
	const media = await probeMedia(join(mediaDirectory, session.file_name), session.has_thumbnail ? null : join(mediaDirectory, `${session.id}.jpg`));
	const refused = lengthRefusal(media.durationMs);
	if (refused) {
		await removeRefused(session.id, session.file_name);
		db.query("DELETE FROM studio_upload_sessions WHERE id = ?").run(sessionId);
		return refused;
	}
	db.query("UPDATE videos SET file_size = ?, duration_ms = ?, is_short = ?, has_thumbnail = CASE WHEN ? THEN 1 ELSE has_thumbnail END WHERE id = ?").run(session.received_size, media.durationMs, media.short ? 1 : 0, media.hasThumbnail ? 1 : 0, session.id);
	db.query("DELETE FROM studio_upload_sessions WHERE id = ?").run(sessionId);
}

function videoCountFor(userId: string): number {
	return (db.query("SELECT count(*) AS n FROM videos WHERE user_id = ?").get(userId) as { n: number }).n;
}

function creatorContext() {
	return { responseContext: {} };
}

function videoId(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(9))).toString("base64url").slice(0, 11);
}

// Stops writing once past `room`, so an oversized chunk can't fill the disk.
async function appendRequestBody(path: string, body: ReadableStream<Uint8Array>, room: number): Promise<number> {
	const handle = await open(path, "a");
	const reader = body.getReader();
	let appended = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			appended += value.byteLength;
			if (appended > room) break;
			await handle.write(value);
		}
	} finally {
		reader.releaseLock();
		await handle.close();
	}
	return appended;
}

async function studioUpload(request: Request, origin: string, user: UserRow): Promise<Response> {
	const url = new URL(request.url);
	const command = (request.headers.get("x-goog-upload-command") ?? "").toLowerCase();
	const protocol = (request.headers.get("x-goog-upload-protocol") ?? "").toLowerCase();
	if (["/upload/studio", "/upload/studiothumbnail", "/channel_image_upload/profile", "/channel_image_upload/banner"].includes(url.pathname) && command === "start" && protocol === "resumable") {
		const blocked = url.pathname === "/upload/studio" && uploadBlock(user.id);
		if (blocked) return json({ error: blocked }, 403);
		const id = crypto.randomUUID();
		const fileName = `.studio-upload-${id}.part`;
		const contentType = (request.headers.get("x-goog-upload-header-content-type") ?? "video/mp4").split(";")[0].trim();
		let metadata: Record<string, unknown> = {};
		try { metadata = await request.json(); } catch {}
		const expected = Number(request.headers.get("x-goog-upload-header-content-length") ?? (metadata.fileSize as number) ?? 0);
		if (url.pathname === "/upload/studio" && expected > maxUploadBytes()) return json({ error: tooLarge() }, 413);
		await writeFile(join(mediaDirectory, fileName), new Uint8Array());
		db.query(`INSERT INTO studio_upload_sessions (id, user_id, file_name, content_type, expected_size, received_size, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`)
			.run(id, user.id, fileName, contentType, expected, Date.now());
		return new Response("", { status: 200, headers: {
			"x-goog-upload-url": `${origin}/upload/studio/${id}`,
			"x-goog-upload-chunk-granularity": "262144",
			"x-goog-upload-status": "active",
			"x-goog-upload-header-scotty-resource-id": id,
				"access-control-expose-headers": "X-Goog-Upload-URL, X-Goog-Upload-Chunk-Granularity, X-Goog-Upload-Status, X-Goog-Upload-Size-Received",
			"cache-control": "no-store",
		} });
	}
	const match = url.pathname.match(/^\/upload\/studio\/([0-9a-f-]{36})$/i);
	if (!match) return json({ error: "Upload endpoint not found." }, 404);
	const session = db.query("SELECT * FROM studio_upload_sessions WHERE id = ? AND user_id = ?").get(match[1], user.id) as { id: string; file_name: string; content_type: string; expected_size: number; received_size: number; finished: number } | null;
	if (!session) return json({ error: "Upload session not found." }, 404);
	const headers = (status: string, size: number) => ({ "x-goog-upload-status": status, "x-goog-upload-size-received": String(size), "cache-control": "no-store" });
	const path = join(mediaDirectory, session.file_name);
	if (command === "query") return new Response("", { headers: headers(session.finished ? "final" : "active", session.received_size) });
	if (command === "cancel") {
		db.query("DELETE FROM videos WHERE file_size = 0 AND user_id = ? AND id = (SELECT video_id FROM studio_upload_sessions WHERE id = ?)").run(user.id, session.id);
		db.query("DELETE FROM studio_upload_sessions WHERE id = ?").run(session.id);
		await unlink(path).catch(() => {});
		return new Response("", { headers: headers("final", session.received_size) });
	}
	if (!command.startsWith("upload")) return json({ error: "Unsupported upload command." }, 400);
	const offset = Number(request.headers.get("x-goog-upload-offset") ?? 0);
	if (offset !== Number(session.received_size)) return new Response("Upload offset mismatch", { status: 409, headers: headers("active", session.received_size) });
	const chunk = request.body ? await appendRequestBody(path, request.body, maxUploadBytes() - Number(session.received_size)) : 0;
	const received = Number(session.received_size) + chunk;
	if (received > maxUploadBytes() || (Number(session.expected_size) > 0 && received > Number(session.expected_size))) {
		await unlink(path).catch(() => {});
		db.query("DELETE FROM studio_upload_sessions WHERE id = ?").run(session.id);
		return json({ error: "Upload exceeded its allowed size." }, 413);
	}
	const finalize = command.includes("finalize");
	db.query("UPDATE studio_upload_sessions SET received_size = ?, finished = ? WHERE id = ?").run(received, finalize ? 1 : 0, session.id);
	const refused = finalize ? await finishVideo(session.id) : undefined;
	if (refused) return json({ error: refused }, 413);
	return new Response(JSON.stringify({ scottyResourceId: { id: session.id }, ...(finalize ? { encryptedBlobId: session.id } : {}) }), { headers: { ...headers(finalize ? "final" : "active", received), "content-type": "application/json; charset=utf-8" } });
}

async function studioApi(request: Request, origin: string, user: UserRow): Promise<Response | undefined> {
	const url = new URL(request.url);
	const path = url.pathname;
	const body = request.method === "POST" ? await requestJson(request) as Record<string, any> : {};
	const channelId = localChannelId(user.id);
	if (path === "/youtubei/v1/upload/createvideo") {
		const resourceId = body.resourceId?.scottyResourceId?.id;
		const session = typeof resourceId === "string" ? db.query("SELECT * FROM studio_upload_sessions WHERE id = ? AND user_id = ?").get(resourceId, user.id) as { id: string; content_type: string; video_id: string | null } | null : null;
		if (!session) return json({ error: "The uploaded media was not found." }, 400);
		// A retried request gets the video it already made.
		if (session.video_id) return json({ ...creatorContext(), videoId: session.video_id, registeredVideoId: session.video_id });
		const blocked = uploadBlock(user.id);
		if (blocked) return json({ error: blocked }, 403);
		const initial = body.initialMetadata ?? {};
		const title = String(initial.title?.newTitle ?? "Untitled upload").slice(0, 120);
		const description = String(initial.description?.newDescription ?? "").slice(0, 5000);
		if (hasBlockedWord(title, description)) return json({ error: "That title or description has a blocked word." }, 400);
		const id = videoId();
		const extension = session.content_type === "video/webm" ? ".webm" : session.content_type === "video/quicktime" ? ".mov" : session.content_type === "video/x-m4v" ? ".m4v" : ".mp4";
		const storedName = `${id}${extension}`;
		const privacy = `VIDEO_PRIVACY_${String(initial.privacy?.newPrivacy ?? "PRIVATE").toUpperCase()}`;
		db.query("INSERT INTO videos (id, user_id, title, description, file_name, content_type, file_size, created_at, privacy, draft) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)")
			.run(id, user.id, title, description, storedName, session.content_type, new Date().toISOString(), PRIVACY_VALUES.has(privacy) ? privacy : "VIDEO_PRIVACY_PRIVATE", initial.draftState?.isDraft === false ? 0 : 1);
		db.query("UPDATE studio_upload_sessions SET video_id = ? WHERE id = ?").run(id, session.id);
		const tooLong = await finishVideo(session.id);
		if (tooLong) return json({ error: tooLong }, 413);
		return json({ ...creatorContext(), videoId: id, registeredVideoId: id });
	}
	if (path === "/youtubei/v1/creator/get_creator_channels" || path === "/youtubei/v1/creator/list_creator_channels") {
		// Viewer posts asks for their authors' channels: only what a post shows of someone else.
		const asked: string[] = Array.isArray(body.channelIds) ? body.channelIds : [];
		const others = asked.filter((id) => id !== channelId);
		const found = others.length ? (db.query("SELECT id FROM users WHERE banned = 0").all() as { id: string }[]).map((row) => channel(row.id)).filter((c) => others.includes(c.channelId))
			.map((c) => ({ channelId: c.channelId, responseStatus: { statusCode: "CREATOR_ENTITY_STATUS_OK" }, title: c.name, channelHandle: `@${c.handle}`, thumbnailDetails: { thumbnails: [{ url: c.photo, width: 88, height: 88 }] } })) : [];
		return json({ ...creatorContext(), channels: [...(!asked.length || asked.includes(channelId) ? [studioChannelData(user, videoCountFor(user.id))] : []), ...found] });
	}
	if (path === "/youtubei/v1/creator/get_creator_videos" || path === "/youtubei/v1/creator/list_creator_videos") {
		const ids: string[] = Array.isArray(body.videoIds) ? body.videoIds : [];
		const wanted = contentFilter(body.filter);
		const pageSize = Math.min(Number(body.pageSize) || 30, 100);
		const kind = wanted === "shorts" ? " AND videos.is_short = 1" : wanted === "videos" ? " AND videos.is_short = 0" : "";
		const base = `SELECT videos.*, users.username FROM videos JOIN users ON users.id = videos.user_id WHERE videos.user_id = ?${kind}`;
		const rows = (wanted === "none" ? [] : ids.length ? db.query(`${base} AND videos.id IN (${ids.map(() => "?").join(",")}) ORDER BY videos.created_at DESC`).all(user.id, ...ids) : db.query(`${base} ORDER BY videos.created_at DESC LIMIT ?`).all(user.id, pageSize)) as VideoRow[];
		const videos = rows.map((row) => creatorVideo(row, channelId, origin));
		return json({ ...(videos.length ? { videos } : {}), videosTotalSize: { size: String(videos.length), accuracy: "ACCURACY_EXACT", achievedTotalSizeAccuracy: "CREATOR_ACHIEVED_TOTAL_SIZE_ACCURACY_EXACT" } });
	}
	if (path === "/youtubei/v1/navigation/resolve_url" || path === "/youtubei/v1/browse") {
		const result = path.endsWith("browse") ? insightsBrowse(user.id, channelId, body, origin) : insightsResolve(String(body.url ?? ""));
		if (result) return json({ ...creatorContext(), ...result });
	}
	if (path === "/youtubei/v1/yta_web/join") {
		const describe = (id: string) => {
			const row = db.query("SELECT * FROM videos WHERE id = ? AND user_id = ?").get(id, user.id) as VideoRow | null;
			return row ? creatorVideo(row, channelId, origin) : undefined;
		};
		return json({ ...creatorContext(), ...analyticsJoin(user.id, Array.isArray(body.nodes) ? body.nodes.slice(0, 50) : [], describe) });
	}
	if (path === "/youtubei/v1/sponsors/creator_sponsorships_data" || path === "/youtubei/v1/partnerprogram/get_ad_blocking_category_infos" || path === "/youtubei/v1/creator/list_creator_public_subscribers" || path === "/youtubei/v1/yta_web/list_analytics_advanced_report_bookmarks" || path === "/youtubei/v1/yta_web/search_groups" || path === "/youtubei/v1/creator/get_creator_playlists") return json(creatorContext());
	if (path === "/youtubei/v1/creator/get_content_owners") return json({ ...creatorContext(), contentOwners: [{ contentOwnerId: "meowtube", displayName: "MeowTube", traits: { isLongTail: true } }] });
	if (path === "/youtubei/v1/creator/get_channel_dashboard") {
		const dashboard = studioDashboard(user) as { cards: object[] };
		const card = strikeCard(user.id);
		if (card) dashboard.cards.unshift(card);
		return json({ ...creatorContext(), ...dashboard });
	}
	if (path === "/youtubei/v1/creator/get_channel_tou_strikes") return json({ ...creatorContext(), strikes: [studioStrikes(user.id, channelId).guidelines] });
	// Studio lists a strike's content, then asks for the same rows again by id. Each row's id is its strike's.
	if (path === "/youtubei/v1/creator/list_channel_tou_violative_contents" || path === "/youtubei/v1/creator/get_channel_tou_violative_contents") {
		const ids: unknown[] = Array.isArray(body.contentIds) ? body.contentIds : [body.strikeId];
		const rows = strikesOf(user.id).filter((s) => ids.includes(s.id));
		const violativeContents = rows.map((s) => ({ id: s.id, content: { video: { videoId: contentId(s) } }, policyViolations: [{ policyTitle: s.reason.replace(/\s+policy\.?$/i, "") }], strikeData: { strikeId: s.id }, appealStatus: { state: `TOU_APPEAL_STATE_${{ "": "APPEALABLE", pending: "APPEAL_SUBMITTED", rejected: "APPEAL_DENIED" }[s.appeal_status]}` } }));
		return json({ ...creatorContext(), scope: "TOU_VIOLATIVE_CONTENT_SCOPE_STRIKE", userPermission: "USER_APPEAL_PERMISSION_WRITE", violativeContents, entities: { videos: rows.map((s) => struckVideo(s, channelId, origin)) } });
	}
	if (path === "/youtubei/v1/copyright/get_channel_strikes") {
		const { summary, strikes, takedowns, struck } = studioStrikes(user.id, channelId);
		return json({ ...creatorContext(), summary, strikes, takedowns, videos: struck.map((s) => struckVideo(s, channelId, origin)), audioTracks: [] });
	}
	if (path === "/youtubei/v1/creator/list_creator_received_claims") return json({ ...creatorContext(), receivedClaims: strikesOf(user.id).filter((s) => !s.retracted_at && (s.kind === "copyright-claim" || s.kind === "copyright-strike") && contentId(s) === body.videoId).map(receivedClaim) });
	// The three ways to appeal. An admin reads each one in the admin panel.
	if (path === "/youtubei/v1/copyright/submit_claim_dispute") return appeal(user.id, String(body.claimId?.claimId ?? ""), String(body.justification ?? "")) ? json(creatorContext()) : json({ error: { code: 400, message: "Nothing to appeal" } }, 400);
	if (path === "/youtubei/v1/copyright/submit_takedown_counter" || path === "/youtubei/v1/creator/appeal_channel_tou_violative_content") {
		// The two forms name their subjects differently; every strike id in the request is one of them.
		const sent = JSON.stringify({ ...body, context: undefined });
		const named = strikesOf(user.id).filter((s) => sent.includes(s.id));
		const text = String(body.justification?.reason ?? body.justification ?? "");
		const accepted = named.filter((s) => appeal(user.id, s.id, text)).length;
		return accepted ? json(creatorContext()) : json({ error: { code: 400, message: "Nothing to appeal" } }, 400);
	}
	if (path === "/youtubei/v1/creator/update_creator_channel") return saveStudioSettings(user.id, body) ? json({ ...creatorContext(), channel: studioChannelData(user, videoCountFor(user.id)) }) : json({ error: { code: 400, message: "Settings are too large" } }, 400);
	if (path === "/youtubei/v1/creator/get_supported_content_languages") {
		const names = new Intl.DisplayNames(["en"], { type: "language" });
		return json({ ...creatorContext(), contentLanguages: LANGUAGES.map((languageCode) => ({ languageCode, displayName: languageCode === "zxx" ? "Not applicable" : names.of(languageCode) })) });
	}
	if (path === "/youtubei/v1/feature_eligibility/get_creator_feature_eligibility") return json(creatorContext());
	if (path === "/youtubei/v1/creator/list_creator_delegates") return json({ ...creatorContext(), delegates: [] });
	if (path === "/youtubei/v1/creator/list_entity_roles") return json({ ...creatorContext(), entityRoles: [] });
	if (path === "/youtubei/v1/creator/get_creator_communications") return json({ ...creatorContext(), communications: [] });
	if (path === "/youtubei/v1/creator/list_creator_playlists") {
		// Watch later is not a playlist a video's owner files it under.
		const lists = playlistsOf(user.id).filter((list) => list.title !== "Watch later");
		const wanted: string[] = Array.isArray(body.memberVideoIds) ? body.memberVideoIds : [];
		return json({
			...creatorContext(), playlists: lists.map((list) => ({ playlistId: list.id, title: list.title })),
			playlistMemberships: lists.map((list) => ({ playlistId: list.id, containsRequestedVideos: wanted.length && wanted.every((id) => playlistVideoIds(list.id).includes(id)) ? "CONTAINS_REQUESTED_VIDEOS_ALL" : "CONTAINS_REQUESTED_VIDEOS_NONE" })),
		});
	}
	if (path === "/youtubei/v1/creator/check_creator_bulk_action" || path === "/youtubei/v1/creator/check_creator_bulk_delete") return json({ ...creatorContext(), status: "BULK_ACTION_STATUS_DONE" });
	if (path === "/youtubei/v1/creator/get_creator_google_hats_trigger_ids" || path === "/youtubei/v1/get_survey" || path === "/youtubei/v1/log_event" || path === "/youtubei/v1/promotions/get_account" || path === "/youtubei/v1/account/account_menu" || path === "/youtubei/v1/creator/update_creator_settings") return json(creatorContext());
	// Attestation and reauth have no local equivalent; answer so Studio doesn't surface sign-in errors.
	if (path === "/youtubei/v1/att/get") return json(creatorContext());
	if (path === "/youtubei/v1/att/esr") return json({ ...creatorContext(), ctx: "meowtube", shouldFetchReauthSessionToken: false });
	if (path === "/youtubei/v1/security/get_web_reauth_url") return json({ ...creatorContext(), encodedReauthProofToken: "meowtube" });
	if (path === "/youtubei/v1/ars/grst") return json({ ...creatorContext(), sessionToken: "meowtube" });
	if (path === "/youtubei/v1/notification/get_unseen_count") return json({ ...creatorContext(), unseenCount: 0 });
	if (path === "/youtubei/v1/video_manager/metadata_update") {
		const id = String(body.encryptedVideoId ?? body.videoId ?? "");
		const existing = db.query("SELECT videos.*, users.username FROM videos JOIN users ON users.id = videos.user_id WHERE videos.id = ? AND videos.user_id = ?").get(id, user.id) as VideoRow | null;
		if (!existing) return json({ overallResult: { resultCode: "UNKNOWN_FAILURE" } });
		let title = body.title?.newTitle;
		let description = body.description?.newDescription;
		const blockedText = hasBlockedWord(title, description);
		if (blockedText) title = description = undefined;
		let newPrivacy = body.privacyState?.newPrivacy ? `VIDEO_PRIVACY_${String(body.privacyState.newPrivacy).toUpperCase()}` : null;
		let publishes = String(body.draftState?.operation ?? "").includes("REMOVE_DRAFT_STATE");
		// A removed video stays private. Other edits in the same save still apply.
		const refused = Boolean(removalOf(user.id, id)) && (publishes || (newPrivacy !== null && newPrivacy !== "VIDEO_PRIVACY_PRIVATE"));
		if (refused) { newPrivacy = null; publishes = false; }
		db.query("UPDATE videos SET title = coalesce(?, title), description = coalesce(?, description), privacy = coalesce(?, privacy), draft = CASE WHEN ? THEN 0 ELSE draft END WHERE id = ?")
			.run(typeof title === "string" && title.trim() ? title.slice(0, 120) : null, typeof description === "string" ? description.slice(0, 5000) : null, newPrivacy && PRIVACY_VALUES.has(newPrivacy) ? newPrivacy : null, publishes ? 1 : 0, id);
		const license = body.license?.newLicenseId;
		if (license) db.query("UPDATE videos SET license = ? WHERE id = ?").run(license === "creative_commons" ? license : "", id);
		saveSettings(id, body);
		for (const [ids, included] of [[body.addToPlaylist?.addToPlaylistIds, true], [body.addToPlaylist?.deleteFromPlaylistIds, false]] as const) {
			for (const listId of Array.isArray(ids) ? ids : []) if (playlist(String(listId), user.id)) setInPlaylist(String(listId), id, included);
		}
		let stillFailed = false;
		if (body.videoStill?.operation === "UPLOAD_CUSTOM_THUMBNAIL") {
			stillFailed = !await saveImage(user.id, body.videoStill.image?.encryptedScottyResourceId?.id ?? body.videoStill.image?.encryptedScottyResourceId, id, thumbnailFilter);
			if (!stillFailed) db.query("UPDATE videos SET has_thumbnail = 1 WHERE id = ?").run(id);
		}
		const updated = db.query("SELECT videos.*, users.username FROM videos JOIN users ON users.id = videos.user_id WHERE videos.id = ?").get(id) as VideoRow;
		return json({ ...creatorContext(), ...(stillFailed ? { videoStill: { success: false } } : {}), ...(refused ? { privacyState: { success: false } } : {}), ...(blockedText ? { title: { success: false }, description: { success: false } } : {}), overallResult: { resultCode: stillFailed || refused || blockedText ? "SOME_ERRORS" : "UPDATE_SUCCESS" }, creatorEntities: { wrappedVideoData: { video: creatorVideo(updated, channelId, origin) } } });
	}
	if (path === "/youtubei/v1/channel_edit/get_channel_page_settings") return json({ ...creatorContext(), channelPageSettingsData: channelPageSettings(user) });
	if (path === "/youtubei/v1/channel_edit/update_channel_page_settings") return json(await updateChannel(user, body));
	if (path === "/youtubei/v1/channel_edit/validate_channel_handle") {
		const handle = String(body.handle ?? "").replace(/^@/, "");
		return json({ ...creatorContext(), result: handleTaken(handle, user.id) ? "CHANNEL_HANDLE_VALIDATION_RESULT_UNAVAILABLE" : "CHANNEL_HANDLE_VALIDATION_RESULT_OK" });
	}
	if (path === "/youtubei/v1/post/list_viewer_posts") return json({ ...creatorContext(), ...(body.filter?.postModerationState && body.filter.postModerationState !== "POST_MODERATION_STATE_PUBLISHED" ? { posts: [] } : studioViewerPosts(user.id)) });
	if (path === "/youtubei/v1/creator/list_creator_mentions") {
		return json({ ...creatorContext(), ...studioMentions(user.id, siteOrigin(origin)) });
	}
	if (path === "/youtubei/v1/comment/get_comments") { return json({ ...creatorContext(), ...studioComments(user.id, body) }); }
	if (path === "/youtubei/v1/comment/perform_comment_action" || path === "/youtubei/v1/comment/create_comment_reply") {
		const done = studioCommentAction(user.id, path.split("/").pop()!, body);
		return done ? json({ ...creatorContext(), ...done }) : json({ error: { code: 400, message: "Comment not found" } }, 400);
	}
	if (path === "/youtubei/v1/comment/check_creator_comments_bulk_action") return json({ ...creatorContext(), status: "BULK_ACTION_STATUS_DONE" });
	// Studio features with no local equivalent yet; empty answers keep their panels from erroring.
	if (["/youtubei/v1/creator/list_creator_info_cards", "/youtubei/v1/creator/get_creator_endscreens", "/youtubei/v1/crowdsourcing/get_video_translations", "/youtubei/v1/get_creator_social_suggestions", "/youtubei/v1/feature_eligibility/check_feature_rate_limit"].includes(path)) return json(creatorContext());
	return undefined;
}

async function upload(request: Request, user: UserRow): Promise<Response> {
	const blocked = uploadBlock(user.id);
	if (blocked) return json({ error: blocked }, 403);
	const title = decodeHeader(request.headers.get("x-video-title"))?.trim();
	const description = decodeHeader(request.headers.get("x-video-description"))?.trim() ?? "";
	const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
	const extension = videoTypes[contentType];
	if (!title || title.length > 120 || description.length > 5000) return json({ error: "Add a title under 120 characters and a description under 5,000 characters." }, 400);
	if (!extension) return json({ error: "Choose an MP4, WebM, MOV, or M4V video." }, 415);
	const length = Number(request.headers.get("content-length") ?? 0);
	if (hasBlockedWord(title, description)) return json({ error: "That title or description has a blocked word." }, 400);
	const maxBytes = maxUploadBytes();
	if (length > maxBytes) return json({ error: tooLarge() }, 413);
	if (!request.body) return json({ error: "The upload did not include a file." }, 400);

	const id = crypto.randomUUID();
	const fileName = `${id}${extension}`;
	const path = join(mediaDirectory, fileName);
	const sink = Bun.file(path).writer();
	let size = 0;
	try {
		const reader = request.body.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) {
				await reader.cancel();
				sink.end();
				await unlink(path).catch(() => {});
				return json({ error: tooLarge() }, 413);
			}
			sink.write(value);
		}
		await sink.flush();
		sink.end();
		db.query(`INSERT INTO videos (id, user_id, title, description, file_name, content_type, file_size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(id, user.id, title, description, fileName, contentType, size, new Date().toISOString());
	} catch (error) {
		sink.end();
		await unlink(path).catch(() => {});
		console.error("Video upload failed", error);
		return json({ error: "MeowTube could not save this video." }, 500);
	}
	const media = await probeMedia(join(mediaDirectory, fileName), join(mediaDirectory, `${id}.jpg`));
	const refused = lengthRefusal(media.durationMs);
	if (refused) {
		await removeRefused(id, fileName);
		return json({ error: refused }, 413);
	}
	db.query("UPDATE videos SET duration_ms = ?, is_short = ?, has_thumbnail = ? WHERE id = ?").run(media.durationMs, media.short ? 1 : 0, media.hasThumbnail ? 1 : 0, id);
	return json({ video: cleanVideo(videoById(id)!) }, 201);
}

export async function localRoute(request: Request, origin: string): Promise<Response | undefined> {
	const url = new URL(request.url);
	const studio = studioOrigin(origin);
	if (request.method === "GET" && url.pathname === STUDIO_BUNDLE_PATH) return cachedStudioBundle(url.origin);
	if (request.method === "GET" && url.pathname === "/studio.css") return cachedStudioStyles();
	if (request.method === "GET" && url.pathname === "/" && isStudio(url)) return Response.redirect(`${url.origin}/studio`, 302);
	if (request.method === "GET" && url.pathname === "/studio") {
		if (!isStudio(url)) return Response.redirect(`${studio}/studio`, 302);
		const user = await currentUser(request);
		return user ? Response.redirect(`${studio}/channel/${localChannelId(user.id)}/videos/upload`, 302) : Response.redirect(`${studio}/login?next=%2Fstudio`, 302);
	}
	if (request.method === "GET" && url.pathname.startsWith("/channel/")) {
		if (!isStudio(url)) return Response.redirect(`${studio}${url.pathname}${url.search}`, 302);
		const match = url.pathname.match(/^\/channel\/([^/]+)(?:\/.*)?$/);
		if (match) {
			const user = await currentUser(request);
			if (user && match[1] === localChannelId(user.id)) return studioPage(origin, user, videoCountFor(user.id));
		}
	}
	// Studio's per-video pages (details, analytics), opened by a link or a reload.
	const video = isStudio(url) && request.method === "GET" ? url.pathname.match(/^\/video\/([\w-]+)\//)?.[1] : undefined;
	if (video) {
		const user = await currentUser(request);
		if (user && db.query("SELECT 1 FROM videos WHERE id = ? AND user_id = ?").get(video, user.id)) return studioPage(origin, user, videoCountFor(user.id));
	}
	if (request.method === "POST" && url.pathname.startsWith("/youtubei/v1/")) {
		const user = await currentUser(request);
		if (user) {
			const response = await studioApi(request, origin, user);
			if (response) return response;
		}
	}
	if (request.method === "POST" && (url.pathname.startsWith("/upload/studio") || url.pathname.startsWith("/channel_image_upload/"))) {
		const user = await currentUser(request);
		return user ? studioUpload(request, origin, user) : json({ error: "Log in before uploading." }, 401);
	}
	if (request.method === "GET" && url.pathname === "/api/me") {
		return json({ user: await currentUser(request) });
	}
	if (request.method === "POST" && url.pathname === "/api/accounts") {
		const { signup } = settings();
		if (signup === "closed") return json({ error: "This server isn't taking new accounts." }, 403);
		let input: { username?: string; password?: string; invite?: string };
		try { input = await request.json(); } catch { return json({ error: "Send a valid JSON account request." }, 400); }
		const username = input.username?.trim();
		const password = input.password;
		if (!username || !/^[a-zA-Z0-9_]{3,24}$/.test(username)) return json({ error: "Username must be 3–24 letters, numbers, or underscores." }, 400);
		if (typeof password !== "string" || password.length < 10 || password.length > 200) return json({ error: "Password must be 10–200 characters." }, 400);
		if (blockedName(username)) return json({ error: "That username isn't allowed." }, 400);
		const user = { id: crypto.randomUUID(), username };
		// Spent before the account is made, so one code can't be used twice at once; given back if that fails.
		const invite = signup === "invite" ? String(input.invite ?? "").trim() : "";
		if (signup === "invite" && !db.query("UPDATE invites SET uses = uses - 1 WHERE code = ? AND uses > 0 RETURNING code").get(invite)) return json({ error: "That invite code doesn't work." }, 403);
		try {
			db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)")
				.run(user.id, user.username, await Bun.password.hash(password), new Date().toISOString());
		} catch (error) {
			if (invite) db.query("UPDATE invites SET uses = uses + 1 WHERE code = ?").run(invite);
			if (String(error).toLowerCase().includes("unique")) return json({ error: "That username is already taken." }, 409);
			throw error;
		}
		return json({ user }, 201, { "set-cookie": await createSession(user.id, url) });
	}
	if (request.method === "POST" && url.pathname === "/api/sessions") {
		let input: { username?: string; password?: string };
		try { input = await request.json(); } catch { return json({ error: "Send a valid JSON login request." }, 400); }
		const username = input.username?.trim();
		if (!username || typeof input.password !== "string") return json({ error: "Enter your username and password." }, 400);
		// Per name too, against guessing from many addresses.
		if (!take(`sign-in-name ${username.toLowerCase()}`, 30, 15)) return json({ error: "Too many tries. Wait a few minutes and try again." }, 429);
		const row = db.query("SELECT id, username, password_hash, banned FROM users WHERE lower(username) = lower(?)").get(username) as (UserRow & { password_hash: string; banned: number }) | null;
		if (!row || !await Bun.password.verify(input.password, row.password_hash)) return json({ error: "Username or password is incorrect." }, 401);
		if (row.banned) return json({ error: "This account has been suspended." }, 403);
		return json({ user: { id: row.id, username: row.username } }, 200, { "set-cookie": await createSession(row.id, url) });
	}
	if (request.method === "DELETE" && url.pathname === "/api/sessions/current") {
		const token = cookieValue(request, SESSION_COOKIE);
		if (token) db.query("DELETE FROM sessions WHERE token_hash = ?").run(await tokenHash(token));
		return json({ ok: true }, 200, { "set-cookie": clearSession(url) });
	}
	if (request.method === "GET" && url.pathname === "/api/videos") {
		const rows = db.query(`SELECT videos.*, users.username FROM videos JOIN users ON users.id = videos.user_id WHERE users.banned = 0 AND videos.privacy = 'VIDEO_PRIVACY_PUBLIC' AND videos.draft = 0 AND videos.file_size > 0 ORDER BY videos.created_at DESC LIMIT 200`).all() as VideoRow[];
		return json({ videos: rows.map(cleanVideo) });
	}
	if (request.method === "GET" && url.pathname.startsWith("/api/videos/")) {
		const row = videoById(decodeURIComponent(url.pathname.slice("/api/videos/".length)));
		return row ? json({ video: cleanVideo(row) }) : json({ error: "Video not found." }, 404);
	}
	if (request.method === "POST" && url.pathname === "/api/videos") {
		const user = await currentUser(request);
		return user ? upload(request, user) : json({ error: "Log in before uploading." }, 401);
	}
	if (request.method === "GET" && /^\/thumb\/[\w-]+\.jpg$/.test(url.pathname)) {
		const file = Bun.file(join(mediaDirectory, url.pathname.slice("/thumb/".length)));
		return await file.exists() ? new Response(file, { headers: { "content-type": "image/jpeg", "cache-control": "no-cache" } }) : new Response("Thumbnail not found", { status: 404 });
	}
	if (request.method === "GET" && url.pathname.startsWith("/media/")) {
		const row = videoById(decodeURIComponent(url.pathname.slice("/media/".length)));
		if (row && blockedFor(row, (await currentUser(request))?.id, request)) return new Response("Blocked in your country", { status: 451 });
		if (!row || db.query("SELECT 1 FROM users WHERE id = ? AND banned = 1").get(row.user_id) || (row.privacy === "VIDEO_PRIVACY_PRIVATE" && (await currentUser(request))?.id !== row.user_id)) return new Response("Video not found", { status: 404 });
		const file = Bun.file(join(mediaDirectory, row.file_name));
		if (!await file.exists()) return new Response("Video file is missing", { status: 410 });
		const headers: Record<string, string> = { "content-type": row.content_type, "accept-ranges": "bytes", "cache-control": "public, max-age=3600" };
		if (url.searchParams.has("download")) headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(row.title + extname(row.file_name))}`;
		return new Response(file, { headers });
	}
	if (url.pathname === "/about-you") return aboutYou(request);
	if (url.pathname === "/coins") return coinsPage(request);
	if (request.method === "POST" && url.pathname === "/post-image-upload") return postImageUpload(request);
	if (url.pathname === "/hidden-users") return hiddenUsersPage(request);
	if (request.method === "GET" && url.pathname === "/join") return authPage("join");
	if (request.method === "GET" && url.pathname === "/login") return authPage("login");
	if (request.method === "GET" && url.pathname === "/videos") return localStudioPage();
	// Studio's share links are /watch/<id>; the YouTube client lives on the main port at /watch?v=<id>.
	if (request.method === "GET" && url.pathname.startsWith("/watch/")) {
		return Response.redirect(`${siteOrigin(origin)}/watch?v=${encodeURIComponent(url.pathname.slice("/watch/".length))}`, 302);
	}
	if (request.method === "GET" && url.pathname === "/logout" && request.headers.get("sec-fetch-site") !== "cross-site") {
		const token = cookieValue(request, SESSION_COOKIE);
		if (token) db.query("DELETE FROM sessions WHERE token_hash = ?").run(await tokenHash(token));
		return new Response(null, { status: 302, headers: { location: "/", "set-cookie": clearSession(url) } });
	}
	if (url.pathname === "/signin" || url.pathname === "/ServiceLogin" || url.pathname.startsWith("/accounts/")) {
		return Response.redirect(`${origin}/login`, 302);
	}
	return undefined;
}
