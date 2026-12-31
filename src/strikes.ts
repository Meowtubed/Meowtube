// Warnings and strikes, after YouTube's own rules: each lasts 90 days, a third strike of one type ends the account,
// and Community Guidelines strikes pause uploading for one week, then two.
import { db } from "./db";

export const STRIKE_KINDS: Record<string, string> = {
	"copyright-claim": "Copyright claim",
	"copyright-warning": "Copyright warning",
	"copyright-strike": "Copyright strike",
	"guidelines-warning": "Community Guidelines warning",
	"guidelines-strike": "Community Guidelines strike",
	"legal-block": "Legal complaint",
};
// Notices on one video rather than penalties: they last until retracted and can block countries.
export const isBlock = (kind: string) => kind === "copyright-claim" || kind === "legal-block";
export type Strike = { id: string; user_id: string; kind: string; reason: string; video_title: string; issued_by: string; issued_at: string; expires_at: string; blocked_until: string; retracted_at: string; video_id: string; prior_privacy: string; blocked_countries: string; appeal_status: string; appeal_text: string };

const DAY = 86_400_000;

export const strikesOf = (userId: string) => db.query("SELECT * FROM strikes WHERE user_id = ? ORDER BY issued_at DESC, rowid DESC").all(userId) as Strike[];
export const isActive = (strike: Strike, now = Date.now()) => !strike.retracted_at && Date.parse(strike.expires_at) > now;

// Returns how many of this kind are now active.
export function issueStrike(userId: string, kind: string, reason: string, videoTitle: string, by: string, videoId = "", blocked = ""): number {
	const now = Date.now();
	const count = strikesOf(userId).filter((s) => s.kind === kind && isActive(s, now)).length + 1;
	const blockedUntil = kind === "guidelines-strike" ? new Date(now + (count === 1 ? 7 : 14) * DAY).toISOString() : "";
	db.query("INSERT INTO strikes (id, user_id, kind, reason, video_title, issued_by, issued_at, expires_at, blocked_until, video_id, blocked_countries) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
		.run(crypto.randomUUID(), userId, kind, reason, videoTitle, by, new Date(now).toISOString(), // A block lasts until retracted.
		isBlock(kind) ? "9999-12-31T00:00:00.000Z" : new Date(now + 90 * DAY).toISOString(), blockedUntil, videoId, isBlock(kind) ? countryCodes(blocked).join(",") : "");
	if (kind.endsWith("-strike") && videoId) lockVideo(userId, videoId);
	return count;
}

export function retractStrike(id: string): Strike | null {
	const strike = db.query("UPDATE strikes SET retracted_at = ? WHERE id = ? AND retracted_at = '' RETURNING *").get(new Date().toISOString(), id) as Strike | null;
	// The video comes back only once no other strike holds it.
	if (strike?.prior_privacy && !removalOf(strike.user_id, strike.video_id)) db.query("UPDATE videos SET privacy = ? WHERE id = ? AND user_id = ?").run(strike.prior_privacy, strike.video_id, strike.user_id);
	return strike;
}

// The strike that took a video down. It outlasts the strike's 90 days: only retracting it brings the video back.
export const removalOf = (userId: string, videoId: string) => strikesOf(userId).find((s) => s.kind.endsWith("-strike") && s.video_id === videoId && !s.retracted_at);

// Makes a struck video private, remembering on each strike what to put back.
export function lockVideo(userId: string, videoId: string) {
	const video = db.query("SELECT privacy FROM videos WHERE id = ? AND user_id = ?").get(videoId, userId) as { privacy: string } | null;
	if (!video) return;
	const earlier = strikesOf(userId).find((s) => s.video_id === videoId && !s.retracted_at && s.prior_privacy);
	db.query("UPDATE strikes SET prior_privacy = ? WHERE user_id = ? AND video_id = ? AND kind LIKE '%-strike' AND retracted_at = ''").run(earlier?.prior_privacy ?? video.privacy, userId, videoId);
	db.query("UPDATE videos SET privacy = 'VIDEO_PRIVACY_PRIVATE' WHERE id = ?").run(videoId);
}

const seconds = (iso: string) => ({ seconds: String(Math.floor(Date.parse(iso) / 1000)) });
// A strike may name no video, or one since deleted. Studio still needs an id to hang the table row on.
export const contentId = (strike: Strike) => strike.video_id || strike.id;

// The active strikes in the shapes Studio's two strike dialogs read. YouTube has no copyright warning, so Studio lists none.
export function studioStrikes(userId: string, channelId: string) {
	const active = strikesOf(userId).filter((s) => isActive(s));
	const copyright = active.filter((s) => s.kind === "copyright-strike");
	const guidelines = active.filter((s) => s.kind.startsWith("guidelines-"));
	const count = guidelines.filter((s) => s.kind === "guidelines-strike").length;
	const penalty = count > 1 ? "STRIKE_2" : count === 1 ? "STRIKE_1" : guidelines.length ? "WARNING" : "NONE";
	return {
		guidelines: {
			channelId, penaltyState: `CHANNEL_TOU_STRIKE_PENALTY_STATE_${penalty}`, hasUnacknowledgedStrike: false,
			activeStrikes: guidelines.map((s) => {
				const isWarning = s.kind === "guidelines-warning";
				// Studio reads an expiry on a warning as "policy training completed".
				return { strikeId: s.id, createTime: seconds(s.issued_at), ...(isWarning ? {} : { expireTime: seconds(s.expires_at) }), isWarning, violativeContentIds: [contentId(s)] };
			}),
		},
		summary: { channelId, activeStrikesCount: copyright.length, strikeIds: copyright.map((s) => s.id), terminationStrikeThreshold: 3, isCopyrightSchoolAttended: true, userPermissions: { canTakeAction: true } },
		strikes: copyright.map((s) => ({ strikeId: s.id, creationTime: seconds(s.issued_at), expirationTime: seconds(s.expires_at), claimant: { name: "MeowTube" }, claimIds: [{ claimId: s.id, videoId: contentId(s) }] })),
		takedowns: copyright.map((s) => ({
			claimId: { claimId: s.id, videoId: contentId(s) }, strikeId: s.id,
			takedownActions: { options: s.appeal_status ? [] : ["TAKEDOWN_CLAIM_OPTION_COUNTER"] },
			complaintIssues: [{ title: s.reason, contentPosition: "ISSUED_CONTENT_POSITION_ENTIRE_VIDEO" }],
			...(s.appeal_status ? { counter: { copyrightCounterStatus: s.appeal_status === "pending" ? "COPYRIGHT_COUNTER_STATUS_NEW" : "COPYRIGHT_COUNTER_STATUS_REJECTED" } } : {}),
		})),
		struck: copyright,
	};
}

// The dashboard's "Channel violations" card, which opens those dialogs. Absent while there is nothing to show.
export function strikeCard(userId: string) {
	const active = strikesOf(userId).filter((s) => isActive(s));
	const count = (kind: string) => active.filter((s) => s.kind === kind).length;
	const items: object[] = [];
	if (count("copyright-strike")) items.push({ strikesItem: { strikesType: "STRIKES_TYPE_COPYRIGHT", strikesCount: count("copyright-strike") } });
	// Studio adds "of 3" to the copyright count only.
	if (count("guidelines-strike")) items.push({ strikesItem: { strikesType: "STRIKES_TYPE_COMMUNITY", strikesCount: `${count("guidelines-strike")} of 3` } });
	else if (count("guidelines-warning")) items.push({ strikesItem: { strikesType: "STRIKES_TYPE_COMMUNITY", specialBadge: "SPECIAL_STRIKES_BADGE_WARNING" } });
	return items.length ? { id: "strikes", body: { listCard: { items } } } : null;
}

export const claimsOn = (userId: string, videoId: string) => strikesOf(userId).filter((s) => s.kind === "copyright-claim" && s.video_id === videoId && isActive(s));

// Two-letter codes, however they were typed.
export const countryCodes = (text: string) => [...new Set(text.toUpperCase().split(/[^A-Z]+/).filter((code) => code.length === 2))];

export const legalBlocksOn = (userId: string, videoId: string) => strikesOf(userId).filter((s) => s.kind === "legal-block" && s.video_id === videoId && isActive(s));

// The countries this video is kept from.
export const blockedIn = (userId: string, videoId: string) => [...new Set([...claimsOn(userId, videoId), ...legalBlocksOn(userId, videoId)].flatMap((s) => countryCodes(s.blocked_countries)))];

// The viewer's country, from the location they picked in the account menu, else their browser's language region.
// shortcut: a viewer can change either. Use IP geolocation if a block has to hold against someone trying to get round it.
export function viewerCountry(request: Request): string {
	const picked = request.headers.get("cookie")?.match(/(?:^|;\s*)PREF=[^;]*?\bgl=([A-Za-z]{2})/)?.[1];
	return (picked ?? request.headers.get("accept-language")?.match(/^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?-([A-Za-z]{2})/)?.[1] ?? "").toUpperCase();
}

// A claim's country block applies to everyone but the uploader.
export const blockedFor = (video: { id: string; user_id: string }, viewerId: string | undefined, request: Request) => viewerId !== video.user_id && blockedIn(video.user_id, video.id).includes(viewerCountry(request));

// An appeal is read by an admin: granting it retracts the strike or claim. One try each.
export function appeal(userId: string, id: string, text: string): boolean {
	return db.query("UPDATE strikes SET appeal_status = 'pending', appeal_text = ? WHERE id = ? AND user_id = ? AND retracted_at = '' AND appeal_status = '' AND kind NOT LIKE 'copyright-warning'").run(text.trim().slice(0, 4000) || "No reason given", id, userId).changes > 0;
}

export function rejectAppeal(id: string): Strike | null {
	return db.query("UPDATE strikes SET appeal_status = 'rejected' WHERE id = ? AND appeal_status = 'pending' RETURNING *").get(id) as Strike | null;
}

// Why this account may not upload or make playlists right now, if it may not.
export function uploadBlock(userId: string): string | null {
	const { until } = db.query("SELECT max(blocked_until) AS until FROM strikes WHERE user_id = ? AND retracted_at = ''").get(userId) as { until: string | null };
	if (!until || Date.parse(until) <= Date.now()) return null;
	return `You can't upload until ${new Date(until).toLocaleDateString("en-US", { dateStyle: "long" })} because of a Community Guidelines strike.`;
}
