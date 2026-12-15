import type { Browser, BrowserContext, BrowserType, LaunchOptions } from 'playwright-core';

/** Any Playwright BrowserContext (playwright, playwright-core or @playwright/test, whatever their version). */
export interface BrowserContextLike {
  pages(): unknown[];
  on(event: 'page', listener: (page: any) => void): unknown;
  off(event: 'page', listener: (page: any) => void): unknown;
  exposeBinding(name: string, cb: (...a: any[]) => unknown): Promise<unknown>;
  addInitScript(script: any): Promise<unknown>;
  newCDPSession(page: any): Promise<unknown>;
  browser(): unknown;
}
/** Any Playwright Page. */
export type PageLike = object;

export type BlockRule = string | RegExp | ((url: string) => boolean);

export interface LiveServerOptions {
  /** @deprecated Removed in 0.8: a run connects to the e2ebot hub, so `createLive()` and `liveView()` throw a TypeError when it is set. */
  port?: number;
  /** @deprecated Not read any more (the UI connects to the hub). */
  origins?: string | string[];
  /** @deprecated Not read any more (a run never opens a window). */
  dashboardUrl?: string;
  /**
   * Append the run's text messages (tab, event, blocked, closed) to this JSONL file, one JSON object per line.
   * Not frames, not snapshots. The file is created (or made) private: mode 0600.
   */
  logFile?: string;
  runId?: string;
  /** Name of this run on the local runs page (`npx e2ebot watch`). Default: E2EBOT_LABEL, else folder name plus git branch. Cleaned, 120 characters at most. */
  label?: string;
  /** Stream this run to the e2ebot UI through the hub. false keeps only the JSONL log. Order: `register: false`, then this option, then E2EBOT_UI=0/1, then CI (off unless E2EBOT_OPEN=1), else true. */
  ui?: boolean;
  /** false = `ui: false`, and it wins over `ui`. Default true. */
  register?: boolean;
  /** @deprecated Not read any more (there is no runs index in hub mode). */
  indexPort?: number;
  /**
   * Remote input: a person with the e2ebot UI may take a tab (a lease), then click, scroll and type into it. Blocked tabs
   * never receive input. There is no control link. Env: E2EBOT_INTERACTIVE=1. Default false.
   */
  interactive?: boolean;
}

/** What `LiveServer` has in both transports. */
export interface LiveServerBase {
  readonly runId: string;
  readonly label: string;
  readonly interactive: boolean;
  /** Registers the input handler of a tab (used by attachLive); returns the function that removes it. */
  onInput(tabId: string, fn: (ev: object) => unknown): () => void;
  /** True once close() was called. */
  readonly closed: boolean;
  readonly stats: { framesSent: number; framesSkipped: number; rejected: number; accepted: number; viewersDropped: number; logLinesDropped: number };
  viewers(): number;
  /** Calls fn(true) when the first viewer opens and fn(false) when the last one leaves (attachLive pauses the screencast then); returns the unsubscribe. */
  onViewers(fn: (watched: boolean) => void): () => void;
  waitViewer(ms: number): Promise<boolean>;
  newTabId(): string;
  /** New window id ('win1', 'win2'...): one per attached BrowserContext, never reused. */
  newWinId(): string;
  /**
   * Creates the tab record with its window id and its opener's tab id (null for none). Called once per tab, before
   * update/event/frame. `win` and `opener` (when set) appear in `tab`/`blocked` messages, snapshots and the JSONL log.
   */
  open(tabId: string, info?: { win?: string; opener?: string | null }): void;
  update(tabId: string, patch: { url?: string; title?: string }): void;
  event(tabId: string, ev: Record<string, unknown>): void;
  /**
   * `url` replaces the URL shown for the tab; null is the URL from before the block. Without it, a block keeps the URL
   * shown and an unblock goes back to the URL from before the block. Blocking a blocked tab again with a new `url` only
   * updates its header.
   */
  block(tabId: string, on: boolean, url?: string | null): void;
  isBlocked(tabId: string): boolean;
  /** `view`: the block epoch and CSS viewport size the frame shows; input on a frame without it is dropped. */
  frame(tabId: string, jpeg: Uint8Array, view?: { epoch: number; w: number; h: number } | null): void;
  closeTab(tabId: string): void;
  close(): Promise<void>;
}

export type HubState = 'connecting' | 'connected' | 'log-only' | 'closed';

/** The default: a client of the e2ebot hub. */
export interface HubLiveServer extends LiveServerBase {
  readonly transport: 'hub';
  readonly port: null;
  readonly controlUrl: null;
  readonly dashboardUrl: null;
  readonly origins: [];
  /** Starts the client and resolves `null` at once; the connection goes on in the background. */
  listen(): Promise<null>;
  readonly hub: { state: HubState; port: number | null; generation: string | null };
  onState(fn: (state: HubState) => void): () => void;
}

/** The 0.7 per-run server (internal switch; removed before 0.8 is released). */
export interface LegacyLiveServer extends LiveServerBase {
  readonly transport: 'live';
  readonly port: number;
  readonly origins: string[];
  readonly dashboardUrl: string;
  readonly controlUrl: string | null;
  listen(): Promise<number>;
  readonly hub: null;
}

export type LiveServer = HubLiveServer | LegacyLiveServer;

export interface AttachOptions {
  live: LiveServer;
  /** URLs never streamed (frames or events). "/path" strings match the path on any host; other strings are URL prefixes. */
  block?: BlockRule[];
  /** Include typed field values in events (secret-looking fields are always masked). Default false. */
  values?: boolean;
  /** Keep query strings and token-like fragments in URLs. Default false. */
  fullUrls?: boolean;
  /** Restart the screencast of pages that stop producing frames (the name is historical: no screenshots are taken). Default true. */
  fallbackShots?: boolean;
  /** Keep every page "focused" so background tabs keep painting. Default true. */
  emulateFocus?: boolean;
  log?: (msg: string) => void;
}

export interface Attachment {
  /** Tab id in the UI, or undefined for a page this attachment does not stream (closed, other context). */
  tabIdOf(page: PageLike): string | undefined;
  ready(page: PageLike): Promise<void>;
  detach(): Promise<void>;
}

export interface LiveViewOptions extends LiveServerOptions, Omit<AttachOptions, 'live'> {
  /** @deprecated Accepted and ignored: a run never opens a window. */
  open?: boolean;
  /** @deprecated Not read any more. */
  waitMs?: number;
  /** Aborts the start-up: the server is closed and liveView() rejects. */
  signal?: AbortSignal;
}

export interface LiveView {
  live: LiveServer;
  attachment: Attachment | null;
  /** Stream another BrowserContext to the same hub run. */
  attach(ctx: BrowserContextLike): Promise<Attachment>;
  /** Closes the run (the UI sees it end) and detaches every context. */
  close(): Promise<void>;
}

export const DEFAULT_PORT: 0;
export const DEFAULT_ORIGIN: 'https://e2ebot.ai';
export function liveView(context: BrowserContextLike | null, opts?: LiveViewOptions): Promise<LiveView>;
export function createLive(opts?: LiveServerOptions): LiveServer;
export function attachLive(ctx: BrowserContextLike, opts: AttachOptions): Promise<Attachment>;
/** @deprecated Does nothing in hub mode (a run never opens a window). */
export function showDashboard(live: LiveServer, opts?: { waitMs?: number; log?: (msg: string) => void; signal?: AbortSignal }): Promise<void>;
export function openUrl(url: string, log?: (msg: string) => void): void;
export function launchChromium(opts?: LaunchOptions): Promise<Browser>;
/**
 * Headless Chromium with a persistent profile in `dir` (created if missing; cookies and logins stay there). Returns its
 * BrowserContext, whose first page is blank. Rejects with `code: 'PROFILE_IN_USE'` when another browser holds the profile.
 */
export function launchPersistentChromium(dir: string, opts?: NonNullable<Parameters<BrowserType['launchPersistentContext']>[1]>): Promise<BrowserContext>;
/** A rule that throws counts as a match. */
/** Compiled block rules: true when a URL is blocked (a rule that throws counts as a match). */
export interface BlockMatch {
  (url: string): boolean;
  /**
   * Header text of a blocked tab on `url`: its origin plus the matching rule as written (a URL rule normalized, "…"
   * when the URL goes on), or
   * the origin only for an origin, RegExp or function rule (a blob: URL: its creator's origin). '' when not blocked, neither
   * http(s) nor blob: with an http(s) origin (blob:null/… shows nothing), or unparseable.
   */
  view(url: string): string;
  /** Number of rules. */
  readonly size: number;
}
export function blockMatcher(rules?: BlockRule[]): BlockMatch;
export function cleanUrl(url: string, fullUrls?: boolean): string;
/** `profile` (E2EBOT_PROFILE) is read by the CLI only. */
export function envOptions(env?: Record<string, string | undefined>, opts?: { skipPort?: boolean; index?: boolean }): Partial<LiveViewOptions> & { profile?: string };
/** Explicit options over E2EBOT_* variables (undefined ones do not count); block rules from both are combined. */
export function mergeOptions<T extends object & { [K in keyof T]: K extends keyof LiveViewOptions ? LiveViewOptions[K] : unknown } = {}>(opts?: T, env?: Record<string, string | undefined>): Omit<T, keyof LiveViewOptions> & Omit<LiveViewOptions, 'block'> & { block: BlockRule[] };
export function splitList(s: string | undefined): string[];
export function parsePort(v: unknown, fallback?: number): number;
export function parseOrigins(v: string | string[]): string[];
