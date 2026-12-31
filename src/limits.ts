// Request limits by address.
// shortcut: counted in memory, so each service counts on its own and a restart forgets. Move to the database if that stops being enough.
const hits = new Map<string, { n: number; until: number }>();

export function take(key: string, max: number, minutes: number, now = Date.now()): boolean {
	let entry = hits.get(key);
	if (!entry || entry.until <= now) {
		if (hits.size > 10_000) for (const [old, { until }] of hits) if (until <= now) hits.delete(old);
		hits.set(key, entry = { n: 0, until: now + minutes * 60_000 });
	}
	return ++entry.n <= max;
}

// What is limited: [path, name, how many, in how many minutes].
const RULES: [RegExp, string, number, number][] = [
	[/^\/api\/sessions$/, "sign-in", 20, 15],
	[/^\/api\/accounts$/, "sign-up", 10, 60],
	[/^\/youtubei\/v1\/comment\/create_comment(_reply)?$/, "comment", 30, 5],
	[/^\/youtubei\/v1\/backstage\/create_post$/, "post", 20, 15],
	[/^\/youtubei\/v1\/flag\/flag$/, "report", 30, 60],
	[/^(\/api\/videos|\/upload\/studio)$/, "upload", 30, 60],
];

export function limited(method: string, path: string, address: string): boolean {
	const rule = method === "POST" ? RULES.find(([pattern]) => pattern.test(path)) : undefined;
	return Boolean(rule) && !take(`${rule![1]} ${address}`, rule![2], rule![3]);
}

// A proxy on this machine or private network appends the real address; anyone connecting directly could have made the header up.
export function clientAddress(socket: string, forwarded: string | null): string {
	const proxy = /^(::ffff:)?(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$|^f[cd]/i.test(socket);
	return (proxy && forwarded?.split(",").at(-1)?.trim()) || socket;
}
