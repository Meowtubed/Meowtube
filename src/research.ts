import { db } from "./db";
import { load } from "./insights";
import { DAY } from "./metrics";
import { imageUrl } from "./studio-client";
import { age, duration, plural } from "./youtube-client";

// Studio's Research tab, searching MeowTube's own public videos from other channels.
// shortcut: there is no notion of a channel's niche here, so "in my niche" means every other channel.

type Node = Record<string, any>;
const GRID = "content_research_grid";

export type Choice = { type: string; feed: string; search: string };
type Row = { id: string; title: string; duration_ms: number; views: number; created_at: string; username: string; subscribers: number; typical: number };

// Outliers are ranked by views against the channel's average video; "recent" by date.
export function findOutliers(userId: string, { type, feed, search }: Choice) {
	const rows = db.query(`SELECT v.id, v.title, v.duration_ms, v.views, v.created_at, u.username,
		(SELECT COUNT(*) FROM subscriptions WHERE channel_user_id = u.id) AS subscribers,
		(SELECT AVG(views) FROM videos WHERE user_id = u.id AND draft = 0 AND privacy = 'VIDEO_PRIVACY_PUBLIC') AS typical
		FROM videos v JOIN users u ON u.id = v.user_id
		WHERE u.id != ? AND u.banned = 0 AND v.draft = 0 AND v.privacy = 'VIDEO_PRIVACY_PUBLIC' AND v.is_short = ? AND instr(lower(v.title), lower(?)) > 0`)
		.all(userId, type === "shorts" ? 1 : 0, search) as Row[];
	const score = (row: Row) => (row.typical ? row.views / row.typical : 0);
	rows.sort(feed === "recent" ? (a, b) => b.created_at.localeCompare(a.created_at) : (a, b) => score(b) - score(a) || b.views - a.views);
	return rows.slice(0, 60).map((row) => ({ ...row, score: score(row) }));
}

function item(row: ReturnType<typeof findOutliers>[number], origin: string) {
	const entry = structuredClone(load().researchItem);
	const video = entry.richItemRenderer.content.lockupViewModel;
	const [badges] = video.contentImage.thumbnailViewModel.overlays;
	const thumbnail = `${origin}${imageUrl(row.id) ?? ""}`;
	video.contentImage.thumbnailViewModel.overlays = [badges];
	video.contentImage.thumbnailViewModel.image.sources = [{ url: thumbnail, width: 480, height: 270 }];
	const length = duration(row.duration_ms);
	Object.assign(badges.thumbnailBottomOverlayViewModel.badges[0].thumbnailBadgeViewModel, { text: length, rendererContext: { accessibilityContext: { label: length } } });
	const metadata = video.metadata.lockupMetadataViewModel;
	metadata.title.content = row.title;
	const [channelRow, statsRow] = metadata.metadata.contentMetadataViewModel.metadataRows;
	channelRow.metadataParts = [{ text: { content: row.username } }, { text: { content: plural(row.subscribers, "subscriber") } }];
	statsRow.metadataParts = [{ text: { content: plural(row.views, "view") } }, { text: { content: age(row.created_at) } }];
	const times = `${Math.round(row.score)}x`;
	if (row.score >= 2) Object.assign(statsRow.badges[0].badgeViewModel, { badgeText: times, rendererContext: { accessibilityContext: { label: `${times} outlier` } } });
	else delete statsRow.badges;
	const watch = `${origin}/watch/${row.id}`;
	video.contentId = row.id;
	const command = video.rendererContext.commandContext.onTap.innertubeCommand;
	command.commandMetadata.webCommandMetadata.url = watch;
	command.urlEndpoint.url = watch;
	return entry;
}

// Every control asks for the grid again; the token carries what it changes.
function wire(node: unknown, choice: Choice) {
	if (!node || typeof node !== "object") return;
	const entry = node as Node;
	const form = entry.sortingFiltering?.analyticsHubResearchFormData ?? entry.presetSortingFiltering?.analyticsHubResearchFormData;
	if (form) {
		const type = form.contentTypeFilter ? (form.contentTypeFilter.endsWith("SHORTS") ? "shorts" : "videos") : choice.type;
		const feed = form.landingPageFeedType ? (form.landingPageFeedType.endsWith("RECENT") ? "recent" : "outliers") : choice.feed;
		const selected = type === choice.type && feed === choice.feed;
		if ("selected" in entry) entry.selected = form.contentTypeFilter ? type === choice.type : selected;
		if (entry.chipContent) entry.chipContent.chipViewModel.selected = feed === choice.feed;
	}
	if (entry.continuationCommand) entry.continuationCommand.token = `meow:research:${choice.type}:${choice.feed}`;
	if (entry.filterChipViewModel?.sheetData) entry.filterChipViewModel.chipContent.chipViewModel.text = choice.type === "shorts" ? "Shorts" : "Videos";
	delete entry.exploreButtonViewModel;
	for (const value of Object.values(entry)) wire(value, choice);
}

export function researchPage(channelId: string): Node {
	const page: Node = JSON.parse(JSON.stringify(load().research).replaceAll("@CHANNEL@", channelId));
	wire(page, { type: "videos", feed: "outliers", search: "" });
	return page;
}

// The chips and search box send what was picked as form data beside the token.
export function choiceFrom(body: Node): Choice {
	const [, , type = "videos", feed = "outliers"] = String(body.continuation).split(":");
	const choice = { type, feed, search: "" };
	const visit = (node: unknown) => {
		if (!node || typeof node !== "object") return;
		for (const [key, value] of Object.entries(node)) {
			if (key === "contentTypeFilter") choice.type = String(value).endsWith("SHORTS") ? "shorts" : "videos";
			else if (key === "landingPageFeedType") choice.feed = String(value).endsWith("RECENT") ? "recent" : "outliers";
			else if (/search|query/i.test(key) && typeof value === "string") choice.search = value.slice(0, 100);
			else visit(value);
		}
	};
	visit({ ...body, context: undefined });
	return choice;
}

export function researchResults(userId: string, body: Node, origin = ""): Node {
	const choice = choiceFrom(body);
	const grid = researchPage("").contents.singleColumnBrowseResultsRenderer.tabs.find((tab: Node) => tab.tabRenderer.content).tabRenderer.content.richGridRenderer;
	const header = structuredClone(grid.header);
	wire(header, choice);
	const rows = findOutliers(userId, choice);
	const reload = (slot: string, continuationItems: unknown[]) => ({ reloadContinuationItemsCommand: { targetId: GRID, continuationItems, slot: `RELOAD_CONTINUATION_SLOT_${slot}` } });
	return { onResponseReceivedActions: [reload("HEADER", [header]), reload("BODY", rows.map((row) => item(row, origin)))] };
}
