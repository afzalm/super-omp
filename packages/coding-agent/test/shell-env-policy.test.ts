import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { executeBash, releaseShellSessions } from "../src/exec/bash-executor";
import { cfgBashEnvironmentPolicy } from "../src/exec/settings";
import { applyShellEnvUnsets, filterShellEnv, isShellEnvironmentPolicyActive } from "../src/exec/shell-env-policy";

describe("shell_environment_policy", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		releaseShellSessions(undefined);
		resetSettingsForTest();
	});
	it("preserves all variables by default when ignoreDefaultExcludes is true", () => {
		const source = {
			HOME: "/home/dev",
			PATH: "/usr/bin",
			OPENAI_API_KEY: "sk-test",
			CUSTOM_VAR: "hello",
		};
		expect(isShellEnvironmentPolicyActive(undefined)).toBe(false);
		expect(isShellEnvironmentPolicyActive({ inherit: "all", ignoreDefaultExcludes: true })).toBe(false);
		const result = filterShellEnv(source, { inherit: "all", ignoreDefaultExcludes: true });
		expect(result.env).toEqual(source);
		expect(result.unset).toEqual([]);
	});

	it("drops *KEY*, *SECRET*, and *TOKEN* case-insensitively when ignoreDefaultExcludes is false", () => {
		const source = {
			HOME: "/home/dev",
			PATH: "/usr/bin",
			OPENAI_API_KEY: "sk-1",
			aws_secret_access_key: "sec-2",
			GH_TOKEN: "tok-3",
			SAFE_FLAG: "keep",
		};
		const result = filterShellEnv(source, { ignoreDefaultExcludes: false });
		expect(result.env).toEqual({
			HOME: "/home/dev",
			PATH: "/usr/bin",
			SAFE_FLAG: "keep",
		});
		expect(result.unset).toEqual(["GH_TOKEN", "OPENAI_API_KEY", "aws_secret_access_key"]);
	});

	it("supports inherit core/none, custom exclude, includeOnly, and explicit set overrides", () => {
		const source = {
			HOME: "/home/dev",
			PATH: "/usr/bin",
			PI_SESSION_ID: "sess-1",
			AWS_PROFILE: "prod",
			APP_MODE: "dev",
			GITHUB_TOKEN: "ghp_123",
		};

		const core = filterShellEnv(source, {
			inherit: "core",
			ignoreDefaultExcludes: false,
			set: { APP_OVERRIDE: "yes" },
		});
		expect(core.env).toEqual({
			HOME: "/home/dev",
			PATH: "/usr/bin",
			PI_SESSION_ID: "sess-1",
			APP_OVERRIDE: "yes",
		});
		expect(core.unset).toEqual(["APP_MODE", "AWS_PROFILE", "GITHUB_TOKEN"]);

		const includeOnly = filterShellEnv(source, {
			inherit: "all",
			exclude: ["aws_*"],
			includeOnly: ["home", "app_*"],
			set: { GITHUB_TOKEN: "explicit-override" },
		});
		expect(includeOnly.env).toEqual({
			HOME: "/home/dev",
			APP_MODE: "dev",
			GITHUB_TOKEN: "explicit-override",
		});
		expect(includeOnly.unset).not.toContain("GITHUB_TOKEN");

		const none = filterShellEnv(source, { inherit: "none", set: { ONLY_THIS: "1" } });
		expect(none.env).toEqual({ ONLY_THIS: "1" });
		expect(none.unset).toContain("PATH");
	});

	it("prepends unset -v only for safe variable names not protected by explicit env", () => {
		expect(applyShellEnvUnsets("echo hi", ["OPENAI_API_KEY", "BAD-NAME", "KEEP_ME"], { KEEP_ME: "1" })).toBe(
			"unset -v OPENAI_API_KEY; echo hi",
		);
		expect(applyShellEnvUnsets("echo hi", ["KEEP_ME"], { KEEP_ME: "1" })).toBe("echo hi");
	});

	it("reads combined bash.environmentPolicy settings via Settings.isolated", () => {
		const settings = Settings.isolated({
			"bash.environmentPolicy.inherit": "core",
			"bash.environmentPolicy.ignoreDefaultExcludes": false,
			"bash.environmentPolicy.exclude": ["AWS_*"],
			"bash.environmentPolicy.includeOnly": ["PATH", "HOME"],
			"bash.environmentPolicy.set": { CUSTOM_SET: "ok" },
		});
		expect(cfgBashEnvironmentPolicy.get(settings)).toEqual({
			inherit: "core",
			ignoreDefaultExcludes: false,
			exclude: ["AWS_*"],
			includeOnly: ["PATH", "HOME"],
			set: { CUSTOM_SET: "ok" },
		});
	});

	it("scrubs inherited host credentials inside executeBash when ignoreDefaultExcludes is false", async () => {
		const secretKey = "SUPER_OMP_TEST_SECRET_TOKEN";
		const safeKey = "SUPER_OMP_TEST_SAFE_VAR";
		const prevSecret = process.env[secretKey];
		const prevSafe = process.env[safeKey];
		process.env[secretKey] = "top-secret-value";
		process.env[safeKey] = "visible-value";
		try {
			const filtered = await executeBash(
				`printf '%s|%s|%s' "\${${secretKey}:-MISSING}" "\${${safeKey}:-MISSING}" "\${POLICY_INJECTED:-MISSING}"`,
				{
					sessionKey: `env-policy-filtered-${Date.now()}`,
					environmentPolicy: {
						ignoreDefaultExcludes: false,
						set: { POLICY_INJECTED: "injected-ok" },
					},
				},
			);
			expect(filtered.exitCode).toBe(0);
			expect(filtered.output.trim()).toBe("MISSING|visible-value|injected-ok");

			const passthrough = await executeBash(`printf '%s|%s' "\${${secretKey}:-MISSING}" "\${${safeKey}:-MISSING}"`, {
				sessionKey: `env-policy-default-${Date.now()}`,
				environmentPolicy: {
					ignoreDefaultExcludes: true,
				},
			});
			expect(passthrough.exitCode).toBe(0);
			expect(passthrough.output.trim()).toBe("top-secret-value|visible-value");
		} finally {
			if (prevSecret === undefined) delete process.env[secretKey];
			else process.env[secretKey] = prevSecret;
			if (prevSafe === undefined) delete process.env[safeKey];
			else process.env[safeKey] = prevSafe;
		}
	});
});
