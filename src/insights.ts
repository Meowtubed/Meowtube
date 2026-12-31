import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { audienceOf, GENDERS, type AudienceRow } from "./audience";
import { db } from "./db";
import { DAY, facts, today, total } from "./metrics";
import { researchPage, researchResults } from "./research";

// Studio's Insights pages are laid out by the server. data/studio/insights.json is that layout as
// real Studio sends it (account details removed); this puts MeowTube's numbers into it.

const HOUR = 3_600_000;
type Node = Record<string, any>;
type Page = "overview" | "content" | "audience";
type Templates = Record<Page | "realtime" | "research" | "researchItem", Node>;
const PAGES: Page[] = ["overview", "content", "audience"];
const ALL = [...PAGES, "research"];

let template: Templates | undefined;
export const load = (): Templates => (template ??= JSON.parse(readFileSync(resolve("data/studio/insights.json"), "utf8")));

function each(node: unknown, visit: (node: Node, key: string, value: any) => void) {
	if (!node || typeof node !== "object") return;
	for (const [key, value] of Object.entries(node as Node)) {
		visit(node as Node, key, value);
		each(value, visit);
	}
}

const number = (n: number) => n.toLocaleString("en-US");
const dateLabel = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const hoursText = (hours: number) => hours.toFixed(1);
const durationText = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds) % 60).padStart(2, "0")}`;
const percentText = (n: number) => `${n.toFixed(1)}%`;
type Total = ReturnType<typeof total>;
// Card and chart names as Studio writes them, with the number behind each and how it is printed.
const MEASURES: Record<string, [(t: Total) => number, (n: number) => string]> = {
	Views: [(t) => t.views, number],
	Subscribers: [(t) => t.subscribers, number],
	"Watch time (hours)": [(t) => t.watchMs / HOUR, hoursText],
	"Monthly audience": [(t) => t.viewers, number],
	"Thumbnail impressions": [(t) => t.impressions, number],
	"Thumbnail click-through rate": [(t) => t.clickRate, percentText],
	"Avg. view duration": [(t) => t.averageMs / 1000, durationText],
};
const periodLabel = (days: number) => (days === 0 ? "Lifetime" : `Last ${days} days`);

// With a video, the numbers are that video's; subscribers are not tracked per video.
function stats(userId: string, days: number, now: number, video: string) {
	const created = (db.query("SELECT MIN(created_at) AS at FROM videos WHERE user_id = ?").get(userId) as { at: string | null }).at;
	const length = days || Math.max(7, Math.ceil((now - (created ? Date.parse(created) : now)) / DAY) + 1);
	const dates = Array.from({ length }, (_, i) => Date.parse(today(now)) - (length - 1 - i) * DAY);
	const all = facts(userId).filter((fact) => !video || fact.video === video);
	const since = new Date(dates[0]).toISOString().slice(0, 10);
	const inRange = all.filter((fact) => fact.day >= since);
	const daily = dates.map((date) => total(inRange.filter((fact) => Date.parse(fact.day) === date)));
	const period = total(inRange);
	const titles = db.query("SELECT id, title FROM videos WHERE user_id = ?").all(userId) as { id: string; title: string }[];
	const top = titles.map((row) => ({ title: row.title, n: total(inRange.filter((fact) => fact.video === row.id)).views })).filter((row) => row.n).sort((a, b) => b.n - a.n).slice(0, 5);
	const hour = Math.floor(now / HOUR) * HOUR;
	const hours = Array.from({ length: 48 }, (_, i) => hour - (47 - i) * HOUR);
	const hourly = new Map((db.query("SELECT hour, SUM(view_hours.views) AS n FROM view_hours JOIN videos ON videos.id = view_hours.video_id WHERE videos.user_id = ?1 AND (?2 = '' OR videos.id = ?2) GROUP BY hour").all(userId, video) as { hour: number; n: number }[]).map((row) => [row.hour, row.n]));
	return {
		audience: audienceOf(userId).filter((row) => row.day >= since && (!video || row.video === video)),
		dates,
		daily,
		period,
		totalSubscribers: (db.query("SELECT COUNT(*) AS n FROM subscriptions WHERE channel_user_id = ?").get(userId) as { n: number }).n,
		top,
		hours,
		hourViews: hours.map((at) => hourly.get(at) ?? 0),
	};
}
type Stats = ReturnType<typeof stats>;

const SOURCES: Record<string, string> = { SUBSCRIBER: "Browse features", YT_SEARCH: "YouTube search", YT_RELATED: "Suggested videos", YT_CHANNEL: "Channel pages", PLAYLIST: "Playlists", SHORTS: "Shorts feed", EXT_URL: "External", NO_LINK_OTHER: "Direct or unknown", YT_OTHER_PAGE: "Other YouTube features" };
const DEVICES: Record<string, string> = { DESKTOP: "Computer", MOBILE: "Mobile phone", TABLET: "Tablet", TV: "TV" };
const regions = new Intl.DisplayNames(["en"], { type: "region" });
const ageLabel = (id: string) => `${id.slice(4).replace("_", "–").replace(/–$/, "+")} years`;

// Each value's share of the total, biggest first. Rows with nothing for the field are left out.
function shares(rows: AudienceRow[], field: "source" | "device" | "country" | "age" | "gender", label: (id: string) => string, by: "views" | "watchMs" = "views") {
	const known = rows.filter((row) => row[field] && row[by] > 0);
	const whole = sum(known.map((row) => row[by]));
	return [...new Set(known.map((row) => row[field]))]
		.map((id) => ({ label: label(id), part: sum(known.filter((row) => row[field] === id).map((row) => row[by])) / whole }))
		.sort((a, b) => b.part - a.part)
		.slice(0, 5)
		.map((share) => `${share.label} · ${percentText(share.part * 100)}`);
}

// The text rows a card shows, for cards the template only has as "Not enough data".
function cardRows(headline: string, data: Stats) {
	const source = (id: string) => SOURCES[id] ?? id;
	const gender = (id: string) => GENDERS[id as keyof typeof GENDERS] ?? id;
	if (headline === "Top content" || headline === "Top videos") return data.top.map((video) => `${video.title.slice(0, 40)} · ${number(video.n)}`);
	if (headline.startsWith("How viewers find your")) return shares(data.audience, "source", source);
	if (headline === "Top demographics") return [...shares(data.audience, "age", ageLabel).slice(0, 2), ...shares(data.audience, "gender", gender).slice(0, 2)];
	if (headline === "Age") return shares(data.audience, "age", ageLabel);
	if (headline === "Gender") return shares(data.audience, "gender", gender);
	if (headline === "Top geographies") return shares(data.audience, "country", (id) => regions.of(id) ?? id);
	if (headline === "Device type") return shares(data.audience, "device", (id) => DEVICES[id] ?? id, "watchMs");
	return [];
}

function axisTicks(max: number) {
	const step = Math.max(1, Math.ceil(max / 3));
	return [0, 1, 2, 3].map((i) => ({ value: i * step, label: number(i * step) }));
}

function hourLabel(at: number, now: number) {
	const start = new Date(at);
	const back = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / DAY);
	const day = back === 0 ? "Today" : back === 1 ? "Yesterday" : start.toLocaleDateString("en-US", { weekday: "long" });
	const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
	return `${day}, ${clock(at)} – ${clock(at + HOUR)}`;
}

// Writes one series (points, axis, hover cards) into a chart, keeping the template's hover card shape.
function fillChart(chart: Node, domains: number[], values: number[], labels: string[], name: string, print = number) {
	const hover = chart.dataHovercards[0];
	const point = chart.series[0].dataPoints[0];
	chart.series[0].dataPoints = domains.map((domain, i) => ({ ...point, domain, measure: values[i] }));
	chart.primaryMeasureAxis.ticks = axisTicks(Math.max(...values));
	if (chart.domainAxis) chart.domainAxis.ticks = [0, domains.length - 1].map((i) => ({ value: domains[i], label: labels[i] }));
	chart.dataHovercards = domains.map((domain, i) => {
		const card = structuredClone(hover);
		card.domainValue = domain;
		card.hovercard.hoverCardViewModel.title.content = labels[i];
		card.hovercard.hoverCardViewModel.metric.simpleMetricViewModel.value.content = print(values[i]);
		card.accessibilityLabel = name ? `${labels[i]}, ${name}: ${print(values[i])}` : `${labels[i]}, ${print(values[i])}`;
		return card;
	});
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
function setMetric(node: Node, text: string) {
	each(node, (parent, key, value) => {
		// Hover cards inside charts have their own values.
		if (key === "simpleMetricViewModel" && !("title" in parent)) value.value.content = text;
		if (key === "metric" && parent.title) value.simpleMetricViewModel.value = { ...value.simpleMetricViewModel.value };
	});
}

function fillCard(card: Node, data: Stats, days: number, now: number) {
	const headline: string = card.topContent?.sectionHeaderViewModel?.headline?.content ?? "";
	const sublabel = card.topContent?.sectionHeaderViewModel?.sublabel;
	if (sublabel?.content.includes("Last 28 days")) sublabel.content = sublabel.content.replace("Last 28 days", periodLabel(days));

	let chart: Node | undefined;
	let bars: Node | undefined;
	each(card.bodyContent, (_, key, value) => {
		if (key === "lineChartViewModel") chart = value;
		if (key === "barChartViewModel") bars = value;
	});
	const name: string = chart?.series[0].label ?? headline;
	const [pick, print] = MEASURES[name] ?? [];

	if (name === "Total subscribers") setMetric(card.bodyContent, number(data.totalSubscribers));
	else if (pick) setMetric(card.bodyContent, print!(pick(data.period)));
	if (bars) {
		setMetric(card.bodyContent, number(sum(data.hourViews)));
		fillChart(bars, data.hours, data.hourViews, data.hours.map((at) => hourLabel(at, now)), "");
	}
	if (chart) {
		const series = data.daily.map((day) => (pick ? pick(day) : 0));
		fillChart(chart, data.dates, series, data.dates.map(dateLabel), name, print);
	}
	each(card.bodyContent, (_, key, value) => {
		if (key !== "funnelViewModel") return;
		const { period } = data;
		const rows = [number(period.impressions), percentText(period.clickRate), number(Math.min(period.views, period.impressions)), durationText(period.averageMs / 1000), hoursText(period.watchMs / HOUR)];
		value.rows.forEach((row: Node, i: number) => (row.formattedValue.content = rows[i] ?? row.formattedValue.content));
	});
	// The template only has the empty state for these lists, so the rows are written as paragraphs.
	const rows = cardRows(headline, data);
	if (rows.length) {
		each(card.bodyContent, (_, key, value) => {
			if (key !== "basicContentViewModel") return;
			const [empty] = value.paragraphs;
			value.paragraphs = rows.map((content) => {
				const row = structuredClone(empty);
				row.text.content = content;
				for (const run of row.text.styleRuns ?? []) run.length = row.text.content.length;
				return row;
			});
		});
	}
}

function fill(node: Node, page: Page, userId: string, days: number, now: number, video: string) {
	const data = stats(userId, days, now, video);
	each(node, (_, key, value) => {
		if (key === "cardViewModel") fillCard(value, data, days, now);
		if (key === "timedCommand") {
			value.command.continuationCommand.token = `meow:realtime:${page}:${video}`;
			value.timeoutMs = 60_000;
		}
		// Period chips: only the ones that map to a number of days.
		if (key === "listViewModel") value.listItems = value.listItems.filter((item: Node) => /^(365 days|Lifetime)$/.test(item.listItemViewModel?.title.content));
	});
}

// A period button reloads the whole section it sits in.
function wirePeriods(section: Node, page: Page, days: number, video: string) {
	const target = section.targetId;
	if (!target) return;
	each(section, (_, key, value) => {
		if (key !== "chipViewModel" && key !== "listItemViewModel") return;
		const label: string = value.text ?? value.title.content;
		const picked = label === "Lifetime" ? 0 : Number(label.match(/^(\d+) days$/)?.[1] ?? NaN);
		if (Number.isNaN(picked)) return;
		if (key === "chipViewModel") value.selected = picked === days;
		each(value, (_, key, command) => {
			if (key !== "continuationCommand") return;
			command.token = `meow:${page}:${picked}:${video}`;
			command.command.showReloadUiCommand.targetId = target;
		});
	});
}

function build(page: Page, userId: string, channelId: string, days: number, now: number, video: string) {
	const source = JSON.stringify(load()[page]).replaceAll("@CHANNELBARE@", channelId.slice(2)).replaceAll("@CHANNEL@", channelId);
	const response: Node = JSON.parse(source);
	fill(response, page, userId, days, now, video);
	const results = response.contents.singleColumnBrowseResultsRenderer;
	const sections: Node[] = results.tabs.find((tab: Node) => tab.tabRenderer.content).tabRenderer.content.sectionListRenderer.contents;
	if (video) {
		// A video gets the key metrics only; the channel's other tabs and sections don't apply to it.
		response.header.pageHeaderRenderer.content.pageHeaderViewModel.title.dynamicTextViewModel.text.content = "Video insights";
		results.tabs = results.tabs.filter((tab: Node) => tab.tabRenderer.content);
		sections.splice(1);
	}
	for (const { itemSectionRenderer } of sections) wirePeriods(itemSectionRenderer, page, days, video);
	return { response, sections };
}

const endpoint = (page: string, video: string) => ({
	commandMetadata: { webCommandMetadata: { url: `/feed/analytics_hub_channel_${page}`, webPageType: "WEB_PAGE_TYPE_BROWSE", apiUrl: "/youtubei/v1/browse" } },
	browseEndpoint: { browseId: `FEanalytics_hub_channel_${page}`, ...(video && { params: `video:${video}` }), navigationType: "BROWSE_NAVIGATION_TYPE_REPLACE_ALL" },
});

export function insightsResolve(url: string) {
	const video = url.match(/\/video\/([\w-]+)\/analytics/)?.[1] ?? "";
	const page = video ? "overview" : ALL.find((name) => new RegExp(`(hub_|analytics_hub_channel_)${name}`).test(url));
	return page && { endpoint: endpoint(page, video) };
}

export function insightsBrowse(userId: string, channelId: string, body: Node, origin = "", now = Date.now()): Node | undefined {
	const browse = PAGES.find((name) => body.browseId === `FEanalytics_hub_channel_${name}`);
	if (body.browseId === "FEanalytics_hub_channel_research") return researchPage(channelId);
	if (browse) return build(browse, userId, channelId, 28, now, String(body.params ?? "").match(/^video:(.+)$/)?.[1] ?? "").response;

	const [prefix, kind, argument, video = ""] = String(body.continuation ?? "").split(":");
	if (prefix !== "meow") return;
	if (kind === "research") return researchResults(userId, body, origin);
	if (kind === "realtime") {
		const response = JSON.parse(JSON.stringify(load().realtime).replaceAll("@CHANNEL@", channelId));
		fill(response, "overview", userId, 28, now, video);
		return response;
	}
	const page = PAGES.find((name) => name === kind);
	const days = Number(argument);
	if (!page || ![0, 7, 28, 90, 365].includes(days)) return;
	const section = build(page, userId, channelId, days, now, video).sections.map((s) => s.itemSectionRenderer).find((s) => s.targetId);
	if (!section) return;
	const reload = (slot: string, continuationItems: unknown[]) => ({ reloadContinuationItemsCommand: { targetId: section.targetId, continuationItems, slot: `RELOAD_CONTINUATION_SLOT_${slot}` } });
	return { onResponseReceivedActions: [reload("HEADER", [section.header]), reload("BODY", section.contents)] };
}
