// What Studio's video details page sets beyond title, description and visibility.
// Stored in the shape Studio reads back, so a saved value shows up again as it was.
import { settings as instance } from "./settings";
import { db } from "./db";

export type VideoSettings = {
	tags?: { value: string }[];
	category?: string;
	commentSettings?: { commentsEnabledState: string };
	commentFilter?: string;
	defaultCommentSortOrder?: string;
	allowRatings?: boolean;
	ageRestriction?: string;
	mfkSettings?: { mfkByCreator: string; effectiveMfk: string; imposer: string };
	alteredContentSettings?: { creatorDisclosedHasAlteredContent: string };
	audioLanguage?: { languageCode: string };
	metadataLanguage?: { languageCode: string };
	dateRecorded?: { year: number; month: number; day: number };
	paidProductPlacement?: string;
	publishing?: { notifySubscribers: string };
	allowEmbed?: boolean;
};

// Studio's request names an API value; reading back wants the entity's name for it.
const named = (value: unknown, apiPrefix: string, entityPrefix: string) => {
	const rest = typeof value === "string" && value.startsWith(apiPrefix) ? value.slice(apiPrefix.length) : "";
	return /^[A-Z_]{1,60}$/.test(rest) ? entityPrefix + rest : undefined;
};
const language = (code: unknown) => typeof code === "string" && /^[a-zA-Z-]{2,12}$/.test(code) ? { languageCode: code } : undefined;
const CATEGORIES: Record<number, string> = { 1: "FILM", 2: "AUTOS", 10: "MUSIC", 15: "PETS", 17: "SPORTS", 19: "TRAVEL", 20: "GADGETS", 22: "PEOPLE", 23: "COMEDY", 24: "ENTERTAINMENT", 25: "NEWS", 26: "HOWTO", 27: "EDUCATION", 28: "SCIENCE", 29: "GOVERNMENT" };

export function settingsChange(body: Record<string, any>): VideoSettings {
	const change: VideoSettings = {};
	const set = <K extends keyof VideoSettings>(key: K, value: VideoSettings[K] | undefined) => { if (value !== undefined) change[key] = value; };
	if (Array.isArray(body.tags?.newTags)) set("tags", body.tags.newTags.filter((t: unknown) => typeof t === "string").slice(0, 100).map((value: string) => ({ value: value.slice(0, 100) })));
	const category = CATEGORIES[Number(body.category?.newCategoryId)];
	if (category) set("category", `CREATOR_VIDEO_CATEGORY_${category}`);
	const comments = body.commentOptions;
	const enabled = named(comments?.newCommentEnabledState, "MDE_COMMENT_ENABLED_STATE_", "VIDEO_COMMENTS_ENABLED_STATE_");
	if (enabled) set("commentSettings", { commentsEnabledState: enabled });
	set("commentFilter", { ALL_COMMENTS: "VIDEO_COMMENT_FILTER_NONE", APPROVED_COMMENTS: "VIDEO_COMMENT_FILTER_APPROVE", AUTOMATED_COMMENTS: "VIDEO_COMMENT_FILTER_AUTO_MODERATE", AUTO_MODERATED_COMMENTS_HOLD_MORE: "VIDEO_COMMENT_FILTER_AUTO_MODERATE_HOLD_MORE" }[String(comments?.newAllowCommentsMode)]);
	set("defaultCommentSortOrder", named(comments?.newDefaultSortOrder, "MDE_COMMENT_SORT_ORDER_", "VIDEO_COMMENT_SORT_ORDER_"));
	if (typeof comments?.newCanViewRatings === "boolean") set("allowRatings", comments.newCanViewRatings);
	const racy = body.racy?.newRacy;
	if (racy) set("ageRestriction", racy === "MDE_RACY_TYPE_RESTRICTED" ? "VIDEO_AGE_RESTRICTION_SELF" : "VIDEO_AGE_RESTRICTION_NONE");
	if (body.madeForKids) {
		const value = named(body.madeForKids.newMfk, "MDE_MADE_FOR_KIDS_TYPE_", "VIDEO_MADE_FOR_KIDS_") ?? "VIDEO_MADE_FOR_KIDS_UNKNOWN";
		set("mfkSettings", { mfkByCreator: value, effectiveMfk: value, imposer: "VIDEO_MADE_FOR_KIDS_IMPOSER_SELF" });
	}
	if (body.alteredContent) set("alteredContentSettings", { creatorDisclosedHasAlteredContent: named(body.alteredContent.newCreatorDisclosedHasAlteredContent, "MDE_HAS_ALTERED_CONTENT_", "VIDEO_HAS_ALTERED_CONTENT_") ?? "VIDEO_HAS_ALTERED_CONTENT_UNSPECIFIED" });
	set("audioLanguage", language(body.audioLanguage?.newAudioLanguage));
	set("metadataLanguage", language(body.metadataLanguage?.newMetadataLanguage));
	const date = body.recordedDate?.newRecordedDate;
	if (date) set("dateRecorded", { year: Number(date.year), month: Number(date.month), day: Number(date.day) });
	const placement = body.productPlacement;
	if (typeof placement?.newHasPaidProductPlacement === "boolean") set("paidProductPlacement", placement.newShowPaidProductPlacementOverlay ? "VIDEO_PAID_PRODUCT_PLACEMENT_NOTIFY" : placement.newHasPaidProductPlacement ? "VIDEO_PAID_PRODUCT_PLACEMENT_YES" : "VIDEO_PAID_PRODUCT_PLACEMENT_NO");
	if (typeof body.publishingOptions?.newPostToFeed === "boolean") set("publishing", { notifySubscribers: `VIDEO_SUBSCRIBER_NOTIFICATION_${body.publishingOptions.newPostToFeed ? "ENABLED" : "DISABLED"}` });
	if (typeof body.distributionOptions?.newAllowEmbedding === "boolean") set("allowEmbed", body.distributionOptions.newAllowEmbedding);
	return change;
}

export function videoSettings(videoId: string): VideoSettings {
	const row = db.query("SELECT settings FROM videos WHERE id = ?").get(videoId) as { settings: string } | null;
	return row ? JSON.parse(row.settings) : {};
}

export function saveSettings(videoId: string, body: Record<string, any>) {
	db.query("UPDATE videos SET settings = ? WHERE id = ?").run(JSON.stringify({ ...videoSettings(videoId), ...settingsChange(body) }), videoId);
}

// Made-for-kids videos take no comments, as on YouTube.
export const commentsOff = (settings: VideoSettings) => !instance().comments || settings.commentSettings?.commentsEnabledState === "VIDEO_COMMENTS_ENABLED_STATE_OFF" || settings.mfkSettings?.effectiveMfk === "VIDEO_MADE_FOR_KIDS_MFK";
