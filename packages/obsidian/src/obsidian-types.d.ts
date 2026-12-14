declare module 'obsidian' {
  export interface PluginManifest {
    id: string;
    name: string;
    version: string;
    minAppVersion: string;
    description: string;
    author: string;
    authorUrl?: string;
    isDesktopOnly?: boolean;
  }

  export interface TFile {
    path: string;
    name: string;
    basename: string;
    extension: string;
  }

  export interface EditorPosition {
    line: number;
    ch: number;
  }

  export interface Editor {
    getValue(): string;
    setValue(text: string): void;
    getSelection(): string;
    getCursor(which?: 'from' | 'to' | 'head' | 'anchor'): EditorPosition;
    getLine(line: number): string;
    setCursor(pos: EditorPosition): void;
    scrollIntoView(range: { from: EditorPosition; to: EditorPosition }, center?: boolean): void;
  }

  export class MarkdownView {
    file: TFile | null;
    editor: Editor;
  }

  export class WorkspaceLeaf {
    view: ItemView;
    setViewState(state: { type: string; active?: boolean }): Promise<void>;
  }

  export interface FileSystemAdapter {
    getBasePath(): string;
  }

  export class Vault {
    adapter: FileSystemAdapter;
    read(file: TFile): Promise<string>;
    modify(file: TFile, data: string): Promise<void>;
    on(name: string, cb: (...args: unknown[]) => void): EventRef;
  }

  export interface EventRef {}

  export class Component {
    onload(): void;
    onunload(): void;
  }

  export class MarkdownRenderer {
    static render(
      app: App,
      markdown: string,
      el: HTMLElement,
      sourcePath: string,
      component: Component,
    ): Promise<void>;
  }

  export class Workspace {
    getActiveFile(): TFile | null;
    getActiveViewOfType<T>(type: new (...args: never[]) => T): T | null;
    getLeavesOfType(type: string): WorkspaceLeaf[];
    getRightLeaf(split: boolean): WorkspaceLeaf | null;
    getLeaf(newLeaf?: boolean | 'tab' | 'split'): WorkspaceLeaf;
    revealLeaf(leaf: WorkspaceLeaf): void;
    openLinkText(linktext: string, sourcePath: string, newLeaf?: boolean): Promise<void>;
    on(name: string, cb: (...args: unknown[]) => void): EventRef;
  }

  export class App {
    vault: Vault;
    workspace: Workspace;
  }

  export class Notice {
    constructor(message: string, timeout?: number);
  }

  export class ItemView extends Component {
    app: App;
    leaf: WorkspaceLeaf;
    containerEl: HTMLElement;
    contentEl: HTMLElement;
    constructor(leaf: WorkspaceLeaf);
    getViewType(): string;
    getDisplayText(): string;
    getIcon(): string;
    onOpen(): Promise<void>;
    onClose(): Promise<void>;
  }

  export class Modal {
    app: App;
    contentEl: HTMLElement;
    constructor(app: App);
    open(): void;
    close(): void;
    onOpen(): void;
    onClose(): void;
  }

  export class Setting {
    constructor(containerEl: HTMLElement);
    setName(name: string): this;
    setDesc(desc: string): this;
    addText(cb: (text: { setPlaceholder(v: string): unknown; setValue(v: string): unknown; onChange(fn: (v: string) => void): unknown }) => void): this;
    addDropdown(cb: (dd: { addOption(v: string, label: string): unknown; setValue(v: string): unknown; onChange(fn: (v: string) => void): unknown }) => void): this;
    addToggle(cb: (tg: { setValue(v: boolean): unknown; onChange(fn: (v: boolean) => void): unknown }) => void): this;
  }

  export class PluginSettingTab {
    app: App;
    containerEl: HTMLElement;
    constructor(app: App, plugin: Plugin);
    display(): void;
  }

  export class Plugin extends Component {
    app: App;
    manifest: PluginManifest;
    constructor(app: App, manifest: PluginManifest);
    loadData(): Promise<unknown>;
    saveData(data: unknown): Promise<void>;
    addRibbonIcon(icon: string, title: string, callback: (evt: MouseEvent) => void): HTMLElement;
    addCommand(cmd: { id: string; name: string; callback?: () => void; editorCallback?: (editor: Editor, view: MarkdownView) => void }): void;
    registerView(type: string, viewCreator: (leaf: WorkspaceLeaf) => ItemView): void;
    addSettingTab(tab: PluginSettingTab): void;
    registerEvent(ref: EventRef): void;
  }
}
