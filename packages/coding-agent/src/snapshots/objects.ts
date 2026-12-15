import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { isFsError } from "@oh-my-pi/pi-utils";

export type TreeMode = "100644" | "100755" | "120000";
export type FileMode = "100644" | "100755";

export type PathState =
	| { kind: "absent" }
	| { kind: "file"; mode: FileMode; bytes: Uint8Array }
	| { kind: "symlink"; target: string }
	| { kind: "other" };

const encoder = new TextEncoder();

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function statesEqual(a: PathState, b: PathState): boolean {
	if (a.kind !== b.kind) return false;
	switch (a.kind) {
		case "absent":
			return true;
		// Unknown worktree contents cannot be compared, so they never count as unchanged.
		case "other":
			return false;
		case "file":
			return b.kind === "file" && a.mode === b.mode && bytesEqual(a.bytes, b.bytes);
		case "symlink":
			return b.kind === "symlink" && a.target === b.target;
	}
}

export async function atomicWriteText(target: string, content: string): Promise<void> {
	const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
	await Bun.write(tmp, content);
	await fs.rename(tmp, target);
}

/** Hash a git object and return its SHA-1 object id and framed bytes. */
function frameObject(type: string, body: Uint8Array): { oid: string; raw: Uint8Array } {
	const header = encoder.encode(`${type} ${body.byteLength}\0`);
	const raw = new Uint8Array(header.byteLength + body.byteLength);
	raw.set(header);
	raw.set(body, header.byteLength);
	const oid = new Bun.CryptoHasher("sha1").update(raw).digest("hex");
	return { oid, raw };
}

/**
 * Write one loose git object into the private snapshot repository.
 * Content-addressed: an existing object is already correct, so it is left in place.
 */
export async function writeLooseObject(gitDir: string, type: string, body: Uint8Array): Promise<string> {
	const { oid, raw } = frameObject(type, body);
	const dir = path.join(gitDir, "objects", oid.slice(0, 2));
	const file = path.join(dir, oid.slice(2));
	try {
		await fs.access(file);
		return oid;
	} catch (error) {
		if (!isFsError(error) || error.code !== "ENOENT") throw error;
	}
	await fs.mkdir(dir, { recursive: true });
	await Bun.write(file, zlib.deflateSync(raw));
	return oid;
}

interface TreeNode {
	dirs: Map<string, TreeNode>;
	files: Map<string, { mode: TreeMode; oid: string }>;
}

function emptyNode(): TreeNode {
	return { dirs: new Map(), files: new Map() };
}

/** Write a flat path->blob map as nested git tree objects and return the root tree id. */
export async function writeTree(
	gitDir: string,
	entries: ReadonlyMap<string, { mode: TreeMode; oid: string }>,
): Promise<string> {
	const root = emptyNode();
	for (const [rel, entry] of entries) {
		const parts = rel.split("/").filter(Boolean);
		if (parts.length === 0) continue;
		let node = root;
		for (let i = 0; i < parts.length - 1; i++) {
			const name = parts[i]!;
			let next = node.dirs.get(name);
			if (!next) {
				next = emptyNode();
				node.dirs.set(name, next);
			}
			node = next;
		}
		node.files.set(parts[parts.length - 1]!, entry);
	}
	return writeTreeNode(gitDir, root);
}

async function writeTreeNode(gitDir: string, node: TreeNode): Promise<string> {
	const items: { sortKey: string; mode: string; name: string; oid: string }[] = [];
	for (const [name, entry] of node.files) {
		items.push({ sortKey: name, mode: entry.mode, name, oid: entry.oid });
	}
	for (const [name, child] of node.dirs) {
		const oid = await writeTreeNode(gitDir, child);
		// Git orders a directory as though its name ended with '/'.
		items.push({ sortKey: `${name}/`, mode: "40000", name, oid });
	}
	items.sort((a, b) => Buffer.compare(Buffer.from(a.sortKey), Buffer.from(b.sortKey)));
	const parts: Buffer[] = [];
	for (const item of items) {
		parts.push(Buffer.from(`${item.mode} ${item.name}\0`, "utf8"), Buffer.from(item.oid, "hex"));
	}
	const body = new Uint8Array(Buffer.concat(parts));
	return writeLooseObject(gitDir, "tree", body);
}
