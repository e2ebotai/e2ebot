import type { Browser, BrowserContext, LaunchOptions, Page } from 'playwright-core';

export type BlockRule = string | RegExp | ((url: string) => boolean);

export interface LiveServerOptions {
  /** Port on 127.0.0.1 (default 8787, 0 = any free port). */
  port?: number;
  /** Origins allowed to connect (default https://e2e.bot). Comma-separated string or array. */
  origins?: string | string[];
  /** Append every message sent to viewers to this JSONL file (mode 0600). */
  logFile?: string;
  runId?: string;
}

export interface LiveServer {
  readonly runId: string;
  readonly port: number;
  readonly origins: string[];
  /** Dashboard URL for this server (adds ?port= for a non-default port). */
  readonly dashboardUrl: string;
  readonly stats: { framesSent: number; framesSkipped: number; rejected: number; accepted: number };
  viewers(): number;
  waitViewer(ms: number): Promise<boolean>;
  listen(): Promise<number>;
  newTabId(): string;
  update(tabId: string, patch: { url?: string; title?: string }): void;
  event(tabId: string, ev: Record<string, unknown>): void;
  block(tabId: string, on: boolean): void;
  isBlocked(tabId: string): boolean;
  frame(tabId: string, jpeg: Uint8Array): void;
  closeTab(tabId: string): void;
  close(): Promise<void>;
}

export interface AttachOptions {
  live: LiveServer;
  /** URLs never streamed (frames or events). "/path" strings match the path on any host; other strings are URL prefixes. */
  block?: BlockRule[];
  /** Include typed field values in events (secret-looking fields are always masked). Default false. */
  values?: boolean;
  /** Keep query strings and token-like fragments in URLs. Default false. */
  fullUrls?: boolean;
  /** Screenshot pages that stop producing screencast frames. Default true. */
  fallbackShots?: boolean;
  /** Keep every page "focused" so background tabs keep painting. Default true. */
  emulateFocus?: boolean;
  log?: (msg: string) => void;
}

export interface Attachment {
  tabIdOf(page: Page): string | undefined;
  ready(page: Page): Promise<void>;
  detach(): Promise<void>;
}

export interface LiveViewOptions extends LiveServerOptions, Omit<AttachOptions, 'live'> {
  /** Open (or focus) the dashboard. Default true, false when CI is set or E2E_BOT_OPEN=0. */
  open?: boolean;
}

export interface LiveView {
  live: LiveServer;
  attachment: Attachment | null;
  /** Stream another BrowserContext to the same dashboard. */
  attach(ctx: BrowserContext): Promise<Attachment>;
  /** Detaches every context and closes the server (the dashboard goes back to its empty state). */
  close(): Promise<void>;
}

export const DEFAULT_PORT: 8787;
export const DEFAULT_ORIGIN: 'https://e2e.bot';
export function liveView(context: BrowserContext | null, opts?: LiveViewOptions): Promise<LiveView>;
export function createLive(opts?: LiveServerOptions): LiveServer;
export function attachLive(ctx: BrowserContext, opts: AttachOptions): Promise<Attachment>;
export function showDashboard(live: LiveServer, opts?: { waitMs?: number; log?: (msg: string) => void }): Promise<void>;
export function openUrl(url: string, log?: (msg: string) => void): void;
export function launchChromium(opts?: LaunchOptions): Promise<Browser>;
export function blockMatcher(rules?: BlockRule[]): (url: string) => boolean;
export function cleanUrl(url: string, fullUrls?: boolean): string;
export function envOptions(env?: Record<string, string | undefined>): Partial<LiveViewOptions>;
export function splitList(s: string | undefined): string[];
export function parsePort(v: unknown, fallback?: number): number;
export function parseOrigins(v: string | string[]): string[];
