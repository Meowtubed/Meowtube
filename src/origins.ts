// Where the two sites are: by port on one host, or, with SITE_DOMAIN set, at DOMAIN and studio.DOMAIN.
const DOMAIN = Bun.env.SITE_DOMAIN?.toLowerCase();
const PORT = String(Number(Bun.env.PORT ?? 3000));
const STUDIO_PORT = String(Number(Bun.env.STUDIO_PORT ?? 3001));

export const isStudio = (url: URL) => (DOMAIN ? url.hostname === `studio.${DOMAIN}` : url.port === STUDIO_PORT);

function at(origin: string, studio: boolean): string {
	const url = new URL(origin);
	if (DOMAIN) url.hostname = studio ? `studio.${DOMAIN}` : DOMAIN;
	else url.port = studio ? STUDIO_PORT : PORT;
	return url.origin;
}
export const siteOrigin = (origin: string) => at(origin, false);
export const studioOrigin = (origin: string) => at(origin, true);

// The two names need one session cookie. On localhost the ports already share it.
export const cookieDomain = (url: URL) => (DOMAIN && (url.hostname === DOMAIN || url.hostname === `studio.${DOMAIN}`) ? `; Domain=${DOMAIN}` : "");
