import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { childFacingAuthEntryForSlot } from "../slot-proxy-auth.ts";

// Keep the running host's ModelRegistry, native OAuth exchange, file storage and
// HTTP loopback. Only the external OAuth and Messages responses are fixtures.
for (const published of [true, false]) test(`issue 132: fresh Pi refreshes a numbered Anthropic sidecar (already published=${published})`, async () => {
	const reservation = createServer();
	await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
	const port = (reservation.address() as { port: number }).port;
	await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
	const root = mkdtempSync(join(tmpdir(), "ma-proxy-refresh-"));
	const cli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
	const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
	const slot = "anthropic-account-2";
	const base = { type: "oauth", access: "synthetic-base", refresh: "synthetic-base-refresh", expires: 4102444800000 };
	try {
		const expired = { type: "oauth", access: "sk-ant-oat01-stale", refresh: "synthetic-slot-refresh", expires: Date.now() - 60_000 };
		writeFileSync(join(root, "auth.json"), JSON.stringify({ anthropic: base, [slot]: published ? childFacingAuthEntryForSlot(slot) : expired }));
		if (published) writeFileSync(join(root, "pi-multi-account-proxy-oauth.json"), JSON.stringify({ [slot]: expired }), { mode: 0o600 });
		writeFileSync(join(root, "provider-failover.json"), JSON.stringify({ childProxy: true, autoContinue: false,
			includeCursor: false, showUsage: false, autoDiscoverModels: false, fallbacks: [] }));
		writeFileSync(join(root, "settings.json"), JSON.stringify({ packages: [], enableInstallTelemetry: false, retry: { enabled: false } }));
		// CLI setup can install a new global fetch. Enforce the TCP boundary before
		// startup and install the response fixture as an explicit extension after it.
		writeFileSync(join(root, "loopback.mjs"), `
import { Socket } from "node:net";
import { appendFileSync } from "node:fs";
const connect = Socket.prototype.connect;
Socket.prototype.connect = function(...args) {
	const options = Array.isArray(args[0]) ? args[0][0] : args[0];
	if (options?.host !== "127.0.0.1" || Number(options.port) !== ${port}) throw new Error("fixture blocks external sockets");
	appendFileSync("events", "loopback\\n");
	return connect.apply(this, args);
};`);
		writeFileSync(join(root, "transport.mjs"), `
import { appendFileSync, readFileSync } from "node:fs";
export default function() {
const event = value => appendFileSync("events", value + "\\n");
const original = globalThis.fetch;
globalThis.fetch = async (input, options) => {
	const url = new URL(input.url ?? input);
	if (url.origin === "http://127.0.0.1:${port}" && url.pathname.startsWith("/${slot}/")) {
		return original(input, options);
	}
	if (url.pathname.endsWith("/oauth/token")) {
		event(String(options.body).includes("synthetic-slot-refresh") ? "refresh" : "wrong-slot");
		return Response.json({ access_token: "sk-ant-oat01-fresh", refresh_token: "synthetic-next", expires_in: 3600 });
	}
	if (url.origin !== "https://api.anthropic.com" || url.pathname !== "/v1/messages") {
		event("unexpected"); throw new Error("fixture blocks external network");
	}
	const auth = JSON.parse(readFileSync("auth.json"));
	const hidden = JSON.parse(readFileSync("pi-multi-account-proxy-oauth.json"))["${slot}"];
	if (auth["${slot}"].type !== "api_key" || hidden?.refresh !== "synthetic-next" || hidden.expires <= Date.now()) event("not-persisted");
	const authorization = new Headers(options.headers).get("authorization");
	if (authorization !== "Bearer sk-ant-oat01-fresh") {
		event(authorization === "Bearer " + auth["${slot}"].key ? "placeholder" : authorization === "Bearer sk-ant-oat01-stale" ? "stale" : "wrong-key");
		return Response.json({ error: { message: "OAuth access token is invalid." } }, { status: 401 });
	}
	event("fresh");
	const events = [
		{ type: "message_start", message: { id: "fixture", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "REFRESH_OK" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(e => "event: " + e.type + "\\ndata: " + JSON.stringify(e) + "\\n\\n").join(""),
		{ headers: { "content-type": "text/event-stream" } });
};
}`);
		const result = spawnSync(process.execPath, ["--import", "./loopback.mjs", cli, "-p", "--no-session", "--no-extensions", "-e", "./transport.mjs", "-e", extension,
			"--no-skills", "--no-prompt-templates", "--no-context-files", "--no-tools", "--model", `${slot}/claude-sonnet-4-6`, "Reply REFRESH_OK"], {
			cwd: root, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", env: {
				PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: root, PI_MULTI_ACCOUNT_SLOT_PROXY_PORT: String(port),
				PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", NO_COLOR: "1",
			},
		});
		assert.ifError(result.error);
		const events = existsSync(join(root, "events")) ? readFileSync(join(root, "events"), "utf8").trim().split("\n") : [];
		assert.deepEqual(events, ["loopback", "refresh", "fresh"], result.stderr);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /REFRESH_OK/);
		assert.deepEqual(JSON.parse(readFileSync(join(root, "auth.json"), "utf8")).anthropic, base);
	} finally { rmSync(root, { recursive: true, force: true }); }
});
