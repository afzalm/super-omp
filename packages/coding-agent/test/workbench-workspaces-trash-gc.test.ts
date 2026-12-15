import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { runGcCommand } from "../src/cli/gc-cli";
import { sessionArtifactsPath } from "../src/session/session-db-purge";
import { loadPinnedSessionIds, setSessionPinned } from "../src/session/session-pins";
import { tryAcquireSessionLease } from "../src/session/session-storage";
import {
	ensureNoProjectWorkspace,
	inspectWorkspaces,
	listTrashedSessions,
	migrateNoProjectWorkspace,
	purgeTrashedSession,
	restoreTrashedSession,
	trashSession,
	WorkbenchStore,
} from "../src/workbench";

async function writeFakeSession(agentDir: string, sessionId: string, cwd: string): Promise<string> {
	const dir = path.join(getSessionsDir(agentDir), "project");
	await fs.mkdir(dir, { recursive: true });
	const file = path.join(dir, `2026-12-15T00-00-00-000Z_${sessionId}.jsonl`);
	const header = {
		type: "session",
		version: 3,
		id: sessionId,
		timestamp: "2026-12-15T00:00:00.000Z",
		cwd,
	};
	await Bun.write(file, `${JSON.stringify(header)}\n`);
	return file;
}

describe("workbench workspaces, soft-delete Trash, and omp gc integration", () => {
	let tmp: TempDir;
	let configRoot: string;
	let agentDir: string;
	let stdoutSpy: { mockRestore(): void } | undefined;

	beforeEach(async () => {
		tmp = TempDir.createSync("super-omp-wb-");
		configRoot = tmp.join("omp-root");
		agentDir = path.join(configRoot, "agent");
		await fs.mkdir(agentDir, { recursive: true });
	});

	afterEach(() => {
		stdoutSpy?.mockRestore();
		stdoutSpy = undefined;
		tmp[Symbol.dispose]();
	});

	it("creates No-project workspaces and copies files safely without overwriting or following escaping symlinks", async () => {
		const ws = await ensureNoProjectWorkspace("sess-copy", { root: configRoot });
		expect(ws.created).toBe(true);
		const second = await ensureNoProjectWorkspace("sess-copy", { root: configRoot });
		expect(second.created).toBe(false);
		expect(second.path).toBe(ws.path);

		await Bun.write(path.join(ws.path, "app.ts"), "export const x = 1;\n");
		await fs.mkdir(path.join(ws.path, ".git"), { recursive: true });
		await Bun.write(path.join(ws.path, ".git", "HEAD"), "ref: refs/heads/main\n");
		const outside = tmp.join("outside.txt");
		await Bun.write(outside, "outside-secret");
		await fs.symlink(outside, path.join(ws.path, "ext-link"));

		// Destination inside source is rejected.
		await expect(
			migrateNoProjectWorkspace({
				sessionId: "sess-copy",
				destination: path.join(ws.path, "nested"),
				mode: "copy",
				root: configRoot,
				agentDir,
			}),
		).rejects.toThrow("outside the source");

		const dest = tmp.join("new-project");
		const res = await migrateNoProjectWorkspace({
			sessionId: "sess-copy",
			destination: dest,
			mode: "copy",
			root: configRoot,
			agentDir,
		});
		expect(res.originalKept).toBe(true);
		expect(res.needsTrust).toBe(true);
		expect(await Bun.file(path.join(dest, "app.ts")).text()).toBe("export const x = 1;\n");
		expect(await Bun.file(path.join(ws.path, "app.ts")).exists()).toBe(true);
		expect(await Bun.file(path.join(dest, ".git", "HEAD")).exists()).toBe(false);
		// Symlink is preserved verbatim as a symlink rather than dereferencing external content.
		expect((await fs.lstat(path.join(dest, "ext-link"))).isSymbolicLink()).toBe(true);

		// Existing destination is never overwritten.
		await expect(
			migrateNoProjectWorkspace({
				sessionId: "sess-copy",
				destination: dest,
				mode: "copy",
				root: configRoot,
				agentDir,
			}),
		).rejects.toThrow("already exists");
	});

	it("blocks move migration when unconfirmed, shared with another session/Trash, or linked worktree, then moves cleanly", async () => {
		const ws = await ensureNoProjectWorkspace("sess-move", { root: configRoot });
		await Bun.write(path.join(ws.path, "notes.md"), "hello\n");
		await writeFakeSession(agentDir, "sess-move", ws.path);

		// Unconfirmed move rejected.
		await expect(
			migrateNoProjectWorkspace({
				sessionId: "sess-move",
				destination: tmp.join("moved-1"),
				mode: "move",
				root: configRoot,
				agentDir,
			}),
		).rejects.toThrow("Confirm moving");

		// Shared with another active session -> rejected.
		const otherSessionFile = await writeFakeSession(agentDir, "sess-other", ws.path);
		await expect(
			migrateNoProjectWorkspace({
				sessionId: "sess-move",
				destination: tmp.join("moved-1"),
				mode: "move",
				confirm: true,
				root: configRoot,
				agentDir,
			}),
		).rejects.toThrow("shared with another conversation or Trash");

		// Even moving the other session to Trash still blocks move until purged!
		await trashSession({
			sessionId: "sess-other",
			sessionFile: otherSessionFile,
			cwd: ws.path,
			root: configRoot,
			agentDir,
		});
		await expect(
			migrateNoProjectWorkspace({
				sessionId: "sess-move",
				destination: tmp.join("moved-1"),
				mode: "move",
				confirm: true,
				root: configRoot,
				agentDir,
			}),
		).rejects.toThrow("shared with another conversation or Trash");

		await purgeTrashedSession({
			sessionId: "sess-other",
			confirmSessionId: "sess-other",
			root: configRoot,
		});

		// Linked git worktree (.git file) -> rejected.
		const gitPointer = path.join(ws.path, ".git");
		await Bun.write(gitPointer, "gitdir: /some/repo/.git/worktrees/wt\n");
		await expect(
			migrateNoProjectWorkspace({
				sessionId: "sess-move",
				destination: tmp.join("moved-1"),
				mode: "move",
				confirm: true,
				root: configRoot,
				agentDir,
			}),
		).rejects.toThrow("linked worktree");
		await fs.unlink(gitPointer);

		// Exclusive owner, confirmed -> moves files and recreates empty original workspace.
		const movedDest = tmp.join("moved-project");
		const moved = await migrateNoProjectWorkspace({
			sessionId: "sess-move",
			destination: movedDest,
			mode: "move",
			confirm: true,
			root: configRoot,
			agentDir,
		});
		expect(moved.originalKept).toBe(false);
		expect(moved.needsTrust).toBe(true);
		expect(await Bun.file(path.join(movedDest, "notes.md")).text()).toBe("hello\n");
		expect((await fs.readdir(ws.path)).length).toBe(0);
	});

	it("trashes, restores, and ID-confirmed purges sessions while respecting leases and preserving workspaces", async () => {
		const ws = await ensureNoProjectWorkspace("sess-trash", { root: configRoot });
		await Bun.write(path.join(ws.path, "keep.txt"), "still-here");
		const sessionFile = await writeFakeSession(agentDir, "sess-trash", ws.path);
		const artifactsDir = sessionArtifactsPath(sessionFile);
		await fs.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "out.txt"), "artifact-data");
		await setSessionPinned("sess-trash", true, agentDir);

		// Active lease blocks trashing.
		const lease = await tryAcquireSessionLease(sessionFile);
		expect(lease).not.toBeNull();
		await expect(
			trashSession({ sessionId: "sess-trash", sessionFile, cwd: ws.path, root: configRoot, agentDir }),
		).rejects.toThrow("active in another process");
		lease?.release();

		// Trash succeeds, unpins session, preserves workspace files.
		const trashed = await trashSession({
			sessionId: "sess-trash",
			sessionFile,
			cwd: ws.path,
			title: "Test Chat",
			root: configRoot,
			agentDir,
		});
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(await Bun.file(path.join(ws.path, "keep.txt")).text()).toBe("still-here");
		expect((await loadPinnedSessionIds(agentDir)).has("sess-trash")).toBe(false);
		expect((await listTrashedSessions({ root: configRoot })).map(item => item.sessionId)).toEqual([
			trashed.sessionId,
		]);

		// Restore puts session & artifacts back.
		const restored = await restoreTrashedSession({ sessionId: "sess-trash", root: configRoot });
		expect(restored.restoredPath).toBe(sessionFile);
		expect(await Bun.file(sessionFile).exists()).toBe(true);
		expect(await Bun.file(path.join(artifactsDir, "out.txt")).text()).toBe("artifact-data");

		// Trash again and verify ID confirmation on permanent purge.
		await trashSession({ sessionId: "sess-trash", sessionFile, cwd: ws.path, root: configRoot, agentDir });
		await expect(
			purgeTrashedSession({ sessionId: "sess-trash", confirmSessionId: "wrong-id", root: configRoot }),
		).rejects.toThrow("exact session ID");

		await purgeTrashedSession({ sessionId: "sess-trash", confirmSessionId: "sess-trash", root: configRoot });
		expect(await listTrashedSessions({ root: configRoot })).toEqual([]);
		// Workspace files are never deleted when a conversation is purged.
		expect(await Bun.file(path.join(ws.path, "keep.txt")).text()).toBe("still-here");
	});

	it("integrates unreferenced workspace cleanup, expired Trash pruning, and workbench WAL checkpoint into omp gc", async () => {
		stdoutSpy = spyOn(process.stdout, "write").mockImplementation(() => true);

		// 1. Active-owned workspace (must stay).
		const activeWs = await ensureNoProjectWorkspace("ws-active", { root: configRoot });
		await Bun.write(path.join(activeWs.path, "a.txt"), "active");
		await writeFakeSession(agentDir, "ws-active", activeWs.path);

		// 2. Trash-owned workspace with expired Trash entry (Trash pruned, workspace kept in same pass).
		const trashWs = await ensureNoProjectWorkspace("ws-trashed", { root: configRoot });
		await Bun.write(path.join(trashWs.path, "t.txt"), "trashed-workspace");
		const trashSessionFile = await writeFakeSession(agentDir, "ws-trashed", trashWs.path);
		const trashRec = await trashSession({
			sessionId: "ws-trashed",
			sessionFile: trashSessionFile,
			cwd: trashWs.path,
			root: configRoot,
			agentDir,
		});
		// Backdate Trash record beyond 30-day retention window.
		{
			using store = await WorkbenchStore.open(configRoot);
			store.recordTrash({ ...trashRec, trashedAt: Date.now() - 45 * 86_400_000 });
		}

		// 3. Orphan/unreferenced workspace (safe to delete).
		const orphanWs = await ensureNoProjectWorkspace("ws-orphan", { root: configRoot });
		await Bun.write(path.join(orphanWs.path, "o.txt"), "orphan-bytes");

		const inspected = await inspectWorkspaces({ root: configRoot, agentDir });
		expect(inspected.find(w => w.sessionId === "ws-active")?.removable).toBe(false);
		expect(inspected.find(w => w.sessionId === "ws-trashed")?.removable).toBe(false);
		expect(inspected.find(w => w.sessionId === "ws-orphan")?.removable).toBe(true);

		// Dry-run reports candidates without deleting.
		const dry = await runGcCommand({
			flags: { agentDir, workspaces: true, trashRetainDays: 30, apply: false },
		});
		expect(dry.workspaces?.workspacesScanned).toBe(3);
		expect(dry.workspaces?.referencedWorkspaces).toBe(2);
		expect(dry.workspaces?.unreferencedWorkspaces).toBe(1);
		expect(dry.workspaces?.wouldDeleteWorkspaces).toBe(1);
		expect(dry.workspaces?.deletedWorkspaces).toBe(0);
		expect(dry.workspaces?.expiredTrash).toBe(1);
		expect(dry.workspaces?.deletedTrash).toBe(0);
		expect(await Bun.file(path.join(orphanWs.path, "o.txt")).exists()).toBe(true);

		// Apply deletes unreferenced workspace & expired Trash, while keeping active & Trash-referenced workspaces.
		const applied = await runGcCommand({
			flags: { agentDir, workspaces: true, trashRetainDays: 30, apply: true },
		});
		expect(applied.workspaces?.deletedWorkspaces).toBe(1);
		expect(applied.workspaces?.deletedTrash).toBe(1);
		expect(applied.workspaces?.errors).toEqual([]);
		expect(await Bun.file(path.join(orphanWs.path, "o.txt")).exists()).toBe(false);
		expect(await Bun.file(path.join(activeWs.path, "a.txt")).exists()).toBe(true);
		expect(await Bun.file(path.join(trashWs.path, "t.txt")).exists()).toBe(true);
		expect(await listTrashedSessions({ root: configRoot })).toEqual([]);

		// WAL GC includes workbench.sqlite3 when present.
		const walRes = await runGcCommand({ flags: { agentDir, wal: true, apply: true } });
		expect(walRes.wal?.databases.some(db => db.dbPath.endsWith("workbench.sqlite3"))).toBe(true);
	});
});
