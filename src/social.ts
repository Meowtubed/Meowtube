// Views, likes, comments and subscriptions.
import { today } from "./metrics";
import { hasBlockedWord, settings } from "./settings";
import { db } from "./db";

export type Rating = "LIKE" | "DISLIKE" | "INDIFFERENT";
export type Comment = { id: string; user_id: string; body: string; created_at: string; parent_id: string | null; hearted?: number; pinned?: number };

const count = (sql: string, ...args: (string | number)[]) => (db.query(sql).get(...args) as { n: number }).n;

// shortcut: every page load counts as a view; dedupe per viewer if the numbers need to mean something.
export const addView = (videoId: string) => {
	db.query("UPDATE videos SET views = views + 1 WHERE id = ?").run(videoId);
	db.query("INSERT INTO view_days VALUES (?, ?, 1) ON CONFLICT (video_id, day) DO UPDATE SET views = view_days.views + 1").run(videoId, today());
	db.query("INSERT INTO view_hours VALUES (?, ?, 1) ON CONFLICT (video_id, hour) DO UPDATE SET views = view_hours.views + 1").run(videoId, Math.floor(Date.now() / 3_600_000) * 3_600_000);
};

export const likeCount = (videoId: string, exceptUser = "") => count("SELECT count(*) AS n FROM ratings WHERE video_id = ? AND value = 1 AND user_id != ?", videoId, exceptUser);

export function rating(videoId: string, userId: string): Rating {
	const row = db.query("SELECT value FROM ratings WHERE video_id = ? AND user_id = ?").get(videoId, userId) as { value: number } | null;
	return !row ? "INDIFFERENT" : row.value === 1 ? "LIKE" : "DISLIKE";
}

export function rate(videoId: string, userId: string, value: Rating): void {
	if (value === "INDIFFERENT") db.query("DELETE FROM ratings WHERE video_id = ? AND user_id = ?").run(videoId, userId);
	else db.query("INSERT INTO ratings (video_id, user_id, value) VALUES (?, ?, ?) ON CONFLICT (video_id, user_id) DO UPDATE SET value = excluded.value").run(videoId, userId, value === "LIKE" ? 1 : -1);
}

export const subscriberCount = (channelUserId: string) => count("SELECT count(*) AS n FROM subscriptions WHERE channel_user_id = ?", channelUserId);
export const isSubscribed = (userId: string, channelUserId: string) => count("SELECT count(*) AS n FROM subscriptions WHERE user_id = ? AND channel_user_id = ?", userId, channelUserId) > 0;
export const subscriptionsOf = (userId: string) => (db.query("SELECT channel_user_id AS id FROM subscriptions WHERE user_id = ?").all(userId) as { id: string }[]).map((row) => row.id);

export function setSubscribed(userId: string, channelUserId: string, subscribed: boolean): void {
	if (userId === channelUserId) return;
	db.query(subscribed ? "INSERT OR IGNORE INTO subscriptions (user_id, channel_user_id, created_at) VALUES (?1, ?2, ?3)" : "DELETE FROM subscriptions WHERE user_id = ?1 AND channel_user_id = ?2").run(...(subscribed ? [userId, channelUserId, new Date().toISOString()] : [userId, channelUserId]));
}

export type CommentSort = "top" | "new";
// Takes the viewer's id: someone hidden from a channel still sees their own comments there.
const VISIBLE = "user_id NOT IN (SELECT id FROM users WHERE banned = 1) AND NOT EXISTS (SELECT 1 FROM hidden_users h JOIN targets v ON v.user_id = h.channel_user_id WHERE v.id = comments.video_id AND h.user_id = comments.user_id AND h.user_id != ?)";
const COMMENT = "SELECT id, user_id, body, created_at, parent_id, hearted, pinned FROM comments";
export const commentCount = (videoId: string, viewer = "") => count(`SELECT count(*) AS n FROM comments WHERE video_id = ? AND ${VISIBLE}`, videoId, viewer);

export function commentsOn(videoId: string, sort: CommentSort, viewer = ""): Comment[] {
	const order = sort === "top" ? "(SELECT count(*) FROM comment_likes WHERE comment_id = comments.id) DESC, " : "";
	return db.query(`${COMMENT} WHERE video_id = ? AND parent_id IS NULL AND ${VISIBLE} ORDER BY pinned DESC, ${order}created_at DESC, rowid DESC LIMIT 500`).all(videoId, viewer) as Comment[];
}

export const repliesTo = (commentId: string, viewer = "") => db.query(`${COMMENT} WHERE parent_id = ? AND ${VISIBLE} ORDER BY created_at, rowid LIMIT 500`).all(commentId, viewer) as Comment[];
export const replyCount = (commentId: string, viewer = "") => count(`SELECT count(*) AS n FROM comments WHERE parent_id = ? AND ${VISIBLE}`, commentId, viewer);

// What only the video's owner may do to a comment under it.
export function ownerAction(commentId: string, ownerId: string, verb: "heart" | "unheart" | "pin" | "unpin" | "hide"): boolean {
	const found = db.query("SELECT c.user_id, c.video_id, c.parent_id FROM comments c JOIN targets v ON v.id = c.video_id WHERE c.id = ? AND v.user_id = ?").get(commentId, ownerId) as { user_id: string; video_id: string; parent_id: string | null } | null;
	if (!found || (verb === "pin" && found.parent_id) || (verb === "hide" && found.user_id === ownerId)) return false;
	if (verb === "hide") db.query("INSERT OR IGNORE INTO hidden_users VALUES (?, ?)").run(ownerId, found.user_id);
	else if (verb === "heart" || verb === "unheart") db.query("UPDATE comments SET hearted = ? WHERE id = ?").run(verb === "heart" ? 1 : 0, commentId);
	else {
		// One pinned comment per video.
		db.query("UPDATE comments SET pinned = 0 WHERE video_id = ?").run(found.video_id);
		if (verb === "pin") db.query("UPDATE comments SET pinned = 1 WHERE id = ?").run(commentId);
	}
	return true;
}

export const hiddenUsers = (channelUserId: string) => db.query("SELECT u.id, u.username FROM hidden_users h JOIN users u ON u.id = h.user_id WHERE h.channel_user_id = ? ORDER BY u.username").all(channelUserId) as { id: string; username: string }[];
export const unhideUser = (channelUserId: string, userId: string) => db.query("DELETE FROM hidden_users WHERE channel_user_id = ? AND user_id = ?").run(channelUserId, userId);

// Play money: a view by someone else on a Partner's video pays one MeowCoin. It cannot be bought, sent, spent or cashed out.
export const payView = (ownerId: string, viewerId: string) => settings().coins && db.query("UPDATE users SET coins = coins + 1 WHERE id = ? AND partner = 1 AND id != ?").run(ownerId, viewerId);
export const wallet = (userId: string) => db.query("SELECT coins, partner FROM users WHERE id = ?").get(userId) as { coins: number; partner: number };
export const commentById = (commentId: string) => db.query(`${COMMENT.replace("parent_id", "parent_id, video_id")} WHERE id = ?`).get(commentId) as (Comment & { video_id: string }) | null;

export function addComment(videoId: string, userId: string, text: unknown, parentId: string | null = null): Comment | null {
	const body = typeof text === "string" ? text.trim() : "";
	if (!body || body.length > 10_000 || !settings().comments || hasBlockedWord(body)) return null;
	const comment = { id: crypto.randomUUID(), user_id: userId, body, created_at: new Date().toISOString(), parent_id: parentId };
	db.query("INSERT INTO comments (id, video_id, user_id, body, created_at, parent_id) VALUES (?, ?, ?, ?, ?, ?)").run(comment.id, videoId, userId, body, comment.created_at, parentId);
	return comment;
}

export const commentLikes = (commentId: string, exceptUser = "") => count("SELECT count(*) AS n FROM comment_likes WHERE comment_id = ? AND user_id != ?", commentId, exceptUser);
export const likedComment = (commentId: string, userId: string) => count("SELECT count(*) AS n FROM comment_likes WHERE comment_id = ? AND user_id = ?", commentId, userId) > 0;

export function likeComment(commentId: string, userId: string, liked: boolean): void {
	db.query(liked ? "INSERT OR IGNORE INTO comment_likes (comment_id, user_id) VALUES (?, ?)" : "DELETE FROM comment_likes WHERE comment_id = ? AND user_id = ?").run(commentId, userId);
}

// The comment's author and the video's owner may remove it; its replies go with it.
export function deleteComment(commentId: string, userId: string): boolean {
	const allowed = db.query("SELECT 1 FROM comments c JOIN targets v ON v.id = c.video_id WHERE c.id = ?1 AND (c.user_id = ?2 OR v.user_id = ?2)").get(commentId, userId);
	const by = allowed && (db.query("SELECT username FROM users WHERE id = ?").get(userId) as { username: string }).username;
	if (by) removeComment(commentId, by, "Comment deleted by its author or the video owner");
	return Boolean(allowed);
}

// Moves open reports into history. Call it before removing what they are about. `where` is our own SQL over r, v and c.
export function closeReports(where: string, args: string[], outcome: "actioned" | "dismissed", action: string, by: string) {
	db.query(`INSERT INTO report_history (id, outcome, action, reason, reporter, author, video_id, title, body, reported_at, handled_by, handled_at)
		SELECT r.id, ?, ?, r.reason, reporter.username, author.username, r.video_id, v.title, c.body, r.created_at, ?, ?
		FROM reports r JOIN users reporter ON reporter.id = r.reporter_id JOIN targets v ON v.id = r.video_id
		LEFT JOIN comments c ON c.id = r.comment_id JOIN users author ON author.id = coalesce(c.user_id, v.author_id)
		WHERE ${where}`).run(outcome, action, by, new Date().toISOString(), ...args);
	db.query("DELETE FROM reports WHERE id IN (SELECT id FROM report_history)").run();
}

export function removeComment(commentId: string, by: string, action: string) {
	closeReports("c.id = ? OR c.parent_id = ?", [commentId, commentId], "actioned", action, by);
	db.query("DELETE FROM comments WHERE id = ?1 OR parent_id = ?1").run(commentId);
}

export const REPORT_REASONS = ["Sexual content", "Violent or repulsive content", "Hateful or abusive content", "Harassment or bullying", "Harmful or dangerous acts", "Spam or misleading", "Something else"];

export function report(userId: string, videoId: string, commentId: string, reason: string) {
	if (!REPORT_REASONS.includes(reason)) return false;
	db.query("INSERT INTO reports (id, reporter_id, video_id, comment_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (reporter_id, video_id, comment_id) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at")
		.run(crypto.randomUUID(), userId, videoId, commentId, reason, new Date().toISOString());
	return true;
}

export const hiddenFrom = (userId: string) => new Set((db.query("SELECT video_id AS id FROM not_interested WHERE user_id = ?").all(userId) as { id: string }[]).map((row) => row.id));
export const setNotInterested = (userId: string, videoId: string, hidden: boolean) =>
	db.query(hidden ? "INSERT OR IGNORE INTO not_interested (user_id, video_id) VALUES (?, ?)" : "DELETE FROM not_interested WHERE user_id = ? AND video_id = ?").run(userId, videoId);

export type Playlist = { id: string; user_id: string; title: string };
export const watchLaterId = (userId: string) => `WL-${userId}`;

// Watch later always exists, and comes first.
export function playlistsOf(userId: string): Playlist[] {
	db.query("INSERT OR IGNORE INTO playlists (id, user_id, title, created_at) VALUES (?, ?, 'Watch later', '')").run(watchLaterId(userId), userId);
	return db.query("SELECT id, user_id, title FROM playlists WHERE user_id = ? ORDER BY created_at").all(userId) as Playlist[];
}

// Playlists are private: only their owner can read or change one.
export const playlist = (id: string, userId: string) => db.query("SELECT id, user_id, title FROM playlists WHERE id = ? AND user_id = ?").get(id, userId) as Playlist | null;

export function createPlaylist(userId: string, title: unknown): Playlist | null {
	const name = typeof title === "string" ? title.trim() : "";
	if (!name || name.length > 150) return null;
	const created = { id: `PL-${crypto.randomUUID()}`, user_id: userId, title: name };
	db.query("INSERT INTO playlists (id, user_id, title, created_at) VALUES (?, ?, ?, ?)").run(created.id, userId, name, new Date().toISOString());
	return created;
}

export const playlistVideoIds = (playlistId: string) => (db.query("SELECT video_id AS id FROM playlist_items WHERE playlist_id = ? ORDER BY added_at DESC, rowid DESC").all(playlistId) as { id: string }[]).map((row) => row.id);
export const setInPlaylist = (playlistId: string, videoId: string, included: boolean) => included
	? db.query("INSERT OR IGNORE INTO playlist_items (playlist_id, video_id, added_at) VALUES (?, ?, ?)").run(playlistId, videoId, new Date().toISOString())
	: db.query("DELETE FROM playlist_items WHERE playlist_id = ? AND video_id = ?").run(playlistId, videoId);

export type Notification = { kind: "upload" | "comment" | "reply" | "post" | "subscriber" | "strike"; actor: string; video_id: string | null; text: string; at: string };

// Worked out from what already happened, so there is nothing extra to keep in step.
export function notifications(userId: string): Notification[] {
	return db.query(`
		SELECT 'upload' AS kind, v.user_id AS actor, v.id AS video_id, v.title AS text, v.created_at AS at FROM videos v
			JOIN subscriptions s ON s.channel_user_id = v.user_id AND s.user_id = ?1
			WHERE v.draft = 0 AND v.file_size > 0 AND v.privacy = 'VIDEO_PRIVACY_PUBLIC' AND v.created_at >= s.created_at
		UNION ALL SELECT 'comment', c.user_id, c.video_id, c.body, c.created_at FROM comments c
			JOIN targets v ON v.id = c.video_id AND v.user_id = ?1 WHERE c.user_id != ?1 AND c.parent_id IS NULL
		UNION ALL SELECT 'post', user_id, id, body, created_at FROM posts WHERE channel_id = ?1 AND archived = 0 AND created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
		UNION ALL SELECT 'reply', c.user_id, c.video_id, c.body, c.created_at FROM comments c
			JOIN comments p ON p.id = c.parent_id AND p.user_id = ?1 WHERE c.user_id != ?1
		UNION ALL SELECT 'subscriber', user_id, NULL, '', created_at FROM subscriptions WHERE channel_user_id = ?1 AND created_at != ''
		UNION ALL SELECT 'strike', user_id, NULL, kind, issued_at FROM strikes WHERE user_id = ?1 AND retracted_at = ''
		ORDER BY at DESC LIMIT 30`).all(userId) as Notification[];
}

const seenAt = (userId: string) => (db.query("SELECT notifications_seen_at AS at FROM users WHERE id = ?").get(userId) as { at: string }).at;
export const unseenCount = (userId: string) => { const seen = seenAt(userId); return notifications(userId).filter((n) => n.at > seen).length; };
export const markSeen = (userId: string) => db.query("UPDATE users SET notifications_seen_at = ? WHERE id = ?").run(new Date().toISOString(), userId);
