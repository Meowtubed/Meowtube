// Community posts: a channel owner's own, and the ones viewers write on their channel.
import { existsSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { hasBlockedWord, settings } from "./settings";
import { db, mediaDirectory } from "./db";
import { closeReports } from "./social";
import { uploadBlock } from "./strikes";

export type Post = { id: string; user_id: string; channel_id: string | null; body: string; created_at: string; archived: number; extra: string; likes: number; liked: number; voted: number | null; comments: number };
export type Extra = { images?: number; options?: { text: string; image?: boolean }[]; correct?: number; explanation?: string; video?: string };
export type View = "published" | "scheduled" | "archived";

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const LIVE = `p.archived = 0 AND p.created_at <= ${NOW}`;
// ?1 is the viewer: they alone see what they scheduled, archived, or wrote while hidden. A channel's owner sees its archive too.
const SELECT = `SELECT p.*, (SELECT count(*) FROM post_likes WHERE post_id = p.id AND value = 1) AS likes,
	coalesce((SELECT value FROM post_likes WHERE post_id = p.id AND user_id = ?1), 0) AS liked,
	(SELECT choice FROM post_votes WHERE post_id = p.id AND user_id = ?1) AS voted,
	(SELECT count(*) FROM comments WHERE video_id = p.id) AS comments
	FROM posts p JOIN users u ON u.id = p.user_id
	WHERE u.banned = 0 AND NOT EXISTS (SELECT 1 FROM hidden_users h WHERE h.channel_user_id = p.channel_id AND h.user_id = p.user_id AND h.user_id != ?1)
	AND ((${LIVE}) OR p.user_id = ?1 OR (p.channel_id = ?1 AND p.created_at <= ${NOW}))`;
const VIEWS: Record<View, string> = { published: LIVE, scheduled: `p.created_at > ${NOW}`, archived: "p.archived = 1" };

export const channelOf = (post: { user_id: string; channel_id: string | null }) => post.channel_id ?? post.user_id;
export const extraOf = (post: { extra: string }) => JSON.parse(post.extra) as Extra;
export const postsOn = (channelUserId: string, viewer = "", view: View = "published") => !settings().posts ? [] : db.query(`${SELECT} AND coalesce(p.channel_id, p.user_id) = ?2 AND ${VIEWS[view]} ORDER BY p.created_at DESC, p.rowid DESC LIMIT 200`).all(viewer, channelUserId) as Post[];
export const postById = (id: string, viewer = "") => !settings().posts ? null : db.query(`${SELECT} AND p.id = ?2`).get(viewer, id) as Post | null;

// Picture n of a post, or the picture of answer n.
export const postImage = (postId: string, n: number) => n ? `post-${postId}-${n}` : `post-${postId}`;
export const optionImage = (postId: string, n: number) => `post-${postId}-o${n}`;

// A picture waits under its uploader's name until a post claims it.
// shortcut: uploads nobody posts stay on disk; sweep old ones if media/ grows.
export const uploadName = (userId: string, blobId: string) => `upload-${userId}-${blobId}`;
const uploaded = (userId: string, blobId: unknown) => typeof blobId === "string" && /^[0-9a-f-]{36}$/.test(blobId) && existsSync(join(mediaDirectory, `${uploadName(userId, blobId)}.jpg`));

export type Attachment = { images?: unknown[]; options?: { text?: unknown; image?: unknown }[]; correct?: number[]; explanation?: unknown; video?: unknown; publishAt?: number };

// Returns why not, or nothing once posted. A strike that pauses uploads pauses posts too.
export function addPost(userId: string, text: unknown, { id = crypto.randomUUID() as string, channelId = userId, images, options, correct, explanation, video, publishAt }: Attachment & { id?: string; channelId?: string } = {}): string | undefined {
	if (!settings().posts) return "Posts are turned off.";
	const blocked = uploadBlock(userId);
	if (blocked) return blocked.replace("upload", "post");
	const body = typeof text === "string" ? text.trim() : "";
	if ((!body && !images?.length && !options && !video) || body.length > 5000) return "Write a post of up to 5,000 characters.";
	if (!db.query("SELECT 1 FROM users WHERE id = ? AND banned = 0").get(channelId)) return "That channel doesn't exist.";
	if (db.query("SELECT 1 FROM hidden_users WHERE channel_user_id = ? AND user_id = ?").get(channelId, userId)) return "You can't post on this channel.";

	const extra: Extra = {};
	const files: [blob: string, name: string][] = [];
	if (images?.length) {
		if (images.length > 5 || !images.every((blob) => uploaded(userId, blob))) return "Add up to 5 pictures.";
		extra.images = images.length;
		images.forEach((blob, n) => files.push([blob as string, postImage(id, n)]));
	} else if (options) {
		const most = correct ? 4 : 5;
		const words = options.map((o) => (typeof o.text === "string" ? o.text.trim() : ""));
		if (options.length < 2 || options.length > most || words.some((w) => !w || w.length > 65)) return `Give 2 to ${most} answers of up to 65 characters.`;
		if (options.some((o) => o.image !== undefined && !uploaded(userId, o.image))) return "A picture didn't upload. Add it again.";
		if (correct && (correct.length !== 1 || !words[correct[0]!])) return "Mark one answer as correct.";
		extra.options = words.map((w, n) => ({ text: w, ...(options[n]!.image !== undefined ? { image: true } : {}) }));
		options.forEach((o, n) => o.image !== undefined && files.push([o.image as string, optionImage(id, n)]));
		if (correct) Object.assign(extra, { correct: correct[0], explanation: typeof explanation === "string" ? explanation.trim().slice(0, 400) : "" });
	} else if (video) {
		if (!db.query("SELECT 1 FROM videos WHERE id = ? AND file_size > 0 AND draft = 0 AND privacy != 'VIDEO_PRIVACY_PRIVATE'").get(String(video))) return "That video isn't available to share.";
		extra.video = String(video);
	}
	if (hasBlockedWord(body, explanation, ...(options?.map((o) => o.text) ?? []))) return "That post has a blocked word.";
	const now = Date.now();
	if (publishAt !== undefined && !(publishAt > now && publishAt < now + 366 * 86_400_000)) return "Pick a time in the next year.";

	for (const [blob, name] of files) renameSync(join(mediaDirectory, `${uploadName(userId, blob)}.jpg`), join(mediaDirectory, `${name}.jpg`));
	db.query("INSERT INTO posts (id, user_id, channel_id, body, created_at, extra) VALUES (?, ?, ?, ?, ?, ?)").run(id, userId, channelId === userId ? null : channelId, body, new Date(publishAt ?? now).toISOString(), JSON.stringify(extra));
}

// 1 likes, -1 dislikes, 0 takes either back.
export const ratePost = (postId: string, userId: string, value: 1 | -1 | 0) => value
	? db.query("INSERT INTO post_likes (post_id, user_id, value) SELECT id, ?, ? FROM posts WHERE id = ? ON CONFLICT (post_id, user_id) DO UPDATE SET value = excluded.value").run(userId, value, postId)
	: db.query("DELETE FROM post_likes WHERE post_id = ? AND user_id = ?").run(postId, userId);

// choice null takes a poll vote back. A quiz is answered once.
export function votePost(postId: string, userId: string, choice: number | null) {
	const entry = db.query("SELECT extra FROM posts WHERE id = ?").get(postId) as { extra: string } | null;
	const { options, correct } = entry ? extraOf(entry) : {};
	if (!options || (choice !== null && !options[choice])) return;
	if (correct !== undefined) { if (choice !== null) db.query("INSERT OR IGNORE INTO post_votes VALUES (?, ?, ?)").run(postId, userId, choice); }
	else if (choice === null) db.query("DELETE FROM post_votes WHERE post_id = ? AND user_id = ?").run(postId, userId);
	else db.query("INSERT INTO post_votes VALUES (?, ?, ?) ON CONFLICT (post_id, user_id) DO UPDATE SET choice = excluded.choice").run(postId, userId, choice);
}

export function votes(postId: string, options: number): number[] {
	const rows = db.query("SELECT choice, count(*) AS n FROM post_votes WHERE post_id = ? GROUP BY choice").all(postId) as { choice: number; n: number }[];
	return Array.from({ length: options }, (_, i) => rows.find((row) => row.choice === i)?.n ?? 0);
}

// Takes its comments and pictures with it, and files any open reports about them.
export function removePost(postId: string, by: string, action: string) {
	closeReports("r.video_id = ?", [postId], "actioned", action, by);
	if (!db.query("DELETE FROM posts WHERE id = ?").run(postId).changes) return;
	for (const file of readdirSync(mediaDirectory)) if (file === `post-${postId}.jpg` || file.startsWith(`post-${postId}-`)) unlinkSync(join(mediaDirectory, file));
}

const nameOf = (userId: string) => (db.query("SELECT username FROM users WHERE id = ?").get(userId) as { username: string }).username;

// The author and the channel's owner may delete or archive a post.
const manages = (postId: string, userId: string) => Boolean(db.query("SELECT 1 FROM posts WHERE id = ?1 AND (user_id = ?2 OR channel_id = ?2)").get(postId, userId));

export function deletePost(postId: string, userId: string): boolean {
	const allowed = manages(postId, userId);
	if (allowed) removePost(postId, nameOf(userId), "Post deleted by its author or the channel owner");
	return allowed;
}

export function archivePost(postId: string, userId: string, archived: boolean): boolean {
	const allowed = manages(postId, userId);
	if (allowed) db.query("UPDATE posts SET archived = ? WHERE id = ?").run(Number(archived), postId);
	return allowed;
}
