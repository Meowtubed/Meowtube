import { audienceOf } from "./audience";
import { db } from "./db";
import { DAY, facts, today, total, type Fact } from "./metrics";

// Advanced mode asks for tables: which metrics, grouped by which dimensions, over which dates.
// shortcut: impressions, viewers and subscribers are only known by day and video, so they read 0 in audience breakdowns.

type Node = Record<string, any>;

const METRICS: Record<string, [column: "counts" | "milliseconds" | "percentages", value: (t: ReturnType<typeof total>) => number]> = {
	EXTERNAL_VIEWS: ["counts", (t) => t.views],
	EXTERNAL_WATCH_TIME: ["milliseconds", (t) => t.watchMs],
	AVERAGE_WATCH_TIME: ["milliseconds", (t) => Math.round(t.averageMs)],
	SUBSCRIBERS_NET_CHANGE: ["counts", (t) => t.subscribers],
	SUBSCRIBERS_GAINED: ["counts", (t) => t.subscribers],
	VIDEO_THUMBNAIL_IMPRESSIONS: ["counts", (t) => t.impressions],
	VIDEO_THUMBNAIL_IMPRESSIONS_VTR: ["percentages", (t) => t.clickRate],
	UNIQUE_VIEWERS: ["counts", (t) => t.viewers],
};

// Breakdowns that come from the audience records, and the field each one reads.
const AUDIENCE: Record<string, "country" | "age" | "gender" | "source" | "device"> = { COUNTRY: "country", VIEWER_AGE: "age", VIEWER_GENDER: "gender", TRAFFIC_SOURCE_TYPE: "source", DEVICE_PLATFORM_TYPE: "device" };

const dateId = (day: string) => Number(day.replaceAll("-", ""));
const dayOf = (id: number) => String(id).replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3");

function range(timeRange: Node | undefined, now: number) {
	const ids = timeRange?.dateIdRange;
	const latest = Date.parse(today(now));
	const from = ids ? Date.parse(dayOf(ids.inclusiveStart)) : latest - 27 * DAY;
	let to = ids ? Date.parse(dayOf(ids.exclusiveEnd)) : latest + DAY;
	// Studio's "last N days" stop at yesterday; a small instance would look empty, so today is included.
	if (to >= latest) to = latest + DAY;
	const days: string[] = [];
	for (let at = from; at < to && days.length < 3700; at += DAY) days.push(new Date(at).toISOString().slice(0, 10));
	return days;
}

function table(query: Node, daily: Fact[], audience: Fact[], videos: string[], now: number) {
	const dimensions: string[] = (query.dimensions ?? []).map((d: Node) => d.type);
	const filters: [string, string[]][] = (query.restricts ?? []).filter((r: Node) => AUDIENCE[r.dimension?.type]).map((r: Node) => [AUDIENCE[r.dimension.type], r.inValues]);
	const all = filters.length || dimensions.some((type) => AUDIENCE[type]) ? audience.filter((row) => filters.every(([field, allowed]) => allowed.includes((row as Node)[field]))) : daily;
	const days = range(query.timeRange, now);
	const only: string[] | undefined = query.restricts?.find((r: Node) => r.dimension?.type === "VIDEO")?.inValues;
	const inRange = new Set(days);
	const rows = all.filter((f) => inRange.has(f.day) && (!only || only.includes(f.video)));

	// One group per combination of the requested dimensions, including empty ones.
	let groups: { keys: (string | number)[]; rows: Fact[] }[] = [{ keys: [], rows }];
	for (const dimension of dimensions) {
		const field = AUDIENCE[dimension];
		const values: string[] = dimension === "DAY" ? days : dimension === "VIDEO" ? (only ?? videos) : field ? [...new Set(rows.map((row) => (row as Node)[field] as string))].filter(Boolean) : [];
		groups = groups.flatMap((group) => values.map((value) => ({
			keys: [...group.keys, dimension === "DAY" ? dateId(value) : value],
			rows: group.rows.filter((f) => (field ? (f as Node)[field] : dimension === "DAY" ? f.day : f.video) === value),
		})));
	}
	const values = groups.map((group) => ({ keys: group.keys, total: total(group.rows) }));
	const all_ = total(rows);

	const order = query.orders?.[0];
	if (order?.metric && METRICS[order.metric.type]) {
		const pick = METRICS[order.metric.type][1];
		const sign = order.direction?.endsWith("DESC") ? -1 : 1;
		values.sort((a, b) => sign * (pick(a.total) - pick(b.total)));
	}
	const page = query.limit ? values.slice(query.limit.pageOffset ?? 0, (query.limit.pageOffset ?? 0) + query.limit.pageSize) : values;

	return {
		dimensionColumns: dimensions.length ? dimensions.map((type, i) => ({
			dimension: { type },
			[type === "DAY" ? "dateIds" : "strings"]: { values: page.map((row) => row.keys[i]) },
			columnAnomalies: {},
		})) : undefined,
		metricColumns: (query.metrics ?? []).map((metric: Node) => {
			const [column, pick] = METRICS[metric.type] ?? ["counts", () => 0];
			const share = !!metric.asPercentagesOfTotal;
			const numbers = page.map((row) => (share ? (pick(all_) ? (pick(row.total) / pick(all_)) * 100 : 0) : pick(row.total)));
			return {
				metric: { type: metric.type, asPercentagesOfTotal: share, includeTotal: !!metric.includeTotal, cumulative: false },
				columnAnomalies: {},
				// The table's Total row reads `total`.
				[share ? "percentages" : column]: { values: numbers, ...(metric.includeTotal && { total: pick(all_) }) },
			};
		}),
	};
}

// "Live subscriber count": the total now, and how it stood at the end of each day.
// shortcut: unsubscribing deletes the row, so past days only count people still subscribed; keep a log if losses need to show.
const PERIODS: Record<string, number> = { WEEK: 7, FOUR_WEEKS: 28, QUARTER: 90, YEAR: 365, LIFETIME: 365 };

function subscribers(userId: string, timePeriod: Node | undefined, now: number) {
	const length = PERIODS[String(timePeriod?.timePeriodType).replace("ANALYTICS_TIME_PERIOD_TYPE_", "")] ?? 28;
	const latest = Date.parse(today(now));
	const days = timePeriod?.dateIdRange ? range(timePeriod, now) : Array.from({ length }, (_, i) => new Date(latest - (length - 1 - i) * DAY).toISOString().slice(0, 10));
	// Rows from before subscriptions were dated have no time and count for every day.
	const joined = (db.query("SELECT created_at FROM subscriptions WHERE channel_user_id = ?").all(userId) as { created_at: string }[])
		.map((row) => (row.created_at ? today(Date.parse(row.created_at)) : ""));
	return {
		cumulativeSubscribersCardData: {
			lifetimeTotal: String(joined.length),
			tableData: {
				dimensionColumns: [{ dimension: { type: "DAY" }, dateIds: { values: days.map(dateId) }, columnAnomalies: {} }],
				metricColumns: [{ metric: { type: "SUBSCRIBERS_NET_CHANGE", cumulative: true }, counts: { values: days.map((day) => joined.filter((at) => at <= day).length) }, columnAnomalies: {} }],
			},
		},
	};
}

export function analyticsJoin(userId: string, nodes: Node[], describeVideo: (id: string) => object | undefined, now = Date.now()) {
	const all = facts(userId);
	const audience: Fact[] = audienceOf(userId).map((row) => ({ ...row, impressions: 0, viewers: [], subscribers: 0 }));
	const videos = (db.query("SELECT id FROM videos WHERE user_id = ? AND draft = 0 ORDER BY created_at DESC").all(userId) as { id: string }[]).map((v) => v.id);
	const listed = new Set<string>();
	const results = nodes.map((node) => {
		const cards = node.value?.getCards;
		const card = cards?.cardConfigs?.find((config: Node) => config.cumulativeSubscribersCardConfig);
		// Studio files a card under the config it asked with, so that is echoed back.
		if (card) return { key: node.key, value: { getCards: { cards: [{ config: card, ...subscribers(userId, cards.screenConfig?.timePeriod, now) }] } } as Node };
		if (!node.value?.query) return { key: node.key, value: {} as Node };
		const resultTable = table(node.value.query, all, audience, videos, now);
		for (const column of resultTable.dimensionColumns ?? []) if (column.dimension.type === "VIDEO") for (const id of (column as Node).strings.values) listed.add(id);
		return { key: node.key, value: { resultTable } as Node };
	});
	// The rows' titles and thumbnails.
	nodes.forEach((node, i) => {
		if (node.value?.getCreatorVideos) results[i].value = { getCreatorVideos: { videos: [...listed].map(describeVideo).filter(Boolean) } };
		if (node.value?.getCreatorChannels) results[i].value = { getCreatorChannels: {} };
	});
	return { results };
}
