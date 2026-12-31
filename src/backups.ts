// Copies of the database on a schedule. Uploaded files are not in them; copy the media folder separately.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { db } from "./db";
import { settings } from "./settings";

export const backupDirectory = resolve(Bun.env.BACKUP_DIR ?? join(dirname(Bun.env.DATABASE_PATH ?? "data/meowtube.sqlite"), "backups"));
const NAME = /^meowtube-.*\.(sqlite|dump)$/;

export function listBackups(): { name: string; size: number; at: number }[] {
	if (!existsSync(backupDirectory)) return [];
	return readdirSync(backupDirectory).filter((name) => NAME.test(name)).map((name) => {
		const { size, mtimeMs } = statSync(join(backupDirectory, name));
		return { name, size, at: mtimeMs };
	}).sort((a, b) => b.name.localeCompare(a.name));
}

export async function backUp(): Promise<string> {
	mkdirSync(backupDirectory, { recursive: true });
	const url = Bun.env.DATABASE_URL;
	const name = `meowtube-${new Date().toISOString().replace(/[:.]/g, "-")}.${url ? "dump" : "sqlite"}`;
	const part = join(backupDirectory, `${name}.part`);
	try {
		if (!url) db.query("VACUUM INTO ?").run(part);
		else {
			const child = Bun.spawn(["pg_dump", "--format=custom", "--file", part, url], { stdout: "ignore", stderr: "pipe" });
			const [error, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
			if (code !== 0) throw new Error(`pg_dump failed: ${error.trim()}`);
		}
		renameSync(part, join(backupDirectory, name));
	} finally {
		rmSync(part, { force: true });
	}
	for (const old of listBackups().slice(Math.max(1, settings().backupKeep))) rmSync(join(backupDirectory, old.name), { force: true });
	return name;
}

export async function backUpIfDue(now = Date.now()) {
	const hours = settings().backupHours;
	if (hours > 0 && now - (listBackups()[0]?.at ?? 0) >= hours * 3_600_000) await backUp();
}
