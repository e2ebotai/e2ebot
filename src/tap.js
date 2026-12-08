// Injected into every frame (as an init script, or late with page.evaluate). Reports DOM, console and network
// activity to Node through the __e2eTap binding. Fields that look secret (passwords, even after a "show password"
// toggle, OTP, card, token...) never leave the page; other field values reach Node, which drops them unless the
// `values` option is on.
(opts) => {
  if (document.__e2eTapInstalled) return false;
  document.__e2eTapInstalled = true;
  const late = !!(opts && opts.late);
  const q = []; let seq = 0, retry = null;
  const docId = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
  const flush = () => {
    while (q.length && typeof window.__e2eTap === 'function') { try { window.__e2eTap(q[0]); } catch { break; } q.shift(); }
    if (q.length && !retry) retry = setTimeout(() => { retry = null; flush(); }, 20);
  };
  const emit = (type, d = {}) => { try { q.push({ type, docId, seq: seq++, ts: performance.timeOrigin + performance.now(), ...d }); if (q.length > 500) q.shift(); flush(); } catch {} };
  const SECRET_NAME = /pass|pwd|secret|token|otp|one-?time|2fa|mfa|totp|cvv|cvc|card|ccnum|iban|pin\b|ssn|api.?key/i;
  const secrets = new WeakSet();
  const isSecret = t => {
    if (!t || secrets.has(t)) return true;
    const ac = String(t.autocomplete || (t.getAttribute && t.getAttribute('autocomplete')) || '');
    const s = t.type === 'password' || /password|one-time-code|cc-/i.test(ac) || SECRET_NAME.test((t.name || '') + ' ' + (t.id || ''));
    if (s) secrets.add(t); // stays secret if a "show password" toggle later turns it into type=text
    return s;
  };
  const isField = t => t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
  const tgt = e => { const t = e.target || {}; return { tag: t.tagName, id: t.id, text: isField(t) ? '' : String(t.innerText || '').slice(0, 40) }; };
  const str = x => { try { return typeof x === 'string' ? x : String(x); } catch { return Object.prototype.toString.call(x); } };
  emit('doc-start', { readyState: document.readyState, top: window === window.top, late });
  document.addEventListener('readystatechange', () => emit('readystatechange', { readyState: document.readyState }));
  document.addEventListener('DOMContentLoaded', () => emit('DOMContentLoaded'));
  if (document.readyState === 'complete') emit('load'); else addEventListener('load', () => emit('load'));
  addEventListener('focusin', e => { if (isField(e.target)) isSecret(e.target); }, true);
  // A "show password" toggle can flip type=password to text before the field is ever focused: remember it.
  try {
    new MutationObserver(ms => { for (const m of ms) if (m.oldValue && m.oldValue.toLowerCase() === 'password') secrets.add(m.target); })
      .observe(document, { subtree: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true });
  } catch {}
  addEventListener('click', e => emit('click', tgt(e)), true);
  for (const n of ['input', 'change']) addEventListener(n, e => {
    const t = e.target || {};
    if (isSecret(t)) return emit(n, { tag: t.tagName, id: t.id, masked: true });
    emit(n, { tag: t.tagName, id: t.id, value: str(t.isContentEditable ? t.innerText : t.value ?? '').slice(0, 40) });
  }, true);
  for (const l of ['log', 'warn', 'error']) { const o = console[l]; console[l] = function (...a) { emit('console.' + l, { text: a.map(str).join(' ').slice(0, 200) }); return o.apply(this, a); }; }
  addEventListener('error', e => emit('error', { message: str(e.message).slice(0, 200), src: e.filename, line: e.lineno }));
  addEventListener('unhandledrejection', e => emit('unhandledrejection', { reason: str(e.reason).slice(0, 200) }));
  for (const m of ['pushState', 'replaceState']) { const o = history[m]; history[m] = function (...a) { const r = o.apply(this, a); emit(m, a[2] == null ? {} : { to: str(a[2]) }); return r; }; }
  addEventListener('popstate', () => emit('popstate'));
  addEventListener('hashchange', () => emit('hashchange'));
  addEventListener('visibilitychange', () => emit('visibilitychange', { state: document.visibilityState }));
  addEventListener('beforeunload', () => emit('beforeunload'));
  const abs = u => { try { return new URL(u, location.href).href; } catch { return str(u); } };
  const of = window.fetch;
  if (of) window.fetch = function (i, init) {
    let u = ''; try { u = abs(i && i.url || i); } catch {} emit('fetch-start', { u });
    return of.apply(this, arguments).then(r => { emit('fetch-end', { u, status: r.status }); return r; }, e => { emit('fetch-end', { u, error: str(e).slice(0, 100) }); throw e; });
  };
  const xo = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) {
    const url = abs(u); emit('xhr-start', { u: url });
    this.addEventListener('loadend', () => emit('xhr-end', { u: url, status: this.status }), { once: true });
    return xo.apply(this, arguments);
  };
  return true;
}
