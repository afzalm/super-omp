import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mergeThreeWay } from "../src/snapshots/merge3";
import {
	SnapshotError,
	SnapshotOverlapError,
	SnapshotOverwriteConflictError,
	SnapshotStore,
	getSnapshotsRoot,
} from "../src/snapshots/store";
import { TurnSnapshots } from "../src/snapshots/turn-snapshots";
import { applyUndo, planUndo, restoreOverwritten } from "../src/snapshots/undo";
import { tryAcquireSessionLease } from "../src/session/session-storage";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function write(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, content);
}

async function read(file: string): Promise<string> {
	return await Bun.file(file).text();
}

async function listTreeOf(dir: string): Promise<string[]> {
	const out: string[] = [];
	const stack = [""];
	while (stack.length > 0) {
		const rel = stack.pop()!;
		const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
		for (const entry of entries) {
			const child = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) stack.push(child);
			else out.push(child);
		}
	}
	return out.sort();
}

describe("per-turn snapshots and line-level undo", () => {
	let tmp: TempDir;
	let root: string;
	let workdir: string;

	beforeEach(() => {
		tmp = TempDir.createSync("super-omp-snap-");
		root = tmp.join("omp-root");
		workdir = tmp.join("project");
	});

	afterEach(() => {
		tmp[Symbol.dispose]();
	});

	it("records a private snapshot repo outside the project and restores agent edits while keeping later human edits", async () => {
		await write(path.join(workdir, "a.txt"), "line1\nline2\nline3\n");
		const store = await SnapshotStore.open(workdir, { root });
		const cp = await store.beginTurn("sess-a", "edit line2");
		await write(path.join(workdir, "a.txt"), "line1\nLINE2\nline3\n");
		await store.endTurn("sess-a", cp, "edit line2");

		await write(path.join(workdir, "a.txt"), "line1\nLINE2\nuser3\n");
		const preview = await planUndo({ workdir, sessionId: "sess-a", root });
		expect(preview?.files).toHaveLength(1);
		expect(preview?.files[0]).toMatchObject({ path: "a.txt", action: "modify", how: "kept" });

		const result = await applyUndo({ workdir, sessionId: "sess-a", root });
		expect(result.files[0]).toMatchObject({ path: "a.txt", how: "kept" });
		expect(await read(path.join(workdir, "a.txt"))).toBe("line1\nline2\nuser3\n");
		expect(await planUndo({ workdir, sessionId: "sess-a", root })).toBeUndefined();
		expect(await fs.readdir(getSnapshotsRoot(root))).toHaveLength(1);
	});

	it("refuses same-line conflicts, keeps files untouched, and supports forced revert plus put-back", async () => {
		await write(path.join(workdir, "a.txt"), "line1\nline2\nline3\n");
		const store = await SnapshotStore.open(workdir, { root });
		const cp = await store.beginTurn("sess-a", "edit line1");
		await write(path.join(workdir, "a.txt"), "agent1\nline2\nline3\n");
		await store.endTurn("sess-a", cp, "edit line1");

		await write(path.join(workdir, "a.txt"), "human1\nline2\nline3\n");
		expect((await planUndo({ workdir, sessionId: "sess-a", root }))?.files[0]).toMatchObject({
			path: "a.txt",
			how: "conflict",
		});
		await expect(applyUndo({ workdir, sessionId: "sess-a", root })).rejects.toBeInstanceOf(
			SnapshotOverwriteConflictError,
		);
		expect(await read(path.join(workdir, "a.txt"))).toBe("human1\nline2\nline3\n");

		const forced = await applyUndo({ workdir, sessionId: "sess-a", root, force: true });
		expect(forced.files[0]?.how).toBe("conflict");
		expect(await read(path.join(workdir, "a.txt"))).toBe("line1\nline2\nline3\n");
		expect(forced.overwritten?.paths).toEqual(["a.txt"]);

		await restoreOverwritten({ workdir, sessionId: "sess-a", root });
		expect(await read(path.join(workdir, "a.txt"))).toBe("human1\nline2\nline3\n");
		await expect(restoreOverwritten({ workdir, sessionId: "sess-a", root })).rejects.toBeInstanceOf(SnapshotError);
	});

	it("handles agent-created files, symlinks, and executable-bit-only changes", async () => {
		await write(path.join(workdir, "keep.txt"), "x\n");
		await fs.symlink("keep.txt", path.join(workdir, "link"));
		await write(path.join(workdir, "run.sh"), "#!/bin/sh\n");
		await fs.chmod(path.join(workdir, "run.sh"), 0o644);

		const store = await SnapshotStore.open(workdir, { root });
		const cp = await store.beginTurn("sess-a", "mutate");
		await write(path.join(workdir, "created.txt"), "agent file\n");
		await fs.rm(path.join(workdir, "link"));
		await fs.symlink("created.txt", path.join(workdir, "link"));
		await fs.chmod(path.join(workdir, "run.sh"), 0o755);
		await store.endTurn("sess-a", cp, "mutate");

		const preview = await planUndo({ workdir, sessionId: "sess-a", root, turns: 1 });
		const byPath = new Map(preview?.files.map(f => [f.path, f]));
		expect(byPath.get("created.txt")).toMatchObject({ action: "remove", how: "restore" });
		expect(byPath.get("link")).toMatchObject({ action: "modify", how: "restore" });
		expect(byPath.get("run.sh")).toMatchObject({ action: "modify", how: "restore" });

		await applyUndo({ workdir, sessionId: "sess-a", root });
		expect(await fs.readlink(path.join(workdir, "link"))).toBe("keep.txt");
		await expect(fs.lstat(path.join(workdir, "created.txt"))).rejects.toThrow();
		const mode = (await fs.lstat(path.join(workdir, "run.sh"))).mode & 0o777;
		expect(mode & 0o111).toBe(0);
	});

	it("rewinds newest turn first and resolves multi-turn undo", async () => {
		await write(path.join(workdir, "a.txt"), "one\ntwo\nthree\n");
		const store = await SnapshotStore.open(workdir, { root });

		const cp1 = await store.beginTurn("sess-a", "turn1");
		await write(path.join(workdir, "a.txt"), "ONE\ntwo\nthree\n");
		await store.endTurn("sess-a", cp1, "turn1");

		const cp2 = await store.beginTurn("sess-a", "turn2");
		await write(path.join(workdir, "a.txt"), "ONE\nTWO\nthree\n");
		await store.endTurn("sess-a", cp2, "turn2");

		const single = await applyUndo({ workdir, sessionId: "sess-a", root });
		expect(single.files).toHaveLength(1);
		expect(await read(path.join(workdir, "a.txt"))).toBe("ONE\ntwo\nthree\n");

		const bothPreview = await planUndo({ workdir, sessionId: "sess-a", root });
		expect(bothPreview?.files[0]).toMatchObject({ path: "a.txt", how: "restore", added: 1, deleted: 1 });
		await applyUndo({ workdir, sessionId: "sess-a", root });
		expect(await read(path.join(workdir, "a.txt"))).toBe("one\ntwo\nthree\n");
	});

	it("refuses one-click undo when another session overlapped the turn in the same folder", async () => {
		await write(path.join(workdir, "a.txt"), "a\n");
		await write(path.join(workdir, "b.txt"), "b\n");
		let clock = 100;
		const options = { root, now: () => clock };
		const store = await SnapshotStore.open(workdir, options);

		clock = 100;
		const cpA = await store.beginTurn("sess-a", "turn a");
		await write(path.join(workdir, "a.txt"), "A\n");
		clock = 200;
		await store.endTurn("sess-a", cpA, "turn a");

		clock = 150;
		const storeB = await SnapshotStore.open(workdir, options);
		const cpB = await storeB.beginTurn("sess-b", "turn b");
		await write(path.join(workdir, "b.txt"), "B\n");
		clock = 250;
		await storeB.endTurn("sess-b", cpB, "turn b");

		const lease = tryAcquireSessionLease("sess-b");
		try {
			const rejection = await planUndo({ workdir, sessionId: "sess-a", root }).catch(error => error);
			expect(rejection).toBeInstanceOf(SnapshotOverlapError);
			expect((rejection as SnapshotOverlapError).owners).toContain("sess-b");
			expect((rejection as SnapshotOverlapError).active).toContain("sess-b");
		} finally {
			lease?.release();
		}
	});

	it("skips ignored, dependency, oversized new, and nested-repository files", async () => {
		await write(path.join(workdir, ".gitignore"), "ignored.txt\nbuild/\n");
		await write(path.join(workdir, "ignored.txt"), "before\n");
		await write(path.join(workdir, "build/out.js"), "out\n");
		await write(path.join(workdir, "node_modules/pkg/index.js"), "pkg\n");
		await write(path.join(workdir, "tracked.txt"), "before\n");
		await write(path.join(workdir, "sub/.git/HEAD"), "ref: refs/heads/main\n");
		await write(path.join(workdir, "sub/inner.txt"), "inner\n");
		const bigPath = path.join(workdir, "big.bin");
		await Bun.write(bigPath, new Uint8Array(1024 * 1024 + 1).fill(65));

		const store = await SnapshotStore.open(workdir, { root });
		const cp = await store.beginTurn("sess-a", "turn");
		await write(path.join(workdir, "ignored.txt"), "agent ignored\n");
		await write(path.join(workdir, "build/out.js"), "agent out\n");
		await write(path.join(workdir, "node_modules/pkg/index.js"), "agent pkg\n");
		await write(path.join(workdir, "tracked.txt"), "agent\n");
		await write(path.join(workdir, "sub/inner.txt"), "agent inner\n");
		await write(bigPath, "agent replaced\n");
		await store.endTurn("sess-a", cp, "turn");

		const preview = await planUndo({ workdir, sessionId: "sess-a", root });
		expect(preview?.files.map(f => f.path)).toEqual(["tracked.txt"]);
		await applyUndo({ workdir, sessionId: "sess-a", root });
		expect(await read(path.join(workdir, "tracked.txt"))).toBe("before\n");
		expect(await read(path.join(workdir, "ignored.txt"))).toBe("agent ignored\n");
		expect(await read(path.join(workdir, "sub/inner.txt"))).toBe("agent inner\n");
	});

	it("refuses restore into a nested repository without changing files", async () => {
		await write(path.join(workdir, "dir/x.txt"), "before\n");
		const store = await SnapshotStore.open(workdir, { root });
		const cp = await store.beginTurn("sess-a", "turn");
		await write(path.join(workdir, "dir/x.txt"), "agent\n");
		await store.endTurn("sess-a", cp, "turn");

		await write(path.join(workdir, "dir/.git/HEAD"), "ref: refs/heads/main\n");
		await expect(applyUndo({ workdir, sessionId: "sess-a", root })).rejects.toThrow(/nested Git repository/);
		expect(await read(path.join(workdir, "dir/x.txt"))).toBe("agent\n");
		await fs.rm(path.join(workdir, "dir/.git"), { recursive: true, force: true });
		await applyUndo({ workdir, sessionId: "sess-a", root });
		expect(await read(path.join(workdir, "dir/x.txt"))).toBe("before\n");
	});

	it("never touches the project .git directory and never runs external diff or textconv drivers", async () => {
		const marker = path.join(workdir, ".marker");
		await write(path.join(workdir, ".git/HEAD"), "ref: refs/heads/main\n");
		await write(path.join(workdir, ".git/index"), "sentinel-index");
		await write(
			path.join(workdir, ".git/config"),
			`[diff "evil"]\n\tcommand = sh -c 'touch ${marker}'\n\ttextconv = sh -c 'touch ${marker}'\n`,
		);
		await write(path.join(workdir, ".gitattributes"), "* diff=evil\n");
		await write(path.join(workdir, "a.txt"), "before\n");
		const gitBefore = await listTreeOf(path.join(workdir, ".git"));
		const gitFilesBefore = await Promise.all(
			gitBefore.map(async rel => [rel, await read(path.join(workdir, ".git", rel))] as const),
		);

		const store = await SnapshotStore.open(workdir, { root });
		const cp = await store.beginTurn("sess-a", "turn");
		await write(path.join(workdir, "a.txt"), "agent\n");
		await store.endTurn("sess-a", cp, "turn");
		await planUndo({ workdir, sessionId: "sess-a", root });
		await applyUndo({ workdir, sessionId: "sess-a", root });

		expect(await read(path.join(workdir, "a.txt"))).toBe("before\n");
		expect(await listTreeOf(path.join(workdir, ".git"))).toEqual(gitBefore);
		for (const [rel, content] of gitFilesBefore) {
			expect(await read(path.join(workdir, ".git", rel))).toBe(content);
		}
		await expect(fs.lstat(marker)).rejects.toThrow();
	});

	it("flags an agent-created file that the user later edited as a conflict and puts it back after forced revert", async () => {
		await write(path.join(workdir, "keep.txt"), "keep\n");
		const store = await SnapshotStore.open(workdir, { root });
		const cp = await store.beginTurn("sess-a", "create");
		await write(path.join(workdir, "new.txt"), "agent\n");
		await store.endTurn("sess-a", cp, "create");

		await write(path.join(workdir, "new.txt"), "user\n");
		expect((await planUndo({ workdir, sessionId: "sess-a", root }))?.files[0]).toMatchObject({
			path: "new.txt",
			action: "remove",
			how: "conflict",
		});
		const forced = await applyUndo({ workdir, sessionId: "sess-a", root, force: true });
		expect(forced.overwritten?.paths).toEqual(["new.txt"]);
		await expect(fs.lstat(path.join(workdir, "new.txt"))).rejects.toThrow();
		await restoreOverwritten({ workdir, sessionId: "sess-a", root });
		expect(await read(path.join(workdir, "new.txt"))).toBe("user\n");
	});

	it("flags binary files edited on both sides as conflicts", async () => {
		const binaryPath = path.join(workdir, "data.bin");
		await Bun.write(binaryPath, new Uint8Array([0, 1, 2, 3]));
		const store = await SnapshotStore.open(workdir, { root });
		const cp = await store.beginTurn("sess-a", "binary");
		await Bun.write(binaryPath, new Uint8Array([0, 9, 2, 3]));
		await store.endTurn("sess-a", cp, "binary");

		await Bun.write(binaryPath, new Uint8Array([0, 7, 2, 3]));
		const preview = await planUndo({ workdir, sessionId: "sess-a", root });
		expect(preview?.files[0]).toMatchObject({ path: "data.bin", how: "conflict", binary: true });
		await applyUndo({ workdir, sessionId: "sess-a", root, force: true });
		expect([...new Uint8Array(await Bun.file(binaryPath).arrayBuffer())]).toEqual([0, 1, 2, 3]);
		await restoreOverwritten({ workdir, sessionId: "sess-a", root });
		expect([...new Uint8Array(await Bun.file(binaryPath).arrayBuffer())]).toEqual([0, 7, 2, 3]);
	});

	it("requires a recorded turn end before undo", async () => {
		await write(path.join(workdir, "a.txt"), "before\n");
		const store = await SnapshotStore.open(workdir, { root });
		await store.beginTurn("sess-a", "open turn");
		await expect(planUndo({ workdir, sessionId: "sess-a", root })).rejects.toThrow(/recorded turn end/);
	});

	it("waits for the run start checkpoint before edits and closes it at turn end", async () => {
		await write(path.join(workdir, "a.txt"), "before\n");
		const snapshots = new TurnSnapshots();
		snapshots.begin(workdir, "sess-a", "run", { root });
		await snapshots.ready();
		await write(path.join(workdir, "a.txt"), "after\n");
		await snapshots.end();
		await applyUndo({ workdir, sessionId: "sess-a", root });
		expect(await read(path.join(workdir, "a.txt"))).toBe("before\n");
	});
});

describe("three-way line merge", () => {
	const enc = (s: string) => encoder.encode(s);
	const dec = (b: Uint8Array | null) => (b ? decoder.decode(b) : null);

	it("keeps non-overlapping changes from both sides", () => {
		const base = "a\nb\nc\n";
		const ours = "a\nb\nc\nd\n";
		const theirs = "A\nb\nc\n";
		expect(dec(mergeThreeWay(enc(ours), enc(base), enc(theirs)))).toBe("A\nb\nc\nd\n");
	});

	it("returns null on overlapping line edits and on binary content", () => {
		expect(mergeThreeWay(enc("a\nB1\nc\n"), enc("a\nb\nc\n"), enc("a\nB2\nc\n"))).toBeNull();
		expect(mergeThreeWay(new Uint8Array([97, 0, 98]), enc("a\n"), enc("b\n"))).toBeNull();
	});

	it("merges both-sided identical changes and handles no trailing newline", () => {
		expect(dec(mergeThreeWay(enc("a\nB\n"), enc("a\nb\n"), enc("a\nB\n")))).toBe("a\nB\n");
		expect(dec(mergeThreeWay(enc("a\nb"), enc("a\nb"), enc("A\nb")))).toBe("A\nb");
	});
});
