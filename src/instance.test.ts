import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "meowtube-instance-"));
process.env.DATABASE_PATH ??= join(directory, "test.sqlite");
process.env.MEDIA_DIR ??= join(directory, "media");

const site = "http://localhost:3000";
const post = (path: string, body: object) => new Request(site + path, { method: "POST", body: JSON.stringify(body), headers: { origin: site } });

test("limits count per key and expire, and only a proxy's forwarded address is believed", async () => {
	const { take, limited, clientAddress } = await import("./limits");
	expect([1, 2, 3].map(() => take("k", 2, 1, 0))).toEqual([true, true, false]);
	expect(take("k", 2, 1, 60_000)).toBe(true);
	for (let n = 0; n < 20; n++) expect(limited("POST", "/api/sessions", "9.9.9.9")).toBe(false);
	expect(limited("POST", "/api/sessions", "9.9.9.9")).toBe(true);
	expect(limited("POST", "/api/sessions", "8.8.8.8")).toBe(false);
	expect(limited("GET", "/api/sessions", "9.9.9.9")).toBe(false);
	expect(clientAddress("172.18.0.5", "1.1.1.1, 2.2.2.2")).toBe("2.2.2.2");
	expect(clientAddress("203.0.113.9", "1.1.1.1")).toBe("203.0.113.9");
});

test("sign-up modes, blocked words and names, feature switches, moderators and backups", async () => {
	const { db } = await import("./db");
	const { save, hasBlockedWord, blockedName } = await import("./settings");
	const { localRoute } = await import("./local-app");
	const { addComment } = await import("./social");
	const { addPost } = await import("./posts");
	const { adminRoute } = await import("./admin");
	const { backUp, listBackups } = await import("./backups");
	const join = async (body: object) => (await localRoute(post("/api/accounts", body), site))!;
	const account = (username: string, extra: object = {}) => join({ username, password: "a long password", ...extra });

	try {
		save({ signup: "closed" });
		expect((await account("closed_out")).status).toBe(403);
		save({ signup: "invite", blockedNames: "admin", blockedWords: "darn" });
		db.query("INSERT INTO invites (code, uses, created_at) VALUES ('once', 1, '2026-01-01')").run();
		expect((await account("no_code")).status).toBe(403);
		expect((await account("admin", { invite: "once" })).status).toBe(400);
		const first = await account("invited", { invite: "once" });
		expect(first.status).toBe(201);
		expect((await account("second", { invite: "once" })).status).toBe(403);

		expect([hasBlockedWord("well DARN it"), hasBlockedWord("darning"), blockedName("Admin"), blockedName("darn_cat"), blockedName("administrator")]).toEqual([true, false, true, true, false]);
		const { user } = await first.json() as { user: { id: string } };
		expect(addComment("x", user.id, "darn")).toBeNull();
		expect(addPost(user.id, "darn")).toContain("blocked word");
		save({ comments: false, posts: false });
		expect(addComment("x", user.id, "hello")).toBeNull();
		expect(addPost(user.id, "hello")).toContain("turned off");

		db.query("UPDATE users SET is_moderator = 1 WHERE id = ?").run(user.id);
		const cookie = first.headers.get("set-cookie")!.split(";")[0]!;
		const panel = async (query: string, form?: Record<string, string>) => (await adminRoute(new Request(`${site}/admin${query}`, form ? { method: "POST", body: new URLSearchParams(form), headers: { cookie, origin: site } } : { headers: { cookie } })))!;
		expect(await (await panel("?page=settings")).text()).not.toContain("Sign-up mode");
		expect((await panel("", { action: "settings", section: "signup", signup: "open" })).status).toBe(403);
		expect((await panel("", { action: "promote", id: user.id })).status).toBe(403);
		expect((await panel("", { action: "dismiss", id: "nothing" })).status).toBe(303);

		db.query("UPDATE users SET is_admin = 1, is_moderator = 0 WHERE id = ?").run(user.id);
		expect(await (await panel("?page=settings")).text()).toContain("Sign-up mode");
		expect((await panel("", { action: "settings", section: "uploads", videoMb: "0", videoMinutes: "0" })).headers.get("location")).toContain("bad-uploads");

		save({ backupKeep: 1 });
		await backUp();
		await new Promise((resolve) => setTimeout(resolve, 5));
		const newest = await backUp();
		expect(listBackups().map((b) => b.name)).toEqual([newest]);
	} finally {
		db.query("DELETE FROM settings").run();
	}
// pg_dump is slow to start when the tests run against PostgreSQL.
}, 30_000);
