// Studio's Community tab: comments, viewer posts and mentions, in the formats Studio reads.
import { db } from "./db";
import { deletePost, postById, postsOn, ratePost } from "./posts";
import { addComment, commentById, commentLikes, deleteComment, likeComment, likedComment, ownerAction, repliesTo, type Comment } from "./social";
import { imageUrl } from "./studio-client";
import { age, channel } from "./youtube-client";
import { commentsOff, videoSettings } from "./video-settings";

const runs = (value: string) => ({ runs: [{ text: value }] });
const images = (url: string) => ({ thumbnails: [{ url, width: 88, height: 88 }] });
const post = (path: string, extra: object) => ({ commandMetadata: { webCommandMetadata: { sendPost: true, apiUrl: `/youtubei/v1/${path}` } }, ...extra });
const button = (label: string, style = "STYLE_TEXT", extra: object = {}) => ({ buttonRenderer: { style, size: "SIZE_DEFAULT", text: runs(label), ...extra } });
const item = (label: string, iconType: string, serviceEndpoint: object) => ({ menuServiceItemRenderer: { text: runs(label), icon: { iconType }, serviceEndpoint } });

function commentRenderer(comment: Comment, videoId: string, ownerId: string, replies: number) {
	const author = channel(comment.user_id);
	const owner = channel(ownerId);
	const thread = comment.parent_id ?? comment.id;
	const perform = (name: string) => post("comment/perform_comment_action", { performCommentActionEndpoint: { action: `${name}:${comment.id}` } });
	const liked = likedComment(comment.id, ownerId);
	const likes = commentLikes(comment.id, ownerId);
	const toggle = (iconType: string, label: string, isToggled: boolean, on: object, off: object) => ({ toggleButtonRenderer: {
		isToggled, defaultIcon: { iconType }, toggledIcon: { iconType }, accessibility: { label }, defaultTooltip: label, toggledTooltip: label,
		defaultServiceEndpoint: on, toggledServiceEndpoint: off,
	} });
	// Null when the comment is on a post.
	const video = db.query("SELECT title, has_thumbnail FROM videos WHERE id = ?").get(videoId) as { title: string; has_thumbnail: number } | null;
	const remove = { confirmDialogEndpoint: { content: { confirmDialogRenderer: {
		title: runs("Remove comment"), dialogMessages: [runs("Delete this comment and its replies permanently?")],
		confirmButton: button("Remove", "STYLE_BLUE_TEXT", { serviceEndpoint: perform("delete") }), cancelButton: button("Cancel"),
	} } } };
	const mine = comment.user_id === ownerId;
	return { commentRenderer: {
		commentId: comment.id,
		authorText: { simpleText: `@${author.handle}` }, authorThumbnail: images(author.photo), authorIsChannelOwner: mine,
		authorEndpoint: { browseEndpoint: { browseId: author.channelId }, commandMetadata: { webCommandMetadata: { url: `/@${author.handle}` } } },
		contentText: runs(comment.body), publishedTimeText: runs(age(comment.created_at)),
		voteCount: likes + (liked ? 1 : 0) ? { simpleText: String(likes + (liked ? 1 : 0)) } : undefined, isLiked: liked, replyCount: replies,
		// Only a top-level row names its video; replies sit under it.
		videoThumbnail: comment.parent_id || !video ? undefined : { commentVideoThumbnailRenderer: { videoId, title: { simpleText: video.title }, thumbnail: { thumbnails: [{ url: (video.has_thumbnail && imageUrl(videoId)) || "" }] } } },
		pinnedCommentBadge: comment.pinned ? { pinnedCommentBadgeRenderer: { icon: { iconType: "KEEP" }, label: runs(`Pinned by @${owner.handle}`) } } : undefined,
		actionButtons: { commentActionButtonsRenderer: {
			replyButton: button("Reply", "STYLE_TEXT", { navigationEndpoint: { createCommentReplyDialogEndpoint: { dialog: { commentReplyDialogRenderer: {
				authorThumbnail: images(owner.photo), placeholderText: runs("Add a reply..."), cancelButton: button("Cancel"),
				replyButton: button("Reply", "STYLE_PRIMARY", { serviceEndpoint: post("comment/create_comment_reply", { createCommentReplyEndpoint: { createReplyParams: thread } }) }),
			} } } } }),
			likeButton: toggle("LIKE", "Like", liked, perform("like"), perform("unlike")),
			creatorHeart: { creatorHeartRenderer: {
				isHearted: Boolean(comment.hearted), isEnabled: true, creatorThumbnail: images(owner.photo), heartIcon: { iconType: "FULL_HEART" },
				heartedTooltip: `❤ by @${owner.handle}`, unheartedTooltip: "Heart", heartEndpoint: perform("heart"), unheartEndpoint: perform("unheart"),
			} },
		} },
		actionMenu: { menuRenderer: { items: [
			...(comment.parent_id ? [] : [item(comment.pinned ? "Unpin" : "Pin", "KEEP", perform(comment.pinned ? "unpin" : "pin"))]),
			item("Remove", "DELETE", remove),
			...(mine ? [] : [item("Hide user from channel", "BLOCK", perform("hide"))]),
		] } },
	} };
}

function thread(comment: Comment, videoId: string, ownerId: string) {
	const replies = repliesTo(comment.id, ownerId);
	return { commentThreadRenderer: {
		comment: commentRenderer(comment, videoId, ownerId, replies.length),
		replies: replies.length ? { commentRepliesRenderer: { contents: replies.map((reply) => commentRenderer(reply, videoId, ownerId, 0)) } } : undefined,
	} };
}

export function studioComments(ownerId: string, body: { videoId?: string; postId?: string; searchQuery?: string; moderationState?: string; commentsFilter?: { commentCategoryIn?: { values?: string[] } } }) {
	const needle = String(body.searchQuery ?? "").trim().toLowerCase();
	// shortcut: the newest 200 threads in one page and nothing is ever held for review; page them if a channel outgrows it.
	const rows = body.moderationState && body.moderationState !== "PUBLISHED" ? [] : db.query(`SELECT c.id, c.user_id, c.body, c.created_at, c.parent_id, c.hearted, c.pinned, c.video_id FROM comments c
		JOIN targets v ON v.id = c.video_id JOIN users u ON u.id = c.user_id
		WHERE v.user_id = ?1 AND c.parent_id IS NULL AND u.banned = 0 AND (?2 = '' AND v.kind = 'video' OR c.video_id = ?2)
		AND NOT EXISTS (SELECT 1 FROM hidden_users h WHERE h.channel_user_id = ?1 AND h.user_id = c.user_id)
		ORDER BY c.created_at DESC, c.rowid DESC LIMIT 200`).all(ownerId, String(body.videoId ?? body.postId ?? "")) as (Comment & { video_id: string })[];
	// "Unresponded": the owner hasn't replied to, liked or hearted it.
	const unanswered = body.commentsFilter?.commentCategoryIn?.values?.includes("COMMENT_CATEGORY_NOT_ENGAGED");
	const found = rows.filter((row) => (!needle || row.body.toLowerCase().includes(needle))
		&& !(unanswered && (row.user_id === ownerId || row.hearted || likedComment(row.id, ownerId) || repliesTo(row.id, ownerId).some((reply) => reply.user_id === ownerId))));
	return { contents: { itemSectionRenderer: { contents: found.map((row) => thread(row, row.video_id, ownerId)) } } };
}

// Null when the request names something that isn't on one of this channel's videos or posts.
export function studioCommentAction(ownerId: string, api: string, body: { actions?: string[]; createReplyParams?: string; commentText?: string }) {
	const ours = (commentId: string) => {
		const found = commentById(commentId);
		return found && db.query("SELECT 1 FROM targets WHERE id = ? AND user_id = ?").get(found.video_id, ownerId) ? found : null;
	};
	if (api === "create_comment_reply") {
		const parent = ours(String(body.createReplyParams ?? ""));
		if (!parent || commentsOff(videoSettings(parent.video_id))) return null;
		const reply = addComment(parent.video_id, ownerId, body.commentText, parent.parent_id ?? parent.id);
		return reply && { actionResult: { status: "STATUS_SUCCEEDED" }, actions: [{ createCommentReplyAction: { parentCommentId: reply.parent_id, contents: commentRenderer(reply, parent.video_id, ownerId, 0) } }] };
	}
	for (const action of body.actions ?? []) {
		// The Viewer posts tab sends its buttons through here too.
		const [, postVerb, postId] = String(action).match(/^(likepost|unlikepost|removepost|hidepost):(.+)$/) ?? [];
		if (postId) {
			const entry = postById(postId, ownerId);
			if (!entry || entry.channel_id !== ownerId) return null;
			if (postVerb === "removepost") deletePost(postId, ownerId);
			else if (postVerb === "hidepost") db.query("INSERT OR IGNORE INTO hidden_users VALUES (?, ?)").run(ownerId, entry.user_id);
			else ratePost(postId, ownerId, postVerb === "likepost" ? 1 : 0);
			continue;
		}
		const [, verb, commentId] = String(action).match(/^(like|unlike|delete|heart|unheart|pin|unpin|hide):(.+)$/) ?? [];
		if (!commentId || !ours(commentId)) return null;
		if (verb === "like" || verb === "unlike") likeComment(commentId, ownerId, verb === "like");
		else if (verb === "delete") deleteComment(commentId, ownerId);
		else if (!ownerAction(commentId, ownerId, verb as "heart" | "unheart" | "pin" | "unpin" | "hide")) return null;
	}
	return { actionResults: (body.actions ?? []).map(() => ({ status: "STATUS_SUCCEEDED" })) };
}

// What other people wrote on this channel.
export function studioViewerPosts(ownerId: string) {
	const posts = postsOn(ownerId, ownerId).filter((entry) => entry.user_id !== ownerId).map((entry) => {
		const picture = imageUrl(`post-${entry.id}`);
		return {
			postId: entry.id, channelId: channel(entry.user_id).channelId, host: { fanCommunityHost: { externalChannelId: channel(ownerId).channelId } }, moderationState: "POST_MODERATION_STATE_PUBLISHED",
			// Studio drops a post without this.
			responseStatus: { statusCode: "CREATOR_ENTITY_STATUS_OK" }, contentText: runs(entry.body), publishTime: String(Math.floor(Date.parse(entry.created_at) / 1000)),
			metrics: { likeCount: String(entry.likes), commentCount: String(entry.comments) },
			attachment: picture ? { attachmentType: "POST_ATTACHMENT_TYPE_ENUM_IMAGE", imagesAttachment: { images: [{ imagePreviewThumbnail: { thumbnails: [{ url: picture }] }, imageUrl: picture }] } } : undefined,
			engagementActions: { likeState: entry.liked === 1 ? "POST_LIKE_STATE_LIKED" : "POST_LIKE_STATE_NONE", likePostAction: `likepost:${entry.id}`, removeLikePostAction: `unlikepost:${entry.id}` },
			moderationActions: { removePostAction: `removepost:${entry.id}`, hidePostUserAction: `hidepost:${entry.id}` },
		};
	});
	return { posts, postsTotalSize: { size: String(posts.length), achievedTotalSizeAccuracy: "CREATOR_ACHIEVED_TOTAL_SIZE_ACCURACY_EXACT" } };
}

// Other people writing @handle, in comments, posts, or public videos' titles and descriptions.
export function studioMentions(ownerId: string, site: string) {
	const handle = channel(ownerId).handle;
	const pattern = new RegExp(`(^|[^\\w.-])@${handle.replaceAll(".", "\\.")}(?![\\w-]|\\.\\w)`, "i");
	// shortcut: scans every text on each visit; index mentions when the instance is big enough to notice.
	const rows = db.query(`SELECT found.* FROM (
			SELECT 'comment' AS source, c.id, c.user_id, c.body, '' AS description, c.created_at, c.video_id AS target, t.title, t.kind FROM comments c JOIN targets t ON t.id = c.video_id
				LEFT JOIN videos v ON v.id = c.video_id WHERE v.id IS NULL OR (v.privacy = 'VIDEO_PRIVACY_PUBLIC' AND v.draft = 0)
			UNION ALL SELECT 'post', id, user_id, body, '', created_at, id, '', 'post' FROM posts WHERE archived = 0 AND created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
			UNION ALL SELECT 'video', id, user_id, title, description, created_at, id, title, 'video' FROM videos WHERE privacy = 'VIDEO_PRIVACY_PUBLIC' AND draft = 0 AND file_size > 0
		) found JOIN users u ON u.id = found.user_id
		WHERE found.user_id != ?1 AND u.banned = 0 AND instr(lower(found.body || ' ' || found.description), ?2) > 0
		AND NOT EXISTS (SELECT 1 FROM hidden_users h WHERE h.channel_user_id = ?1 AND h.user_id = found.user_id)
		ORDER BY found.created_at DESC`).all(ownerId, `@${handle.toLowerCase()}`) as { source: "comment" | "post" | "video"; id: string; user_id: string; body: string; description: string; created_at: string; target: string; title: string; kind: string }[];
	const mentions = rows.filter((row) => pattern.test(row.body) || pattern.test(row.description)).slice(0, 100).map((row) => {
		const author = channel(row.user_id);
		const inTitle = row.source === "video" && pattern.test(row.body), inDescription = row.source === "video" && pattern.test(row.description);
		const page = row.kind === "post" ? `/post/${row.target}` : `/watch?v=${row.target}${row.source === "comment" ? `&lc=${row.id}` : ""}`;
		return {
			mentionId: row.id,
			mentionType: `MENTION_TYPE_${row.source === "comment" ? "COMMENT" : row.source === "post" ? "POST" : inTitle && inDescription ? "VIDEO_TITLE_AND_DESCRIPTION" : inTitle ? "VIDEO_TITLE" : "VIDEO_DESCRIPTION"}`,
			authorName: author.name, authorThumbnailUrl: author.photo, authorUrl: `${site}/@${author.handle}`, publishTimestampSec: String(Math.floor(Date.parse(row.created_at) / 1000)),
			snippet: (row.source === "video" && !inTitle ? row.description : row.body).slice(0, 300), title: row.title, actionUrl: site + page,
		};
	});
	return { mentions };
}
