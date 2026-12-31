import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { openPostgres } from "./postgres";

const databasePath = resolve(Bun.env.DATABASE_PATH ?? "data/meowtube.sqlite");
export const mediaDirectory = resolve(Bun.env.MEDIA_DIR ?? "media");
mkdirSync(mediaDirectory, { recursive: true });

// SQLite by default; DATABASE_URL switches to PostgreSQL, which the Docker setup uses.
const postgres = Bun.env.DATABASE_URL;
if (!postgres) mkdirSync(dirname(databasePath), { recursive: true });
export const db = postgres ? (openPostgres(postgres) as unknown as Database) : new Database(databasePath, { create: true });
if (!postgres) db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
// The services start together, so only one may change the tables at a time.
else db.exec("SELECT pg_advisory_lock(1)");
db.exec(`
	CREATE TABLE IF NOT EXISTS users (
		id TEXT PRIMARY KEY,
		username TEXT NOT NULL COLLATE NOCASE UNIQUE,
		password_hash TEXT NOT NULL,
		created_at TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS sessions (
		token_hash TEXT PRIMARY KEY,
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		expires_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);
	CREATE TABLE IF NOT EXISTS videos (
		id TEXT PRIMARY KEY,
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		title TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '',
		file_name TEXT NOT NULL UNIQUE,
		content_type TEXT NOT NULL,
		file_size INTEGER NOT NULL,
		created_at TEXT NOT NULL
	);
	CREATE INDEX IF NOT EXISTS videos_created_at ON videos(created_at DESC);
	CREATE TABLE IF NOT EXISTS studio_upload_sessions (
		id TEXT PRIMARY KEY,
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		file_name TEXT NOT NULL,
		content_type TEXT NOT NULL,
		expected_size INTEGER NOT NULL DEFAULT 0,
		received_size INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		finished INTEGER NOT NULL DEFAULT 0
	);
	CREATE TABLE IF NOT EXISTS ratings (
		video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		value INTEGER NOT NULL,
		PRIMARY KEY (video_id, user_id)
	);
	CREATE TABLE IF NOT EXISTS comments (
		id TEXT PRIMARY KEY,
		video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		body TEXT NOT NULL,
		created_at TEXT NOT NULL
	);
	CREATE INDEX IF NOT EXISTS comments_video ON comments(video_id, created_at DESC);
	CREATE TABLE IF NOT EXISTS comment_likes (
		comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		PRIMARY KEY (comment_id, user_id)
	);
	CREATE TABLE IF NOT EXISTS subscriptions (
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		channel_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		PRIMARY KEY (user_id, channel_user_id)
	);
	CREATE TABLE IF NOT EXISTS playlists (
		id TEXT PRIMARY KEY,
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		title TEXT NOT NULL,
		created_at TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS playlist_items (
		playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
		video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
		added_at TEXT NOT NULL,
		PRIMARY KEY (playlist_id, video_id)
	);
	CREATE TABLE IF NOT EXISTS not_interested (
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
		PRIMARY KEY (user_id, video_id)
	);
	-- comment_id is '' for a report about the video itself.
	CREATE TABLE IF NOT EXISTS reports (
		id TEXT PRIMARY KEY,
		reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
		comment_id TEXT NOT NULL DEFAULT '',
		reason TEXT NOT NULL,
		created_at TEXT NOT NULL,
		UNIQUE (reporter_id, video_id, comment_id)
	);
	-- No foreign keys: both tables must outlive what they describe.
	CREATE TABLE IF NOT EXISTS report_history (
		id TEXT PRIMARY KEY,
		outcome TEXT NOT NULL,
		action TEXT NOT NULL,
		reason TEXT NOT NULL,
		reporter TEXT NOT NULL,
		author TEXT NOT NULL,
		video_id TEXT NOT NULL,
		title TEXT NOT NULL,
		body TEXT,
		reported_at TEXT NOT NULL,
		handled_by TEXT NOT NULL,
		handled_at TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS strikes (
		id TEXT PRIMARY KEY,
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		kind TEXT NOT NULL,
		reason TEXT NOT NULL,
		video_title TEXT NOT NULL DEFAULT '',
		issued_by TEXT NOT NULL,
		issued_at TEXT NOT NULL,
		expires_at TEXT NOT NULL,
		blocked_until TEXT NOT NULL DEFAULT '',
		retracted_at TEXT NOT NULL DEFAULT '',
		video_id TEXT NOT NULL DEFAULT ''
	);
	CREATE TABLE IF NOT EXISTS audit_log (
		id INTEGER PRIMARY KEY,
		actor TEXT NOT NULL,
		action TEXT NOT NULL,
		target TEXT NOT NULL,
		created_at TEXT NOT NULL
	);
`);

// Added after the first release; ADD COLUMN throws when the column already exists.
for (const column of [
	"studio_upload_sessions ADD COLUMN video_id TEXT",
	"users ADD COLUMN display_name TEXT",
	"users ADD COLUMN handle TEXT",
	"users ADD COLUMN description TEXT NOT NULL DEFAULT ''",
	"users ADD COLUMN links TEXT NOT NULL DEFAULT '[]'",
	"users ADD COLUMN business_email TEXT NOT NULL DEFAULT ''",
	"videos ADD COLUMN privacy TEXT NOT NULL DEFAULT 'VIDEO_PRIVACY_PUBLIC'",
	"videos ADD COLUMN draft INTEGER NOT NULL DEFAULT 0",
	"videos ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0",
	"videos ADD COLUMN has_thumbnail INTEGER NOT NULL DEFAULT 0",
	"videos ADD COLUMN views INTEGER NOT NULL DEFAULT 0",
	"comments ADD COLUMN parent_id TEXT",
	"subscriptions ADD COLUMN created_at TEXT NOT NULL DEFAULT ''",
	"users ADD COLUMN notifications_seen_at TEXT NOT NULL DEFAULT ''",
	"users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0",
	"users ADD COLUMN banned INTEGER NOT NULL DEFAULT 0",
	"users ADD COLUMN badge TEXT NOT NULL DEFAULT ''",
	"strikes ADD COLUMN video_id TEXT NOT NULL DEFAULT ''",
	"strikes ADD COLUMN prior_privacy TEXT NOT NULL DEFAULT ''",
	"strikes ADD COLUMN blocked_countries TEXT NOT NULL DEFAULT ''",
	"strikes ADD COLUMN appeal_status TEXT NOT NULL DEFAULT ''",
	"strikes ADD COLUMN appeal_text TEXT NOT NULL DEFAULT ''",
	"videos ADD COLUMN is_short INTEGER NOT NULL DEFAULT 0",
	"users ADD COLUMN studio_settings TEXT NOT NULL DEFAULT '{}'",
	"users ADD COLUMN birth_year INTEGER",
	"users ADD COLUMN gender TEXT NOT NULL DEFAULT ''",
	"users ADD COLUMN country TEXT NOT NULL DEFAULT ''",
	"users ADD COLUMN partner INTEGER NOT NULL DEFAULT 0",
	"users ADD COLUMN coins INTEGER NOT NULL DEFAULT 0",
	"users ADD COLUMN pronouns TEXT NOT NULL DEFAULT ''",
	"videos ADD COLUMN license TEXT NOT NULL DEFAULT ''",
	"comments ADD COLUMN hearted INTEGER NOT NULL DEFAULT 0",
	"comments ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
]) {
	try { db.exec(`ALTER TABLE ${column}`); } catch {}
}

// People a channel's owner hid: only they still see their comments there.
db.exec("CREATE TABLE IF NOT EXISTS hidden_users (channel_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (channel_user_id, user_id))");

db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
db.exec("CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, uses INTEGER NOT NULL, created_at TEXT NOT NULL)");
try { db.exec("ALTER TABLE users ADD COLUMN is_moderator INTEGER NOT NULL DEFAULT 0"); } catch {}

// What an admin removed, so its address can still say why nothing is there.
db.exec("CREATE TABLE IF NOT EXISTS removed_videos (id TEXT PRIMARY KEY)");
db.exec("CREATE TABLE IF NOT EXISTS posts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, created_at TEXT NOT NULL)");
db.exec("CREATE TABLE IF NOT EXISTS post_likes (post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (post_id, user_id))");
try { db.exec("ALTER TABLE videos ADD COLUMN settings TEXT NOT NULL DEFAULT '{}'"); } catch {}

// Views by day, for Studio's charts. Views counted before this existed are put on the upload date.
db.exec(`
	-- Watch time and thumbnail impressions, per viewer ("" when signed out).
	CREATE TABLE IF NOT EXISTS engagement (video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE, day TEXT NOT NULL, viewer TEXT NOT NULL, watch_ms INTEGER NOT NULL, impressions INTEGER NOT NULL, PRIMARY KEY (video_id, day, viewer));
	CREATE TABLE IF NOT EXISTS audience (video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE, day TEXT NOT NULL, device TEXT NOT NULL, source TEXT NOT NULL, country TEXT NOT NULL, age TEXT NOT NULL, gender TEXT NOT NULL, views INTEGER NOT NULL, watch_ms INTEGER NOT NULL, PRIMARY KEY (video_id, day, device, source, country, age, gender));
	CREATE TABLE IF NOT EXISTS view_hours (video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE, hour INTEGER NOT NULL, views INTEGER NOT NULL, PRIMARY KEY (video_id, hour));
	CREATE TABLE IF NOT EXISTS view_days (video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE, day TEXT NOT NULL, views INTEGER NOT NULL, PRIMARY KEY (video_id, day));
	INSERT INTO view_days SELECT id, substr(created_at, 1, 10), views FROM videos WHERE views > 0 AND NOT EXISTS (SELECT 1 FROM view_days);
`);

// Posts other people write on a channel; NULL means the author's own.
try { db.exec("ALTER TABLE posts ADD COLUMN channel_id TEXT REFERENCES users(id) ON DELETE CASCADE"); } catch {}
// extra is what is attached to a post; created_at in the future means scheduled. A like is 1, a dislike -1.
for (const column of ["posts ADD COLUMN extra TEXT NOT NULL DEFAULT '{}'", "posts ADD COLUMN archived INTEGER NOT NULL DEFAULT 0", "post_likes ADD COLUMN value INTEGER NOT NULL DEFAULT 1"]) {
	try { db.exec(`ALTER TABLE ${column}`); } catch {}
}
db.exec("CREATE TABLE IF NOT EXISTS post_votes (post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, choice INTEGER NOT NULL, PRIMARY KEY (post_id, user_id))");
// Comments and reports sit on posts too, so their video_id can't require a video. SQLite can only drop that by rebuilding the table.
for (const name of ["comments", "reports"]) {
	if (postgres) {
		db.exec(`ALTER TABLE ${name} DROP CONSTRAINT IF EXISTS ${name}_video_id_fkey`);
		continue;
	}
	const { sql } = db.query("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as { sql: string };
	const freed = sql.replace("REFERENCES videos(id) ON DELETE CASCADE", "");
	if (freed === sql) continue;
	db.exec("PRAGMA foreign_keys = OFF");
	db.transaction(() => db.exec(`${freed.replace(name, `${name}_new`)}; INSERT INTO ${name}_new SELECT * FROM ${name}; DROP TABLE ${name}; ALTER TABLE ${name}_new RENAME TO ${name}`))();
	db.exec("PRAGMA foreign_keys = ON");
}
// SQLite numbers rows by itself; some lists use that to order rows written in the same millisecond.
if (postgres) {
	for (const name of ["posts", "comments", "playlist_items", "strikes"]) db.exec(`ALTER TABLE ${name} ADD COLUMN rowid BIGSERIAL`);
	db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower ON users (lower(username))");
	// The queries only ever ask SQLite's strftime for the time now, written as the app writes timestamps.
	db.exec(`CREATE OR REPLACE FUNCTION strftime(format text, at text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$`);
}
db.exec(`
	CREATE INDEX IF NOT EXISTS comments_video ON comments(video_id, created_at DESC);
	-- What a comment or report can be on. user_id runs the page it is on; author_id made it.
	${postgres ? "CREATE OR REPLACE VIEW" : "CREATE VIEW IF NOT EXISTS"} targets AS
		SELECT id, user_id, user_id AS author_id, title, 'video' AS kind FROM videos
		UNION ALL SELECT id, coalesce(channel_id, user_id), user_id, substr(body, 1, 100), 'post' FROM posts;
`);
// What was said on a video or post goes with it.
db.exec(postgres ? `
	CREATE OR REPLACE FUNCTION drop_discussion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
		DELETE FROM comments WHERE video_id = OLD.id; DELETE FROM reports WHERE video_id = OLD.id; RETURN OLD; END $$;
	CREATE OR REPLACE TRIGGER videos_gone AFTER DELETE ON videos FOR EACH ROW EXECUTE FUNCTION drop_discussion();
	CREATE OR REPLACE TRIGGER posts_gone AFTER DELETE ON posts FOR EACH ROW EXECUTE FUNCTION drop_discussion();
	SELECT pg_advisory_unlock(1);
` : `
	CREATE TRIGGER IF NOT EXISTS videos_gone AFTER DELETE ON videos BEGIN
		DELETE FROM comments WHERE video_id = old.id; DELETE FROM reports WHERE video_id = old.id; END;
	CREATE TRIGGER IF NOT EXISTS posts_gone AFTER DELETE ON posts BEGIN
		DELETE FROM comments WHERE video_id = old.id; DELETE FROM reports WHERE video_id = old.id; END;
`);
