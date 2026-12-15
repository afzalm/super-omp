/**
 * Subprocess environment filtering (`bash.environmentPolicy`), ported from
 * FreeHand's `shell_environment_policy` contract.
 *
 * This is a hygiene control rather than a sandbox: it keeps API keys, tokens,
 * and secrets out of agent-executed shell commands unless explicitly allowed,
 * so commands do not accidentally print credentials into model context.
 */
import type { ShellEnvironmentPolicy } from "./settings";

/** Minimal safe POSIX + Windows + OMP variables kept under `inherit: "core"`. */
export const CORE_SHELL_ENV: ReadonlySet<string> = new Set([
	"HOME",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"LOGNAME",
	"PATH",
	"SHELL",
	"TERM",
	"TMPDIR",
	"USER",
	"TZ",
	"USERPROFILE",
	"SYSTEMROOT",
	"COMSPEC",
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"PI_TOOL_CALL_ID",
	"OMP_PROFILE",
	"PI_CODING_AGENT_DIR",
]);

/** Default credential variable patterns dropped when `ignoreDefaultExcludes` is `false`. */
export const DEFAULT_ENV_EXCLUDES = ["*KEY*", "*SECRET*", "*TOKEN*"] as const;

const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Convert a simple glob (`*`, `?`) to a case-insensitive anchored RegExp. */
function compileEnvGlob(pattern: string): RegExp {
	const escaped = pattern.toUpperCase().replace(/[.+^${}()|[\]\\]/g, "\\$&");
	const source = escaped.replaceAll("*", ".*").replaceAll("?", ".");
	return new RegExp(`^${source}$`);
}

function compilePatterns(patterns: readonly string[]): RegExp[] {
	const compiled: RegExp[] = [];
	for (const pattern of patterns) {
		if (typeof pattern === "string" && pattern.length > 0) {
			compiled.push(compileEnvGlob(pattern));
		}
	}
	return compiled;
}

export interface NormalizedShellEnvPolicy {
	readonly inherit: "all" | "core" | "none";
	readonly ignoreDefaultExcludes: boolean;
	readonly exclude: readonly string[];
	readonly includeOnly: readonly string[];
	readonly set: Readonly<Record<string, string>>;
}

export function normalizeShellEnvironmentPolicy(
	policy?: Partial<ShellEnvironmentPolicy> | null,
): NormalizedShellEnvPolicy {
	const rawInherit = policy?.inherit;
	const inherit = rawInherit === "none" || rawInherit === "core" ? rawInherit : "all";
	const ignoreDefaultExcludes = policy?.ignoreDefaultExcludes ?? true;
	const exclude = Array.isArray(policy?.exclude)
		? policy.exclude.filter((p): p is string => typeof p === "string" && p.length > 0)
		: [];
	const includeOnly = Array.isArray(policy?.includeOnly)
		? policy.includeOnly.filter((p): p is string => typeof p === "string" && p.length > 0)
		: [];
	const set: Record<string, string> = {};
	if (policy?.set && typeof policy.set === "object") {
		for (const [key, value] of Object.entries(policy.set)) {
			if (typeof key === "string" && key.length > 0 && value !== undefined && value !== null) {
				set[key] = String(value);
			}
		}
	}
	return { inherit, ignoreDefaultExcludes, exclude, includeOnly, set };
}

/** True when the policy modifies the inherited environment at all. */
export function isShellEnvironmentPolicyActive(policy?: Partial<ShellEnvironmentPolicy> | null): boolean {
	if (!policy) return false;
	const normalized = normalizeShellEnvironmentPolicy(policy);
	return (
		normalized.inherit !== "all" ||
		!normalized.ignoreDefaultExcludes ||
		normalized.exclude.length > 0 ||
		normalized.includeOnly.length > 0 ||
		Object.keys(normalized.set).length > 0
	);
}

export interface FilteredShellEnvResult {
	/** Filtered environment to pass to the shell/subprocess. */
	readonly env: Record<string, string>;
	/**
	 * Safe POSIX variable names present in `sourceEnv` that were dropped by the policy
	 * (and not re-supplied by `policy.set`). Used to prepend `unset -v` for embedded
	 * shells that inherit `std::env::vars_os()`.
	 */
	readonly unset: string[];
}

/**
 * Filter `sourceEnv` according to `policy` (`bash.environmentPolicy`).
 *
 * Order of operations (matching FreeHand `shellenv.py`):
 * 1. Base set from `inherit`: `"all"` (copy), `"core"` (`CORE_SHELL_ENV`), or `"none"` (`{}`).
 * 2. Exclusions: `DEFAULT_ENV_EXCLUDES` (when `ignoreDefaultExcludes === false`) + `exclude`.
 * 3. Allowlist: if `includeOnly` is non-empty, retain only matching keys.
 * 4. Explicit overrides: apply `set` key/value pairs last.
 */
export function filterShellEnv(
	sourceEnv: Readonly<Record<string, string | undefined>>,
	policy?: Partial<ShellEnvironmentPolicy> | null,
): FilteredShellEnvResult {
	const normalized = normalizeShellEnvironmentPolicy(policy);
	const out: Record<string, string> = {};
	const allKeys = new Set<string>();

	for (const [key, value] of Object.entries(sourceEnv)) {
		if (value === undefined) continue;
		allKeys.add(key);
		if (normalized.inherit === "none") continue;
		if (normalized.inherit === "core" && !CORE_SHELL_ENV.has(key)) continue;
		out[key] = value;
	}

	const excludePatterns = compilePatterns([
		...(normalized.ignoreDefaultExcludes ? [] : DEFAULT_ENV_EXCLUDES),
		...normalized.exclude,
	]);
	if (excludePatterns.length > 0) {
		for (const key of Object.keys(out)) {
			const upper = key.toUpperCase();
			if (excludePatterns.some(pattern => pattern.test(upper))) {
				delete out[key];
			}
		}
	}

	const includePatterns = compilePatterns(normalized.includeOnly);
	if (includePatterns.length > 0) {
		for (const key of Object.keys(out)) {
			const upper = key.toUpperCase();
			if (!includePatterns.some(pattern => pattern.test(upper))) {
				delete out[key];
			}
		}
	}

	for (const [key, value] of Object.entries(normalized.set)) {
		out[key] = value;
	}

	const unset: string[] = [];
	for (const key of allKeys) {
		if (!Object.hasOwn(out, key) && SAFE_ENV_NAME.test(key)) {
			unset.push(key);
		}
	}
	unset.sort();
	return { env: out, unset };
}

/** Prepend `unset -v ...; ` for safe variable names not explicitly re-supplied in `protectedKeys`. */
export function applyShellEnvUnsets(
	command: string,
	unsetNames: readonly string[],
	protectedEnv?: Readonly<Record<string, string | undefined>>,
): string {
	const filtered = unsetNames.filter(
		name => SAFE_ENV_NAME.test(name) && !(protectedEnv && Object.hasOwn(protectedEnv, name)),
	);
	if (filtered.length === 0) return command;
	return `unset -v ${filtered.join(" ")}; ${command}`;
}
