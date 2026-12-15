import { diffLineRuns } from "@oh-my-pi/pi-natives";

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

interface Hunk {
	baseStart: number;
	baseEnd: number;
	sideStart: number;
	sideEnd: number;
}

function hasNul(bytes: Uint8Array): boolean {
	for (let i = 0; i < bytes.byteLength; i++) {
		if (bytes[i] === 0) return true;
	}
	return false;
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/** Changed regions of one side relative to `base`, as base/side ranges. */
function sideHunks(baseText: string, sideText: string): Hunk[] {
	const hunks: Hunk[] = [];
	let bi = 0;
	let si = 0;
	let current: Hunk | undefined;
	for (const run of diffLineRuns(baseText, sideText)) {
		if (!run.added && !run.removed) {
			if (current) {
				hunks.push(current);
				current = undefined;
			}
			bi += run.count;
			si += run.count;
			continue;
		}
		if (!current) current = { baseStart: bi, baseEnd: bi, sideStart: si, sideEnd: si };
		if (run.removed) {
			bi += run.count;
			current.baseEnd = bi;
		}
		if (run.added) {
			si += run.count;
			current.sideEnd = si;
		}
	}
	if (current) hunks.push(current);
	return hunks;
}

function mergeLines(oursLines: string[], baseLines: string[], theirsLines: string[]): string[] | null {
	const baseText = baseLines.join("\n");
	const oursHunks = sideHunks(baseText, oursLines.join("\n"));
	const theirsHunks = sideHunks(baseText, theirsLines.join("\n"));
	const out: string[] = [];
	let oi = 0;
	let ti = 0;
	let bi = 0;
	const baseLength = baseLines.length;

	const build = (hunks: readonly Hunk[], sideLines: string[], start: number, end: number): string[] => {
		const parts: string[] = [];
		let pos = start;
		for (const hunk of hunks) {
			if (hunk.baseStart > pos) parts.push(...baseLines.slice(pos, hunk.baseStart));
			parts.push(...sideLines.slice(hunk.sideStart, hunk.sideEnd));
			pos = hunk.baseEnd;
		}
		if (pos < end) parts.push(...baseLines.slice(pos, end));
		return parts;
	};

	for (;;) {
		const nextO = oi < oursHunks.length ? oursHunks[oi]!.baseStart : Number.POSITIVE_INFINITY;
		const nextT = ti < theirsHunks.length ? theirsHunks[ti]!.baseStart : Number.POSITIVE_INFINITY;
		const next = Math.min(nextO, nextT, baseLength);
		if (next > bi) {
			out.push(...baseLines.slice(bi, next));
			bi = next;
			continue;
		}
		const hasOurs = nextO === bi;
		const hasTheirs = nextT === bi;
		if (!hasOurs && !hasTheirs) break;

		const clusterStart = bi;
		const chosenOurs: Hunk[] = [];
		const chosenTheirs: Hunk[] = [];
		let clusterEnd = bi;
		if (hasOurs) {
			const hunk = oursHunks[oi++]!;
			chosenOurs.push(hunk);
			clusterEnd = Math.max(clusterEnd, hunk.baseEnd);
		}
		if (hasTheirs) {
			const hunk = theirsHunks[ti++]!;
			chosenTheirs.push(hunk);
			clusterEnd = Math.max(clusterEnd, hunk.baseEnd);
		}
		for (;;) {
			let extended = false;
			while (oi < oursHunks.length && oursHunks[oi]!.baseStart < clusterEnd) {
				const hunk = oursHunks[oi++]!;
				chosenOurs.push(hunk);
				clusterEnd = Math.max(clusterEnd, hunk.baseEnd);
				extended = true;
			}
			while (ti < theirsHunks.length && theirsHunks[ti]!.baseStart < clusterEnd) {
				const hunk = theirsHunks[ti++]!;
				chosenTheirs.push(hunk);
				clusterEnd = Math.max(clusterEnd, hunk.baseEnd);
				extended = true;
			}
			if (!extended) break;
		}

		const oursOut = build(chosenOurs, oursLines, clusterStart, clusterEnd);
		const theirsOut = build(chosenTheirs, theirsLines, clusterStart, clusterEnd);
		const oursChanged = chosenOurs.length > 0;
		const theirsChanged = chosenTheirs.length > 0;
		if (oursChanged && theirsChanged) {
			if (!sameLines(oursOut, theirsOut)) return null;
			out.push(...oursOut);
		} else if (oursChanged) {
			out.push(...oursOut);
		} else {
			out.push(...theirsOut);
		}
		bi = clusterEnd;
	}
	return out;
}

/**
 * Line-level three-way merge: apply the change from `base` to `theirs` on top of `ours`.
 * Returns null when both sides changed the same lines differently, or when either side is non-text.
 */
export function mergeThreeWay(ours: Uint8Array, base: Uint8Array, theirs: Uint8Array): Uint8Array | null {
	if (hasNul(ours) || hasNul(base) || hasNul(theirs)) return null;
	let oursText: string;
	let baseText: string;
	let theirsText: string;
	try {
		oursText = decoder.decode(ours);
		baseText = decoder.decode(base);
		theirsText = decoder.decode(theirs);
	} catch {
		return null;
	}
	const merged = mergeLines(oursText.split("\n"), baseText.split("\n"), theirsText.split("\n"));
	if (!merged) return null;
	return encoder.encode(merged.join("\n"));
}
