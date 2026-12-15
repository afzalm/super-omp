import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { checkProjectTrust } from "../src/session/repo-trust";
import { WorkbenchStore } from "../src/workbench/store";

it("keeps the most recent draft across writers, including a cleared draft", async () => {
	using dir = TempDir.createSync("workbench-draft-");
	using first = await WorkbenchStore.open(dir.path());
	using second = await WorkbenchStore.open(dir.path());
	const draft = { text: "review", attachments: ["a.ts"], comments: [{ path: "a.ts", line: 1, text: "check" }] };
	const empty = { text: "", attachments: [], comments: [] };
	expect(first.saveDraft("a", 2, draft)).toBe(true);
	expect(second.readDraft("a")).toEqual({ sequence: 2, draft });
	expect(second.saveDraft("a", 3, empty)).toBe(true);
	expect(first.saveDraft("a", 2, draft)).toBe(false);
	expect(first.saveDraft("a", 3, draft)).toBe(false);
	expect(first.readDraft("a")).toEqual({ sequence: 3, draft: empty });
	expect(first.readDraft("b")).toBeUndefined();
	if (process.platform !== "win32") expect((await fs.stat(dir.join("workbench.sqlite3"))).mode & 0o777).toBe(0o600);
});

it("refuses unknown and revoked directories and follows a symlink to its current target", async () => {
	using dir = TempDir.createSync("workbench-trust-");
	const root = dir.join("state");
	const link = dir.join("project");
	await fs.mkdir(dir.join("one"));
	await fs.mkdir(dir.join("two"));
	await fs.symlink(dir.join("one"), link, "junction");
	await expect(checkProjectTrust(link, { root })).rejects.toThrow("requires trust");
	await checkProjectTrust(link, { root, review: async () => "trusted" });
	await checkProjectTrust(dir.join("one"), { root });
	await fs.unlink(link);
	await fs.symlink(dir.join("two"), link, "junction");
	await expect(checkProjectTrust(link, { root })).rejects.toThrow("requires trust");
	await checkProjectTrust(dir.join("one"), {
		root,
		forceReview: true,
		review: async () => "untrusted",
	});
	await expect(checkProjectTrust(dir.join("one"), { root })).rejects.toThrow("requires trust");
});
