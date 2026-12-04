import assert from "node:assert/strict";
import { test } from "node:test";
import { deviceFileName, loadDeviceData, saveDeviceBackup, saveDeviceData, type DeviceStore } from "../src/device";
import { DEFAULT_STATE, type NoteRecord, type SyncState } from "../src/settings";

class MemoryStore implements DeviceStore {
	files = new Map<string, { text: string; mtime: number }>();
	clock = 1;
	async read(name: string) {
		return this.files.get(name)?.text ?? null;
	}
	async write(name: string, text: string) {
		this.files.set(name, { text, mtime: this.clock++ });
	}
	async list() {
		return [...this.files].map(([name, f]) => ({ name, mtime: f.mtime }));
	}
}

function note(path: string): NoteRecord {
	return { path, managedPath: path, hash: "h", title: "T", timestamp: "2026-10-01T12:00:00.000Z", durationSeconds: 60, syncedAt: 1 };
}

function stateWith(extra: Partial<SyncState>): SyncState {
	return { ...DEFAULT_STATE, notes: {}, deleted: {}, forgotten: {}, ...extra };
}

test("a device reads back its own file, including its sync switch", async () => {
	const store = new MemoryStore();
	await saveDeviceData(store, "phone1234", { version: 1, syncEnabled: false, state: stateWith({ notes: { a: note("Wave/A.md") }, backfillDone: true }) });
	const { data, source } = await loadDeviceData(store, "phone1234", { notes: { z: note("Legacy/Z.md") } });
	assert.equal(source, "own");
	assert.equal(data.syncEnabled, false);
	assert.deepEqual(Object.keys(data.state.notes), ["a"]);
	assert.equal(data.state.backfillDone, true);
});

test("two devices keep separate records in the same folder", async () => {
	const store = new MemoryStore();
	await saveDeviceData(store, "mac00000", { version: 1, syncEnabled: true, state: stateWith({ notes: { a: note("Meetings/A.md") } }) });
	await saveDeviceData(store, "phone000", { version: 1, syncEnabled: false, state: stateWith({ notes: { a: note("Elsewhere/A.md") } }) });
	const mac = await loadDeviceData(store, "mac00000", null);
	const phone = await loadDeviceData(store, "phone000", null);
	assert.equal(mac.data.state.notes.a.path, "Meetings/A.md");
	assert.equal(phone.data.state.notes.a.path, "Elsewhere/A.md");
	assert.equal(mac.data.syncEnabled, true);
	assert.equal(phone.data.syncEnabled, false);
});

test("upgrading from 1.0.10 starts from the state data.json held, deleted notes included", async () => {
	const store = new MemoryStore();
	const legacy: Partial<SyncState> = { notes: { a: note("Meetings/A.md") }, deleted: { gone: true }, backfillDone: true, lastError: "network", lastSyncAt: 5 };
	const { data, source } = await loadDeviceData(store, "mac00000", legacy);
	assert.equal(source, "legacy");
	assert.equal(data.syncEnabled, true);
	assert.equal(data.state.deleted.gone, true);
	assert.equal(data.state.notes.a.path, "Meetings/A.md");
	assert.equal(data.state.lastError, null);
	assert.equal(data.state.lastSyncAt, null);
	// A copy: changing it must not reach back into what data.json handed over.
	data.state.notes.a.path = "Moved/A.md";
	assert.equal(legacy.notes?.a.path, "Meetings/A.md");
});

test("a device with no file of its own starts from the newest one another device left, with sync on", async () => {
	const store = new MemoryStore();
	await saveDeviceData(store, "old00000", { version: 1, syncEnabled: true, state: stateWith({ notes: { a: note("Old/A.md") } }) });
	await saveDeviceData(store, "new00000", { version: 1, syncEnabled: false, state: stateWith({ notes: { a: note("New/A.md") }, deleted: { gone: true } }) });
	const { data, source } = await loadDeviceData(store, "fresh000", { notes: { a: note("Legacy/A.md") } });
	assert.equal(source, "other-device");
	assert.equal(data.state.notes.a.path, "New/A.md");
	assert.equal(data.state.deleted.gone, true);
	assert.equal(data.syncEnabled, true);
});

test("an unreadable file is skipped, not trusted", async () => {
	const store = new MemoryStore();
	await store.write(deviceFileName("mac00000"), "{ half a file");
	await store.write("data.json", JSON.stringify({ state: stateWith({ notes: { x: note("X.md") } }) }));
	const { data, source } = await loadDeviceData(store, "mac00000", null);
	assert.equal(source, "fresh");
	assert.deepEqual(data.state.notes, {});
});

test("a brand-new vault starts empty", async () => {
	const { data, source } = await loadDeviceData(new MemoryStore(), "mac00000", undefined);
	assert.equal(source, "fresh");
	assert.equal(data.syncEnabled, true);
	assert.equal(data.state.backfillDone, false);
});

test("a cut-short write falls back to the backup written after the last pass", async () => {
	const store = new MemoryStore();
	const data = { version: 1 as const, syncEnabled: false, state: stateWith({ notes: { a: note("Wave/A.md") }, deleted: { gone: true } }) };
	await saveDeviceData(store, "mac00000", data);
	await saveDeviceBackup(store, "mac00000", data);
	await store.write(deviceFileName("mac00000"), '{"version":1,"state":{"no');
	const loaded = await loadDeviceData(store, "mac00000", null);
	assert.equal(loaded.source, "own-backup");
	assert.equal(loaded.data.syncEnabled, false);
	assert.equal(loaded.data.state.deleted.gone, true);
});

test("another device's unreadable file does not stop this one from starting", async () => {
	const store = new MemoryStore();
	await saveDeviceData(store, "other000", { version: 1, syncEnabled: true, state: stateWith({}) });
	const read = store.read.bind(store);
	store.read = async (name: string) => {
		if (name === deviceFileName("other000")) throw new Error("EIO");
		return read(name);
	};
	const { source } = await loadDeviceData(store, "mac00000", null);
	assert.equal(source, "fresh");
});
