import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { containsPackageSecret } from "../package-secret-scan.ts";

const root = new URL("..", import.meta.url).pathname;
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const packed = JSON.parse(execFileSync(npm, ["pack", "--dry-run", "--json"], {
	cwd: root,
	encoding: "utf8",
	stdio: ["ignore", "pipe", "inherit"],
}));
if (!Array.isArray(packed) || packed.length !== 1 || !Array.isArray(packed[0]?.files)) {
	throw new Error("npm pack did not return one package manifest");
}
const names = packed[0].files.map((file) => file.path);
const forbidden = /(^|\/)(?:test|tests|scripts|\.github|node_modules|evidence|patches)(?:\/|$)|(?:^|\/)(?:auth\.json|.*\.sqlite(?:-wal|-shm)?|.*\.sock|.*\.log|.*\.tgz)$/i;
// No local index builder or standalone summary generator in the runtime.
const leaked = names.filter((name) => forbidden.test(name) || /^recovery-(local|preparation|compaction)\.ts$/.test(name));
if (leaked.length) throw new Error(`Refusing non-public package artifacts: ${leaked.join(", ")}`);
for (const required of ["package.json", "README.md", "CHANGELOG.md", "LICENSE", "SECURITY.md", "index.ts", "openai-chatgpt.ts", "docs/openai-chatgpt-accounts.md", "recovery-source.ts", "recovery-session.ts", "recovery-archive.ts", "recovery-guard.ts", "summary-role.ts", "recovery-semantic.ts", "recovery-window.ts", "recovery-handoff.ts", "recovery-provider.ts", "recovery-tools.ts", "docs/context-recovery.md"]) {
	if (!names.includes(required)) throw new Error(`npm package is missing ${required}`);
}
if (!Number.isSafeInteger(packed[0].unpackedSize) || packed[0].unpackedSize > 2 * 1024 * 1024) {
	throw new Error(`npm package is unexpectedly large: ${packed[0].unpackedSize}`);
}
// `const VERSION` in index.ts is what the runtime reports — startup notices, the
// host_capabilities debug entry, `/multi-account status`. It silently drifted from
// package.json through the 1.14.4 and 1.14.5 releases, so every debug log from those
// versions blamed 1.14.3. publish.yml already pins the git tag to package.json; this
// pins the source constant to it as well, and fails the release instead of shipping a
// build that misreports itself.
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// Pi binds SDK imports to the running host. Shipping another SDK creates split
// catalogs/auth implementations and must never be required by a managed install.
for (const name of ["pi-ai", "pi-agent-core", "pi-coding-agent", "pi-tui"]) {
	if (manifest.dependencies?.[`@earendil-works/${name}`]) {
		throw new Error(`${name} must not be an extension runtime dependency`);
	}
}
const supportedPi = "*"; // Pi supplies host modules; CI independently verifies compatibility.
for (const name of ["pi-ai", "pi-coding-agent"]) {
	if (manifest.peerDependencies?.[`@earendil-works/${name}`] !== supportedPi) {
		throw new Error(`${name} must declare the host-provided wildcard peer range`);
	}
}
const declaredVersion = /^const VERSION = "([^"]+)";$/m.exec(
	readFileSync(join(root, "index.ts"), "utf8"),
)?.[1];
if (!declaredVersion) {
	throw new Error(
		'index.ts no longer declares `const VERSION = "…";` — the release version check cannot run',
	);
}
if (declaredVersion !== manifest.version) {
	throw new Error(
		`VERSION mismatch: index.ts says ${declaredVersion}, package.json says ${manifest.version}`,
	);
}
const personalPatterns = [
	/@gmail\.com/i,
	new RegExp(["vitalij", "simko"].join(""), "i"),
	new RegExp(["jrnl", "drive"].join(""), "i"),
	/\/Users\/(?!example|runner|shared)[A-Za-z]/,
];
for (const name of names) {
	const text = readFileSync(join(root, name), "utf8");
	if (containsPackageSecret(text)) {
		throw new Error(`Potential secret marker in publishable file: ${name}`);
	}
	if (personalPatterns.some((pattern) => pattern.test(text))) {
		throw new Error(`Personal identifier in publishable file: ${name}`);
	}
}
console.log(`package check: pass (${names.length} files, ${packed[0].unpackedSize} bytes unpacked)`);
