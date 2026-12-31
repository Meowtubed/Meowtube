// Feeds YouTube's real web client MeowTube data, in the renderer shapes the client already draws.
import { studioOrigin } from "./origins";
import { join } from "node:path";
import offlineScreen from "./offline.js" with { type: "text" };
import offlineWorker from "./sw.js" with { type: "text" };
import videoPicker from "./video-picker.js" with { type: "text" };
import { db, mediaDirectory } from "./db";
import { sourceUrl, settings } from "./settings";
import { currentUser, type UserRow, type VideoRow } from "./local-app";
import { addComment, addView, deleteComment, createPlaylist, hiddenFrom, playlist, playlistsOf, watchLaterId, playlistVideoIds, report, REPORT_REASONS, setInPlaylist, setNotInterested, ownerAction, hiddenUsers, payView, wallet, commentById, commentCount, commentLikes, likeComment, likedComment, markSeen, notifications, repliesTo, replyCount, unseenCount, commentsOn, isSubscribed, likeCount, rate, rating, setSubscribed, subscriberCount, subscriptionsOf, type Comment, type CommentSort } from "./social";
import { addImpression, addWatch } from "./metrics";
import { countVisit, countWatched } from "./audience";
import { STRIKE_KINDS, strikesOf, uploadBlock, blockedFor, countryCodes, legalBlocksOn, removalOf, viewerCountry } from "./strikes";
import { avatar, imageUrl, localChannelId } from "./studio-client";
import { isAdmin, isStaff, LOGO } from "./admin";
import { commentsOff, videoSettings } from "./video-settings";
import { addPost, archivePost, channelOf, deletePost, extraOf, optionImage, postById, postImage, postsOn, ratePost, votePost, votes, type Post, type View } from "./posts";

const LISTED = "videos.draft = 0 AND videos.file_size > 0";
const PUBLIC = `${LISTED} AND videos.privacy = 'VIDEO_PRIVACY_PUBLIC' AND users.banned = 0`;

type Channel = { id: string; username: string; display_name: string | null; handle: string | null; description: string; badge: string };

function videos(where: string, ...args: string[]): VideoRow[] {
	const rows = db.query(`SELECT videos.*, users.username FROM videos JOIN users ON users.id = videos.user_id WHERE users.banned = 0 AND ${where} ORDER BY videos.created_at DESC LIMIT 200`).all(...args) as VideoRow[];
	// With Shorts turned off, they are ordinary videos.
	if (!settings().shorts) for (const row of rows) row.is_short = 0;
	return rows;
}

function channels(): Channel[] {
	return db.query("SELECT id, username, display_name, handle, description, badge FROM users WHERE banned = 0").all() as Channel[];
}

export function channel(userId: string) {
	const row = db.query("SELECT id, username, display_name, handle, description, badge FROM users WHERE id = ?").get(userId) as Channel;
	const name = row.display_name ?? row.username;
	const handle = row.handle ?? row.username;
	return { ...row, name, handle, channelId: localChannelId(row.id), photo: imageUrl(`avatar-${row.id}`) ?? avatar(name, 176) };
}

// The channel badges YouTube's client knows how to draw.
export const BADGES: Record<string, { label: string; icon: string; image: string; style: string }> = {
	verified: { label: "Verified", icon: "CHECK_CIRCLE_THICK", image: "CHECK_CIRCLE_FILLED", style: "BADGE_STYLE_TYPE_VERIFIED" },
	artist: { label: "Official Artist Channel", icon: "OFFICIAL_ARTIST_BADGE", image: "AUDIO_BADGE", style: "BADGE_STYLE_TYPE_VERIFIED_ARTIST" },
};
type Badged = { name: string; badge: string };
// Older renderers list badges; view models attach an image to the end of the name.
function ownerBadges({ badge }: Badged) {
	const b = BADGES[badge];
	return b ? [{ metadataBadgeRenderer: { icon: { iconType: b.icon }, style: b.style, tooltip: b.label, accessibilityData: { label: b.label } } }] : undefined;
}
const points = (value: number) => ({ value, unit: "DIMENSION_UNIT_POINT" });
function badged({ name, badge }: Badged) {
	const b = BADGES[badge];
	if (!b) return { content: name };
	const image = { sources: [{ clientResource: { imageName: b.image }, width: 14, height: 14 }] };
	const element = {
		type: { imageType: { image } },
		properties: { layoutProperties: { height: points(14), width: points(14), margin: { left: points(4) } } },
	};
	return { content: name, attachmentRuns: [{ startIndex: name.length, length: 0, alignment: "ALIGNMENT_VERTICAL_CENTER", element }] };
}

const text = (value: string) => ({ simpleText: value });
const runs = (value: string, navigationEndpoint?: object) => ({ runs: [{ text: value, navigationEndpoint }] });
const images = (url: string, width = 176, height = width) => ({ thumbnails: [{ url, width, height }] });

function endpoint(url: string, webPageType: string, extra: object) {
	return { commandMetadata: { webCommandMetadata: { url, webPageType: `WEB_PAGE_TYPE_${webPageType}`, rootVe: webPageType === "WATCH" ? 3832 : 3854, ...(webPageType === "BROWSE" || webPageType === "CHANNEL" ? { apiUrl: "/youtubei/v1/browse" } : {}) } }, ...extra };
}
const homeEndpoint = endpoint("/", "BROWSE", { browseEndpoint: { browseId: "FEwhat_to_watch" } });
const watchEndpoint = (videoId: string) => endpoint(`/watch?v=${videoId}`, "WATCH", { watchEndpoint: { videoId } });
const reelOverlayStyle = { reelPlayerOverlayRenderer: { style: "REEL_PLAYER_OVERLAY_STYLE_SHORTS" } };
function reelEndpoint(videoId: string) {
	const thumbnail = { thumbnails: [{ url: imageUrl(videoId) ?? "", width: 1080, height: 1920 }], isOriginalAspectRatio: true };
	return endpoint(`/shorts/${videoId}`, "SHORTS", { reelWatchEndpoint: { videoId, thumbnail, overlay: reelOverlayStyle, sequenceProvider: "REEL_WATCH_SEQUENCE_PROVIDER_RPC", sequenceParams: videoId } });
}
// A full page load: only the server's page carries the player data a Short starts from.
const shortLink = (videoId: string) => linkEndpoint(`/shorts/${videoId}`);
const openEndpoint = (row: VideoRow) => row.is_short ? shortLink(row.id) : watchEndpoint(row.id);
const channelEndpoint = (c: { channelId: string; handle: string }) => endpoint(`/@${c.handle}`, "CHANNEL", { browseEndpoint: { browseId: c.channelId, canonicalBaseUrl: `/@${c.handle}` } });
const linkEndpoint = (url: string) => ({ commandMetadata: { webCommandMetadata: { url, webPageType: "WEB_PAGE_TYPE_UNKNOWN" } }, urlEndpoint: { url } });

export function age(created: string): string {
	const seconds = (Date.now() - Date.parse(created)) / 1000;
	for (const [unit, size] of [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]] as const) {
		const n = Math.floor(seconds / size);
		if (n >= 1) return `${n} ${unit}${n > 1 ? "s" : ""} ago`;
	}
	return "just now";
}

export function duration(ms: number): string {
	const s = Math.round(ms / 1000);
	const tail = String(s % 60).padStart(2, "0");
	return s < 3600 ? `${Math.floor(s / 60)}:${tail}` : `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${tail}`;
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export const plural = (n: number, noun: string) => `${compact.format(n)} ${noun}${n === 1 ? "" : "s"}`;
const key = (...parts: string[]) => Buffer.from(parts.join(":")).toString("base64url");
const post = (path: string, extra: object) => ({ commandMetadata: { webCommandMetadata: { sendPost: true, apiUrl: `/youtubei/v1/${path}` } }, ...extra });
const entities = (...payloads: { key: string; type: string; value: object }[]) => ({ entityBatchUpdate: { mutations: payloads.map((p) => ({ entityKey: p.key, type: "ENTITY_MUTATION_TYPE_REPLACE", payload: { [p.type]: { key: p.key, ...p.value } } })) } });
const tap = (command: object) => ({ commandContext: { onTap: { innertubeCommand: command } } });

function card(row: VideoRow) {
	const owner = channel(row.user_id);
	return {
		videoId: row.id,
		menu: { menuRenderer: { items: videoChoices(row.id).filter(([label]) => label !== "Not interested").map(menuItem), accessibility: moreActions } },
		thumbnail: images(imageUrl(row.id) ?? "", 480, 270),
		title: { runs: [{ text: row.title }], accessibility: { accessibilityData: { label: row.title } } },
		descriptionSnippet: runs(row.description.slice(0, 200)),
		lengthText: text(duration(row.duration_ms)),
		viewCountText: text(plural(row.views, "view")),
		publishedTimeText: text(age(row.created_at)),
		navigationEndpoint: openEndpoint(row),
		ownerText: runs(owner.name, channelEndpoint(owner)),
		ownerBadges: ownerBadges(owner),
		longBylineText: runs(owner.name, channelEndpoint(owner)),
		channelThumbnailSupportedRenderers: { channelThumbnailWithLinkRenderer: { thumbnail: images(owner.photo), navigationEndpoint: channelEndpoint(owner) } },
		thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { text: text(duration(row.duration_ms)), style: "DEFAULT" } }],
	};
}

const shareCommand = (videoId: string) => post("share/get_share_panel", { shareEntityServiceEndpoint: { serializedShareEntity: videoId, commands: [{ openPopupAction: { popupType: "DIALOG", popup: { unifiedSharePanelRenderer: { showLoadingSpinner: true } } } }] } });
const downloadCommand = (videoId: string) => linkEndpoint(`/media/${videoId}?download`);
const serviceItem = (label: string, iconType: string, serviceEndpoint: object) => ({ menuServiceItemRenderer: { text: runs(label), icon: { iconType }, serviceEndpoint } });
const linkItem = (label: string, iconType: string, navigationEndpoint: object) => ({ menuNavigationItemRenderer: { text: runs(label), icon: { iconType }, navigationEndpoint } });
const moreActions = { accessibilityData: { label: "More actions" } };
const toast = (message: string) => ({ openPopupAction: { popupType: "TOAST", popup: { notificationActionRenderer: { responseText: runs(message) } } } });
const saveCommand = (videoId: string) => post("playlist/get_add_to_playlist", { addToPlaylistServiceEndpoint: { videoId } });
const reportCommand = (videoId: string, commentId = "") => post("flag/get_form", { getReportFormEndpoint: { params: `${videoId}|${commentId}` } });
// contentId names the card to swap for the notice; Undo sends the token back and restores it.
const notInterestedCommand = (videoId: string) => {
	const undo = post("feedback", { undoFeedbackEndpoint: { undoToken: `${videoId}|undo`, contentId: videoId } });
	const notice = { notificationMultiActionRenderer: { responseText: runs("Video removed"), buttons: [{ buttonRenderer: { style: "STYLE_BLUE_TEXT", text: runs("Undo"), serviceEndpoint: undo } }] } };
	return post("feedback", { feedbackEndpoint: { feedbackToken: videoId, contentId: videoId, actions: [{ replaceEnclosingAction: { item: notice } }] } });
};
type Choice = [label: string, icon: string, cardIcon: string, command: object, kind: "service" | "link"];
// What the three dots offer for a video. Signed-out use is refused by the server.
const videoChoices = (videoId: string): Choice[] => [
	["Save to playlist", "PLAYLIST_ADD", "PLAYLIST_ADD", saveCommand(videoId), "service"],
	["Share", "SHARE", "SHARE", shareCommand(videoId), "service"],
	["Download", "OFFLINE_DOWNLOAD", "DOWNLOAD", downloadCommand(videoId), "link"],
	["Not interested", "NOT_INTERESTED", "NOT_INTERESTED", notInterestedCommand(videoId), "service"],
	["Report", "FLAG", "FLAG", reportCommand(videoId), "service"],
];
const menuItem = ([label, icon, , command, kind]: Choice) => kind === "link" ? linkItem(label, icon, command) : serviceItem(label, icon, command);

// Feed cards draw their menu as a sheet rather than a menuRenderer.
function menuSheet(videoId: string) {
	const item = (title: string, imageName: string, command: object) => ({ listItemViewModel: { title: { content: title }, leadingImage: { sources: [{ clientResource: { imageName } }] }, rendererContext: tap(command) } });
	const sheet = { sheetViewModel: { content: { listViewModel: { listItems: videoChoices(videoId).map(([title, , icon, command]) => item(title, icon, command)) } } } };
	return { innertubeCommand: { showSheetCommand: { panelLoadingStrategy: { inlineContent: sheet } } } };
}
const cardMenu = (videoId: string) => ({ buttonViewModel: { iconName: "MORE_VERT", accessibilityText: "More actions", style: "BUTTON_VIEW_MODEL_STYLE_MONO", type: "BUTTON_VIEW_MODEL_TYPE_TEXT", onTap: menuSheet(videoId) } });

// The colour of a picture's vivid parts, as 0xRRGGBB. Saturated pixels count for more, so black bars don't wash it out.
export function vivid(rgb: Uint8Array): number {
	const sum = [0, 0, 0];
	let total = 0;
	for (let i = 0; i + 2 < rgb.length; i += 3) {
		const pixel = [rgb[i]!, rgb[i + 1]!, rgb[i + 2]!];
		const weight = Math.max(...pixel) - Math.min(...pixel) + 1;
		pixel.forEach((value, n) => { sum[n]! += value * weight; });
		total += weight;
	}
	return sum.reduce((out, value) => out * 256 + Math.round(value / (total || 1)), 0);
}

// The tint behind a hovered card, taken from its thumbnail. ffmpeg runs once per picture while the server is up.
const palettes = new Map<string, object | undefined>();
function themedPalette(videoId: string) {
	const url = imageUrl(videoId);
	if (!url) return;
	if (!palettes.has(url)) {
		const child = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", join(mediaDirectory, `${videoId}.jpg`), "-vf", "scale=16:9", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
		const colour = child.exitCode === 0 ? vivid(child.stdout) : undefined;
		const tint = (alpha: number) => ({ additiveBackground: alpha * 0x1000000 + colour! });
		palettes.set(url, colour === undefined ? undefined : { lightThemePalette: tint(0x21), darkThemePalette: tint(0x2b) });
	}
	return palettes.get(url);
}

const queueCommand = (videoId: string) => clientSignal({ addToPlaylistCommand: {
	openMiniplayer: true, videoId, videoIds: [videoId], listType: "PLAYLIST_EDIT_LIST_TYPE_QUEUE",
	onCreateListCommand: post("playlist/create", { createPlaylistServiceEndpoint: { videoIds: [videoId], params: "CAQ%3D" } }),
	videoCommand: watchEndpoint(videoId),
} });

// Watch later and Add to queue, which the hover preview draws above its mute and captions buttons.
function previewButtons(videoId: string) {
	const button = (iconName: string, accessibilityText: string, command: object) => ({ buttonViewModel: {
		iconName, accessibilityText, onTap: { innertubeCommand: command },
		style: "BUTTON_VIEW_MODEL_STYLE_OVERLAY_DARK", type: "BUTTON_VIEW_MODEL_TYPE_TONAL", buttonSize: "BUTTON_VIEW_MODEL_SIZE_DEFAULT",
	} });
	return [
		button("WATCH_LATER", "Watch later", post("browse/edit_playlist", { playlistEditEndpoint: { playlistId: "WL", actions: [{ action: "ACTION_ADD_VIDEO", addedVideoId: videoId }] } })),
		button("ADD_TO_QUEUE_TAIL", "Add to queue", queueCommand(videoId)),
	];
}

// "3 years ago" as cards write it: "3y ago".
export const shortAge = (created: string) => age(created).replace(/ (year|month|day|hour|minute)s?/, (_, unit: string) => ({ year: "y", month: "mo", day: "d", hour: "h", minute: "m" })[unit]!);

// The current feed card. A channel's own page leaves out the channel name and picture.
function lockup(row: VideoRow, byline = true, stacked = false) {
	addImpression(row.id);
	const owner = channel(row.user_id);
	const stats = [
		{ text: { content: compact.format(row.views) }, accessibilityLabel: plural(row.views, "view"), leadingIcon: { name: "PLAY_ARROW_OUTLINED", height: 12, width: 12 } },
		{ text: { content: shortAge(row.created_at) }, accessibilityLabel: age(row.created_at) },
	];
	const name = { text: { ...badged(owner), commandRuns: [{ startIndex: 0, length: owner.name.length, onTap: { innertubeCommand: channelEndpoint(owner) } }] } };
	// A grid card has one line under the title; beside the player the name gets its own.
	const rows = byline ? (stacked ? [[name], stats] : [[name, ...stats]]) : [stats];
	return { lockupViewModel: {
		contentId: row.id,
		contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
		themedPalette: themedPalette(row.id),
		contentImage: { thumbnailViewModel: { image: { sources: images(imageUrl(row.id) ?? "", 480, 270).thumbnails }, overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: duration(row.duration_ms), badgeStyle: "THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT" } }] } }] } },
		metadata: { lockupMetadataViewModel: {
			title: { content: row.title },
				menuButton: cardMenu(row.id),
			image: byline ? { decoratedAvatarViewModel: { a11yLabel: `Go to channel ${owner.name}`, avatar: { avatarViewModel: { image: { sources: images(owner.photo).thumbnails }, avatarImageSize: "AVATAR_SIZE_M" } }, rendererContext: tap(channelEndpoint(owner)) } } : undefined,
			metadata: { contentMetadataViewModel: { delimiter: " ", metadataRows: rows.map((metadataParts) => ({ metadataParts })) } },
		} },
		rendererContext: tap(openEndpoint(row)),
		// What the client's own hover preview plays.
		itemPlayback: { inlinePlayerData: { controlButtons: previewButtons(row.id), onSelect: { innertubeCommand: watchEndpoint(row.id) }, onVisible: { innertubeCommand: watchEndpoint(row.id) } } },
	} };
}

const subscribeEndpoint = (action: "subscribe" | "unsubscribe", channelId: string) => post(`subscription/${action}`, { [`${action}Endpoint`]: { channelIds: [channelId] } });

function subscribeButton(channelUserId: string, viewer: UserRow | null) {
	const c = channel(channelUserId);
	if (!viewer) return { buttonRenderer: { style: "STYLE_MONO_FILLED", size: "SIZE_DEFAULT", text: runs("Subscribe"), navigationEndpoint: linkEndpoint("/login") } };
	return { subscribeButtonRenderer: {
		channelId: c.channelId, subscribed: isSubscribed(viewer.id, channelUserId), enabled: true, type: "FREE", showPreferences: false,
		buttonText: runs("Subscribe"), unsubscribedButtonText: runs("Subscribe"), subscribedButtonText: runs("Subscribed"), unsubscribeButtonText: runs("Unsubscribe"),
		onSubscribeEndpoints: [subscribeEndpoint("subscribe", c.channelId)],
		onUnsubscribeEndpoints: [subscribeEndpoint("unsubscribe", c.channelId)],
	} };
}

function subscribeViewModel(channelUserId: string) {
	const c = channel(channelUserId);
	const stateKey = key("subscription", c.channelId);
	const content = (label: string, on: boolean, command: object) => ({ buttonText: label, accessibilityText: `${label} ${c.name}`, subscribeState: { key: stateKey, subscribed: on }, onTapCommand: { innertubeCommand: command } });
	return { subscribeButtonViewModel: {
		channelId: c.channelId, stateEntityStoreKey: stateKey, disableNotificationBell: true,
		subscribeButtonContent: content("Subscribe", false, subscribeEndpoint("subscribe", c.channelId)),
		unsubscribeButtonContent: content("Subscribed", true, subscribeEndpoint("unsubscribe", c.channelId)),
		buttonStyle: { unsubscribedStateStyle: "SUBSCRIBE_BUTTON_VIEW_MODEL_UNSUBSCRIBED_STATE_STYLE_PILL", subscribedStateStyle: "SUBSCRIBE_BUTTON_VIEW_MODEL_SUBSCRIBED_STATE_STYLE_DROPDOWN", buttonSize: "SUBSCRIBE_BUTTON_VIEW_MODEL_SIZE_MEDIUM" },
	} };
}

function topbar(user: UserRow | null, studio: string) {
	const buttons = user ? [
		{ buttonRenderer: { style: "STYLE_DEFAULT", size: "SIZE_DEFAULT", text: runs("Create"), icon: { iconType: "ADD" }, navigationEndpoint: linkEndpoint(`${studio}/studio`) } },
		{ notificationTopbarButtonRenderer: {
			icon: { iconType: "NOTIFICATIONS_CAIRO" }, style: "NOTIFICATION_BUTTON_STYLE_TYPE_DEFAULT", handlerDatas: ["NOTIFICATION_ACTION_UPDATE_UNSEEN_COUNT"], notificationCount: unseenCount(user.id), tooltip: "Notifications", accessibility: { accessibilityData: { label: "Notifications" } },
			menuRequest: { ...post("notification/get_notification_menu", {}), signalServiceEndpoint: { signal: "GET_NOTIFICATIONS_MENU", actions: [{ openPopupAction: { popup: { multiPageMenuRenderer: { trackingParams: "", style: "MULTI_PAGE_MENU_STYLE_TYPE_NOTIFICATIONS", showLoadingSpinner: true } }, popupType: "DROPDOWN", beReused: true } }] } },
			updateUnseenCountEndpoint: post("notification/get_unseen_count", { signalServiceEndpoint: { signal: "GET_UNSEEN_NOTIFICATION_COUNT" } }),
		} },
		{ topbarMenuButtonRenderer: { avatar: images(channel(user.id).photo), accessibility: { accessibilityData: { label: "Account menu" } }, menuRequest: { commandMetadata: { webCommandMetadata: { sendPost: true, apiUrl: "/youtubei/v1/account/account_menu" } }, signalServiceEndpoint: { signal: "GET_ACCOUNT_MENU", actions: [{ openPopupAction: { popup: { multiPageMenuRenderer: { trackingParams: "", style: "MULTI_PAGE_MENU_STYLE_TYPE_SYSTEM", showLoadingSpinner: true } }, popupType: "DROPDOWN", beReused: true } }] } } } },
	] : [{ buttonRenderer: { style: "STYLE_SUGGESTIVE", size: "SIZE_SMALL", text: text("Sign in"), icon: { iconType: "AVATAR_LOGGED_OUT" }, navigationEndpoint: linkEndpoint("/login") } }];
	return { desktopTopbarRenderer: {
		logo: { topbarLogoRenderer: { iconImage: { iconType: "YOUTUBE_LOGO" }, tooltipText: runs("YouTube Home"), endpoint: homeEndpoint } },
		searchbox: { fusionSearchboxRenderer: { icon: { iconType: "SEARCH" }, placeholderText: runs("Search"), config: { webSearchboxConfig: { requestLanguage: "en", requestDomain: "us" } }, searchEndpoint: { ...endpoint("/results?search_query=", "SEARCH", {}), searchEndpoint: { query: "" } } } },
		topbarButtons: buttons,
	} };
}

const clientSignal = (action: object) => ({ signalServiceEndpoint: { signal: "CLIENT_SIGNAL", actions: [action] } });

// The server sets the theme: the client's own switch leaves icons blank here and is forgotten on reload.
function appearance() {
	const option = (label: string, to: string) => ({ compactLinkRenderer: { title: text(label), navigationEndpoint: linkEndpoint(`/theme?to=${to}`) } });
	const menu = { multiPageMenuRenderer: {
		header: { simpleMenuHeaderRenderer: { title: text("Appearance"), backButton: { buttonRenderer: { icon: { iconType: "BACK" } } } } },
		sections: [{ multiPageMenuSectionRenderer: { items: [option("Use device theme", "device"), option("Dark theme", "dark"), option("Light theme", "light")] } }],
	} };
	return { compactLinkRenderer: { title: text("Appearance"), icon: { iconType: "DARK_THEME" }, secondaryIcon: { iconType: "CHEVRON_RIGHT" }, serviceEndpoint: clientSignal({ getMultiPageMenuAction: { menu } }) } };
}

function notificationMenu(user: UserRow) {
	const items = notifications(user.id).map((n) => {
		const actor = channel(n.actor);
		const message = { upload: `${actor.name} uploaded: ${n.text}`, comment: `${actor.name} commented: "${n.text}"`, reply: `${actor.name} replied: "${n.text}"`, subscriber: `${actor.name} subscribed to your channel`, post: `${actor.name} posted on your channel: "${n.text}"`, strike: `Your channel received a ${STRIKE_KINDS[n.text]}` }[n.kind];
		return { notificationRenderer: {
			read: true, thumbnail: images(actor.photo), videoThumbnail: n.video_id ? images(imageUrl(n.video_id) ?? "", 480, 270) : undefined,
			shortMessage: text(message.slice(0, 160)), sentTimeText: text(age(n.at)),
			navigationEndpoint: n.kind === "strike" ? linkEndpoint("/violations") : n.video_id ? linkEndpoint(postById(n.video_id, user.id) ? `/post/${n.video_id}` : `/watch?v=${n.video_id}`) : channelEndpoint(actor),
		} };
	});
	const list = items.length ? { multiPageMenuNotificationSectionRenderer: { items } } : { backgroundPromoRenderer: { title: runs("Your notifications live here"), bodyText: runs("Subscribe to your favorite channels to get notified about their latest videos.") } };
	return { actions: [{ openPopupAction: { popupType: "DROPDOWN", popup: { multiPageMenuRenderer: { header: { simpleMenuHeaderRenderer: { title: text("Notifications") } }, sections: [list], style: "MULTI_PAGE_MENU_STYLE_TYPE_NOTIFICATIONS" } } } }] };
}

function accountMenu(user: UserRow, studio: string) {
	const me = channel(user.id);
	const link = (label: string, iconType: string, navigationEndpoint: object) => ({ compactLinkRenderer: { title: text(label), icon: { iconType }, navigationEndpoint } });
	return { actions: [{ openPopupAction: { popupType: "DROPDOWN", popup: { multiPageMenuRenderer: {
		header: { activeAccountHeaderRenderer: { accountName: text(me.name), accountPhoto: images(me.photo), channelHandle: text(`@${me.handle}`), manageAccountTitle: runs("View your channel", channelEndpoint(me)) } },
		sections: [
			[link("Switch account", "SWITCH_ACCOUNTS", linkEndpoint("/login")), link("Sign out", "EXIT_TO_APP", linkEndpoint("/logout"))],
			[link("Your channel", "ACCOUNT_BOX", channelEndpoint(me)), link("YouTube Studio", "CREATOR_STUDIO", linkEndpoint(`${studio}/studio`))],
			[link("About you", "ACCOUNT_CIRCLE", linkEndpoint("/about-you")), ...(settings().coins && (wallet(user.id).partner || wallet(user.id).coins) ? [link(`MeowCoins: ${wallet(user.id).coins.toLocaleString("en-US")}`, "MONETIZATION_ON", linkEndpoint("/coins"))] : []), ...(hiddenUsers(user.id).length ? [link("Hidden users", "BLOCK", linkEndpoint("/hidden-users"))] : []), appearance(), ...(strikesOf(user.id).length ? [link("Channel violations", "FLAG", linkEndpoint("/violations"))] : []), ...(isStaff(user.id) ? [link(isAdmin(user.id) ? "Admin panel" : "Moderation", "ADMIN_PANEL_SETTINGS", linkEndpoint("/admin"))] : [])],
		].map((items) => ({ multiPageMenuSectionRenderer: { items } })),
	} } } }] };
}

const subscriptionsEndpoint = endpoint("/feed/subscriptions", "BROWSE", { browseEndpoint: { browseId: "FEsubscriptions" } });

const playlistEndpoint = (id: string) => endpoint(`/playlist?list=${id}`, "BROWSE", { browseEndpoint: { browseId: `VL${id}` } });

// Home and "up next" leave out what the viewer is not interested in.
function recommended(viewer: UserRow | null, where = PUBLIC, ...args: string[]) {
	const hidden = viewer ? hiddenFrom(viewer.id) : new Set<string>();
	return videos(where, ...args).filter((row) => !hidden.has(row.id));
}

function playlistPage(id: string, viewer: UserRow | null) {
	const list = viewer ? playlist(id, viewer.id) : null;
	const rows = list ? playlistVideoIds(list.id).flatMap((videoId) => watchable(videoId, viewer) ?? []) : [];
	const title = list?.title ?? "Playlist not found";
	return {
		header: { pageHeaderRenderer: { pageTitle: title, content: { pageHeaderViewModel: {
			title: { dynamicTextViewModel: { text: { content: title } } },
			metadata: { contentMetadataViewModel: { delimiter: " • ", metadataRows: [{ metadataParts: [{ text: { content: "Private" } }, { text: { content: plural(rows.length, "video") } }] }] } },
		} } } },
		contents: tabs(title, grid(rows, list ? "No videos saved here yet." : "Sign in to see your playlists.")),
	};
}

function guide(user: UserRow | null, studio: string) {
	const entry = (title: string, iconType: string, navigationEndpoint: object) => ({ guideEntryRenderer: { formattedTitle: text(title), icon: { iconType }, navigationEndpoint, accessibility: { accessibilityData: { label: title } }, isPrimary: true } });
	const latest = videos(`${PUBLIC} AND videos.is_short = 1`).find((row) => row.is_short);
	const shorts = latest ? [entry("Shorts", "TAB_SHORTS_CAIRO", shortLink(latest.id))] : [];
	const sections: object[] = [{ guideSectionRenderer: { items: [entry("Home", "TAB_HOME_CAIRO", homeEndpoint), ...shorts, entry("Subscriptions", "TAB_SUBSCRIPTIONS_CAIRO", subscriptionsEndpoint)] } }];
	const href = sourceUrl();
	const source = { guideSectionRenderer: { items: [entry("Source", "OPEN_IN_NEW", { ...linkEndpoint(href), urlEndpoint: { url: href, target: "TARGET_NEW_WINDOW" } })] } };
	if (!user) return { items: [...sections, source] };
	sections.push({ guideSectionRenderer: { formattedTitle: text("You"), items: [entry("Your channel", "ACCOUNT_BOX", channelEndpoint(channel(user.id))), entry("Your videos", "MY_VIDEOS", linkEndpoint(`${studio}/studio`)), ...playlistsOf(user.id).map((list) => entry(list.title, list.title === "Watch later" ? "WATCH_LATER" : "PLAYLISTS", playlistEndpoint(list.id)))] } });
	const followed = subscriptionsOf(user.id).map(channel);
	if (followed.length) sections.push({ guideSectionRenderer: { formattedTitle: text("Subscriptions"), items: followed.map((c) => ({ guideEntryRenderer: { formattedTitle: text(c.name), thumbnail: images(c.photo), navigationEndpoint: channelEndpoint(c), isPrimary: false } })) } });
	return { items: [...sections, source] };
}

const nudge = (message: string) => ({ richSectionRenderer: { content: { feedNudgeRenderer: { title: runs(message) } } } });
const gridItems = (rows: VideoRow[], empty: string, byline = true) => rows.length ? rows.map((row) => ({ richItemRenderer: { content: lockup(row, byline) } })) : [nudge(empty)];
const chip = (label: string, isSelected: boolean, navigationEndpoint: object) => ({ chipCloudChipRenderer: { text: text(label), isSelected, style: { styleType: "STYLE_DEFAULT" }, navigationEndpoint } });
const filterChips = (target: string, choices: [string, string][]) => ({ feedFilterChipBarRenderer: { contents: choices.map(([label, token], index) => chip(label, index === 0, post("browse", { continuationCommand: { token, request: "CONTINUATION_REQUEST_TYPE_BROWSE" } }))), styleType: "FEED_FILTER_CHIP_BAR_STYLE_TYPE_DEFAULT", targetId: target } });
const grid = (rows: VideoRow[], empty: string, byline = true, target?: string, choices?: [string, string][]) => ({ richGridRenderer: { contents: gridItems(rows, empty, byline), targetId: target, header: target && choices ? filterChips(target, choices) : undefined } });
const HOME_GRID = "browse-feedFEwhat_to_watch";

function shortLockup(row: VideoRow, searched = false) {
	addImpression(row.id);
	const views = plural(row.views, "view");
	return { shortsLockupViewModel: {
		entityId: `shorts-shelf-item-${row.id}`,
		accessibilityText: `${row.title}, ${views} - play Short`,
		thumbnail: { sources: [{ url: imageUrl(`${row.id}-vertical`) ?? imageUrl(row.id) ?? "", width: 405, height: 720 }] },
		onTap: { innertubeCommand: shortLink(row.id) },
		// Search also says how old each one is, and marks this week's uploads.
		badge: searched && Date.now() - Date.parse(row.created_at) < 7 * 86400_000 ? { badgeViewModel: { badgeText: "New", badgeStyle: "BADGE_OVERLAY_WHITE", accessibilityLabel: "New" } } : undefined,
		overlayMetadata: { primaryText: { content: row.title }, secondRow: { metadataParts: [{ text: { content: searched ? `${views} · ${shortAge(row.created_at)}` : views } }] } },
		menuOnTap: menuSheet(row.id),
		menuOnTapA11yLabel: "More actions",
	} };
}

const shortItems = (rows: VideoRow[]) => rows.map((row) => ({ richItemRenderer: { content: shortLockup(row) } }));
const shortsShelf = (rows: VideoRow[]) => ({ richSectionRenderer: { content: { richShelfRenderer: { title: runs("Shorts"), icon: { iconType: "YOUTUBE_SHORTS_BRAND_24" }, contents: shortItems(rows) } } } });

// Videos fill the grid; Shorts get their own shelf above it.
function mixedGrid(rows: VideoRow[], empty: string, byline: boolean, target?: string, choices?: [string, string][]) {
	const shorts = rows.filter((row) => row.is_short);
	const long = rows.filter((row) => !row.is_short);
	const { richGridRenderer } = grid(long, empty, byline, target, choices);
	const contents: object[] = shorts.length ? [shortsShelf(shorts), ...(long.length ? richGridRenderer.contents : [])] : richGridRenderer.contents;
	return { richGridRenderer: { ...richGridRenderer, contents } };
}

// What a chip swaps into the grid. Chip tokens are home:<filter> or channel:<user id>:<order>.
function filtered(token: string, viewer: UserRow | null) {
	const [kind, a, b] = token.split(":");
	const reload = (targetId: string, rows: VideoRow[], byline: boolean) => ({ onResponseReceivedActions: [{ reloadContinuationItemsCommand: { targetId, slot: "RELOAD_CONTINUATION_SLOT_BODY", continuationItems: gridItems(rows, "Nothing here yet.", byline) } }] });
	if (kind === "home") {
		const followed = new Set(viewer && a === "subscriptions" ? subscriptionsOf(viewer.id) : []);
		let rows = recommended(viewer);
		if (a === "subscriptions") rows = rows.filter((row) => followed.has(row.user_id));
		if (a === "recent") rows = rows.filter((row) => Date.now() - Date.parse(row.created_at) < 7 * 86_400_000);
		return reload(HOME_GRID, rows.filter((row) => !row.is_short), true);
	}
	const rows = videos(`${viewer?.id === a ? LISTED : PUBLIC} AND users.id = ?`, a).filter((row) => !row.is_short);
	if (b === "popular") rows.sort((x, y) => y.views - x.views);
	if (b === "oldest") rows.reverse();
	return reload("channel-videos", rows, false);
}

function related(row: VideoRow, viewer: UserRow | null) {
	const others = recommended(viewer, `${PUBLIC} AND videos.id != ?`, row.id).filter((other) => !other.is_short);
	const words = new Set(row.title.toLowerCase().match(/\w{3,}/g) ?? []);
	const groups: [string, VideoRow[]][] = [
		["All", others],
		[`From ${channel(row.user_id).name}`, others.filter((o) => o.user_id === row.user_id)],
		["Related", others.filter((o) => o.title.toLowerCase().match(/\w{3,}/g)?.some((word) => words.has(word)))],
	];
	const chips = groups.filter(([, rows]) => rows.length).map(([label, rows], index) => chip(label, index === 0, { relatedChipCommand: { targetSectionIdentifier: "watch-next-feed", loadCached: false, contents: rows.map((o) => lockup(o, true, true)) } }));
	return [
		{ relatedChipCloudRenderer: { content: { chipCloudRenderer: { chips } } } },
		{ itemSectionRenderer: { sectionIdentifier: "watch-next-feed", targetId: "watch-next-feed", contents: others.map((o) => lockup(o, true, true)) } },
	];
}

const tabs = (title: string, content: object) => ({ twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { title, selected: true, content } }] } });

function home(viewer: UserRow | null) {
	const choices: [string, string][] = [["All", "home:all"], ["Recently uploaded", "home:recent"], ...(viewer ? [["Subscriptions", "home:subscriptions"] as [string, string]] : [])];
	return { contents: tabs("Home", mixedGrid(recommended(viewer), "No videos yet. Upload the first one.", true, HOME_GRID, choices)) };
}

function subscriptionsPage(viewer: UserRow | null) {
	const ids = new Set(viewer ? subscriptionsOf(viewer.id) : []);
	const rows = videos(PUBLIC).filter((row) => ids.has(row.user_id));
	return { contents: tabs("Subscriptions", grid(rows, viewer ? "Subscribe to a channel to see its videos here." : "Sign in to see your subscriptions.")) };
}

// "she/her", to everyone or only to subscribers, as the channel chose.
function pronounsFor(userId: string, subscriber: boolean): string[] {
	const saved = (db.query("SELECT pronouns FROM users WHERE id = ?").get(userId) as { pronouns: string }).pronouns;
	const { words, visibility } = saved ? JSON.parse(saved) as { words: string[]; visibility: string } : { words: [], visibility: "" };
	return words.length && (subscriber || visibility === "PRONOUNS_VISIBILITY_PUBLIC") ? [words.join("/")] : [];
}

// The picture, poll, quiz or video under a post's words.
function postAttachment(entry: Post, viewer: UserRow | null) {
	const extra = extraOf(entry);
	const picture = (name: string) => ({ thumbnails: [{ url: imageUrl(name) ?? "", width: 640, height: 640 }] });
	if (extra.images) {
		const all = Array.from({ length: extra.images }, (_, n) => ({ backstageImageRenderer: { image: picture(postImage(entry.id, n)) } }));
		return all.length === 1 ? all[0] : { postMultiImageRenderer: { images: all } };
	}
	if (extra.video) {
		const row = watchable(extra.video, viewer);
		return row ? { videoRenderer: card(row) } : undefined;
	}
	if (!extra.options) return undefined;
	const counts = votes(entry.id, extra.options.length);
	const others = counts.reduce((a, b) => a + b, 0) - (entry.voted === null ? 0 : 1);
	const quiz = extra.correct !== undefined;
	const choices = extra.options.map((option, n) => {
		const rest = counts[n]! - (entry.voted === n ? 1 : 0);
		const mine = (rest + 1) / (others + 1), theirs = others ? rest / (others + 1) : 0;
		const share = entry.voted === n ? mine : theirs;
		const percent = (ratio: number) => text(`${Math.round(ratio * 100)}%`);
		return {
			text: runs(option.text), image: option.image ? picture(optionImage(entry.id, n)) : undefined,
			selected: entry.voted === n, isSelected: entry.voted === n,
			...(quiz ? { isCorrect: extra.correct === n, explanation: extra.correct === n && extra.explanation ? runs(extra.explanation) : undefined } : {}),
			voteRatio: entry.voted === null ? undefined : share, votePercentage: entry.voted === null ? undefined : percent(share),
			voteRatioIfSelected: mine, votePercentageIfSelected: percent(mine), voteRatioIfNotSelected: theirs, votePercentageIfNotSelected: percent(theirs),
			...(viewer ? { selectServiceEndpoint: post("backstage/post_action", { performCommentActionEndpoint: { action: `vote:${entry.id}:${n}` } }), deselectServiceEndpoint: post("backstage/post_action", { performCommentActionEndpoint: { action: `unvote:${entry.id}:${n}` } }) } : { signinEndpoint: linkEndpoint("/login") }),
		};
	});
	const total = text(plural(others + (entry.voted === null ? 0 : 1), "vote"));
	return quiz ? { quizRenderer: { choices, totalVotes: total } }
		: { pollRenderer: { choices, totalVotes: total, type: extra.options.some((o) => o.image) ? "POLL_TYPE_IMAGE" : "POLL_TYPE_TEXT" } };
}

const isScheduled = (entry: Post) => Date.parse(entry.created_at) > Date.now();

// One post, on the Posts tab or its own page. Its author and the channel's owner can archive or delete it.
function postRenderer(entry: Post, viewer: UserRow | null, ownPage = false) {
	const author = channel(entry.user_id);
	const act = (action: string) => post("backstage/post_action", { performCommentActionEndpoint: { action: `${action}:${entry.id}` } });
	const page = endpoint(`/post/${entry.id}`, "BROWSE", { browseEndpoint: { browseId: "FEpost_detail", params: entry.id } });
	const confirm = { confirmDialogEndpoint: { content: { confirmDialogRenderer: {
		title: runs("Delete post"), dialogMessages: [runs("Delete this post and its comments permanently?")],
		confirmButton: { buttonRenderer: { style: "STYLE_BLUE_TEXT", size: "SIZE_DEFAULT", text: runs("Delete"), serviceEndpoint: act("delete") } },
		cancelButton: { buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", text: runs("Cancel") } },
	} } } };
	const others = entry.likes - (entry.liked === 1 ? 1 : 0);
	const manages = viewer && (viewer.id === entry.user_id || viewer.id === channelOf(entry));
	// The second action is the client's own: it unlights the other thumb and redraws the count.
	const rate = (action: string, voteStatus: string) => post("backstage/post_action", { performCommentActionEndpoint: { action: `${action}:${entry.id}`, clientActions: [{ updateCommentVoteAction: { voteStatus, voteCount: text(others + (voteStatus === "LIKE" ? 1 : 0) ? compact.format(others + (voteStatus === "LIKE" ? 1 : 0)) : "0") } }] } });
	const items = [
		...(manages ? [serviceItem(entry.archived ? "Unarchive" : "Archive", "ARCHIVE", act(entry.archived ? "unarchive" : "archive")), linkItem("Delete", "DELETE", confirm)] : []),
		...(viewer && viewer.id !== entry.user_id ? [serviceItem("Report", "FLAG", reportCommand(entry.id))] : []),
	];
	const thumb = (icon: "LIKE" | "DISLIKE", on: boolean, labels: { off: string; on: string; aria: string }, action: string) => ({ toggleButtonRenderer: {
		style: { styleType: "STYLE_TEXT" }, size: { sizeType: "SIZE_DEFAULT" }, isToggled: on, isDisabled: false,
		defaultIcon: { iconType: icon }, toggledIcon: { iconType: icon }, accessibility: { label: labels.aria }, defaultTooltip: labels.off, toggledTooltip: labels.on,
		defaultServiceEndpoint: viewer ? rate(action, icon) : linkEndpoint("/login"), toggledServiceEndpoint: rate(`un${action}`, "INDIFFERENT"),
	} });
	return { backstagePostThreadRenderer: { post: { backstagePostRenderer: {
		postId: entry.id, authorText: runs(author.name, channelEndpoint(author)), authorThumbnail: images(author.photo), authorEndpoint: channelEndpoint(author),
		contentText: runs(entry.body), publishedTimeText: runs(isScheduled(entry) ? `Scheduled for ${new Date(entry.created_at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}` : age(entry.created_at), page),
		backstageAttachment: postAttachment(entry, viewer),
		voteCount: entry.likes ? text(compact.format(entry.likes)) : undefined,
		actionButtons: { commentActionButtonsRenderer: {
			style: "COMMENT_ACTION_BUTTON_STYLE_TYPE_DESKTOP_TOOLBAR",
			likeButton: thumb("LIKE", entry.liked === 1, { off: "Like", on: "Unlike", aria: `Like this post along with ${others} other people` }, "like"),
			dislikeButton: thumb("DISLIKE", entry.liked === -1, { off: "Dislike", on: "Remove dislike", aria: "Dislike this post" }, "dislike"),
			shareButton: { buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", icon: { iconType: "SHARE" }, accessibility: { label: "Share" }, command: shareCommand(entry.id) } },
			replyButton: ownPage ? undefined : { buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", icon: { iconType: "COMMENT" }, text: entry.comments ? runs(compact.format(entry.comments)) : undefined, navigationEndpoint: page, accessibility: { label: "Comments" } } },
		} },
		actionMenu: items.length ? { menuRenderer: { items, accessibility: moreActions } } : undefined,
	} } } };
}

// What the post box's editors draw from.
function postBox(userId: string, viewer: UserRow) {
	const me = channel(viewer.id), own = viewer.id === userId;
	const button = (label: string, iconType: string, extra: object = {}) => ({ buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", text: runs(label), icon: { iconType }, ...extra } });
	const upload = { backstageImageUploadEndpoint: { uploadUrl: "/post-image-upload", channelId: me.channelId, imageValidationInfo: { maxFileSizeMb: 16, allowedMaxAspectRatio: 10 } } };
	const answers = { minPollOptions: 2, maxPollOptions: 5, maxPollOptionChars: 65, minPollOptionChars: 1, optionPlaceholderText: runs("Option"), optionDefaultText: runs("Option"), pollOptionData: { removeOptionAltText: "Remove option" }, addOptionButton: button("Add another option", "ADD") };
	const schedule = { showSchedulingPanelCommand: {
		dateTimePicker: { dateTimePickerRenderer: { header: runs("Schedule post"), defaultTimeSec: String(Math.ceil(Date.now() / 3_600_000 + 24) * 3600) } },
		scheduleButton: { buttonRenderer: { style: "STYLE_PRIMARY", size: "SIZE_DEFAULT", text: runs("Schedule") } },
	} };
	return { backstagePostDialogRenderer: {
		purpose: "BACKSTAGE_POST_DIALOG_PURPOSE_CREATE",
		authorThumbnail: images(me.photo), authorText: runs(me.name), placeholderText: runs(own ? "Share a sneak peek of your next video" : "Write something on this channel"),
		visibilityLabel: runs("Visibility: Public"),
		imageButton: button("Image", "IMAGE", { navigationEndpoint: { backstageImageUploadEndpoint: { ...upload.backstageImageUploadEndpoint, imageEditor: { backstageMultiImageSelectRenderer: {
			dragLabel: runs("Drag up to 5 pictures here"), selectButton: runs("Select from your computer"), addImageButton: button("Add picture", "ADD"),
			fileSizeError: "Pictures can be up to 16 MB.", invalidError: "Use a JPEG, PNG or GIF picture.", invalidAspectRatioError: "That picture is too long or too wide.", multiImageExceedMaxImageCountError: "Add up to 5 pictures.",
		} } } } }),
		imagePollButton: button("Image poll", "POLL", { command: { createImagePollCommand: {} } }),
		pollButton: button("Text poll", "POLL", { command: { createPollAction: {} } }),
		quizButton: button("Quiz", "QUIZ", { command: { createQuizCommand: {} } }),
		videoLinkButton: button("Video", "VIDEO_LINK", { command: { addVideoLinkAction: {} } }),
		pollEditorInfo: answers, imagePollEditorInfo: answers,
		imagePollEditorRenderer: { imagePollEditorRenderer: { cellTemplate: { onEmptyCellTap: upload }, addOptionButtonText: runs("Add another option"), repositionImagesButtonLabel: runs("Reposition images"), invalidFileSizeError: "Pictures can be up to 16 MB.", invalidFileTypeError: "Use a JPEG, PNG or GIF picture.", invalidAspectRatioError: "That picture is too long or too wide." } },
		quizEditorInfo: { minQuizOptions: 2, maxQuizOptions: 4, maxQuizOptionChars: 65, minQuizOptionChars: 1, maxQuizExplanationChars: 400, optionPlaceholderText: runs("Answer"), explanationPlaceholderText: runs("Explain why this is correct (optional)"), addOptionButton: button("Add answer", "ADD"), markAnswerButton: button("Mark as correct", "CHECK"), removeOptionButtonA11yText: { accessibilityData: { label: "Remove answer" } } },
		postButton: { buttonRenderer: { style: "STYLE_PRIMARY", size: "SIZE_DEFAULT", text: runs("Post"), serviceEndpoint: post("backstage/create_post", { createBackstagePostEndpoint: { createBackstagePostParams: userId } }) } },
		postOptionsMenu: own ? { menuRenderer: { items: [serviceItem("Schedule post", "CLOCK", schedule)] } } : undefined,
		cancelButton: { buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", text: runs("Cancel") } },
	} };
}

// The Posts tab. Anyone signed in can write on a channel; its owner also sees what is scheduled and archived.
function postsContent(userId: string, viewer: UserRow | null, view: View = "published") {
	const contents: object[] = postsOn(userId, viewer?.id, view).map((entry) => postRenderer(entry, viewer));
	const c = channel(userId);
	const filter = (title: string, name: View) => ({ title: runs(title), selected: view === name, navigationEndpoint: endpoint(`/@${c.handle}/posts${name === "published" ? "" : `?view=${name}`}`, "CHANNEL", { browseEndpoint: { browseId: c.channelId, params: name === "published" ? "posts" : `posts:${name}`, canonicalBaseUrl: `/@${c.handle}` } }) });
	const header = viewer ? { commentsHeaderRenderer: { isBackstageContent: true,
		backstagePostDialog: view === "published" ? postBox(userId, viewer) : undefined,
		postStreamFilter: viewer.id === userId ? { postStreamFilterRenderer: { tabs: [filter("PUBLISHED", "published"), filter("SCHEDULED", "scheduled"), filter("ARCHIVED", "archived")] } } : undefined,
	} } : undefined;
	if (!contents.length) contents.push({ messageRenderer: { text: runs(view === "published" ? "This channel hasn't posted yet." : `Nothing ${view}.`) } });
	return { sectionListRenderer: { contents: [{ itemSectionRenderer: { sectionIdentifier: "backstage-item-section", targetId: "channel-posts", header, contents } }] } };
}

// A post's own page, with its comments under it.
function postPage(postId: string, viewer: UserRow | null) {
	const entry = postById(postId, viewer?.id);
	const contents = entry
		? [{ itemSectionRenderer: { sectionIdentifier: "backstage-item-section", contents: [postRenderer(entry, viewer, true)] } },
			{ itemSectionRenderer: { sectionIdentifier: "comment-item-section", targetId: "comments-section", contents: [{ continuationItemRenderer: { trigger: "CONTINUATION_TRIGGER_ON_ITEM_SHOWN", continuationEndpoint: post("next", { continuationCommand: { token: `comments:${entry.id}`, request: "CONTINUATION_REQUEST_TYPE_WATCH_NEXT" } }) } }] } }]
		: [{ itemSectionRenderer: { contents: [{ messageRenderer: { text: runs("This post isn't available.") } }] } }];
	return { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { sectionListRenderer: { contents } } } }] } } };
}

// Comments sit on a video or a post. user_id is whoever runs that page.
function commentable(id: string, viewer: UserRow | null) {
	const video = watchable(id, viewer);
	if (video) return { id: video.id, user_id: video.user_id };
	const entry = postById(id, viewer?.id);
	return entry ? { id: entry.id, user_id: channelOf(entry) } : undefined;
}

function channelPage(userId: string, viewer: UserRow | null, studio: string, requested = "") {
	const [tab = "", view] = requested.split(":");
	const postsView: View = view === "scheduled" || view === "archived" ? view : "published";
	const c = channel(userId);
	const own = viewer?.id === userId;
	const rows = videos(`${own ? LISTED : PUBLIC} AND users.id = ?`, userId);
	const banner = imageUrl(`banner-${userId}`);
	const stateKey = key("subscription", c.channelId);
	const subscribed = viewer ? isSubscribed(viewer.id, userId) : false;
	const button = (title: string, href: string) => ({ buttonViewModel: { title, style: "BUTTON_VIEW_MODEL_STYLE_MONO", type: "BUTTON_VIEW_MODEL_TYPE_TONAL", buttonSize: "BUTTON_VIEW_MODEL_SIZE_DEFAULT", onTap: { innertubeCommand: linkEndpoint(href) } } });
	const actions = own
		? [button("Customize channel", `${studio}/channel/${c.channelId}/editing`), button("Manage videos", `${studio}/studio`)]
		: viewer ? [subscribeViewModel(userId)] : [button("Subscribe", "/login")];
	const channelTab = (title: string, path: string, params: string) => ({ tabRenderer: {
		title, selected: params === (tab || "home"),
		endpoint: endpoint(`/@${c.handle}${path}`, "CHANNEL", { browseEndpoint: { browseId: c.channelId, params, canonicalBaseUrl: `/@${c.handle}` } }),
		content: params !== (tab || "home") ? undefined : params === "posts" ? postsContent(userId, viewer, viewer?.id === userId ? postsView : "published") : params === "videos"
			? grid(rows.filter((row) => !row.is_short), "This channel has no videos.", false, "channel-videos", [["Latest", `channel:${userId}:latest`], ["Popular", `channel:${userId}:popular`], ["Oldest", `channel:${userId}:oldest`]])
			: params === "shorts"
			? { richGridRenderer: { contents: shortItems(rows.filter((row) => row.is_short)) } }
			: mixedGrid(rows, "This channel has no videos.", false),
	} });
	return {
		header: { pageHeaderRenderer: { pageTitle: c.name, content: { pageHeaderViewModel: {
			title: { dynamicTextViewModel: { text: badged(c) } },
			image: { decoratedAvatarViewModel: { avatar: { avatarViewModel: { image: { sources: images(c.photo).thumbnails }, avatarImageSize: "AVATAR_SIZE_XXXL" } } } },
			metadata: { contentMetadataViewModel: { delimiter: " • ", metadataRows: [{ metadataParts: [{ text: { content: `@${c.handle}` } }, ...pronounsFor(userId, own || subscribed).map((content) => ({ text: { content } })), { text: { content: plural(subscriberCount(userId), "subscriber") } }, { text: { content: plural(rows.length, "video") } }] }] } },
			description: { descriptionPreviewViewModel: { description: { content: c.description || "More about this channel" } } },
			actions: { flexibleActionsViewModel: { actionsRows: [{ actions }] } },
			banner: banner ? { imageBannerViewModel: { image: { sources: images(banner, 2048, 339).thumbnails }, style: "IMAGE_BANNER_STYLE_INSET" } } : undefined,
		} } } },
		metadata: { channelMetadataRenderer: { title: c.name, description: c.description, externalId: c.channelId, avatar: images(c.photo) } },
		contents: { twoColumnBrowseResultsRenderer: { tabs: [channelTab("Home", "", "home"), channelTab("Videos", "/videos", "videos"), ...(rows.some((row) => row.is_short) ? [channelTab("Shorts", "/shorts", "shorts")] : []), ...(settings().posts && (viewer || tab === "posts" || postsOn(userId).length) ? [channelTab("Posts", "/posts", "posts")] : [])] } },
		frameworkUpdates: entities({ key: stateKey, type: "subscriptionStateEntity", value: { subscribed } }),
	};
}

// A search result: the card, plus what starts its hover preview, the two buttons over it and the shorter stats.
function searchCard(row: VideoRow) {
	const views = text(compact.format(row.views));
	return { ...card(row), viewCountText: views, shortViewCountText: views, publishedTimeText: text(shortAge(row.created_at)), inlinePlaybackEndpoint: watchEndpoint(row.id), meowButtons: previewButtons(row.id) };
}

const shelfButton = (iconName: string, title: string) => ({ buttonViewModel: { iconName, title, style: "BUTTON_VIEW_MODEL_STYLE_MONO", type: "BUTTON_VIEW_MODEL_TYPE_OUTLINE", buttonSize: "BUTTON_VIEW_MODEL_SIZE_DEFAULT", iconPosition: "BUTTON_VIEW_MODEL_ICON_POSITION_TRAILING" } });
const searchShorts = (rows: VideoRow[]) => ({ gridShelfViewModel: {
	header: { sectionHeaderViewModel: { headline: { content: "Shorts" }, leadingAccessory: { image: { sources: [{ clientResource: { imageName: "YOUTUBE_SHORTS_BRAND_24" } }] } } } },
	contents: rows.map((row) => shortLockup(row, true)),
	contentAspectRatio: "GRID_SHELF_CONTENT_ASPECT_RATIO_TWO_BY_THREE",
	enableVerticalExpansion: true, minCollapsedItemCount: 5, showMoreButton: shelfButton("EXPAND", "Show more"), showLessButton: shelfButton("COLLAPSE", "Show less"),
} });

function search(query: string, viewer: UserRow | null) {
	const needle = query.trim().toLowerCase();
	const matches = channels().map((c) => channel(c.id)).filter((c) => needle && `${c.name} ${c.handle}`.toLowerCase().includes(needle));
	const found = videos(PUBLIC).filter((row) => `${row.title} ${row.description} ${row.username} ${videoSettings(row.id).tags?.map((t) => t.value).join(" ") ?? ""}`.toLowerCase().includes(needle));
	const contents: object[] = [
		...matches.map((c) => ({ channelRenderer: {
			channelId: c.channelId, title: text(c.name), ownerBadges: ownerBadges(c), navigationEndpoint: channelEndpoint(c), thumbnail: images(c.photo),
			subscriberCountText: text(`@${c.handle}`), videoCountText: text(plural(subscriberCount(c.id), "subscriber")), descriptionSnippet: runs(c.description.slice(0, 200)),
			subscribeButton: viewer?.id === c.id ? undefined : subscribeButton(c.id, viewer),
		} })),
	];
	// Shorts get a row of their own after the first two videos.
	const results: object[] = found.filter((row) => !row.is_short).map((row) => ({ videoRenderer: searchCard(row) }));
	const shorts = found.filter((row) => row.is_short);
	if (shorts.length) results.splice(2, 0, searchShorts(shorts));
	contents.push(...results);
	if (!contents.length) contents.push({ messageRenderer: { text: runs("No results found") } });
	return { estimatedResults: String(matches.length + found.length), contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents } }] } } } } };
}

function watchable(id: string, viewer: UserRow | null): VideoRow | undefined {
	return videos(`videos.id = ? AND videos.file_size > 0 AND users.banned = 0`, id).find((row) => row.user_id === viewer?.id || (!row.draft && row.privacy !== "VIDEO_PRIVACY_PRIVATE"));
}

function sharePanel(id: string, origin: string) {
	const url = postById(id) ? `${origin}/post/${id}` : `${origin}/watch?v=${id}`;
	return { actions: [{ openPopupAction: { popupType: "DIALOG", popup: { unifiedSharePanelRenderer: {
		title: runs("Share"),
		contents: [{ thirdPartyNetworkSection: {
			shareTargetContainer: { thirdPartyShareTargetSectionRenderer: { shareTargets: [] } },
			copyLinkContainer: { copyLinkRenderer: { shortUrl: url, copyButton: { buttonRenderer: { style: "STYLE_MONO_FILLED", size: "SIZE_DEFAULT", text: runs("Copy"), command: { copyTextEndpoint: { text: url } } } } } },
		} }],
	} } } }] };
}

function addToPlaylistDialog(videoId: string, userId: string) {
	const edit = (playlistId: string, action: object) => post("browse/edit_playlist", { playlistEditEndpoint: { playlistId, actions: [action] } });
	return { actions: [{ openPopupAction: { popupType: "DIALOG", popup: { addToPlaylistRenderer: {
		title: runs("Save to..."),
		playlists: playlistsOf(userId).map((list) => ({ playlistAddToOptionRenderer: {
			playlistId: list.id, title: text(list.title), privacy: "PRIVATE", containsSelectedVideos: playlistVideoIds(list.id).includes(videoId) ? "ALL" : "NONE",
			addToPlaylistServiceEndpoint: edit(list.id, { action: "ACTION_ADD_VIDEO", addedVideoId: videoId }),
			removeFromPlaylistServiceEndpoint: edit(list.id, { action: "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", removedVideoId: videoId }),
		} })),
		actions: [{ addToPlaylistCreateRenderer: {
			openCreateLink: { compactLinkRenderer: { title: text("Create new playlist"), icon: { iconType: "ADD" } } },
			nameInput: { textInputFormFieldRenderer: { label: "Name", maxCharacterLimit: 150 } }, privacyInput: {},
			createAction: { buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", text: runs("Create") } },
			serviceEndpoint: post("playlist/create", { createPlaylistServiceEndpoint: { videoIds: [videoId] } }),
		} }],
	} } } }] };
}

function reportForm(params: string) {
	const button = (label: string, style: string) => ({ buttonRenderer: { style, size: "SIZE_DEFAULT", text: runs(label) } });
	return { actions: [{ openPopupAction: { popupType: "DIALOG", popup: { reportFormModalRenderer: {
		title: runs("Report"),
		optionsSupportedRenderers: { optionsRenderer: { items: REPORT_REASONS.map((reason) => ({ optionSelectableItemRenderer: { text: runs(reason), submitEndpoint: post("flag/flag", { flagEndpoint: { flagAction: `${params}|${reason}` } }) } })) } },
		submitButton: button("Report", "STYLE_BLUE_TEXT"), cancelButton: button("Cancel", "STYLE_TEXT"),
	} } } }] };
}

type Library = { videoId?: string; title?: string; videoIds?: string[]; playlistId?: string; actions?: { action?: string; addedVideoId?: string; removedVideoId?: string }[]; feedbackTokens?: string[]; params?: string; flagAction?: string; action?: string };

// The player's "Add to queue" lists. They need no account and are not saved playlists.
// shortcut: held in memory, so a restart empties them; store them if queues must outlive the server.
const queues = new Map<string, string[]>();
type QueueStep = { action?: string; addedVideoId?: string; addedVideoPosition?: number; removedVideoId?: string; setVideoId?: string };
export function queueChange(body: { params?: string; playlistId?: string; videoIds?: string[]; actions?: (string | QueueStep)[] }, viewer: string | undefined): { playlistId: string } | undefined {
	const playable = (id: unknown): id is string => typeof id === "string" && Boolean(watchable(id, viewer ? { id: viewer } as UserRow : null));
	if (body.params === "CAQ%3D") {
		const playlistId = `TLPQ${crypto.randomUUID()}`;
		queues.set(playlistId, (body.videoIds ?? []).slice(0, 200).filter(playable));
		if (queues.size > 500) queues.delete(queues.keys().next().value!);
		return { playlistId };
	}
	const list = queues.get(body.playlistId ?? "");
	if (!list) return;
	for (const step of (body.actions ?? []) as QueueStep[]) {
		if (step.action === "ACTION_ADD_VIDEO" && list.length < 200 && playable(step.addedVideoId)) list.splice(step.addedVideoPosition ?? list.length, 0, step.addedVideoId);
		const gone = list.indexOf(step.removedVideoId ?? step.setVideoId ?? "");
		if (step.action?.startsWith("ACTION_REMOVE") && gone >= 0) list.splice(gone, 1);
	}
	return { playlistId: body.playlistId! };
}

// The watch data with the queue beside the player, which the miniplayer lists and plays through.
function queued(data: any, playlistId: string | undefined, videoId: string, viewer: UserRow | null) {
	const rows = (queues.get(playlistId ?? "") ?? []).map((id) => watchable(id, viewer)).filter((row) => row !== undefined && row !== null);
	const results = data?.contents?.twoColumnWatchNextResults;
	if (!rows.length || !results) return data;
	const at = Math.max(rows.findIndex((row) => row.id === videoId), 0);
	const go = (row: VideoRow, index: number) => endpoint(`/watch?v=${row.id}&list=${playlistId}`, "WATCH", { watchEndpoint: { videoId: row.id, playlistId, index } });
	const contents = rows.map((row, index) => ({ playlistPanelVideoRenderer: {
		videoId: row.id, playlistSetVideoId: row.id, selected: index === at, title: text(row.title), longBylineText: runs(channel(row.user_id).name), shortBylineText: runs(channel(row.user_id).name),
		thumbnail: images(imageUrl(row.id) ?? "", 120, 68), lengthText: text(duration(row.duration_ms)), navigationEndpoint: go(row, index),
	} }));
	const next = rows[at + 1];
	results.playlist = { playlist: { title: "Queue", playlistId, contents, currentIndex: at, localCurrentIndex: at, totalVideos: rows.length, isEditable: false } };
	results.autoplay = { autoplay: { sets: next ? [{ mode: "NORMAL", autoplayVideo: go(next, at + 1), nextButtonVideo: go(next, at + 1) }] : [] } };
	return data;
}

// Saving, hiding and reporting. Every video named is checked against what this viewer may watch.
function library(api: string, body: Library, user: UserRow, origin: string): Response {
	const missing = () => Response.json({ error: "Not found." }, { status: 404 });
	if (api === "playlist/get_add_to_playlist") return watchable(body.videoIds?.[0] ?? body.videoId ?? "", user) ? respond(addToPlaylistDialog(body.videoIds?.[0] ?? body.videoId!, user.id)) : missing();
	if (api === "playlist/create") {
		const videoId = body.videoIds?.[0] ?? "";
		const blocked = uploadBlock(user.id);
		if (blocked) return respond({ actions: [toast(blocked.replace("upload", "make playlists"))] });
		const created = createPlaylist(user.id, body.title);
		if (!created) return Response.json({ error: "Give the playlist a name of up to 150 characters." }, { status: 400 });
		if (watchable(videoId, user)) setInPlaylist(created.id, videoId, true);
		return respond({ playlistId: created.id, actions: [toast(`Saved to ${created.title}`)] });
	}
	if (api === "browse/edit_playlist") {
		// Card buttons don't know the viewer, so they name Watch later the way YouTube does.
		if (body.playlistId === "WL") playlistsOf(user.id);
		const list = playlist(body.playlistId === "WL" ? watchLaterId(user.id) : body.playlistId ?? "", user.id);
		if (!list) return missing();
		for (const step of body.actions ?? []) {
			if (step.action === "ACTION_ADD_VIDEO" && watchable(step.addedVideoId ?? "", user)) setInPlaylist(list.id, step.addedVideoId!, true);
			if (step.action === "ACTION_REMOVE_VIDEO_BY_VIDEO_ID") setInPlaylist(list.id, step.removedVideoId ?? "", false);
		}
		return respond({ status: "STATUS_SUCCEEDED", actions: [toast(body.actions?.[0]?.action === "ACTION_ADD_VIDEO" ? `Saved to ${list.title}` : `Removed from ${list.title}`)] });
	}
	if (api === "feedback") {
		// The token is the video to hide, with "|undo" to bring it back.
		for (const token of body.feedbackTokens ?? []) {
			const [videoId, undo] = token.split("|");
			if (watchable(videoId, user)) setNotInterested(user.id, videoId, undo !== "undo");
		}
		return respond({ feedbackResponses: (body.feedbackTokens ?? []).map(() => ({ isProcessed: true })) });
	}
	const [videoId, commentId = "", reason = ""] = (api === "flag/flag" ? body.action ?? body.flagAction : body.params)?.split("|") ?? [];
	if (!commentable(videoId ?? "", user) || (commentId && commentById(commentId)?.video_id !== videoId)) return missing();
	if (api === "flag/get_form") return respond(reportForm(`${videoId}|${commentId}`));
	return report(user.id, videoId, commentId, reason) ? respond({ actions: [toast("Thanks for reporting. An admin will take a look.")] }) : missing();
}

function likeButtons(row: VideoRow, viewer: UserRow | null) {
	const mine = viewer ? rating(row.id, viewer.id) : "INDIFFERENT";
	const others = likeCount(row.id, viewer?.id);
	const hidden = videoSettings(row.id).allowRatings === false && viewer?.id !== row.user_id;
	const counted = (n: number) => hidden ? "Like" : compact.format(n);
	const button = (iconName: string, title: string | undefined, label: string, action: string) => ({ buttonViewModel: {
		iconName, title, accessibilityText: label, tooltip: label, style: "BUTTON_VIEW_MODEL_STYLE_MONO", type: "BUTTON_VIEW_MODEL_TYPE_TONAL", buttonSize: "BUTTON_VIEW_MODEL_SIZE_DEFAULT",
		onTap: { innertubeCommand: viewer ? post(`like/${action}`, { likeEndpoint: { status: action === "removelike" ? "INDIFFERENT" : action.toUpperCase(), target: { videoId: row.id } } }) : linkEndpoint("/login") },
	} });
	const statusKey = key("like", row.id);
	return {
		entity: { key: statusKey, type: "likeStatusEntity", value: { likeStatus: mine } },
		renderer: { segmentedLikeDislikeButtonViewModel: {
			likeButtonViewModel: { likeButtonViewModel: {
				toggleButtonViewModel: { toggleButtonViewModel: { defaultButtonViewModel: button("LIKE", counted(others), "I like this", "like"), toggledButtonViewModel: button("LIKE", counted(others + 1), "Unlike", "removelike"), isToggled: mine === "LIKE", isTogglingDisabled: !viewer } },
				likeStatusEntityKey: statusKey, likeStatusEntity: { key: statusKey, likeStatus: mine },
			} },
			dislikeButtonViewModel: { dislikeButtonViewModel: {
				toggleButtonViewModel: { toggleButtonViewModel: { defaultButtonViewModel: button("DISLIKE", undefined, "I dislike this", "dislike"), toggledButtonViewModel: button("DISLIKE", undefined, "Remove dislike", "removelike"), isToggled: mine === "DISLIKE", isTogglingDisabled: !viewer } },
				dislikeEntityKey: statusKey,
			} },
		} },
	};
}

// The client draws a comment from entities the thread only points at.
function commentThread(comment: Comment, viewer: UserRow | null) {
	const author = channel(comment.user_id);
	const keys = { commentKey: key("comment", comment.id), toolbarStateKey: key("state", comment.id), toolbarSurfaceKey: key("surface", comment.id), commentSurfaceKey: key("comment-surface", comment.id), sharedKey: key("comment-shared", "strings") };
	const liked = viewer ? likedComment(comment.id, viewer.id) : false;
	const others = commentLikes(comment.id, viewer?.id);
	const replies = replyCount(comment.id, viewer?.id);
	const videoId = commentById(comment.id)?.video_id ?? "";
	const ownerId = commentable(videoId, viewer)?.user_id;
	const creator = channel(ownerId ?? comment.user_id);
	const manages = Boolean(viewer && viewer.id === ownerId);
	const thread = comment.parent_id ?? comment.id;
	const replyDialog = viewer ? { createCommentReplyDialogEndpoint: { dialog: { commentReplyDialogRenderer: {
		authorThumbnail: images(channel(viewer.id).photo), placeholderText: runs("Add a reply..."),
		replyButton: { buttonRenderer: { style: "STYLE_PRIMARY", size: "SIZE_DEFAULT", text: runs("Reply"), serviceEndpoint: post("comment/create_comment_reply", { createCommentReplyEndpoint: { createReplyParams: thread } }) } },
		cancelButton: { buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", text: runs("Cancel") } },
	} } } } : linkEndpoint("/login");
	const shown = (label: string, iconType: string) => ({ buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", text: runs(label), icon: { iconType }, iconPosition: "BUTTON_ICON_POSITION_TYPE_LEFT_OF_TEXT" } });
	const repliesLabel = `${replies} ${replies === 1 ? "reply" : "replies"}`;
	const action = (name: "like" | "unlike") => ({ innertubeCommand: viewer ? post("comment/perform_comment_action", { performCommentActionEndpoint: { action: `${name}:${comment.id}` } }) : linkEndpoint("/login") });
	const mine = viewer?.id === comment.user_id;
	const confirmDelete = { confirmDialogEndpoint: { content: { confirmDialogRenderer: {
		title: runs("Delete comment"), dialogMessages: [runs("Delete this comment and its replies permanently?")],
		confirmButton: { buttonRenderer: { style: "STYLE_BLUE_TEXT", size: "SIZE_DEFAULT", text: runs("Delete"), serviceEndpoint: post("comment/perform_comment_action", { performCommentActionEndpoint: { action: `delete:${comment.id}` } }) } },
		cancelButton: { buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", text: runs("Cancel") } },
	} } } };
	const perform = (name: string) => post("comment/perform_comment_action", { performCommentActionEndpoint: { action: `${name}:${comment.id}` } });
	const remove = (label: string) => linkItem(label, "DELETE", confirmDelete);
	const flag = mine ? [] : [serviceItem("Report", "FLAG", reportCommand(videoId, comment.id))];
	const items = manages
		? [...(comment.parent_id ? [] : [serviceItem(comment.pinned ? "Unpin" : "Pin", "KEEP", perform(comment.pinned ? "unpin" : "pin"))]), remove("Remove"), ...flag, ...(mine ? [] : [serviceItem("Hide from channel", "BLOCK", perform("hide"))])]
		: [serviceItem("Copy text", "COPY", { copyTextEndpoint: { text: comment.body } }), ...(mine ? [remove("Delete")] : []), ...flag];
	const menu = { menuEndpoint: { menu: { menuRenderer: { items } } } };
	return {
		reply: { commentThreadRenderer: { commentViewModel: { commentViewModel: { commentId: comment.id, ...keys } } } },
		renderer: { commentThreadRenderer: {
			commentViewModel: { commentViewModel: { commentId: comment.id, pinnedText: comment.pinned ? `Pinned by @${creator.handle}` : undefined, ...keys } },
			replies: replies ? { commentRepliesRenderer: {
				targetId: `comment-replies-item-${comment.id}`, viewReplies: shown(repliesLabel, "EXPAND_MORE"), hideReplies: shown(repliesLabel, "EXPAND_LESS"),
				subThreads: [{ continuationItemRenderer: { trigger: "CONTINUATION_TRIGGER_ON_ITEM_SHOWN", continuationEndpoint: post("next", { continuationCommand: { token: `replies:${comment.id}`, request: "CONTINUATION_REQUEST_TYPE_WATCH_NEXT" } }) } }],
			} } : undefined,
		} },
		entities: [
			{ key: keys.commentKey, type: "commentEntityPayload", value: {
				properties: { commentId: comment.id, content: { content: comment.body }, publishedTime: age(comment.created_at), replyLevel: 0, toolbarStateKey: keys.toolbarStateKey },
				author: { channelId: author.channelId, displayName: `@${author.handle}`, avatarThumbnailUrl: author.photo, isCurrentUser: mine, isCreator: comment.user_id === ownerId, isVerified: author.badge === "verified", isArtist: author.badge === "artist", channelCommand: { innertubeCommand: channelEndpoint(author) } },
				toolbar: { likeCountNotliked: others ? compact.format(others) : "", likeCountLiked: compact.format(others + 1), replyCount: String(replies), creatorThumbnailUrl: creator.photo, heartActiveTooltip: `❤ by @${creator.handle}`, heartInactiveTooltip: "Heart" },
			} },
			{ key: keys.sharedKey, type: "commentSharedEntityPayload", value: { strings: { replyButtonText: "Reply" } } },
			{ key: keys.commentSurfaceKey, type: "commentSurfaceEntityPayload", value: { avatar: { avatarViewModel: { image: { sources: images(author.photo, 40).thumbnails }, avatarImageSize: "AVATAR_SIZE_40", endpoint: { innertubeCommand: channelEndpoint(author) } } } } },
			{ key: keys.toolbarStateKey, type: "engagementToolbarStateEntityPayload", value: { likeState: liked ? "TOOLBAR_LIKE_STATE_LIKED" : "TOOLBAR_LIKE_STATE_INDIFFERENT", heartState: `TOOLBAR_HEART_STATE_${comment.hearted ? "" : "UN"}HEARTED${manages ? "_EDITABLE" : ""}` } },
			{ key: keys.toolbarSurfaceKey, type: "engagementToolbarSurfaceEntityPayload", value: { likeCommand: action("like"), unlikeCommand: action("unlike"), dislikeCommand: action("unlike"), undislikeCommand: action("unlike"), replyCommand: { innertubeCommand: replyDialog }, menuCommand: { innertubeCommand: menu }, ...(manages ? { heartCommand: { innertubeCommand: perform("heart") }, unheartCommand: { innertubeCommand: perform("unheart") } } : {}) } },
		],
	};
}

const commentTotal = (videoId: string, viewer?: string) => { const n = commentCount(videoId, viewer); return { runs: [{ text: compact.format(n) }, { text: n === 1 ? " Comment" : " Comments" }] }; };

function repliesData(commentId: string, viewer: UserRow | null) {
	const threads = repliesTo(commentId, viewer?.id).map((comment) => commentThread(comment, viewer));
	return { frameworkUpdates: entities(...threads.flatMap((thread) => thread.entities)), onResponseReceivedEndpoints: [{ appendContinuationItemsAction: { targetId: `comment-replies-item-${commentId}`, continuationItems: threads.map((thread) => thread.reply) } }] };
}

const commentsClosed = { messageRenderer: { text: runs("Comments are turned off.") } };

function commentsData(videoId: string, viewer: UserRow | null, sort: CommentSort) {
	if (commentsOff(videoSettings(videoId))) return { frameworkUpdates: entities(), onResponseReceivedEndpoints: [
		{ reloadContinuationItemsCommand: { targetId: "comments-section", slot: "RELOAD_CONTINUATION_SLOT_BODY", continuationItems: [commentsClosed] } },
	] };
	const prompt = "Add a comment...";
	const simplebox = viewer ? { commentSimpleboxRenderer: {
		authorThumbnail: images(channel(viewer.id).photo), placeholderText: runs(prompt), avatarSize: "SIMPLEBOX_AVATAR_SIZE_TYPE_DEFAULT",
		submitButton: { buttonRenderer: { style: "STYLE_PRIMARY", size: "SIZE_DEFAULT", text: runs("Comment"), serviceEndpoint: post("comment/create_comment", { createCommentEndpoint: { createCommentParams: videoId } }) } },
		cancelButton: { buttonRenderer: { style: "STYLE_TEXT", size: "SIZE_DEFAULT", text: runs("Cancel") } },
	} } : undefined;
	const reload = (slot: string, continuationItems: object[]) => ({ reloadContinuationItemsCommand: { targetId: "comments-section", slot: `RELOAD_CONTINUATION_SLOT_${slot}`, continuationItems } });
	const choice = (title: string, value: CommentSort) => ({ title, selected: sort === value, serviceEndpoint: post("next", { continuationCommand: { token: `comments:${videoId}:${value}`, request: "CONTINUATION_REQUEST_TYPE_WATCH_NEXT" } }) });
	const sortMenu = { sortFilterSubMenuRenderer: { title: "Sort by", icon: { iconType: "SORT" }, subMenuItems: [choice("Top", "top"), choice("Newest", "new")] } };
	const threads = commentsOn(videoId, sort, viewer?.id).map((comment) => commentThread(comment, viewer));
	return { frameworkUpdates: entities(...threads.flatMap((thread) => thread.entities)), onResponseReceivedEndpoints: [
		reload("HEADER", [{ commentsHeaderRenderer: { countText: commentTotal(videoId, viewer?.id), commentsCount: text(compact.format(commentCount(videoId, viewer?.id))), createRenderer: simplebox, sortMenu } }]),
		reload("BODY", [...threads.map((thread) => thread.renderer), ...(sort === "top" && threads.length ? [{ messageRenderer: { text: runs("Top is selected, so you'll see featured comments") } }] : [])]),
	] };
}

function watchData(row: VideoRow, viewer: UserRow | null, studio: string) {
	const owner = channel(row.user_id);
	const date = new Date(row.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
	const likes = likeButtons(row, viewer);
	const own = viewer?.id === row.user_id;
	const settings = videoSettings(row.id);
	const studioButton = (label: string, path: string) => ({ buttonRenderer: { style: "STYLE_DEFAULT", size: "SIZE_DEFAULT", text: runs(label), navigationEndpoint: linkEndpoint(`${studio}/video/${row.id}/${path === "analytics" ? "analytics/tab-overview/period-default" : path}`) } });
	const action = (iconName: string, title: string | undefined, label: string, command: object) => ({ buttonViewModel: { iconName, title, accessibilityText: label, tooltip: label, style: "BUTTON_VIEW_MODEL_STYLE_MONO", type: "BUTTON_VIEW_MODEL_TYPE_TONAL", buttonSize: "BUTTON_VIEW_MODEL_SIZE_DEFAULT", onTap: { innertubeCommand: command } } });
	const unavailable = (name: string) => clientSignal(toast(`${name} isn't available on MeowTube.`));
	const { likeButtonViewModel } = likes.renderer.segmentedLikeDislikeButtonViewModel;
	const top = own
		? [{ segmentedLikeDislikeButtonViewModel: { likeButtonViewModel } }, action("SHARE", undefined, "Share", shareCommand(row.id)), action("MEGAPHONE", undefined, "Promote", unavailable("Promoting")), action("SPARK", undefined, "Ask", unavailable("Ask")), action("BOOKMARK_BORDER", undefined, "Save", saveCommand(row.id))]
		: [likes.renderer, action("SHARE", "Share", "Share", shareCommand(row.id))];
	const note = (title: string, content: object) => ({ metadataRowRenderer: { title: text(title), contents: [content] } });
	const rows = [
		...(settings.alteredContentSettings?.creatorDisclosedHasAlteredContent === "VIDEO_HAS_ALTERED_CONTENT_YES" ? [note("Altered or synthetic content", runs("Sound or visuals were significantly edited or digitally generated."))] : []),
		...(row.license ? [note("License", runs("Creative Commons Attribution license (reuse allowed)", linkEndpoint("https://support.google.com/youtube/answer/2797468")))] : []),
	];
	const notes = rows.length ? { metadataRowContainerRenderer: { collapsedItemCount: rows.length, rows } } : undefined;
	return {
		currentVideoEndpoint: watchEndpoint(row.id),
		contents: { twoColumnWatchNextResults: {
			results: { results: { contents: [
				{ videoPrimaryInfoRenderer: {
					title: runs(row.title), dateText: text(date), relativeDateText: text(age(row.created_at)),
					viewCount: { videoViewCountRenderer: { viewCount: text(`${row.views.toLocaleString("en-US")} view${row.views === 1 ? "" : "s"}`), shortViewCount: text(plural(row.views, "view")) } },
					videoActions: { menuRenderer: { topLevelButtons: top, items: videoChoices(row.id).filter(([label]) => label !== "Share" && label !== "Not interested" && !(own && (label === "Report" || label === "Save to playlist"))).map(menuItem), accessibility: moreActions } },
				} },
				{ videoSecondaryInfoRenderer: {
					owner: { videoOwnerRenderer: { analyticsButton: own ? studioButton("Analytics", "analytics") : undefined, badges: ownerBadges(owner), thumbnail: images(owner.photo), title: runs(owner.name, channelEndpoint(owner)), navigationEndpoint: channelEndpoint(owner), subscriberCountText: text(plural(subscriberCount(row.user_id), "subscriber")) } },
					subscribeButton: own ? studioButton("Edit video", "edit") : subscribeButton(row.user_id, viewer),
					attributedDescription: { content: row.description },
					descriptionPlaceholder: row.description ? undefined : { runs: [{ text: "No description has been added to this video.", italics: true }] },
					metadataRowContainer: notes,
				} },
				{ itemSectionRenderer: { sectionIdentifier: "comment-item-section", targetId: "comments-section", contents: [{ continuationItemRenderer: { trigger: "CONTINUATION_TRIGGER_ON_ITEM_SHOWN", continuationEndpoint: post("next", { continuationCommand: { token: `comments:${row.id}${settings.defaultCommentSortOrder === "VIDEO_COMMENT_SORT_ORDER_LATEST" ? ":new" : ""}`, request: "CONTINUATION_REQUEST_TYPE_WATCH_NEXT" } }) } }] } },
			] } },
			secondaryResults: { secondaryResults: { results: related(row, viewer) } },
		} },
		frameworkUpdates: entities(likes.entity),
	};
}

function playerData(row: VideoRow, origin: string) {
	const owner = channel(row.user_id);
	const ms = String(row.duration_ms);
	return {
		meowLocal: true,
		playabilityStatus: { status: "OK", playableInEmbed: videoSettings(row.id).allowEmbed !== false },
		paidContentOverlay: videoSettings(row.id).paidProductPlacement === "VIDEO_PAID_PRODUCT_PLACEMENT_NOTIFY" ? { paidContentOverlayRenderer: { text: runs("Includes paid promotion"), durationMs: "10000" } } : undefined,
		streamingData: { expiresInSeconds: "21540", formats: [{ itag: 18, url: `${origin}/media/${row.id}`, mimeType: `${row.content_type}; codecs="avc1.42001E, mp4a.40.2"`, bitrate: Math.round((row.file_size * 8000) / Math.max(row.duration_ms, 1)), width: row.is_short ? 360 : 640, height: row.is_short ? 640 : 360, contentLength: String(row.file_size), quality: "medium", qualityLabel: "360p", approxDurationMs: ms, audioQuality: "AUDIO_QUALITY_LOW" }] },
		videoDetails: { videoId: row.id, title: row.title, lengthSeconds: String(Math.round(row.duration_ms / 1000)), channelId: owner.channelId, shortDescription: row.description, thumbnail: images(imageUrl(row.id) ?? "", 480, 270), author: owner.name, isLiveContent: false },
		// Puts the mute and captions buttons on the hover preview.
		playerConfig: { inlinePlaybackConfig: { showAudioControls: true } },
	};
}

// What the Shorts player draws around a video: channel, title and the buttons down the side.
function reelData(row: VideoRow, viewer: UserRow | null) {
	const owner = channel(row.user_id);
	const likes = likeButtons(row, viewer);
	const { likeButtonViewModel, dislikeButtonViewModel } = likes.renderer.segmentedLikeDislikeButtonViewModel;
	const comments = "engagement-panel-comments-section";
	const button = (iconName: string, title: string, command: object, label = title) => ({ buttonViewModel: { iconName, title, accessibilityText: label, tooltip: label, style: "BUTTON_VIEW_MODEL_STYLE_MONO", type: "BUTTON_VIEW_MODEL_TYPE_TONAL", buttonSize: "BUTTON_VIEW_MODEL_SIZE_DEFAULT", onTap: { innertubeCommand: command } } });
	const stateKey = key("subscription", owner.channelId);
	const bar = {
		decoratedAvatarViewModel: { decoratedAvatarViewModel: { a11yLabel: `Go to channel @${owner.handle}`, avatar: { avatarViewModel: { image: { sources: images(owner.photo).thumbnails }, avatarImageSize: "AVATAR_SIZE_S" } }, rendererContext: tap(channelEndpoint(owner)) } },
		channelName: { content: `@${owner.handle}`, commandRuns: [{ startIndex: 0, length: owner.handle.length + 1, onTap: { innertubeCommand: channelEndpoint(owner) } }] },
		subscribeButtonViewModel: viewer?.id === row.user_id ? undefined : viewer ? subscribeViewModel(row.user_id).subscribeButtonViewModel : button("", "Subscribe", linkEndpoint("/login")),
	};
	return {
		overlay: { reelPlayerOverlayRenderer: {
			style: "REEL_PLAYER_OVERLAY_STYLE_SHORTS",
			reelPlayerHeaderSupportedRenderers: { reelPlayerHeaderRenderer: { timestampText: text(age(row.created_at)) } },
			menu: { menuRenderer: { items: videoChoices(row.id).filter(([label]) => label !== "Share" && label !== "Not interested").map(menuItem), accessibility: moreActions } },
			nextItemButton: { buttonRenderer: {} }, prevItemButton: { buttonRenderer: {} },
			playerOverlay: { reelPlayerOverlayViewModel: {
				metapanel: { reelMetapanelViewModel: { metadataItems: [{ reelChannelBarViewModel: bar }, { shortsVideoTitleViewModel: { text: { content: row.title }, maxLines: 2 } }] } },
				actionBar: { reelActionBarViewModel: { buttonViewModels: [
					likeButtonViewModel,
					dislikeButtonViewModel,
					button("SHORTS_COMMENT", compact.format(commentCount(row.id)), { showEngagementPanelEndpoint: { panelIdentifier: comments, identifier: { tag: comments } } }, "Comments"),
					button("SHORTS_SHARE", "Share", shareCommand(row.id)),
				] } },
			} },
		} },
		engagementPanels: [{ engagementPanelSectionListRenderer: {
			panelIdentifier: comments, targetId: comments, visibility: "ENGAGEMENT_PANEL_VISIBILITY_HIDDEN",
			header: { engagementPanelTitleHeaderRenderer: { title: runs("Comments"), visibilityButton: { buttonRenderer: { icon: { iconType: "CLOSE" }, command: { changeEngagementPanelVisibilityAction: { targetId: comments, visibility: "ENGAGEMENT_PANEL_VISIBILITY_HIDDEN" } } } } } },
			content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { sectionIdentifier: "comment-item-section", targetId: "comments-section", contents: [{ continuationItemRenderer: { trigger: "CONTINUATION_TRIGGER_ON_ITEM_SHOWN", continuationEndpoint: post("next", { continuationCommand: { token: `comments:${row.id}`, request: "CONTINUATION_REQUEST_TYPE_WATCH_NEXT" } }) } }] } }] } },
		} }],
		status: "REEL_ITEM_WATCH_STATUS_SUCCEEDED",
		frameworkUpdates: entities(likes.entity, { key: stateKey, type: "subscriptionStateEntity", value: { subscribed: viewer ? isSubscribed(viewer.id, row.user_id) : false } }),
	};
}

// The player takes the video from the command itself, as YouTube's feed sends it.
function reelCommand(row: VideoRow, viewer: UserRow | null, request: Request, origin: string) {
	const command = reelEndpoint(row.id);
	const unserializedPrefetchData = { playerResponse: { responseContext: {}, ...playerFor(row, viewer, request, origin) }, reelItemWatchResponse: { responseContext: {}, ...reelData(row, viewer) } };
	return { ...command, reelWatchEndpoint: { ...command.reelWatchEndpoint, unserializedPrefetchData } };
}

// The Shorts that scrolling down moves through, newest first, starting after the one playing.
function reelSequence(currentId: string, viewer: UserRow | null, request: Request, origin: string) {
	const rows = recommended(viewer, `${PUBLIC} AND videos.is_short = 1`);
	const at = rows.findIndex((row) => row.id === currentId);
	const next = [...rows.slice(at + 1), ...rows.slice(0, Math.max(at, 0))].slice(0, 30);
	return { entries: next.map((row) => ({ command: reelCommand(row, viewer, request, origin) })) };
}

// The signed-in client gzips its request bodies.
export async function requestJson(request: Request): Promise<unknown> {
	const bytes = new Uint8Array(await request.clone().arrayBuffer());
	try { return JSON.parse(new TextDecoder().decode(bytes[0] === 0x1f && bytes[1] === 0x8b ? Bun.gunzipSync(bytes) : bytes)); } catch { return {}; }
}

// Reports how long the player actually played, for Studio's watch time.
const watchBeacon = '(()=>{let id,ms=0;const last=new WeakMap,flush=()=>{if(id&&ms>=500)navigator.sendBeacon("/api/watch",JSON.stringify({videoId:id,ms:Math.round(ms)}));ms=0};document.addEventListener("timeupdate",e=>{const v=e.target,now=location.pathname==="/watch"?new URLSearchParams(location.search).get("v"):location.pathname.match(/^\\/shorts\\/([\\w-]+)/)?.[1];if(now!==id){flush();id=now}const d=v.currentTime-last.get(v);last.set(v,v.currentTime);if(now&&!v.paused&&v.closest("#movie_player,#shorts-player")&&d>0&&d<2)ms+=d*1000;if(ms>=10000)flush()},true);document.addEventListener("pause",flush,true);addEventListener("pagehide",flush)})()';

// "Use device theme" is f6=0: the server cannot know which that is, so the page decides.
const followDevice = 'const m=matchMedia("(prefers-color-scheme: dark)"),set=()=>document.documentElement.toggleAttribute("dark",m.matches);set();m.onchange=set';

// The stylesheet's :root:root defaults outrank its own theme blocks, which leaves selected chips and buttons blank.
const themeFix = `<script nonce="NONCE">addEventListener("load",()=>{const out=[];for(const sheet of document.styleSheets){let rules;try{rules=sheet.cssRules}catch{continue}for(const r of rules){const own={"[dark]":":root:root[dark]","[light]":":root:root:not([dark])"}[r.selectorText];if(own)out.push(own+"{"+r.style.cssText+"}")}}const style=document.createElement("style");style.textContent=out.join("");document.head.append(style)})</script>`;

// An uploader's own video shows Like without Dislike; square off the half-pill the pair would leave.
const loneLike = "like-button-view-model:only-child button{border-radius:18px!important}like-button-view-model:only-child button::after{display:none!important}";

// The client rejects player data YouTube's servers did not sign (error 282054944), which local videos never are.
// The app script is patched to trust the responses we mark, wherever they came from.
const SIGNATURE_CHECK = /function\((\w+),(\w+),(\w+)\)\{(?=var (\w+);\(\4=\2\.playabilityStatus\?\.status!=="OK"\)\|\|)/;
// The hover preview's request for player data stalls inside the app and never leaves it, so ask our server directly.
const PREVIEW_FETCH = /=async function\([\w$]+,([\w$]+),[\w$]+\)\{(?=var [^;]+;try\{\{let [\w$]+=[\w$]+\(\1\?\.endpoint\?\.commandMetadata,[\w$]+\)\?\.url;)/;

// The channel page has a slot for YouTube's post box, but never fills it from the data: it reads a property nothing sets, behind a service we don't have.
const POST_BOX = /backstagePostDialog:(\{id:"backstage-post-dialog",\s*mapping:\{backstagePostDialogRenderer:)\{matcher:[^{}]*\}/g;

const VIDEO_PICKER = /onLaunchVideoPicker\(\w+\)\{(?=var \w+=\w+\(this\.get\("addVideoLinkAction\.title")/;
const ASK_VIDEO = 'const meowFire=(name,detail)=>this.hostElement.dispatchEvent(new CustomEvent(name,{bubbles:!0,composed:!0,detail}));meowPickVideo().then(v=>{if(!v)return meowFire("yt-video-link-button-cancel");this.selectedVideoId=v.videoId;this.videoPreview={videoRenderer:v};meowFire("yt-video-link-selected",{videoId:v.videoId})});return;';

// Older cards, such as search results, start a preview without the buttons newer ones pass along.
const CARD_BUTTONS = /inlinePlaybackEndpoint:([\w$]+)\.inlinePlaybackEndpoint,navigationEndpoint:\1\.navigationEndpoint,/g;

export const patchAppScript = (js: string) => js
	.replace(CARD_BUTTONS, (head, card) => `${head}topRightControlButtons:${card}.meowButtons,`)
	.replace(VIDEO_PICKER, (head) => head + ASK_VIDEO)
	.replace(POST_BOX, "\"data.backstagePostDialog\":$1\"ytd-backstage-post-dialog-renderer\"")
	.replace(SIGNATURE_CHECK, (head, _, response) => `${head}if(${response}.meowLocal)return!0;`)
	.replace(PREVIEW_FETCH, (head, request) => `${head}const meowId=${request}?.endpoint?.watchEndpoint?.videoId;if(meowId)return fetch("/youtubei/v1/player",{method:"POST",body:JSON.stringify({videoId:meowId})}).then(r=>r.json());`);

// Changes whenever the patch does, so no browser keeps an old patched copy.
const PATCH_VERSION = Bun.hash(`${SIGNATURE_CHECK}${PREVIEW_FETCH}${POST_BOX}${CARD_BUTTONS}${VIDEO_PICKER}${ASK_VIDEO}${patchAppScript}`).toString(36);

// The video picker's list: your own public videos, or everyone's that match a search or a pasted link.
export function pickerVideos(userId: string, query: string) {
	const needle = query.trim().toLowerCase();
	const linked = needle && query.trim().split(/[=/]/).pop();
	const rows = videos(PUBLIC).filter((row) => needle ? row.id === linked || `${row.title} ${row.username}`.toLowerCase().includes(needle) : row.user_id === userId);
	return rows.slice(0, 50).map(card);
}

// The player response for this viewer: the video, or why they can't have it.
// The error the player draws in place of a video, in YouTube's words.
const unplayable = (status: string, reason: string, subreason?: string) => ({ playabilityStatus: { status, reason, errorScreen: { playerErrorMessageRenderer: { reason: text(reason), subreason: subreason ? text(subreason) : undefined, icon: { iconType: "ERROR_OUTLINE" } } } } });
const TERMS = "This video has been removed for violating YouTube's Terms of Service.";

// Why a video was taken down, for everyone including its uploader.
function takedown(id: string) {
	if (db.query("SELECT 1 FROM removed_videos WHERE id = ?").get(id)) return unplayable("ERROR", TERMS);
	const video = db.query("SELECT v.user_id, u.banned FROM videos v JOIN users u ON u.id = v.user_id WHERE v.id = ?").get(id) as { user_id: string; banned: number } | null;
	if (!video) return;
	if (video.banned) return unplayable("ERROR", "This video is no longer available because the YouTube account associated with this video has been terminated.");
	const strike = removalOf(video.user_id, id);
	if (strike) return unplayable("ERROR", strike.kind === "copyright-strike" ? "This video is no longer available due to a copyright claim by MeowTube." : TERMS);
}

// An age-restricted video needs an account, and one whose About you page doesn't say it is under 18.
function tooYoung(row: VideoRow, viewer: UserRow | null): boolean {
	if (videoSettings(row.id).ageRestriction !== "VIDEO_AGE_RESTRICTION_SELF" || viewer?.id === row.user_id) return false;
	if (!viewer) return true;
	const born = (db.query("SELECT birth_year FROM users WHERE id = ?").get(viewer.id) as { birth_year: number | null }).birth_year;
	return Boolean(born && new Date().getFullYear() - born < 18);
}

function playerFor(row: VideoRow | undefined, viewer: UserRow | null, request: Request, origin: string, id = row?.id ?? "") {
	const down = takedown(id);
	if (down) return down;
	if (!row) return gone;
	if (!blockedFor(row, viewer?.id, request)) return tooYoung(row, viewer) ? unplayable("LOGIN_REQUIRED", "Sign in to confirm your age", "This video may be inappropriate for some users.") : playerData(row, origin);
	return legalBlocksOn(row.user_id, row.id).some((s) => countryCodes(s.blocked_countries).includes(viewerCountry(request)))
		? unplayable("UNPLAYABLE", "Video unavailable", "This content is not available on this country domain due to a legal complaint from the government.")
		: unplayable("UNPLAYABLE", "Video unavailable", "This video contains content from a rights holder, who has blocked it in your country on copyright grounds.");
}

const gone = { playabilityStatus: { status: "ERROR", reason: "Video unavailable" } };
function countView(row: VideoRow, request: Request, viewer: UserRow | null) {
	addView(row.id);
	countVisit(row.id, request, viewer);
	if (viewer) payView(row.user_id, viewer.id);
	row.views++;
}

const respond = (value: object) => Response.json({ responseContext: {}, ...value }, { headers: { "cache-control": "no-store" } });
const script = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");

function userByHandle(handle: string): string | undefined {
	const wanted = handle.toLowerCase();
	return channels().find((c) => (c.handle ?? c.username).toLowerCase() === wanted)?.id;
}

type Change = { target?: { videoId?: string }; channelIds?: string[]; createCommentParams?: string; createReplyParams?: string; commentText?: string; actions?: string[]; serializedSharedEntity?: string };

function change(api: string, body: Change, user: UserRow): Response {
	const action = api.split("/")[1];
	if (api.startsWith("like/")) {
		const row = watchable(body.target?.videoId ?? "", user);
		if (!row) return Response.json({ error: "Video not found." }, { status: 404 });
		rate(row.id, user.id, action === "like" ? "LIKE" : action === "dislike" ? "DISLIKE" : "INDIFFERENT");
		return respond({ frameworkUpdates: entities(likeButtons(row, user).entity) });
	}
	if (api.startsWith("subscription/")) {
		const target = channels().find((c) => localChannelId(c.id) === body.channelIds?.[0]);
		if (!target) return Response.json({ error: "Channel not found." }, { status: 404 });
		const subscribed = action === "subscribe";
		setSubscribed(user.id, target.id, subscribed);
		const channelId = localChannelId(target.id);
		return respond({ actions: [{ updateSubscribeButtonAction: { channelId, subscribed: isSubscribed(user.id, target.id) } }], frameworkUpdates: entities({ key: key("subscription", channelId), type: "subscriptionStateEntity", value: { subscribed: isSubscribed(user.id, target.id) } }) });
	}
	if (action === "perform_comment_action") {
		const [, verb, commentId] = body.actions?.[0]?.match(/^(like|unlike|delete|heart|unheart|pin|unpin|hide):(.+)$/) ?? [];
		if (!commentId || !commentable(commentById(commentId)?.video_id ?? "", user)) return Response.json({ error: "Comment not found." }, { status: 404 });
		if (verb === "delete") {
			if (!deleteComment(commentId, user.id)) return Response.json({ error: "You cannot delete that comment." }, { status: 403 });
			return respond({ actions: [{ removeCommentAction: { commentId, actionResult: { status: "STATUS_SUCCEEDED", feedbackText: runs("Comment deleted") } } }] });
		}
		if (verb === "heart" || verb === "unheart" || verb === "pin" || verb === "unpin" || verb === "hide") {
			const videoId = commentById(commentId)!.video_id;
			if (!ownerAction(commentId, user.id, verb)) return Response.json({ error: "Only the channel's owner can do that." }, { status: 403 });
			if (verb === "heart" || verb === "unheart") return respond({ actionResults: [{ status: "STATUS_SUCCEEDED" }] });
			// Pinning and hiding change which comments show and in what order, so send the list again.
			const fresh = commentsData(videoId, user, "top");
			return respond({ frameworkUpdates: fresh.frameworkUpdates, actions: fresh.onResponseReceivedEndpoints });
		}
		likeComment(commentId, user.id, verb === "like");
		return respond({ actionResults: [{ status: "STATUS_SUCCEEDED" }] });
	}
	if (action === "create_comment_reply") {
		const parent = commentById(body.createReplyParams ?? "");
		const reply = parent && commentable(parent.video_id, user) && !commentsOff(videoSettings(parent.video_id)) && addComment(parent.video_id, user.id, body.commentText, parent.parent_id ?? parent.id);
		if (!reply) return Response.json({ error: "Could not post that reply." }, { status: 400 });
		const posted = commentThread(reply, user);
		return respond({ actionResult: { status: "STATUS_SUCCEEDED" }, frameworkUpdates: entities(...posted.entities), actions: [{ createCommentReplyAction: { contents: posted.reply } }] });
	}
	const row = commentable(body.createCommentParams ?? "", user);
	const comment = row && !commentsOff(videoSettings(row.id)) && addComment(row.id, user.id, body.commentText);
	if (!comment) return Response.json({ error: "Could not post that comment." }, { status: 400 });
	const thread = commentThread(comment, user);
	return respond({ actionResult: { status: "STATUS_SUCCEEDED" }, frameworkUpdates: entities(...thread.entities), actions: [{ createCommentAction: { contents: thread.renderer, createCommentParams: row.id } }] });
}

function backstage(api: string, body: Record<string, any>, user: UserRow): Response {
	// Replaces the list of posts in place.
	const reload = (channelUserId: string, view: View) => ({ reloadContinuationItemsCommand: { targetId: "channel-posts", slot: "RELOAD_CONTINUATION_SLOT_BODY", continuationItems: postsContent(channelUserId, user, view).sectionListRenderer.contents[0]!.itemSectionRenderer.contents } });
	if (api === "backstage/create_post") {
		const channelUserId = String(body.createBackstagePostParams);
		const quiz: any[] | undefined = body.quizAttachmentData?.options;
		const publishAt = body.scheduledPublishTimeSec ? Number(body.scheduledPublishTimeSec) * 1000 : undefined;
		const refused = addPost(user.id, body.commentText, {
			channelId: channelUserId,
			images: body.imageAttachment ? [body.imageAttachment.encryptedBlobId] : body.imagesAttachment?.imagesData?.map((i: any) => i?.encryptedBlobId),
			options: quiz ? quiz.map((o) => ({ text: o?.pollOption?.text }))
				: body.pollAttachment?.choices?.map((text: unknown) => ({ text }))
				?? body.pollAttachmentData?.options?.map((o: any) => ({ text: o?.text, image: o?.image?.encryptedBlobId ?? o?.image })),
			correct: quiz?.flatMap((o, n) => (o?.isCorrect ? [n] : [])),
			explanation: quiz?.find((o) => o?.isCorrect)?.pollOption?.explanation,
			video: body.videoAttachment?.videoId,
			// Scheduling on someone else's channel isn't offered.
			publishAt: channelUserId === user.id ? publishAt : undefined,
		});
		return respond({ actions: refused ? [toast(refused)] : [reload(channelUserId, "published"), ...(publishAt ? [toast("Post scheduled.")] : [])] });
	}
	const [, verb = "", postId, choice] = String(body.actions?.[0]).match(/^(like|unlike|dislike|undislike|delete|archive|unarchive|vote|unvote):([\w-]+)(?::(\d))?$/) ?? [];
	const entry = postById(postId ?? "", user.id);
	if (!entry) return respond({ actions: [toast("That post is gone.")] });
	// The tab the post was listed on, which is the one to redraw.
	const view: View = entry.archived ? "archived" : isScheduled(entry) ? "scheduled" : "published";
	if (verb === "delete") return respond({ actions: deletePost(entry.id, user.id) ? [reload(channelOf(entry), view), toast("Post deleted.")] : [toast("You can't delete that post.")] });
	if (verb === "archive" || verb === "unarchive") {
		return respond({ actions: archivePost(entry.id, user.id, verb === "archive") ? [reload(channelOf(entry), view), toast(`Post ${verb}d.`)] : [toast("You can't archive that post.")] });
	}
	if (verb.endsWith("vote")) votePost(entry.id, user.id, verb === "vote" ? Number(choice) : null);
	else ratePost(entry.id, user.id, verb === "like" ? 1 : verb === "dislike" ? -1 : 0);
	return respond({ actionResults: [{ status: "STATUS_SUCCEEDED" }] });
}

export async function youtubeRoute(request: Request, proxy: (request: Request, origin: string) => Promise<Response>): Promise<Response | undefined> {
	const url = new URL(request.url);
	if (request.method === "GET" && url.pathname === "/theme") {
		const from = URL.parse(request.headers.get("referer") ?? "");
		return new Response(null, { status: 303, headers: {
			location: from?.origin === url.origin ? from.pathname + from.search : "/",
			"set-cookie": `PREF=f6=${{ light: "80000", device: "0" }[url.searchParams.get("to") ?? ""] ?? "400"}; Path=/; Max-Age=31536000; SameSite=Lax`,
		} });
	}
	if (request.method === "GET" && url.pathname === "/sw.js") {
		return new Response(offlineWorker.replace('"__LOGO__"', () => JSON.stringify(LOGO)), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
	}
	if (request.method === "GET" && url.pathname === "/video-picker") {
		const viewer = await currentUser(request);
		return viewer ? Response.json(pickerVideos(viewer.id, url.searchParams.get("q") ?? ""), { headers: { "cache-control": "no-store" } }) : new Response(null, { status: 401 });
	}
	const studio = studioOrigin(url.origin);
	if (request.method === "POST" && url.pathname === "/api/watch") {
		if (request.headers.get("origin") !== url.origin) return new Response(null, { status: 403 });
		const viewer = await currentUser(request);
		const seen = await requestJson(request) as { videoId?: string; ms?: number };
		if (watchable(String(seen.videoId ?? ""), viewer)) {
			addWatch(String(seen.videoId), viewer?.id ?? "", Number(seen.ms));
			countWatched(String(seen.videoId), request, viewer, Number(seen.ms));
		}
		return new Response(null, { status: 204 });
	}
	const api = url.pathname.match(/^\/youtubei\/v1\/(browse|search|player|next|guide|account\/account_menu|like\/(?:like|dislike|removelike)|subscription\/(?:subscribe|unsubscribe)|comment\/(?:create_comment|create_comment_reply|perform_comment_action)|notification\/(?:get_notification_menu|get_unseen_count)|share\/get_share_panel|playlist\/(?:get_add_to_playlist|create)|browse\/edit_playlist|feedback|flag\/(?:get_form|flag)|backstage\/(?:create_post|post_action)|reel\/(?:reel_item_watch|reel_watch_sequence))$/)?.[1];

	if (request.method === "POST" && api) {
		const user = await currentUser(request);
		const body = await requestJson(request) as { browseId?: string; query?: string; videoId?: string; continuation?: string; params?: string; target?: { videoId?: string }; channelIds?: string[]; createCommentParams?: string; createReplyParams?: string; commentText?: string; actions?: string[]; serializedSharedEntity?: string };
		if (/^(like|subscription|comment)\//.test(api)) return user ? change(api, body, user) : Response.json({ error: "Sign in first." }, { status: 401 });
		if (api === "playlist/create" || api === "browse/edit_playlist") {
			const queue = queueChange(body as Parameters<typeof queueChange>[0], user?.id);
			if (queue) return respond({ status: "STATUS_SUCCEEDED", ...queue });
		}
		if (/^(playlist\/|browse\/edit_playlist|feedback|flag\/)/.test(api)) return user ? library(api, body as Library, user, url.origin) : respond({ actions: [toast("Sign in first.")] });
		if (api === "guide") return respond(guide(user, studio));
		if (api.startsWith("backstage/")) return user ? backstage(api, body as Record<string, any>, user) : Response.json({ error: "Sign in first." }, { status: 401 });
		if (api === "reel/reel_watch_sequence") return respond(reelSequence((body as { sequenceParams?: string }).sequenceParams ?? "", user, request, url.origin));
		if (api === "reel/reel_item_watch") {
			const id = (body as { playerRequest?: { videoId?: string } }).playerRequest?.videoId ?? body.videoId ?? "";
			const row = watchable(id, user);
			if (row) countView(row, request, user);
			return respond({ ...(row ? reelData(row, user) : {}), playerResponse: { responseContext: {}, ...playerFor(row, user, request, url.origin, id) } });
		}
		if (api === "share/get_share_panel") return respond(commentable(body.serializedSharedEntity ?? "", user) ? sharePanel(body.serializedSharedEntity!, url.origin) : {});
		if (api === "notification/get_unseen_count") return respond({ actions: [{ updateNotificationsUnseenCountAction: { unseenCount: user ? unseenCount(user.id) : 0, handlerData: "NOTIFICATION_ACTION_UPDATE_UNSEEN_COUNT", timeoutMs: 60_000 } }] });
		if (api === "notification/get_notification_menu") {
			if (!user) return respond({});
			markSeen(user.id);
			return respond(notificationMenu(user));
		}
		if (api === "account/account_menu") return user ? respond(accountMenu(user, studio)) : respond({});
		if (api === "search") return respond({ ...search(body.query ?? "", user), topbar: topbar(user, studio) });
		if (api === "browse") {
			// Offline downloads list; YouTube would reject our users.
			if (body.browseId === "SPaccount_downloads") return respond({});
			if (body.continuation) return respond(filtered(body.continuation, user));
			if (body.browseId === "FEwhat_to_watch") return respond({ ...home(user), topbar: topbar(user, studio) });
			if (body.browseId?.startsWith("VL")) return respond({ ...playlistPage(body.browseId.slice(2), user), topbar: topbar(user, studio) });
			if (body.browseId === "FEpost_detail") return respond({ ...postPage(body.params ?? "", user), topbar: topbar(user, studio) });
			if (body.browseId === "FEsubscriptions") return respond({ ...subscriptionsPage(user), topbar: topbar(user, studio) });
			const owner = channels().find((c) => localChannelId(c.id) === body.browseId);
			return owner ? respond({ ...channelPage(owner.id, user, studio, body.params), topbar: topbar(user, studio) }) : undefined;
		}
		const [, commentsFor, sort] = body.continuation?.match(/^comments:([^:]+)(?::(top|new))?$/) ?? [];
		if (commentsFor) return respond(commentable(commentsFor, user) ? commentsData(commentsFor, user, (sort as CommentSort) ?? "top") : {});
		const repliesFor = body.continuation?.match(/^replies:(.+)$/)?.[1];
		if (repliesFor) return respond(commentable(commentById(repliesFor)?.video_id ?? "", user) ? repliesData(repliesFor, user) : {});
		if (!body.videoId) return undefined;
		const row = watchable(body.videoId, user);
		if (api === "player") return respond(playerFor(row, user, request, url.origin, body.videoId));
		// The client asks this once for each video opened from inside the page.
		if (api === "next" && row) countView(row, request, user);
		return respond(row ? { ...queued(watchData(row, user, studio), (body as { playlistId?: string }).playlistId, row.id, user), topbar: topbar(user, studio) } : {});
	}

	// Moving between videos inside the page asks for the next one here.
	const pbj = url.searchParams.get("pbj");
	if (url.pathname === "/watch" && pbj) {
		const user = await currentUser(request);
		const row = watchable(url.searchParams.get("v") ?? "", user);
		if (row && pbj !== "prefetch") {
			countView(row, request, user);
		}
		const response = { responseContext: {}, ...(row ? { ...watchData(row, user, studio), topbar: topbar(user, studio) } : {}) };
		const playerResponse = { responseContext: {}, ...playerFor(row, user, request, url.origin, url.searchParams.get("v") ?? "") };
		return Response.json({ page: "watch", url: `/watch?v=${row?.id ?? ""}`, endpoint: watchEndpoint(row?.id ?? ""), response, playerResponse }, { headers: { "cache-control": "no-store" } });
	}

	if (request.method !== "GET") return undefined;
	const [, handle, tab] = url.pathname.match(/^\/@([^/]+)(?:\/(videos|shorts|posts))?/) ?? [];
	const channelId = url.pathname.match(/^\/channel\/(UC[\w-]+)/)?.[1];
	const postId = url.pathname.match(/^\/post\/([\w-]+)$/)?.[1];
	if (url.pathname !== "/" && url.pathname !== "/watch" && url.pathname !== "/results" && url.pathname !== "/feed/subscriptions" && url.pathname !== "/playlist" && !postId && !handle && !channelId && !/^\/shorts(\/|$)/.test(url.pathname)) return undefined;

	const user = await currentUser(request);
	let data: object = home(user);
	// The shell says which page it is; a borrowed home shell would send a channel URL back to "/".
	let command: object | undefined;
	let player: object | undefined;
	let posterId: string | undefined;
	if (url.pathname === "/results") data = search(url.searchParams.get("search_query") ?? "", user);
	if (url.pathname === "/feed/subscriptions") {
		data = subscriptionsPage(user);
		command = subscriptionsEndpoint;
	}
	if (url.pathname === "/playlist") {
		const id = url.searchParams.get("list") ?? "";
		data = playlistPage(id, user);
		command = playlistEndpoint(id);
	}
	if (postId) {
		data = postPage(postId, user);
		command = endpoint(`/post/${postId}`, "BROWSE", { browseEndpoint: { browseId: "FEpost_detail", params: postId } });
	}
	if (handle || channelId) {
		const owner = handle ? userByHandle(decodeURIComponent(handle)) : channels().find((c) => localChannelId(c.id) === channelId)?.id;
		if (owner) {
			data = channelPage(owner, user, studio, tab === "posts" ? `posts:${url.searchParams.get("view")}` : tab);
			const c = channel(owner);
			// A direct /videos link has to say so, or the client rewrites it to the Home tab.
			command = tab ? endpoint(`/@${c.handle}/${tab}`, "CHANNEL", { browseEndpoint: { browseId: c.channelId, params: tab, canonicalBaseUrl: `/@${c.handle}` } }) : channelEndpoint(c);
		}
	}
	let sequence: object | undefined;
	let reelId = url.pathname.match(/^\/shorts\/([\w-]+)$/)?.[1];
	// A bare /shorts plays the newest one.
	if (/^\/shorts\/?$/.test(url.pathname)) reelId = videos(`${PUBLIC} AND videos.is_short = 1`).find((row) => row.is_short)?.id;
	if (!settings().shorts && /^\/shorts(\/|$)/.test(url.pathname)) {
		const id = url.pathname.split("/")[2];
		return Response.redirect(id ? `${url.origin}/watch?v=${encodeURIComponent(id)}` : `${url.origin}/`, 302);
	}
	if (reelId) {
		const row = watchable(reelId, user);
		if (row) {
			countView(row, request, user);
			data = reelData(row, user);
			command = reelCommand(row, user, request, url.origin);
			sequence = reelSequence(row.id, user, request, url.origin);
		}
		player = playerFor(row, user, request, url.origin, reelId);
		posterId = row?.id;
	}
	if (url.pathname === "/watch") {
		const row = watchable(url.searchParams.get("v") ?? "", user);
		if (row) {
			countView(row, request, user);
		}
		data = row ? watchData(row, user, studio) : {};
		player = playerFor(row, user, request, url.origin, url.searchParams.get("v") ?? "");
		if (row) posterId = row.id;
	}

	// YouTube has no page for a local handle, so borrow the home page's shell for it.
	const response = await proxy(url.pathname === "/watch" || url.pathname === "/results" ? request : new Request(sequence ? `${url.origin}/shorts/` : url.origin, { headers: request.headers }), url.origin);
	const initial = script({ responseContext: {}, ...data, topbar: topbar(user, studio) });
	// Declaring ours first and parking YouTube's anonymous data in a throwaway variable avoids parsing their JSON.
	let html = (await response.text())
		.replace("var ytInitialData = ", () => `var ytInitialData = ${initial};var meowDiscardData = `)
		// The watch page ships its data as a JSON tag instead of a variable.
		.replace(/(<script[^>]*id="yt-initial-data"[^>]*>)[\s\S]*?(<\/script>)/, (_, open, close) => open + initial + close)
		.replace('"LOGGED_IN":false', `"LOGGED_IN":${Boolean(user)}`);
	if (sequence) html = html.replace(/var ytInitialReelWatchSequenceResponse = '[^']*'/, () => `var ytInitialReelWatchSequenceResponse = ${script(JSON.stringify({ responseContext: {}, ...sequence }))}`);
	if (command) html = html
		.replace("window['ytCommand'] = ", () => `window['ytCommand'] = ${script(command)};var meowDiscardCommand = `)
		.replace(/window\['ytUrl'\] = '[^']*'/, () => `window['ytUrl'] = ${script(reelId ? `/shorts/${reelId}` : url.pathname + (url.pathname === "/playlist" ? url.search : ""))}`);
	if (player) html = html.replace("var ytInitialPlayerResponse = ", () => `var ytInitialPlayerResponse = ${script({ responseContext: {}, ...player })};var meowDiscardPlayer = `);
	// The app script is cached for a year, so a browser holding the unpatched copy needs a new URL.
	html = html.replace(/(<script id="base-js"[^>]*? src="[^"]*)"/, `$1?meow=${PATCH_VERSION}"`);
	// YouTube's CSP only runs inline scripts carrying the page's nonce.
	const nonce = html.match(/ nonce="([^"]+)"/)?.[1] ?? "";
	// The player builds its poster from the video id on YouTube's image host; show ours.
	const poster = posterId && imageUrl(posterId);
	const style = poster ? `<style id="meow-poster" nonce="${nonce}">.ytp-cued-thumbnail-overlay-image{background-image:url("${poster}")!important}</style><script nonce="${nonce}">addEventListener("yt-navigate-start",()=>document.getElementById("meow-poster")?.remove())</script>` : "";
	const pref = request.headers.get("cookie")?.match(/(?:^|; )PREF=([^;]*)/)?.[1];
	if (!pref || /f6=[0-9a-f]*4[0-9a-f]{2}/.test(pref)) html = html.replace("<html ", "<html dark ");
	const theme = `<script nonce="${nonce}">if(!/(^|; )PREF=/.test(document.cookie))document.cookie="PREF=f6=400;path=/;max-age=31536000";${/(^|&)f6=0(&|$)/.test(pref ?? "") ? followDevice : ""}</script>`;
	// The top bar and menu show logo.svg in place of the client's built-in logo.
	const logo = (color: string) => `url("data:image/svg+xml,${encodeURIComponent(LOGO.replace("<svg ", `<svg color="${color}" `))}")`;
	const brand = `<style nonce="${nonce}">ytd-logo yt-icon{background:${logo("#0f0f0f")} center/contain no-repeat content-box}html[dark] ytd-logo yt-icon{background-image:${logo("#fff")}}ytd-logo yt-icon>*{visibility:hidden}</style>`;
	html = html.replace("<head>", () => `<head><script nonce="${nonce}">${watchBeacon}</script><script nonce="${nonce}">${videoPicker}</script><script nonce="${nonce}">${offlineScreen}</script><style nonce="${nonce}">${loneLike}yt-player-error-message-renderer #icon{color:#909090}ytd-video-preview .ytp-title{display:none!important}ytd-video-preview .ytInlinePlayerControlsTopRightControlsCircleButton{width:32px;height:32px;margin-bottom:4px}ytd-video-preview .ytInlinePlayerControlsTopRightControlsCircleButton button{width:32px;height:32px;padding:0}</style>${brand}${theme}${themeFix.replace("NONCE", nonce)}${style}`);
	// Over http this script's scheme-less address is blocked by the page's policy, and moving between videos waits on it forever.
	html = html.replaceAll(String.raw`x22\/\/www.google.com\/js\/th\/`, String.raw`x22https:\/\/www.google.com\/js\/th\/`);
	// Streamed, an opened video arrives as get_watch in a wire format of its own; unstreamed it is plain player + next.
	html = html.replaceAll('"web_streaming_watch":true', '"web_streaming_watch":false');
	const headers = new Headers(response.headers);
	headers.set("cache-control", "no-store");
	headers.delete("set-cookie");
	return new Response(html, { status: response.status, headers });
}
