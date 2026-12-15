import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getAgentDir,
	getConfigRootDir,
	getSessionsDir,
	isEnoent,
	isFsError,
	normalizePathForComparison,
	pathExists,
} from "@oh-my-pi/pi-utils";
import { listSessionsReadOnly, type SessionInfo } from "../session/session-listing";
import { FileSessionStorage } from "../session/session-storage";
import { WorkbenchStore, type WorkspaceMigrationMode } from "./store";
import { assertSafeSessionId, listTrashedSessions } from "./trash";

const MAX_SCAN_FILES = 200_000;

export interface NoProjectWorkspaceInfo {
	sessionId: string;
	path: string;
	bytes: number;
	fileCount: number;
	truncated: boolean;
	activeOwners: string[];
	trashOwners: string[];
	removable: boolean;
	migratedTo?: string;
	migratedMode?: WorkspaceMigrationMode;
}

export interface MigrateWorkspaceOptions {
	sessionId: string;
	destination: string;
	mode: WorkspaceMigrationMode;
	/** Required when `mode === "move"` to confirm emptying the original workspace. */
	confirm?: boolean;
	root?: string;
	agentDir?: string;
}

export interface MigrateWorkspaceResult {
	sessionId: string;
	source: string;
	destination: string;
	mode: WorkspaceMigrationMode;
	originalKept: boolean;
	needsTrust: true;
}

export function getWorkspacesDir(root = getConfigRootDir()): string {
	return path.join(root, "workspaces");
}

function expandDestinationPath(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith(`~${path.sep}`)) {
		return path.join(os.homedir(), trimmed.slice(2));
	}
	if (!path.isAbsolute(trimmed)) {
		throw new Error("Choose an absolute destination path.");
	}
	return path.resolve(trimmed);
}

function isInsideOrEqual(parent: string, candidate: string): boolean {
	const rel = path.relative(parent, candidate);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function resolveCanonicalIfPresent(target: string): Promise<string> {
	try {
		return await fs.realpath(target);
	} catch (error) {
		if (isEnoent(error)) return path.resolve(target);
		throw error;
	}
}

async function listAllSessionsForAgentDir(agentDir: string): Promise<SessionInfo[]> {
	const sessionsRoot = getSessionsDir(agentDir);
	let entries: Dirent[];
	try {
		entries = await fs.readdir(sessionsRoot, { withFileTypes: true });
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const storage = new FileSessionStorage();
	const sessions: SessionInfo[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		sessions.push(...(await listSessionsReadOnly(path.join(sessionsRoot, entry.name), storage)));
	}
	return sessions;
}

/**
 * Scan directory size and file count without traversing symlinks outside the workspace.
 * Caps file count at {@link MAX_SCAN_FILES} to stay bounded on large trees.
 */
async function measureWorkspace(dirPath: string): Promise<{ bytes: number; fileCount: number; truncated: boolean }> {
	let bytes = 0;
	let fileCount = 0;
	const stack = [dirPath];
	while (stack.length > 0) {
		const current = stack.pop()!;
		let entries: Dirent[];
		try {
			entries = await fs.readdir(current, { withFileTypes: true });
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile()) {
				try {
					bytes += (await fs.stat(full)).size;
					fileCount += 1;
				} catch (error) {
					if (!isEnoent(error)) throw error;
				}
				if (fileCount >= MAX_SCAN_FILES) {
					return { bytes, fileCount, truncated: true };
				}
			}
		}
	}
	return { bytes, fileCount, truncated: false };
}

/**
 * Recursively copy `sourceDir` into `targetDir` while skipping `.git`, preserving
 * symlinks verbatim without following them outside the tree, and never overwriting
 * existing files.
 */
async function copyWorkspaceTree(sourceDir: string, targetDir: string, skipGit: boolean): Promise<void> {
	await fs.mkdir(targetDir, { recursive: false });
	const entries = await fs.readdir(sourceDir, { withFileTypes: true });
	for (const entry of entries) {
		if (skipGit && entry.name === ".git") continue;
		const src = path.join(sourceDir, entry.name);
		const dst = path.join(targetDir, entry.name);
		const stat = await fs.lstat(src);
		if (stat.isSymbolicLink()) {
			const linkTarget = await fs.readlink(src);
			await fs.symlink(linkTarget, dst);
		} else if (stat.isDirectory()) {
			await copyWorkspaceTree(src, dst, false);
		} else if (stat.isFile()) {
			await fs.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
		}
	}
}

/**
 * Ensure an isolated No-project workspace directory exists under `<root>/workspaces/<sessionId>`
 * and is registered in {@link WorkbenchStore}.
 */
export async function ensureNoProjectWorkspace(
	sessionId: string,
	options: { root?: string } = {},
): Promise<{ sessionId: string; path: string; created: boolean }> {
	assertSafeSessionId(sessionId);
	const root = options.root ?? getConfigRootDir();
	const workspacesRoot = getWorkspacesDir(root);
	await fs.mkdir(workspacesRoot, { recursive: true, mode: 0o700 });
	const workspacePath = path.join(workspacesRoot, sessionId);

	let created = false;
	try {
		const stat = await fs.lstat(workspacePath);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`Invalid workspace path (expected non-symlink directory): ${workspacePath}`);
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
		await fs.mkdir(workspacePath, { recursive: false, mode: 0o700 });
		created = true;
	}

	const canonical = await fs.realpath(workspacePath);
	using store = await WorkbenchStore.open(root);
	store.registerWorkspace(sessionId, canonical);
	return { sessionId, path: canonical, created };
}

/**
 * Inspect all No-project workspaces under `<root>/workspaces/`, computing disk usage,
 * live session owners, Trash owners, and whether each directory is safe to remove.
 */
export async function inspectWorkspaces(
	options: { root?: string; agentDir?: string } = {},
): Promise<NoProjectWorkspaceInfo[]> {
	const root = options.root ?? getConfigRootDir();
	const agentDir = options.agentDir ?? getAgentDir();
	const workspacesRoot = getWorkspacesDir(root);

	let dirEntries: Dirent[] = [];
	try {
		dirEntries = await fs.readdir(workspacesRoot, { withFileTypes: true });
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}

	const [activeSessions, trashedSessions] = await Promise.all([
		listAllSessionsForAgentDir(agentDir).catch(() => []),
		listTrashedSessions({ root }).catch(() => []),
	]);

	const activeByCwd = new Map<string, string[]>();
	for (const session of activeSessions) {
		if (!session.cwd) continue;
		const key = normalizePathForComparison(await resolveCanonicalIfPresent(session.cwd));
		const list = activeByCwd.get(key) ?? [];
		list.push(session.id);
		activeByCwd.set(key, list);
	}

	const trashByCwd = new Map<string, string[]>();
	for (const trashed of trashedSessions) {
		if (!trashed.cwd) continue;
		const key = normalizePathForComparison(await resolveCanonicalIfPresent(trashed.cwd));
		const list = trashByCwd.get(key) ?? [];
		list.push(trashed.sessionId);
		trashByCwd.set(key, list);
	}

	using store = await WorkbenchStore.open(root);
	const dbById = new Map(store.listWorkspaces().map(record => [record.sessionId, record]));

	const results: NoProjectWorkspaceInfo[] = [];
	for (const entry of dirEntries) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		const fullPath = path.join(workspacesRoot, entry.name);
		const canonical = await fs.realpath(fullPath);
		const key = normalizePathForComparison(canonical);
		const stats = await measureWorkspace(canonical);
		const activeOwners = activeByCwd.get(key) ?? [];
		const trashOwners = trashByCwd.get(key) ?? [];
		const dbRecord = dbById.get(entry.name);
		results.push({
			sessionId: entry.name,
			path: canonical,
			bytes: stats.bytes,
			fileCount: stats.fileCount,
			truncated: stats.truncated,
			activeOwners,
			trashOwners,
			removable: activeOwners.length === 0 && trashOwners.length === 0,
			...(dbRecord?.migratedTo ? { migratedTo: dbRecord.migratedTo } : {}),
			...(dbRecord?.migratedMode ? { migratedMode: dbRecord.migratedMode } : {}),
		});
	}

	return results.sort((a, b) => b.bytes - a.bytes || a.sessionId.localeCompare(b.sessionId));
}

/**
 * Copy or move files from a No-project workspace into a real project directory.
 *
 * Safety invariants (matching FreeHand):
 * - Destination must be absolute, its parent must exist, and it must not already exist.
 * - Destination must not equal or be inside the source workspace.
 * - `copy` leaves the original workspace untouched, skips `.git`, and preserves symlinks without escaping.
 * - `move` requires `confirm: true`, refuses linked Git worktrees (`.git` file), and refuses
 *   when another live session or Trash entry still references the workspace. After moving,
 *   the original workspace directory is recreated empty so the original conversation stays valid.
 */
export async function migrateNoProjectWorkspace(options: MigrateWorkspaceOptions): Promise<MigrateWorkspaceResult> {
	assertSafeSessionId(options.sessionId);
	const root = options.root ?? getConfigRootDir();
	const agentDir = options.agentDir ?? getAgentDir();
	const workspacesRoot = getWorkspacesDir(root);
	const rawSource = path.join(workspacesRoot, options.sessionId);

	let sourceStat: Stats;
	try {
		sourceStat = await fs.lstat(rawSource);
	} catch (error) {
		if (isEnoent(error)) {
			throw new Error(`No-project workspace not found for session: ${options.sessionId}`);
		}
		throw error;
	}
	if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
		throw new Error(`Workspace is not a regular directory: ${rawSource}`);
	}

	const canonicalWorkspacesRoot = await fs.realpath(workspacesRoot);
	const source = await fs.realpath(rawSource);
	if (path.dirname(source) !== canonicalWorkspacesRoot) {
		throw new Error("Workspace escapes the workspaces directory.");
	}

	const destination = expandDestinationPath(options.destination);
	if (await pathExists(destination)) {
		throw new Error("The destination already exists. Choose a new name; nothing was overwritten.");
	}
	const parentDir = path.dirname(destination);
	let parentStat: Stats;
	try {
		parentStat = await fs.stat(parentDir);
	} catch (error) {
		if (isEnoent(error)) {
			throw new Error("The destination's parent folder does not exist.");
		}
		throw error;
	}
	if (!parentStat.isDirectory()) {
		throw new Error("The destination's parent folder is not a directory.");
	}

	const canonicalParent = await fs.realpath(parentDir);
	const canonicalDestination = path.join(canonicalParent, path.basename(destination));
	if (isInsideOrEqual(source, canonicalDestination)) {
		throw new Error("Choose a destination outside the source workspace.");
	}

	if (options.mode === "move") {
		if (options.confirm !== true) {
			throw new Error("Confirm moving the files; the original conversation stays in place.");
		}

		// Refuse linked Git worktrees (where `.git` is a pointer file).
		try {
			const gitEntry = await fs.lstat(path.join(source, ".git"));
			if (gitEntry.isFile()) {
				throw new Error("This is a linked worktree. Manage its location in Git instead.");
			}
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}

		const sourceKey = normalizePathForComparison(source);
		const [activeSessions, trashedSessions] = await Promise.all([
			listAllSessionsForAgentDir(agentDir).catch(() => []),
			listTrashedSessions({ root }).catch(() => []),
		]);

		const otherActiveOwners: string[] = [];
		for (const session of activeSessions) {
			if (!session.cwd || session.id === options.sessionId) continue;
			const key = normalizePathForComparison(await resolveCanonicalIfPresent(session.cwd));
			if (key === sourceKey) otherActiveOwners.push(session.id);
		}
		const trashOwners: string[] = [];
		for (const trashed of trashedSessions) {
			if (!trashed.cwd) continue;
			const key = normalizePathForComparison(await resolveCanonicalIfPresent(trashed.cwd));
			if (key === sourceKey) trashOwners.push(trashed.sessionId);
		}

		if (otherActiveOwners.length > 0 || trashOwners.length > 0) {
			throw new Error(
				"This workspace is shared with another conversation or Trash entry. Copy it instead, so the other conversation keeps its files.",
			);
		}

		try {
			await fs.rename(source, canonicalDestination);
		} catch (error) {
			if (!isFsError(error) || error.code !== "EXDEV") throw error;
			await copyWorkspaceTree(source, canonicalDestination, false);
			await fs.rm(source, { recursive: true, force: true });
		}
		await fs.mkdir(source, { recursive: true, mode: 0o700 });

		using store = await WorkbenchStore.open(root);
		store.registerWorkspace(options.sessionId, source);
		store.markWorkspaceMigrated(options.sessionId, canonicalDestination, "move");
		return {
			sessionId: options.sessionId,
			source,
			destination: canonicalDestination,
			mode: "move",
			originalKept: false,
			needsTrust: true,
		};
	}

	await copyWorkspaceTree(source, canonicalDestination, true);
	using store = await WorkbenchStore.open(root);
	store.registerWorkspace(options.sessionId, source);
	store.markWorkspaceMigrated(options.sessionId, canonicalDestination, "copy");
	return {
		sessionId: options.sessionId,
		source,
		destination: canonicalDestination,
		mode: "copy",
		originalKept: true,
		needsTrust: true,
	};
}
