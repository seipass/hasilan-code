import { describe, expect, it } from "vitest";
import { applyMention, findActiveMention, sortMentionEntries } from "../src/client/mention.ts";
import { pickerPlacement } from "../src/client/picker-placement.ts";

describe("composer pickers", () => {
	it("finds and replaces the token at the caret", () => {
		const text = "Open @doc next";
		const mention = findActiveMention(text, 9);
		expect(mention?.query).toBe("doc");
		if (!mention) throw new Error("Expected an active mention");
		expect(applyMention(text, mention, "docs/intro.md").text).toBe("Open @docs/intro.md  next");
		expect(findActiveMention("foo@example.com", 15)).toBeUndefined();
	});

	it("pushes dotfiles below regular entries unless the query starts with a dot", () => {
		const entries = [
			{ name: ".artifacts", path: ".artifacts", kind: "directory" as const },
			{ name: ".git", path: ".git", kind: "directory" as const },
			{ name: "apps", path: "apps", kind: "directory" as const },
			{ name: "packages", path: "packages", kind: "directory" as const },
			{ name: ".gitignore", path: ".gitignore", kind: "file" as const },
			{ name: "package.json", path: "package.json", kind: "file" as const },
		];
		expect(sortMentionEntries(entries, "").map((entry) => entry.name)).toEqual([
			"apps",
			"packages",
			"package.json",
			".artifacts",
			".git",
			".gitignore",
		]);
		expect(sortMentionEntries(entries, "git").map((entry) => entry.name)).toEqual([
			"apps",
			"packages",
			"package.json",
			".artifacts",
			".git",
			".gitignore",
		]);
		expect(sortMentionEntries(entries, ".git").map((entry) => entry.name)).toEqual([
			".artifacts",
			".git",
			"apps",
			"packages",
			".gitignore",
			"package.json",
		]);
	});

	it("prefers below on Home when it fits and flips when the keyboard reduces space", () => {
		expect(pickerPlacement(350, 180, true, 280)).toEqual({ below: true, maxHeight: 180 });
		expect(pickerPlacement(350, 100, true, 280)).toEqual({ below: false, maxHeight: 280 });
		expect(pickerPlacement(30, 250, false, 342)).toEqual({ below: true, maxHeight: 250 });
		expect(pickerPlacement(30, -20, true, 280)).toEqual({ below: false, maxHeight: 120 });
	});
});
