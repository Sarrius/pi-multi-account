import assert from "node:assert/strict";

// Only a managed direct Codex synthesis requires the SSE receipts. Keep
// the other test transports untouched. No real HTTP, keys or model calls.
export async function summaryTransport(model: any, opts: any, payload: any,
	access: string, account: string, text: string, error?: string, truncated = false) {
	if (model.baseUrl !== "https://chatgpt.com/backend-api" || !opts.onProviderStreamEvent) return false;
	assert.equal(process.env.PI_OFFLINE, "1");
	assert.equal(opts.transport, "sse");
	assert.equal(payload.model, model.id);
	assert.ok(payload.max_output_tokens > 0);
	const url = model.baseUrl + "/codex/responses";
	const status = error ? Number(error.match(/^(400|403|429)/)?.[1] ?? 504) : 200;
	const previous = globalThis.fetch;
	let calls = 0;
	try {
		globalThis.fetch = async (target, init) => {
			assert.equal(target, url); assert.equal(init?.method, "POST"); assert.equal(init?.redirect, "error");
			assert.equal(++calls, 1);
			return new Response(error ?? null, { status });
		};
		const res = await opts.fetch(url, { method: "POST", body: JSON.stringify(payload),
			headers: { authorization: "Bearer " + access, "chatgpt-account-id": account } });
		assert.equal(calls, 1); assert.equal(res.status, status);
		await opts.onResponse?.({ status, headers: {} }, model);
	} finally { globalThis.fetch = previous; }
	if (!error) {
		const item = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] };
		await opts.onProviderStreamEvent({ type: "response.output_item.done", output_index: 0, item }, model);
		await opts.onProviderStreamEvent({ type: truncated ? "response.incomplete" : "response.completed",
			response: { id: "fixture", model: model.id, status: truncated ? "incomplete" : "completed", output: [item] } }, model);
	}
	return true;
}
