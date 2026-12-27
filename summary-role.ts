import { delayType, validDelay } from './recovery-guard.ts';

/** Exact consent. Missing = legacy; malformed is NOT permission to use the ring. */
export interface SummaryRole {
	provider: string; model: string; allowContext: true; fallback: 'stop' | 'foreground';
}
export function parseSummaryRole(value: unknown): SummaryRole | null | undefined {
	if (value === undefined) return;
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const r = value as Record<string, unknown>;
	const valid = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,191}$/.test(s);
	if (Object.keys(r).length !== 4 || !valid(r.provider) || r.provider.includes('/') || !valid(r.model) ||
		r.allowContext !== true || (r.fallback !== 'stop' && r.fallback !== 'foreground')) return null;
	return Object.freeze({provider:r.provider, model:r.model, allowContext:true, fallback:r.fallback});
}

// A branch-local veto, never authorization, a transcript or a checkpoint.
// A semantic commit settles the branch. A definitive refusal can only
// settle its immediately preceding attempt, never an older unknown result.
export const attemptType = 'multi-account:summary-attempt:v1';
export const refusedType = 'multi-account:summary-refused:v1';
export const flightType = 'multi-account:summary-flight:v1';
export function openAttempt(branch: readonly {type:string; id?:string; parentId?:string|null; customType?:string; details?:unknown; data?:unknown}[], semanticKey: string, includeFlight = true) {
	for (let i = branch.length - 1; i >= 0; --i) {
		const e = branch[i];
		if (e.type === 'compaction' && (e.details as Record<string, unknown>)?.[semanticKey]) return;
		const flight = includeFlight && e.customType === flightType;
		if (e.type !== 'custom' || (!flight && e.customType !== attemptType)) continue;
		if (typeof e.id !== 'string' || !e.id) throw new Error('recovery:unknown_summary_attempt');
		const next = branch[i + 1];
		if (next?.type !== 'custom' || next.parentId !== e.id || typeof next.id !== 'string' || !next.id || next.id === e.id) return e.id;
		// Only the immediately preceding ordinary dispatch can be paired
		// with a delay for that route. Never clear an older ambiguous attempt.
		if (flight && next.customType === delayType && validDelay(next.data) && e.data && typeof e.data === 'object' &&
			Object.keys(e.data).length === 1 && (e.data as {route:unknown}).route === next.data.route) continue;
		if (next.customType === refusedType && next.data && typeof next.data === 'object' &&
			Object.keys(next.data).length === 1 && Object.hasOwn(next.data, 'attempt') &&
			(next.data as {attempt:unknown}).attempt === e.id) continue;
		return e.id;
	}
}

// Intersect with already-authorized routes. The foreground model is never selected
// through the rotation unless explicitly named, or permitted as the sole fallback.
export function roleRoutes<T extends {provider:string; id:string}>(role: SummaryRole, candidates: T[], foreground?: T): T[] {
	const matches = (m:T) => role.provider === m.provider && role.model === m.id;
	if (foreground && matches(foreground)) return [foreground];
	const target = candidates.find(matches);
	return [...(target ? [target] : []), ...(foreground && role.fallback === 'foreground' ? [foreground] : [])];
}

// A single preferred account identity is not enough: one slot may carry a
// membership ID, a second only a stored workspace, a third only the token claim.
// Collapse overlapping local evidence transitively, without changing rotation.
// Weak links (e.g. a credential fingerprint) can merge but never create pools.
export function linkedPools(rows: {provider: string; identity?: string; links: string[]}[]) {
	const parents = new Map<string, string>();
	function root(id: string) {
		let current = id;
		while (parents.has(current)) current = parents.get(current)!;
		if (current !== id) parents.set(id, current);
		return current;
	}
	for (const {identity, links} of rows) {
		if (!identity) continue;
		const pool = root(identity);
		for (const link of links) {
			const alias = root(link);
			if (alias !== pool) parents.set(alias, pool);
		}
	}
	// An unidentifiable slot sharing the token of a known slot cannot be
	// ignored. Its availability cannot be attributed: quarantine that group.
	const uncertain = new Set(rows.filter(row => !row.identity).flatMap(row => row.links.map(root)));
	const pools = new Map<string, string>();
	for (const {provider, identity} of rows) if (identity && !uncertain.has(root(identity))) pools.set(provider, root(identity));
	return pools;
}

// A conservative advisory upper bound. Identities stay in this process. A stale
// or refused alias must not be overruled by another spelling of the same pool.
export function sparePools(foreground: string | undefined, rows: {pool?:string; asOf?:number; ready:boolean}[], now: number, busy: boolean) {
	const groups = new Map<string,number>();
	if (foreground && !busy) for (const {pool,asOf,ready} of rows) {
		if (!pool || pool === foreground) continue;
		const fresh = Number.isSafeInteger(asOf) && asOf! <= now && now-asOf! <= 5000;
		groups.set(pool, Math.min(groups.get(pool) ?? now, ready && fresh ? asOf! : -1));
	}
	const stamps = [...groups.values()].filter(t => t>=0);
	return {free: Math.min(stamps.length,16), asOf: Math.min(now,...stamps), busy};
}
