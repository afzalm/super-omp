import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getConfigRootDir, isEnoent, logger, pathExists } from "@oh-my-pi/pi-utils";
import { assertSafeSessionId } from "../workbench/trash";
import { atomicWriteText, type FileMode, type PathState, type TreeMode, writeTree } from "./objects";

/** Files larger than this are left out of new snapshots. */
export const MAX_SNAPSHOT_FILE_BYTES = 1024 * 1024;
/** Current worktree files larger than this are treated as unmergeable. */
const MAX_WORKTREE_READ_BYTES = 8 * 1024 * 1024;

const ALWAYS_LEFT_OUT_DIRS = new Set([
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	"target",
	".mypy_cache",
	".pytest_cache",
	".ruff_cache",
	".tox",
	".git",
]);
const ALWAYS_LEFT_OUT_BASENAMES = new Set([".DS_Store"]);
const GIT_CONFIG = [
	"[core]",
	"\trepositoryformatversion = 0",
	"\tfilemode = true",
	"\tbare = true",
	"[user]",
	"\tname = super-omp",
	"\temail = snapshots@localhost",
	"",
].join("\n");
const OBJECT_ID_RE = /^[0-9a-f]{40}$/;
const encoder = new TextEncoder();

export class SnapshotError extends Error {
	override name = "SnapshotError";
}

export class SnapshotOverwriteConflictError extends SnapshotError {
	override name = "SnapshotOverwriteConflictError";
	readonly paths: string[];

	constructor(paths: string[]) {
		const shown = paths.slice(0, 10).join(", ") + (paths.length > 10 ? ` and ${paths.length - 10} more` : "");
		super(
			`${shown} changed after the agent edited ${paths.length > 1 ? "them" : "it"}, in the same places. Nothing was restored, so those changes are kept.`,
		);
		this.paths = paths;
	}
}

export class SnapshotOverlapError extends SnapshotError {
	override name = "SnapshotOverlapError";
	readonly owners: string[];
	readonly active: string[];

	constructor(owners: string[], active: string[]) {
		super(
			`Another session overlapped this turn in the same folder. Authorship is ambiguous; review the diff and restore individual changes in Git, or use separate worktrees for parallel work.` +
				(active.length > 0 ? ` Currently active in this folder: ${active.join(", ")}.` : ""),
		);
		this.owners = owners;
		this.active = active;
	}
}

export interface SnapshotCheckpoint {
	commit: string;
	label: string;
	time: number;
	owner: string;
	end?: string;
	endTime?: number;
}

export interface SnapshotOverwriteRecord {
	commit: string;
	paths: string[];
	time: number;
}

export interface SnapshotSessionFile {
	version: 1;
	checkpoints: SnapshotCheckpoint[];
	overwritten?: SnapshotOverwriteRecord;
}

export interface SnapshotStoreOptions {
	root?: string;
	now?: () => number;
}

export function getSnapshotsRoot(root = getConfigRootDir()): string {
	return path.join(root, "snapshots");
}

export function getSnapshotStoreDir(workdir: string, root = getConfigRootDir()): string {
	const resolved = path.resolve(workdir);
	const key = new Bun.CryptoHasher("sha256").update(resolved).digest("hex").slice(0, 16);
	return path.join(getSnapshotsRoot(root), `${path.basename(resolved) || "root"}-${key}`);
}

function leftOutPath(rel: string): boolean {
	const parts = rel.split("/");
	for (const part of parts) {
		if (ALWAYS_LEFT_OUT_DIRS.has(part)) return true;
	}
	const base = parts[parts.length - 1]!;
	return ALWAYS_LEFT_OUT_BASENAMES.has(base) || base.endsWith(".pyc");
}

function checkpointFrom(value: unknown): SnapshotCheckpoint | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const row = value as Record<string, unknown>;
	if (
		typeof row.commit !== "string" ||
		typeof row.label !== "string" ||
		typeof row.time !== "number" ||
		typeof row.owner !== "string"
	) {
		return undefined;
	}
	if (row.end !== undefined && typeof row.end !== "string") return undefined;
	if (row.endTime !== undefined && typeof row.endTime !== "number") return undefined;
	return {
		commit: row.commit,
		label: row.label,
		time: row.time,
		owner: row.owner,
		...(typeof row.end === "string" ? { end: row.end } : {}),
		...(typeof row.endTime === "number" ? { endTime: row.endTime } : {}),
	};
}

function parseSessionFile(raw: unknown): SnapshotSessionFile {
	const empty: SnapshotSessionFile = { version: 1, checkpoints: [] };
	if (typeof raw !== "object" || raw === null) return empty;
	const row = raw as Record<string, unknown>;
	const checkpoints: SnapshotCheckpoint[] = [];
	if (Array.isArray(row.checkpoints)) {
		for (const item of row.checkpoints) {
			const cp = checkpointFrom(item);
			if (cp) checkpoints.push(cp);
		}
	}
	const file: SnapshotSessionFile = { version: 1, checkpoints };
	const overwritten = row.overwritten;
	if (
		typeof overwritten === "object" &&
		overwritten !== null &&
		typeof (overwritten as Record<string, unknown>).commit === "string" &&
		Array.isArray((overwritten as Record<string, unknown>).paths) &&
		(typeof (overwritten as Record<string, unknown>).time === "number" ||
			typeof (overwritten as Record<string, unknown>).time === "undefined")
	) {
		const rec = overwritten as Record<string, unknown>;
		file.overwritten = {
			commit: rec.commit as string,
			paths: (rec.paths as unknown[]).filter((p): p is string => typeof p === "string"),
			time: typeof rec.time === "number" ? rec.time : 0,
		};
	}
	return file;
}

/** One folder's private snapshot repository, shared by every session working there. */
export class SnapshotStore {
	readonly workdir: string;
	readonly storeDir: string;
	readonly gitDir: string;
	readonly #now: () => number;
	readonly #disabled: string | undefined;
	#repo: natives.VcsGitRepo | undefined;

	constructor(workdir: string, options: SnapshotStoreOptions = {}) {
		this.workdir = workdir;
		this.storeDir = getSnapshotStoreDir(workdir, options.root);
		this.gitDir = path.join(this.storeDir, "repo.git");
		this.#now = options.now ?? (() => Date.now());
		const home = path.resolve(os.homedir());
		const root = path.parse(workdir).root;
		this.#disabled =
			workdir === home || workdir === root ? `undo is off when working directly in ${workdir}` : undefined;
	}

	static async open(workdir: string, options: SnapshotStoreOptions = {}): Promise<SnapshotStore> {
		let resolved: string;
		try {
			resolved = await fs.realpath(workdir);
		} catch (error) {
			if (isEnoent(error)) throw new SnapshotError(`Snapshot folder does not exist: ${workdir}`);
			throw error;
		}
		const stat = await fs.stat(resolved);
		if (!stat.isDirectory()) throw new SnapshotError(`Snapshot path is not a folder: ${workdir}`);
		return new SnapshotStore(resolved, options);
	}

	get disabled(): string | undefined {
		return this.#disabled;
	}

	get sessionsDir(): string {
		return path.join(this.storeDir, "sessions");
	}

	async #ensureRepo(): Promise<natives.VcsGitRepo> {
		if (this.#disabled) throw new SnapshotError(this.#disabled);
		if (this.#repo) return this.#repo;
		await fs.mkdir(path.join(this.gitDir, "objects"), { recursive: true });
		await fs.mkdir(path.join(this.gitDir, "refs", "heads"), { recursive: true });
		if (!(await pathExists(path.join(this.gitDir, "HEAD")))) {
			await atomicWriteText(path.join(this.gitDir, "HEAD"), "ref: refs/heads/main\n");
		}
		if (!(await pathExists(path.join(this.gitDir, "config")))) {
			await atomicWriteText(path.join(this.gitDir, "config"), GIT_CONFIG);
		}
		const repo = vcs.git(this.gitDir, { gitDirs: true });
		if (!repo) throw new SnapshotError(`Unable to open snapshot repository: ${this.gitDir}`);
		this.#repo = repo;
		return repo;
	}

	async #headCommit(): Promise<string | undefined> {
		try {
			const value = (await Bun.file(path.join(this.gitDir, "refs", "heads", "main")).text()).trim();
			return OBJECT_ID_RE.test(value) ? value : undefined;
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw error;
		}
	}

	async #readExcluded(): Promise<Set<string>> {
		try {
			const raw = (await Bun.file(path.join(this.gitDir, "left-out.json")).json()) as unknown;
			return new Set(Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : []);
		} catch (error) {
			if (isEnoent(error) || error instanceof SyntaxError) return new Set();
			throw error;
		}
	}

	async #nestedRepoRoots(matches: natives.GlobMatch[]): Promise<string[]> {
		const dirs: string[] = [];
		for (const match of matches) {
			if (match.fileType === natives.FileType.Dir) dirs.push(match.path);
		}
		const roots: string[] = [];
		for (let i = 0; i < dirs.length; i += 32) {
			const chunk = dirs.slice(i, i + 32);
			const found = await Promise.all(
				chunk.map(async dir => ((await pathExists(path.join(this.workdir, dir, ".git"))) ? dir : undefined)),
			);
			for (const dir of found) if (dir) roots.push(dir);
		}
		return roots;
	}

	/** Record the worktree as it is now and return the snapshot commit. */
	async capture(label: string): Promise<string> {
		const repo = await this.#ensureRepo();
		const head = await this.#headCommit();
		const tracked = head ? new Set((await repo.lsTree(head, [])).map(row => row.path)) : new Set<string>();
		const excluded = await this.#readExcluded();
		let excludedChanged = false;

		const { matches } = await natives.glob({
			pattern: "**/*",
			path: this.workdir,
			hidden: true,
			gitignore: true,
			cache: false,
		});
		const nestedRoots = await this.#nestedRepoRoots(matches);
		const inNested = (rel: string): boolean => nestedRoots.some(root => rel === root || rel.startsWith(`${root}/`));

		const pending: { path: string; mode: TreeMode; symlink: boolean; size: number }[] = [];
		for (const match of matches) {
			if (match.fileType === natives.FileType.Dir) continue;
			if (match.fileType !== natives.FileType.File && match.fileType !== natives.FileType.Symlink) continue;
			const rel = match.path;
			if (rel === ".git" || rel.startsWith(".git/")) continue;
			if (leftOutPath(rel) || inNested(rel)) continue;
			if (excluded.has(rel)) continue;
			const abs = path.join(this.workdir, rel);
			let stat;
			try {
				stat = await fs.lstat(abs);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			if (stat.isSymbolicLink()) {
				pending.push({ path: rel, mode: "120000", symlink: true, size: 0 });
				continue;
			}
			if (!stat.isFile()) continue;
			if (stat.size > MAX_SNAPSHOT_FILE_BYTES && !tracked.has(rel)) {
				excluded.add(rel);
				excludedChanged = true;
				continue;
			}
			pending.push({
				path: rel,
				mode: (stat.mode & 0o111) !== 0 ? "100755" : "100644",
				symlink: false,
				size: stat.size,
			});
		}

		const blobs = new Map<string, { mode: TreeMode; oid: string }>();
		for (let i = 0; i < pending.length; i += 32) {
			const chunk = pending.slice(i, i + 32);
			const payloads = await Promise.all(
				chunk.map(async item => {
					const abs = path.join(this.workdir, item.path);
					if (item.symlink) return encoder.encode(await fs.readlink(abs));
					return new Uint8Array(await Bun.file(abs).arrayBuffer());
				}),
			);
			const oids = await Promise.all(payloads.map(data => repo.writeBlob(data)));
			for (let k = 0; k < chunk.length; k++) {
				const item = chunk[k]!;
				const oid = oids[k];
				if (!oid || !OBJECT_ID_RE.test(oid)) {
					throw new SnapshotError(`Snapshot repository returned an unsupported object id: ${oid}`);
				}
				blobs.set(item.path, { mode: item.mode, oid });
			}
		}

		if (excludedChanged) {
			await atomicWriteText(
				path.join(this.gitDir, "left-out.json"),
				`${JSON.stringify([...excluded].sort(), null, "\t")}\n`,
			);
		}

		const tree = await writeTree(this.gitDir, blobs);
		const message = `${label.slice(0, 200) || "snapshot"}\n`;
		const commit = await repo.commitTree(tree, head ? [head] : [], message, {
			name: "super-omp",
			email: "snapshots@localhost",
		});
		if (!OBJECT_ID_RE.test(commit)) {
			throw new SnapshotError(`Snapshot repository returned an unsupported commit id: ${commit}`);
		}
		await atomicWriteText(path.join(this.gitDir, "refs", "heads", "main"), `${commit}\n`);
		return commit;
	}

	#sessionPath(sessionId: string): string {
		assertSafeSessionId(sessionId);
		return path.join(this.sessionsDir, `${sessionId}.json`);
	}

	async readSession(sessionId: string): Promise<SnapshotSessionFile> {
		const file = this.#sessionPath(sessionId);
		try {
			return parseSessionFile(await Bun.file(file).json());
		} catch (error) {
			if (isEnoent(error)) return { version: 1, checkpoints: [] };
			if (error instanceof SyntaxError) {
				logger.warn("Ignoring unreadable snapshot checkpoint file", { file });
				return { version: 1, checkpoints: [] };
			}
			throw error;
		}
	}

	async writeSession(sessionId: string, file: SnapshotSessionFile): Promise<void> {
		await fs.mkdir(this.sessionsDir, { recursive: true, mode: 0o700 });
		await atomicWriteText(this.#sessionPath(sessionId), `${JSON.stringify(file, null, "\t")}\n`);
	}

	/** List every session's checkpoints recorded for this folder. */
	async listSessions(): Promise<{ sessionId: string; file: SnapshotSessionFile }[]> {
		let names: string[];
		try {
			names = await fs.readdir(this.sessionsDir);
		} catch (error) {
			if (isEnoent(error)) return [];
			throw error;
		}
		const out: { sessionId: string; file: SnapshotSessionFile }[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const sessionId = name.slice(0, -".json".length);
			try {
				out.push({ sessionId, file: await this.readSession(sessionId) });
			} catch (error) {
				logger.warn("Skipping unreadable snapshot session file", { sessionId, error: String(error) });
			}
		}
		return out;
	}

	/** Record the files before a turn and append the turn's checkpoint. */
	async beginTurn(sessionId: string, label: string): Promise<SnapshotCheckpoint> {
		const commit = await this.capture(label);
		const checkpoint: SnapshotCheckpoint = {
			commit,
			label: label.slice(0, 200),
			time: this.#now(),
			owner: sessionId,
		};
		const file = await this.readSession(sessionId);
		file.checkpoints.push(checkpoint);
		await this.writeSession(sessionId, file);
		return checkpoint;
	}

	/** Record the files at the end of a turn, bounding that turn's authorship. */
	async endTurn(sessionId: string, checkpoint: SnapshotCheckpoint, label: string): Promise<SnapshotCheckpoint> {
		const end = await this.capture(label ? `after: ${label}` : "after turn");
		const file = await this.readSession(sessionId);
		const entry = file.checkpoints.find(item => item.commit === checkpoint.commit && item.end === undefined);
		if (entry) {
			entry.end = end;
			entry.endTime = this.#now();
			await this.writeSession(sessionId, file);
			return entry;
		}
		const created: SnapshotCheckpoint = { ...checkpoint, end, endTime: this.#now() };
		file.checkpoints.push(created);
		await this.writeSession(sessionId, file);
		return created;
	}

	/** Paths that differ between two snapshot commits. */
	async changedPaths(base: string, head: string): Promise<string[]> {
		const repo = await this.#ensureRepo();
		return await repo.changedFiles({ base, head });
	}

	/** Snapshot tree entries for the given paths at a commit: path -> octal mode. */
	async treeEntries(commit: string, paths: readonly string[]): Promise<Map<string, string>> {
		const repo = await this.#ensureRepo();
		const rows = await repo.lsTree(commit, [...paths]);
		const map = new Map<string, string>();
		for (const row of rows) map.set(row.path, row.mode);
		return map;
	}

	/** Blob bytes at a commit, or undefined when unavailable/truncated. */
	async blobAt(commit: string, path: string): Promise<Uint8Array | undefined> {
		const repo = await this.#ensureRepo();
		const result = await repo.readTreeBlob(commit, path);
		if (result.truncated) return undefined;
		return new Uint8Array(result.data);
	}

	/** Read a path from the current worktree. */
	async readWorktreeState(rel: string): Promise<PathState> {
		const abs = path.join(this.workdir, rel);
		let stat;
		try {
			stat = await fs.lstat(abs);
		} catch (error) {
			if (isEnoent(error)) return { kind: "absent" };
			throw error;
		}
		if (stat.isSymbolicLink()) {
			return { kind: "symlink", target: await fs.readlink(abs) };
		}
		if (!stat.isFile()) return { kind: "other" };
		if (stat.size > MAX_WORKTREE_READ_BYTES) return { kind: "other" };
		const bytes = new Uint8Array(await Bun.file(abs).arrayBuffer());
		const mode: FileMode = (stat.mode & 0o111) !== 0 ? "100755" : "100644";
		return { kind: "file", mode, bytes };
	}
}

export function decodeUtf8(bytes: Uint8Array): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}
