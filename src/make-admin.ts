// Usage: bun run admin <username> [--remove]
import { audit } from "./admin";
import { db } from "./db";

const [username, flag] = Bun.argv.slice(2);
const changed = username ? db.query("UPDATE users SET is_admin = ? WHERE lower(username) = lower(?)").run(flag === "--remove" ? 0 : 1, username).changes : 0;
if (changed) audit("command line", flag === "--remove" ? "Removed admin" : "Made admin", `@${username}`);
console.log(changed ? `${username} is ${flag === "--remove" ? "no longer" : "now"} an admin.` : "No such account. Usage: bun run admin <username> [--remove]");
process.exit(changed ? 0 : 1);
