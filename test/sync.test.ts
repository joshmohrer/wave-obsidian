import { test } from "node:test";
import assert from "node:assert/strict";
import { WaveClient, type HttpResponse, type HttpTransport } from "../src/api";
import { DEFAULT_SETTINGS, DEFAULT_STATE, type SyncState, type WaveSettings } from "../src/settings";
import { SyncEngine, waveIdOf, type VaultIO } from "../src/sync";
import { hashText, normaliseForHash } from "../src/markdown";
import type { SessionDetail, SessionListItem, Transcript, WaveFolder } from "../src/types";

class MemoryVault implements VaultIO {
	files = new Map<string, string>();
	folders = new Set<string>();
	trashed: string[] = [];
	times = new Map<string, { ctime?: number; mtime?: number }>();
	async exists(path: string) {
		return this.files.has(path) || this.folders.has(path);
	}
	async read(path: string) {
		const v = this.files.get(path);
		if (v === undefined) throw new Error(`missing ${path}`);
		return v;
	}
	async create(path: string, content: string, times?: { ctime?: number; mtime?: number }) {
		if (this.files.has(path)) throw new Error(`exists ${path}`);
		this.files.set(path, content);
		if (times) this.times.set(path, times);
	}
	async modify(path: string, content: string, times?: { ctime?: number; mtime?: number }) {
		if (!this.files.has(path)) throw new Error(`missing ${path}`);
		this.files.set(path, content);
		if (times) this.times.set(path, times);
	}
	async rename(from: string, to: string) {
		const v = this.files.get(from);
		if (v === undefined) throw new Error(`missing ${from}`);
		this.files.delete(from);
		this.files.set(to, v);
	}
	async trash(path: string) {
		this.files.delete(path);
		this.trashed.push(path);
	}
	async ensureFolder(path: string) {
		if (path) this.folders.add(path);
	}
}

interface FakeWave {
	sessions: SessionDetail[];
	transcripts: Record<string, Transcript>;
	folders: WaveFolder[];
	requests: string[];
	rateRemaining: number;
	bulk: boolean;
}

function fakeTransport(wave: FakeWave): HttpTransport {
	const json = (status: number, body: unknown): HttpResponse => ({
		status,
		headers: { "x-ratelimit-remaining": String(wave.rateRemaining), "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60) },
		text: JSON.stringify(body),
	});
	return async (req) => {
		const url = new URL(req.url);
		wave.requests.push(`${req.method} ${url.pathname}${url.search}`);
		const sorted = [...wave.sessions].sort((a, b) => (b.timestamp ?? "").localeCompare(a.timestamp ?? ""));
		if (url.pathname === "/v1/account") return json(200, { user_id: "u1", email: "demo@wave.co", subscription_active: true, session_count: wave.sessions.length });
		if (url.pathname === "/v1/folders") return json(200, { folders: wave.folders });
		if (url.pathname === "/v1/sessions") {
			const limit = Number(url.searchParams.get("limit") ?? 20);
			const cursor = url.searchParams.get("cursor");
			const since = url.searchParams.get("since");
			const filtered = sorted.filter((s) => (!cursor || (s.timestamp ?? "") < cursor) && (!since || (s.timestamp ?? "") > since));
			const page = filtered.slice(0, limit);
			const hasMore = filtered.length > limit;
			const items: SessionListItem[] = page.map(({ id, title, timestamp, duration_seconds, type, platform }) => ({ id, title, timestamp, duration_seconds, type, platform }));
			return json(200, { sessions: items, next_cursor: hasMore ? page[page.length - 1].timestamp : null, has_more: hasMore });
		}
		if (url.pathname === "/v1/sessions/bulk" && req.method === "POST") {
			if (!wave.bulk) return json(500, { error: { code: "internal_error", message: "no bulk here" } });
			const body = JSON.parse(req.body ?? "{}") as { session_ids: string[]; include_transcript?: boolean; include_segments?: boolean };
			const rows = [];
			const errors = [];
			for (const id of body.session_ids) {
				const s = wave.sessions.find((x) => x.id === id);
				if (!s) {
					errors.push({ id, error: "not_found" });
					continue;
				}
				const t = wave.transcripts[id];
				rows.push({ ...s, transcript: body.include_transcript ? t?.transcript ?? null : undefined, segments: body.include_segments ? t?.segments : undefined });
			}
			return json(200, { sessions: rows, errors });
		}
		const m = url.pathname.match(/^\/v1\/sessions\/([^/]+)(\/transcript)?$/);
		if (m) {
			const id = decodeURIComponent(m[1]);
			const s = wave.sessions.find((x) => x.id === id);
			if (!s) return json(404, { error: { code: "not_found", message: "Session not found" } });
			if (m[2]) {
				const t = wave.transcripts[id];
				return t ? json(200, t) : json(404, { error: { code: "not_found", message: "No transcript" } });
			}
			return json(200, s);
		}
		return json(500, { error: { code: "internal_error", message: "unhandled" } });
	};
}

function makeSession(n: number, extra: Partial<SessionDetail> = {}): SessionDetail {
	return {
		id: `s${n}`,
		title: `Session ${n}`,
		timestamp: new Date(Date.UTC(2026, 9, 1 + n, 12, 0, 0)).toISOString(),
		duration_seconds: 600 + n,
		type: "meeting",
		platform: null,
		language: "en",
		summary: `Summary ${n}`,
		notes: null,
		tags: [],
		favorite: false,
		folder_ids: [],
		action_items: [],
		processing_status: "completed",
		...extra,
	};
}

function harness(opts: { sessions?: SessionDetail[]; settings?: Partial<WaveSettings>; state?: Partial<SyncState>; folders?: WaveFolder[]; bulk?: boolean } = {}) {
	const wave: FakeWave = {
		sessions: opts.sessions ?? [makeSession(1), makeSession(2), makeSession(3)],
		transcripts: {},
		folders: opts.folders ?? [],
		requests: [],
		rateRemaining: 50,
		bulk: opts.bulk ?? true,
	};
	for (const s of wave.sessions) wave.transcripts[s.id] = { id: s.id, transcript: `Alex: hello from ${s.id}` };
	const settings: WaveSettings = { ...DEFAULT_SETTINGS, token: "wave_api_test", fileNameStyle: "date-title", ...(opts.settings ?? {}) };
	const state: SyncState = { ...DEFAULT_STATE, notes: {}, deleted: {}, forgotten: {}, ...(opts.state ?? {}) };
	const vault = new MemoryVault();
	let saves = 0;
	const client = new WaveClient(() => settings.token, fakeTransport(wave));
	const engine = new SyncEngine({
		client,
		io: vault,
		settings: () => settings,
		state,
		save: async () => {
			saves += 1;
		},
		sleep: async () => {},
		now: () => Date.parse("2026-10-28T12:00:00Z"),
	});
	return { wave, settings, state, vault, engine, saves: () => saves };
}

test("first sync creates one note per recording, newest first, and remembers them", async () => {
	const h = harness();
	const result = await h.engine.run("manual");
	assert.equal(result?.created, 3);
	assert.equal(h.state.backfillDone, true);
	assert.equal(h.state.newestSeen, h.wave.sessions[2].timestamp);
	assert.deepEqual([...h.vault.files.keys()].sort(), ["Wave/2026-10-02 Session 1.md", "Wave/2026-10-03 Session 2.md", "Wave/2026-10-04 Session 3.md"]);
	assert.match(h.vault.files.get("Wave/2026-10-04 Session 3.md") ?? "", /Summary 3/);
	assert.match(h.vault.files.get("Wave/2026-10-04 Session 3.md") ?? "", /hello from s3/);
	assert.equal(Object.keys(h.state.notes).length, 3);
});

test("first sync reads a whole page of recordings in one bulk request", async () => {
	const h = harness({ sessions: Array.from({ length: 7 }, (_, i) => makeSession(i + 1)) });
	await h.engine.run("manual");
	assert.equal(h.vault.files.size, 7);
	const bulk = h.wave.requests.filter((r) => r.startsWith("POST /v1/sessions/bulk"));
	const single = h.wave.requests.filter((r) => /^GET \/v1\/sessions\/s\d/.test(r));
	assert.equal(bulk.length, 1);
	assert.equal(single.length, 0);
	assert.match(h.vault.files.get("Wave/2026-10-08 Session 7.md") ?? "", /hello from s7/);
});

test("without bulk support the engine falls back to one request per recording", async () => {
	const h = harness({ bulk: false });
	const result = await h.engine.run("manual");
	assert.equal(result?.created, 3);
	assert.equal(h.wave.requests.filter((r) => r === "GET /v1/sessions/s1").length, 1);
	assert.match(h.vault.files.get("Wave/2026-10-02 Session 1.md") ?? "", /hello from s1/);
});

test("second sync is cheap and changes nothing", async () => {
	const h = harness();
	await h.engine.run("manual");
	h.wave.requests.length = 0;
	const result = await h.engine.run("interval");
	assert.equal(result?.created, 0);
	assert.equal(result?.updated, 0);
	// one folders call, one list call, no per-session reads
	assert.deepEqual(h.wave.requests, ["GET /v1/folders", "GET /v1/sessions?limit=100"]);
});

test("new recordings and renamed recordings are picked up", async () => {
	const h = harness();
	await h.engine.run("manual");
	h.wave.sessions.push(makeSession(9));
	h.wave.transcripts.s9 = { id: "s9", transcript: "new one" };
	h.wave.sessions[0].title = "Session 1 renamed";
	const result = await h.engine.run("interval");
	assert.equal(result?.created, 1);
	assert.equal(result?.updated, 1);
	assert.ok(h.vault.files.has("Wave/2026-10-10 Session 9.md"));
	assert.ok(h.vault.files.has("Wave/2026-10-02 Session 1 renamed.md"));
	assert.ok(!h.vault.files.has("Wave/2026-10-02 Session 1.md"));
	assert.equal(h.state.notes.s1.path, "Wave/2026-10-02 Session 1 renamed.md");
});

test("a note the user edited is never overwritten, but keeps following metadata", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-02 Session 1.md";
	h.vault.files.set(path, `${h.vault.files.get(path)}\nMy own thoughts.\n`);
	h.wave.sessions[0].summary = "Summary 1 regenerated";
	h.wave.sessions[0].duration_seconds = 999; // changes list metadata so the engine looks again
	const result = await h.engine.run("interval");
	assert.equal(result?.keptEdits, 1);
	assert.match(h.vault.files.get(path) ?? "", /My own thoughts/);
	assert.doesNotMatch(h.vault.files.get(path) ?? "", /regenerated/);
	assert.equal(h.state.notes.s1.durationSeconds, 999);
});

test("a note the user deleted stays deleted", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	h.vault.files.delete(path);
	h.engine.noteDeleted(path, false);
	assert.equal(h.state.deleted.s2, true);
	await h.engine.run("interval");
	assert.ok(!h.vault.files.has(path));
	h.wave.sessions[1].title = "Session 2 renamed";
	await h.engine.run("interval");
	assert.ok(!h.vault.files.has(path));
	assert.ok(!h.vault.files.has("Wave/2026-10-03 Session 2 renamed.md"));
});

test("a note the user moved is updated in place and never moved back", async () => {
	const h = harness();
	await h.engine.run("manual");
	const from = "Wave/2026-10-03 Session 2.md";
	const to = "Archive/Session two.md";
	await h.vault.rename(from, to);
	h.engine.noteRenamed(from, to, false);
	h.wave.sessions[1].title = "Session 2 renamed";
	const result = await h.engine.run("interval");
	assert.equal(result?.updated, 1);
	assert.ok(h.vault.files.has(to));
	assert.match(h.vault.files.get(to) ?? "", /title: "Session 2 renamed"/);
	assert.ok(!h.vault.files.has("Wave/2026-10-03 Session 2 renamed.md"));
});

test("renaming a folder in the vault keeps tracking every note inside it", async () => {
	const h = harness();
	await h.engine.run("manual");
	for (const [p, v] of [...h.vault.files]) {
		h.vault.files.delete(p);
		h.vault.files.set(p.replace(/^Wave\//, "Meetings/"), v);
	}
	h.engine.noteRenamed("Wave", "Meetings", true);
	assert.equal(h.state.notes.s1.path, "Meetings/2026-10-02 Session 1.md");
	const result = await h.engine.run("interval");
	assert.equal(result?.created, 0);
});

test("Wave folders become subfolders and follow the recording", async () => {
	const h = harness({
		folders: [{ id: "f-hiring", name: "Hiring", pinned: true }, { id: "f-product", name: "Product/Design" }],
		sessions: [makeSession(1, { folder_ids: ["f-product"] }), makeSession(2, { folder_ids: ["f-product", "f-hiring"] }), makeSession(3)],
	});
	await h.engine.run("manual");
	assert.ok(h.vault.files.has("Wave/Product Design/2026-10-02 Session 1.md"));
	assert.ok(h.vault.files.has("Wave/Hiring/2026-10-03 Session 2.md"));
	assert.ok(h.vault.files.has("Wave/2026-10-04 Session 3.md"));
	// Moved to another folder in Wave → the note follows (list metadata unchanged, so trigger a rebuild)
	h.wave.sessions[0].folder_ids = ["f-hiring"];
	h.engine.scheduleRebuild();
	await h.engine.run("rebuild");
	assert.ok(h.vault.files.has("Wave/Hiring/2026-10-02 Session 1.md"));
	assert.ok(!h.vault.files.has("Wave/Product Design/2026-10-02 Session 1.md"));
});

test("Wave sub-folders become nested vault folders with the path in the folder property", async () => {
	const h = harness({
		folders: [
			{ id: "f-clients", name: "Clients", parent_id: null, path: ["Clients"] },
			{ id: "f-acme", name: "Acme: East", parent_id: "f-clients", path: ["Clients", "Acme: East"] },
			{ id: "f-ops", name: "Ops", parent_id: "f-clients" }, // no path: derived from parent_id
		],
		sessions: [
			makeSession(1, { folder_ids: ["f-clients", "f-acme"] }),
			makeSession(2, { folder_ids: ["f-ops"] }),
			makeSession(3, { folder_ids: ["f-clients"] }),
		],
	});
	await h.engine.run("manual");
	assert.ok(h.vault.files.has("Wave/Clients/Acme∶ East/2026-10-02 Session 1.md"));
	assert.ok(h.vault.files.has("Wave/Clients/Ops/2026-10-03 Session 2.md"));
	assert.ok(h.vault.files.has("Wave/Clients/2026-10-04 Session 3.md"));
	assert.match(h.vault.files.get("Wave/Clients/Acme∶ East/2026-10-02 Session 1.md") ?? "", /\nfolder: "Clients\/Acme: East"\n/);
	assert.match(h.vault.files.get("Wave/Clients/2026-10-04 Session 3.md") ?? "", /\nfolder: "Clients"\n/);
	assert.ok(h.vault.folders.has("Wave/Clients/Ops"));
});

test("notes follow when a Wave folder is nested, renamed or moved back to the top level", async () => {
	const h = harness({
		folders: [{ id: "f-clients", name: "Clients" }, { id: "f-acme", name: "Acme" }],
		sessions: [makeSession(1, { folder_ids: ["f-acme"] }), makeSession(2, { folder_ids: ["f-acme"] }), makeSession(3, { folder_ids: ["f-acme"] })],
	});
	await h.engine.run("manual");
	assert.ok(h.vault.files.has("Wave/Acme/2026-10-02 Session 1.md"));
	// The user moves one note and deletes another; neither may be touched again.
	await h.vault.rename("Wave/Acme/2026-10-03 Session 2.md", "Mine/Session 2.md");
	h.engine.noteRenamed("Wave/Acme/2026-10-03 Session 2.md", "Mine/Session 2.md", false);
	h.vault.files.delete("Wave/Acme/2026-10-04 Session 3.md");
	h.engine.noteDeleted("Wave/Acme/2026-10-04 Session 3.md", false);

	// Nest Acme under Clients in Wave; the next full read moves the note.
	h.wave.folders = [{ id: "f-clients", name: "Clients", parent_id: null, path: ["Clients"] }, { id: "f-acme", name: "Acme", parent_id: "f-clients", path: ["Clients", "Acme"] }];
	h.state.lastDeepRefreshAt = 0;
	await h.engine.run("interval");
	const nested = "Wave/Clients/Acme/2026-10-02 Session 1.md";
	assert.ok(h.vault.files.has(nested));
	assert.ok(!h.vault.files.has("Wave/Acme/2026-10-02 Session 1.md"));
	assert.equal(h.state.notes.s1.path, nested);
	assert.match(h.vault.files.get(nested) ?? "", /\nfolder: "Clients\/Acme"\n/);
	assert.ok(h.vault.files.has("Mine/Session 2.md"));
	assert.equal(h.state.notes.s2.path, "Mine/Session 2.md");
	assert.ok(![...h.vault.files.keys()].some((p) => p.includes("Session 2") && p.startsWith("Wave/")));
	assert.ok(![...h.vault.files.keys()].some((p) => p.includes("Session 3")));

	// Rename the parent, then move Acme back to the top level.
	h.wave.folders = [{ id: "f-clients", name: "Customers", parent_id: null }, { id: "f-acme", name: "Acme", parent_id: "f-clients" }];
	h.state.lastDeepRefreshAt = 0;
	await h.engine.run("interval");
	assert.ok(h.vault.files.has("Wave/Customers/Acme/2026-10-02 Session 1.md"));
	h.wave.folders = [{ id: "f-clients", name: "Customers", parent_id: null }, { id: "f-acme", name: "Acme", parent_id: null }];
	h.state.lastDeepRefreshAt = 0;
	await h.engine.run("interval");
	assert.ok(h.vault.files.has("Wave/Acme/2026-10-02 Session 1.md"));
	assert.equal([...h.vault.files.keys()].filter((p) => p.includes("Session 1")).length, 1);
	assert.match(h.vault.files.get("Wave/Acme/2026-10-02 Session 1.md") ?? "", /\nfolder: "Acme"\n/);
});

test("a nested note that collides with an existing file gets a unique name", async () => {
	const h = harness({
		folders: [{ id: "f-c", name: "Clients" }, { id: "f-a", name: "Acme", parent_id: "f-c" }],
		sessions: [makeSession(1, { folder_ids: ["f-a"] })],
	});
	h.vault.files.set("Wave/Clients/Acme/2026-10-02 Session 1.md", "someone else's note");
	await h.engine.run("manual");
	assert.equal(h.vault.files.get("Wave/Clients/Acme/2026-10-02 Session 1.md"), "someone else's note");
	assert.ok([...h.vault.files.keys()].some((p) => p.startsWith("Wave/Clients/Acme/2026-10-02 Session 1 (") && p.endsWith(".md")));
});

test("without parent_id or path, folders mirror exactly as before", async () => {
	const h = harness({
		folders: [{ id: "f-c", name: "Clients" }, { id: "f-a", name: "Acme" }],
		sessions: [makeSession(1, { folder_ids: ["f-c", "f-a"] })],
	});
	await h.engine.run("manual");
	// Neither is a sub-folder, so the usual pick (name order) applies and the path is one level.
	assert.ok(h.vault.files.has("Wave/Acme/2026-10-02 Session 1.md"));
	assert.match(h.vault.files.get("Wave/Acme/2026-10-02 Session 1.md") ?? "", /\nfolder: "Acme"\n/);
});

test("a recording deleted in Wave is confirmed before anything happens", async () => {
	const h = harness({ settings: { onWaveDelete: "trash" } });
	await h.engine.run("manual");
	h.wave.sessions.splice(1, 1); // s2 gone
	const result = await h.engine.run("interval");
	assert.equal(result?.removed, 1);
	assert.deepEqual(h.vault.trashed, ["Wave/2026-10-03 Session 2.md"]);
	assert.equal(h.state.notes.s2, undefined);
	assert.ok(h.wave.requests.some((r) => r === "GET /v1/sessions/s2"));
});

test("with keep (default) a recording deleted in Wave leaves its note alone", async () => {
	const h = harness();
	await h.engine.run("manual");
	h.wave.sessions.splice(1, 1);
	await h.engine.run("interval");
	assert.ok(h.vault.files.has("Wave/2026-10-03 Session 2.md"));
	assert.deepEqual(h.vault.trashed, []);
	assert.equal(h.state.notes.s2, undefined);
});

test("an edited note is not trashed even when Wave deleted the recording", async () => {
	const h = harness({ settings: { onWaveDelete: "trash" } });
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	h.vault.files.set(path, "edited");
	h.wave.sessions.splice(1, 1);
	await h.engine.run("interval");
	assert.ok(h.vault.files.has(path));
});

test("history range stops the backfill at the cutoff", async () => {
	const sessions = [makeSession(1, { timestamp: "2025-01-01T00:00:00.000Z" }), makeSession(2, { timestamp: "2026-10-20T00:00:00.000Z" })];
	const h = harness({ sessions, settings: { history: "30" } });
	const result = await h.engine.run("manual");
	assert.equal(result?.created, 1);
	assert.equal(h.state.backfillDone, true);
});

test("backfill resumes across passes when aborted", async () => {
	const sessions = Array.from({ length: 7 }, (_, i) => makeSession(i + 1));
	const h = harness({ sessions });
	let created = 0;
	const originalCreate = h.vault.create.bind(h.vault);
	h.vault.create = async (p, c) => {
		await originalCreate(p, c);
		created += 1;
		if (created === 2) h.engine.abort();
	};
	const first = await h.engine.run("manual");
	assert.equal(first?.aborted, true);
	assert.equal(h.state.backfillDone, false);
	const second = await h.engine.run("manual");
	assert.equal(second?.aborted, false);
	assert.equal(h.vault.files.size, 7);
	assert.equal(h.state.backfillDone, true);
});

test("colliding titles get the date, then a counter, instead of overwriting", async () => {
	const h = harness({
		settings: { fileNameStyle: "title" },
		sessions: [
			makeSession(1, { timestamp: "2026-10-05T10:00:00.000Z", title: "Standup" }),
			makeSession(2, { timestamp: "2026-10-05T18:00:00.000Z", title: "Standup" }),
			makeSession(3, { timestamp: "2026-10-12T10:00:00.000Z", title: "Standup" }),
		],
	});
	await h.engine.run("manual");
	// newest first: s3 takes the plain name, the others get their date (two on the same day → counter)
	assert.deepEqual([...h.vault.files.keys()].sort(), ["Wave/Standup (2026-10-05 2).md", "Wave/Standup (2026-10-05).md", "Wave/Standup.md"]);
	assert.equal(h.state.notes.s3.path, "Wave/Standup.md");
});

test("the default file name is the title alone", () => {
	assert.equal(DEFAULT_SETTINGS.fileNameStyle, "title");
});

test("with dated names a same-day collision gets a counter", async () => {
	const h = harness({ sessions: [makeSession(1, { timestamp: "2026-10-05T10:00:00.000Z", title: "Standup" }), makeSession(2, { timestamp: "2026-10-05T18:00:00.000Z", title: "Standup" })] });
	await h.engine.run("manual");
	assert.deepEqual([...h.vault.files.keys()].sort(), ["Wave/2026-10-05 Standup (2).md", "Wave/2026-10-05 Standup.md"]);
});

test("unchanged content is not rewritten", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-02 Session 1.md";
	const stored = h.state.notes.s1.hash;
	assert.equal(hashText(normaliseForHash(h.vault.files.get(path) ?? "")), stored);
	h.engine.scheduleRebuild();
	const result = await h.engine.run("rebuild");
	assert.equal(result?.unchanged, 3);
	assert.equal(result?.updated, 0);
});

test("a note that reappears with its wave_id is adopted, not duplicated", async () => {
	const h = harness();
	await h.engine.run("manual");
	// Renamed in Finder: Obsidian sees a delete and a create.
	const from = "Wave/2026-10-03 Session 2.md";
	const to = "Wave/Session two (mine).md";
	const content = h.vault.files.get(from) ?? "";
	h.vault.files.delete(from);
	h.engine.noteDeleted(from, false);
	assert.equal(h.state.deleted.s2, true);
	h.vault.files.set(to, content);
	assert.equal(h.engine.adoptIfWaveNote(to, content), true);
	assert.equal(h.state.deleted.s2, undefined);
	assert.equal(h.state.notes.s2.path, to);
	h.wave.sessions[1].title = "Session 2 renamed";
	const result = await h.engine.run("interval");
	assert.equal(result?.updated, 1);
	assert.equal(result?.created, 0);
	assert.match(h.vault.files.get(to) ?? "", /Session 2 renamed/);
	assert.equal(h.vault.files.size, 3);
});

test("a note another device already wrote at the target path is adopted", async () => {
	const h = harness();
	await h.engine.run("manual");
	// Fresh plugin state (new device), same vault contents.
	const h2 = harness();
	h2.vault.files = new Map(h.vault.files);
	h2.vault.folders = new Set(h.vault.folders);
	const result = await h2.engine.run("manual");
	assert.equal(result?.created, 0);
	assert.equal(h2.vault.files.size, 3);
	assert.equal(Object.keys(h2.state.notes).length, 3);
});

test("waveIdOf reads only the frontmatter", () => {
	assert.equal(waveIdOf('---\ntitle: "x"\nwave_id: "abc-1"\n---\nbody wave_id: "zzz"\n'), "abc-1");
	assert.equal(waveIdOf("no frontmatter wave_id: \"zzz\""), null);
});

test("an invalid token stops the pass with an unauthorized error", async () => {
	const h = harness();
	h.settings.token = "";
	assert.equal(await h.engine.run("manual"), null);
});

test("a tracked note whose file vanished without a delete event is written again", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	h.vault.files.delete(path); // gone from disk, but Obsidian never reported a delete (other device, Finder, restore…)
	const result = await h.engine.run("interval");
	assert.equal(result?.created, 1);
	assert.ok(h.vault.files.has(path));
	assert.equal(h.state.deleted.s2, undefined);
	assert.equal(h.state.notes.s2?.path, path);
});

test("a missing note is also written again when its recording changed in Wave", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	h.vault.files.delete(path);
	h.wave.sessions[1].title = "Session 2 renamed";
	const result = await h.engine.run("interval");
	assert.equal(result?.created, 1);
	assert.ok(h.vault.files.has("Wave/2026-10-03 Session 2 renamed.md"));
	assert.equal(h.state.deleted.s2, undefined);
});

test("rebuild brings back notes the user removed", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	h.vault.files.delete(path);
	h.engine.noteDeleted(path, false);
	await h.engine.run("interval");
	assert.ok(!h.vault.files.has(path));
	h.engine.scheduleRebuild();
	await h.engine.run("rebuild");
	assert.ok(h.vault.files.has(path));
	assert.deepEqual(h.state.deleted, {});
});

test("history range also keeps old recordings off the newest page after the first sync", async () => {
	const sessions = [makeSession(1, { timestamp: "2025-01-01T00:00:00.000Z" }), makeSession(2, { timestamp: "2026-10-20T00:00:00.000Z" })];
	const h = harness({ sessions, settings: { history: "30" } });
	await h.engine.run("manual");
	const result = await h.engine.run("interval");
	assert.equal(result?.created, 0);
	assert.equal(Object.keys(h.state.notes).length, 1);
	h.wave.sessions.push(makeSession(3, { timestamp: "2026-10-27T00:00:00.000Z" }));
	const next = await h.engine.run("interval");
	assert.equal(next?.created, 1);
});

test("notes carry the recording time as their file created and modified time", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	const recorded = Date.parse(h.wave.sessions[1].timestamp ?? "");
	assert.deepEqual(h.vault.times.get(path), { ctime: recorded, mtime: recorded });
	assert.equal(h.state.notes.s2?.stamped, true);
});

test("a note written by an older version gets the recording time on its next full read", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	h.vault.times.delete(path);
	delete h.state.notes.s2?.stamped;
	h.engine.scheduleRebuild();
	const result = await h.engine.run("rebuild");
	assert.equal(result?.unchanged, 3);
	const recorded = Date.parse(h.wave.sessions[1].timestamp ?? "");
	assert.deepEqual(h.vault.times.get(path), { ctime: recorded, mtime: recorded });
	assert.equal(h.state.notes.s2?.stamped, true);
});

test("an edited note that reappears while the pass is reading keeps its edits", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	const original = h.vault.files.get(path) ?? "";
	h.vault.files.delete(path);
	const edited = original.replace("Summary 2", "Summary 2 with my notes");
	const plainExists = h.vault.exists.bind(h.vault);
	let missed = false;
	h.vault.exists = async (p: string) => {
		const result = await plainExists(p);
		if (p === path && !result && !missed) {
			missed = true; // first look: gone; it comes back edited before the engine writes
			h.vault.files.set(path, edited);
			return false;
		}
		return result;
	};
	const result = await h.engine.run("interval");
	assert.equal(h.vault.files.get(path), edited);
	assert.equal(result?.keptEdits, 1);
	assert.equal(result?.created, 0);
	assert.equal(h.state.notes.s2?.path, path);
});

test("a note deleted in Obsidian while the pass is reading is not written again", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	const plainExists = h.vault.exists.bind(h.vault);
	let done = false;
	h.vault.exists = async (p: string) => {
		if (p === path && !done) {
			done = true; // the user deletes the note inside Obsidian mid-pass
			h.vault.files.delete(path);
			h.engine.noteDeleted(path, false);
			return false;
		}
		return plainExists(p);
	};
	h.wave.sessions[1].title = "Session 2 renamed";
	const result = await h.engine.run("interval");
	assert.equal(result?.created, 0);
	assert.ok(!h.vault.files.has(path));
	assert.ok(!h.vault.files.has("Wave/2026-10-03 Session 2 renamed.md"));
	assert.equal(h.state.deleted.s2, true);
	assert.equal(h.state.notes.s2, undefined);
});

test("a missing note already written at its new name by another device is adopted, not duplicated", async () => {
	const h = harness();
	await h.engine.run("manual");
	const oldPath = "Wave/2026-10-03 Session 2.md";
	const newPath = "Wave/2026-10-03 Session 2 renamed.md";
	const content = h.vault.files.get(oldPath) ?? "";
	h.vault.files.delete(oldPath);
	h.vault.files.set(newPath, content);
	h.wave.sessions[1].title = "Session 2 renamed";
	const result = await h.engine.run("interval");
	assert.equal(result?.created, 0);
	assert.deepEqual([...h.vault.files.keys()].filter((p) => p.includes("Session 2")), [newPath]);
	assert.equal(h.state.notes.s2?.path, newPath);
});

test("stamping older notes writes each file once, never again", async () => {
	const h = harness();
	await h.engine.run("manual");
	for (const record of Object.values(h.state.notes)) delete record.stamped;
	let writes = 0;
	const plainModify = h.vault.modify.bind(h.vault);
	h.vault.modify = async (p: string, c: string, times?: { ctime?: number; mtime?: number }) => {
		writes += 1;
		return plainModify(p, c, times);
	};
	h.engine.scheduleRebuild();
	await h.engine.run("rebuild");
	assert.equal(writes, 3);
	h.engine.scheduleRebuild();
	await h.engine.run("rebuild");
	await h.engine.run("interval");
	assert.equal(writes, 3);
});

test("an edited note adopted through a vault event after going missing keeps its edits", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	const original = h.vault.files.get(path) ?? "";
	h.vault.files.delete(path);
	await h.engine.run("interval"); // nothing comes back yet: the engine wrote it again...
	assert.ok(h.vault.files.has(path));
	// ...but suppose that write had failed: simulate a missing note whose baseline is only remembered
	h.vault.files.delete(path);
	delete h.state.notes.s2;
	h.state.forgotten.s2 = hashText(normaliseForHash(original));
	const edited = original.replace("Summary 2", "Summary 2 with my notes");
	h.vault.files.set("Personal/Edited note.md", edited);
	assert.equal(h.engine.adoptIfWaveNote("Personal/Edited note.md", edited), true); // Obsidian's create event
	assert.equal(h.state.forgotten.s2, undefined);
	const result = await h.engine.run("interval");
	assert.equal(result?.keptEdits, 1);
	assert.equal(h.vault.files.get("Personal/Edited note.md"), edited);
	assert.equal(result?.created, 0);
});

test("a note adopted by a vault event while the pass is fetching is not created a second time", async () => {
	const h = harness({ bulk: false });
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	const content = h.vault.files.get(path) ?? "";
	h.vault.files.delete(path);
	let looks = 0;
	const plainExists = h.vault.exists.bind(h.vault);
	h.vault.exists = async (p: string) => {
		if (p === path && ++looks === 2) {
			// The note is already forgotten and being fetched; the user drops a copy elsewhere and Obsidian reports it.
			h.vault.files.set("Personal/Copy.md", content);
			assert.equal(h.engine.adoptIfWaveNote("Personal/Copy.md", content), true);
		}
		return plainExists(p);
	};
	const result = await h.engine.run("interval");
	assert.equal(result?.created, 0);
	assert.deepEqual([...h.vault.files.keys()].filter((p) => p.includes("Session 2") || p.includes("Copy")), ["Personal/Copy.md"]);
	assert.equal(h.state.notes.s2?.path, "Personal/Copy.md");
});

test("the baseline of a missing note survives a failed pass", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	const original = h.vault.files.get(path) ?? "";
	h.vault.files.delete(path);
	const plainExists = h.vault.exists.bind(h.vault);
	let failed = false;
	h.vault.exists = async (p: string) => {
		if (p === path && !failed) {
			failed = true;
			h.wave.bulk = false;
			h.settings.token = ""; // the fetch that follows fails
			return false;
		}
		return plainExists(p);
	};
	await h.engine.run("interval").catch(() => undefined);
	assert.equal(typeof h.state.forgotten.s2, "string");
	h.settings.token = "wave_api_test";
	h.wave.bulk = true;
	h.vault.exists = plainExists;
	const edited = original.replace("Summary 2", "Summary 2 with my notes");
	h.vault.files.set(path, edited);
	const result = await h.engine.run("interval");
	assert.equal(result?.keptEdits, 1);
	assert.equal(h.vault.files.get(path), edited);
});

test("a tracked note whose twin already sits in the new folder follows the twin instead of making a third file", async () => {
	// Two devices shared one record but used different folders: this device's notes are under
	// "Old", and another device already wrote the same recordings under "Meetings".
	const h = harness({ settings: { baseFolder: "Old" } });
	await h.engine.run("manual");
	assert.equal(h.vault.files.size, 3);
	for (const [path, content] of [...h.vault.files]) h.vault.files.set(path.replace(/^Old\//, "Meetings/"), content);
	assert.equal(h.vault.files.size, 6);

	h.settings.baseFolder = "Meetings";
	h.engine.scheduleRebuild();
	await h.engine.run("rebuild");

	assert.equal(h.vault.files.size, 6, "no third copy, nothing deleted");
	for (const record of Object.values(h.state.notes)) {
		assert.match(record.path, /^Meetings\/2026-10-0\d Session \d\.md$/);
		assert.equal(record.managedPath, record.path);
	}
	// The copies left in "Old" belong to nobody: removing that folder marks nothing as deleted.
	assert.equal(h.engine.noteDeleted("Old", true), false);
	assert.deepEqual(h.state.deleted, {});
	// And the pass after that is quiet.
	const again = await h.engine.run("interval");
	assert.equal(again?.created, 0);
	assert.equal(again?.updated, 0);
});

test("following a twin never writes over edits the user made in it", async () => {
	const h = harness({ settings: { baseFolder: "Old" } });
	await h.engine.run("manual");
	const edited = `${h.vault.files.get("Old/2026-10-03 Session 2.md")}\nMy own notes.\n`;
	h.vault.files.set("Meetings/2026-10-03 Session 2.md", edited);
	h.settings.baseFolder = "Meetings";
	h.wave.sessions[1].summary = "Summary 2, revised";
	h.engine.scheduleRebuild();
	const result = await h.engine.run("rebuild");
	assert.equal(h.state.notes.s2.path, "Meetings/2026-10-03 Session 2.md");
	assert.equal(h.vault.files.get("Meetings/2026-10-03 Session 2.md"), edited);
	assert.equal(result?.keptEdits, 1);
});

test("with no twin in the way, a folder change still moves the note", async () => {
	const h = harness({ settings: { baseFolder: "Old" } });
	await h.engine.run("manual");
	h.settings.baseFolder = "Meetings";
	h.engine.scheduleRebuild();
	await h.engine.run("rebuild");
	assert.equal(h.vault.files.size, 3);
	assert.ok([...h.vault.files.keys()].every((p) => p.startsWith("Meetings/")));
});

test("copyOf spots a second copy of a tracked note and nothing else", async () => {
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	const content = h.vault.files.get(path) ?? "";
	assert.equal(h.engine.copyOf("Meetings (Wave)/Session 2.md", content), path);
	assert.equal(h.engine.copyOf(path, content), null);
	assert.equal(h.engine.copyOf("Notes/plain.md", "# no frontmatter"), null);
	assert.equal(h.engine.copyOf("Notes/other.md", '---\nwave_id: "unknown"\n---\n'), null);
});

test("a note adopted from another device is never written over when the user has edited it", async () => {
	// The Mac wrote the notes; the user added to one; the files reached a second device by sync.
	const h = harness();
	await h.engine.run("manual");
	const path = "Wave/2026-10-03 Session 2.md";
	const edited = `${h.vault.files.get(path)}\nWhat I promised to send.\n`;
	const h2 = harness();
	h2.vault.files = new Map(h.vault.files);
	h2.vault.files.set(path, edited);
	// Seen as it arrives, and again by a pass.
	assert.equal(h2.engine.adoptIfWaveNote(path, edited), true);
	await h2.engine.run("manual");
	h2.wave.sessions[1].summary = "Summary 2, regenerated";
	h2.wave.sessions[1].title = "Session 2 retitled";
	const result = await h2.engine.run("interval");
	assert.equal(h2.vault.files.get(path), edited);
	assert.equal(result?.updated, 0);
	// An unedited adopted note still follows Wave once its content has been seen to match.
	h2.wave.sessions[0].summary = "Summary 1, regenerated";
	h2.wave.sessions[0].duration_seconds = 999;
	const next = await h2.engine.run("interval");
	assert.equal(next?.updated, 1);
	assert.match(h2.vault.files.get("Wave/2026-10-02 Session 1.md") ?? "", /Summary 1, regenerated/);
});

test("a tracked note whose file goes away while a twin remains follows the twin", async () => {
	const h = harness();
	await h.engine.run("manual");
	const changed = h.engine.noteDeleted("Wave", true, (id) => (id === "s2" ? "Archive/Session 2.md" : null));
	assert.equal(changed, true);
	assert.equal(h.state.notes.s2.path, "Archive/Session 2.md");
	assert.equal(h.state.notes.s2.managedPath, "");
	assert.deepEqual(Object.keys(h.state.deleted).sort(), ["s1", "s3"]);
});
