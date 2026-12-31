// PostgreSQL behind the few bun:sqlite calls the app makes (query().get/all/run, exec), used when DATABASE_URL is set.
// The app reads its database synchronously, so this calls libpq directly instead of using an async driver.
// shortcut: one blocking connection per process; a slow query holds that service up. Go async if that starts to show.
import { dlopen, ptr } from "bun:ffi";

type Value = string | number | boolean | null | undefined;

// Everything the app writes in SQLite's dialect that PostgreSQL reads differently.
export function toPostgres(sql: string): string {
	const ignore = /\bINSERT OR IGNORE\b/.test(sql);
	let n = 0;
	const out = sql.split(/('(?:[^']|'')*')/).map((part, i) => (i % 2 ? part : part
		.replace(/\?(\d*)/g, (_, index) => `$${index || ++n}`)
		.replace(/\bINSERT OR IGNORE\b/g, "INSERT")
		.replace(/\binstr\(/g, "strpos(")
		.replace(/\bINTEGER PRIMARY KEY\b/g, "BIGSERIAL PRIMARY KEY")
		// Millisecond timestamps overflow PostgreSQL's 32-bit INTEGER.
		.replace(/\bINTEGER\b/g, "BIGINT")
		.replace(/ COLLATE NOCASE/g, "")
		.replace(/\bADD COLUMN\b/g, "ADD COLUMN IF NOT EXISTS"))).join("");
	return ignore ? `${out} ON CONFLICT DO NOTHING` : out;
}

const LIBRARY = Bun.env.LIBPQ ?? (process.platform === "win32" ? "libpq.dll" : process.platform === "darwin" ? "libpq.dylib" : "libpq.so.5");
const NUMBERS = new Set([20, 21, 23, 700, 701, 1700]);

export function openPostgres(url: string) {
	const { symbols: pq } = dlopen(LIBRARY, {
		PQconnectdb: { args: ["ptr"], returns: "ptr" },
		PQstatus: { args: ["ptr"], returns: "int" },
		PQreset: { args: ["ptr"], returns: "void" },
		PQerrorMessage: { args: ["ptr"], returns: "cstring" },
		PQsetClientEncoding: { args: ["ptr", "ptr"], returns: "int" },
		PQexec: { args: ["ptr", "ptr"], returns: "ptr" },
		PQexecParams: { args: ["ptr", "ptr", "int", "ptr", "ptr", "ptr", "ptr", "int"], returns: "ptr" },
		PQresultStatus: { args: ["ptr"], returns: "int" },
		PQresultErrorMessage: { args: ["ptr"], returns: "cstring" },
		PQntuples: { args: ["ptr"], returns: "int" },
		PQnfields: { args: ["ptr"], returns: "int" },
		PQfname: { args: ["ptr", "int"], returns: "cstring" },
		PQftype: { args: ["ptr", "int"], returns: "u32" },
		PQgetisnull: { args: ["ptr", "int", "int"], returns: "int" },
		PQgetvalue: { args: ["ptr", "int", "int"], returns: "cstring" },
		PQcmdTuples: { args: ["ptr"], returns: "cstring" },
		PQclear: { args: ["ptr"], returns: "void" },
	});
	const text = (value: string) => Buffer.from(`${value.replaceAll("\0", "")}\0`);
	const connection = pq.PQconnectdb(text(url));
	const setUp = () => {
		if (pq.PQstatus(connection) !== 0) throw new Error(`Cannot reach PostgreSQL: ${pq.PQerrorMessage(connection)}`);
		pq.PQsetClientEncoding(connection, text("UTF8"));
		pq.PQclear(pq.PQexec(connection, text("SET client_min_messages = warning")));
	};
	setUp();

	function send(sql: string, values?: Value[]) {
		// A restarted database drops the connection; get a new one before the next statement.
		if (pq.PQstatus(connection) !== 0) {
			pq.PQreset(connection);
			setUp();
		}
		let result;
		if (values) {
			const buffers = values.map((value) => (value === null || value === undefined ? null : text(String(typeof value === "boolean" ? Number(value) : value))));
			const pointers = new BigUint64Array(Math.max(buffers.length, 1));
			buffers.forEach((buffer, i) => { pointers[i] = buffer ? BigInt(ptr(buffer)) : 0n; });
			result = pq.PQexecParams(connection, text(sql), values.length, null, pointers, null, null, 0);
		} else result = pq.PQexec(connection, text(sql));
		const status = pq.PQresultStatus(result);
		if (status !== 1 && status !== 2) {
			const message = String(pq.PQresultErrorMessage(result) || pq.PQerrorMessage(connection));
			pq.PQclear(result);
			throw new Error(`${message.trim()}\nSQL: ${sql.slice(0, 300)}`);
		}
		return result;
	}

	function rows(sql: string, values: Value[]) {
		const result = send(sql, values);
		const fields = Array.from({ length: pq.PQnfields(result) }, (_, i) => ({ name: String(pq.PQfname(result, i)), number: NUMBERS.has(pq.PQftype(result, i)) }));
		const found = Array.from({ length: pq.PQntuples(result) }, (_, row) => Object.fromEntries(fields.map((field, i) => {
			if (pq.PQgetisnull(result, row, i)) return [field.name, null];
			const value = String(pq.PQgetvalue(result, row, i));
			return [field.name, field.number ? Number(value) : value];
		})));
		const changes = Number(String(pq.PQcmdTuples(result)) || 0);
		pq.PQclear(result);
		return { found, changes };
	}

	const statements = new Map<string, string>();
	return {
		exec(sql: string) { pq.PQclear(send(toPostgres(sql))); },
		query(sql: string) {
			let translated = statements.get(sql);
			if (!translated) statements.set(sql, (translated = toPostgres(sql)));
			return {
				all: (...values: Value[]) => rows(translated, values).found,
				get: (...values: Value[]) => rows(translated, values).found[0] ?? null,
				run: (...values: Value[]) => ({ changes: rows(translated, values).changes }),
			};
		},
	};
}
