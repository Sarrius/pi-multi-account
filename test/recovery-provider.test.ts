import assert from "node:assert/strict";
import test from "node:test";
import { createPayloadStream, PAYLOAD_ADMISSION } from "../provider-payload-stream.ts";
import { recoveryProviderAPI, hasRecoveryAdmission, type RecoveryProviderCoverage } from "../recovery-provider.ts";

const model = { provider: "owned", api: "owned-api", id: "small" };
function fixture() {
	const configs = new Map<string, any>(), native = new Map<string, any>();
	const coverage = new Map<string, RecoveryProviderCoverage>();
	const pi: any = { registerProvider(id: any, config: any) { if (typeof id === "object") native.set(id.id, id); else configs.set(id, config); } };
	const registry = { getRegisteredProviderConfig: (id: string) => configs.get(id), getRegisteredNativeProvider: (id: string) => native.get(id) };
	return { configs, native, coverage, pi, registry };
}

test("owned final admission follows async replacement AND provider shaping; rejected bodies never dispatch", async () => {
	const f = fixture(); let dispatched = 0;
	const transport = { streamSimple: (_m: any, _c: any, options: any) => ({ async result() {
		const body = await options.onPayload({ seed: true }, model); dispatched++; return body;
	} }) };
	const shaped = createPayloadStream(payload => ({ ...payload, providerAdded: "x".repeat(200) }), () => transport);
	const pi = recoveryProviderAPI(f.pi, () => payload => { if (Buffer.byteLength(JSON.stringify(payload)) > 150) throw new Error("admission"); }, f.coverage);
	pi.registerProvider("owned", { api: "owned-api", streamSimple: shaped } as any);
	assert.equal(hasRecoveryAdmission(f.registry, model, f.coverage), true);
	await assert.rejects(f.configs.get("owned").streamSimple(model, {}, { onPayload: async () => ({ replaced: true }) }).result(), /admission/);
	assert.equal(dispatched, 0);
});

test("request-local preparation admission is composed, not overwritten by the foreground guard", async () => {
	const f = fixture(); let sent = 0, local = 0;
	const stream = createPayloadStream(payload => ({ ...payload, shaped: true }), () => ({ streamSimple: (_m, _c, options) => ({ async result() { await options.onPayload({}, model); sent++; } }) }));
	const pi = recoveryProviderAPI(f.pi, () => () => {}, f.coverage);
	pi.registerProvider("owned", { api: "owned-api", streamSimple: stream } as any);
	await assert.rejects(f.configs.get("owned").streamSimple(model, {}, { [PAYLOAD_ADMISSION]: (payload: any) => { assert.equal(payload.shaped, true); local++; throw new Error("local budget"); } }).result(), /local budget/);
	assert.equal(local, 1); assert.equal(sent, 0);
});

test("only a bound request is capped; preserve smaller caller limits and unrelated registry clients", () => {
	const f = fixture();
	const stream = createPayloadStream(payload => payload, () => ({ streamSimple: (_m, _c, options) => options }));
	const pi = recoveryProviderAPI(f.pi, (_model, options) => options.sessionId === "owned"
		? Object.assign(() => {}, { outputRoom: 42000 }) : undefined, f.coverage);
	pi.registerProvider("owned", { api: model.api, streamSimple: stream } as any);
	const send = (options: any) => f.configs.get("owned").streamSimple({ ...model, maxTokens: 128000 }, {}, options);
	assert.equal(send({ sessionId: "owned" }).maxTokens, 42000);
	assert.equal(send({ sessionId: "owned", maxTokens: 8000 }).maxTokens, 8000);
	assert.equal(send({ sessionId: "owned" }).disableContinuation, true);
	assert.equal(send({ sessionId: "other" }).disableContinuation, undefined);
	assert.equal(send({ sessionId: "other" }).maxTokens, undefined);
	assert.equal(send({ maxTokens: 90000 }).maxTokens, 90000);
});

test("catalog updates preserve shaping/API, but foreign API or stream replacements lose coverage", () => {
	const f = fixture(), pi = recoveryProviderAPI(f.pi, () => undefined, f.coverage);
	pi.registerProvider("unknown", { name: "catalog only" } as any);
	assert.equal(f.coverage.has("unknown"), false);
	pi.registerProvider("owned", { api: "owned-api", streamSimple: createPayloadStream(payload => payload, () => ({ streamSimple: () => ({}) })) } as any);
	pi.registerProvider("owned", { models: [] } as any);
	assert.equal(f.configs.get("owned").api, "owned-api");
	assert.equal(hasRecoveryAdmission(f.registry, model, f.coverage), true);
	assert.equal(hasRecoveryAdmission(f.registry, { ...model, api: "foreign-api" }, f.coverage), false);
	f.configs.get("owned").streamSimple = () => ({});
	assert.equal(hasRecoveryAdmission(f.registry, model, f.coverage), false);
});

test("unowned custom adapters are preserved but never advertised as admitted", () => {
	const f = fixture(), pi = recoveryProviderAPI(f.pi, () => undefined, f.coverage);
	const opaque = () => ({});
	pi.registerProvider("owned", { api: "owned-api", streamSimple: opaque } as any);
	assert.equal(f.configs.get("owned").streamSimple, opaque);
	assert.equal(hasRecoveryAdmission(f.registry, model, f.coverage), false);
});

test("native quota timing belongs to the actual error, not the last concurrent result", async () => {
	const f = fixture(), seen: number[] = [];
	const base = { role: "assistant", provider: model.provider, api: model.api, model: model.id, stopReason: "error",
		errorMessage: "You have hit your ChatGPT usage limit.", content: [] };
	const native = { id: model.provider, getModels: () => [model], streamSimple(_m: any, _c: any, opts: any) {
		const message = opts.message;
		return { async result() { return message; }, async *[Symbol.asyncIterator]() {
			yield message.stopReason === "stop" ? { type: "done", message } : { type: "error", reason: message.stopReason, error: message };
		} };
	} };
	const pi = recoveryProviderAPI(f.pi, () => undefined, f.coverage, (_model, opt) => opt.public ? undefined : {
		fetch: globalThis.fetch, check: () => opt.status, retryAt: opt.until,
		note: (until: number, text: string) => { seen.push(until); return text + " [quota recheck: " + until + "]"; },
	});
	(pi.registerProvider as any)(native);
	const send = (message: any, options: any) => f.native.get(model.provider).streamSimple(model, {}, { message, status: 429, until: 77, ...options });
	const pair = async (stream: any, expected: any) => {
		const events = []; for await (const event of stream) events.push(event);
		assert.equal(events.length, 1);
		assert.deepEqual(events[0].error ?? events[0].message, expected);
		assert.deepEqual(await stream.result(), expected);
	};
	const first = send(base, { until: 11 }), second = send(base, { until: 22 });
	await pair(second, { ...base, errorMessage: base.errorMessage + " [quota recheck: 22]" });
	await pair(first, { ...base, errorMessage: base.errorMessage + " [quota recheck: 11]" });
	assert.equal(base.errorMessage, "You have hit your ChatGPT usage limit.");
	const written = seen.length;
	for (const options of [{ public: true }, { status: 402 }, { status: undefined }, { until: undefined }]) await pair(send(base, options), base);
	for (const change of [{ stopReason: "aborted" }, { stopReason: "stop" }, { content: [{}] }, { provider: "other" },
		{ model: "different" }, { api: "elsewhere" }, { role: "user" }]) {
		const msg = { ...base, ...change }; await pair(send(msg, {}), msg);
	}
	assert.equal(seen.length, written);
});

test("native object registration preserves auth and guards both stream methods", async () => {
	const f = fixture(); let sent = 0;
	const native = { id: "owned", auth: { oauth: { sentinel: true } }, getModels: () => [model],
		stream: (_m: any, _c: any, options: any) => ({ async result() { await options.onPayload({ size: 1 }, model); sent++; } }),
		streamSimple: (_m: any, _c: any, options: any) => ({ async result() { await options.onPayload({ size: 1 }, model); sent++; } }) };
	const pi = recoveryProviderAPI(f.pi, () => () => { throw new Error("guarded"); }, f.coverage);
	(pi.registerProvider as any)(native);
	assert.equal(f.native.get("owned").auth, native.auth);
	assert.equal(hasRecoveryAdmission(f.registry, model, f.coverage), true);
	for (const method of ["stream", "streamSimple"]) await assert.rejects(f.native.get("owned")[method](model, {}, {}).result(), /guarded/);
	assert.equal(sent, 0);
	f.native.get("owned").streamSimple = () => ({});
	assert.equal(hasRecoveryAdmission(f.registry, model, f.coverage), false);
});
