import { describe, expect, it } from "bun:test";
import { PREVIEW_SCOPE_TTL_MS } from "@oh-my-pi/open-design/contract";
import { previewRemintDelayMs } from "../extension/panel/open-design-preview";

const MINUTE = 60_000;

describe("previewRemintDelayMs", () => {
	it("renews a minute before a scope that lived its full TTL expires", () => {
		const receivedAt = 1_000_000;
		expect(previewRemintDelayMs(receivedAt + PREVIEW_SCOPE_TTL_MS, receivedAt)).toBe(PREVIEW_SCOPE_TTL_MS - MINUTE);
	});

	it("never schedules after the relay's expiry, whatever the local clock says", () => {
		const receivedAt = 1_000_000;
		// A browser clock four minutes behind the relay: the scope outlives what the local clock believes.
		const relayExpiry = receivedAt + PREVIEW_SCOPE_TTL_MS + 4 * MINUTE;
		expect(previewRemintDelayMs(relayExpiry, receivedAt)).toBeLessThanOrEqual(PREVIEW_SCOPE_TTL_MS - MINUTE);
	});

	it("renews before the expiry the relay names when it is sooner than a full TTL", () => {
		const receivedAt = 1_000_000;
		expect(previewRemintDelayMs(receivedAt + 5 * MINUTE, receivedAt)).toBe(4 * MINUTE);
	});

	it("floors a clock far ahead instead of minting in a loop", () => {
		const receivedAt = 1_000_000;
		// A clock more than a TTL ahead: the scope looks already dead. Thirty seconds is still far from a loop.
		expect(previewRemintDelayMs(receivedAt - 10 * MINUTE, receivedAt)).toBe(30_000);
		expect(previewRemintDelayMs(receivedAt, receivedAt)).toBe(30_000);
	});
});
