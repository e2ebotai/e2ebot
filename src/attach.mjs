// Instruments a Playwright BrowserContext for the live view: one card per page, JPEG frames over CDP screencast
// (Chromium only), DOM/console/network events from tap.js, and blocked URLs (login pages, payment iframes...) that
// never stream frames or events.
import fs from 'node:fs';

const sleep = ms => new Promise(r => setTimeout(r, ms).unref?.()); // never keeps the process alive on its own
const tapSrc = fs.readFileSync(new URL('./tap.js', import.meta.url), 'utf8');
const TAP_LATE = `(${tapSrc})({ late: true })`;
const SCREENCAST = { format: 'jpeg', quality: 80, maxWidth: 1600, maxHeight: 1200 };
const contexts = new WeakMap(); // BrowserContext -> { handler, ready }: the binding and init script are registered once
const RESERVED = () => {}; // handler placeholder while an attach is in progress

const normUrl = u => { try { const x = new URL(u); x.username = ''; x.password = ''; return x.href; } catch { return String(u ?? ''); } };

/**
 * Turns block rules into a predicate. A string starting with "/" matches the URL path prefix on any host; any other
 * string is a URL prefix. Strings compare case-insensitively after URL normalisation (default port, dot segments,
 * credentials removed). A RegExp or a function receives the normalised URL. A rule that throws counts as a match.
 * @param {Array<string|RegExp|((url: string) => boolean)>} rules
 */
// Header text for a blocked URL: the origin plus what the matching rule itself says (never a path, query or
// fragment taken from the page), and "…" when the URL goes on past it.
const more = x => x.pathname !== '/' || !!x.search || !!x.hash;
const originView = x => x.origin + (more(x) ? '/…' : '');
// An http(s) URL, or the creator's URL of a blob: URL; null otherwise.
const httpUrl = u => {
  let x; try { x = new URL(u); if (x.protocol === 'blob:') x = new URL(x.pathname); } catch { return null; }
  return x.protocol === 'http:' || x.protocol === 'https:' ? x : null;
};
const originOf = u => { const x = httpUrl(u); return x ? originView(x) : ''; };
export function blockMatcher(rules = []) {
  const entries = rules.map(p => {
    if (typeof p === 'function') return { fn: p, view: originView };
    if (p instanceof RegExp) return { fn: u => { p.lastIndex = 0; return p.test(u); }, view: originView };
    if (typeof p !== 'string' || !p.trim()) return null;
    const s = p.trim();
    if (s.startsWith('/')) {
      const lp = s.toLowerCase();
      return { fn: u => { try { return new URL(u).pathname.toLowerCase().startsWith(lp); } catch { return false; } },
        view: x => x.origin + s + (x.pathname.length > s.length || x.search || x.hash ? '…' : '') };
    }
    const lp = normUrl(s).toLowerCase();
    // An origin-only rule ("https://login.example.com") covers that whole origin, and only that origin.
    try {
      const x = new URL(lp);
      if (x.pathname === '/' && !x.search && !x.hash && !s.endsWith('/')) { const o = x.origin; return { fn: u => { try { return new URL(u).origin.toLowerCase() === o; } catch { return false; } }, view: originView }; }
    } catch {}
    const shown = normUrl(s);
    return { fn: u => u.toLowerCase().startsWith(lp), view: (x, n) => shown + (n.length > shown.length ? '…' : '') };
  }).filter(Boolean);
  const fns = entries.map(e => e.fn);
  // A rule that throws counts as a match (fail closed); lenient() (internal) does not count it.
  const test = (u, onThrow) => {
    if (!u || !fns.length) return false;
    const n = normUrl(u);
    return fns.some(f => { try { return !!f(n); } catch { return onThrow; } });
  };
  const match = u => test(u, true);
  match.lenient = u => test(u, false);
  match.size = fns.length;
  // Header text for a blocked http(s) or blob: URL (see originView); '' when it is not blocked, neither of those (a blob: URL with an
  // opaque origin included) or unparseable.
  match.view = u => {
    if (!u || !fns.length) return '';
    const n = normUrl(u); const x = httpUrl(n); if (!x) return '';
    for (const e of entries) { let hit; try { hit = !!e.fn(n); } catch { hit = true; } if (hit) return e.view(x, n); }
    return '';
  };
  return match;
}

// Schemes whose path is kept; any other scheme (data:, javascript:, mailto:, tel:...) loses everything after the colon.
const PATH_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:', 'file:', 'about:', 'blob:', 'chrome:', 'chrome-extension:']);
/**
 * Always removes URL credentials. Unless fullUrls is set, also hides the query string, token-like fragments
 * ("#access_token=…", "#a%3Db") and the payload of opaque URLs (data:, javascript:, mailto:...).
 */
export function cleanUrl(u, fullUrls = false) {
  if (typeof u !== 'string' || !u) return u;
  const wrap = /^(?:blob:)+/i.exec(u)?.[0];
  if (wrap) { // blob:https://host/id: the inner URL carries the origin (and maybe credentials)
    const inner = u.slice(wrap.length); let abs = /^[a-z][a-z0-9+.-]*:\/\//i.test(inner); // malformed inner URLs too: the fallback cleans them
    if (!abs) try { abs = !!new URL(inner); } catch {}
    if (abs) return wrap + cleanUrl(inner, fullUrls);
    if (wrap.length > 5) return wrap.slice(5) + cleanUrl('blob:' + inner, fullUrls); // blob:blob://u:p@h: the last blob: owns the authority
  }
  let x; try { x = new URL(u); } catch { // unparseable: credentials up to the last '@' of the authority, then query/fragment
    u = u.replace(/[\t\r\n]/g, ''); // as the URL parser does
    // Special schemes end the authority at '\' too (as browsers do); other schemes keep it in the userinfo.
    // Special schemes also skip any run of slashes after the colon ("https:///u:p@h"), as browsers do.
    u = /^(?:https?|wss?|ftp|file):/i.test(u) ? u.replace(/^([a-z][a-z0-9+.-]*:[/\\]*)[^/?#\\]*@/i, '$1') : u.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1');
    if (fullUrls) return u;
    const i = u.indexOf('#'); const h = i < 0 ? '' : u.slice(i);
    return (i < 0 ? u : u.slice(0, i)).replace(/\?.*$/s, '?…') + (/=|%3d/i.test(h) ? '#…' : h);
  }
  x.username = ''; x.password = ''; // no-op for URLs without an authority (mailto:...)
  if (!PATH_SCHEMES.has(x.protocol)) return fullUrls ? x.href : x.protocol + '…';
  if (fullUrls) return x.href;
  if (x.search) x.search = '?…';
  if (/=|%3d/i.test(x.hash)) x.hash = '#…';
  return x.href.replace('?%E2%80%A6', '?…').replace('#%E2%80%A6', '#…');
}

// The fields tap.js sends. Anything else, and any non-primitive value, is dropped: a page can call the binding with
// arbitrary (even circular or BigInt) objects.
const EVT_KEYS = ['href', 'at', 'type', 'docId', 'seq', 'ts', 'readyState', 'top', 'late', 'tag', 'id', 'text', 'masked', 'value', 'message', 'src', 'line', 'reason', 'to', 'state', 'u', 'status', 'error'];
// URL fields are kept whole so block rules see the complete URL; they are shortened only after cleaning. An event
// with a URL too long to inspect is dropped.
const URL_KEYS = ['u', 'src', 'to'];
const CAST_SLACK = 1000; // ms a screencast's first frame may be older than the start command
const CLOCK_SLACK = 1000; // ms an event's capture time may lie ahead of this process's clock
const MAX_URL = 16384;
function sanitize(evt) {
  const o = {};
  try {
    for (const k of EVT_KEYS) {
      const v = evt[k];
      if (typeof v === 'string') { if (URL_KEYS.includes(k) || k === 'href') { if (v.length > MAX_URL) return null; o[k] = v; } else o[k] = v.slice(0, 300); }
      else if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) o[k] = v;
    }
  } catch { return null; }
  return o.type ? o : null;
}

const isNavFrame = (r, page) => { try { return r.isNavigationRequest() && r.frame().page() === page; } catch { return true; } }; // unknown: may be, hold it
const frameOf = r => { try { return r.frame(); } catch { return null; } };

/**
 * @param {import('playwright-core').BrowserContext} ctx
 * @param {{ live: ReturnType<typeof import('./index.mjs').createLive>, block?: Array<string|RegExp|((url: string) => boolean)>,
 *   values?: boolean, fullUrls?: boolean, fallbackShots?: boolean, emulateFocus?: boolean, log?: (msg: string) => void }} opts
 */
export async function attachLive(ctx, { live, block = [], values = false, fullUrls = false, fallbackShots = true, emulateFocus = true, log = () => {}, _test }) {
  if (!live) throw new Error('attachLive: `live` (from createLive) is required');
  const isBlocked = blockMatcher(block);
  const clean = u => cleanUrl(u, fullUrls);
  // Titles can carry URLs too (Chromium shows "Loading <url>" before the first title): every URL in a title is
  // cleaned like any other, and a blocked one is hidden.
  const cleanTitle = t => (typeof t !== 'string' ? '' : t.replace(/\b(?:blob:)?(?:[a-z][a-z0-9+.-]*:\/\/|(?:about|blob|data|javascript|mailto|tel|sms):)\S+/gi, m => {
    const tail = /[)\]}>"'.,;:!?]*$/.exec(m)[0]; const u = m.slice(0, m.length - tail.length) || m; // "(https://x.test/a)."
    // Every candidate from the raw token down to the stripped one ("(https://a.test/reset.)" may mean ".../reset."),
    // plus the inner URL of a blob:; only the parseable ones when there are any (a throwing rule counts as a block).
    // Each candidate costs a URL parse: past a small budget (long punctuation run, many blob: wrappers) the token is
    // hidden whenever there are block rules.
    const over = m.length - u.length > 16 || /^(?:blob:){4}/i.test(m);
    let hit = false;
    if (over) hit = isBlocked.size > 0;
    else if (isBlocked.size) {
      const all = [];
      const add = s => { for (;;) { all.push(s); if (!/^blob:/i.test(s)) break; s = s.slice(5); } }; // every blob: wrapper level
      for (let s = m; ; s = s.slice(0, -1)) { add(s); if (s.length <= u.length) break; }
      const ok = all.filter(s => { try { return !!new URL(s); } catch { return false; } });
      // Parseable candidates fail closed; malformed ones still count when a rule matches them without throwing.
      hit = ok.length ? ok.some(x => isBlocked(x)) || all.some(x => !ok.includes(x) && isBlocked.lenient(x)) : all.some(x => isBlocked(x));
    }
    return (hit ? '[blocked]' : clean(u)) + (u === m ? '' : tail);
  }));
  let st = contexts.get(ctx);
  if (st?.handler) throw new Error('attachLive: this context is already attached (detach() it first)');
  if (!st) {
    st = { handler: null }; contexts.set(ctx, st);
    st.ready = (async () => {
      await ctx.exposeBinding('__e2eTap', (src, evt) => st.handler?.(src, evt));
      await ctx.addInitScript({ content: `(${tapSrc})({ late: false })` });
    })();
  }
  st.handler = RESERVED; // taken synchronously: a concurrent attachLive() on this context fails instead of racing
  try { await st.ready; } catch (e) { st.handler = null; contexts.delete(ctx); throw e; }

  // A persistent context has no browser(): assume Chromium (the only one launchPersistentChromium starts).
  const chromium = (() => { try { const b = ctx.browser(); return b ? b.browserType().name() === 'chromium' : true; } catch { return true; } })();
  const win = live.newWinId?.(); // one window per context: its tabs share it
  if (!chromium) log('frames need Chromium (CDP screencast): this context streams events only');
  const pages = new Map(); // page -> rec
  if (_test) _test.rec = page => pages.get(page); // test hook: the tab record, to hold cached state stale
  let detached = false, detaching = null;
  // Frames cost CPU: with no dashboard open nothing starts or restarts a screencast. A live without viewer counting always streams.
  const watching = () => typeof live.onViewers !== 'function' || live.viewers() > 0;

  // Only open pages of this context get a card.
  const tabOf = page => {
    let rec = pages.get(page);
    if (!rec && !detached) {
      let ok = false; try { ok = !page.isClosed() && page.context() === ctx; } catch {}
      if (!ok) return undefined;
      rec = { tabId: live.newTabId(), win, page, topDocs: 0, timers: new Set(), offs: [], pending: new Set(), done: new Set(), dirty: new Set(), responded: new WeakSet(), probes: new Map(), world: null, blocked: false, epoch: 0, liveGen: -1, hadBlock: false, vgen: 0, startSeq: 0, unblockedAt: Date.now(), token: null, in: null, chain: Promise.resolve(), castPend: new Set(), cast: null };
      pages.set(page, rec); rec.ready = attach(rec);
    }
    return rec;
  };
  // Also remembers the frames a block touched (rec.dirty): cast() waits for their next paint.
  const framesBlocked = rec => {
    let b = rec.pending.size > 0;
    for (const r of rec.pending) { const f = frameOf(r); if (f) rec.dirty.add(f); }
    for (const f of rec.page.frames()) {
      let hit; try { hit = isBlocked(f.url()); } catch { hit = isBlocked.size > 0; if (hit) recheck(rec); } // unreadable: blocked while rules exist
      if (hit) { rec.dirty.add(f); b = true; }
    }
    return b;
  };
  // Header URL of a blocked tab. When its main frame is going to (a pending navigation, newest first, through its
  // redirect chain) or showing a blocked URL: isBlocked.view() of it (origin and rule only), else its origin (a rule
  // that no longer matches); '' for a URL that is neither http(s) nor blob: with an http(s) origin. Otherwise (only an iframe is blocked, a URL cannot be read): null, the
  // URL shown before the block, or the current origin for a tab blocked since attach. Never a path read from the page.
  const blockedAt = rec => {
    let u = '';
    try {
      const main = rec.page.mainFrame();
      for (const r of [...rec.pending].reverse()) {
        if (frameOf(r) !== main) continue;
        try { for (let x = r; x; x = x.redirectedFrom()) if (isBlocked(x.url())) return isBlocked.view(x.url()) || originOf(x.url()); } catch {}
      }
      u = main.url(); if (isBlocked(u)) return isBlocked.view(u) || originOf(u);
    } catch {}
    return rec.blockedSinceAttach ? originOf(u) : null;
  };
  const visible = rec => !detached && !rec.closed && !rec.blocked && !framesBlocked(rec);
  // Title (and URL) are read asynchronously: publish them only if no block/unblock and no navigation happened meanwhile.
  const pubMeta = (rec, withUrl = false) => {
    const g = rec.epoch; let url; try { url = rec.page.url(); } catch { return; }
    rec.page.title().then(title => {
      if (g !== rec.epoch || !visible(rec) || rec.page.url() !== url) return;
      title = cleanTitle(title);
      live.update(rec.tabId, withUrl ? { url: clean(url), title } : { title });
    }).catch(() => {});
  };
  // Every block/unblock bumps rec.epoch: a capture (screencast frame, screenshot, title) started under an older
  // epoch is dropped. The screencast is stopped while blocked and restarted only once the new document has painted.
  const setBlocked = (rec, b) => {
    if (!b) rec.blockedSinceAttach = false;
    let url; if (!b) try { url = clean(rec.page.url()); } catch {} // unblock: the header leaves the blocked URL at once
    rec.blocked = b; rec.epoch++; live.block(rec.tabId, b, b ? blockedAt(rec) : url);
    if (!b) rec.unblockedAt = Date.now(); // after the run processed the unblock: tap events captured before it are dropped (3.3 c)
    if (b) { rec.hadBlock = true; retireCast(rec); }
    else { pubMeta(rec); cast(rec); }
  };
  // Unblock only once nothing blocked is committed or pending: a navigation away from a login page lifts the block
  // when the new document commits, not when its request starts.
  // A block from an unreadable frame URL is checked again shortly: nothing else would lift it on an idle page.
  const recheck = rec => {
    if (rec.recheck || detached || rec.closed) return;
    rec.recheck = setTimeout(() => { rec.timers.delete(rec.recheck); rec.recheck = null; recompute(rec); }, 1000);
    rec.recheck.unref?.(); rec.timers.add(rec.recheck);
  };
  // Still blocked: the header follows the tab (a blocked page navigating to another blocked page).
  const recompute = rec => { if (detached || rec.closed) return; const b = framesBlocked(rec); if (b !== rec.blocked) setBlocked(rec, b); else if (b) live.block(rec.tabId, true, blockedAt(rec)); };

  // The only place a screencast starts. After a block, the compositor can still hold the blocked document: the
  // screencast starts only once the current document has painted (two animation frames, confirmed), and frames
  // captured before that confirmation are dropped (rec.since, wall clock in ms, the screencast's own clock).
  // Both settle on their own after 5 s (setTimeout), so a probe stuck on a stubbed or stalled rAF is not reused forever.
  // On timeout they resolve null (not reject): the isolated world stays valid and is reused.
  const probeJs = result => `new Promise(r => { let a; const t = setTimeout(() => { cancelAnimationFrame(a); r(null); }, 5000);
    a = requestAnimationFrame(() => { a = requestAnimationFrame(() => { clearTimeout(t); r(${result}); }); }); })`;
  const PAINTED = probeJs('Date.now()');
  const RAF2 = probeJs('true'); // iframes: no clock read
  // Main-frame evaluation in an isolated world: page scripts and page.clock (fake Date and rAF) cannot touch it.
  // One world per document (loaderId), reused across retries.
  const isolated = async (rec, cdp, expression) => {
    const { frameTree: { frame } } = await cdp.send('Page.getFrameTree');
    let w = rec.world;
    if (!w || w.cdp !== cdp || w.loaderId !== frame.loaderId) {
      const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'e2ebot' });
      w = rec.world = { cdp, loaderId: frame.loaderId, contextId: executionContextId };
    }
    try {
      const r = await cdp.send('Runtime.evaluate', { expression, contextId: w.contextId, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error('evaluate failed');
      return r.result.value;
    } catch (e) { if (rec.world === w) rec.world = null; throw e; }
  };
  // At most one paint probe in flight per frame: a page that holds its animation frames does not pile them up.
  const probe = (rec, key, start) => {
    let p = rec.probes.get(key);
    if (!p) { p = start().finally(() => { if (rec.probes.get(key) === p) rec.probes.delete(key); }); p.catch(() => {}); rec.probes.set(key, p); }
    return p;
  };
  // Start and stop of a tab's screencast go through one promise chain: a stop never overtakes a start (or the reverse),
  // so the order they run in is the order they were asked in. Two safeguards:
  // - `guard` (starts only) is checked when the command is about to be issued, not when it was queued: a block, a
  //   detach or a newer pause/resume that landed meanwhile skips the start (resolves SKIPPED, nothing is sent).
  // - A command that does not settle within CMD_TIMEOUT rejects and the chain moves on. A start that answers late
  //   and is stale by then (and is the newest start) is followed by a stop, sent outside the chain.
  const CMD_TIMEOUT = 5000, SKIPPED = Symbol('skipped');
  const cdpSend = (rec, cdp, method, params, guard) => {
    const run = async () => {
      if (guard && !guard()) return SKIPPED;
      const start = method === 'Page.startScreencast', seq = start ? ++rec.startSeq : 0;
      const sent = cdp.send(method, params); sent.catch(() => {});
      let t; const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${method} timed out`)), CMD_TIMEOUT); t.unref?.(); });
      try { return await Promise.race([sent, timeout]); } catch (e) {
        if (start && /timed out/.test(String(e?.message))) sent.then(() => { if (rec.startSeq === seq && guard && !guard()) cdp.send('Page.stopScreencast').catch(() => {}); }, () => {});
        throw e;
      } finally { clearTimeout(t); }
    };
    const p = rec.chain.then(run); rec.chain = p.catch(() => {}); return p;
  };
  const shown = async f => { try { const el = await f.frameElement(); try { return await el.isVisible(); } finally { el.dispose().catch(() => {}); } } catch { return true; } }; // unknown: assume shown, it must paint
  // Every cast owns one frame listener whose closure holds that cast: a retired cast (restart, connection change, block) delivers nothing, whatever the timestamp of a late frame.
  // A cast also owns its CDP session (used only for start/stop, frames and acks): retiring the cast detaches it, so no late frame can come from it.
  const detachCast = (rec, s, stop) => {
    s.removeAllListeners?.();
    const p = (async () => { if (stop) await Promise.race([stop.catch(() => {}), sleep(2000)]); await Promise.race([s.detach().catch(() => {}), sleep(2000)]); })().then(() => { rec.castPend.delete(p); }); rec.castPend.add(p); return p;
  };
  // The stop goes through the chain (never ahead of a queued start), then the session is detached; both are bounded.
  const retireCast = rec => { const c = rec.cast; if (!c) return; c.retired = true; c.off?.(); c.off = null; rec.cast = null; if (c.cdp) detachCast(rec, c.cdp, cdpSend(rec, c.cdp, 'Page.stopScreencast')); };
  // Creates the session of the next cast through the same chain and timeout as the screencast commands. A session that arrives after its guard failed or the wait timed out is detached at once.
  const castSession = (rec, guard) => {
    const run = async () => {
      if (!guard()) return SKIPPED;
      if (_test) _test.castNext = true; // test hook: the spy does not number cast sessions
      const sent = ctx.newCDPSession(rec.page); sent.catch(() => {});
      let t; const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error('newCDPSession timed out')), CMD_TIMEOUT); t.unref?.(); });
      try { const sess = await Promise.race([sent, timeout]); if (!guard()) { detachCast(rec, sess); return SKIPPED; } return sess; } catch (e) {
        sent.then(sess => detachCast(rec, sess), () => {}); throw e;
      } finally { clearTimeout(t); }
    };
    const p = rec.chain.then(run); rec.chain = p.catch(() => {}); return p;
  };
  const castListener = (rec, cdp, c) => {
    let last = 0;
    const onFrame = fm => {
      if (c.retired || c !== rec.cast || c.cdp !== cdp) return; // a frame of a retired cast (or of another session)
      if (rec.liveGen !== rec.epoch || !watching()) return; // from before the last block/unblock
      const ts = fm.metadata?.timestamp; if (!(typeof ts === 'number' && ts * 1000 >= c.since)) return; // painted before this cast started (or unknown)
      rec.lastAny = Date.now(); if (rec.lastAny - last < (rec.castOpts ? 33 : 100)) return; /* 10 fps; ~30 while a person controls the tab with a size */ last = rec.lastAny;
      // Geometry for remote input: the frame shows the whole viewport (deviceWidth × deviceHeight CSS px) only
      // without a top offset or pinch zoom; otherwise input on it is dropped.
      const md = fm.metadata || {};
      const view = !md.offsetTop && (md.pageScaleFactor ?? 1) === 1 && md.deviceWidth > 0 && md.deviceHeight > 0 ? { w: md.deviceWidth, h: md.deviceHeight } : null;
      send(rec, fm.data, rec.epoch, view, c);
    };
    const onAny = fm => { cdp.send('Page.screencastFrameAck', { sessionId: fm.sessionId }).catch(() => {}); onFrame(fm); };
    cdp.on('Page.screencastFrame', onAny); c.off = () => { try { cdp.off('Page.screencastFrame', onAny); } catch {} };
  };
  async function cast(rec) {
    const cdp = rec.cdp; if (!cdp || rec.casting) return; // not set up yet (attach() calls cast), or already starting
    rec.casting = true; rec.castDead = null;
    let fails = 0;
    const dead = e => { if (/closed/i.test(String(e?.message))) rec.castDead = e; return null; };
    try {
      for (let i = 0; ; i++) { // until it starts, the tab is hidden or closed, or the session changes
        if (i === 40) log(`screencast not started yet for ${rec.tabId}: still waiting for a confirmed paint`);
        const g = rec.epoch;
        if (!visible(rec) || rec.cdp !== cdp || !watching()) return;
        let since = 0;
        if (rec.hadBlock) {
          const url = rec.page.url();
          await Promise.race([rec.page.waitForLoadState('load').catch(() => {}), sleep(3000)]);
          const p = await Promise.race([probe(rec, cdp, () => isolated(rec, cdp, PAINTED)).catch(dead), sleep(3000).then(() => null)]);
          if (rec.castDead) return;
          // No confirmed paint of this document (navigating, hidden, slow): try again, never start blind.
          if (typeof p !== 'number' || rec.page.url() !== url) { await sleep(i < 40 ? 200 : 2000); continue; }
          const skew = (p || Date.now()) - Date.now(); // browser clock (the screencast's) minus ours
          // Iframes paint on their own: a visible one the block touched (it left a blocked page) must paint too.
          const kids = [...rec.dirty].filter(f => f !== rec.page.mainFrame() && !f.isDetached());
          const ok = await Promise.all(kids.map(async f => !(await shown(f))
            || Promise.race([probe(rec, f, () => f.evaluate(RAF2)).then(v => v === true, () => false), sleep(1500).then(() => false)])));
          if (ok.includes(false)) { await sleep(i < 40 ? 200 : 2000); continue; }
          since = Date.now() + skew;
        }
        if (!watching()) return;
        if (g !== rec.epoch || !visible(rec) || rec.cdp !== cdp) continue;
        // A navigation committing right now makes startScreencast fail ("Not attached to an active page"): retry.
        const vg = rec.vgen;
        // The cast is an immutable identity (token of the connection and epoch, the earliest paint it may show): its frames carry it, any frame of an older cast is dropped.
        const cg = () => rec.cdp === cdp && visible(rec) && rec.epoch === g && rec.vgen === vg && watching();
        let started, cs;
        try { cs = await castSession(rec, cg); if (cs === SKIPPED) continue; } catch (e) {
          if (dead(e), rec.castDead) return;
          if (++fails >= 40) return void log(`screencast not started for ${rec.tabId}: ${String(e?.message).split('\n')[0]}`);
          await sleep(200); continue;
        }
        retireCast(rec); const c = rec.cast = { token: live.castToken?.(rec.tabId) ?? null, since: since || Date.now() - CAST_SLACK, cdp: cs, retired: false }; castListener(rec, cs, c);
        try { started = await cdpSend(rec, cs, 'Page.startScreencast', rec.castOpts || SCREENCAST, () => rec.cast === c && cg()); } catch (e) {
          if (dead(e), rec.castDead) return;
          if (++fails >= 40) return void log(`screencast not started for ${rec.tabId}: ${String(e?.message).split('\n')[0]}`);
          await sleep(200); continue;
        }
        if (started === SKIPPED) { if (rec.cast === c) retireCast(rec); continue; } // something changed while it was queued: the loop head decides again
        if (!watching()) { retireCast(rec); return; } // the last viewer left meanwhile
        // A pause or resume came while the start was in flight: its stop ran after this start. Start again (behind it in the chain).
        if (rec.vgen !== vg) { if (rec.cdp === cdp) continue; return; }
        if (g !== rec.epoch) continue;
        rec.liveGen = g; rec.dirty.clear(); return;
      }
    } finally {
      rec.casting = false;
      // A viewer arrived while this start was running (and it gave up): start again.
      if (rec.resumeAgain) { rec.resumeAgain = false; if (watching() && rec.liveGen !== rec.epoch) cast(rec).catch(() => {}); }
    }
  }
  // First viewer: every open tab starts through cast() (its block, epoch and paint rules). Last viewer gone: stop all.
  const resume = rec => { if (rec.closed || !rec.cdp) return; rec.vgen++; if (rec.casting) rec.resumeAgain = true; else { rec.lastAny = Date.now(); cast(rec).catch(() => {}); } };
  const pause = rec => {
    rec.resumeAgain = false; rec.liveGen = -1; rec.vgen++; // frames still in flight are dropped
    retireCast(rec);
  };
  const offViewers = live.onViewers?.(on => { for (const rec of pages.values()) (on ? resume : pause)(rec); });

  // Restarts the screencast with the current rec.castOpts (sharper while a person controls the tab, default again after).
  // Same guards as cast(): nothing while blocked, hidden, detached or closed; waits for a start in progress.
  // `only` (the fallback): give up if the session or the block epoch changed before the restart.
  async function recast(rec, only) {
    if (rec.recasting) { rec.recastAgain = true; return; }
    rec.recasting = true;
    try {
      do {
        rec.recastAgain = false;
        for (let i = 0; rec.casting && i < 100; i++) await sleep(50);
        const stale = () => only && (rec.cdp !== only.cdp || rec.epoch !== only.gen || rec.liveGen !== only.gen);
        // A fallback pass whose session changed gives up, unless a newer size request is pending: that one runs as a plain recast.
        let cdp = rec.cdp; if (!cdp || !visible(rec) || !watching()) return; // a later unblock starts it with the options then current
        if (stale()) { if (!rec.recastAgain) return; only = null; rec.recastAgain = false; }
        retireCast(rec);
        if (!visible(rec) || rec.cdp !== cdp || !watching()) return;
        if (stale()) { if (!rec.recastAgain) return; only = null; rec.recastAgain = false; }
        await cast(rec);
        only = null; // any later pass is a pending size request, never a fallback pass
      } while (rec.recastAgain);
    } finally { rec.recasting = false; }
  }
  const SHARP_QUALITY = 90;

  const emitNode = (rec, type, d = {}) => {
    if (detached || rec.closed || rec.blocked) return;
    if (d.url !== undefined) { if (isBlocked(d.url)) return; d.url = clean(d.url); }
    live.event(rec.tabId, { type: 'node:' + type, ts: Date.now(), ...d });
  };

  const handler = (src, raw) => {
    if (detached || !src?.page || typeof raw !== 'object' || !raw) return;
    const rec = tabOf(src.page); if (!rec || rec.closed || !rec.opened) return;
    const evt = sanitize(raw); if (!evt) return;
    if (evt.type === 'doc-start' && evt.top) rec.topDocs++;
    let frameUrl; try { frameUrl = src.frame.url(); } catch { return; } // unknown frame URL: cannot check blocks, drop it
    if (rec.blocked || isBlocked(frameUrl)) return;
    // (b) every frame and every pending blocked navigation, not the cached state; unreadable: drop.
    try { if (framesBlocked(rec)) { if (!rec.blocked) setBlocked(rec, true); return; } } catch { return; }
    // (a) the document that captured the event must not match a block rule; no href, no event.
    if (typeof evt.href !== 'string' || !evt.href || evt.href.length > MAX_URL) return;
    try { if (isBlocked(evt.href)) return; } catch { return; }
    // (c) captured before the last unblock was processed, or with a clock that cannot be right: dropped.
    if (!Number.isFinite(evt.at) || evt.at <= rec.unblockedAt || evt.at > Date.now() + CLOCK_SLACK) return;
    delete evt.href; delete evt.at;
    for (const k of URL_KEYS) if (evt[k]) {
      let abs; try { abs = new URL(evt[k], frameUrl).href; } catch { if (isBlocked.size) return; abs = evt[k]; } // unparseable: rules cannot be checked
      if (isBlocked(abs)) return; evt[k] = clean(abs).slice(0, 300);
    }
    if ('value' in evt && !values) { delete evt.value; evt.masked = true; }
    evt.url = clean(frameUrl);
    live.event(rec.tabId, evt);
    if (evt.type === 'load' && evt.top) pubMeta(rec);
  };
  st.handler = handler;

  async function attach(rec) {
    const { page, tabId } = rec;
    // The tab's record on the server comes first: nothing of this tab is announced before it knows its window and opener.
    let opener = null; try { const op = await page.opener(); if (op) opener = tabOf(op)?.tabId ?? null; } catch {}
    live.open?.(tabId, { win, opener }); rec.opened = true;
    if (detached || rec.closed) return;
    const on = (ev, fn) => { page.on(ev, fn); rec.offs.push(() => page.off(ev, fn)); };
    if (live.onInput) { const fn = ev => input(rec, ev); fn.state = inputState(rec); rec.offs.push(live.onInput(tabId, fn)); }
    const later = (ms, fn) => { if (detached || rec.closed) return; const t = setTimeout(() => { rec.timers.delete(t); fn(); }, ms); t.unref?.(); rec.timers.add(t); };
    // Re-install the tap if the new top document sent no doc-start within 50 ms (same-origin window.open reuses the
    // Window).
    const ensure = async () => { // runs from timers: it must never reject
      try {
        if (detached || rec.closed || page.isClosed()) return;
        const before = rec.topDocs; await sleep(50);
        if (detached || rec.closed || page.isClosed()) return;
        if (rec.topDocs === before && !isBlocked(page.url())) await page.evaluate(TAP_LATE).catch(() => false);
        pubMeta(rec, true);
      } catch {}
    };

    rec.blocked = rec.hadBlock = framesBlocked(rec); // also records the blocked frames in rec.dirty
    // Blocked at attach: nothing of it was streamed yet, so until it is first shown its header falls back to its origin.
    if (rec.blocked) { rec.blockedSinceAttach = true; live.block(tabId, true, blockedAt(rec)); }
    else live.update(tabId, { url: clean(page.url()) });

    // A blocked navigation request holds the tab back until it fails, or until its frame commits that URL (a
    // same-document change such as pushState does not count): the frame's own URL decides the block from then on. A response that never commits (204/205, an
    // attachment) ends it at once; anything else that never commits (superseded by another navigation) after 5 s.
    // Only that request releases its own hold.
    // Ending a request also ends the holds of the requests that redirected to it.
    const drop = r => { let hit = false; for (let x = r; x; x = (() => { try { return x.redirectedFrom(); } catch { return null; } })()) { rec.done.delete(x); hit = rec.pending.delete(x) || hit; } return hit; };
    const release = r => { if (drop(r)) recompute(rec); };
    // A redirect from a held request is held too, until it ends the same way (a blocked login redirecting to a slow
    // allowed page stays held until that page commits).
    const heldBefore = r => { try { for (let p = r.redirectedFrom(); p; p = p.redirectedFrom()) if (rec.pending.has(p)) return true; } catch { return isBlocked.size > 0; } return false; }; // unknown chain: hold it while rules exist
    on('request', r => { if (isNavFrame(r, page) && (isBlocked(r.url()) || heldBefore(r))) { rec.pending.add(r); if (!rec.blocked) setBlocked(rec, true); else live.block(tabId, true, blockedAt(rec)); } });
    on('requestfinished', r => {
      if (!rec.pending.has(r)) return;
      let redirected = false; try { redirected = !!r.redirectedTo(); } catch {}
      if (redirected) return; // its redirect is held now; the hold ends with it (or with a failure, a detach, a close)
      rec.done.add(r);
      r.response().then(async res => {
        const st = res?.status() ?? 0, cd = (await res?.headerValue('content-disposition').catch(() => null)) ?? '';
        later(st === 204 || st === 205 || /^\s*attachment/i.test(cd) ? 0 : 5000, () => release(r));
      }, () => later(5000, () => release(r)));
    });
    on('requestfailed', r => {
      release(r);
      emitNode(rec, 'requestfailed', { url: r.url(), err: r.failure()?.errorText });
    });
    on('framenavigated', f => {
      let at = ''; try { at = f.url().split('#')[0]; } catch {}
      // Committed (often before requestfinished); a navigation cannot commit before its response, so a same-document
      // URL change to the pending URL does not count.
      for (const r of [...rec.pending]) if (frameOf(r) === f && r.url() === at && rec.responded.has(r)) drop(r);
      recompute(rec);
      if (f !== page.mainFrame()) return;
      if (!rec.blocked) { live.update(tabId, { url: clean(f.url()) }); emitNode(rec, 'navigated', { url: f.url() }); }
      ensure();
    });
    on('framedetached', f => { for (const r of [...rec.pending]) if (frameOf(r) === f) drop(r); recompute(rec); });
    on('response', r => { try { if (rec.pending.has(r.request())) rec.responded.add(r.request()); } catch {} if (r.status() >= 400) emitNode(rec, 'http' + r.status(), { url: r.url() }); });
    on('popup', p => { const pr = tabOf(p); if (pr) emitNode(rec, 'popup', { opened: pr.tabId }); });
    on('close', () => { emitNode(rec, 'close'); dispose(rec); });
    // Frames already loaded when the context was attached get the tap now: attach() resolves only after this.
    const open = page.frames().filter(f => { try { return !isBlocked(f.url()); } catch { return false; } });
    await Promise.race([Promise.all(open.map(f => f.evaluate(TAP_LATE).catch(() => false))), sleep(2000)]); // a dialog stalls evaluate
    pubMeta(rec, true);
    for (const d of [400, 1500]) later(d, ensure); // initial document of popups

    if (!chromium) return;
    for (let attempt = 0; attempt < 10 && !detached && !rec.closed; attempt++) {
      let cdp = null;
      try { // 'Not attached to an active page' is a startup race: retry
        cdp = await ctx.newCDPSession(page);
        // Exactly one owner detaches a setup session. Disposal already started: dispose() adopts this late session (its
        // detach is part of rec.gone), or, if it already ended, this code detaches it. Otherwise dispose() owns it from here on.
        if (rec.closed) { await (rec.adopt ? rec.adopt(cdp) : Promise.race([cdp.detach().catch(() => {}), sleep(2000)])); return; }
        rec.setupCdp = cdp; // visible to dispose() while the setup commands run (cast() and the fallback use only rec.cdp)
        if (detached) { dispose(rec); return; }
        if (emulateFocus) { // background tabs of a headless browser stop painting: keep every page "focused"
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
          if (detached || rec.closed) { cdp.removeAllListeners?.(); if (!rec.closed) dispose(rec); return; } // dispose() detaches rec.setupCdp: no further command
          await cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
        }
        if (detached || rec.closed) { cdp.removeAllListeners?.(); if (!rec.closed) dispose(rec); return; } // disposed meanwhile: dispose() detaches it; no screencast was started
        rec.cdp = cdp; // published only now: cast() and the fallback use it
        // Returns at once if blocked (the unblock starts it); a slow paint confirmation goes on in the background.
        await Promise.race([cast(rec), sleep(5000)]);
        if (rec.castDead) { const e = rec.castDead; rec.castDead = null; throw e; } // session gone: open a new one
        break;
      } catch (e) {
        if (attempt >= 2) log(`cdp not ready ${tabId} (attempt ${attempt + 1}/10): ${e.message.split('\n')[0]}`);
        if (rec.cdp === cdp) rec.cdp = null;
        if (rec.setupCdp === cdp) rec.setupCdp = null;
        if (cdp && !rec.closed) await cdp.detach().catch(() => {}); // after dispose started, dispose() owns the detach
        if (page.isClosed()) return; await sleep(300);
      }
    }
    if (!rec.cdp || !fallbackShots || detached || rec.closed) return;
    // Static pages emit no screencast frames: after 1 s without one, restart the screencast (through recast(), which
    // sends the current picture at once, scaled by the compositor, with the current options and its own geometry; its
    // guards keep it from racing a block, an unblock's cast() or a restart for control). At most 2 per second, never
    // more than one in flight. A scaled Page.captureScreenshot would do instead, but it emulates other device
    // metrics while it shoots: the page sees devicePixelRatio change, and a visible window (--cdp) flickers.
    rec.lastAny = rec.lastAny || Date.now();
    rec.iv = setInterval(() => {
      if (page.isClosed() || detached || rec.closed) return void clearInterval(rec.iv);
      const cdp = rec.cdp;
      if (!cdp || !watching() || rec.shooting || rec.casting || rec.recasting || rec.liveGen !== rec.epoch || Date.now() - rec.lastAny < 1000) return;
      rec.lastAny = Date.now() - 500; rec.shooting = true;
      recast(rec, { cdp, gen: rec.epoch }).catch(() => {}).finally(() => { rec.shooting = false; });
    }, 250);
  }

  // Frames are dropped when captured under an older epoch, or while the tab or any of its frames is blocked or has a
  // blocked navigation in flight.
  function send(rec, b64, g, view, cast) {
    if (detached || rec.closed || rec.page.isClosed() || g !== rec.epoch || !cast || cast.retired || cast !== rec.cast) return; // a retired cast is dropped
    if (rec.blocked || framesBlocked(rec)) { if (!rec.blocked) setBlocked(rec, true); return; }
    if (live.castToken) { // hub mode: this cast belongs to the connection and privacy epoch of its token
      const cur = live.castToken(rec.tabId);
      if (!cast.token || !cur || cur.conn !== cast.token.conn || cur.ep !== cast.token.ep) { if (cur && cast.token?.conn !== cur.conn) { rec.liveGen = -1; recast(rec).catch(() => {}); } return; }
    }
    live.frame(rec.tabId, Buffer.from(b64, 'base64'), view ? { epoch: g, w: view.w, h: view.h } : null, live.castToken ? cast.token : undefined);
  }

  // Remote input from the dashboard (interactive mode; the live server or hub client validated it and checked the lease).
  // It goes only through a dedicated CDP session per tab (`rec.in`): Input.dispatch* events are trusted, reach cross-origin
  // iframes and never touch the script's page.mouse/page.keyboard state. `held` holds every button and key whose down was
  // issued and not yet proven up; `inflight` every command not yet settled. A cleanup round (ups, a fence, a wait) runs
  // when a lease ends; when it cannot get clean, one recovery with a new session runs; after that the tab is view-only.
  // Fails closed: nothing reaches a tab that is closed, blocked (or has a blocked frame or navigation in flight), whose
  // frame was captured under an older epoch, or whose lease died while the item waited.
  const INPUT_TIMEOUT = 2000;
  const within = (p, ms = INPUT_TIMEOUT) => { let t; return Promise.race([p, new Promise(r => { t = setTimeout(() => r(TIMEOUT), ms); t.unref?.(); })]).finally(() => clearTimeout(t)); };
  const TIMEOUT = Symbol('timeout');
  const NAMED = { Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Backspace: [8, 'Backspace'], Escape: [27, 'Escape'], Delete: [46, 'Delete'], ArrowLeft: [37, 'ArrowLeft'], ArrowUp: [38, 'ArrowUp'], ArrowRight: [39, 'ArrowRight'], ArrowDown: [40, 'ArrowDown'],
    Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], Shift: [16, 'ShiftLeft'], Control: [17, 'ControlLeft'], Alt: [18, 'AltLeft'], Meta: [91, 'MetaLeft'], ' ': [32, 'Space', ' '] };
  const MOD = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
  const keyParams = key => {
    const n = NAMED[key]; if (n) return { key, code: n[1], windowsVirtualKeyCode: n[0], text: n[2] };
    if ([...key].length !== 1) return null;
    const u = key.toUpperCase(), c = u.charCodeAt(0);
    if (/^[a-z]$/i.test(key)) return { key, code: 'Key' + u, windowsVirtualKeyCode: c, text: key };
    if (/^[0-9]$/.test(key)) return { key, code: 'Digit' + key, windowsVirtualKeyCode: c, text: key };
    return { key, text: key, windowsVirtualKeyCode: key.charCodeAt(0) <= 127 ? c : 0 };
  };
  const BTN = { left: 1, right: 2, middle: 4, none: 0 };
  const newIn = () => ({ cdp: null, held: new Map(), flights: new WeakMap(), creating: null, unavailable: false, gen: 0 });
  // Commands not yet settled, per session: an old round never waits on (or clears) the operations of a replacement session.
  const flight = (i, cdp) => { let f = i.flights.get(cdp); if (!f) i.flights.set(cdp, f = new Set()); return f; };
  const modifiers = i => { let m = 0; for (const h of i.held.values()) if (h.key in MOD) m |= MOD[h.key]; return m; };
  const buttons = i => { let m = 0; for (const h of i.held.values()) if (h.button) m |= BTN[h.button]; return m; };
  // Issues one command; it stays in inflight until it settles. Returns { p, entry } (p never rejects: { ok }).
  const issue = (i, cdp, method, params) => {
    const sent = cdp.send(method, params); const op = sent.then(() => true, () => false);
    const f = flight(i, cdp); f.add(op); op.then(() => f.delete(op)); return op;
  };
  // `recovery`: the replacement session of a cleanup that must still send the ups while the tab is being disposed.
  async function session(rec, { i = rec.in ||= newIn(), recovery = false } = {}) {
    if (i.unavailable || (!recovery && (detached || rec.closed)) || rec.page.isClosed()) return null;
    if (i.cdp) return i.cdp;
    const g = i.gen; // a session that arrives after its generation was invalidated (a timeout, a release) is detached at once
    i.creating ||= (async () => {
      let cdp = null;
      try {
        cdp = await ctx.newCDPSession(rec.page);
        if ((!recovery && (detached || rec.closed)) || i.gen !== g || i.unavailable) { await within(cdp.detach().catch(() => {})); return null; } // its generation was invalidated (timeout, unavailable, disposal): detached at once, never installed
        i.cdp = cdp; return cdp;
      } catch { if (cdp) await within(cdp.detach().catch(() => {})); return null; }
    })().finally(() => { i.creating = null; });
    return i.creating;
  }
  const setDown = (i, key, h) => { h.settled = false; i.held.set(key, h); return h; };
  // One round: ups for every held entry, then a fence, then wait for everything in flight. True when clean.
  async function round(rec, i, cdp) {
    const ups = [];
    for (const [k, h] of [...i.held]) {
      const afterSettle = h.settled; // the up is issued after the down settled: only then does its ack prove it up
      const params = h.button ? { type: 'mouseReleased', x: h.x ?? 0, y: h.y ?? 0, button: h.button, clickCount: 1, buttons: 0 } : { type: 'keyUp', ...keyParams(h.key) };
      if (!h.button && !params.key) { i.held.delete(k); continue; }
      ups.push(issue(i, cdp, h.button ? 'Input.dispatchMouseEvent' : 'Input.dispatchKeyEvent', params).then(ok => { if (ok && afterSettle && i.held.get(k) === h) i.held.delete(k); return ok; }));
    }
    const fence = issue(i, cdp, 'Runtime.evaluate', { expression: '0', returnByValue: true }), all = [...ups, fence];
    // A rejected up or fence ends the round at once ('failed'): recovery does not wait for the other operations or the deadline.
    const res = await Promise.race([Promise.all(all), new Promise(r => { for (const p of all) p.then(ok => { if (!ok) r(false); }); })]);
    if (res === false) return 'failed';
    const f = flight(i, cdp); while (f.size) await Promise.all([...f]);
    return res.every(Boolean) ? i.held.size === 0 : 'failed'; // 'failed': an up or the fence was rejected, this session is not trusted
  }
  async function cleanup(rec) {
    const i = rec.in;
    if (i?.cleaning) return i.cleaning; // one barrier: a handler removal, a revoke and a dispose join the same promise (also while a recovery has no session)
    if (!i || !i.cdp) { if (i?.held.size) i.held.clear(); return true; }
    return i.cleaning = (async () => {
      const cdp = i.cdp, pin = { cancelled: false }; // pinned to this session object, cancelled when it times out
      const clean = (async () => {
        for (let n = 0; n < 3 && !pin.cancelled && i.cdp === cdp; n++) {
          const r = await round(rec, i, cdp); if (r === true) return true;
          if (r === 'failed') return false; // no further round on this session: recovery
        }
        return false;
      })();
      const r = await within(clean);
      if (r === true) return true;
      pin.cancelled = true;
      return recover(rec, i, cdp);
    })().finally(() => { i.cleaning = null; });
  }
  async function recover(rec, i, from) {
    if (i.cdp !== from) return false; // the session was already replaced: a stale completion never touches the new one
    const deadline = Date.now() + INPUT_TIMEOUT, left = () => Math.max(1, deadline - Date.now()); // one deadline for detach, creation and fence
    const old = i.cdp; i.cdp = null; i.gen++;
    if (old) { old.removeAllListeners?.(); await within(old.detach().catch(() => {}), left()); }
    const held = [...i.held.values()]; i.held.clear();
    // Recovery runs even while the tab is being disposed: the ups must still reach a session before it is detached.
    const cdp = await within(session(rec, { i, recovery: true }), left());
    if (cdp === TIMEOUT) i.gen++; // a session that arrives after the deadline is detached, never installed
    let ok = false;
    if (cdp && cdp !== TIMEOUT) {
      for (const h of held) i.held.set(h.button ? 'b:' + h.button : 'k:' + h.key, { ...h, settled: true });
      ok = await within(round(rec, i, cdp), left()) === true;
    }
    if (!ok) { i.unavailable = true; i.gen++; i.held.clear(); log(`${rec.tabId}: input reset failed; this tab is view-only`); emitNode(rec, 'input', { kind: 'unavailable' }); const c = i.cdp; i.cdp = null; if (c) within(c.detach().catch(() => {})); }
    return ok;
  }
  // The first session of a lease is created within the input timeout: otherwise the take fails 'unavailable' (never a permanent busy).
  async function prepared(rec) {
    const i = rec.in ||= newIn(), c = await within(session(rec));
    if (c === TIMEOUT) { i.gen++; return 'unavailable'; } // a session that arrives later is detached (its generation is stale)
    return c ? 'ok' : (i.unavailable ? 'unavailable' : 'tab');
  }
  async function input(rec, ev) {
    const { page } = rec, alive = () => !ev.alive || ev.alive();
    if (ev.kind === 'prepare') return rec.in?.unavailable ? 'unavailable' : detached || rec.closed || page.isClosed() ? 'tab' : (await prepared(rec));
    if (ev.kind === 'release') { // the lease ended: end of control (default picture again), then buttons and keys go up, even on a now blocked page
      if (rec.castOpts) { rec.castOpts = null; recast(rec).catch(() => {}); }
      if (rec.in) rec.in.gen++; // an input still being dispatched stops before its next step
      return cleanup(rec);
    }
    // Picture size only (never reaches the page): kept even before the first paint or while blocked, so the next
    // cast() uses it; a restart now only when the tab is shown live.
    if (ev.kind === 'view') {
      if (detached || rec.closed || page.isClosed()) return;
      const o = { format: 'jpeg', quality: SHARP_QUALITY, maxWidth: ev.w, maxHeight: ev.h }, c = rec.castOpts;
      if (c && c.maxWidth === o.maxWidth && c.maxHeight === o.maxHeight) return;
      rec.castOpts = o; recast(rec).catch(() => {}); // not awaited: the queue must not wait for the restart
      return;
    }
    const i = rec.in ||= newIn(), gen = i.gen;
    // Checked again before every step that reaches the page: a block, a navigation, a release or a dead lease can land
    // while an earlier step is awaited. Every input needs the page shown live (keys and text too: never typed blind).
    const ok = () => {
      if (!alive() || detached || rec.closed || page.isClosed() || i.gen !== gen || i.unavailable) return false;
      if (rec.blocked || framesBlocked(rec)) { if (!rec.blocked) setBlocked(rec, true); return false; }
      if (rec.liveGen !== rec.epoch) return false;
      return !ev.view || ev.view.epoch === rec.epoch; // pointer input: its frame is of the current document epoch
    };
    if (!ok()) return; // a viewer's up goes through the same check: the cleanup round ends held buttons and keys
    if (ev.kind === 'reload') { await page.reload({ waitUntil: 'commit' }).catch(() => {}); return; }
    const cdp = await session(rec); if (!cdp) return;
    if (!ok()) return;
    const go = (method, params) => (ok() ? issue(i, cdp, method, params) : Promise.resolve(false)); // checked right before every browser call
    let x, y;
    if (ev.kind === 'mouse' || ev.kind === 'wheel') {
      const v = ev.view; if (!v) return;
      x = Math.min(ev.x * v.w, v.w - 1); y = Math.min(ev.y * v.h, v.h - 1);
    }
    const mouse = (type, extra = {}) => go('Input.dispatchMouseEvent', { type, x, y, modifiers: modifiers(i), buttons: buttons(i), ...extra });
    switch (ev.kind) {
      case 'mouse': {
        const key = 'b:' + ev.button;
        if (ev.action === 'move') { const held = ['left', 'middle', 'right'].find(n => i.held.has('b:' + n)); await mouse('mouseMoved', { button: held ?? 'none' }); return; }
        if (ev.action === 'down') {
          if (!ok()) return;
          const h = setDown(i, key, { button: ev.button, x, y }); // held before the command is issued
          const p = mouse('mousePressed', { button: ev.button, clickCount: ev.clicks, buttons: buttons(i) });
          p.then(() => { h.settled = true; }); await p; return;
        }
        const h = i.held.get(key); if (!h) return; // its down was dropped
        if (!h.settled) { await Promise.all([...flight(i, cdp)]); if (!ok()) return; }
        const afterSettle = h.settled;
        const ok2 = await mouse('mouseReleased', { button: ev.button, clickCount: ev.clicks, buttons: 0 });
        if (ok2 && afterSettle && i.held.get(key) === h) i.held.delete(key);
        return;
      }
      case 'wheel': await mouse('mouseMoved', { button: 'none' }); if (ok()) await mouse('mouseWheel', { deltaX: ev.dx, deltaY: ev.dy }); return;
      case 'text': await go('Input.insertText', { text: ev.text }); return;
      case 'key': {
        const kp = keyParams(ev.key), key = 'k:' + ev.key;
        if (ev.action === 'up') {
          const h = i.held.get(key); if (!h) return;
          if (!h.settled) { await Promise.all([...flight(i, cdp)]); if (!ok()) return; }
          const afterSettle = h.settled;
          const ok2 = kp ? await go('Input.dispatchKeyEvent', { type: 'keyUp', ...kp, modifiers: modifiers(i) }) : true;
          if (ok2 && afterSettle && i.held.get(key) === h) i.held.delete(key);
          return;
        }
        // A character outside the table (ç, é, €...) is typed as text; any other unknown key is dropped.
        if (!kp || (!kp.code && [...ev.key].length === 1 && kp.windowsVirtualKeyCode === 0)) { if ([...ev.key].length === 1) await go('Input.insertText', { text: ev.key }); return; }
        if (!ok()) return;
        const h = setDown(i, key, { key: ev.key });
        const p = go('Input.dispatchKeyEvent', { type: kp.text ? 'keyDown' : 'rawKeyDown', ...kp, modifiers: modifiers(i) });
        p.then(() => { h.settled = true; }); await p;
      }
    }
  }
  const inputState = rec => () => ({ unavailable: !!rec.in?.unavailable, buttons: new Set([...(rec.in?.held.values() ?? [])].filter(h => h.button).map(h => h.button)) });

  function dispose(rec) {
    if (rec.closed) return rec.gone; rec.closed = true;
    for (const off of rec.offs) off(); rec.offs = [];
    for (const t of rec.timers) clearTimeout(t); rec.timers.clear();
    clearInterval(rec.iv);
    const cdp = rec.cdp; rec.cdp = null;
    retireCast(rec); // detaches the cast session (bounded, tracked in rec.castPend)
    const setup = rec.setupCdp; rec.setupCdp = null; // a session still in setup (its commands may never settle)
    // Dispose owns every setup session from here on: its bounded detach is part of rec.gone, and a session that opens
    // later is adopted through rec.adopt (until rec.gone ends; after that its setup detaches it).
    const pend = [];
    const bounded = c => { c.removeAllListeners?.(); const p = Promise.race([c.detach().catch(() => {}), sleep(2000)]); pend.push(p); return p; };
    if (setup && setup !== cdp) bounded(setup);
    rec.adopt = bounded;
    // Not through the chain (a command that never settles would hold it): stop and detach are best effort, each bounded.
    const inp = rec.in; rec.in = null;
    rec.gone = (async () => {
      if (inp?.cdp || inp?.cleaning) { // the lease is revoked by closeTab; the cleanup barrier (a running one is joined, not repeated) ends first (bounded), then the session is detached
        // One shared deadline for the barrier (the owned cleanup/recovery promise, joined and never repeated) and the detach. A barrier that outlives it loses its input generation first: a replacement session that arrives later is detached, never installed.
        const end = Date.now() + 2 * INPUT_TIMEOUT, left = () => Math.max(1, end - Date.now());
        rec.in = inp; const r = await within((inp.cleaning ?? cleanup(rec)).catch(() => {}), left()); rec.in = null;
        if (r === TIMEOUT) inp.gen++;
        const ic = inp.cdp; ic?.removeAllListeners?.(); await within(ic?.detach().catch(() => {}), left());
      }
      if (cdp) await Promise.race([cdp.detach().catch(() => {}), sleep(2000)]);
      while (pend.length || rec.castPend.size) await Promise.all([...pend.splice(0), ...rec.castPend]); // the cast sessions' detaches, under their own 2 s deadline
      rec.adopt = null;
    })();
    pages.delete(rec.page);
    live.closeTab(rec.tabId);
    return rec.gone;
  }

  const onPage = p => { tabOf(p); };
  ctx.on('page', onPage);
  await Promise.all(ctx.pages().map(p => tabOf(p)?.ready));

  return {
    /** Tab id shown on the dashboard for this page (undefined for a page this attachment does not stream). */
    tabIdOf: page => pages.get(page)?.tabId,
    /** Resolves once the page's screencast is set up (or failed). */
    ready: page => pages.get(page)?.ready ?? Promise.resolve(),
    /** Stops streaming this context: removes listeners, stops screencasts and closes its tabs on the dashboard. */
    detach() {
      return detaching ||= (async () => {
        detached = true; offViewers?.(); ctx.off('page', onPage); if (st.handler === handler) st.handler = null;
        const recs = [...pages.values()];
        await Promise.all(recs.map(dispose));
        // A tab whose setup stalls (newCDPSession, a focus command) must not hold detach: bounded wait. A setup that ends
        // later sees `detached`/`rec.closed` after each await and cleans up on its own.
        await Promise.all(recs.map(r => Promise.race([r.ready?.catch(() => {}), sleep(2000)])));
      })();
    },
  };
}
