import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "meowtube-test-"));
process.env.DATABASE_PATH = join(directory, "test.sqlite");
process.env.MEDIA_DIR = join(directory, "media");

test("gzipped player requests are read, and private videos stay private", async () => {
	const { db } = await import("./db");
	const { youtubeRoute } = await import("./youtube-client");
	db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES ('00000000-0000-0000-0000-000000000001', 'cat', 'x', '2026-01-01')").run();
	for (const [id, privacy] of [["open", "VIDEO_PRIVACY_PUBLIC"], ["secret", "VIDEO_PRIVACY_PRIVATE"]]) {
		db.query("INSERT INTO videos (id, user_id, title, file_name, content_type, file_size, created_at, privacy) VALUES (?, '00000000-0000-0000-0000-000000000001', ?, ?, 'video/mp4', 1, '2026-01-01', ?)").run(id, id, `${id}.mp4`, privacy);
	}
	const status = async (videoId: string) => {
		const request = new Request("http://localhost:3000/youtubei/v1/player", { method: "POST", body: Bun.gzipSync(JSON.stringify({ videoId })) });
		const response = await youtubeRoute(request, async () => new Response());
		return (await response!.json() as any).playabilityStatus.status;
	};
	expect(await status("open")).toBe("OK");
	expect(await status("secret")).toBe("ERROR");
});

test("likes, subscriptions and comments are saved, and signed-out writes are refused", async () => {
	const { db } = await import("./db");
	const social = await import("./social");
	const { youtubeRoute } = await import("./youtube-client");
	db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES ('00000000-0000-0000-0000-000000000002', 'dog', 'x', '2026-01-01')").run();
	const viewer = "00000000-0000-0000-0000-000000000002";
	social.rate("open", viewer, "LIKE");
	social.rate("open", viewer, "LIKE");
	expect(social.likeCount("open")).toBe(1);
	social.setSubscribed(viewer, "00000000-0000-0000-0000-000000000001", true);
	social.setSubscribed(viewer, viewer, true);
	expect(social.subscriptionsOf(viewer)).toEqual(["00000000-0000-0000-0000-000000000001"]);
	expect(social.addComment("open", viewer, "   ")).toBeNull();
	social.addComment("open", viewer, "hi");
	expect(social.commentCount("open")).toBe(1);
	const request = new Request("http://localhost:3000/youtubei/v1/like/like", { method: "POST", body: JSON.stringify({ target: { videoId: "open" } }) });
	expect((await youtubeRoute(request, async () => new Response()))!.status).toBe(401);
});

test("replies stay under their comment and notify its author", async () => {
	const social = await import("./social");
	const owner = "00000000-0000-0000-0000-000000000001", viewer = "00000000-0000-0000-0000-000000000002";
	const top = social.commentsOn("open", "new")[0];
	social.addComment("open", owner, "reply", top.id);
	expect(social.commentsOn("open", "top").length).toBe(1);
	expect(social.repliesTo(top.id).map((c) => c.body)).toEqual(["reply"]);
	expect(social.notifications(viewer).map((n) => n.kind)).toContain("reply");
	social.markSeen(viewer);
	expect(social.unseenCount(viewer)).toBe(0);
});

test("only a comment's author or the video's owner can delete it, with its replies", async () => {
	const social = await import("./social");
	const [owner, viewer] = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"];
	const top = social.commentsOn("open", "new")[0];
	const author = top.user_id === owner ? owner : viewer;
	expect(social.deleteComment(top.id, "00000000-0000-0000-0000-000000000003")).toBe(false);
	expect(social.deleteComment(top.id, author)).toBe(true);
	expect(social.commentById(top.id)).toBeNull();
	expect(social.repliesTo(top.id)).toEqual([]);
});

test("the app script patch trusts marked responses and leaves others to the check", async () => {
	const { patchAppScript } = await import("./youtube-client");
	const source = 'var Km=function(N,g,w){var e;(e=g.playabilityStatus?.status!=="OK")||(e=0);return "checked"};';
	const check = new Function(`${patchAppScript(source)}return Km`)();
	expect(check(0, { meowLocal: true })).toBe(true);
	expect(check(0, { playabilityStatus: { status: "OK" } })).toBe("checked");
});

test("strikes expire, pause uploads and end the account on the third", async () => {
	const { db } = await import("./db");
	const { issueStrike, retractStrike, strikesOf, isActive, uploadBlock } = await import("./strikes");
	const { addStrike } = await import("./admin");
	const user = "00000000-0000-0000-0000-000000000009";
	db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, 'struck', 'x', '')").run(user);
	const form = (kind: string, reason = "why") => { const data = new FormData(); data.set("kind", kind); data.set("reason", reason); return data; };
	const banned = () => (db.query("SELECT banned FROM users WHERE id = ?").get(user) as { banned: number }).banned;
	expect(await addStrike(user, form("copyright-strike", " "), "test")).toBe("bad-reason");
	issueStrike(user, "copyright-warning", "a", "", "test");
	expect(uploadBlock(user)).toBeNull();
	expect(await addStrike(user, form("guidelines-strike"), "test")).toBe("struck");
	expect(uploadBlock(user)).toContain("Community Guidelines");
	retractStrike(strikesOf(user)[0]!.id);
	expect(uploadBlock(user)).toBeNull();
	// An expired strike no longer counts towards the three.
	await addStrike(user, form("copyright-strike"), "test");
	db.query("UPDATE strikes SET expires_at = '2000-01-01' WHERE user_id = ? AND kind = 'copyright-strike'").run(user);
	expect(strikesOf(user).filter((s) => s.kind === "copyright-strike").some((s) => isActive(s))).toBe(false);
	expect([await addStrike(user, form("copyright-strike"), "test"), await addStrike(user, form("copyright-strike"), "test"), banned()]).toEqual(["struck", "struck", 0]);
	expect([await addStrike(user, form("copyright-strike"), "test"), banned()]).toEqual(["terminated", 1]);
	db.query("DELETE FROM users WHERE id = ?").run(user);
	db.query("DELETE FROM audit_log").run();
});

test("saving, hiding and reporting stay with their owner, and only admins reach the panel", async () => {
	const { db } = await import("./db");
	const social = await import("./social");
	const { adminRoute, moderate } = await import("./admin");
	const [owner, viewer] = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"];

	const list = social.createPlaylist(viewer, "mine")!;
	social.setInPlaylist(list.id, "open", true);
	expect(social.playlistVideoIds(list.id)).toEqual(["open"]);
	expect(social.playlist(list.id, owner)).toBeNull();
	social.setNotInterested(viewer, "open", true);
	expect(social.hiddenFrom(viewer).has("open")).toBe(true);
	expect(social.report(viewer, "open", "", "made up")).toBe(false);
	expect(social.report(viewer, "open", "", social.REPORT_REASONS[0])).toBe(true);

	const token = "test-token";
	const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex");
	db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(hash, owner, Date.now() + 60_000);
	const visit = async (init: RequestInit = {}) => (await adminRoute(new Request("http://localhost:3000/admin", { ...init, headers: { cookie: `meow_session=${token}`, ...init.headers } })))!.status;
	expect(await visit()).toBe(404);

	db.query("UPDATE users SET is_admin = 1 WHERE id = ?").run(owner);
	expect(await visit()).toBe(200);
	for (const page of ["overview", "reports", "reports&tab=actioned", "reports&tab=dismissed", "videos", "posts", "comments", "accounts", "audit", "accounts&id=00000000-0000-0000-0000-000000000001", "constructor"]) {
		const response = await adminRoute(new Request(`http://localhost:3000/admin?page=${page}`, { headers: { cookie: `meow_session=${token}` } }));
		expect(response!.status).toBe(200);
	}
	expect(await visit({ method: "POST", headers: { origin: "http://elsewhere.example" } })).toBe(403);
	const { editProfile, moderate: act } = await import("./admin");
	const form = (fields: Record<string, string>) => { const data = new FormData(); for (const [k, v] of Object.entries(fields)) data.set(k, v); return data; };
	const name = (db.query("SELECT username FROM users WHERE id = ?").get(owner) as { username: string }).username;
	expect(editProfile(viewer, form({ name: "Viewer", handle: name }), "test")).toBe("bad-handle");
	expect(editProfile(viewer, form({ name: "Viewer", handle: "new.handle", badge: "verified" }), "test")).toBe("saved");
	expect(db.query("SELECT display_name, handle, badge FROM users WHERE id = ?").get(viewer)).toEqual({ display_name: "Viewer", handle: "new.handle", badge: "verified" });
	await act("demote", owner, name);
	expect(await visit()).toBe(200);
	db.query("DELETE FROM audit_log").run();
	await moderate("ban", owner, "test");
	await moderate("ban", viewer, "test");
	const banned = (id: string) => (db.query("SELECT banned FROM users WHERE id = ?").get(id) as { banned: number }).banned;
	expect([banned(owner), banned(viewer)]).toEqual([0, 1]);
	await moderate("remove-video", "open", "test");
	expect(social.playlistVideoIds(list.id)).toEqual([]);
	// The report and the log outlive what was removed.
	expect(db.query("SELECT outcome, action, handled_by FROM report_history WHERE video_id = 'open'").all()).toEqual([{ outcome: "actioned", action: "Video removed", handled_by: "test" }]);
	expect((db.query("SELECT action FROM audit_log ORDER BY id").all() as { action: string }[]).map((e) => e.action)).toEqual(["Suspended account", "Removed video"]);
});

test("Studio's strike dialogs get the active strikes, with warnings only under guidelines", async () => {
	const { db } = await import("./db");
	const { issueStrike, strikeCard, studioStrikes } = await import("./strikes");
	const user = "00000000-0000-0000-0000-000000000009";
	db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, 'owl', 'x', '2026-01-01')").run(user);
	expect(studioStrikes(user, "UC").guidelines.penaltyState).toEndWith("_NONE");
	expect(strikeCard(user)).toBeNull();
	issueStrike(user, "copyright-warning", "a", "", "test");
	issueStrike(user, "guidelines-warning", "b", "", "test");
	expect(studioStrikes(user, "UC").guidelines.penaltyState).toEndWith("_WARNING");
	expect(studioStrikes(user, "UC").guidelines.activeStrikes[0]).not.toHaveProperty("expireTime");
	issueStrike(user, "guidelines-strike", "c", "", "test");
	issueStrike(user, "copyright-strike", "d", "Gone video", "test", "gone");
	const shown = studioStrikes(user, "UC");
	expect(shown.guidelines.penaltyState).toEndWith("_STRIKE_1");
	expect(shown.summary.activeStrikesCount).toBe(1);
	expect(shown.strikes[0]!.claimIds[0]!.videoId).toBe("gone");
	expect(strikeCard(user)!.body.listCard.items).toHaveLength(2);
});

test("a copyright claim marks one video without counting as a strike", async () => {
	const { db } = await import("./db");
	const { claimsOn, strikeCard, strikesOf, retractStrike } = await import("./strikes");
	const { addStrike } = await import("./admin");
	const user = "00000000-0000-0000-0000-000000000010";
	db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, 'fox', 'x', '2026-01-01')").run(user);
	db.query("INSERT INTO videos (id, user_id, title, file_name, content_type, file_size, created_at, privacy) VALUES ('claimed', ?, 't', 'claimed.mp4', 'video/mp4', 1, '2026-01-01', 'VIDEO_PRIVACY_PUBLIC')").run(user);
	const form = (video: string) => { const data = new FormData(); data.set("kind", "copyright-claim"); data.set("reason", "music"); data.set("video", video); return data; };
	expect(await addStrike(user, form(""), "test")).toBe("bad-video");
	expect(await addStrike(user, form("claimed"), "test")).toBe("struck");
	expect(claimsOn(user, "claimed")).toHaveLength(1);
	expect(strikeCard(user)).toBeNull();
	retractStrike(strikesOf(user)[0]!.id);
	expect(claimsOn(user, "claimed")).toHaveLength(0);
});

test("a strike makes its video private until every strike on it is retracted", async () => {
	const { db } = await import("./db");
	const { issueStrike, removalOf, retractStrike, strikesOf } = await import("./strikes");
	const user = "00000000-0000-0000-0000-000000000011";
	db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, 'bat', 'x', '2026-01-01')").run(user);
	db.query("INSERT INTO videos (id, user_id, title, file_name, content_type, file_size, created_at, privacy) VALUES ('struck', ?, 't', 'struck.mp4', 'video/mp4', 1, '2026-01-01', 'VIDEO_PRIVACY_UNLISTED')").run(user);
	const privacy = () => (db.query("SELECT privacy FROM videos WHERE id = 'struck'").get() as { privacy: string }).privacy;
	issueStrike(user, "guidelines-warning", "a", "t", "test", "struck");
	expect(privacy()).toBe("VIDEO_PRIVACY_UNLISTED");
	issueStrike(user, "copyright-strike", "b", "t", "test", "struck");
	issueStrike(user, "guidelines-strike", "c", "t", "test", "struck");
	expect(privacy()).toBe("VIDEO_PRIVACY_PRIVATE");
	const [first, second] = strikesOf(user).filter((s) => s.kind.endsWith("-strike"));
	retractStrike(first!.id);
	expect(privacy()).toBe("VIDEO_PRIVACY_PRIVATE");
	retractStrike(second!.id);
	expect(removalOf(user, "struck")).toBeUndefined();
	expect(privacy()).toBe("VIDEO_PRIVACY_UNLISTED");
});

test("a claim blocks its countries for others, and an appeal can be made once", async () => {
	const { db } = await import("./db");
	const { appeal, blockedFor, issueStrike, rejectAppeal, retractStrike, strikesOf } = await import("./strikes");
	const user = "00000000-0000-0000-0000-000000000012";
	db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, 'eel', 'x', '2026-01-01')").run(user);
	const video = { id: "blocked", user_id: user };
	issueStrike(user, "copyright-claim", "music", "t", "test", video.id, "de, JP, nonsense");
	const from = (headers: Record<string, string>) => new Request("http://localhost", { headers });
	expect(blockedFor(video, undefined, from({ "accept-language": "de-DE,de;q=0.9" }))).toBe(true);
	expect(blockedFor(video, undefined, from({ "accept-language": "en-US" }))).toBe(false);
	expect(blockedFor(video, undefined, from({ cookie: "PREF=tz=x&gl=JP", "accept-language": "en-US" }))).toBe(true);
	expect(blockedFor(video, user, from({ "accept-language": "de-DE" }))).toBe(false);
	const id = strikesOf(user)[0]!.id;
	expect(appeal("someone-else", id, "x")).toBe(false);
	expect(appeal(user, id, "mine")).toBe(true);
	expect(appeal(user, id, "again")).toBe(false);
	expect(rejectAppeal(id)!.appeal_status).toBe("rejected");
	retractStrike(id);
	expect(blockedFor(video, undefined, from({ "accept-language": "de-DE" }))).toBe(false);
});

test("Insights shows the owner's views, filters by video, and rewires the period buttons", async () => {
	const { db } = await import("./db");
	const { addView } = await import("./social");
	const { insightsBrowse, insightsResolve } = await import("./insights");
	for (const id of ["a1", "a2"]) db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', '2026-01-01')").run(id, `stats-${id}`);
	for (const clip of ["stats-one", "stats-two"]) db.query("INSERT INTO videos (id, user_id, title, file_name, content_type, file_size, created_at) VALUES (?, 'a1', ?, ?, 'video/mp4', 1, '2026-01-01')").run(clip, clip, `${clip}.mp4`);
	addView("stats-one");
	addView("stats-one");
	addView("stats-two");
	const views = (userId: string, params?: string) => {
		const page = insightsBrowse(userId, "UCtest", { browseId: "FEanalytics_hub_channel_overview", params })!;
		return JSON.stringify(page).match(/"headline":\{"content":"Views"\}.*?"simpleMetricViewModel":\{"value":\{"content":"(\d+)"/)![1];
	};
	expect([views("a1"), views("a1", "video:stats-two"), views("a2"), views("a2", "video:stats-two")]).toEqual(["3", "1", "0", "0"]);
	const week = JSON.stringify(insightsBrowse("a1", "UCtest", { continuation: "meow:overview:7:" }));
	expect(week).toContain("RELOAD_CONTINUATION_SLOT_BODY");
	expect(week).toContain("meow:overview:28:");
	expect(insightsBrowse("a1", "UCtest", { continuation: "meow:overview:12:" })).toBeUndefined();
	expect(insightsResolve("http://x/video/stats-two/analytics/hub_overview")?.endpoint.browseEndpoint.params).toBe("video:stats-two");
});

test("watch time is capped per report, Advanced mode totals it, and Research skips your own videos", async () => {
	const { db } = await import("./db");
	const { addImpression, addWatch } = await import("./metrics");
	const { analyticsJoin } = await import("./explore");
	const { findOutliers } = await import("./research");
	for (const id of ["w1", "w2"]) {
		db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', '2026-01-01')").run(id, `watch-${id}`);
		db.query("INSERT INTO videos (id, user_id, title, file_name, content_type, file_size, created_at, views) VALUES (?, ?, 'outlier probe', ?, 'video/mp4', 1, '2026-01-01', 3)").run(`watch-${id}`, id, `watch-${id}.mp4`);
	}
	addImpression("watch-w1");
	addWatch("watch-w1", "w2", 10_000);
	addWatch("watch-w1", "w2", 9_999_999);
	addWatch("watch-w1", "w2", -5);
	const [result] = analyticsJoin("w1", [{ key: "t", value: { query: { metrics: [{ type: "EXTERNAL_WATCH_TIME", includeTotal: true }, { type: "VIDEO_THUMBNAIL_IMPRESSIONS" }] } } }], () => undefined).results;
	const [watch, impressions] = result.value.resultTable.metricColumns;
	expect([watch.milliseconds, impressions.counts]).toEqual([{ values: [40_000], total: 40_000 }, { values: [1] }]);
	expect(findOutliers("w1", { type: "videos", feed: "outliers", search: "outlier probe" }).map((row) => row.id)).toEqual(["watch-w2"]);
});

test("views are broken down by what was shared, and only an admin action makes a Partner", async () => {
	const { db } = await import("./db");
	const { audienceOf, countVisit, countWatched, sourceOf } = await import("./audience");
	const { moderate } = await import("./admin");
	const at = "http://localhost:3000/youtubei/v1/next";
	expect(sourceOf("http://localhost:3000/results?search_query=a", at, "x")).toBe("YT_SEARCH");
	expect(sourceOf("http://elsewhere.example/", at, "x")).toBe("EXT_URL");
	db.query("UPDATE users SET birth_year = ?, gender = 'MALE', country = '' WHERE id = 'w2'").run(new Date().getFullYear() - 30);
	const request = new Request(at, { headers: { "user-agent": "iPhone Mobile", "accept-language": "de-DE,de", referer: "http://localhost:3000/" } });
	const viewer = { id: "w2" } as any;
	countVisit("watch-w1", request, viewer);
	countWatched("watch-w1", request, viewer, 5_000);
	countWatched("watch-w1", request, viewer, -1);
	expect(audienceOf("w1")).toMatchObject([{ video: "watch-w1", device: "MOBILE", source: "SUBSCRIBER", country: "DE", age: "AGE_25_34", gender: "MALE", views: 1, watchMs: 5_000 }]);
	const partner = () => (db.query("SELECT partner FROM users WHERE id = 'w1'").get() as { partner: number }).partner;
	await moderate("partner", "w1", "test");
	expect(partner()).toBe(1);
	await moderate("unpartner", "w1", "test");
	expect(partner()).toBe(0);
});

test("only the video's owner can pin or hide, a hidden user still sees their comment, and only Partners earn", async () => {
	const { db } = await import("./db");
	const social = await import("./social");
	const [owner, commenter] = ["w1", "w2"];
	const comment = social.addComment("watch-w1", commenter, "first")!;
	expect(social.ownerAction(comment.id, commenter, "pin")).toBe(false);
	expect(social.ownerAction(comment.id, owner, "pin")).toBe(true);
	expect(social.commentsOn("watch-w1", "new")[0].pinned).toBe(1);
	expect(social.ownerAction(comment.id, owner, "hide")).toBe(true);
	expect([social.commentCount("watch-w1", owner), social.commentCount("watch-w1", commenter)]).toEqual([0, 1]);
	social.unhideUser(owner, commenter);
	expect(social.commentsOn("watch-w1", "top", owner).length).toBe(1);
	social.payView(owner, commenter);
	expect(social.wallet(owner).coins).toBe(0);
	db.query("UPDATE users SET partner = 1 WHERE id = ?").run(owner);
	social.payView(owner, commenter);
	social.payView(owner, owner);
	expect(social.wallet(owner).coins).toBe(1);
});

test("taken-down videos say why, and a legal complaint blocks only its countries", async () => {
	const { db } = await import("./db");
	const { youtubeRoute } = await import("./youtube-client");
	const { issueStrike } = await import("./strikes");
	const { moderate } = await import("./admin");
	const reason = async (videoId: string, language = "en-US") => {
		const request = new Request("http://localhost:3000/youtubei/v1/player", { method: "POST", headers: { "accept-language": language }, body: JSON.stringify({ videoId }) });
		const { playabilityStatus } = await (await youtubeRoute(request, async () => new Response()))!.json() as any;
		return [playabilityStatus.status, playabilityStatus.errorScreen?.playerErrorMessageRenderer.subreason?.simpleText ?? playabilityStatus.reason];
	};
	issueStrike("w2", "legal-block", "court order", "outlier probe", "test", "watch-w2", "DE");
	expect((await reason("watch-w2", "de-DE"))[1]).toContain("legal complaint from the government");
	expect((await reason("watch-w2"))[0]).toBe("OK");
	issueStrike("w2", "guidelines-strike", "rules", "outlier probe", "test", "watch-w2");
	expect((await reason("watch-w2"))[1]).toContain("Terms of Service");
	await moderate("remove-video", "watch-w1", "test");
	expect((await reason("watch-w1"))[1]).toContain("Terms of Service");
	expect((await reason("never-existed"))[1]).toBe("Video unavailable");
});

test("the details page's settings are stored as Studio reads them, and they change the watch page", async () => {
	const { db } = await import("./db");
	const { youtubeRoute } = await import("./youtube-client");
	const { saveSettings, videoSettings, commentsOff } = await import("./video-settings");
	db.query("INSERT INTO videos (id, user_id, title, file_name, content_type, file_size, created_at, privacy) VALUES ('setvideo001', 'w1', 'plain', 'a.mp4', 'video/mp4', 1, '2026-01-01', 'VIDEO_PRIVACY_PUBLIC')").run();
	saveSettings("setvideo001", { racy: { newRacy: "MDE_RACY_TYPE_RESTRICTED" }, category: { newCategoryId: 23 }, tags: { newTags: ["cats", 4] } });
	saveSettings("setvideo001", { commentOptions: { newCommentEnabledState: "MDE_COMMENT_ENABLED_STATE_OFF" }, madeForKids: { newMfk: "<script>" } });
	expect(videoSettings("setvideo001")).toMatchObject({ ageRestriction: "VIDEO_AGE_RESTRICTION_SELF", category: "CREATOR_VIDEO_CATEGORY_COMEDY", tags: [{ value: "cats" }], mfkSettings: { effectiveMfk: "VIDEO_MADE_FOR_KIDS_UNKNOWN" } });
	expect(commentsOff(videoSettings("setvideo001"))).toBe(true);
	const request = new Request("http://localhost:3000/youtubei/v1/player", { method: "POST", body: JSON.stringify({ videoId: "setvideo001" }) });
	expect((await (await youtubeRoute(request, async () => new Response()))!.json() as any).playabilityStatus.status).toBe("LOGIN_REQUIRED");
});

test("posts take comments and reports, only the author and channel owner delete them, and likes count once", async () => {
	const { db } = await import("./db");
	const posts = await import("./posts");
	const social = await import("./social");
	const { studioMentions, studioViewerPosts } = await import("./studio-comments");
	db.query("INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES ('wp', 'poster', 'x', '2026-01-01'), ('w4', 'bystander', 'x', '2026-01-01')").run();
	const owner = (db.query("SELECT username FROM users WHERE id = 'w1'").get() as { username: string }).username;
	expect(posts.addPost("w1", "   ")).toBeDefined();
	expect(posts.addPost("wp", `hi @${owner}.`, { id: "post-1", channelId: "w1" })).toBeUndefined();
	// A longer handle that merely starts the same is someone else.
	expect(posts.addPost("wp", `hi @${owner}.fan`, { id: "post-2", channelId: "w1" })).toBeUndefined();
	posts.ratePost("post-1", "w1", 1);
	posts.ratePost("post-1", "w1", 1);
	expect(posts.postById("post-1", "w1")).toMatchObject({ likes: 1, liked: 1 });
	expect(studioViewerPosts("w1").posts.map((p) => p.postId).sort()).toEqual(["post-1", "post-2"]);
	expect(studioMentions("w1", "http://x").mentions.map((m) => [m.mentionId, m.mentionType])).toEqual([["post-1", "MENTION_TYPE_POST"]]);
	const comment = social.addComment("post-1", "w4", "under a post")!;
	expect(social.ownerAction(comment.id, "wp", "heart")).toBe(false);
	expect(social.ownerAction(comment.id, "w1", "heart")).toBe(true);
	expect(social.report("w4", "post-1", "", social.REPORT_REASONS[0]!)).toBe(true);
	expect(posts.deletePost("post-1", "w4")).toBe(false);
	expect(posts.deletePost("post-1", "w1")).toBe(true);
	expect(social.commentById(comment.id)).toBeNull();
	expect(db.query("SELECT author, title FROM report_history WHERE video_id = 'post-1'").all()).toHaveLength(1);
	expect(posts.deletePost("post-2", "wp")).toBe(true);
});

test("deleting a video still takes its comments with it", async () => {
	const { db } = await import("./db");
	const social = await import("./social");
	db.query("INSERT INTO videos (id, user_id, title, file_name, content_type, file_size, created_at) VALUES ('gonevideo01', 'w1', 't', 'gone.mp4', 'video/mp4', 1, '2026-01-01')").run();
	const comment = social.addComment("gonevideo01", "w2", "bye")!;
	social.likeComment(comment.id, "w1", true);
	db.query("DELETE FROM videos WHERE id = 'gonevideo01'").run();
	expect(social.commentById(comment.id)).toBeNull();
});

test("polls count one vote each, pictures must be the poster's own, and scheduled or archived posts stay private", async () => {
	const posts = await import("./posts");
	expect(posts.addPost("w1", "", { options: [{ text: "only one" }] })).toBeDefined();
	expect(posts.addPost("w1", "", { images: ["../../x"] })).toBeDefined();
	expect(posts.addPost("w1", "q", { options: [{ text: "a" }, { text: "b" }], correct: [] })).toBeDefined();
	expect(posts.addPost("w1", "pick", { id: "poll-1", options: [{ text: "a" }, { text: "b" }] })).toBeUndefined();
	posts.votePost("poll-1", "w4", 0);
	posts.votePost("poll-1", "w4", 1);
	posts.votePost("poll-1", "w4", 7);
	expect(posts.votes("poll-1", 2)).toEqual([0, 1]);
	expect(posts.addPost("w1", "quiz", { id: "quiz-1", options: [{ text: "a" }, { text: "b" }], correct: [1] })).toBeUndefined();
	posts.votePost("quiz-1", "w4", 0);
	posts.votePost("quiz-1", "w4", 1);
	expect(posts.votes("quiz-1", 2)).toEqual([1, 0]);
	posts.ratePost("poll-1", "w4", -1);
	expect(posts.postById("poll-1", "w4")).toMatchObject({ likes: 0, liked: -1, voted: 1 });
	expect(posts.addPost("w1", "later", { id: "later-1", publishAt: Date.now() + 3_600_000 })).toBeUndefined();
	expect(posts.postById("later-1", "w4")).toBeNull();
	expect(posts.postsOn("w1", "w1", "scheduled").map((p) => p.id)).toEqual(["later-1"]);
	expect(posts.archivePost("poll-1", "w4", true)).toBe(false);
	expect(posts.archivePost("poll-1", "w1", true)).toBe(true);
	expect(posts.postById("poll-1", "w4")).toBeNull();
	expect(posts.postsOn("w1", "w4").map((p) => p.id)).toEqual(["quiz-1"]);
	for (const id of ["poll-1", "quiz-1", "later-1"]) posts.deletePost(id, "w1");
});

test("the video picker lists your own public videos, and finds others by name or link", async () => {
	const { db } = await import("./db");
	const { pickerVideos } = await import("./youtube-client");
	const add = db.query("INSERT INTO videos (id, user_id, title, file_name, content_type, file_size, created_at, privacy) VALUES (?, ?, 'pickme', ?, 'video/mp4', 1, '2026-01-01', ?)");
	add.run("pickpublic1", "w1", "p1.mp4", "VIDEO_PRIVACY_PUBLIC");
	add.run("pickprivate", "w1", "p2.mp4", "VIDEO_PRIVACY_PRIVATE");
	const found = (user: string, query: string) => pickerVideos(user, query).map((v) => v.videoId).filter((id) => id.startsWith("pick"));
	expect(found("w1", "")).toEqual(["pickpublic1"]);
	expect(found("a1", "")).toEqual([]);
	expect(found("a1", "PickMe")).toEqual(["pickpublic1"]);
	expect(found("a1", "http://localhost:3000/watch?v=pickpublic1")).toEqual(["pickpublic1"]);
	expect(found("a1", "pickprivate")).toEqual([]);
});

test("a card's hover tint comes from the vivid parts of its thumbnail", async () => {
	const { vivid } = await import("./youtube-client");
	expect(vivid(new Uint8Array([200, 40, 40, 200, 40, 40]))).toBe(0xc82828);
	// One red pixel outweighs one black one.
	expect(vivid(new Uint8Array([255, 0, 0, 0, 0, 0]))).toBeGreaterThan(0xf00000);
});

test("a queue takes only videos the viewer can watch, and needs no account", async () => {
	const { queueChange } = await import("./youtube-client");
	const made = queueChange({ params: "CAQ%3D", videoIds: ["pickpublic1", "pickprivate"] }, undefined)!;
	expect(made.playlistId).toStartWith("TLPQ");
	expect(queueChange({ playlistId: made.playlistId, actions: [{ action: "ACTION_ADD_VIDEO", addedVideoId: "pickprivate" }] }, undefined)).toEqual(made);
	expect(queueChange({ playlistId: "PL-saved", actions: [] }, undefined)).toBeUndefined();
});

test("the live subscriber card counts subscribers by day and echoes its config", async () => {
	const { db } = await import("./db");
	const { analyticsJoin } = await import("./explore");
	const channel = "00000000-0000-0000-0000-000000000030";
	db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, 'star', 'x', '2026-01-01')").run(channel);
	const now = Date.parse("2026-03-10T12:00:00Z");
	for (const [n, at] of [[1, ""], [2, "2026-03-09T12:00:00Z"], [3, "2026-03-10T11:00:00Z"]] as const) {
		const id = `00000000-0000-0000-0000-00000000003${n}`;
		db.query("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', '2026-01-01')").run(id, `fan${n}`);
		db.query("INSERT INTO subscriptions (user_id, channel_user_id, created_at) VALUES (?, ?, ?)").run(id, channel, at);
	}
	const config = { cumulativeSubscribersCardConfig: { returnTableData: true } };
	const node = { key: "k", value: { getCards: { screenConfig: { timePeriod: { timePeriodType: "ANALYTICS_TIME_PERIOD_TYPE_WEEK" } }, cardConfigs: [config] } } };
	const card = (analyticsJoin(channel, [node], () => undefined, now).results[0].value as any).getCards.cards[0];
	expect(card.config).toEqual(config);
	expect(card.cumulativeSubscribersCardData.lifetimeTotal).toBe("3");
	expect(card.cumulativeSubscribersCardData.tableData.metricColumns[0].counts.values).toEqual([1, 1, 1, 1, 1, 2, 3]);
});

test("the source link takes only web addresses and falls back to the project's", async () => {
	const { DEFAULT_SOURCE_URL, setSourceUrl, sourceUrl } = await import("./settings");
	expect(setSourceUrl("javascript:alert(1)")).toBe(false);
	expect(setSourceUrl("https://example.com/fork")).toBe(true);
	expect(sourceUrl()).toBe("https://example.com/fork");
	expect(setSourceUrl("")).toBe(true);
	expect(sourceUrl()).toBe(DEFAULT_SOURCE_URL);
});
