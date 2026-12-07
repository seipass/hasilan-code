import { describe, expect, it } from "vitest";
import { asRecord, encodeModelKey, parseModelKey, sameKeySet, stringArraysEqual } from "../src/shared/object-utils.ts";

describe("shared object utilities", () => {
	it("narrowly detects plain object records with asRecord", () => {
		expect(asRecord({ a: 1 })).toEqual({ a: 1 });
		expect(asRecord(null)).toBeUndefined();
		expect(asRecord(undefined)).toBeUndefined();
		expect(asRecord([])).toBeUndefined();
		expect(asRecord("str")).toBeUndefined();
		expect(asRecord(42)).toBeUndefined();
	});

	it("compares string arrays element by element", () => {
		expect(stringArraysEqual([], [])).toBe(true);
		expect(stringArraysEqual(["a", "b"], ["a", "b"])).toBe(true);
		expect(stringArraysEqual(["a", "b"], ["a", "c"])).toBe(false);
		expect(stringArraysEqual(["a"], ["a", "b"])).toBe(false);
	});

	it("compares object key sets independent of key order", () => {
		expect(sameKeySet({ a: 1, b: 2 }, { b: 99, a: 0 })).toBe(true);
		expect(sameKeySet({ a: 1 }, { a: 1, b: 2 })).toBe(false);
		expect(sameKeySet({ a: 1, b: 2 }, { a: 1, c: 2 })).toBe(false);
		expect(sameKeySet({}, {})).toBe(true);
	});

	it("round-trips provider and model ids safely through encodeModelKey / parseModelKey", () => {
		const cases = [
			{ provider: "openai", id: "gpt-5" },
			{ provider: "acp:opencode", id: "anthropic/claude-sonnet-4" },
			{ provider: "custom::provider", id: "model::v1/beta" },
		];
		for (const item of cases) {
			const encoded = encodeModelKey(item.provider, item.id);
			expect(parseModelKey(encoded)).toEqual(item);
		}
		expect(parseModelKey("")).toBeUndefined();
		expect(parseModelKey("no-separator")).toBeUndefined();
		expect(parseModelKey("::missing-provider")).toBeUndefined();
		expect(parseModelKey("missing-id::")).toBeUndefined();
	});
});
