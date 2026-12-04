import { DEFAULT_STATE, type SyncState } from "./settings";

/**
 * What one device knows about the vault: which note holds which recording, what the user removed,
 * and where its walk through history stands. It lives in a file of its own per device, next to
 * data.json, so two devices sharing a vault never overwrite each other's bookkeeping. Settings stay
 * in data.json, which sync tools carry between devices.
 */
export interface DeviceData {
	version: 1;
	/** Off on devices that get their notes from another device through a sync tool. */
	syncEnabled: boolean;
	state: SyncState;
}

/** Where the state a device starts with came from. */
export type DeviceStateSource = "own" | "own-backup" | "other-device" | "legacy" | "fresh";

/** The plugin folder, reduced to what loading and saving device files needs. */
export interface DeviceStore {
	/** File contents, or null when the file doesn't exist. Throws when it exists but can't be read. */
	read(name: string): Promise<string | null>;
	write(name: string, text: string): Promise<void>;
	/** Files in the plugin folder, with their modified time. */
	list(): Promise<{ name: string; mtime: number }[]>;
}

const FILE_PATTERN = /^device-[A-Za-z0-9]+\.json$/;

export function deviceFileName(deviceId: string): string {
	return `device-${deviceId.replace(/[^A-Za-z0-9]/g, "")}.json`;
}

/** The last copy that loaded cleanly, refreshed once per start. */
export function deviceBackupName(deviceId: string): string {
	return `device-${deviceId.replace(/[^A-Za-z0-9]/g, "")}.bak.json`;
}

/** This device's file is there but could not be read. Nothing may be written over it. */
export class DeviceStateUnreadable extends Error {}

export function completeState(raw: Partial<SyncState> | null | undefined): SyncState {
	const state: SyncState = { ...DEFAULT_STATE, notes: {}, deleted: {}, forgotten: {}, ...(raw ?? {}) };
	if (!state.notes || typeof state.notes !== "object") state.notes = {};
	if (!state.deleted || typeof state.deleted !== "object") state.deleted = {};
	if (!state.forgotten || typeof state.forgotten !== "object") state.forgotten = {};
	return state;
}

function parse(text: string | null): DeviceData | null {
	if (!text) return null;
	try {
		const raw = JSON.parse(text) as Partial<DeviceData> | null;
		if (!raw || typeof raw !== "object" || !raw.state || typeof raw.state !== "object") return null;
		return { version: 1, syncEnabled: raw.syncEnabled !== false, state: completeState(raw.state) };
	} catch {
		return null;
	}
}

/** A copy of another device's (or the old shared) state, safe to start from on this device. */
function inherited(state: Partial<SyncState>): SyncState {
	const copy = completeState(JSON.parse(JSON.stringify(state)) as Partial<SyncState>);
	// Status belongs to the device it happened on.
	copy.lastError = null;
	copy.lastSyncAt = null;
	return copy;
}

/**
 * Load this device's data. A device with no file of its own starts from the best record of the
 * vault there is: the newest file another device left (same vault, so mostly the same notes), then
 * the state older versions kept in data.json, then nothing. Starting from a record matters: it
 * carries the notes the user deleted, which must stay deleted.
 */
export async function loadDeviceData(
	store: DeviceStore,
	deviceId: string,
	legacyState: Partial<SyncState> | null | undefined,
): Promise<{ data: DeviceData; source: DeviceStateSource }> {
	const ownName = deviceFileName(deviceId);
	let ownText: string | null;
	try {
		ownText = await store.read(ownName);
	} catch (error) {
		// Not the same as missing: starting over would drop the user's deletions and edit baselines.
		throw new DeviceStateUnreadable(error instanceof Error ? error.message : String(error));
	}
	const own = parse(ownText);
	if (own) {
		// Keep a known-good copy in case a later write is cut short.
		await store.write(deviceBackupName(deviceId), ownText as string).catch(() => {});
		return { data: own, source: "own" };
	}
	if (ownText !== null) {
		// A write was cut short. The backup is a little old, which the engine copes with: notes
		// written since are found again by their wave_id.
		let backup: DeviceData | null = null;
		try {
			backup = parse(await store.read(deviceBackupName(deviceId)));
		} catch {
			backup = null;
		}
		if (backup) return { data: backup, source: "own-backup" };
	}

	let others: { name: string; mtime: number }[] = [];
	try {
		others = (await store.list()).filter((f) => FILE_PATTERN.test(f.name) && f.name !== ownName);
	} catch {
		others = [];
	}
	others.sort((a, b) => b.mtime - a.mtime);
	for (const file of others) {
		let other: DeviceData | null = null;
		try {
			other = parse(await store.read(file.name));
		} catch {
			other = null;
		}
		// Whether to sync is each device's own choice; a new device starts on.
		if (other) return { data: { version: 1, syncEnabled: true, state: inherited(other.state) }, source: "other-device" };
	}

	if (legacyState && typeof legacyState === "object" && Object.keys(legacyState).length) {
		return { data: { version: 1, syncEnabled: true, state: inherited(legacyState) }, source: "legacy" };
	}
	return { data: { version: 1, syncEnabled: true, state: completeState(null) }, source: "fresh" };
}

export async function saveDeviceData(store: DeviceStore, deviceId: string, data: DeviceData): Promise<void> {
	await store.write(deviceFileName(deviceId), JSON.stringify(data));
}

/** A second copy, written at a different moment from the main file so one cut-short write can't take both. */
export async function saveDeviceBackup(store: DeviceStore, deviceId: string, data: DeviceData): Promise<void> {
	await store.write(deviceBackupName(deviceId), JSON.stringify(data));
}
