import { logger } from "@oh-my-pi/pi-utils";
import { SnapshotStore, type SnapshotCheckpoint, type SnapshotStoreOptions } from "./store";

interface StartedTurn {
	store: SnapshotStore;
	sessionId: string;
	label: string;
	checkpoint: SnapshotCheckpoint;
}

/**
 * Per-session turn boundary snapshots. A start checkpoint is captured when a run
 * begins and awaited before the run's first tool call; the end checkpoint is
 * captured when the run settles, bounding that turn's authorship.
 */
export class TurnSnapshots {
	#turn: Promise<StartedTurn | undefined> | undefined;
	#ready: Promise<void> = Promise.resolve();

	begin(workdir: string, sessionId: string, label: string, options: SnapshotStoreOptions = {}): void {
		if (this.#turn) return;
		const trimmed = label.slice(0, 200);
		const state = this.#captureStart(workdir, sessionId, trimmed, options);
		this.#turn = state;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#ready = promise;
		void state.finally(resolve);
	}

	async #captureStart(
		workdir: string,
		sessionId: string,
		label: string,
		options: SnapshotStoreOptions,
	): Promise<StartedTurn | undefined> {
		try {
			const store = await SnapshotStore.open(workdir, options);
			if (store.disabled) return undefined;
			const checkpoint = await store.beginTurn(sessionId, label);
			return { store, sessionId, label, checkpoint };
		} catch (error) {
			logger.warn("Snapshot start checkpoint failed", { workdir, error: String(error) });
			return undefined;
		}
	}

	/** Wait for this turn's start checkpoint (no-op when no run is open). */
	async ready(): Promise<void> {
		await this.#ready;
	}

	async end(): Promise<void> {
		const turn = this.#turn;
		if (!turn) return;
		this.#turn = undefined;
		const started = await turn;
		if (!started) return;
		try {
			await started.store.endTurn(started.sessionId, started.checkpoint, started.label);
		} catch (error) {
			logger.warn("Snapshot end checkpoint failed", { workdir: started.store.workdir, error: String(error) });
		}
	}
}
