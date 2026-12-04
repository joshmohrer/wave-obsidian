import {
	addIcon,
	apiVersion,
	App,
	Modal,
	normalizePath,
	Notice,
	Platform,
	Plugin,
	PluginSettingTab,
	requestUrl,
	Setting,
	type SettingDefinition,
	type SettingDefinitionGroup,
	type SettingDefinitionItem,
	TAbstractFile,
	TFile,
	TFolder,
} from "obsidian";
import { WaveApiError, WaveClient, type HttpTransport } from "./api";
import { DeviceStateUnreadable, loadDeviceData, saveDeviceBackup, saveDeviceData, type DeviceStateSource, type DeviceStore } from "./device";
import {
	AUTHORIZE_URL,
	DEFAULT_SETTINGS,
	DEFAULT_STATE,
	HELP_URL,
	PROTOCOL_ACTION,
	TOKENS_SETTINGS_URL,
	WAVE_APP_URL,
	type SyncState,
	type WaveSettings,
} from "./settings";
import { SyncEngine, waveIdOf, type SyncProgress, type SyncReason, type VaultIO, type WriteTimes } from "./sync";

const ICON_ID = "wave-ai";
const ICON_SVG =
	'<svg viewBox="0 0 19 26" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M11.5175 23.2939C12.092 23.2939 12.5585 23.761 12.5585 24.3359C12.5585 24.9109 12.092 25.3779 11.5175 25.3779H7.10245C6.52808 25.3777 6.06241 24.9108 6.06241 24.3359C6.06243 23.7611 6.52809 23.2941 7.10245 23.2939H11.5175ZM16.3661 15.041C16.5306 14.4911 17.1114 14.1792 17.663 14.3438C18.2125 14.5083 18.5268 15.0895 18.3603 15.6416C17.1694 19.6099 13.4476 22.3809 9.30948 22.3809C5.17139 22.3808 1.44951 19.6099 0.258701 15.6416C0.0942688 15.0917 0.40652 14.5105 0.955966 14.3438C1.50545 14.1792 2.08623 14.4912 2.25284 15.041C3.18124 18.1346 6.083 20.2968 9.30948 20.2969C12.536 20.2969 15.4377 18.1367 16.3661 15.041ZM9.30851 0C12.8036 0 15.6347 2.8354 15.6347 6.33105V13.041C15.6347 16.5387 12.8015 19.3721 9.30851 19.3721C5.81361 19.3719 2.98235 16.5366 2.98233 13.041V6.33105C2.98233 2.83342 5.81568 0.000167258 9.30851 0ZM9.56046 6.27246C9.51871 5.98311 9.10126 5.98313 9.05948 6.27246L8.9462 7.03516C8.77336 8.21835 7.84531 9.14741 6.663 9.32031L5.90128 9.43262C5.61193 9.47428 5.61193 9.89291 5.90128 9.93457L6.663 10.0479C7.84536 10.2208 8.77343 11.1497 8.9462 12.333L9.05948 13.0947C9.10111 13.3843 9.51883 13.3843 9.56046 13.0947L9.67276 12.333C9.84554 11.1497 10.7746 10.2208 11.9569 10.0479L12.7187 9.93457C13.0078 9.89276 13.0078 9.47436 12.7187 9.43262L11.9569 9.32031C10.7746 9.14741 9.84556 8.2184 9.67276 7.03516L9.56046 6.27246ZM12.6327 4.13281C12.6116 3.99162 12.4087 3.99158 12.3876 4.13281L12.3339 4.50586C12.2485 5.085 11.7943 5.53763 11.2177 5.62305L10.8446 5.67676C10.7036 5.6979 10.7036 5.90174 10.8446 5.92285L11.2177 5.97656C11.7964 6.06197 12.2485 6.5167 12.3339 7.09375L12.3876 7.46582C12.4084 7.60748 12.6119 7.60748 12.6327 7.46582L12.6874 7.09375C12.7727 6.51473 13.2262 6.06211 13.8026 5.97656L14.1757 5.92285C14.3172 5.90202 14.3172 5.69762 14.1757 5.67676L13.8026 5.62305C13.2241 5.53751 12.7727 5.0828 12.6874 4.50586L12.6327 4.13281Z"/></svg>';

/**
 * data.json: settings only. Sync tools carry this file between devices, so nothing a single device
 * keeps for itself belongs in it (see device.ts). `state` is what 1.0.10 and older stored here; it
 * is read once to start a device's own record and otherwise passed through untouched, so a device
 * still on an older version keeps the list of notes its user deleted.
 */
interface PersistedData {
	settings: Partial<WaveSettings>;
	state?: Partial<SyncState>;
	/**
	 * Recordings whose note the user deleted, on any device. Shared on purpose: the delete reaches
	 * the other devices as a missing file, which on its own looks like a note to write again.
	 */
	deleted?: Record<string, true>;
}

const FOCUS_SYNC_MIN_GAP_MS = 60 * 1000;
const DEVICE_ID_KEY = "wave-ai-device-id";
/** Copies of tracked notes arriving in one session before the user is told. One or two can be the user's own doing. */
const COPY_NOTICE_AFTER = 3;
/**
 * How long a delete waits before other devices are told. A move often arrives as a delete followed
 * by the file reappearing; by then the note is tracked again and nothing is shared.
 */
const SHARE_DELETE_DELAY_MS = 10_000;

/** Obsidian's requestUrl: no CORS, works on desktop and mobile. */
const obsidianTransport: HttpTransport = async (req) => {
	const res = await requestUrl({
		url: req.url,
		method: req.method,
		headers: req.headers,
		body: req.body,
		throw: false,
	});
	return { status: res.status, headers: res.headers ?? {}, text: res.text ?? "" };
};

function randomState(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function relativeTime(ms: number, now: number): string {
	const diff = Math.max(0, now - ms);
	const minutes = Math.round(diff / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	return new Date(ms).toLocaleDateString();
}

/** Obsidian's Vault behind the engine's small interface. */
class ObsidianVaultIO implements VaultIO {
	constructor(private readonly app: App) {}

	private file(path: string): TFile | null {
		const abstract = this.app.vault.getAbstractFileByPath(normalizePath(path));
		return abstract instanceof TFile ? abstract : null;
	}

	async exists(path: string): Promise<boolean> {
		return this.app.vault.getAbstractFileByPath(normalizePath(path)) !== null;
	}

	async read(path: string): Promise<string> {
		const file = this.file(path);
		if (!file) throw new Error(`Not a file: ${path}`);
		return this.app.vault.read(file);
	}

	async create(path: string, content: string, times?: WriteTimes): Promise<void> {
		await this.app.vault.create(normalizePath(path), content, times);
	}

	async modify(path: string, content: string, times?: WriteTimes): Promise<void> {
		const file = this.file(path);
		if (!file) throw new Error(`Not a file: ${path}`);
		await this.app.vault.modify(file, content, times);
	}

	async rename(from: string, to: string): Promise<void> {
		const file = this.file(from);
		if (!file) throw new Error(`Not a file: ${from}`);
		await this.app.fileManager.renameFile(file, normalizePath(to));
	}

	async trash(path: string): Promise<void> {
		const file = this.file(path);
		if (!file) return;
		await this.app.fileManager.trashFile(file);
	}

	async ensureFolder(path: string): Promise<void> {
		const normalized = normalizePath(path);
		if (!normalized || normalized === "/") return;
		const parts = normalized.split("/");
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			const existing = this.app.vault.getAbstractFileByPath(current);
			if (existing instanceof TFolder) continue;
			if (existing) throw new Error(`A file is in the way of folder ${current}`);
			try {
				await this.app.vault.createFolder(current);
			} catch (error) {
				// Another writer may have created it between the check and the call.
				if (!(this.app.vault.getAbstractFileByPath(current) instanceof TFolder)) throw error;
			}
		}
	}
}

export default class WaveAIPlugin extends Plugin {
	settings: WaveSettings = { ...DEFAULT_SETTINGS };
	state: SyncState = { ...DEFAULT_STATE, notes: {}, deleted: {}, forgotten: {} };
	client!: WaveClient;
	engine!: SyncEngine;
	private statusBar: HTMLElement | null = null;
	private progress: SyncProgress = { phase: "idle", done: 0, total: null };
	/** Recent engine log lines, for the diagnostics copy. */
	private logLines: string[] = [];
	private settingTab: WaveSettingTab | null = null;
	private intervalId: number | null = null;
	private lastSyncStartedAt = 0;
	private authNoticeShown = false;
	private watchingVault = false;
	/** Whether this device pulls from Wave. Kept per device, not in the synced settings. */
	syncOnThisDevice = true;
	private deviceId = "";
	private stateSource: DeviceStateSource = "fresh";
	private legacyState: Partial<SyncState> | undefined;
	private settingsWrite: Promise<void> = Promise.resolve();
	private stateWrite: Promise<void> = Promise.resolve();
	private copiesSeen = 0;
	private copyNoticeShown = false;
	private sharedDeleted: Record<string, true> = {};
	/** Counts local settings changes, so a read from disk that started before one is thrown away. */
	private settingsRevision = 0;
	private settingsSavesWaiting = 0;
	/** Set when this device's state file exists but can't be read: nothing syncs, nothing is saved over it. */
	private stateUnreadable = false;
	private stateSave: Promise<void> | null = null;
	/** Local settings work in progress (a token being checked): the file on disk must not replace it. */
	private settingsHold = 0;
	/** The token changed under a running pass: restart the walk once that pass has stopped. */
	private resetWalkAfterPass = false;
	private deletesToShare = new Set<string>();
	private shareTimer: number | null = null;
	shareDeleteDelayMs = SHARE_DELETE_DELAY_MS;
	copyNoticeDelayMs = SHARE_DELETE_DELAY_MS;
	private copyCheckTimer: number | null = null;
	/** Copies seen this session, by recording: where a note went if its tracked file then disappears. */
	private recentCopies = new Map<string, string>();

	async onload(): Promise<void> {
		await this.loadPersisted();

		addIcon(ICON_ID, ICON_SVG);
		this.client = new WaveClient(() => this.settings.token, obsidianTransport, this.settings.apiBaseUrl);
		this.engine = new SyncEngine({
			client: this.client,
			io: new ObsidianVaultIO(this.app),
			settings: () => this.settings,
			state: this.state,
			save: () => this.saveState(),
			onProgress: (progress) => {
				this.progress = progress;
				this.renderStatus();
				this.settingTab?.renderStatus();
			},
			log: (message) => this.logLine(message),
		});

		this.addRibbonIcon(ICON_ID, "Sync Wave recordings", () => {
			void this.sync("manual");
		});

		this.statusBar = this.addStatusBarItem();
		this.statusBar.addClass("wave-ai-status");
		this.renderStatus();

		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => void this.sync("manual"),
		});
		this.addCommand({
			id: "open-in-wave",
			name: "Open current note in Wave",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const id = file ? this.engine.sessionIdForPath(file.path) : null;
				if (!id) return false;
				if (!checking) window.open(`${WAVE_APP_URL}/sessions/${encodeURIComponent(id)}`);
				return true;
			},
		});
		this.addCommand({
			id: "rebuild-notes",
			name: "Rebuild notes from Wave",
			callback: () => this.rebuild(),
		});
		this.addCommand({
			id: "copy-diagnostics",
			name: "Copy diagnostics for Wave support",
			callback: () => void this.copyDiagnostics(),
		});

		this.settingTab = new WaveSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => {
			void this.finishConnect(params.token ?? "", params.state ?? "");
		});

		this.app.workspace.onLayoutReady(() => {
			this.watchVault();
			this.scheduleInterval();
			this.settleInheritedState();
			// Obsidian may still be indexing note properties at this point; look again once it has.
			const resolved = this.app.metadataCache.on("resolved", () => {
				this.app.metadataCache.offref(resolved);
				this.settleInheritedState();
			});
			this.registerEvent(resolved);
			if (this.settings.token && this.settings.syncOnStartup && this.syncOnThisDevice) void this.sync("startup");
		});

		this.registerDomEvent(window, "focus", () => {
			if (!this.settings.token || !this.syncOnThisDevice) return;
			if (Date.now() - this.lastSyncStartedAt < FOCUS_SYNC_MIN_GAP_MS) return;
			void this.sync("focus");
		});
	}

	onunload(): void {
		this.engine?.abort();
		void this.settingTab?.commitFolder();
		// Closing inside the waiting time: tell the other devices now rather than never.
		this.shareDeletesNow();
		if (this.copyCheckTimer !== null) window.clearTimeout(this.copyCheckTimer);
	}

	// --- Persistence -------------------------------------------------------------------------------

	private async loadPersisted(): Promise<void> {
		const raw = ((await this.loadData()) ?? {}) as Partial<PersistedData>;
		this.settings = { ...DEFAULT_SETTINGS, ...(raw.settings ?? {}) };
		this.legacyState = raw.state;

		let id = this.app.loadLocalStorage(DEVICE_ID_KEY) as unknown;
		if (typeof id !== "string" || !/^[A-Za-z0-9]{8,}$/.test(id)) {
			id = randomState();
			this.app.saveLocalStorage(DEVICE_ID_KEY, id);
		}
		this.deviceId = id as string;

		this.sharedDeleted = { ...(raw.deleted ?? {}) };
		try {
			const loaded = await loadDeviceData(this.deviceStore(), this.deviceId, raw.state);
			this.state = loaded.data.state;
			this.syncOnThisDevice = loaded.data.syncEnabled;
			this.stateSource = loaded.source;
		} catch (error) {
			if (!(error instanceof DeviceStateUnreadable)) throw error;
			this.stateUnreadable = true;
			this.logLine(`this device's state file could not be read (${error.message}); sync is paused until Obsidian restarts`);
			return;
		}
		const source = this.stateSource;
		this.logLine(`device ${this.deviceId.slice(0, 8)}: state from ${source}, ${Object.keys(this.state.notes).length} notes tracked`);
		if (source !== "own") await this.saveState();
	}

	/**
	 * Once the vault is loaded: apply deletions other devices shared, and if this device's record
	 * came from another device and doesn't fit the vault (notes missing, or the same recording in two
	 * files), read every recording in full once so each note is found where the settings put it.
	 * Unlike "Rebuild notes" this keeps the list of notes the user deleted. A record that fits the
	 * vault, which is every single-device upgrade, costs nothing.
	 */
	private settleInheritedState(): void {
		if (this.stateUnreadable) return;
		let changed = this.applySharedDeletes();
		if ((this.stateSource === "legacy" || this.stateSource === "other-device") && !this.state.rebuildPending && this.recordDisagreesWithVault()) {
			this.logLine("the inherited record doesn't match this vault; reading every recording once");
			this.state.backfillDone = false;
			this.state.backfillCursor = null;
			this.state.rebuildPending = true;
			changed = true;
		}
		if (changed) void this.saveState();
	}

	private recordDisagreesWithVault(): boolean {
		for (const record of Object.values(this.state.notes)) {
			if (!(this.app.vault.getAbstractFileByPath(record.path) instanceof TFile)) return true;
		}
		const seen = new Set<string>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			const id = this.waveIdInCache(file);
			if (!id) continue;
			if (seen.has(id)) return true;
			seen.add(id);
		}
		return false;
	}

	/** A note's wave_id from Obsidian's index, without reading the file. */
	private waveIdInCache(file: TFile): string | null {
		const id: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.wave_id;
		return typeof id === "string" && id ? id : null;
	}

	private pluginDir(): string {
		return normalizePath(this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`);
	}

	private deviceStore(): DeviceStore {
		const adapter = this.app.vault.adapter;
		const dir = this.pluginDir();
		return {
			read: async (name) => {
				const path = `${dir}/${name}`;
				return (await adapter.exists(path)) ? adapter.read(path) : null;
			},
			write: (name, text) => adapter.write(`${dir}/${name}`, text),
			list: async () => {
				const listed = await adapter.list(dir);
				const out: { name: string; mtime: number }[] = [];
				for (const path of listed.files) {
					const stat = await adapter.stat(path);
					out.push({ name: path.slice(path.lastIndexOf("/") + 1), mtime: stat?.mtime ?? 0 });
				}
				return out;
			},
		};
	}

	/** Settings, to data.json. Writes run one at a time so a later save never lands before an earlier one. */
	saveSettings(): Promise<void> {
		this.settingsRevision += 1;
		this.settingsSavesWaiting += 1;
		const run = this.settingsWrite.then(() => {
			this.settingsSavesWaiting -= 1;
			const data: PersistedData = { settings: this.settings };
			if (this.legacyState) data.state = this.legacyState;
			if (Object.keys(this.sharedDeleted).length) data.deleted = this.sharedDeleted;
			return this.saveData(data);
		});
		this.settingsWrite = run.catch(() => {});
		return run;
	}

	/** This device's own record of the vault, to its own file. */
	saveState(): Promise<void> {
		if (this.stateUnreadable) return Promise.resolve();
		// Saves asked for while one is being written share the next write: the engine saves after
		// every note, and the file is rewritten whole each time.
		if (this.stateSave) return this.stateSave;
		const run = this.stateWrite.then(() => {
			this.stateSave = null;
			return saveDeviceData(this.deviceStore(), this.deviceId, this.deviceData());
		});
		this.stateSave = run;
		this.stateWrite = run.catch(() => {});
		return run;
	}

	private deviceData() {
		return { version: 1 as const, syncEnabled: this.syncOnThisDevice, state: this.state };
	}

	async savePersisted(): Promise<void> {
		await Promise.all([this.saveSettings(), this.saveState()]);
	}

	/** Obsidian calls this when a sync tool (or anything else) changed data.json under the running app. */
	async onExternalSettingsChange(): Promise<void> {
		await this.reloadSettings();
	}

	/**
	 * Take the settings on disk as the truth. Without this a device that is already open keeps the
	 * folder it started with and writes notes there while every other device uses the new one.
	 */
	private reloadSettings(): Promise<void> {
		// In line with the writes, so a read never overlaps one.
		const run = this.settingsWrite.then(() => this.readSettingsFromDisk());
		this.settingsWrite = run.catch(() => {});
		return run;
	}

	private async readSettingsFromDisk(): Promise<void> {
		// A change made here is waiting to be written: the file is the older of the two.
		if (this.settingsSavesWaiting > 0 || this.settingsHold > 0) return;
		const revision = this.settingsRevision;
		let raw: Partial<PersistedData> | null;
		try {
			raw = (await this.loadData()) as Partial<PersistedData> | null;
		} catch {
			return; // half-written by the sync tool; the next change or pass reads it again
		}
		if (!raw || typeof raw !== "object" || !raw.settings) return;
		// A setting changed here while the file was being read: ours is newer and is about to be saved.
		if (revision !== this.settingsRevision || this.settingsHold > 0) return;
		this.legacyState = raw.state;
		this.sharedDeleted = { ...(raw.deleted ?? {}) };
		if (this.applySharedDeletes()) void this.saveState();
		const next: WaveSettings = { ...DEFAULT_SETTINGS, ...raw.settings };
		// A sign-in started on this device is still waiting for its answer.
		if (this.settings.pendingState && !next.pendingState) next.pendingState = this.settings.pendingState;

		const before = this.settings as unknown as Record<string, unknown>;
		const after = next as unknown as Record<string, unknown>;
		const changed = Object.keys(after).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
		if (!changed.length) return;

		const tokenChanged = this.settings.token !== next.token;
		const previousEmail = this.settings.accountEmail;
		this.settings = next;
		this.logLine(`settings changed on disk (${changed.filter((k) => k !== "token" && k !== "pendingState").join(", ") || "account"}); folder=${next.baseFolder}`);
		if (tokenChanged) {
			this.authNoticeShown = false;
			this.forgetNotesOfOtherAccount(previousEmail, next.accountEmail);
			if (this.engine?.isRunning) {
				// Stop a pass that started with the old token before it asks the new account about old
				// notes, and restart the walk only once it has let go of the state.
				this.engine.abort();
				this.resetWalkAfterPass = true;
			} else {
				this.resetWalk();
				void this.saveState();
			}
		}
		if (changed.includes("syncIntervalMinutes") && this.intervalId !== null) this.scheduleInterval();
		this.renderStatus();
		this.settingTab?.refresh();
	}

	/**
	 * A different Wave account was connected. Its library has none of the old account's recordings,
	 * so the old notes must stop being tracked: otherwise every one of them looks "deleted in Wave"
	 * (and, with that option on, is moved to trash). The files stay exactly as they are.
	 */
	private forgetNotesOfOtherAccount(before: string, after: string): void {
		if (!before || !after || before.toLowerCase() === after.toLowerCase()) return;
		const count = Object.keys(this.state.notes).length;
		for (const id of Object.keys(this.state.notes)) delete this.state.notes[id];
		for (const id of Object.keys(this.state.forgotten)) delete this.state.forgotten[id];
		this.logLine(`account changed; ${count} notes from the previous account are no longer tracked (files untouched)`);
	}

	/** A different account or token: start the walk over but keep what we know about the vault. */
	private resetWalk(): void {
		this.state.backfillDone = false;
		this.state.backfillCursor = null;
		this.state.newestSeen = null;
		this.state.lastError = null;
	}

	/**
	 * Deletions made on other devices: never write those notes again here. A note whose file is still
	 * in this vault is left tracked: if it really was deleted, the sync tool removes the file and the
	 * delete is seen here first-hand; if it wasn't (the other device saw a move as a delete), nothing
	 * is lost.
	 */
	private applySharedDeletes(): boolean {
		if (!this.watchingVault) return false; // the vault isn't loaded yet: "file missing" would mean nothing
		let changed = false;
		for (const id of Object.keys(this.sharedDeleted)) {
			const record = this.state.notes[id];
			if (!record && this.state.deleted[id]) continue;
			if (record && this.app.vault.getAbstractFileByPath(record.path) instanceof TFile) continue;
			if (record) {
				delete this.state.notes[id];
				if (record.hash) this.state.forgotten[id] = record.hash;
			}
			this.state.deleted[id] = true;
			changed = true;
		}
		return changed;
	}

	/** Tell the other devices about notes deleted here, once it's clear they didn't just move. */
	private shareDeletesLater(ids: string[]): void {
		for (const id of ids) this.deletesToShare.add(id);
		if (this.shareTimer !== null) window.clearTimeout(this.shareTimer);
		this.shareTimer = window.setTimeout(() => this.shareDeletesNow(), this.shareDeleteDelayMs);
	}

	private shareDeletesNow(): void {
		if (this.shareTimer !== null) window.clearTimeout(this.shareTimer);
		this.shareTimer = null;
		let shared = false;
		for (const id of this.deletesToShare) {
			if (!this.state.deleted[id] || this.state.notes[id] || this.sharedDeleted[id]) continue;
			this.sharedDeleted[id] = true;
			shared = true;
		}
		this.deletesToShare.clear();
		if (shared) void this.saveSettings();
	}

	/** Where another file for this recording is, outside the path that was just deleted. */
	private twinFinder(gonePath: string, goneIsFolder: boolean): (id: string) => string | null {
		const gone = (path: string) => path === gonePath || (goneIsFolder && path.startsWith(`${gonePath}/`));
		let index: Map<string, string> | null = null;
		return (id) => {
			const recent = this.recentCopies.get(id);
			if (recent && !gone(recent) && this.app.vault.getAbstractFileByPath(recent) instanceof TFile) return recent;
			if (!index) {
				index = new Map();
				for (const file of this.app.vault.getMarkdownFiles()) {
					if (gone(file.path)) continue;
					const waveId = this.waveIdInCache(file);
					if (waveId && !index.has(waveId)) index.set(waveId, file.path);
				}
			}
			return index.get(id) ?? null;
		};
	}

	/** "Rebuild notes": re-read everything and bring back notes the user removed, on every device. */
	rebuild(): void {
		if (this.stateUnreadable || !this.syncOnThisDevice || !this.settings.token) {
			void this.sync("rebuild"); // says why not
			return;
		}
		if (this.engine.isRunning) {
			// The running pass would finish and clear the request, after the deleted list was already emptied.
			new Notice("Wave is syncing right now. Run Rebuild notes again when it finishes.", 8000);
			return;
		}
		new Notice("Wave will re-read every recording and bring back notes you removed. Notes you edited are left alone.");
		this.engine.scheduleRebuild();
		this.deletesToShare.clear();
		if (Object.keys(this.sharedDeleted).length) {
			this.sharedDeleted = {};
			void this.saveSettings();
		}
		void this.sync("rebuild");
	}

	async setSyncOnThisDevice(on: boolean): Promise<void> {
		if (this.syncOnThisDevice === on) return;
		this.syncOnThisDevice = on;
		if (!on) this.engine.abort();
		await this.saveState();
		this.logLine(`sync on this device: ${on ? "on" : "off"}`);
		this.renderStatus();
		this.settingTab?.renderStatus();
		if (on && this.settings.token) void this.sync("manual");
	}

	// --- Sync --------------------------------------------------------------------------------------

	scheduleInterval(): void {
		if (this.intervalId !== null) {
			window.clearInterval(this.intervalId);
			this.intervalId = null;
		}
		const minutes = Math.max(1, Math.round(this.settings.syncIntervalMinutes || 5));
		this.intervalId = window.setInterval(() => {
			if (this.settings.token && this.syncOnThisDevice) void this.sync("interval");
		}, minutes * 60 * 1000);
		this.registerInterval(this.intervalId);
	}

	async sync(reason: SyncReason): Promise<void> {
		if (!this.settings.token) {
			if (reason === "manual") new Notice("Connect Wave in Settings → Wave AI first.");
			return;
		}
		const asked = reason === "manual" || reason === "rebuild" || reason === "connect";
		if (this.stateUnreadable) {
			if (asked) new Notice("Wave couldn't read its sync record on this device. Restart Obsidian and try again.", 8000);
			return;
		}
		if (!this.syncOnThisDevice) {
			if (asked) new Notice("Wave sync is off on this device. Turn it on in Settings → Wave AI.", 8000);
			return;
		}
		if (this.engine.isRunning) {
			if (reason === "manual") new Notice("Wave is already syncing.");
			return;
		}
		// Never write notes into a folder name the user is still typing.
		if (this.settingTab?.folderEditPending) {
			if (!asked) return;
			await this.settingTab.commitFolder();
		}
		this.lastSyncStartedAt = Date.now();
		// Another device may have changed the settings since this one last read them.
		await this.reloadSettings();
		if (!this.settings.token || this.engine.isRunning) return;
		try {
			const result = await this.engine.run(reason);
			this.authNoticeShown = false;
			if (reason === "manual" && result) {
				const parts: string[] = [];
				if (result.created) parts.push(`${result.created} new`);
				if (result.updated) parts.push(`${result.updated} updated`);
				if (result.keptEdits) parts.push(`${result.keptEdits} kept your edits`);
				if (result.errors) parts.push(`${result.errors} failed`);
				new Notice(parts.length ? `Wave: ${parts.join(", ")}.` : "Wave: everything is up to date.");
			}
		} catch (error) {
			if (error instanceof WaveApiError && (error.code === "unauthorized" || error.code === "forbidden")) {
				if (!this.authNoticeShown || reason === "manual") {
					new Notice("Wave can't reach your account any more. Connect again in Settings → Wave AI.", 8000);
					this.authNoticeShown = true;
				}
			} else if (reason === "manual") {
				new Notice(`Wave sync failed: ${error instanceof Error ? error.message : String(error)}`, 8000);
			}
		} finally {
			if (this.resetWalkAfterPass) {
				this.resetWalkAfterPass = false;
				this.resetWalk();
				void this.saveState();
			}
			// A second copy of the record, written apart from the main file.
			if (!this.stateUnreadable) void saveDeviceBackup(this.deviceStore(), this.deviceId, this.deviceData()).catch(() => {});
			this.renderStatus();
			this.settingTab?.renderStatus();
		}
	}

	renderStatus(): void {
		if (!this.statusBar) return;
		this.statusBar.setText(this.statusText());
	}

	private logLine(message: string): void {
		this.logLines.push(`${new Date().toISOString()} ${message}`);
		if (this.logLines.length > 200) this.logLines.splice(0, this.logLines.length - 200);
	}

	/** Everything support needs to see what the plugin did, with nothing secret in it. */
	diagnosticsText(): string {
		const s = this.settings;
		const st = this.state;
		const notes = Object.values(st.notes);
		const newest = notes.reduce<string | null>((acc, n) => (n.timestamp && (!acc || n.timestamp > acc) ? n.timestamp : acc), null);
		const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : "never");
		const lines = [
			`Wave AI for Obsidian ${this.manifest.version} · Obsidian ${apiVersion} · ${Platform.isMobile ? "mobile" : "desktop"} · ${new Date().toISOString()}`,
			`account: ${s.accountEmail || "(not connected)"} · token: ${s.token ? "present" : "none"}`,
			`device: ${this.deviceId.slice(0, 8)} · sync on this device: ${this.syncOnThisDevice ? "on" : "off"} · state from: ${this.stateSource} · copies seen: ${this.copiesSeen}`,
			`settings: folder=${s.baseFolder} mirrorFolders=${s.mirrorFolders} names=${s.fileNameStyle} transcript=${s.transcript} history=${s.history} every=${s.syncIntervalMinutes}m onStartup=${s.syncOnStartup} onWaveDelete=${s.onWaveDelete}`,
			`state: tracked=${notes.length} removed=${Object.keys(st.deleted).length} newestNote=${newest ?? "none"} newestSeen=${st.newestSeen ?? "none"} backfillDone=${st.backfillDone} cursor=${st.backfillCursor ?? "none"} rebuildPending=${st.rebuildPending}`,
			`last sync: ${iso(st.lastSyncAt)} · last error: ${st.lastError ?? "none"} · deep refresh: ${iso(st.lastDeepRefreshAt)} · phase now: ${this.progress.phase}`,
			"",
			"recent log:",
			...this.logLines.slice(-80),
		];
		return lines.join("\n").replace(/wave_(api|mcp)_[A-Za-z0-9_-]+/g, "wave_$1_…");
	}

	async copyDiagnostics(): Promise<void> {
		const text = this.diagnosticsText();
		try {
			await navigator.clipboard.writeText(text);
			new Notice("Wave diagnostics copied. Paste them into your message to Wave support.", 6000);
		} catch {
			new DiagnosticsModal(this.app, text).open();
		}
	}

	statusText(): string {
		if (!this.settings.token) return "Wave: not connected";
		if (this.stateUnreadable) return "Wave: paused, restart Obsidian";
		if (!this.syncOnThisDevice) return "Wave: off on this device";
		const p = this.progress;
		if (p.phase === "waiting") return `Wave: ${p.message ?? "waiting"}`;
		if (p.phase === "backfill") {
			return p.total ? `Wave: syncing ${Math.min(p.done, p.total)}/${p.total}` : `Wave: syncing ${p.done}`;
		}
		if (p.phase !== "idle") return "Wave: syncing…";
		if (this.state.lastError === "unauthorized" || this.state.lastError === "forbidden") return "Wave: reconnect needed";
		if (this.state.lastError) return "Wave: sync failed, will retry";
		if (this.state.lastSyncAt) return `Wave: synced ${relativeTime(this.state.lastSyncAt, Date.now())}`;
		return "Wave: connected";
	}

	// --- Vault watching ----------------------------------------------------------------------------

	private watchVault(): void {
		if (this.watchingVault) return;
		this.watchingVault = true;
		this.registerEvent(
			this.app.vault.on("delete", (file: TAbstractFile) => {
				const before = new Set(Object.keys(this.state.deleted));
				const isFolder = file instanceof TFolder;
				if (!this.engine.noteDeleted(file.path, isFolder, this.twinFinder(file.path, isFolder))) return;
				void this.saveState();
				const fresh = Object.keys(this.state.deleted).filter((id) => !before.has(id));
				if (fresh.length) this.shareDeletesLater(fresh);
			}),
		);
		this.registerEvent(
			this.app.vault.on("create", (file: TAbstractFile) => {
				if (!(file instanceof TFile) || file.extension !== "md") return;
				if (this.engine.sessionIdForPath(file.path)) return;
				void this.app.vault.cachedRead(file).catch(() => "").then((content) => {
					if (!content.includes("wave_id:")) return;
					const original = this.engine.copyOf(file.path, content);
					if (original) {
						const id = waveIdOf(content);
						if (id) this.recentCopies.set(id, file.path);
						this.copySeen(file.path, original);
						return;
					}
					if (!this.engine.adoptIfWaveNote(file.path, content)) return;
					void this.saveState();
					// The note is back (restored, or put back by hand): it is no longer deleted anywhere.
					const id = waveIdOf(content);
					if (id && this.sharedDeleted[id]) {
						delete this.sharedDeleted[id];
						void this.saveSettings();
					}
				});
			}),
		);
		this.registerEvent(
			this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
				if (this.engine.noteRenamed(oldPath, file.path, file instanceof TFolder)) void this.saveState();
			}),
		);
	}

	/**
	 * A second copy of a note this device already tracks turned up. One can be the user duplicating a
	 * note; several in a row means another device is writing Wave notes somewhere else.
	 */
	private copySeen(path: string, original: string): void {
		this.copiesSeen += 1;
		this.logLine(`copy of a tracked note appeared: ${path} (tracked at ${original})`);
		if (this.copyNoticeShown || this.copyCheckTimer !== null || this.copiesSeen < COPY_NOTICE_AFTER) return;
		// Wait a moment: a move arrives as copies whose originals then disappear, and those are followed.
		this.copyCheckTimer = window.setTimeout(() => {
			this.copyCheckTimer = null;
			let stillCopies = 0;
			for (const [id, copy] of this.recentCopies) {
				const record = this.state.notes[id];
				if (record && record.path !== copy && this.app.vault.getAbstractFileByPath(copy) instanceof TFile) stillCopies += 1;
			}
			if (stillCopies < COPY_NOTICE_AFTER || this.copyNoticeShown) return;
			this.copyNoticeShown = true;
			new Notice(
				`Wave: copies of notes you already have in “${this.settings.baseFolder || "Wave"}” are arriving from another device. Update the Wave plugin there, or turn off “Sync on this device” on all but one device (Settings → Wave AI).`,
				15000,
			);
		}, this.copyNoticeDelayMs);
	}

	// --- Connecting --------------------------------------------------------------------------------

	startConnect(): void {
		const state = randomState();
		this.settings.pendingState = state;
		void this.saveSettings();
		window.open(`${AUTHORIZE_URL}?state=${encodeURIComponent(state)}`);
	}

	async finishConnect(token: string, state: string): Promise<void> {
		if (!token) return;
		if (!this.settings.pendingState || state !== this.settings.pendingState) {
			new Notice("That Wave sign-in link didn't match this vault. Start again from Settings → Wave AI.", 8000);
			return;
		}
		await this.useToken(token);
	}

	/** Store a token (from the browser flow or pasted) after checking it works. */
	async useToken(token: string): Promise<boolean> {
		const trimmed = token.trim();
		if (!trimmed) return false;
		const previous = this.settings.token;
		this.settings.token = trimmed;
		const previousEmail = this.settings.accountEmail;
		// A pass running on the old token must not go on with the new one.
		if (previous !== trimmed) this.engine.abort();
		this.settingsHold += 1;
		try {
			const account = await this.client.account();
			this.settings.accountEmail = account.email ?? "";
			this.settings.pendingState = "";
			if (previous !== trimmed) {
				this.forgetNotesOfOtherAccount(previousEmail, this.settings.accountEmail);
				if (this.engine.isRunning) this.resetWalkAfterPass = true;
				else this.resetWalk();
			}
			await this.savePersisted();
			new Notice(
				account.email ? `Connected to Wave as ${account.email}. Syncing ${account.session_count} recordings…` : "Connected to Wave.",
				6000,
			);
			this.settingTab?.refresh();
			void this.sync("connect");
			return true;
		} catch (error) {
			this.settings.token = previous;
			const message =
				error instanceof WaveApiError && error.code === "unauthorized"
					? "That token isn't valid. Check it at app.wave.co → Settings → Developers."
					: `Couldn't reach Wave: ${error instanceof Error ? error.message : String(error)}`;
			new Notice(message, 8000);
			return false;
		} finally {
			this.settingsHold -= 1;
		}
	}

	async disconnect(): Promise<void> {
		this.engine.abort();
		this.settings.token = "";
		this.settings.accountEmail = "";
		this.settings.pendingState = "";
		this.state.lastError = null;
		await this.savePersisted();
		this.renderStatus();
		this.settingTab?.refresh();
	}
}

/** Not a key of the synced settings: answered from the device's own record. */
const SYNC_ON_THIS_DEVICE = "syncOnThisDevice";
const FOLDER_COMMIT_DELAY_MS = 1500;

const SYNC_INTERVALS: Record<string, string> = { "1": "1 minute", "5": "5 minutes", "15": "15 minutes", "60": "Hour" };

/** Settings on 1.13+ come from getSettingDefinitions (searchable); older apps get the same rows from display(). */
/** Shown only when the clipboard can't be used: the report as selectable text. */
class DiagnosticsModal extends Modal {
	constructor(app: App, private readonly text: string) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Wave diagnostics");
		const area = this.contentEl.createEl("textarea", { text: this.text, cls: "wave-ai-diagnostics" });
		area.readOnly = true;
		area.rows = 16;
		area.select();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

class WaveSettingTab extends PluginSettingTab {
	private statusEl: HTMLElement | null = null;
	private pendingFolder: string | null = null;
	private folderTimer: number | null = null;

	constructor(app: App, private readonly plugin: WaveAIPlugin) {
		super(app, plugin);
	}

	renderStatus(): void {
		if (!this.statusEl) return;
		this.statusEl.setText(this.plugin.statusText().replace(/^Wave: /, ""));
	}

	/** Called by Obsidian 1.13+ on first show; re-rendered through update() after connect/disconnect. */
	refresh(): void {
		const self = this as unknown as { update?: () => void };
		if (typeof self.update === "function") self.update();
		else this.display();
	}

	private stringValue(key: string): string {
		const value = this.getControlValue(key);
		return typeof value === "string" || typeof value === "number" ? String(value) : "";
	}

	getControlValue(key: string): unknown {
		if (key === SYNC_ON_THIS_DEVICE) return this.plugin.syncOnThisDevice;
		if (key === "baseFolder" && this.pendingFolder !== null) return this.pendingFolder;
		const settings = this.plugin.settings as unknown as Record<string, unknown>;
		if (key === "syncIntervalMinutes") return String(settings[key]);
		return settings[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (key === SYNC_ON_THIS_DEVICE) {
			await this.plugin.setSyncOnThisDevice(Boolean(value));
			return;
		}
		if (key === "baseFolder") {
			// Typed a letter at a time: wait until the user stops, so "Mee" never becomes a folder
			// (here, or on every other device once the setting syncs).
			this.pendingFolder = typeof value === "string" ? value : "";
			if (this.folderTimer !== null) window.clearTimeout(this.folderTimer);
			this.folderTimer = window.setTimeout(() => void this.commitFolder(), FOLDER_COMMIT_DELAY_MS);
			return;
		}
		const settings = this.plugin.settings as unknown as Record<string, unknown>;
		if (key === "syncIntervalMinutes") settings[key] = Number(value) || 5;
		else settings[key] = value;
		await this.plugin.saveSettings();
		if (key === "syncIntervalMinutes") this.plugin.scheduleInterval();
	}

	get folderEditPending(): boolean {
		return this.pendingFolder !== null;
	}

	/** Save the folder the user typed. */
	async commitFolder(): Promise<void> {
		if (this.folderTimer !== null) {
			window.clearTimeout(this.folderTimer);
			this.folderTimer = null;
		}
		if (this.pendingFolder === null) return;
		const folder = normalizePath(this.pendingFolder.trim() || "Wave");
		this.pendingFolder = null;
		if (folder === this.plugin.settings.baseFolder) return;
		this.plugin.settings.baseFolder = folder;
		await this.plugin.saveSettings();
	}

	hide(): void {
		void this.commitFolder();
		super.hide();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const plugin = this.plugin;
		const connected = () => Boolean(plugin.settings.token);
		return [
			{
				type: "group",
				heading: "Account",
				items: [
					{
						name: "Connected to Wave",
						desc: "Recordings sync every few minutes while Obsidian is open, and whenever you come back to it.",
						visible: connected,
						render: (setting) => {
							setting.setName(plugin.settings.accountEmail ? `Connected as ${plugin.settings.accountEmail}` : "Connected to Wave");
							setting.addButton((button) => button.setButtonText("Sync now").onClick(() => void plugin.sync("manual")));
							setting.addButton((button) => button.setButtonText("Disconnect").onClick(() => void plugin.disconnect()));
							this.statusEl = setting.descEl.createDiv({ cls: "wave-ai-progress" });
							this.renderStatus();
						},
					},
					{
						name: "Connect your Wave account",
						desc: "Opens app.wave.co in your browser. Sign in, press Connect Obsidian, and you're done.",
						visible: () => !connected(),
						render: (setting) => {
							setting.addButton((button) => button.setCta().setButtonText("Connect Wave").onClick(() => plugin.startConnect()));
						},
					},
					{
						name: "Or paste an API token",
						desc: this.tokenHelp(),
						visible: () => !connected(),
						render: (setting) => {
							let pasted = "";
							setting.addText((text) => {
								text.inputEl.type = "password";
								text.setPlaceholder("wave_api_…").onChange((value) => {
									pasted = value;
								});
							});
							setting.addButton((button) => button.setButtonText("Save").onClick(() => void plugin.useToken(pasted)));
						},
					},
				],
			},
			{
				type: "group",
				heading: "Where notes go",
				items: [
					{ name: "Folder", desc: "Vault folder that holds your Wave notes.", control: { type: "folder", key: "baseFolder", placeholder: "Wave" } },
					{
						name: "Mirror Wave folders",
						desc: "Recordings you've put in a Wave folder land in a subfolder with the same name.",
						control: { type: "toggle", key: "mirrorFolders" },
					},
					{
						name: "File names",
						desc: "How each note is named. Every note's created and modified time is the recording's time, so sorting the file explorer by modified time (new to old) shows your newest recording first.",
						control: { type: "dropdown", key: "fileNameStyle", options: { title: "Title only", "date-title": "2026-10-28 Title" } },
					},
				],
			},
			{
				type: "group",
				heading: "What each note contains",
				items: [
					{
						name: "Transcript",
						desc: "The full transcript sits under the summary, folded up unless you expand it.",
						control: {
							type: "dropdown",
							key: "transcript",
							options: { folded: "Included, folded", expanded: "Included, expanded", off: "Not included" },
						},
					},
					{ name: "Action items", desc: "Add Wave's action items as a task list.", control: { type: "toggle", key: "includeActionItems" } },
					{ name: "Your notes", desc: "Add the notes you typed on the recording in Wave.", control: { type: "toggle", key: "includeNotes" } },
					{
						name: "Apply content changes to existing notes",
						desc: "Re-read every recording with the options above and bring back notes you removed. Notes you've edited are never overwritten.",
						render: (setting) => {
							setting.addButton((button) =>
								button.setButtonText("Rebuild notes").onClick(() => {
									plugin.rebuild();
								}),
							);
						},
					},
				],
			},
			{
				type: "group",
				heading: "Syncing",
				items: [
					{
						name: "Sync on this device",
						desc: "This setting is kept per device. If a sync tool (Obsidian Sync, iCloud) already carries your vault between devices, one device pulling from Wave is enough: turn this off on the others and they still get every note.",
						control: { type: "toggle", key: SYNC_ON_THIS_DEVICE },
					},
					{
						name: "Recordings to sync",
						desc: "Older recordings are skipped. New ones always sync.",
						control: { type: "dropdown", key: "history", options: { all: "Everything", "30": "Last 30 days", "90": "Last 90 days", "365": "Last year" } },
					},
					{ name: "Check for new recordings every", control: { type: "dropdown", key: "syncIntervalMinutes", options: SYNC_INTERVALS } },
					{ name: "Sync when Obsidian opens", control: { type: "toggle", key: "syncOnStartup" } },
					{
						name: "When a recording is deleted in Wave",
						desc: "Notes you've edited always stay.",
						control: { type: "dropdown", key: "onWaveDelete", options: { keep: "Keep the note", trash: "Move the note to trash" } },
					},
					{ name: "Help", desc: this.helpText() },
					{
						name: "Something off?",
						desc: "Copies what the plugin has been doing so Wave support can see it: versions, settings, your account email, folder names and recent sync messages. No token, no note contents.",
						render: (setting) => {
							setting.addButton((button) => button.setButtonText("Copy diagnostics").onClick(() => void plugin.copyDiagnostics()));
						},
					},
				],
			},
		];
	}

	private tokenHelp(): DocumentFragment {
		return createFragment((frag) => {
			frag.appendText("Create one at ");
			frag.createEl("a", { text: "app.wave.co → Settings → Developers", href: TOKENS_SETTINGS_URL });
			frag.appendText(" with the sessions, transcripts and folders read scopes.");
		});
	}

	private helpText(): DocumentFragment {
		return createFragment((frag) => {
			frag.appendText(
				"Edit, move, rename or delete synced notes freely: Wave never writes over your changes, and nothing from your vault is sent back to Wave. ",
			);
			frag.createEl("a", { text: "Read the guide", href: HELP_URL });
			frag.appendText(".");
		});
	}

	display(): void {
		// Obsidian 1.13+ renders getSettingDefinitions() itself (and makes them searchable).
		if ("getControlValue" in PluginSettingTab.prototype) {
			super.display();
			return;
		}
		this.displayLegacy();
	}

	/** Same rows, built imperatively, for Obsidian 1.6.6 – 1.12. */
	private displayLegacy(): void {
		const { containerEl } = this;
		containerEl.empty();
		const plugin = this.plugin;
		const s = plugin.settings;
		const connected = Boolean(s.token);

		new Setting(containerEl).setName("Account").setHeading();

		if (connected) {
			const row = new Setting(containerEl)
				.setName(s.accountEmail ? `Connected as ${s.accountEmail}` : "Connected to Wave")
				.setDesc("Recordings sync every few minutes while Obsidian is open, and whenever you come back to it.");
			row.addButton((button) => button.setButtonText("Sync now").onClick(() => void plugin.sync("manual")));
			row.addButton((button) => button.setButtonText("Disconnect").onClick(() => void plugin.disconnect()));
			this.statusEl = containerEl.createDiv({ cls: "wave-ai-progress" });
			this.renderStatus();
		} else {
			new Setting(containerEl)
				.setName("Connect your Wave account")
				.setDesc("Opens app.wave.co in your browser. Sign in, press Connect Obsidian, and you're done.")
				.addButton((button) => button.setCta().setButtonText("Connect Wave").onClick(() => plugin.startConnect()));

			let pasted = "";
			new Setting(containerEl)
				.setName("Or paste an API token")
				.setDesc(this.tokenHelp())
				.addText((text) => {
					text.inputEl.type = "password";
					text.setPlaceholder("wave_api_…").onChange((value) => {
						pasted = value;
					});
				})
				.addButton((button) => button.setButtonText("Save").onClick(() => void plugin.useToken(pasted)));
		}

		const groups = this.getSettingDefinitions().slice(1) as SettingDefinitionGroup[];
		for (const group of groups) {
			new Setting(containerEl).setName(group.heading ?? "").setHeading();
			for (const item of group.items ?? []) {
				const def = item as SettingDefinition;
				const setting = new Setting(containerEl).setName(def.name);
				if (def.desc) setting.setDesc(def.desc);
				if ("render" in def && def.render) {
					def.render(setting, undefined as unknown as Parameters<typeof def.render>[1]);
					continue;
				}
				if (!("control" in def) || !def.control) continue;
				const control = def.control;
				const key = control.key;
				if (control.type === "toggle") {
					setting.addToggle((toggle) => toggle.setValue(Boolean(this.getControlValue(key))).onChange((v) => void this.setControlValue(key, v)));
				} else if (control.type === "dropdown") {
					setting.addDropdown((dropdown) =>
						dropdown.addOptions(control.options).setValue(this.stringValue(key)).onChange((v) => void this.setControlValue(key, v)),
					);
				} else if (control.type === "folder") {
					setting.addText((text) =>
						text.setPlaceholder(control.placeholder ?? "").setValue(this.stringValue(key)).onChange((v) => void this.setControlValue(key, v)),
					);
				}
			}
		}
	}
}
