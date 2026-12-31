import { db } from "./db";

// What MeowTube records per video and day, shared by Studio's Insights and Advanced mode.

export const DAY = 86_400_000;
export type Fact = { video: string; day: string; views: number; watchMs: number; impressions: number; viewers: string[]; subscribers: number };

// The calendar date where the server is, which is what Studio in the same place calls today.
export const today = (now = Date.now()) => new Date(now - new Date(now).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

export function addImpression(videoId: string, viewer = "") {
	db.query("INSERT INTO engagement VALUES (?, ?, ?, 0, 1) ON CONFLICT (video_id, day, viewer) DO UPDATE SET impressions = engagement.impressions + 1").run(videoId, today(), viewer);
}

// shortcut: the player reports its own watch time, so a script could inflate it; verify server-side if money ever depends on it.
export function addWatch(videoId: string, viewer: string, ms: number) {
	if (!Number.isFinite(ms) || ms <= 0) return;
	db.query("INSERT INTO engagement VALUES (?1, ?2, ?3, ?4, 0) ON CONFLICT (video_id, day, viewer) DO UPDATE SET watch_ms = engagement.watch_ms + ?4").run(videoId, today(), viewer, Math.round(Math.min(ms, 30_000)));
}

// Every (video, day) with anything recorded for this owner, plus subscriber rows (video "").
export function facts(userId: string): Fact[] {
	const rows = new Map<string, Fact>();
	const at = (video: string, day: string) => {
		const key = `${video}|${day}`;
		let fact = rows.get(key);
		if (!fact) rows.set(key, (fact = { video, day, views: 0, watchMs: 0, impressions: 0, viewers: [], subscribers: 0 }));
		return fact;
	};
	for (const row of db.query("SELECT video_id, day, view_days.views AS n FROM view_days JOIN videos ON videos.id = video_id WHERE videos.user_id = ?").all(userId) as { video_id: string; day: string; n: number }[])
		at(row.video_id, row.day).views += row.n;
	for (const row of db.query("SELECT video_id, day, viewer, watch_ms, impressions FROM engagement JOIN videos ON videos.id = video_id WHERE videos.user_id = ?").all(userId) as { video_id: string; day: string; viewer: string; watch_ms: number; impressions: number }[]) {
		const fact = at(row.video_id, row.day);
		fact.watchMs += row.watch_ms;
		fact.impressions += row.impressions;
		if (row.watch_ms > 0) fact.viewers.push(row.viewer);
	}
	for (const row of db.query("SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM subscriptions WHERE channel_user_id = ? GROUP BY day").all(userId) as { day: string; n: number }[])
		at("", row.day).subscribers += row.n;
	return [...rows.values()];
}

export function total(rows: Fact[]) {
	const sum = (pick: (fact: Fact) => number) => rows.reduce((n, fact) => n + pick(fact), 0);
	const views = sum((f) => f.views);
	const impressions = sum((f) => f.impressions);
	const watchMs = sum((f) => f.watchMs);
	return {
		views,
		impressions,
		watchMs,
		subscribers: sum((f) => f.subscribers),
		viewers: new Set(rows.flatMap((f) => f.viewers)).size,
		clickRate: impressions ? Math.min(100, (views / impressions) * 100) : 0,
		averageMs: views ? watchMs / views : 0,
	};
}
