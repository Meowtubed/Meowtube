import { siteOrigin } from "./origins";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { db, mediaDirectory } from "./db";
import { subscriberCount } from "./social";
import { isActive, strikesOf } from "./strikes";

export const STUDIO_BUNDLE_PATH = "/s/_/creatorstudio/_/js/k=creatorstudio.cs.en.ktft2-TbHxE.es5.O/am=AAAAAAAAAA0AHA/d=1/excm=DlvF1d,FGRJW,G2Wxjc,Hxjlbb,LnzJzc,XL57Ib,core,cyCVld,d2LTxb,gC7wxe,i6Xome,lPWjkb,osTtxe,pe2ojb,vDck1d,vPBhKc,vQucV,zCkKBc/br=1/rs=ABMqQEuLOPqH8RmYtOV_GWDRT_eDcv6fKg/m=core,osTtxe,DlvF1d,LnzJzc,vDck1d,gC7wxe,FGRJW,vPBhKc,G2Wxjc,XL57Ib,pe2ojb,Hxjlbb,lPWjkb,d2LTxb,i6Xome,zCkKBc,cyCVld,vQucV";
export const STUDIO_STYLE_PATH = "/s/_/creatorstudio/_/ss/k=creatorstudio.cs.xDFJS_xFCu4.L.B1.O/am=AAAAAAAAAA0AHA/d=1/br=1/rs=ABMqQEthTFZ_4rUzHj5q6GLwXBOZaOMtnQ/m=core,osTtxe,DlvF1d,LnzJzc,vDck1d,gC7wxe,FGRJW,vPBhKc,G2Wxjc,XL57Ib,pe2ojb,Hxjlbb,lPWjkb,d2LTxb,i6Xome,zCkKBc,cyCVld,vQucV";

const coreFile = resolve("data/studio/core.js");
const pageStyleFile = resolve("data/studio/studio-page.css");
let cachedCore: string | undefined;
let cachedPageStyle: string | undefined;

const bootDirectory = resolve("data/studio/boot");
const bootCache = new Map<string, string>();
function boot(name: string): string {
	let text = bootCache.get(name);
	if (text === undefined) bootCache.set(name, (text = readFileSync(`${bootDirectory}/${name}`, "utf8")));
	return text;
}

export function localChannelId(userId: string): string {
	return `UC${Buffer.from(userId.replaceAll("-", ""), "hex").toString("base64url").slice(0, 22)}`;
}

type StudioUser = { id: string; username: string };

const inlineJson = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");

// Video thumbnails, avatars and banners are all <name>.jpg in the media directory; ?v= busts the cache after a replace.
export function imageUrl(name: string): string | null {
	const file = statSync(join(mediaDirectory, `${name}.jpg`), { throwIfNoEntry: false });
	return file ? `/thumb/${name}.jpg?v=${Math.round(file.mtimeMs)}` : null;
}

export type ChannelProfile = { display_name: string | null; handle: string | null; description: string; links: string; business_email: string };

function channelProfile(userId: string): ChannelProfile {
	return db.query("SELECT display_name, handle, description, links, business_email FROM users WHERE id = ?").get(userId) as ChannelProfile;
}

export function avatar(username: string, size: number): string {
	const letter = (username[0] ?? "M").toUpperCase();
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" fill="#8d6e63"/><text x="50%" y="50%" dy=".35em" text-anchor="middle" font-family="Roboto,Arial,sans-serif" font-weight="500" font-size="${Math.round(size * 0.42)}" fill="#fff">${letter}</text></svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

// The channel entity Studio prefetches at boot; also the shape behind get_creator_channels.
export function studioChannelData(user: StudioUser, videoCount: number): Record<string, unknown> {
	const name = channelProfile(user.id).display_name ?? user.username;
	const custom = imageUrl(`avatar-${user.id}`);
	const fill: Record<string, string> = {
		"{{CHANNEL_ID}}": localChannelId(user.id),
		"{{TITLE}}": JSON.stringify(name).slice(1, -1),
		"{{AVATAR_48}}": custom ?? avatar(name, 48),
		"{{AVATAR_88}}": custom ?? avatar(name, 88),
		"{{AVATAR_176}}": custom ?? avatar(name, 176),
		"{{CREATED}}": String(Math.floor(Date.now() / 1000)),
		"{{VIDEO_COUNT}}": String(videoCount),
	};
	const data = JSON.parse(boot("channel.json").replace(/\{\{[A-Z_0-9]+\}\}/g, (token) => fill[token]));
	// Without a status the Earn page stays blank; this one shows the Partner Program requirements.
	data.monetizationStatus = "CHANNEL_MONETIZATION_STATUS_CAN_APPLY";
	// Viewers can always post here; without this the Viewer posts tab asks for Community to be turned on.
	data.commentsSettings = { ...data.commentsSettings, viewerPostSettings: { enablementType: "VIEWER_POST_ENABLEMENT_TYPE_ON" } };
	data.metric = { ...data.metric, subscriberCount: String(subscriberCount(user.id)) };
	data.monetizationDetails = monetizationDetails(user.id);
	if ((db.query("SELECT partner FROM users WHERE id = ?").get(user.id) as { partner: number }).partner) asPartner(data);
	for (const [group, saved] of Object.entries(studioSettings(user.id))) data.settings[group] = { ...data.settings[group], ...saved };
	return data;
}

// What Studio reads to draw Earn for a member of the Partner Program. No money moves; an admin grants it.
function asPartner(data: Record<string, any>) {
	let rank = 0;
	const benefit = (id: string, status: string) => ({ id: `YPP_BENEFIT_ID_${id}`, entry: { id: `YPP_BENEFIT_ID_${id}`, rank: ++rank }, status: { displayStatus: `YPP_BENEFIT_DISPLAY_STATUS_${status}` } });
	data.monetizationStatus = "CHANNEL_MONETIZATION_STATUS_ACTIVE";
	// Studio only draws an active partner once it has a content owner to read.
	data.contentOwnerAssociation = { externalContentOwnerId: "meowtube" };
	data.contracts = { contracts: ["PARTNER_PROGRAM", "WATCH_PAGE", "SHORTS_FEED_REVSHARE"].map((type) => ({ type: `CREATOR_CONTRACT_TYPE_${type}`, status: "CREATOR_CONTRACT_STATUS_SIGNED" })) };
	data.yppBenefitsDetails = {
		currentTierBenefits: {
			inUseBenefits: ["WATCH_PAGE_ADS", "SHORTS_FEED_ADS", "GIVING_FUNDRAISERS"].map((id) => benefit(id, "ENABLED_CAN_MANAGE")),
			availableBenefits: ["MEMBERSHIPS", "SHOPPING_AFFILIATE"].map((id) => benefit(id, "ELIGIBLE_TO_ONBOARD")),
		},
	};
	data.monetizationDetails.yppTierDetails = { inYppTierRollout: true, currentYppTier: "YPP_TIER_UPPER", qualifiedForLowerTier: true, qualifiedForUpperTier: true };
	data.monetizationDetails.adsenseSettings = { status: "ADSENSE_SETTINGS_STATUS_ACTIVE" };
	data.adsenseSetupStatus = { adsenseCardStatus: "ADSENSE_SETUP_CARD_STATUS_COMPLETE" };
	data.permissions.overallPermissions = [...data.permissions.overallPermissions, "CREATOR_CHANNEL_PERMISSION_REVENUE_READ"];
}

// The Partner Program's published thresholds.
function monetizationDetails(userId: string) {
	const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
	const uploads = (db.query("SELECT COUNT(*) AS n FROM videos WHERE user_id = ? AND privacy = 'VIDEO_PRIVACY_PUBLIC' AND draft = 0 AND created_at >= ?").get(userId, since) as { n: number }).n;
	const today = new Date();
	return {
		yppTierDetails: { inYppTierRollout: true, currentYppTier: "YPP_TIER_LOWER", qualifiedForLowerTier: false, qualifiedForUpperTier: false },
		eligibilityMetrics: {
			subscriberCount: String(subscriberCount(userId)),
			yppEligibilityRecentVideoCount: String(uploads),
			pastYearPublicWatchHours: String(Math.floor((db.query("SELECT COALESCE(SUM(watch_ms), 0) AS n FROM engagement JOIN videos ON videos.id = engagement.video_id WHERE videos.user_id = ? AND videos.privacy = 'VIDEO_PRIVACY_PUBLIC' AND videos.is_short = 0 AND day >= ?").get(userId, new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10)) as { n: number }).n / 3_600_000)),
			yppEligibilityShortsViews: String((db.query("SELECT COALESCE(SUM(view_days.views), 0) AS n FROM view_days JOIN videos ON videos.id = view_days.video_id WHERE videos.user_id = ? AND videos.is_short = 1 AND day >= ?").get(userId, since.slice(0, 10)) as { n: number }).n),
			activeCommunityGuidelinesStrikeCount: String(strikesOf(userId).filter((strike) => strike.kind === "guidelines-strike" && isActive(strike)).length),
			watchHoursAndShortsViewsUpdateDate: { year: today.getUTCFullYear(), month: today.getUTCMonth() + 1, day: today.getUTCDate() },
			thresholds: {
				lowerTierThresholds: { subscriberCountThreshold: "500", recentVideoCountThreshold: "3", watchHoursThreshold: "3000", shortsViewsThreshold: "3000000" },
				upperTierThresholds: { subscriberCountThreshold: "1000", watchHoursThreshold: "4000", shortsViewsThreshold: "10000000" },
			},
		},
	};
}

const SETTING_GROUPS = { coreSettingsRequest: "coreSettings", studioSettingsRequest: "studio", uploadDefaultsRequest: "uploadDefaults" };
const studioSettings = (userId: string): Record<string, object> => JSON.parse((db.query("SELECT studio_settings FROM users WHERE id = ?").get(userId) as { studio_settings: string } | null)?.studio_settings ?? "{}");

// Studio's Settings > Save sends only the fields that changed, one "<group>Request" object per group.
export function saveStudioSettings(userId: string, body: Record<string, any>): boolean {
	const settings = studioSettings(userId);
	for (const [field, group] of Object.entries(SETTING_GROUPS)) {
		const changed = body[field];
		if (changed && typeof changed === "object") settings[group] = { ...settings[group], ...changed };
	}
	const stored = JSON.stringify(settings);
	if (stored.length > 20_000) return false;
	db.query("UPDATE users SET studio_settings = ? WHERE id = ?").run(stored, userId);
	return true;
}

// The words Studio offers, up to four per channel.
export const PRONOUNS = ["he", "him", "his", "she", "her", "hers", "they", "them", "theirs", "it", "its", "xe", "xem", "ze", "zir", "hir", "fae", "faer", "any", "ask"];

function pronounSettings(userId: string) {
	const saved = (db.query("SELECT pronouns FROM users WHERE id = ?").get(userId) as { pronouns: string }).pronouns;
	const { words, visibility } = saved ? JSON.parse(saved) as { words: string[]; visibility: string } : { words: [], visibility: "PRONOUNS_VISIBILITY_PUBLIC" };
	return {
		pronounsOptions: words, visibility,
		pronounsToStringPairs: PRONOUNS.map((word) => ({ pronounsOption: word, displayString: word })),
		allPronounsInfo: PRONOUNS.map((word) => ({ pronounsOption: word, displayString: word, languageCodes: ["en"] })),
		allLanguagesInfo: [{ languageCode: "en", translatedName: "English", nativeName: "English" }],
	};
}

// What the Customization page loads and saves.
export function channelPageSettings(user: StudioUser): Record<string, unknown> {
	const profile = channelProfile(user.id);
	const name = profile.display_name ?? user.username;
	const text = (original: string) => ({ original, originalLanguage: "en", messages: [] });
	const custom = imageUrl(`avatar-${user.id}`);
	const banner = imageUrl(`banner-${user.id}`);
	return {
		externalChannelId: localChannelId(user.id),
		brandTitle: text(name), titleWriteable: true,
		handle: { handle: profile.handle ?? user.username, isRateLimited: false },
		description: text(profile.description),
		businessEmail: profile.business_email,
		pronouns: pronounSettings(user.id),
		channelLinksInfo: { channelLinks: JSON.parse(profile.links) },
		userSetProfilePicture: custom ? { fifeUrl: custom } : {},
		defaultProfilePicture: { fifeUrl: avatar(name, 176) },
		profilePictureWriteable: true,
		banner: banner ? { fifeUrl: banner } : {},
		// The page waits forever unless both of these are objects.
		trailerVideoInfo: { title: "" }, featuredVideoInfo: { title: "" },
	};
}

export function studioDashboard(user: StudioUser): Record<string, unknown> {
	return JSON.parse(boot("dashboard.json").replaceAll("{{CHANNEL_ID}}", localChannelId(user.id)));
}

export function studioPage(origin: string, user: StudioUser, videoCount = 0): Response {
	const version = "1.20261222.05.01";
	const channelId = localChannelId(user.id);
	const delegation = Buffer.concat([Buffer.from([0x12, channelId.length]), Buffer.from(channelId), Buffer.from([0x2a, 0x02, 0x08, 0x08])]).toString("base64");
	const originalUrl = `${origin}/channel/${channelId}/videos/upload`;
	const wasm = (file: string) => ({ privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: `${origin}/s/07c10fba/${file}` });
	const config = {
		CLIENT_CANARY_STATE: "none",
		EVENT_ID: crypto.randomUUID().replaceAll("-", "").slice(0, 23),
		EXPERIMENT_FLAGS: JSON.parse(boot("flags.json")),
		GAPI_HOST: "https://apis.google.com",
		GAPI_LOCALE: "en_US",
		GL: "US",
		GOOGLE_FEEDBACK_BUCKET: "YouTube Studio Open Beta",
		GOOGLE_FEEDBACK_PRODUCT_ID: "1330359",
		GOOGLE_FEEDBACK_PRODUCT_DATA: { productVersion: "youtube.studio.web_20261222_05_RC01" },
		HL: "en",
		HTML_DIR: "ltr",
		HTML_LANG: "en",
		INNERTUBE_API_KEY: "AIzaSyBUPetSUmoZL-OhlxA7wSac5XinrygCqMo",
		INNERTUBE_API_VERSION: "v1",
		INNERTUBE_CLIENT_NAME: "WEB_CREATOR",
		INNERTUBE_CLIENT_VERSION: version,
		INNERTUBE_CONTEXT: { client: { hl: "en", gl: "US", deviceMake: "", deviceModel: "", clientName: "WEB_CREATOR", clientVersion: version, osName: "Windows", osVersion: "10.0", originalUrl, platform: "DESKTOP", clientFormFactor: "UNKNOWN_FORM_FACTOR" }, user: { onBehalfOfUser: user.id }, request: { useSsl: true } },
		INNERTUBE_CONTEXT_CLIENT_NAME: 62,
		INNERTUBE_CONTEXT_CLIENT_VERSION: version,
		INNERTUBE_CONTEXT_GL: "US",
		INNERTUBE_CONTEXT_HL: "en",
		LATEST_ECATCHER_SERVICE_TRACKING_PARAMS: {},
		LOGGED_IN: true,
		PAGE_BUILD_LABEL: "youtube.studio.web_20261222_05_RC01",
		PAGE_CL: 1050914812,
		SERVER_NAME: "WebFE",
		SESSION_INDEX: "0",
		SIGNIN_URL: `${origin}/login`,
		XSRF_FIELD_NAME: "session_token",
		XSRF_TOKEN: "meowtube",
		SERVER_VERSION: "prod",
		CSI_SERVICE_NAME: "youtube_creator_studio",
		DATASYNC_ID: `${user.id}||`,
		CLIENT_PROTOCOL: "h3",
		CLIENT_TRANSPORT: "quic",
		PLAYER_CLIENT_VERSION: "1.20261216.11.01",
		TIME_CREATED_MS: Date.now(),
		INNERTUBE_CONTEXT_SERIALIZED_DELEGATION_CONTEXT: delegation,
		LOG_STICKINESS: false,
		USER_SESSION_ID: user.id,
		LOTTIE_URL: wasm("lottie-light.js"),
		IS_DBSC: false,
		ONEPICK_URL: "https://docs.google.com/picker",
		// What Studio builds channel and watch links from.
		YOUTUBE_ROOT_URL: `${siteOrigin(origin)}/`,
		USE_CSN_FALLBACK: false,
		SERVER_MILLIS_SINCE_EPOCH: Date.now(),
		DISABLE_YT_IMG_DELAY_LOADING: true,
		TIMEZONES: JSON.parse(boot("timezones.json")),
		CHANNEL_ID: channelId,
		DELEGATION_CONTEXT: { externalChannelId: channelId, roleType: { channelRoleType: "CREATOR_CHANNEL_ROLE_TYPE_OWNER" } },
		IS_MADISON_ACCOUNT: false,
		REAUTH_SERVLET_URL: `${origin}/reauth`,
		IS_2SV_ENROLLED: true,
		IS_2SV_EXEMPT: false,
		CAN_MAKE_VIDEO_PUBLIC_WITHOUT_WARNING: true,
		DISABLE_CLIENT_MODULE_PREFETCHING: false,
		USES_PHONE_AS_PRIMARY_CONTACT: false,
		RESEGMENTATION_WASM_JS_URL: wasm("resegmentation_wrapper.js"),
		TIMING_INFO: {},
		ERRORS: [],
		STAMPER_STABLE_LIST: true,
		TIMING_AFT_KEYS: ["cpt", "vc"],
		TIMING_ACTION: "channel.videos",
		ROOT_VE_TYPE: 31402,
		BATCH_CLIENT_COUNTER: 1,
		...JSON.parse(boot("config.json")),
	};
	config.UPLOAD_CONFIG = { ...config.UPLOAD_CONFIG, scottyUrl: `${origin}/upload/studio`, localStorageUserKey: user.id, thumbnailsScottyUrl: `${origin}/upload/studiothumbnail`, audioTracksScottyUrl: `${origin}/upload/audiotrack` };
	const libs = ["web-animations-next-lite.min.js", "custom-elements-es5-adapter.js", "webcomponents-sd.js", "scheduler.js"].map((file) => `<script src="${origin}/s/07c10fba/${file}"></script>`).join("");
	const prefetchKey = { prefetch_type: "CreatorChannelData", resolver_id: "id-0", entity_id: channelId, mask: { channelId: true, title: true, thumbnailDetails: { all: true }, isPartner: true, features: { all: true }, settings: { copyright: { copyrightAgreementStatus: true }, studio: { all: true }, uploadDefaults: { all: true }, coreSettings: { country: true }, shoppingSettings: { autoTaggingEnabled: { all: true } }, channelAudienceSettings: { channelContentAudience: true } }, metric: { all: true }, permissions: { overallPermissions: true }, timeCreatedSeconds: true, isOfficialArtistChannel: true, isNameVerified: true, sponsorships: { all: true }, selfCertification: { all: true }, channelVisibility: true, interstitials: { all: true }, monetizationStatusData: { all: true }, brandDealLinks: { all: true }, accountTakeoverRestrictions: { all: true } } };
	const head = `<link rel="shortcut icon" href="https://www.gstatic.com/youtube/img/creator/favicon/favicon_v2.ico" type="image/x-icon"><link rel="icon" href="https://www.gstatic.com/youtube/img/creator/favicon/favicon_32_v2.png" sizes="32x32"><title>YouTube Creator Studio</title>
<script>/* Studio reads its theme from PREF; f6=400 is dark. */if(!/(^|; )PREF=/.test(document.cookie))document.cookie="PREF=f6=400;path=/;max-age=31536000"</script>
<script>var ytcfg={d:function(){return window.yt&&yt.config_||ytcfg.data_||(ytcfg.data_={})},get:function(k,o){return k in ytcfg.d()?ytcfg.d()[k]:o},set:function(){var a=arguments;if(a.length>1)ytcfg.d()[a[0]]=a[1];else{var k;for(k in a[0])ytcfg.d()[k]=a[0][k]}}};ytcfg.set(${inlineJson(config)});window.ytcfg.obfuscatedData_=[];</script>
<script>window.ytAtP = new Promise(res => window.ytAtN = res); window.addEventListener('DOMContentLoaded', () => {window.ytAtN(); delete window.ytAtN;});</script>
<script>const chunkedPrefetchKeys = [${inlineJson(prefetchKey)}];window.chunkedPrefetchResolvers = []; const chunkedPrefetchData = [];
for (const chunkedPrefetchKey of chunkedPrefetchKeys) {const resolver = {};const promise = new Promise((resolve, reject) => {resolver.resolve = resolve;resolver.reject = reject;});chunkedPrefetchData.push({'key': chunkedPrefetchKey,'data': promise});window.chunkedPrefetchResolvers[chunkedPrefetchKey['resolver_id']] = resolver;}
ytcfg.set({'CHUNKED_PREFETCH_DATA': chunkedPrefetchData});</script>
<script>${boot("ytcsi.js")}</script>
<script>window.yterr=true;</script>
<script>window.Polymer = {fastDomIf: true, legacyUndefined: true, orderedComputed: true, removeNestedTemplates: true, suppressTemplateNotifications: true}; window._DumpException = function(e) {throw e;}</script>
<script>${boot("style-target.js")}</script>
<script>if (document.fonts && document.fonts.load) {document.fonts.load("400 10pt Roboto", "E"); document.fonts.load("500 10pt Roboto", "E");}window.polymerSkipLoadingFontRoboto = true;</script>
<script>${boot("wiz.js")}</script>
${libs}
<script>var _F_cssRowKey = 'creatorstudio.cs.xDFJS_xFCu4.L.B1.O'; var _F_combinedSignature = 'ABMqQEvvbSiV0pmgH2wmzoCeppXldKAvlg';</script>
<script id="base-js" src="${origin}${STUDIO_BUNDLE_PATH}" async></script>
<link id="base-css" rel="stylesheet" href="${origin}${STUDIO_STYLE_PATH}"><link rel="stylesheet" href="${origin}/studio.css">`;
	const body = `<ytcp-app></ytcp-app><script>window.chunkedPrefetchResolvers['id-0'].resolve(${inlineJson(studioChannelData(user, videoCount))});</script>`;
	return new Response(`<!DOCTYPE html><html lang="en" dir="ltr" color-version="v2_0" dark server-dark><head>${head}</head><body id="html-body">${body}</body></html>`, {
		headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
	});
}

export function cachedStudioStyles(): Response | undefined {
	try {
		cachedPageStyle ??= readFileSync(pageStyleFile, "utf8");
	} catch {
		return undefined;
	}
	return new Response(cachedPageStyle, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache" } });
}

export function cachedStudioBundle(origin: string): Response | undefined {
	try {
		cachedCore ??= readFileSync(coreFile, "utf8");
	} catch {
		return undefined;
	}
	const source = cachedCore
		.replaceAll("https://studio.youtube.com", origin)
		.replaceAll("https://upload.youtube.com", origin)
		.replaceAll("https://www.youtube.com", origin)
		.replaceAll("https://www.gstatic.com/youtube/", `${origin}/gstatic/youtube/`);
	return new Response(source, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
}
