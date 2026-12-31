// MeowTube's own moderation pages. YouTube ships no admin client to borrow, so this is server-rendered HTML, laid out like Xitter's panel.
import { studioOrigin } from "./origins";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { db, mediaDirectory } from "./db";
import { backUp, backupDirectory, listBackups } from "./backups";
import { DEFAULT_SOURCE_URL, save, setSourceUrl, settings, sourceUrl, type Settings } from "./settings";
import { currentUser, handleTaken } from "./local-app";
import { removePost } from "./posts";
import { closeReports, removeComment, subscriberCount } from "./social";
import { isActive, issueStrike, rejectAppeal, retractStrike, isBlock, STRIKE_KINDS, strikesOf, type Strike } from "./strikes";
import { imageUrl, localChannelId } from "./studio-client";
import { BADGES, channel } from "./youtube-client";

export const isAdmin = (userId: string) => Boolean(db.query("SELECT 1 FROM users WHERE id = ? AND is_admin = 1 AND banned = 0").get(userId));
// Admins and moderators.
export const isStaff = (userId: string) => Boolean(db.query("SELECT 1 FROM users WHERE id = ? AND (is_admin = 1 OR is_moderator = 1) AND banned = 0").get(userId));
const isModerator = (userId: string) => Boolean(db.query("SELECT 1 FROM users WHERE id = ? AND is_moderator = 1 AND is_admin = 0").get(userId));

// Moderators handle reports and what is reported. Everything else is for admins.
const MODERATOR_PAGES: string[] = ["reports", "videos", "posts", "comments"];
const MODERATOR_ACTIONS = ["dismiss", "remove-video", "remove-post", "remove-comment", "ban"];

// The instance's logo, here and on the main site. Replace the file and restart to rebrand.
export const LOGO = await Bun.file(join(import.meta.dir, "logo.svg")).text();

const escape = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function audit(actor: string, action: string, target: string) {
	db.query("INSERT INTO audit_log (actor, action, target, created_at) VALUES (?, ?, ?, ?)").run(actor, action, target, new Date().toISOString());
}

async function removeVideo(videoId: string, by: string) {
	const row = db.query("SELECT v.title, v.file_name, u.username FROM videos v JOIN users u ON u.id = v.user_id WHERE v.id = ?").get(videoId) as { title: string; file_name: string; username: string } | null;
	if (!row) return;
	closeReports("r.video_id = ?", [videoId], "actioned", "Video removed", by);
	db.query("DELETE FROM videos WHERE id = ?").run(videoId);
	db.query("INSERT OR IGNORE INTO removed_videos VALUES (?)").run(videoId);
	audit(by, "Removed video", `“${row.title}” by @${row.username}`);
	for (const name of [row.file_name, `${videoId}.jpg`, `${videoId}-vertical.jpg`]) await unlink(join(mediaDirectory, name)).catch(() => {});
}

function setBanned(userId: string, banned: boolean, by: string) {
	// Admins cannot be suspended, so nobody can lock the panel.
	const changed = db.query("UPDATE users SET banned = ?1 WHERE id = ?2 AND is_admin = 0 AND banned != ?1 RETURNING username").get(banned ? 1 : 0, userId) as { username: string } | null;
	if (!changed) return;
	if (banned) {
		db.query("DELETE FROM sessions WHERE user_id = ?").run(userId);
		closeReports("author.id = ?", [userId], "actioned", "Account suspended", by);
	}
	audit(by, banned ? "Suspended account" : "Restored account", `@${changed.username}`);
}

const userName = (userId: string) => db.query("SELECT username, is_admin, banned FROM users WHERE id = ?").get(userId) as { username: string; is_admin: number; banned: number } | null;

// Saves what changed. Returns what was wrong, and then saves nothing.
export function editProfile(userId: string, data: FormData, by: string): "saved" | "bad-name" | "bad-handle" | undefined {
	const user = userName(userId);
	if (!user) return;
	const field = (name: string) => String(data.get(name) ?? "").trim();
	const c = channel(userId);
	const email = (db.query("SELECT business_email FROM users WHERE id = ?").get(userId) as { business_email: string }).business_email;
	const next = { name: field("name"), handle: field("handle").replace(/^@/, ""), description: field("description").replaceAll("\r\n", "\n").slice(0, 1000), email: field("email").slice(0, 254), badge: field("badge") };
	if (!next.name || next.name.length > 100) return "bad-name";
	if (next.handle !== c.handle && (!/^[\w.-]{3,30}$/.test(next.handle) || handleTaken(next.handle, userId))) return "bad-handle";
	if (!Object.hasOwn(BADGES, next.badge)) next.badge = "";
	const changed = [next.name !== c.name && "name", next.handle !== c.handle && "handle", next.description !== c.description && "description", next.email !== email && "email", next.badge !== c.badge && `badge (${BADGES[next.badge]?.label ?? "none"})`].filter(Boolean);
	if (!changed.length) return "saved";
	db.query("UPDATE users SET display_name = ?, handle = ?, description = ?, business_email = ?, badge = ? WHERE id = ?")
		.run(next.name === user.username ? null : next.name, next.handle === user.username ? null : next.handle, next.description, next.email, next.badge, userId);
	audit(by, "Edited profile", `@${user.username}: ${changed.join(", ")}`);
	return "saved";
}

async function accountAction(action: string, userId: string, by: string) {
	const user = userName(userId);
	if (!user) return;
	const target = `@${user.username}`;
	if (action === "signout" && db.query("DELETE FROM sessions WHERE user_id = ?").run(userId).changes) audit(by, "Signed out everywhere", target);
	if (action === "promote" && !user.is_admin && !user.banned) {
		db.query("UPDATE users SET is_admin = 1, is_moderator = 0 WHERE id = ?").run(userId);
		audit(by, "Made admin", target);
	}
	// Nobody removes their own role, so the panel always keeps an admin.
	if (action === "demote" && user.is_admin && user.username !== by) {
		db.query("UPDATE users SET is_admin = 0 WHERE id = ?").run(userId);
		audit(by, "Removed admin", target);
	}
	if ((action === "moderator" || action === "unmoderator") && !user.is_admin && !(action === "moderator" && user.banned) && db.query("UPDATE users SET is_moderator = ?1 WHERE id = ?2 AND is_moderator != ?1").run(action === "moderator" ? 1 : 0, userId).changes) {
		audit(by, action === "moderator" ? "Made moderator" : "Removed moderator", target);
	}
	if ((action === "partner" || action === "unpartner") && db.query("UPDATE users SET partner = ?1 WHERE id = ?2 AND partner != ?1").run(action === "partner" ? 1 : 0, userId).changes) {
		audit(by, action === "partner" ? "Made Partner" : "Removed Partner", target);
	}
	if (action === "remove-avatar" || action === "remove-banner") {
		const kind = action.slice("remove-".length);
		if (await unlink(join(mediaDirectory, `${kind}-${userId}.jpg`)).then(() => true, () => false)) audit(by, kind === "avatar" ? "Removed picture" : "Removed banner", target);
	}
}

export async function addStrike(userId: string, data: FormData, by: string): Promise<"struck" | "terminated" | "bad-reason" | "bad-video" | undefined> {
	const user = userName(userId);
	const kind = String(data.get("kind"));
	// Admins can't be struck, for the same reason they can't be suspended.
	if (!user || user.is_admin || !Object.hasOwn(STRIKE_KINDS, kind)) return;
	const reason = String(data.get("reason") ?? "").trim().slice(0, 500);
	if (!reason) return "bad-reason";
	const video = db.query("SELECT id, title FROM videos WHERE id = ? AND user_id = ?").get(String(data.get("video") ?? ""), userId) as { id: string; title: string } | null;
	if ((kind === "copyright-claim" || kind === "legal-block") && !video) return "bad-video";
	const count = issueStrike(userId, kind, reason, video?.title ?? "", by, video?.id, String(data.get("countries") ?? ""));
	audit(by, `Issued ${STRIKE_KINDS[kind]}`, `@${user.username}: ${reason}`);
	if (video && data.get("remove")) await removeVideo(video.id, by);
	if (!kind.endsWith("-strike") || count < 3) return "struck";
	setBanned(userId, true, by);
	return "terminated";
}

export async function moderate(action: string, id: string, by: string) {
	if (action === "reject-appeal") {
		const strike = rejectAppeal(id);
		if (strike) audit(by, "Rejected appeal", `@${userName(strike.user_id)!.username}: ${STRIKE_KINDS[strike.kind]}, ${strike.reason}`);
	}
	if (action === "retract-strike") {
		const strike = retractStrike(id);
		if (strike) audit(by, `Retracted ${STRIKE_KINDS[strike.kind]}`, `@${userName(strike.user_id)!.username}: ${strike.reason}`);
	}
	if (action === "dismiss") {
		const row = db.query("SELECT r.reason, v.title FROM reports r JOIN targets v ON v.id = r.video_id WHERE r.id = ?").get(id) as { reason: string; title: string } | null;
		if (!row) return;
		closeReports("r.id = ?", [id], "dismissed", "Dismissed", by);
		audit(by, "Dismissed report", `${row.reason}, on “${row.title}”`);
	}
	if (action === "remove-video") await removeVideo(id, by);
	if (action === "remove-post") {
		const row = db.query("SELECT p.body, u.username FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = ?").get(id) as { body: string; username: string } | null;
		if (!row) return;
		removePost(id, by, "Post removed");
		audit(by, "Removed post", `“${row.body.slice(0, 200)}” by @${row.username}`);
	}
	if (action === "remove-comment") {
		const row = db.query("SELECT c.body, u.username FROM comments c JOIN users u ON u.id = c.user_id WHERE c.id = ?").get(id) as { body: string; username: string } | null;
		if (!row) return;
		removeComment(id, by, "Comment removed");
		audit(by, "Removed comment", `“${row.body}” by @${row.username}`);
	}
	if (action === "ban" || action === "unban") setBanned(id, action === "ban", by);
	await accountAction(action, id, by);
}

type Page = "overview" | "reports" | "appeals" | "videos" | "posts" | "comments" | "accounts" | "audit" | "settings";
const PAGES: Record<Page, { icon: string; title: string }> = {
	overview: { icon: "dashboard", title: "Overview" },
	reports: { icon: "flag", title: "Reports" },
	videos: { icon: "smart_display", title: "Videos" },
	posts: { icon: "article", title: "Posts" },
	comments: { icon: "comment", title: "Comments" },
	accounts: { icon: "group", title: "Accounts" },
	audit: { icon: "history", title: "Audit log" },
	settings: { icon: "settings", title: "Settings" },
	appeals: { icon: "gavel", title: "Appeals" },
};
const GROUPS: [string, Page[]][] = [["", ["overview"]], ["Moderation", ["reports", "appeals", "videos", "posts", "comments"]], ["People", ["accounts"]], ["System", ["audit", "settings"]]];
const TABS = ["open", "actioned", "dismissed"];
const DONE: Record<string, string> = { dismiss: "Report dismissed", "remove-video": "Video removed", "remove-comment": "Comment removed", "remove-post": "Post removed", ban: "Account suspended", unban: "Account restored", saved: "Profile saved", struck: "Issued", terminated: "Third strike: the account is now suspended", "retract-strike": "Retracted", "bad-reason": "Not issued: give a reason", settings: "Settings saved", "bad-source": "Not saved: the source link must be a web address starting with http:// or https://", "bad-video": "Not issued: a claim needs a video", invite: "Invite code made", "invite-delete": "Invite code deleted", "backup-now": "Backup made", "bad-backup": "The backup failed. The server log says why", "bad-settings": "Not saved: check the values", "bad-uploads": "Not saved: the size is 1 to 51200 MB and the length 0 to 1440 minutes", "bad-backups": "Not saved: every 0 to 720 hours, keeping 1 to 100", moderator: "Now a moderator", unmoderator: "No longer a moderator", "reject-appeal": "Appeal rejected", signout: "Signed out everywhere", promote: "Now an admin", demote: "No longer an admin", partner: "Now a YouTube Partner", unpartner: "No longer a Partner", "remove-avatar": "Picture removed", "remove-banner": "Banner removed", "bad-name": "Not saved: the name must be 1 to 100 characters", "bad-handle": "Not saved: that handle is taken, or is not 3 to 30 letters, numbers, dots, dashes or underscores" };

const icon = (name: string) => `<span class="icon" aria-hidden="true">${name}</span>`;
const when = (iso: string) => escape(new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }));
const watch = (videoId: string, label: string) => `<a href="/watch?v=${encodeURIComponent(videoId)}">${escape(label)}</a>`;
const onPage = (kind: string, id: string, label: string) => kind === "post" ? `<a href="/post/${encodeURIComponent(id)}">${escape(label || "Picture post")}</a>` : watch(id, label);
const pill = (label: string, kind: string) => `<span class="pill ${kind}">${label}</span>`;
const standing = (u: { is_admin: number; banned: number; is_moderator?: number }) => u.is_admin ? pill("admin", "staff") : u.banned ? pill("suspended", "bad") : u.is_moderator ? pill("moderator", "staff") : "";

function person(userId: string, flags = "") {
	const c = channel(userId);
	return `<div class="person"><img alt="" src="${escape(c.photo)}"><div><a href="/admin?page=accounts&id=${encodeURIComponent(userId)}"><b>${escape(c.name)}</b></a>${BADGES[c.badge] ? ` ${pill(BADGES[c.badge]!.label, "staff")}` : ""}<div class="dim small">@${escape(c.handle)} ${flags}</div></div></div>`;
}

// Destructive buttons carry the question the page asks before it sends the form.
function button(page: string, action: string, id: string, label: string, question?: string) {
	return `<form method="post" action="/admin?page=${page}"${question ? ` data-question="${escape(question)}"` : ""}><input type="hidden" name="action" value="${action}"><input type="hidden" name="id" value="${escape(id)}"><button class="btn${question ? " danger" : ""}">${label}</button></form>`;
}
const removeVideoButton = (page: string, id: string) => button(page, "remove-video", id, "Remove video", "Remove this video, its file and its comments? This cannot be undone.");
const removePostButton = (page: string, id: string) => button(page, "remove-post", id, "Remove post", "Remove this post, its picture and its comments? This cannot be undone.");
const removeCommentButton = (page: string, id: string) => button(page, "remove-comment", id, "Remove comment", "Remove this comment and its replies? This cannot be undone.");
const suspendButton = (page: string, id: string, name: string, label: string) => button(page, "ban", id, label, `Suspend ${name}? They are signed out and their videos and comments are hidden.`);

const search = (label: string) => `<div class="bar"><input type="search" id="search" placeholder="${label}" aria-label="${label}"><span class="dim small" id="count" role="status"></span></div><p class="empty" id="none" hidden>No matches.</p>`;

type PostRow = { id: string; body: string; created_at: string; user_id: string; channel_id: string | null; likes: number; comments: number; is_admin: number; banned: number };
const postRows = (where = "1 = 1", ...args: string[]) => db.query(`SELECT p.*, u.is_admin, u.banned, (SELECT count(*) FROM post_likes WHERE post_id = p.id) AS likes, (SELECT count(*) FROM comments WHERE video_id = p.id) AS comments
	FROM posts p JOIN users u ON u.id = p.user_id WHERE ${where} ORDER BY p.created_at DESC LIMIT 200`).all(...args) as PostRow[];
const postCell = (p: PostRow) => {
	const picture = imageUrl(`post-${p.id}`);
	return `<div class="video">${picture ? `<img alt="" src="${escape(picture)}">` : ""}${onPage("post", p.id, p.body.slice(0, 200))}</div>`;
};

function table(label: string, headings: string[], rows: string[][], empty: string) {
	if (!rows.length) return `<p class="empty">${empty}</p>`;
	const body = rows.map((cells) => `<tr data-row>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("");
	return `${search(label)}<div class="scroll"><table><thead><tr>${headings.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
}

const number = (sql: string) => (db.query(sql).get() as { n: number }).n;
const stats = (list: [string, number][]) => `<div class="cards">${list.map(([label, n]) => `<div class="card"><span>${label}</span><b>${n}</b></div>`).join("")}</div>`;

// Rows per day over the last two weeks. The table and column names are ours, never the request's.
function chart(title: string, source: "users" | "videos" | "comments") {
	const days = Array.from({ length: 14 }, (_, i) => new Date(Date.now() - (13 - i) * 86_400_000).toISOString().slice(0, 10));
	const found = new Map((db.query(`SELECT substr(created_at, 1, 10) AS day, count(*) AS n FROM ${source} WHERE created_at >= ? GROUP BY day`).all(days[0]) as { day: string; n: number }[]).map((r) => [r.day, r.n]));
	const max = Math.max(1, ...found.values());
	const total = [...found.values()].reduce((sum, n) => sum + n, 0);
	return `<div class="box"><h2>${title} per day, last two weeks</h2><div class="chart" role="img" aria-label="${total} ${title.toLowerCase()} in the last two weeks">${days.map((day) => `<div title="${day}: ${found.get(day) ?? 0}" style="height:${(found.get(day) ?? 0) / max * 100}%"></div>`).join("")}</div><div class="ends dim small"><span>${days[0]}</span><span>${days[13]}</span></div></div>`;
}

const list = (title: string, rows: string[], empty: string) => `<div class="box"><h2>${title}</h2>${rows.length ? rows.map((r) => `<div class="item">${r}</div>`).join("") : `<p class="dim small">${empty}</p>`}</div>`;

const WRONG: Record<string, string> = { source: "bad-source", signup: "bad-settings", uploads: "bad-uploads", backups: "bad-backups" };

// A whole number in range, or nothing.
const whole = (value: unknown, min: number, max: number) => /^\d{1,9}$/.test(String(value)) && Number(value) >= min && Number(value) <= max ? Number(value) : undefined;

// Each box on the Settings page saves only its own settings.
export async function saveSettings(data: FormData, by: string): Promise<string> {
	const section = String(data.get("section"));
	const field = (name: string) => String(data.get(name) ?? "").replaceAll("\r\n", "\n").trim();
	const bad = WRONG[section] ?? "bad-settings";
	const done = (what: string) => { audit(by, "Changed settings", what); return "settings"; };
	if (section === "source") {
		if (!setSourceUrl(field("source"))) return bad;
		return done(`Source link: ${sourceUrl()}`);
	}
	if (section === "signup") {
		const signup = field("signup");
		if (!["open", "invite", "closed"].includes(signup)) return bad;
		save({ signup });
		return done(`Sign-ups: ${signup}`);
	}
	if (section === "uploads") {
		const videoMb = whole(field("videoMb"), 1, 51200), videoMinutes = whole(field("videoMinutes"), 0, 1440);
		if (videoMb === undefined || videoMinutes === undefined) return bad;
		save({ videoMb, videoMinutes });
		return done(`Uploads: ${videoMb} MB, ${videoMinutes || "any number of"} minutes`);
	}
	if (section === "features") {
		const on = Object.fromEntries(FEATURES.map(([key]) => [key, data.has(key)])) as Pick<Settings, "shorts" | "posts" | "comments" | "coins">;
		save(on);
		return done(`Features: ${FEATURES.map(([key, label]) => `${label} ${on[key] ? "on" : "off"}`).join(", ")}`);
	}
	if (section === "maintenance") {
		const maintenance = data.has("maintenance");
		save({ maintenance, maintenanceMessage: field("maintenanceMessage").slice(0, 500) });
		return done(`Maintenance mode ${maintenance ? "on" : "off"}`);
	}
	if (section === "blocked") {
		save({ blockedWords: field("blockedWords").slice(0, 10_000), blockedNames: field("blockedNames").slice(0, 10_000) });
		return done("Blocked words and names");
	}
	if (section === "backups") {
		const backupHours = whole(field("backupHours"), 0, 720), backupKeep = whole(field("backupKeep"), 1, 100);
		if (backupHours === undefined || backupKeep === undefined) return bad;
		save({ backupHours, backupKeep });
		return done(backupHours ? `Backups every ${backupHours} hours, keeping ${backupKeep}` : "Scheduled backups off");
	}
	return bad;
}

async function settingsAction(action: string, data: FormData, by: string): Promise<string | undefined> {
	if (action === "settings") return saveSettings(data, by);
	if (action === "invite") {
		const uses = whole(data.get("uses"), 1, 1000);
		if (uses === undefined) return "bad-settings";
		db.query("INSERT INTO invites (code, uses, created_at) VALUES (?, ?, ?)").run(Buffer.from(crypto.getRandomValues(new Uint8Array(9))).toString("base64url"), uses, new Date().toISOString());
		audit(by, "Made an invite code", `${uses} uses`);
		return "invite";
	}
	if (action === "invite-delete") {
		if (db.query("DELETE FROM invites WHERE code = ?").run(String(data.get("id"))).changes) audit(by, "Deleted an invite code", "");
		return "invite-delete";
	}
	if (action === "backup-now") {
		try {
			audit(by, "Made a backup", await backUp());
			return "backup-now";
		} catch (error) {
			console.error("Backup failed", error);
			return "bad-backup";
		}
	}
}

const FEATURES = [["shorts", "Shorts"], ["posts", "Posts"], ["comments", "Comments"], ["coins", "MeowCoins"]] as const;

function settingsPage(): string {
	const s = settings();
	const box = (section: string, title: string, note: string, body: string) => `<form class="box" method="post" action="/admin?page=settings"><h2>${title}</h2><input type="hidden" name="action" value="settings"><input type="hidden" name="section" value="${section}">${note ? `<p class="dim small">${note}</p>` : ""}${body}<button class="btn primary">Save</button></form>`;
	const field = (label: string, control: string) => `<label class="field"><span>${label}</span>${control}</label>`;
	const numberInput = (name: string, value: number, min: number, max: number) => `<input name="${name}" type="number" value="${value}" min="${min}" max="${max}" required>`;
	const check = (name: string, label: string, on: boolean) => `<label class="check"><input type="checkbox" name="${name}" value="1"${on ? " checked" : ""}> ${label}</label>`;
	const area = (name: string, value: string, max: number) => `<textarea name="${name}" rows="4" maxlength="${max}">${escape(value)}</textarea>`;
	const invites = db.query("SELECT code, uses, created_at FROM invites ORDER BY created_at DESC").all() as { code: string; uses: number; created_at: string }[];
	const backups = listBackups();
	return `<div class="grid">
${box("signup", "Sign-ups", "Who can make an account.", field("Sign-up mode", `<select name="signup">${[["open", "Open to anyone"], ["invite", "Invite code needed"], ["closed", "Closed"]].map(([key, label]) => `<option value="${key}"${key === s.signup ? " selected" : ""}>${label}</option>`).join("")}</select>`))}
${box("uploads", "Upload limits", "For each video. 0 minutes means any length.", field("Largest file (MB)", numberInput("videoMb", s.videoMb, 1, 51200)) + field("Longest video (minutes)", numberInput("videoMinutes", s.videoMinutes, 0, 1440)))}
${box("features", "Features", "Turning one off hides it. Nothing is deleted.", FEATURES.map(([key, label]) => check(key, label, s[key])).join(""))}
${box("maintenance", "Maintenance mode", "Only admins and moderators can use the site while it is on.", check("maintenance", "Maintenance mode is on", s.maintenance) + field("Message for visitors", area("maintenanceMessage", s.maintenanceMessage, 500)))}
${box("blocked", "Blocked words and names", "One per line. Words are refused in comments, posts, titles and descriptions. Names can't be taken as a username, handle or channel name.", field("Words", area("blockedWords", s.blockedWords, 10_000)) + field("Names", area("blockedNames", s.blockedNames, 10_000)))}
${box("source", "Source code", `Where the sidebar's Source button goes. MeowTube is AGPL-3.0: if this instance runs changed code, link to your fork. Leave it empty for ${escape(DEFAULT_SOURCE_URL)}.`, field("Source code link", `<input name="source" type="url" maxlength="500" value="${escape(s.source_url)}">`))}
</div>
<h2>Invite codes</h2><p class="dim small">Used when sign-up mode is "Invite code needed".</p>
<form class="box strike" method="post" action="/admin?page=settings"><input type="hidden" name="action" value="invite">${field("Accounts it can make", numberInput("uses", 1, 1, 1000))}<button class="btn">Make a code</button></form>
${invites.map((i) => `<div class="row"><span><code>${escape(i.code)}</code> <span class="dim small">· ${i.uses} left · ${when(i.created_at)}</span></span>${button("settings", "invite-delete", i.code, "Delete")}</div>`).join("")}
<h2>Backups</h2>
${box("backups", "Schedule", `Copies of the database, kept in ${escape(backupDirectory)}. Uploaded videos and pictures are not in them. 0 hours turns the schedule off.`, field("Every (hours)", numberInput("backupHours", s.backupHours, 0, 720)) + field("How many to keep", numberInput("backupKeep", s.backupKeep, 1, 100)))}
<form method="post" action="/admin?page=settings" class="actions" style="margin-top:12px"><input type="hidden" name="action" value="backup-now"><button class="btn">Back up now</button></form>
${backups.map((b) => `<div class="row"><span>${escape(b.name)}</span><span class="dim small">${(b.size / 1024 / 1024).toFixed(1)} MB</span></div>`).join("") || `<p class="dim small">No backups yet.</p>`}`;
}

const VIEWS: Record<Page, (tab: string) => string> = {
	settings: settingsPage,
	overview() {
		const viewed = db.query("SELECT id, title, views FROM videos ORDER BY views DESC LIMIT 5").all() as { id: string; title: string; views: number }[];
		const newest = db.query("SELECT id, is_admin, banned FROM users ORDER BY created_at DESC LIMIT 5").all() as { id: string; is_admin: number; banned: number }[];
		return stats([
			["Open reports", number("SELECT count(*) AS n FROM reports")],
			["Accounts", number("SELECT count(*) AS n FROM users")],
			["Suspended", number("SELECT count(*) AS n FROM users WHERE banned = 1")],
			["Videos", number("SELECT count(*) AS n FROM videos")],
			["Posts", number("SELECT count(*) AS n FROM posts")],
			["Comments", number("SELECT count(*) AS n FROM comments")],
			["Views", number("SELECT coalesce(sum(views), 0) AS n FROM videos")],
		]) + `<div class="grid">${chart("Uploads", "videos")}${chart("Sign-ups", "users")}${chart("Comments", "comments")}</div><div class="grid">${list("Most viewed", viewed.map((v) => `${watch(v.id, v.title)} <span class="dim small">\u00B7 ${v.views} views</span>`), "No videos yet.")}${list("Newest accounts", newest.map((u) => person(u.id, standing(u))), "No accounts.")}</div>`;
	},
	appeals() {
		const pending = db.query("SELECT s.*, u.username FROM strikes s JOIN users u ON u.id = s.user_id WHERE s.appeal_status = 'pending' AND s.retracted_at = '' ORDER BY s.issued_at DESC").all() as (Strike & { username: string })[];
		if (!pending.length) return `<p class="empty">No appeals waiting.</p>`;
		return pending.map((s) => `<article class="box report"><div><b>${STRIKE_KINDS[s.kind]}</b> <span class="dim small">· <a href="/admin?page=accounts&id=${escape(s.user_id)}">@${escape(s.username)}</a> · ${when(s.issued_at)}</span></div>
			<div class="quote">${escape(s.reason)}${s.video_title ? ` <span class="dim small">· on ${s.video_id ? watch(s.video_id, s.video_title) : escape(s.video_title)}</span>` : ""}</div>
			<div class="quote">“${escape(s.appeal_text)}”</div>
			<div class="actions">${button("appeals", "retract-strike", s.id, "Grant appeal", "Grant this appeal? The strike or claim is retracted and its video comes back.")}${button("appeals", "reject-appeal", s.id, "Reject", "Reject this appeal? They can't appeal it again.")}</div></article>`).join("");
	},
	reports(tab) {
		const tabs = `<div class="tabs" role="group" aria-label="Report status">${TABS.map((t) => `<a class="btn" href="/admin?page=reports&tab=${t}"${t === tab ? ' aria-current="page"' : ""}>${t[0]!.toUpperCase() + t.slice(1)}</a>`).join("")}</div>`;
		const find = search("Search reason, reporter, account or content");
		if (tab !== "open") {
			const past = db.query("SELECT * FROM report_history WHERE outcome = ? ORDER BY handled_at DESC LIMIT 200").all(tab) as any[];
			if (!past.length) return tabs + `<p class="empty">No ${tab} reports.</p>`;
			return tabs + find + past.map((r) => `<article class="box report" data-row><div><b>${escape(r.reason)}</b> <span class="dim small">· reported by @${escape(r.reporter)} · ${when(r.reported_at)}</span></div>
				<div class="quote">${r.body === null ? "Video" : `“${escape(r.body)}” <span class="dim small">· comment on</span>`} ${escape(r.title)} <span class="dim small">· by @${escape(r.author)}</span></div>
				<div class="dim small">${escape(r.action)} · by @${escape(r.handled_by)} · ${when(r.handled_at)}</div></article>`).join("");
		}
		const reports = db.query(`SELECT r.id, r.reason, r.created_at, r.video_id, r.comment_id, reporter.username AS reporter, v.title, v.kind, c.body, author.username AS author, author.id AS author_id, author.is_admin, author.banned
			FROM reports r JOIN users reporter ON reporter.id = r.reporter_id JOIN targets v ON v.id = r.video_id
			LEFT JOIN comments c ON c.id = r.comment_id JOIN users author ON author.id = coalesce(c.user_id, v.author_id)
			ORDER BY r.created_at DESC LIMIT 200`).all() as any[];
		if (!reports.length) return tabs + `<p class="empty">No open reports.</p>`;
		return tabs + find + reports.map((r) => `<article class="box report" data-row><div><b>${escape(r.reason)}</b> <span class="dim small">\u00B7 reported by @${escape(r.reporter)} \u00B7 ${when(r.created_at)}</span></div>
			${person(r.author_id, standing(r))}
			<div class="quote">${r.comment_id ? `\u201C${escape(r.body ?? "")}\u201D <span class="dim small">\u00B7 comment on ${onPage(r.kind, r.video_id, r.title)}</span>` : `${onPage(r.kind, r.video_id, r.title)} <span class="dim small">\u00B7 ${r.kind}</span>`}</div>
			<div class="actions">${button("reports", "dismiss", r.id, "Dismiss")}${r.comment_id ? removeCommentButton("reports", r.comment_id) : r.kind === "post" ? removePostButton("reports", r.video_id) : removeVideoButton("reports", r.video_id)}${r.is_admin || r.banned ? "" : suspendButton("reports", r.author_id, r.author, "Suspend uploader")}</div></article>`).join("");
	},
	videos() {
		const videos = db.query("SELECT v.id, v.title, v.privacy, v.views, v.created_at, u.username FROM videos v JOIN users u ON u.id = v.user_id ORDER BY v.created_at DESC LIMIT 200").all() as any[];
		return table("Search title or channel", ["Video", "Channel", "Visibility", "Views", "Uploaded", "Actions"], videos.map((v) => {
			const thumbnail = imageUrl(v.id);
			return [`<div class="video">${thumbnail ? `<img alt="" src="${escape(thumbnail)}">` : ""}${watch(v.id, v.title)}</div>`, escape(v.username), escape(v.privacy.replace("VIDEO_PRIVACY_", "").toLowerCase()), String(v.views), when(v.created_at), removeVideoButton("videos", v.id)];
		}), "No videos.");
	},
	posts() {
		return table("Search post or account", ["Account", "Post", "On channel", "Likes", "Comments", "Date", "Actions"], postRows().map((p) => [person(p.user_id, standing(p)), postCell(p), p.channel_id ? `@${escape(channel(p.channel_id).handle)}` : "Own", String(p.likes), String(p.comments), when(p.created_at), removePostButton("posts", p.id)]), "No posts.");
	},
	comments() {
		const comments = db.query("SELECT c.id, c.body, c.created_at, c.video_id, c.user_id, v.title, v.kind, u.is_admin, u.banned FROM comments c JOIN targets v ON v.id = c.video_id JOIN users u ON u.id = c.user_id ORDER BY c.created_at DESC LIMIT 200").all() as any[];
		return table("Search comment, account, video or post", ["Account", "Comment", "On", "Date", "Actions"], comments.map((c) => [person(c.user_id, standing(c)), escape(c.body), onPage(c.kind, c.video_id, c.title), when(c.created_at), removeCommentButton("comments", c.id)]), "No comments.");
	},
	accounts() {
		const users = db.query("SELECT u.id, u.username, u.created_at, u.is_admin, u.banned, u.is_moderator, (SELECT count(*) FROM videos WHERE user_id = u.id) AS videos FROM users u ORDER BY u.created_at DESC LIMIT 500").all() as any[];
		return table("Search accounts", ["Account", "Videos", "Joined", "Actions"], users.map((u) => [
			person(u.id, standing(u)), String(u.videos), when(u.created_at),
			u.is_admin ? "" : u.banned ? button("accounts", "unban", u.id, "Restore") : suspendButton("accounts", u.id, u.username, "Suspend"),
		]), "No accounts.");
	},
	audit() {
		// shortcut: newest 500 only, add paging when the log outgrows that.
		const entries = db.query("SELECT actor, action, target, created_at FROM audit_log ORDER BY id DESC LIMIT 500").all() as any[];
		return table("Search who, action or target", ["When", "Who", "Action", "Target"], entries.map((e) => [when(e.created_at), escape(e.actor), escape(e.action), escape(e.target)]), "Nothing has been done yet.");
	},
};

const STYLE = `
:root{color-scheme:light dark;--bg:light-dark(#fff,#0f0f0f);--panel:light-dark(#f2f2f2,#212121);--line:light-dark(#ddd,#3f3f3f);--text:light-dark(#0f0f0f,#f1f1f1);--dim:light-dark(#606060,#aaa);--blue:light-dark(#065fd4,#3ea6ff);--red:light-dark(#c00,#ff6b64);--gold:light-dark(#8a6500,#e2b719)}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 Roboto,Arial,sans-serif}a{color:var(--blue);text-decoration:none}
.icon{font-family:"Material Symbols Outlined";font-size:20px;line-height:1;width:20px;overflow:hidden}
.app{display:grid;grid-template-columns:220px minmax(0,1fr);min-height:100vh}
nav{border-right:1px solid var(--line);padding:16px 12px;position:sticky;top:0;height:100vh;overflow-y:auto}
nav a{display:flex;align-items:center;gap:12px;padding:7px 12px;border-radius:999px;color:var(--text)}nav a:hover{background:var(--panel)}nav a[aria-current]{font-weight:700;background:var(--panel)}
nav .logo{margin-bottom:16px}nav .logo:hover{background:none}nav .logo svg{width:93px;height:20px}
nav .group{margin:14px 12px 4px;color:var(--dim);font-size:13px;font-weight:600}
nav .count{margin-left:auto;background:#065fd4;color:#fff;border-radius:999px;padding:1px 7px;font-size:12px;font-weight:700}
main{padding:20px 24px 64px;width:100%;max-width:1200px;margin:0 auto}h1{font-size:22px;margin:0 0 16px}h2{font-size:17px;margin:0 0 10px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,150px),1fr));gap:10px}.card{background:var(--panel);border-radius:12px;padding:14px 16px}.card span{color:var(--dim);font-size:13px}.card b{display:block;font-size:24px;margin-top:4px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:16px;margin-top:16px}
.box{min-width:0;background:var(--panel);border-radius:12px;padding:16px}
.chart{display:flex;align-items:flex-end;gap:4px;height:90px}.chart div{flex:1;min-height:2px;background:var(--blue);border-radius:3px 3px 0 0}.ends{display:flex;justify-content:space-between;margin-top:6px}
.item+.item{margin-top:10px}.dim{color:var(--dim)}.small{font-size:13px}.empty{color:var(--dim);padding:24px 0}
.bar{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-bottom:14px}input[type=search]{width:min(100%,380px);padding:9px 14px;border:1px solid var(--line);border-radius:999px;background:var(--bg);color:inherit;font:inherit}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}th{text-align:left;color:var(--dim);font-weight:400;font-size:13px;padding:6px 8px;border-bottom:1px solid var(--line)}td{padding:8px;border-bottom:1px solid var(--line);vertical-align:middle;overflow-wrap:anywhere}
.person{display:flex;align-items:center;gap:10px;min-width:0}.person img{width:36px;height:36px;border-radius:50%;object-fit:cover;flex:none}
.video{display:flex;align-items:center;gap:10px}.video img{width:96px;aspect-ratio:16/9;object-fit:cover;border-radius:6px;flex:none}
.pill{display:inline-block;padding:0 8px;border-radius:999px;font-size:12px;border:1px solid var(--line)}.pill.bad{color:var(--red);border-color:currentColor}.pill.staff{color:var(--blue);border-color:currentColor}
.report{display:grid;gap:10px;margin-bottom:12px;overflow-wrap:anywhere}.quote{background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px 12px}.actions{display:flex;flex-wrap:wrap;gap:8px}
form{margin:0}.btn{padding:8px 16px;border:1px solid var(--line);border-radius:999px;background:transparent;color:var(--text);font:inherit;font-weight:600;cursor:pointer;white-space:nowrap}.btn:hover{background:#8882}.btn.danger{color:var(--red)}
dialog{max-width:420px;border:1px solid var(--line);border-radius:12px;background:var(--panel);color:var(--text);padding:16px}dialog::backdrop{background:#0008}dialog p{margin:0 0 14px}dialog .actions{justify-content:flex-end}
.notice{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);margin:0;background:#065fd4;color:#fff;padding:10px 18px;border-radius:6px;animation:gone 0s 3.5s forwards}@keyframes gone{to{visibility:hidden}}
.who{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-top:12px}.who>.dim{width:100%}.banner{width:100%;max-height:160px;object-fit:cover;border-radius:8px}
.field{display:grid;gap:4px;margin-bottom:12px}.field span{color:var(--dim);font-size:13px}.field input,.field textarea,.field select{width:100%;padding:9px 12px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:inherit;font:inherit}
.btn.primary{background:var(--text);border-color:var(--text);color:var(--bg)}.btn.primary:hover{opacity:.85}h2{margin-top:0}main>h2{margin-top:28px}
.row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}.notice.err{background:#c00}
.strike{margin-top:12px;max-width:560px}.check{display:flex;gap:8px;align-items:center;margin-bottom:12px}
.tabs{display:flex;gap:8px;margin-bottom:14px}.tabs a[aria-current]{background:var(--text);border-color:var(--text);color:var(--bg)}
@media (max-width:760px){.app{grid-template-columns:1fr;align-content:start}nav{position:static;height:auto;border:0;border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:2px}nav .logo{width:100%;margin:0}nav .group{display:none}main{padding:16px}}
`;

const SCRIPT = `
const dialog = document.querySelector("dialog");
let asking;
document.addEventListener("submit", (e) => {
	const form = e.target;
	if (!form.dataset.question) return;
	e.preventDefault();
	asking = form;
	dialog.querySelector("p").textContent = form.dataset.question;
	dialog.returnValue = "";
	dialog.showModal();
});
dialog.addEventListener("close", () => { if (dialog.returnValue === "yes") asking.submit(); });
const input = document.querySelector("#search"), rows = [...document.querySelectorAll("[data-row]")];
input?.addEventListener("input", () => {
	const query = input.value.trim().toLowerCase();
	let shown = 0;
	for (const row of rows) {
		row.hidden = !row.textContent.toLowerCase().includes(query);
		if (!row.hidden) shown++;
	}
	document.querySelector("#count").textContent = query ? shown + " of " + rows.length : "";
	document.querySelector("#none").hidden = shown > 0;
});
`;

function strikeList(strikes: Strike[], back?: string) {
	if (!strikes.length) return `<p class="dim small">None.</p>`;
	return strikes.map((s) => {
		const state = s.retracted_at ? "retracted" : isActive(s) ? (isBlock(s.kind) ? "active" : `active until ${when(s.expires_at)}`) : "expired";
		return `<div class="row"><span><b>${STRIKE_KINDS[s.kind]}</b> ${isActive(s) ? pill("active", "bad") : ""}<br>${escape(s.reason)}<br><span class="dim small">${s.video_title ? `“${escape(s.video_title)}” · ` : ""}${s.appeal_status ? `appeal ${s.appeal_status} · ` : ""}${s.blocked_countries ? `blocked in ${s.blocked_countries} · ` : ""}${when(s.issued_at)} · ${state}${back ? ` · by @${escape(s.issued_by)}` : ""}</span></span>${back && !s.retracted_at ? button(back, "retract-strike", s.id, "Retract", "Retract this? A deleted video does not come back, and a suspended account stays suspended until you restore it.") : ""}</div>`;
	}).join("");
}

function profile(userId: string, viewer: string): string {
	const user = db.query("SELECT id, username, created_at, is_admin, is_moderator, banned, business_email, (SELECT count(*) FROM videos WHERE user_id = users.id) AS videos, (SELECT count(*) FROM sessions WHERE user_id = users.id AND expires_at > ?) AS sessions FROM users WHERE id = ?").get(Date.now(), userId) as any;
	if (!user) return `<p class="empty">No such account.</p>`;
	const c = channel(userId);
	const back = `accounts&id=${encodeURIComponent(userId)}`;
	const banner = imageUrl(`banner-${userId}`);
	const field = (label: string, control: string) => `<label class="field"><span>${label}</span>${control}</label>`;
	const input = (name: string, value: string, extra = "") => `<input name="${name}" value="${escape(value)}"${extra}>`;
	const actions = [
		user.is_admin ? "" : user.banned ? button(back, "unban", userId, "Restore") : suspendButton(back, userId, user.username, "Suspend"),
		user.sessions ? button(back, "signout", userId, "Sign out everywhere", `Sign ${user.username} out of every browser?`) : "",
		user.is_admin ? (user.username === viewer ? "" : button(back, "demote", userId, "Remove admin", `Take the admin role from ${user.username}?`)) : user.banned ? "" : button(back, "promote", userId, "Make admin", `Make ${user.username} an admin? They get everything in this panel.`),
		user.is_admin || (user.banned && !user.is_moderator) ? "" : user.is_moderator ? button(back, "unmoderator", userId, "Remove moderator", `Take the moderator role from ${user.username}?`) : button(back, "moderator", userId, "Make moderator", `Make ${user.username} a moderator? They can handle reports, remove content and suspend accounts.`),
		(db.query("SELECT partner FROM users WHERE id = ?").get(userId) as { partner: number }).partner
			? button(back, "unpartner", userId, "Remove Partner", `Take ${user.username} out of the Partner Program?`)
			: button(back, "partner", userId, "Make Partner", `Put ${user.username} in the YouTube Partner Program?`),
		imageUrl(`avatar-${userId}`) ? button(back, "remove-avatar", userId, "Remove picture", "Delete this profile picture? This cannot be undone.") : "",
		banner ? button(back, "remove-banner", userId, "Remove banner", "Delete this banner? This cannot be undone.") : "",
	].join("");
	const videos = db.query("SELECT id, title, views, created_at FROM videos WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").all(userId) as any[];
	const comments = db.query("SELECT c.id, c.body, c.created_at, c.video_id, v.title, v.kind FROM comments c JOIN targets v ON v.id = c.video_id WHERE c.user_id = ? ORDER BY c.created_at DESC LIMIT 100").all(userId) as any[];
	return `<a href="/admin?page=accounts">← All accounts</a>
<header class="box who">${banner ? `<img class="banner" alt="" src="${escape(banner)}">` : ""}${person(userId, standing(user))}<a class="btn" href="/@${encodeURIComponent(c.handle)}">Open channel</a>
<div class="dim small">Signs in as ${escape(user.username)} · joined ${when(user.created_at)} · ${user.videos} videos · ${subscriberCount(userId)} subscribers · ${user.sessions} active sessions</div></header>
<div class="grid"><form class="box" method="post" action="/admin?page=${back}"><h2>Profile</h2><input type="hidden" name="action" value="edit"><input type="hidden" name="id" value="${escape(userId)}">
${field("Name", input("name", c.name, ' required maxlength="100"'))}${field("Handle", input("handle", c.handle, ' required maxlength="31"'))}
${field("Description", `<textarea name="description" rows="5" maxlength="1000">${escape(c.description)}</textarea>`)}${field("Business email", input("email", user.business_email, ' type="email" maxlength="254"'))}
${field("Badge", `<select name="badge"><option value="">None</option>${Object.entries(BADGES).map(([key, b]) => `<option value="${key}"${key === c.badge ? " selected" : ""}>${b.label}</option>`).join("")}</select>`)}
<button class="btn primary">Save profile</button></form>
<div class="box"><h2>Account</h2>${actions ? `<div class="actions">${actions}</div>` : `<p class="dim small">Nothing to do here for your own account.</p>`}</div></div>
<h2>Strikes, warnings and claims</h2>${strikeList(strikesOf(userId), back)}
${user.is_admin ? `<p class="dim small">Admins can't be given strikes.</p>` : `<form class="box strike" method="post" action="/admin?page=${back}" data-question="Give this to ${escape(user.username)}? A third strike of one type suspends the account, and a deleted video cannot be brought back."><input type="hidden" name="action" value="strike"><input type="hidden" name="id" value="${escape(userId)}">
${field("Type", `<select name="kind">${Object.entries(STRIKE_KINDS).map(([key, label]) => `<option value="${key}">${label}</option>`).join("")}</select>`)}${field("Reason (the user sees this)", `<textarea name="reason" rows="3" maxlength="500" required></textarea>`)}
${field("Video (a strike makes it private)", `<select name="video"><option value="">None</option>${videos.map((v) => `<option value="${escape(v.id)}">${escape(v.title)}</option>`).join("")}</select>`)}
${field("Blocked countries (claims and legal complaints, like DE, JP)", input("countries", "", ' maxlength="300"'))}
<label class="check"><input type="checkbox" name="remove" value="1"> Delete that video (permanent)</label><button class="btn danger">Issue</button></form>`}
<h2>Videos</h2>${videos.length ? videos.map((v) => `<div class="row"><span>${watch(v.id, v.title)} <span class="dim small">· ${v.views} views · ${when(v.created_at)}</span></span>${removeVideoButton(back, v.id)}</div>`).join("") : `<p class="dim">No videos.</p>`}
<h2>Posts</h2>${postRows("p.user_id = ?", userId).map((p) => `<div class="row">${postCell(p)}${removePostButton(back, p.id)}</div>`).join("") || `<p class="dim">No posts.</p>`}
<h2>Comments</h2>${comments.length ? comments.map((m) => `<div class="row"><span>“${escape(m.body)}” <span class="dim small">· on ${onPage(m.kind, m.video_id, m.title)} · ${when(m.created_at)}</span></span>${removeCommentButton(back, m.id)}</div>`).join("") : `<p class="dim">No comments.</p>`}`;
}

function render(page: Page, tab: string, done: string | null, account: string | null, viewer: string, admin: boolean): string {
	const open = number("SELECT count(*) AS n FROM reports");
	const link = (name: Page) => `<a href="/admin?page=${name}"${name === page ? ' aria-current="page"' : ""}>${icon(PAGES[name].icon)}${PAGES[name].title}${name === "reports" && open ? `<span class="count">${open}</span>` : ""}</a>`;
	const nav = GROUPS.map(([title, pages]) => [title, pages.filter((name) => admin || MODERATOR_PAGES.includes(name))] as const).filter(([, pages]) => pages.length)
		.map(([title, pages]) => (title ? `<div class="group">${title}</div>` : "") + pages.map(link).join("")).join("");
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${PAGES[page].title} - MeowTube admin</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@20..24,400,0,0"><style>${STYLE}</style></head><body><div class="app">
<nav aria-label="Admin pages"><a class="logo" href="/" title="Back to MeowTube" aria-label="Back to MeowTube">${LOGO}</a>${nav}</nav>
<main><h1>${PAGES[page].title}</h1>${page === "accounts" && account ? profile(account, viewer) : VIEWS[page](tab)}</main></div>
<dialog aria-label="Confirm"><form method="dialog"><p></p><div class="actions"><button class="btn" value="">Cancel</button><button class="btn danger" value="yes">Confirm</button></div></form></dialog>
${done && Object.hasOwn(DONE, done) ? `<p class="notice${done.startsWith("bad-") || done === "terminated" ? " err" : ""}" role="status">${DONE[done]}</p>` : ""}<script>${SCRIPT}</script></body></html>`;
}

export async function adminRoute(request: Request): Promise<Response | undefined> {
	const url = new URL(request.url);
	// Every account can read its own strikes.
	if (url.pathname === "/violations") {
		const viewer = await currentUser(request);
		if (!viewer) return Response.redirect(`${url.origin}/login`, 302);
		// The strike pages themselves are Studio's. This list keeps what Studio has no place for: warnings and past strikes.
		const studio = new URL(`/channel/${localChannelId(viewer.id)}`, studioOrigin(url.origin));
		return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Channel violations</title><style>${STYLE}</style></head><body><main><a href="/">← Back</a><h1>Channel violations</h1><p class="dim">Each lasts 90 days. Three copyright strikes, or three Community Guidelines strikes, suspend the account.</p><p><a class="btn" href="${studio.href}?d=tou&amp;v=summary&amp;s=strike">Community Guidelines strikes in Studio</a> <a class="btn" href="${studio.href}?d=cs">Copyright strikes in Studio</a></p>${strikeList(strikesOf(viewer.id))}</main></body></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
	}
	if (url.pathname !== "/admin") return undefined;
	const user = await currentUser(request);
	// The page does not admit to existing for anyone else.
	if (!user || !isStaff(user.id)) return new Response("Not found", { status: 404 });
	const admin = isAdmin(user.id);
	if (request.method === "POST") {
		if (request.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
		const data = await request.formData();
		const action = String(data.get("action"));
		const id = String(data.get("id"));
		if (!admin && (!MODERATOR_ACTIONS.includes(action) || (action === "ban" && isModerator(id)))) return new Response("Forbidden", { status: 403 });
		const done = ["settings", "invite", "invite-delete", "backup-now"].includes(action) ? await settingsAction(action, data, user.username)
			: action === "edit" ? editProfile(id, data, user.username)
			: action === "strike" ? await addStrike(id, data, user.username)
			: (await moderate(action, id, user.username), action);
		url.searchParams.set("done", done ?? "");
		return new Response(null, { status: 303, headers: { location: url.pathname + url.search } });
	}
	const asked = url.searchParams.get("page") ?? "overview";
	const wanted = admin || MODERATOR_PAGES.includes(asked) ? asked : "reports", tab = url.searchParams.get("tab") ?? "open";
	return new Response(render(Object.hasOwn(PAGES, wanted) ? wanted as Page : "overview", TABS.includes(tab) ? tab : "open", url.searchParams.get("done"), url.searchParams.get("id"), user.username, admin), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" } });
}
