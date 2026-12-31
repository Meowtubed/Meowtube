// Instance settings, changed from the admin panel. Read from the database each time, so every service sees a change.
import { db } from "./db";

export const DEFAULT_SOURCE_URL = "https://github.com/Meowtubed/Meowtube";
const DEFAULTS = {
	signup: "open",
	videoMb: 500,
	videoMinutes: 0,
	maintenance: false,
	maintenanceMessage: "",
	shorts: true,
	posts: true,
	comments: true,
	coins: true,
	blockedWords: "",
	blockedNames: "",
	backupHours: 0,
	backupKeep: 7,
	source_url: DEFAULT_SOURCE_URL,
};
export type Settings = typeof DEFAULTS;

export function settings(): Settings {
	const stored = new Map((db.query("SELECT key, value FROM settings").all() as { key: string; value: string }[]).map((row) => [row.key, row.value]));
	return Object.fromEntries(Object.entries(DEFAULTS).map(([key, fallback]) => {
		const value = stored.get(key);
		return [key, value === undefined ? fallback : typeof fallback === "number" ? Number(value) : typeof fallback === "boolean" ? value === "1" : value];
	})) as Settings;
}

export function save(values: Partial<Settings>) {
	for (const [key, value] of Object.entries(values)) {
		db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
	}
}

export const sourceUrl = () => settings().source_url;

// Empty goes back to the default. Only web addresses, because the link is on every page.
export function setSourceUrl(input: string): boolean {
	const url = input.trim();
	if (!url) db.query("DELETE FROM settings WHERE key = 'source_url'").run();
	else if (url.length > 500 || !/^https?:$/.test(URL.parse(url)?.protocol ?? "")) return false;
	else save({ source_url: url });
	return true;
}

const entries = (list: string) => list.split(/[\n,]/).map((entry) => entry.trim().toLowerCase()).filter(Boolean);

// Whole words only, so blocking "ass" leaves "class" alone.
export function hasBlockedWord(...texts: unknown[]): boolean {
	const words = entries(settings().blockedWords);
	if (!words.length) return false;
	const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\p{N}])`, "iu");
	return texts.some((text) => typeof text === "string" && pattern.test(text.normalize("NFKC")));
}

// A username, handle or channel name nobody may take.
export const blockedName = (name: string) => entries(settings().blockedNames).includes(name.trim().toLowerCase()) || hasBlockedWord(name.replace(/[_.-]+/g, " "));
