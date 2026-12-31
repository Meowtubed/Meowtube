import { expect, test } from "bun:test";

test("with a domain, Studio is the studio subdomain and both share the session cookie", async () => {
	const script = `const o = await import("./src/origins.ts");
		const main = new URL("https://meow.example/x"), studio = new URL("https://studio.meow.example/");
		console.log(JSON.stringify([o.isStudio(main), o.isStudio(studio), o.studioOrigin(main.origin), o.siteOrigin(studio.origin), o.cookieDomain(studio), o.cookieDomain(new URL("http://10.0.0.2/"))]));`;
	const run = (env: Record<string, string>) => JSON.parse(Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, ...env } }).stdout.toString());
	expect(run({ SITE_DOMAIN: "meow.example" })).toEqual([false, true, "https://studio.meow.example", "https://meow.example", "; Domain=meow.example", ""]);
});
