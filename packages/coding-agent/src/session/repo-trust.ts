import * as fs from "node:fs/promises";
import { quotePosixArgument } from "../utils/shell-quote";
import { WorkbenchStore, type ProjectTrust } from "../workbench/store";

type Review = (directory: string, previous?: ProjectTrust) => Promise<ProjectTrust>;

/** Trust the exact physical directory. A retargeted symlink requires another decision. */
export async function checkProjectTrust(
	directory: string,
	options: { review?: Review; forceReview?: boolean; root?: string } = {},
): Promise<void> {
	const canonical = await fs.realpath(directory);
	if (!(await fs.stat(canonical)).isDirectory()) throw new Error("Expected a project directory");
	using store = await WorkbenchStore.open(options.root);
	let decision = store.getTrust(canonical);
	if (options.review && (options.forceReview || !decision)) {
		decision = await options.review(canonical, decision);
		if ((await fs.realpath(directory)) !== canonical) throw new Error("Project directory changed during review");
		store.setTrust(canonical, decision);
		if (options.forceReview) return;
	}
	if (decision !== "trusted") {
		throw new Error(
			`Project requires trust. Review with bun run super-omp:trust --cwd ${quotePosixArgument(canonical)}`,
		);
	}
}

export async function requireWorkbenchTrust(directory: string): Promise<void> {
	if (process.env.OMP_WORKBENCH_TRUST === "1") await checkProjectTrust(directory);
}
