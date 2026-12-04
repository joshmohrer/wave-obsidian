/**
 * A stand-in for the "obsidian" module, just enough of it to run the real plugin class in Node.
 * test/tsconfig.json maps the module name here. Each FakeApp is one device: its own vault files,
 * its own local storage. What a sync tool would carry between devices, the tests carry by hand.
 */
export const apiVersion = "1.14.4";
export const Platform = { isMobile: false };
export function addIcon(): void {}
export function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

export const notices: string[] = [];
export class Notice {
	constructor(message: string) {
		notices.push(message);
	}
}

export class TAbstractFile {
	constructor(public path: string) {}
}
export class TFile extends TAbstractFile {
	get extension(): string {
		const dot = this.path.lastIndexOf(".");
		return dot === -1 ? "" : this.path.slice(dot + 1);
	}
}
export class TFolder extends TAbstractFile {}

export class Modal {
	contentEl = {};
	constructor(public app: unknown) {}
	open(): void {}
}
export class Setting {}
export class PluginSettingTab {
	containerEl = {};
	constructor(public app: unknown, public plugin: unknown) {}
	hide(): void {}
	display(): void {}
	/** 1.13+: re-render the rows from getSettingDefinitions(). */
	update(): void {}
}

/** The Wave API the plugin talks to; tests replace it. */
export const network: { handler: (req: { url: string; method: string; body?: string }) => { status: number; text: string } } = {
	handler: () => ({ status: 500, text: "{}" }),
};
export async function requestUrl(req: { url: string; method: string; body?: string }) {
	const res = network.handler(req);
	return { status: res.status, headers: {}, text: res.text };
}

type Listener = (...args: unknown[]) => void;

export class FakeVault {
	files = new Map<string, string>();
	folders = new Set<string>();
	/** Files outside the vault's notes: the plugin folder. */
	raw = new Map<string, { text: string; mtime: number }>();
	configDir = ".obsidian";
	private listeners: Record<string, Listener[]> = {};
	private clock = 1;

	adapter = {
		exists: async (path: string) => this.raw.has(path),
		read: async (path: string) => {
			const file = this.raw.get(path);
			if (!file) throw new Error(`missing ${path}`);
			return file.text;
		},
		write: async (path: string, text: string) => {
			this.raw.set(path, { text, mtime: this.clock++ });
		},
		list: async (dir: string) => ({ files: [...this.raw.keys()].filter((p) => p.startsWith(`${dir}/`)), folders: [] }),
		stat: async (path: string) => {
			const file = this.raw.get(path);
			return file ? { mtime: file.mtime } : null;
		},
	};

	on(name: string, fn: Listener) {
		(this.listeners[name] ??= []).push(fn);
		return {};
	}
	emit(name: string, ...args: unknown[]): void {
		for (const fn of this.listeners[name] ?? []) fn(...args);
	}
	getMarkdownFiles(): TFile[] {
		return [...this.files.keys()].filter((p) => p.endsWith(".md")).map((p) => new TFile(p));
	}
	getAbstractFileByPath(path: string): TAbstractFile | null {
		if (this.files.has(path)) return new TFile(path);
		if (this.folders.has(path)) return new TFolder(path);
		return null;
	}
	async read(file: TFile): Promise<string> {
		const text = this.files.get(file.path);
		if (text === undefined) throw new Error(`missing ${file.path}`);
		return text;
	}
	cachedRead(file: TFile): Promise<string> {
		return this.read(file);
	}
	async create(path: string, content: string): Promise<TFile> {
		if (this.files.has(path)) throw new Error(`exists ${path}`);
		this.files.set(path, content);
		const file = new TFile(path);
		this.emit("create", file);
		return file;
	}
	async modify(file: TFile, content: string): Promise<void> {
		this.files.set(file.path, content);
	}
	async createFolder(path: string): Promise<void> {
		this.folders.add(path);
	}
	/** A file removed in Obsidian on this device, or removed by a sync tool while the plugin is running. */
	async remove(path: string): Promise<void> {
		this.files.delete(path);
		this.emit("delete", new TFile(path));
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	/** A file arriving from another device through a sync tool. */
	async receive(path: string, content: string): Promise<void> {
		const isNew = !this.files.has(path);
		this.files.set(path, content);
		if (isNew) this.emit("create", new TFile(path));
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

export class FakeApp {
	vault = new FakeVault();
	private storage = new Map<string, unknown>();
	private ready: (() => void)[] = [];
	fileManager = {
		renameFile: async (file: TFile, to: string) => {
			const text = this.vault.files.get(file.path) ?? "";
			this.vault.files.delete(file.path);
			this.vault.files.set(to, text);
			this.vault.emit("rename", new TFile(to), file.path);
		},
		trashFile: async (file: TFile) => {
			this.vault.files.delete(file.path);
			this.vault.emit("delete", file);
		},
	};
	/** Obsidian's index of each note's properties. */
	metadataCache = {
		on: () => ({}),
		offref: () => {},
		getFileCache: (file: TFile) => {
			const match = (this.vault.files.get(file.path) ?? "").match(/^---\n[\s\S]*?^wave_id:\s*"?([^"\n]+?)"?\s*$/m);
			return match ? { frontmatter: { wave_id: match[1] } } : null;
		},
	};
	workspace = {
		onLayoutReady: (fn: () => void) => {
			this.ready.push(fn);
		},
		getActiveFile: () => null,
	};
	loadLocalStorage(key: string): unknown {
		return this.storage.get(key) ?? null;
	}
	saveLocalStorage(key: string, value: unknown): void {
		this.storage.set(key, value);
	}
	/** Obsidian finished opening the vault. */
	layoutReady(): void {
		for (const fn of this.ready.splice(0)) fn();
	}
}
export type App = FakeApp;

export class Plugin {
	manifest = { id: "wave-ai", version: "0.0.0-test", dir: ".obsidian/plugins/wave-ai" };
	constructor(public app: FakeApp) {}
	private get dataPath(): string {
		return `${this.manifest.dir}/data.json`;
	}
	async loadData(): Promise<unknown> {
		const file = this.app.vault.raw.get(this.dataPath);
		return file ? JSON.parse(file.text) : null;
	}
	async saveData(data: unknown): Promise<void> {
		await this.app.vault.adapter.write(this.dataPath, JSON.stringify(data));
	}
	addRibbonIcon(): void {}
	addStatusBarItem() {
		return { addClass() {}, setText() {} };
	}
	addCommand(): void {}
	addSettingTab(): void {}
	registerObsidianProtocolHandler(): void {}
	registerDomEvent(): void {}
	registerEvent(): void {}
	registerInterval(): void {}
}
