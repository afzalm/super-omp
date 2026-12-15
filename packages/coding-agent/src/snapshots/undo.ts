import * as fs from "node:fs/promises";
import * as path from "node:path";
import { diffLineRuns } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { probeSessionLeases } from "../session/lease-client";
import { mergeThreeWay } from "./merge3";
import { type FileMode, type PathState, statesEqual } from "./objects";
import {
	decodeUtf8,
	SnapshotError,
	SnapshotOverlapError,
	SnapshotOverwriteConflictError,
	SnapshotStore,
	type SnapshotCheckpoint,
	type SnapshotSessionFile,
} from "./store";

export type UndoHow = "restore" | "kept" | "conflict";
export type UndoAction = "create" | "remove" | "modify";

export interface UndoFile {
	path: string;
	action: UndoAction;
	how: UndoHow;
	binary: boolean;
	added: number;
	deleted: number;
}

export interface UndoPlan {
	files: UndoFile[];
}

export interface UndoOptions {
	workdir: string;
	sessionId: string;
	root?: string;
	turns?: number;
}

export interface ApplyUndoOptions extends UndoOptions {
	force?: boolean;
}

export interface UndoResult {
	files: UndoFile[];
	overwritten?: { commit: string; paths: string[] };
}

interface PlannedStep extends UndoFile {
	result: PathState;
}

interface PlannedUndo {
	store: SnapshotStore;
	sessionId: string;
	file: SnapshotSessionFile;
	at: number;
	entries: SnapshotCheckpoint[];
	steps: PlannedStep[];
}

const MAX_SELECTED_TURNS = 10_000;

function safeRelativePath(rel: string): string {
	if (!rel || path.isAbsolute(rel)) throw new SnapshotError(`Unsafe snapshot path: ${rel}`);
	const parts = rel.split("/");
	if (parts.some(part => part === "" || part === "." || part === "..")) {
		throw new SnapshotError(`Unsafe snapshot path: ${rel}`);
	}
	return rel;
}

function isInside(parent: string, candidate: string): boolean {
	const rel = path.relative(parent, candidate);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function textOf(state: PathState): string | undefined {
	if (state.kind === "absent") return "";
	if (state.kind !== "file") return undefined;
	for (let i = 0; i < state.bytes.byteLength; i++) {
		if (state.bytes[i] === 0) return undefined;
	}
	return decodeUtf8(state.bytes);
}

function countLineChanges(before: PathState, after: PathState): { binary: boolean; added: number; deleted: number } {
	const beforeText = textOf(before);
	const afterText = textOf(after);
	if (beforeText === undefined || afterText === undefined) return { binary: true, added: 0, deleted: 0 };
	let added = 0;
	let deleted = 0;
	for (const run of diffLineRuns(beforeText, afterText)) {
		if (run.removed) deleted += run.count;
		if (run.added) added += run.count;
	}
	return { binary: false, added, deleted };
}

/** Merge `ours` (current file) with the reverse of the turn change (`after` -> `before`). */
function mergeStates(ours: PathState, base: PathState, theirs: PathState): PathState | null {
	if (ours.kind !== "file" || base.kind !== "file" || theirs.kind !== "file") return null;
	if (ours.mode !== base.mode || base.mode !== theirs.mode) return null;
	const merged = mergeThreeWay(ours.bytes, base.bytes, theirs.bytes);
	if (!merged) return null;
	return { kind: "file", mode: ours.mode, bytes: merged };
}

async function assertNoNestedRepositories(workdir: string, paths: readonly string[]): Promise<void> {
	const checked = new Set<string>();
	const checkDir = async (dir: string): Promise<void> => {
		const rel = path.relative(workdir, dir);
		if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel) || checked.has(dir)) return;
		checked.add(dir);
		if (await pathExists(path.join(dir, ".git"))) {
			const shown = rel.split(path.sep).join("/");
			throw new SnapshotError(
				`Cannot restore files: nested Git repository at ${shown}. The checkpoint does not contain its files or history. No files were changed; checkpoints were kept.`,
			);
		}
	};
	for (const rel of paths) {
		const safe = safeRelativePath(rel);
		const target = path.join(workdir, safe);
		let dir = path.dirname(target);
		while (isInside(workdir, dir)) {
			await checkDir(dir);
			dir = path.dirname(dir);
		}
		let stat;
		try {
			stat = await fs.lstat(target);
		} catch (error) {
			if (isEnoent(error)) continue;
			throw new SnapshotError(
				`Cannot check restore paths: ${error instanceof Error ? error.message : String(error)}. No files were changed; checkpoints were kept.`,
			);
		}
		if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
		const stack = [target];
		while (stack.length > 0) {
			const current = stack.pop()!;
			await checkDir(current);
			let entries;
			try {
				entries = await fs.readdir(current, { withFileTypes: true });
			} catch (error) {
				throw new SnapshotError(
					`Cannot check restore paths: ${error instanceof Error ? error.message : String(error)}. No files were changed; checkpoints were kept.`,
				);
			}
			for (const entry of entries) {
				if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(path.join(current, entry.name));
			}
		}
	}
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.lstat(target);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

async function pruneEmptyParents(workdir: string, start: string): Promise<void> {
	let dir = start;
	while (isInside(workdir, dir)) {
		try {
			const entries = await fs.readdir(dir);
			if (entries.length > 0) return;
			await fs.rmdir(dir);
		} catch (error) {
			if (isEnoent(error)) {
				dir = path.dirname(dir);
				continue;
			}
			return;
		}
		dir = path.dirname(dir);
	}
}

async function writeStateToWorktree(workdir: string, rel: string, state: PathState): Promise<void> {
	const target = path.join(workdir, safeRelativePath(rel));
	if (state.kind === "absent") {
		await fs.rm(target, { recursive: true, force: true });
		await pruneEmptyParents(workdir, path.dirname(target));
		return;
	}
	if (state.kind === "symlink") {
		await fs.mkdir(path.dirname(target), { recursive: true });
		await fs.rm(target, { recursive: true, force: true });
		await fs.symlink(state.target, target);
		return;
	}
	if (state.kind !== "file") throw new SnapshotError(`Cannot restore ${rel}: snapshot content is unavailable.`);
	await fs.mkdir(path.dirname(target), { recursive: true });
	let existingMode: number | undefined;
	try {
		const stat = await fs.lstat(target);
		if (stat.isDirectory() && !stat.isSymbolicLink()) await fs.rm(target, { recursive: true, force: true });
		else if (stat.isSymbolicLink()) await fs.rm(target, { force: true });
		else if (stat.isFile()) existingMode = stat.mode & 0o777;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	await Bun.write(target, state.bytes);
	const executable = state.mode === "100755";
	if (existingMode === undefined) {
		if (executable) await fs.chmod(target, 0o755);
	} else {
		const next = executable ? existingMode | 0o111 : existingMode & ~0o111;
		if (next !== existingMode) await fs.chmod(target, next);
	}
}

async function loadSelection(
	store: SnapshotStore,
	sessionId: string,
	turns: number,
): Promise<{ file: SnapshotSessionFile; at: number; entries: SnapshotCheckpoint[] } | undefined> {
	const file = await store.readSession(sessionId);
	if (file.checkpoints.length === 0) return undefined;
	const count = Math.min(MAX_SELECTED_TURNS, Math.max(1, Math.floor(turns)));
	const at = Math.max(0, file.checkpoints.length - count);
	const entries = file.checkpoints.slice(at);
	for (const entry of entries) {
		if (!entry.end) {
			throw new SnapshotError(
				"This checkpoint has no recorded turn end. Its authorship cannot be established; inspect the diff and restore individual files in Git instead.",
			);
		}
	}
	return { file, at, entries };
}

async function assertNoOverlap(store: SnapshotStore, sessionId: string, entries: SnapshotCheckpoint[]): Promise<void> {
	const first = entries[0]!;
	const last = entries[entries.length - 1]!;
	const windowStart = first.time;
	const windowEnd = last.endTime ?? Number.POSITIVE_INFINITY;
	const ourCommits = new Set<string>();
	for (const entry of entries) {
		ourCommits.add(entry.commit);
		if (entry.end) ourCommits.add(entry.end);
	}
	const overlapping = new Set<string>();
	for (const other of await store.listSessions()) {
		if (other.sessionId === sessionId) continue;
		for (const cp of other.file.checkpoints) {
			if (cp.owner === sessionId) continue;
			if (ourCommits.has(cp.commit) || (cp.end !== undefined && ourCommits.has(cp.end))) continue;
			const otherStart = cp.time;
			const otherEnd = cp.end !== undefined ? (cp.endTime ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
			if (otherStart < windowEnd && otherEnd > windowStart) overlapping.add(cp.owner || other.sessionId);
		}
	}
	if (overlapping.size === 0) return;
	const owners = [...overlapping].sort();
	let active: string[] = [];
	try {
		active = probeSessionLeases(owners).held;
	} catch {
		active = [];
	}
	throw new SnapshotOverlapError(owners, active);
}

async function planSteps(store: SnapshotStore, entries: SnapshotCheckpoint[]): Promise<PlannedStep[]> {
	const candidates = new Set<string>();
	for (const entry of entries) {
		const end = entry.end!;
		const changed = await store.changedPaths(entry.commit, end);
		for (const rel of changed) candidates.add(rel);
	}
	const paths = [...candidates].sort();
	if (paths.length === 0) return [];

	const commits = new Set<string>();
	for (const entry of entries) {
		commits.add(entry.commit);
		commits.add(entry.end!);
	}
	const trees = new Map<string, Map<string, string>>();
	for (const commit of commits) trees.set(commit, await store.treeEntries(commit, paths));
	const stateCache = new Map<string, Map<string, PathState>>();
	const blobCache = new Map<string, Uint8Array | undefined>();
	const stateAt = async (commit: string, rel: string): Promise<PathState> => {
		let cache = stateCache.get(commit);
		if (!cache) {
			cache = new Map();
			stateCache.set(commit, cache);
		}
		const hit = cache.get(rel);
		if (hit) return hit;
		const mode = trees.get(commit)?.get(rel);
		let state: PathState;
		if (!mode) {
			state = { kind: "absent" };
		} else if (mode === "100644" || mode === "100755" || mode === "120000") {
			const key = `${commit}:${rel}`;
			if (!blobCache.has(key)) blobCache.set(key, await store.blobAt(commit, rel));
			const bytes = blobCache.get(key);
			if (!bytes) {
				state = { kind: "other" };
			} else if (mode === "120000") {
				const target = decodeUtf8(bytes);
				state = target === undefined ? { kind: "other" } : { kind: "symlink", target };
			} else {
				state = { kind: "file", mode, bytes };
			}
		} else {
			state = { kind: "other" };
		}
		cache.set(rel, state);
		return state;
	};

	const nowStates = new Map<string, PathState>();
	for (const rel of paths) nowStates.set(rel, await store.readWorktreeState(rel));

	const steps: PlannedStep[] = [];
	for (const rel of paths) {
		const now = nowStates.get(rel)!;
		let result = now;
		let how: UndoHow = "restore";
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i]!;
			const before = await stateAt(entry.commit, rel);
			const after = await stateAt(entry.end!, rel);
			if (statesEqual(before, after)) continue;
			if (statesEqual(result, after)) {
				result = before;
				continue;
			}
			const merged = mergeStates(result, after, before);
			if (!merged) {
				how = "conflict";
				result = await stateAt(entries[0]!.commit, rel);
				break;
			}
			result = merged;
			how = "kept";
		}
		if (statesEqual(result, now)) continue;
		const action: UndoAction = now.kind === "absent" ? "create" : result.kind === "absent" ? "remove" : "modify";
		const counts = countLineChanges(now, result);
		steps.push({ path: rel, action, how, ...counts, result });
	}
	return steps;
}

function toFile(step: PlannedStep): UndoFile {
	return {
		path: step.path,
		action: step.action,
		how: step.how,
		binary: step.binary,
		added: step.added,
		deleted: step.deleted,
	};
}

async function buildPlan(options: UndoOptions): Promise<PlannedUndo | undefined> {
	const store = await SnapshotStore.open(options.workdir, { root: options.root });
	if (store.disabled) throw new SnapshotError(store.disabled);
	const selection = await loadSelection(store, options.sessionId, options.turns ?? 1);
	if (!selection) return undefined;
	await assertNoOverlap(store, options.sessionId, selection.entries);
	const steps = await planSteps(store, selection.entries);
	await assertNoNestedRepositories(
		store.workdir,
		steps.map(step => step.path),
	);
	return {
		store,
		sessionId: options.sessionId,
		file: selection.file,
		at: selection.at,
		entries: selection.entries,
		steps,
	};
}

/** Preview what undoing the most recent turn(s) would do; undefined when there is no checkpoint. */
export async function planUndo(options: UndoOptions): Promise<UndoPlan | undefined> {
	const planned = await buildPlan(options);
	if (!planned) return undefined;
	return { files: planned.steps.map(toFile) };
}

/**
 * Take back the most recent turn's agent edits, rewinding newest first and keeping
 * later human edits where they do not overlap. Conflicting paths throw unless `force`.
 */
export async function applyUndo(options: ApplyUndoOptions): Promise<UndoResult> {
	const planned = await buildPlan(options);
	if (!planned) throw new SnapshotError("No turn checkpoint is available to undo.");
	const conflicts = planned.steps.filter(step => step.how === "conflict");
	if (conflicts.length > 0 && !options.force) {
		throw new SnapshotOverwriteConflictError(conflicts.map(step => step.path));
	}
	let overwritten: { commit: string; paths: string[] } | undefined;
	if (conflicts.length > 0) {
		const commit = await planned.store.capture("before safe restore");
		const paths = conflicts.map(step => step.path);
		planned.file.overwritten = { commit, paths, time: Date.now() };
		overwritten = { commit, paths };
	}
	for (const step of planned.steps) {
		await writeStateToWorktree(planned.store.workdir, step.path, step.result);
	}
	planned.file.checkpoints = planned.file.checkpoints.slice(0, planned.at);
	await planned.store.writeSession(planned.sessionId, planned.file);
	return { files: planned.steps.map(toFile), ...(overwritten ? { overwritten } : {}) };
}

/** Put back the files a forced undo overwrote. */
export async function restoreOverwritten(options: {
	workdir: string;
	sessionId: string;
	root?: string;
}): Promise<{ paths: string[] }> {
	const store = await SnapshotStore.open(options.workdir, { root: options.root });
	if (store.disabled) throw new SnapshotError(store.disabled);
	const file = await store.readSession(options.sessionId);
	const record = file.overwritten;
	if (!record) throw new SnapshotError("Nothing to put back.");
	const paths = record.paths.map(safeRelativePath);
	await assertNoNestedRepositories(store.workdir, paths);
	const trees = await store.treeEntries(record.commit, paths);
	for (const rel of paths) {
		const mode = trees.get(rel);
		let state: PathState = { kind: "absent" };
		if (mode === "100644" || mode === "100755" || mode === "120000") {
			const bytes = await store.blobAt(record.commit, rel);
			if (!bytes) throw new SnapshotError(`Cannot read recovery snapshot for ${rel}.`);
			if (mode === "120000") {
				const target = decodeUtf8(bytes);
				if (target === undefined) throw new SnapshotError(`Cannot read recovery snapshot for ${rel}.`);
				state = { kind: "symlink", target };
			} else {
				state = { kind: "file", mode: mode as FileMode, bytes };
			}
		} else if (mode) {
			throw new SnapshotError(`Cannot restore ${rel}: unsupported snapshot mode ${mode}.`);
		}
		await writeStateToWorktree(store.workdir, rel, state);
	}
	delete file.overwritten;
	await store.writeSession(options.sessionId, file);
	return { paths };
}
