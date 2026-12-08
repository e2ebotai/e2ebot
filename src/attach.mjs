// Instruments a Playwright BrowserContext for the live view: one card per page, JPEG frames over CDP screencast
// (Chromium only), DOM/console/network events from tap.js, and blocked URLs (login pages, payment iframes...) that
// never stream frames or events.
import fs from 'node:fs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const tapSrc = fs.readFileSync(new URL('./tap.js', import.meta.url), 'utf8');
const contexts = new WeakMap(); // BrowserContext -> { handler, ready }: the binding and init script are registered once

const normUrl = u => { try { const x = new URL(u); x.username = ''; x.password = ''; return x.href; } catch { return String(u ?? ''); } };

/**
 * Turns block rules into a predicate. A string starting with "/" matches the URL path prefix on any host; any other
 * string is a URL prefix. Strings compare case-insensitively after URL normalisation (default port, dot segments,
 * credentials removed). A RegExp or a function receives the normalised URL. A rule that throws counts as a match.
 * @param {Array<string|RegExp|((url: string) => boolean)>} rules
 */
export function blockMatcher(rules = []) {
  const fns = rules.map(p => {
    if (typeof p === 'function') return p;
    if (p instanceof RegExp) return u => { p.lastIndex = 0; return p.test(u); };
    if (typeof p !== 'string' || !p.trim()) return null;
    const s = p.trim();
    if (s.startsWith('/')) { const lp = s.toLowerCase(); return u => { try { return new URL(u).pathname.toLowerCase().startsWith(lp); } catch { return false; } }; }
    const lp = normUrl(s).toLowerCase().replace(/\/$/, ''); // "https://login.example.com" also covers "…com/x"
    return u => u.toLowerCase().startsWith(lp);
  }).filter(Boolean);
  return u => {
    if (!u || !fns.length) return false;
    const n = normUrl(u);
    return fns.some(f => { try { return !!f(n); } catch { return true; } });
  };
}

/** Hides credentials, the query string and token-like fragments ("#access_token=…") unless fullUrls is set. */
export function cleanUrl(u, fullUrls = false) {
  if (typeof u !== 'string' || !u) return u;
  let x; try { x = new URL(u); } catch { return u.replace(/\?.*$/s, '?…'); }
  if (fullUrls) return x.href;
  x.username = ''; x.password = '';
  if (x.search) x.search = '?…';
  if (x.hash.includes('=')) x.hash = '#…';
  return x.href.replace('?%E2%80%A6', '?…').replace('#%E2%80%A6', '#…');
}

const isNavFrame = (r, page) => { try { return r.isNavigationRequest() && r.frame().page() === page; } catch { return false; } };

/**
 * @param {import('playwright-core').BrowserContext} ctx
 * @param {{ live: ReturnType<typeof import('./live-server.mjs').createLive>, block?: Array<string|RegExp|((url: string) => boolean)>,
 *   values?: boolean, fullUrls?: boolean, fallbackShots?: boolean, emulateFocus?: boolean, log?: (msg: string) => void }} opts
 */
export async function attachLive(ctx, { live, block = [], values = false, fullUrls = false, fallbackShots = true, emulateFocus = true, log = () => {} }) {
  if (!live) throw new Error('attachLive: `live` (from createLive) is required');
  const isBlocked = blockMatcher(block);
  const clean = u => cleanUrl(u, fullUrls);
  let st = contexts.get(ctx);
  if (st?.handler) throw new Error('attachLive: this context is already attached (detach() it first)');
  if (!st) {
    st = { handler: null }; contexts.set(ctx, st);
    st.ready = (async () => {
      await ctx.exposeBinding('__e2eTap', (src, evt) => st.handler?.(src, evt));
      await ctx.addInitScript({ content: `(${tapSrc})({ late: false })` });
    })();
  }
  try { await st.ready; } catch (e) { contexts.delete(ctx); throw e; }

  const chromium = (() => { try { return ctx.browser()?.browserType().name() === 'chromium'; } catch { return true; } })();
  if (!chromium) log('frames need Chromium (CDP screencast): this context streams events only');
  const pages = new Map(); // page -> rec
  let detached = false;

  const tabOf = page => {
    let rec = pages.get(page);
    if (!rec && !detached) { rec = { tabId: live.newTabId(), page, docs: new Set(), timers: new Set(), offs: [], pending: new Set(), blocked: false }; pages.set(page, rec); rec.ready = attach(rec); }
    return rec;
  };
  const framesBlocked = rec => rec.pending.size > 0 || rec.page.frames().some(f => isBlocked(f.url()));
  const setBlocked = (rec, b) => {
    rec.blocked = b; live.block(rec.tabId, b);
    if (!b) { live.update(rec.tabId, { url: clean(rec.page.url()) }); rec.page.title().then(title => !rec.blocked && !detached && !rec.closed && live.update(rec.tabId, { title })).catch(() => {}); }
  };
  // Unblock only once nothing blocked is committed or pending: a navigation away from a login page lifts the block
  // when the new document commits, not when its request starts.
  const recompute = rec => { if (detached || rec.closed) return; const b = framesBlocked(rec); if (b !== rec.blocked) setBlocked(rec, b); };

  const emitNode = (rec, type, d = {}) => {
    if (detached || rec.closed || rec.blocked) return;
    if (d.url !== undefined) { if (isBlocked(d.url)) return; d.url = clean(d.url); }
    live.event(rec.tabId, { type: 'node:' + type, ts: Date.now(), ...d });
  };

  st.handler = (src, evt) => {
    if (detached || !src?.page || typeof evt !== 'object' || !evt) return;
    const rec = tabOf(src.page); if (!rec || rec.closed) return;
    rec.docs.add(evt.docId);
    let frameUrl = ''; try { frameUrl = src.frame.url(); } catch {}
    if (rec.blocked || isBlocked(frameUrl)) return;
    for (const k of ['u', 'src', 'to']) if (typeof evt[k] === 'string' && evt[k]) {
      let abs = evt[k]; try { abs = new URL(evt[k], frameUrl).href; } catch {}
      if (isBlocked(abs)) return; evt[k] = clean(abs);
    }
    if ('value' in evt && !values) { delete evt.value; evt.masked = true; }
    evt.url = clean(frameUrl);
    live.event(rec.tabId, evt);
    if (evt.type === 'load' && evt.top) src.page.title().then(title => !rec.blocked && !detached && !rec.closed && live.update(rec.tabId, { title })).catch(() => {});
  };

  async function attach(rec) {
    const { page, tabId } = rec;
    const on = (ev, fn) => { page.on(ev, fn); rec.offs.push(() => page.off(ev, fn)); };
    const later = (ms, fn) => { const t = setTimeout(() => { rec.timers.delete(t); fn(); }, ms); rec.timers.add(t); };
    // Re-install the tap if the new document sent no doc-start within 50 ms (same-origin window.open reuses the Window).
    const ensure = async () => {
      if (detached || rec.closed || page.isClosed()) return;
      const before = rec.docs.size; await sleep(50);
      if (detached || rec.closed || page.isClosed() || rec.blocked) return;
      if (rec.docs.size === before) await page.evaluate(`(${tapSrc})({ late: true })`).catch(() => false);
      if (!detached && !rec.closed && !rec.blocked) live.update(tabId, { url: clean(page.url()), title: await page.title().catch(() => '') });
    };

    rec.blocked = page.frames().some(f => isBlocked(f.url()));
    if (rec.blocked) live.block(tabId, true); else live.update(tabId, { url: clean(page.url()) });

    on('request', r => { if (isNavFrame(r, page) && isBlocked(r.url())) { rec.pending.add(r.frame()); if (!rec.blocked) setBlocked(rec, true); } });
    on('requestfailed', r => {
      if (isNavFrame(r, page)) { rec.pending.delete(r.frame()); recompute(rec); }
      emitNode(rec, 'requestfailed', { url: r.url(), err: r.failure()?.errorText });
    });
    on('framenavigated', f => {
      rec.pending.delete(f); recompute(rec);
      if (f !== page.mainFrame()) return;
      if (!rec.blocked) { live.update(tabId, { url: clean(f.url()) }); emitNode(rec, 'navigated', { url: f.url() }); }
      ensure();
    });
    on('framedetached', f => { rec.pending.delete(f); recompute(rec); });
    on('response', r => { if (r.status() >= 400) emitNode(rec, 'http' + r.status(), { url: r.url() }); });
    on('popup', p => { const pr = tabOf(p); if (pr) emitNode(rec, 'popup', { opened: pr.tabId }); });
    on('close', () => { emitNode(rec, 'close'); dispose(rec); });
    for (const d of [0, 400, 1500]) later(d, ensure); // initial document of popups

    if (!chromium) return;
    for (let attempt = 0; attempt < 10 && !detached && !rec.closed; attempt++) {
      try { // 'Not attached to an active page' is a startup race: retry
        rec.cdp = await ctx.newCDPSession(page);
        if (emulateFocus) { // background tabs of a headless browser stop painting: keep every page "focused"
          await rec.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
          await rec.cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
        }
        let last = 0;
        rec.cdp.on('Page.screencastFrame', fm => {
          rec.cdp?.send('Page.screencastFrameAck', { sessionId: fm.sessionId }).catch(() => {});
          rec.lastAny = Date.now(); if (rec.lastAny - last < 100) return; last = rec.lastAny;
          send(rec, fm.data);
        });
        await rec.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 900, maxHeight: 700 });
        if (rec.closed && rec.cdp) { await rec.cdp.detach().catch(() => {}); rec.cdp = null; return; } // disposed meanwhile
        break;
      } catch (e) {
        if (attempt >= 2) log(`cdp not ready ${tabId} (attempt ${attempt + 1}/10): ${e.message.split('\n')[0]}`);
        await rec.cdp?.detach().catch(() => {}); rec.cdp = null;
        if (page.isClosed()) return; await sleep(300);
      }
    }
    if (!rec.cdp || !fallbackShots || detached || rec.closed) return;
    // Static pages emit no screencast frames: after 1 s without one, capture a screenshot (at most 2 per second).
    rec.lastAny = rec.lastAny || Date.now();
    rec.iv = setInterval(async () => {
      if (page.isClosed() || detached || rec.closed) return void clearInterval(rec.iv);
      if (Date.now() - rec.lastAny < 1000 || rec.blocked || rec.shooting) return;
      rec.lastAny = Date.now() - 500; rec.shooting = true;
      try {
        const r = await Promise.race([rec.cdp?.send('Page.captureScreenshot', { format: 'jpeg', quality: 55 }), sleep(2000).then(() => null)]);
        if (r) send(rec, r.data);
      } catch {} finally { rec.shooting = false; }
    }, 250);
  }

  // Frames are dropped while the tab or any of its frames is blocked, or has a blocked navigation in flight.
  function send(rec, b64) {
    if (detached || rec.closed || rec.page.isClosed()) return;
    if (rec.blocked || framesBlocked(rec)) { if (!rec.blocked) setBlocked(rec, true); return; }
    live.frame(rec.tabId, Buffer.from(b64, 'base64'));
  }

  function dispose(rec, closeTab = true) {
    if (rec.closed) return; rec.closed = true;
    for (const off of rec.offs) off(); rec.offs = [];
    for (const t of rec.timers) clearTimeout(t); rec.timers.clear();
    clearInterval(rec.iv);
    const cdp = rec.cdp; rec.cdp = null;
    if (cdp) cdp.send('Page.stopScreencast').catch(() => {}).finally(() => cdp.detach().catch(() => {}));
    pages.delete(rec.page);
    if (closeTab) live.closeTab(rec.tabId);
  }

  const onPage = p => { tabOf(p); };
  ctx.on('page', onPage);
  await Promise.all(ctx.pages().map(p => tabOf(p)?.ready));

  return {
    /** Tab id shown on the dashboard for this page. */
    tabIdOf: page => tabOf(page)?.tabId,
    /** Resolves once the page's screencast is set up (or failed). */
    ready: page => tabOf(page)?.ready ?? Promise.resolve(),
    /** Stops streaming this context: removes listeners, stops screencasts and closes its tabs on the dashboard. */
    async detach() {
      if (detached) return;
      const recs = [...pages.values()];
      for (const rec of recs) dispose(rec);
      detached = true; ctx.off('page', onPage); st.handler = null;
      await Promise.all(recs.map(r => r.ready?.catch(() => {})));
    },
  };
}
