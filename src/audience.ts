import { db, type UserRow } from "./db";
import { today } from "./metrics";

// Who watched: device and traffic source come from the request, the rest from what a viewer chose to share.
export type Visit = { device: string; source: string; country: string; age: string; gender: string };
export type AudienceRow = Visit & { video: string; day: string; views: number; watchMs: number };

export const GENDERS = { FEMALE: "Female", MALE: "Male", GENDER_USER_SPECIFIED: "Another gender" } as const;
export const AGES: [from: number, id: string][] = [[65, "AGE_65_"], [55, "AGE_55_64"], [45, "AGE_45_54"], [35, "AGE_35_44"], [25, "AGE_25_34"], [18, "AGE_18_24"], [13, "AGE_13_17"]];

export function deviceOf(agent: string) {
	if (/smart-?tv|googletv|appletv|hbbtv|\btv\b/i.test(agent)) return "TV";
	if (/ipad|tablet/i.test(agent) || (/android/i.test(agent) && !/mobile/i.test(agent))) return "TABLET";
	return /mobi|iphone/i.test(agent) ? "MOBILE" : "DESKTOP";
}

// The page a view was opened from, in Studio's traffic source names.
export function sourceOf(referer: string | null, url: string, videoId: string) {
	if (!referer) return "NO_LINK_OTHER";
	const from = new URL(referer);
	const here = new URL(url);
	if (from.hostname !== here.hostname) return "EXT_URL";
	if (from.port !== here.port) return "YT_OTHER_PAGE";
	const path = from.pathname;
	if (path === "/results") return "YT_SEARCH";
	if (path === "/playlist" || (path === "/watch" && from.searchParams.has("list"))) return "PLAYLIST";
	if (path === "/watch") return from.searchParams.get("v") === videoId ? "NO_LINK_OTHER" : "YT_RELATED";
	if (path.startsWith("/@") || path.startsWith("/channel/")) return "YT_CHANNEL";
	if (path.startsWith("/shorts")) return "SHORTS";
	return path === "/" || path.startsWith("/feed/") ? "SUBSCRIBER" : "YT_OTHER_PAGE";
}

function visitOf(videoId: string, request: Request, viewer: UserRow | null): Visit {
	const about = (viewer && db.query("SELECT birth_year, gender, country FROM users WHERE id = ?").get(viewer.id)) as { birth_year: number | null; gender: string; country: string } | null;
	const years = about?.birth_year ? new Date().getFullYear() - about.birth_year : 0;
	return {
		device: deviceOf(request.headers.get("user-agent") ?? ""),
		source: sourceOf(request.headers.get("referer"), request.url, videoId),
		// Without a chosen country, the browser's language region is the best guess.
		country: about?.country || (request.headers.get("accept-language")?.match(/^[a-z]{2,3}-([A-Z]{2})/)?.[1] ?? ""),
		age: AGES.find(([from]) => years >= from)?.[1] ?? "",
		gender: about?.gender ?? "",
	};
}

function record(videoId: string, v: Visit, views: number, watchMs: number) {
	db.query("INSERT INTO audience VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT (video_id, day, device, source, country, age, gender) DO UPDATE SET views = audience.views + ?8, watch_ms = audience.watch_ms + ?9")
		.run(videoId, today(), v.device, v.source, v.country, v.age, v.gender, views, watchMs);
}

// shortcut: remembered in memory so later watch time keeps the view's source; after a restart it counts as direct.
const visits = new Map<string, Visit>();
const key = (videoId: string, request: Request, viewer: UserRow | null) => `${videoId}|${viewer?.id ?? ""}|${request.headers.get("user-agent")}`;

export function countVisit(videoId: string, request: Request, viewer: UserRow | null) {
	const visit = visitOf(videoId, request, viewer);
	if (visits.size > 10_000) visits.clear();
	visits.set(key(videoId, request, viewer), visit);
	record(videoId, visit, 1, 0);
}

export function countWatched(videoId: string, request: Request, viewer: UserRow | null, ms: number) {
	if (!Number.isFinite(ms) || ms <= 0) return;
	record(videoId, visits.get(key(videoId, request, viewer)) ?? { ...visitOf(videoId, request, viewer), source: "NO_LINK_OTHER" }, 0, Math.round(Math.min(ms, 30_000)));
}

export const audienceOf = (userId: string) =>
	db.query("SELECT a.video_id AS video, day, device, source, country, age, gender, a.views, watch_ms AS \"watchMs\" FROM audience a JOIN videos v ON v.id = a.video_id WHERE v.user_id = ?").all(userId) as AudienceRow[];
