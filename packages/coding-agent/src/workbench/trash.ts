import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, getConfigRootDir, isEnoent, isFsError, pathExists } from "@oh-my-pi/pi-utils";
import { sessionArtifactsPath } from "../session/session-db-purge";
import { unpinSession } from "../session/session-pins";
import { tryAcquireSessionLease } from "../session/session-storage";
import { type TrashRecord, WorkbenchStore } from "./store";

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TRASH_META_FILE = "trash-meta.json";
const TRASHED_AT_MARKER = ".trashed_at";
const ARTIFACTS_DIR_NAME = "artifacts";

export interface TrashSessionOptions {
	sessionId: string;
	sessionFile: string;
	cwd?: string;
	title?: string;
	root?: string;
	agentDir?: string;
}

export interface TrashedSessionInfo extends TrashRecord {
	bytes: number;
	sessionFileName: string;
	hasArtifacts: boolean;
}

interface TrashMetaDisk {
	sessionId: string;
	originalPath: string;
	sessionFileName: string;
	hasArtifacts: boolean;
	cwd?: string;
	title?: string;
	trashedAt: number;
}

export function assertSafeSessionId(sessionId: string): void {
	if (!SAFE_SESSION_ID_RE.test(sessionId) || sessionId.includes("..")) {
		throw new Error(`Invalid session ID: ${sessionId}`);
	}
}

export function getTrashDir(root = getConfigRootDir()): string {
	return path.join(root, "trash");
}

async function moveEntry(source: string, destination: string): Promise<void> {
	try {
		await fs.rename(source, destination);
	} catch (error) {
		if (!isFsError(error) || error.code !== "EXDEV") throw error;
		await fs.cp(source, destination, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
		await fs.rm(source, { recursive: true, force: true });
	}
}

async function computeDirBytes(dirPath: string): Promise<number> {
	let total = 0;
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
			const full = path.join(current, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile()) {
				try {
					total += (await fs.stat(full)).size;
				} catch (error) {
					if (!isEnoent(error)) throw error;
				}
			}
		}
	}
	return total;
}

async function readTrashMeta(trashEntryDir: string): Promise<TrashMetaDisk | undefined> {
	try {
		const data = (await Bun.file(path.join(trashEntryDir, TRASH_META_FILE)).json()) as Partial<TrashMetaDisk>;
		if (
			typeof data.sessionId === "string" &&
			typeof data.originalPath === "string" &&
			typeof data.sessionFileName === "string" &&
			typeof data.trashedAt === "number"
		) {
			return {
				sessionId: data.sessionId,
				originalPath: data.originalPath,
				sessionFileName: data.sessionFileName,
				hasArtifacts: data.hasArtifacts === true,
				...(typeof data.cwd === "string" ? { cwd: data.cwd } : {}),
				...(typeof data.title === "string" ? { title: data.title } : {}),
				trashedAt: data.trashedAt,
			};
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return undefined;
}

/**
 * Move a session transcript (and its companion artifacts directory, if any) into
 * `<root>/trash/<sessionId>` without deleting any workspace files.
 *
 * Refuses if another process currently holds a live session lease on `sessionFile`.
 */
export async function trashSession(options: TrashSessionOptions): Promise<TrashRecord> {
	assertSafeSessionId(options.sessionId);
	const root = options.root ?? getConfigRootDir();
	const agentDir = options.agentDir ?? getAgentDir();
	const sessionFile = path.resolve(options.sessionFile);
	if (!(await pathExists(sessionFile))) {
		throw new Error(`Session file does not exist: ${sessionFile}`);
	}

	const lease = await tryAcquireSessionLease(sessionFile);
	if (!lease) {
		throw new Error("Session is active in another process; stop it before moving it to Trash.");
	}

	try {
		const trashRoot = getTrashDir(root);
		await fs.mkdir(trashRoot, { recursive: true, mode: 0o700 });
		let targetDir = path.join(trashRoot, options.sessionId);
		if (await pathExists(targetDir)) {
			targetDir = path.join(trashRoot, `${options.sessionId}-${Date.now()}`);
		}
		await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });

		const sessionFileName = path.basename(sessionFile);
		const trashedAt = Date.now();
		await Bun.write(path.join(targetDir, TRASHED_AT_MARKER), `${trashedAt}\n`);

		const targetSessionFile = path.join(targetDir, sessionFileName);
		await moveEntry(sessionFile, targetSessionFile);

		const artifactsDir = sessionArtifactsPath(sessionFile);
		let hasArtifacts = false;
		if (await pathExists(artifactsDir)) {
			await moveEntry(artifactsDir, path.join(targetDir, ARTIFACTS_DIR_NAME));
			hasArtifacts = true;
		}

		const meta: TrashMetaDisk = {
			sessionId: options.sessionId,
			originalPath: sessionFile,
			sessionFileName,
			hasArtifacts,
			...(options.cwd ? { cwd: path.resolve(options.cwd) } : {}),
			...(options.title ? { title: options.title } : {}),
			trashedAt,
		};
		await Bun.write(path.join(targetDir, TRASH_META_FILE), `${JSON.stringify(meta, null, "\t")}\n`);

		const record: TrashRecord = {
			sessionId: options.sessionId,
			originalPath: sessionFile,
			trashPath: targetDir,
			...(meta.cwd ? { cwd: meta.cwd } : {}),
			...(meta.title ? { title: meta.title } : {}),
			trashedAt,
		};
		using store = await WorkbenchStore.open(root);
		store.recordTrash(record);

		await unpinSession(options.sessionId, agentDir).catch(() => {});
		return record;
	} finally {
		lease.release();
	}
}

/**
 * Restore a soft-deleted session from Trash back to its original transcript location.
 * Refuses if a file already exists at the original path.
 */
export async function restoreTrashedSession(options: {
	sessionId: string;
	root?: string;
}): Promise<{ sessionId: string; restoredPath: string }> {
	assertSafeSessionId(options.sessionId);
	const root = options.root ?? getConfigRootDir();
	using store = await WorkbenchStore.open(root);
	const dbEntry = store.getTrash(options.sessionId);
	const trashDir = dbEntry?.trashPath ?? path.join(getTrashDir(root), options.sessionId);
	const meta = await readTrashMeta(trashDir);
	if (!meta) {
		throw new Error(`Trashed session not found: ${options.sessionId}`);
	}

	const originalPath = dbEntry?.originalPath ?? meta.originalPath;
	if (await pathExists(originalPath)) {
		throw new Error(`Cannot restore session; destination already exists: ${originalPath}`);
	}

	const trashedSessionFile = path.join(trashDir, meta.sessionFileName);
	if (!(await pathExists(trashedSessionFile))) {
		throw new Error(`Trashed session file missing: ${trashedSessionFile}`);
	}

	await fs.mkdir(path.dirname(originalPath), { recursive: true });
	await moveEntry(trashedSessionFile, originalPath);

	if (meta.hasArtifacts) {
		const trashedArtifacts = path.join(trashDir, ARTIFACTS_DIR_NAME);
		const originalArtifacts = sessionArtifactsPath(originalPath);
		if ((await pathExists(trashedArtifacts)) && !(await pathExists(originalArtifacts))) {
			await moveEntry(trashedArtifacts, originalArtifacts);
		}
	}

	await fs.rm(trashDir, { recursive: true, force: true });
	store.removeTrashRecord(options.sessionId);
	return { sessionId: options.sessionId, restoredPath: originalPath };
}

/**
 * Permanently delete a trashed session after confirming its exact session ID.
 * Never deletes workspace directories.
 */
export async function purgeTrashedSession(options: {
	sessionId: string;
	confirmSessionId: string;
	root?: string;
}): Promise<{ sessionId: string; bytes: number }> {
	assertSafeSessionId(options.sessionId);
	if (options.confirmSessionId !== options.sessionId) {
		throw new Error("Permanent deletion requires confirming the exact session ID.");
	}
	const root = options.root ?? getConfigRootDir();
	using store = await WorkbenchStore.open(root);
	const dbEntry = store.getTrash(options.sessionId);
	const trashDir = dbEntry?.trashPath ?? path.join(getTrashDir(root), options.sessionId);
	const exists = await pathExists(trashDir);
	if (!dbEntry && !exists) {
		throw new Error(`Trashed session not found: ${options.sessionId}`);
	}
	const bytes = exists ? await computeDirBytes(trashDir) : 0;
	if (exists) {
		await fs.rm(trashDir, { recursive: true, force: true });
	}
	store.removeTrashRecord(options.sessionId);
	return { sessionId: options.sessionId, bytes };
}

/** List all trashed sessions from SQLite and on-disk Trash folders with disk usage. */
export async function listTrashedSessions(options: { root?: string } = {}): Promise<TrashedSessionInfo[]> {
	const root = options.root ?? getConfigRootDir();
	const trashRoot = getTrashDir(root);
	const byId = new Map<string, TrashedSessionInfo>();

	using store = await WorkbenchStore.open(root);
	for (const record of store.listTrash()) {
		if (!(await pathExists(record.trashPath))) continue;
		const meta = await readTrashMeta(record.trashPath);
		const bytes = await computeDirBytes(record.trashPath);
		byId.set(record.sessionId, {
			...record,
			bytes,
			sessionFileName: meta?.sessionFileName ?? path.basename(record.originalPath),
			hasArtifacts: meta?.hasArtifacts ?? false,
		});
	}

	let entries: Dirent[] = [];
	try {
		entries = await fs.readdir(trashRoot, { withFileTypes: true });
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		const entryDir = path.join(trashRoot, entry.name);
		const meta = await readTrashMeta(entryDir);
		if (!meta || byId.has(meta.sessionId)) continue;
		const bytes = await computeDirBytes(entryDir);
		byId.set(meta.sessionId, {
			sessionId: meta.sessionId,
			originalPath: meta.originalPath,
			trashPath: entryDir,
			...(meta.cwd ? { cwd: meta.cwd } : {}),
			...(meta.title ? { title: meta.title } : {}),
			trashedAt: meta.trashedAt,
			bytes,
			sessionFileName: meta.sessionFileName,
			hasArtifacts: meta.hasArtifacts,
		});
	}

	return [...byId.values()].sort((a, b) => b.trashedAt - a.trashedAt);
}
