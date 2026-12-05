import { describe, expect, it } from "vitest";
import { gitFiles } from "../src/client/GitReview.tsx";

describe("Git review file paths", () => {
	it("uses the destination for binary and mode-only diffs", () => {
		const binary =
			"diff --git a/assets/logo.png b/assets/logo.png\nnew file mode 100644\nBinary files /dev/null and b/assets/logo.png differ";
		const mode = "diff --git a/tools/script b/helper b/tools/script b/helper\nold mode 100644\nnew mode 100755";
		expect(gitFiles([binary, mode]).map((file) => file.path)).toEqual(["assets/logo.png", "tools/script b/helper"]);
	});

	it("uses the source for deletions and decodes quoted rename destinations", () => {
		const deletion =
			"diff --git a/old.png b/new.png\ndeleted file mode 100644\nBinary files a/old.png and /dev/null differ";
		const rename = String.raw`diff --git a/old.png "b/\347\224\273.png"
rename from old.png
rename to "\347\224\273.png"`;
		expect(gitFiles([deletion, rename]).map((file) => file.path)).toEqual(["old.png", "画.png"]);
	});
});
