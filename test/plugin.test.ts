import assert from "node:assert/strict";
import { test } from "node:test";
import WaveAIPlugin from "../src/main";
import { DEFAULT_SETTINGS, type SyncState, type WaveSettings } from "../src/settings";
import { FakeApp, TFolder, network, notices } from "./support/obsidian";

// The real plugin class, run against test/support/obsidian.ts. Each FakeApp is one device.

const DIR = ".obsidian/plugins/wave-ai";
const DATA = `${DIR}/data.json`;

(globalThis as unknown as { window: unknown }).window = {
	setInterval: () => 1,
	clearInterval: () => {},
	setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
	clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
	open: () => {},
};

interface Recording {
	id: string;
	title: string;
	timestamp: string;
	duration_seconds: number;
}

function recording(n: number): Recording {
	return { id: `s${n}`, title: `Session ${n}`, timestamp: new Date(Date.UTC(2026, 9, 1 + n, 12)).toISOString(), duration_seconds: 600 + n };
}

/** A small Wave account behind the plugin's HTTP calls. */
function wave(recordings: Recording[]): Recording[] {
	const detail = (r: Recording) => ({
		...r,
		type: "meeting",
		platform: null,
		language: "en",
		summary: `Summary of ${r.title}`,
		notes: null,
		tags: [],
		favorite: false,
		folder_ids: [],
		action_items: [],
		processing_status: "completed",
	});
	network.handler = (req) => {
		const url = new URL(req.url);
		const json = (body: unknown) => ({ status: 200, text: JSON.stringify(body) });
		const sorted = [...recordings].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
		if (url.pathname === "/v1/account") return json({ user_id: "u1", email: "demo@wave.co", session_count: recordings.length });
		if (url.pathname === "/v1/folders") return json({ folders: [] });
		if (url.pathname === "/v1/sessions") {
			const cursor = url.searchParams.get("cursor");
			const since = url.searchParams.get("since");
			const list = sorted.filter((r) => (!cursor || r.timestamp < cursor) && (!since || r.timestamp > since));
			return json({ sessions: list.map((r) => ({ ...r, type: "meeting", platform: null })), next_cursor: null, has_more: false });
		}
		if (url.pathname === "/v1/sessions/bulk") {
			const ids = (JSON.parse(req.body ?? "{}") as { session_ids: string[] }).session_ids;
			return json({ sessions: recordings.filter((r) => ids.includes(r.id)).map((r) => ({ ...detail(r), transcript: `Alex: hello from ${r.id}` })), errors: [] });
		}
		const one = url.pathname.match(/^\/v1\/sessions\/([^/]+)(\/transcript)?$/);
		const found = one ? recordings.find((r) => r.id === decodeURIComponent(one[1])) : undefined;
		if (found) return json(one?.[2] ? { id: found.id, transcript: `Alex: hello from ${found.id}` } : detail(found));
		return { status: 404, text: JSON.stringify({ error: { code: "not_found", message: "nope" } }) };
	};
	return recordings;
}

type Device = { app: FakeApp; plugin: WaveAIPlugin };

/** Open Obsidian on a device (again): a new plugin instance over the same vault and local storage. */
async function open(app: FakeApp): Promise<Device> {
	const plugin = new (WaveAIPlugin as unknown as new (app: FakeApp) => WaveAIPlugin)(app);
	await plugin.onload();
	app.layoutReady();
	return { app, plugin };
}

function writeData(app: FakeApp, settings: Partial<WaveSettings>, state?: Partial<SyncState>): void {
	const data = { settings: { ...DEFAULT_SETTINGS, token: "wave_api_test", syncOnStartup: false, ...settings }, ...(state ? { state } : {}) };
	app.vault.raw.set(DATA, { text: JSON.stringify(data), mtime: 0 });
}

function readData(app: FakeApp): { settings: WaveSettings; state?: SyncState; deleted?: Record<string, true> } {
	return JSON.parse(app.vault.raw.get(DATA)?.text ?? "{}");
}

/** What a sync tool does with plugin settings: copy data.json across and tell the running plugin. */
async function carrySettings(from: Device, to: Device): Promise<void> {
	const file = from.app.vault.raw.get(DATA);
	if (!file) return;
	to.app.vault.raw.set(DATA, { ...file });
	await to.plugin.onExternalSettingsChange();
}

/** What a sync tool does with notes: copy over the ones the other device doesn't have. */
async function carryNotes(from: FakeApp, to: FakeApp): Promise<void> {
	for (const [path, content] of from.vault.files) if (!to.vault.files.has(path)) await to.vault.receive(path, content);
}

const paths = (app: FakeApp) => [...app.vault.files.keys()].sort();
const tracked = (d: Device) => Object.values(d.plugin.state.notes).map((n) => n.path).sort();

test("two devices on one vault: a folder change on one reaches the other while it is open, and nothing is written twice", async () => {
	const recordings = wave([recording(1), recording(2), recording(3)]);
	const macApp = new FakeApp();
	writeData(macApp, { baseFolder: "Meetings" });
	const mac = await open(macApp);
	await mac.plugin.sync("manual");
	assert.deepEqual(paths(macApp), ["Meetings/Session 1.md", "Meetings/Session 2.md", "Meetings/Session 3.md"]);
	assert.equal(readData(macApp).state, undefined, "data.json holds settings only");

	// The phone gets the vault and the plugin's settings through the sync tool, then opens.
	const phoneApp = new FakeApp();
	phoneApp.vault.raw.set(DATA, { ...macApp.vault.raw.get(DATA)! });
	await carryNotes(macApp, phoneApp);
	const phone = await open(phoneApp);
	await phone.plugin.sync("manual");
	assert.deepEqual(paths(phoneApp), paths(macApp), "the phone adopts the Mac's notes instead of writing its own");
	assert.deepEqual(tracked(phone), paths(macApp));

	// The folder changes on the Mac while the phone is open.
	mac.plugin.settings.baseFolder = "Notes/Wave";
	await mac.plugin.saveSettings();
	await carrySettings(mac, phone);
	assert.equal(phone.plugin.settings.baseFolder, "Notes/Wave");

	// A new recording: the phone writes it where the Mac would.
	recordings.push(recording(4));
	await phone.plugin.sync("interval");
	assert.ok(phoneApp.vault.files.has("Notes/Wave/Session 4.md"));
	assert.ok(!phoneApp.vault.files.has("Meetings/Session 4.md"));

	// The phone's bookkeeping never went into the file the sync tool carries.
	assert.equal(phoneApp.vault.raw.get(DATA)?.text, macApp.vault.raw.get(DATA)?.text);
	await carrySettings(phone, mac);
	assert.equal(mac.plugin.settings.baseFolder, "Notes/Wave");

	// The Mac receives the phone's note before its own pass and adopts it.
	await carryNotes(phoneApp, macApp);
	await mac.plugin.sync("interval");
	assert.equal(paths(macApp).filter((p) => p.includes("Session 4")).length, 1);
});

test("a device that was closed during the change picks it up before its next pass", async () => {
	const recordings = wave([recording(1)]);
	const app = new FakeApp();
	writeData(app, { baseFolder: "Meetings" });
	const device = await open(app);
	await device.plugin.sync("manual");
	// data.json changes on disk with no notification (the sync tool wrote it mid-start).
	writeData(app, { baseFolder: "Notes/Wave" });
	recordings.push(recording(2));
	await device.plugin.sync("interval");
	assert.ok(app.vault.files.has("Notes/Wave/Session 2.md"));
});

test("upgrading from 1.0.10 with copies in a second folder: notes settle in the set folder and the stray folder can be deleted", async () => {
	wave([recording(1), recording(2), recording(3)]);
	// What the notes look like, from a throwaway device.
	const scratch = new FakeApp();
	writeData(scratch, { baseFolder: "Meetings" });
	const source = await open(scratch);
	await source.plugin.sync("manual");

	// The Mac: its own notes in "Meetings", the phone's copies in "Meetings/Meetings (Wave)", and a
	// data.json last written by the phone, so the shared record points at the phone's copies.
	const macApp = new FakeApp();
	const legacy: Partial<SyncState> = JSON.parse(JSON.stringify(source.plugin.state));
	for (const [path, content] of scratch.vault.files) {
		macApp.vault.files.set(path, content);
		macApp.vault.files.set(path.replace("Meetings/", "Meetings/Meetings (Wave)/"), content);
	}
	for (const note of Object.values(legacy.notes ?? {})) {
		note.path = note.path.replace("Meetings/", "Meetings/Meetings (Wave)/");
		note.managedPath = note.path;
	}
	legacy.deleted = { s99: true };
	writeData(macApp, { baseFolder: "Meetings" }, legacy);

	const mac = await open(macApp);
	await mac.plugin.sync("interval");
	assert.deepEqual(tracked(mac), ["Meetings/Session 1.md", "Meetings/Session 2.md", "Meetings/Session 3.md"]);
	assert.equal(macApp.vault.files.size, 6, "nothing created, nothing removed");
	assert.equal(mac.plugin.state.deleted.s99, true, "notes the user deleted stay deleted");
	assert.ok(macApp.vault.raw.has(`${DIR}/device-${(macApp.loadLocalStorage("wave-ai-device-id") as string)}.json`));

	// The user deletes the stray folder.
	for (const path of paths(macApp)) if (path.startsWith("Meetings/Meetings (Wave)/")) macApp.vault.files.delete(path);
	macApp.vault.emit("delete", new TFolder("Meetings/Meetings (Wave)"));
	assert.deepEqual(Object.keys(mac.plugin.state.deleted), ["s99"]);
	await mac.plugin.sync("interval");
	assert.deepEqual(paths(macApp), ["Meetings/Session 1.md", "Meetings/Session 2.md", "Meetings/Session 3.md"]);

	// A device still on 1.0.10 finds its old record in data.json untouched.
	await mac.plugin.saveSettings();
	assert.equal(readData(macApp).state?.deleted.s99, true);

	// After a restart the Mac reads its own file, not the old shared record.
	const again = await open(macApp);
	assert.deepEqual(tracked(again), tracked(mac));
});

test("sync can be turned off on one device without touching the others", async () => {
	const recordings = wave([recording(1)]);
	const macApp = new FakeApp();
	writeData(macApp, { baseFolder: "Meetings" });
	const mac = await open(macApp);
	await mac.plugin.sync("manual");

	const phoneApp = new FakeApp();
	phoneApp.vault.raw.set(DATA, { ...macApp.vault.raw.get(DATA)! });
	await carryNotes(macApp, phoneApp);
	const phone = await open(phoneApp);
	const before = phoneApp.vault.raw.get(DATA)?.text;
	await phone.plugin.setSyncOnThisDevice(false);
	assert.equal(phoneApp.vault.raw.get(DATA)?.text, before, "the switch is not in the synced settings");
	assert.equal(phone.plugin.statusText(), "Wave: off on this device");

	recordings.push(recording(2));
	await phone.plugin.sync("interval");
	notices.length = 0;
	await phone.plugin.sync("manual");
	assert.equal(phoneApp.vault.files.size, 1, "the phone pulls nothing");
	assert.match(notices[0] ?? "", /off on this device/);

	// Still off after a restart; the Mac is still on and does the pulling.
	const reopened = await open(phoneApp);
	assert.equal(reopened.plugin.syncOnThisDevice, false);
	await carrySettings(phone, mac);
	assert.equal(mac.plugin.syncOnThisDevice, true);
	await mac.plugin.sync("interval");
	assert.ok(macApp.vault.files.has("Meetings/Session 2.md"));
});

test("copies arriving from a device that writes somewhere else raise one notice", async () => {
	wave([recording(1), recording(2), recording(3)]);
	const app = new FakeApp();
	writeData(app, { baseFolder: "Meetings" });
	const mac = await open(app);
	mac.plugin.copyNoticeDelayMs = 0;
	await mac.plugin.sync("manual");
	notices.length = 0;
	for (const [path, content] of [...app.vault.files]) await app.vault.receive(path.replace("Meetings/", "Meetings (Wave)/"), content);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(notices.length, 1);
	assert.match(notices[0], /copies of notes you already have in “Meetings”/);
	assert.deepEqual(tracked(mac), ["Meetings/Session 1.md", "Meetings/Session 2.md", "Meetings/Session 3.md"]);
	assert.match(mac.plugin.diagnosticsText(), /copies seen: 3/);
});

test("a note deleted on one device while the other is closed stays deleted there too", async () => {
	wave([recording(1), recording(2)]);
	const macApp = new FakeApp();
	writeData(macApp, { baseFolder: "Meetings" });
	const mac = await open(macApp);
	mac.plugin.shareDeleteDelayMs = 0;
	await mac.plugin.sync("manual");
	const phoneApp = new FakeApp();
	phoneApp.vault.raw.set(DATA, { ...macApp.vault.raw.get(DATA)! });
	await carryNotes(macApp, phoneApp);
	const phone = await open(phoneApp);
	await phone.plugin.sync("manual");
	assert.equal(tracked(phone).length, 2);

	// The phone is closed. The Mac deletes a note; the sync tool removes the file on the phone and
	// brings the settings file over before the plugin starts there.
	await macApp.vault.remove("Meetings/Session 1.md");
	await mac.plugin.saveSettings();
	phoneApp.vault.files.delete("Meetings/Session 1.md");
	phoneApp.vault.raw.set(DATA, { ...macApp.vault.raw.get(DATA)! });
	const reopened = await open(phoneApp);
	await reopened.plugin.sync("interval");
	assert.deepEqual(paths(phoneApp), ["Meetings/Session 2.md"]);

	// Same if the settings file only arrives once the phone is already running.
	await macApp.vault.remove("Meetings/Session 2.md");
	await mac.plugin.saveSettings();
	phoneApp.vault.files.delete("Meetings/Session 2.md");
	await carrySettings(mac, reopened);
	await reopened.plugin.sync("interval");
	assert.deepEqual(paths(phoneApp), []);

	// "Rebuild notes" on either device brings them back everywhere.
	reopened.plugin.rebuild();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(paths(phoneApp).length, 2);
	assert.equal(readData(phoneApp).deleted, undefined);
});

test("a state file that exists but can't be read pauses sync instead of starting over", async () => {
	wave([recording(1)]);
	const app = new FakeApp();
	writeData(app, { baseFolder: "Meetings" });
	const first = await open(app);
	await first.plugin.sync("manual");
	const name = `${DIR}/device-${app.loadLocalStorage("wave-ai-device-id") as string}.json`;
	const saved = app.vault.raw.get(name)?.text;
	const realRead = app.vault.adapter.read;
	app.vault.adapter.read = async (path: string) => {
		if (path === name) throw new Error("EIO");
		return realRead(path);
	};
	const broken = await open(app);
	notices.length = 0;
	await broken.plugin.sync("manual");
	assert.match(notices[0] ?? "", /couldn't read its sync record/);
	assert.equal(app.vault.raw.get(name)?.text, saved, "the file is left exactly as it was");

	// A write cut short: the backup from the last clean start is used.
	app.vault.adapter.read = realRead;
	const good = await open(app);
	assert.equal(tracked(good).length, 1);
	app.vault.raw.set(name, { text: '{"version":1,"state":{"notes":{"s1"', mtime: 99 });
	const recovered = await open(app);
	assert.deepEqual(tracked(recovered), ["Meetings/Session 1.md"]);
	assert.match(recovered.plugin.diagnosticsText(), /state from: own-backup/);
});

test("a settings change made here while the file is being re-read is not lost", async () => {
	wave([recording(1)]);
	const app = new FakeApp();
	writeData(app, { baseFolder: "Meetings" });
	const device = await open(app);
	const reading = device.plugin.onExternalSettingsChange();
	device.plugin.settings.baseFolder = "Mine";
	const saving = device.plugin.saveSettings();
	await Promise.all([reading, saving]);
	assert.equal(device.plugin.settings.baseFolder, "Mine");
	assert.equal(readData(app).settings.baseFolder, "Mine");
});

test("a move that arrives as a new file and then a delete is followed, not treated as a deletion", async () => {
	const recordings = wave([recording(1), recording(2)]);
	const macApp = new FakeApp();
	writeData(macApp, { baseFolder: "Meetings" });
	const mac = await open(macApp);
	mac.plugin.shareDeleteDelayMs = 0;
	await mac.plugin.sync("manual");

	// Another device moved the notes into "Archive"; the sync tool delivers that as creates, then deletes.
	for (const [path, content] of [...macApp.vault.files]) await macApp.vault.receive(path.replace("Meetings/", "Archive/"), content);
	for (const path of paths(macApp)) if (path.startsWith("Meetings/")) await macApp.vault.remove(path);
	await new Promise((resolve) => setTimeout(resolve, 5));
	await mac.plugin.saveSettings();

	assert.deepEqual(tracked(mac), ["Archive/Session 1.md", "Archive/Session 2.md"]);
	assert.deepEqual(mac.plugin.state.deleted, {});
	assert.equal(readData(macApp).deleted, undefined, "no deletion is announced to other devices");

	// The notes stay live: a change in Wave still reaches them where they now are.
	recordings[0].title = "Session 1 renamed";
	await mac.plugin.sync("interval");
	assert.match(macApp.vault.files.get("Archive/Session 1.md") ?? "", /Session 1 renamed/);
	assert.equal(macApp.vault.files.size, 2);
});

test("a delete followed by the note reappearing is never announced to other devices", async () => {
	wave([recording(1)]);
	const app = new FakeApp();
	writeData(app, { baseFolder: "Meetings" });
	const mac = await open(app);
	mac.plugin.shareDeleteDelayMs = 20;
	await mac.plugin.sync("manual");
	const content = app.vault.files.get("Meetings/Session 1.md") ?? "";
	await app.vault.remove("Meetings/Session 1.md");
	await app.vault.receive("Elsewhere/Session 1.md", content);
	await new Promise((resolve) => setTimeout(resolve, 40));
	await mac.plugin.saveSettings();
	assert.deepEqual(tracked(mac), ["Elsewhere/Session 1.md"]);
	assert.equal(readData(app).deleted, undefined);
});

test("a deletion shared by another device never untracks a note whose file is still here", async () => {
	wave([recording(1)]);
	const app = new FakeApp();
	writeData(app, { baseFolder: "Meetings" });
	const mac = await open(app);
	await mac.plugin.sync("manual");
	const data = readData(app);
	app.vault.raw.set(DATA, { text: JSON.stringify({ ...data, deleted: { s1: true } }), mtime: 50 });
	await mac.plugin.onExternalSettingsChange();
	assert.deepEqual(tracked(mac), ["Meetings/Session 1.md"]);
	assert.deepEqual(mac.plugin.state.deleted, {});
});

test("a single-device upgrade from 1.0.10 does not re-read the whole library", async () => {
	wave([recording(1), recording(2), recording(3)]);
	const scratch = new FakeApp();
	writeData(scratch, { baseFolder: "Meetings" });
	const source = await open(scratch);
	await source.plugin.sync("manual");

	const app = new FakeApp();
	for (const [path, content] of scratch.vault.files) app.vault.files.set(path, content);
	writeData(app, { baseFolder: "Meetings" }, JSON.parse(JSON.stringify(source.plugin.state)));
	const calls: string[] = [];
	const handler = network.handler;
	network.handler = (req) => {
		calls.push(new URL(req.url).pathname);
		return handler(req);
	};
	const upgraded = await open(app);
	assert.equal(upgraded.plugin.state.rebuildPending, false);
	await upgraded.plugin.sync("interval");
	assert.ok(!calls.includes("/v1/sessions/bulk"), "nothing is read in full");
	assert.equal(app.vault.files.size, 3);
	assert.match(upgraded.plugin.diagnosticsText(), /state from: legacy/);
});

test("connecting a different Wave account never trashes the first account's notes", async () => {
	wave([recording(1), recording(2)]);
	const app = new FakeApp();
	writeData(app, { baseFolder: "Meetings", onWaveDelete: "trash", accountEmail: "first@example.com" });
	const device = await open(app);
	await device.plugin.sync("manual");
	assert.equal(app.vault.files.size, 2);

	// Another account, with its own recordings and none of the first one's.
	const other = [{ ...recording(7), id: "other7", title: "Other 7" }];
	wave(other);
	const handler = network.handler;
	network.handler = (req) =>
		new URL(req.url).pathname === "/v1/account" ? { status: 200, text: JSON.stringify({ email: "second@example.com", session_count: 1 }) } : handler(req);
	assert.equal(await device.plugin.useToken("wave_api_second"), true);
	await new Promise((resolve) => setTimeout(resolve, 20));
	await device.plugin.sync("interval");
	assert.deepEqual(paths(app), ["Meetings/Other 7.md", "Meetings/Session 1.md", "Meetings/Session 2.md"]);
	assert.deepEqual(tracked(device), ["Meetings/Other 7.md"]);
});

test("Rebuild notes during a running pass is refused, and the deleted list is kept", async () => {
	wave([recording(1), recording(2)]);
	const app = new FakeApp();
	writeData(app, { baseFolder: "Meetings" });
	const device = await open(app);
	device.plugin.shareDeleteDelayMs = 0;
	await device.plugin.sync("manual");
	await app.vault.remove("Meetings/Session 1.md");
	const running = device.plugin.sync("interval");
	for (let i = 0; i < 500 && !device.plugin.engine.isRunning; i++) await Promise.resolve();
	assert.equal(device.plugin.engine.isRunning, true, "caught the pass mid-run");
	notices.length = 0;
	device.plugin.rebuild();
	assert.match(notices[0] ?? "", /syncing right now/);
	assert.equal(device.plugin.state.deleted.s1, true);
	await running;
	assert.deepEqual(paths(app), ["Meetings/Session 2.md"]);
	device.plugin.rebuild();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(app.vault.files.size, 2);
});
