import { expect, test } from "bun:test";
import { contentFilter, isShort } from "./shorts";

test("vertical or square clips up to three minutes are Shorts", () => {
	expect(isShort(1080, 1920, 0, 30_000)).toBe(true);
	expect(isShort(1920, 1080, -90, 30_000)).toBe(true);
	expect(isShort(720, 720, 0, 180_000)).toBe(true);
	expect(isShort(1920, 1080, 0, 30_000)).toBe(false);
	expect(isShort(1080, 1920, 0, 181_000)).toBe(false);
});

test("Studio's content tabs each get their own videos, and Live gets none", () => {
	const and = (...operands: object[]) => ({ and: { operands } });
	const shorts = { contentTypeIs: { value: "CREATOR_CONTENT_TYPE_SHORTS" } };
	expect(contentFilter(and(and({ videoOriginIs: { value: "VIDEO_ORIGIN_UPLOAD" } }, { not: { operand: shorts } })))).toBe("videos");
	expect(contentFilter(and(shorts))).toBe("shorts");
	expect(contentFilter(and(and({ videoOriginIs: { value: "VIDEO_ORIGIN_LIVESTREAM" } })))).toBe("none");
	expect(contentFilter(undefined)).toBe("all");
});
