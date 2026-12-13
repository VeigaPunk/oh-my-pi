import { describe, expect, test } from "bun:test";
import { isGitSpec, parseGitUrl } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/git-url";

const GH = "https://github.com/user/repo";
const SCP = "git@github.com:user/repo";

describe("parseGitUrl", () => {
	// [input, host, repo, ref]: path is always user/repo; a ref marks the spec pinned.
	test.each([
		// Protocol URLs are accepted without a git: prefix.
		[GH, "github.com", GH, undefined],
		["ssh://git@github.com/user/repo", "github.com", "ssh://git@github.com/user/repo", undefined],
		["git://github.com/user/repo", "github.com", "git://github.com/user/repo", undefined],
		["git+https://github.com/user/repo", "github.com", GH, undefined],
		// Host/path shorthand needs the git: prefix; scp-like SSH shorthand does not.
		["git:github.com/user/repo", "github.com", GH, undefined],
		[`git:${SCP}@v1.0.0`, "github.com", SCP, "v1.0.0"],
		[SCP, "github.com", SCP, undefined],
		[`${SCP}@v1.0.0`, "github.com", SCP, "v1.0.0"],
		// Namespaced shorthand: #ref pins, a trailing .git is stripped.
		["github:user/repo#v1.0", "github.com", GH, "v1.0"],
		["github:user/repo.git", "github.com", GH, undefined],
		["gitlab:user/repo", "gitlab.com", "https://gitlab.com/user/repo", undefined],
		["bitbucket:user/repo", "bitbucket.org", "https://bitbucket.org/user/repo", undefined],
		["codeberg:user/repo", "codeberg.org", "https://codeberg.org/user/repo", undefined],
		["sourcehut:user/repo", "git.sr.ht", "https://git.sr.ht/user/repo", undefined],
		["srht:user/repo", "git.sr.ht", "https://git.sr.ht/user/repo", undefined],
	])("parses %p", (input, host, repo, ref) => {
		expect(parseGitUrl(input)).toEqual({
			type: "git",
			host,
			path: "user/repo",
			repo,
			ref,
			pinned: ref !== undefined,
		});
	});

	test("parses git+ssh URLs", () => {
		expect(parseGitUrl("git+ssh://git@github.com/user/repo")).toMatchObject({
			type: "git",
			host: "github.com",
			path: "user/repo",
			pinned: false,
		});
	});

	// [input, host, repo, ref]: self-hosted repositories served at the root.
	test.each([
		["git://git.example.com/repo.git", "git.example.com", "git://git.example.com/repo.git", undefined],
		["git://127.0.0.1:9418/repo.git", "127.0.0.1", "git://127.0.0.1:9418/repo.git", undefined],
		["ssh://git@git.example.com/repo.git", "git.example.com", "ssh://git@git.example.com/repo.git", undefined],
		["git+ssh://git@git.example.com/repo", "git.example.com", "ssh://git@git.example.com/repo", undefined],
		["https://git.example.com/repo.git", "git.example.com", "https://git.example.com/repo.git", undefined],
		["git+https://git.example.com/repo.git", "git.example.com", "https://git.example.com/repo.git", undefined],
		["git://git.example.com/repo.git@v1.0.0", "git.example.com", "git://git.example.com/repo.git", "v1.0.0"],
	])("parses single-segment protocol URL %p", (input, host, repo, ref) => {
		expect(parseGitUrl(input)).toEqual({
			type: "git",
			host,
			path: "repo",
			repo,
			ref,
			pinned: ref !== undefined,
		});
	});

	test("keeps the #ref of a single-segment protocol URL", () => {
		const source = parseGitUrl("git://git.example.com/repo.git#v1.0.0");
		expect(source).toMatchObject({ type: "git", host: "git.example.com", path: "repo" });
		expect(source?.repo).toEndWith("#v1.0.0");
	});

	test.each([
		"github.com/user/repo", // unprefixed host/path shorthand
		"git:git.example.com/repo", // host/path shorthand still needs user/repo
		"git.example.com/repo.git",
		"https://github.com/user", // known hosts need owner/repo
		"https://gitlab.com/group.git",
		"git://git.example.com/",
		"plugins.v2/my-plugin", // local paths containing dots
		"vendor/github.enterprise/tools",
		"github:user",
		"github:",
		"notahost:user/repo",
	])("rejects %p", input => {
		expect(parseGitUrl(input)).toBeNull();
	});
});

describe("isGitSpec", () => {
	test.each([
		["github:user/repo", true],
		["my-plugin", false],
		["@scope/pkg", false],
		["@scope/pkg@1.2.3", false],
		["git://git.example.com/repo.git", true],
	])("%p → %p", (spec, expected) => {
		expect(isGitSpec(spec)).toBe(expected);
	});
});
