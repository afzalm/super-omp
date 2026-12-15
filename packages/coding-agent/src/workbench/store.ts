import type { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getConfigRootDir } from "@oh-my-pi/pi-utils";
import { openSqliteDatabase } from "@oh-my-pi/pi-utils/sqlite";

export type ProjectTrust = "trusted" | "untrusted";

export interface WorkbenchDraft {
	text: string;
	attachments: string[];
	comments: { path: string; line?: number; text: string }[];
}

export type WorkspaceMigrationMode = "copy" | "move";

export interface WorkspaceRecord {
	sessionId: string;
	path: string;
	createdAt: number;
	migratedTo?: string;
	migratedMode?: WorkspaceMigrationMode;
}

export interface TrashRecord {
	sessionId: string;
	originalPath: string;
	trashPath: string;
	cwd?: string;
	title?: string;
	trashedAt: number;
}

interface WorkspaceRow {
	session_id: string;
	path: string;
	created_at: number;
	migrated_to: string | null;
	migrated_mode: WorkspaceMigrationMode | null;
}

interface TrashRow {
	session_id: string;
	original_path: string;
	trash_path: string;
	cwd: string | null;
	title: string | null;
	trashed_at: number;
}

function rowToWorkspace(row: WorkspaceRow): WorkspaceRecord {
	return {
		sessionId: row.session_id,
		path: row.path,
		createdAt: row.created_at,
		...(row.migrated_to ? { migratedTo: row.migrated_to } : {}),
		...(row.migrated_mode ? { migratedMode: row.migrated_mode } : {}),
	};
}

function rowToTrash(row: TrashRow): TrashRecord {
	return {
		sessionId: row.session_id,
		originalPath: row.original_path,
		trashPath: row.trash_path,
		...(row.cwd ? { cwd: row.cwd } : {}),
		...(row.title ? { title: row.title } : {}),
		trashedAt: row.trashed_at,
	};
}

export class WorkbenchStore {
	readonly #db: Database;

	private constructor(db: Database) {
		this.#db = db;
	}

	static async open(root = getConfigRootDir()): Promise<WorkbenchStore> {
		await fs.mkdir(root, { recursive: true, mode: 0o700 });
		const file = path.join(root, "workbench.sqlite3");
		return openSqliteDatabase(file, async db => {
			await fs.chmod(file, 0o600);
			db.run(`CREATE TABLE IF NOT EXISTS projects (
				path TEXT PRIMARY KEY,
				trust TEXT NOT NULL CHECK (trust IN ('trusted','untrusted'))
			)`);
			db.run(`CREATE TABLE IF NOT EXISTS drafts (
				session_id TEXT PRIMARY KEY,
				sequence INTEGER NOT NULL,
				payload TEXT NOT NULL
			)`);
			db.run(`CREATE TABLE IF NOT EXISTS workspaces (
				session_id TEXT PRIMARY KEY,
				path TEXT NOT NULL UNIQUE,
				created_at INTEGER NOT NULL,
				migrated_to TEXT,
				migrated_mode TEXT CHECK (migrated_mode IN ('copy','move'))
			)`);
			db.run(`CREATE TABLE IF NOT EXISTS trash (
				session_id TEXT PRIMARY KEY,
				original_path TEXT NOT NULL,
				trash_path TEXT NOT NULL,
				cwd TEXT,
				title TEXT,
				trashed_at INTEGER NOT NULL
			)`);
			return new WorkbenchStore(db);
		});
	}

	getTrust(directory: string): ProjectTrust | undefined {
		return this.#db
			.query<{ trust: ProjectTrust }, [string]>("SELECT trust FROM projects WHERE path = ?")
			.get(directory)?.trust;
	}

	setTrust(directory: string, trust: ProjectTrust): void {
		this.#db.run(
			"INSERT INTO projects(path, trust) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET trust = excluded.trust",
			[directory, trust],
		);
	}

	// Empty drafts also retain their sequence, so a stale page cannot resurrect cleared text.
	saveDraft(sessionId: string, sequence: number, draft: WorkbenchDraft): boolean {
		if (!Number.isSafeInteger(sequence) || sequence < 0) throw new RangeError("Invalid draft sequence");
		const payload = JSON.stringify(draft);
		if (Buffer.byteLength(payload) > 96 * 1024 * 1024) throw new RangeError("Draft exceeds 96 MiB");
		const result = this.#db.run(
			`INSERT INTO drafts(session_id, sequence, payload) VALUES (?, ?, ?)
			ON CONFLICT(session_id) DO UPDATE SET sequence = excluded.sequence, payload = excluded.payload
			WHERE excluded.sequence > drafts.sequence`,
			[sessionId, sequence, payload],
		);
		return result.changes === 1;
	}

	readDraft(sessionId: string): { sequence: number; draft: WorkbenchDraft } | undefined {
		const row = this.#db
			.query<{ sequence: number; payload: string }, [string]>(
				"SELECT sequence, payload FROM drafts WHERE session_id = ?",
			)
			.get(sessionId);
		if (row) return { sequence: row.sequence, draft: JSON.parse(row.payload) };
	}

	registerWorkspace(sessionId: string, workspacePath: string, createdAt = Date.now()): WorkspaceRecord {
		this.#db.run(
			`INSERT INTO workspaces(session_id, path, created_at) VALUES (?, ?, ?)
			ON CONFLICT(session_id) DO UPDATE SET path = excluded.path`,
			[sessionId, workspacePath, createdAt],
		);
		return this.getWorkspace(sessionId) ?? { sessionId, path: workspacePath, createdAt };
	}

	getWorkspace(sessionId: string): WorkspaceRecord | undefined {
		const row = this.#db
			.query<WorkspaceRow, [string]>(
				"SELECT session_id, path, created_at, migrated_to, migrated_mode FROM workspaces WHERE session_id = ?",
			)
			.get(sessionId);
		return row ? rowToWorkspace(row) : undefined;
	}

	listWorkspaces(): WorkspaceRecord[] {
		const rows = this.#db
			.query<WorkspaceRow, []>(
				"SELECT session_id, path, created_at, migrated_to, migrated_mode FROM workspaces ORDER BY created_at DESC",
			)
			.all();
		return rows.map(rowToWorkspace);
	}

	markWorkspaceMigrated(sessionId: string, targetPath: string, mode: WorkspaceMigrationMode): void {
		this.#db.run("UPDATE workspaces SET migrated_to = ?, migrated_mode = ? WHERE session_id = ?", [
			targetPath,
			mode,
			sessionId,
		]);
	}

	removeWorkspaceRecord(sessionId: string): boolean {
		const result = this.#db.run("DELETE FROM workspaces WHERE session_id = ?", [sessionId]);
		return result.changes > 0;
	}

	recordTrash(entry: TrashRecord): void {
		this.#db.run(
			`INSERT INTO trash(session_id, original_path, trash_path, cwd, title, trashed_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(session_id) DO UPDATE SET
				original_path = excluded.original_path,
				trash_path = excluded.trash_path,
				cwd = excluded.cwd,
				title = excluded.title,
				trashed_at = excluded.trashed_at`,
			[
				entry.sessionId,
				entry.originalPath,
				entry.trashPath,
				entry.cwd ?? null,
				entry.title ?? null,
				entry.trashedAt,
			],
		);
	}

	getTrash(sessionId: string): TrashRecord | undefined {
		const row = this.#db
			.query<TrashRow, [string]>(
				"SELECT session_id, original_path, trash_path, cwd, title, trashed_at FROM trash WHERE session_id = ?",
			)
			.get(sessionId);
		return row ? rowToTrash(row) : undefined;
	}

	listTrash(): TrashRecord[] {
		const rows = this.#db
			.query<TrashRow, []>(
				"SELECT session_id, original_path, trash_path, cwd, title, trashed_at FROM trash ORDER BY trashed_at DESC",
			)
			.all();
		return rows.map(rowToTrash);
	}

	removeTrashRecord(sessionId: string): boolean {
		const result = this.#db.run("DELETE FROM trash WHERE session_id = ?", [sessionId]);
		return result.changes > 0;
	}

	[Symbol.dispose](): void {
		this.#db.close();
	}
}
