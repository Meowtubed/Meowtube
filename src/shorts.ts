// A Short is a square or vertical video of three minutes or less, as YouTube counts them.
export function isShort(width: number, height: number, rotation: number, durationMs: number): boolean {
	// Phones often store vertical video sideways with a quarter-turn flag.
	const [w, h] = Math.abs(rotation) % 180 === 90 ? [height, width] : [width, height];
	return w > 0 && h >= w && durationMs > 0 && durationMs <= 180_000;
}

// Which uploads a Studio content tab asks for. Videos, Shorts and Live are one list with different filters.
export function contentFilter(filter: unknown): "all" | "videos" | "shorts" | "none" {
	let wanted: "all" | "videos" | "shorts" | "none" = "all";
	const walk = (node: any, negated: boolean) => {
		if (!node) return;
		for (const operand of node.and?.operands ?? node.or?.operands ?? []) walk(operand, negated);
		if (node.not) walk(node.not.operand, !negated);
		// Nothing here is ever a livestream.
		if (node.videoOriginIs?.value === "VIDEO_ORIGIN_LIVESTREAM" && !negated) wanted = "none";
		const type = node.contentTypeIs?.value;
		if (!type || wanted === "none") return;
		if (type === "CREATOR_CONTENT_TYPE_SHORTS") wanted = negated ? "videos" : "shorts";
		else if (!negated) wanted = type === "CREATOR_CONTENT_TYPE_VIDEO" ? "videos" : "none";
	};
	walk(filter, false);
	return wanted;
}
