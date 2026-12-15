// Injected into every frame (as an init script, or late with page.evaluate). Reports DOM, console and network
// activity to Node through the __e2eTap binding. Fields that look secret (passwords, even after a "show password"
// toggle, OTP, card, token...) never leave the page; other field values reach Node, which drops them unless the
// `values` option is on.
(opts) => {
  if (document.__e2eTapInstalled) return false;
  document.__e2eTapInstalled = true;
  const late = !!(opts && opts.late);
  const nowMs = Date.now.bind(Date); // saved at install: a page that replaces Date.now later cannot change `at`
  const q = []; let seq = 0, retry = null;
  const docId = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
  const flush = () => {
    while (q.length && typeof window.__e2eTap === 'function') { try { window.__e2eTap(q[0]); } catch { break; } q.shift(); }
    if (q.length && !retry) retry = setTimeout(() => { retry = null; flush(); }, 20);
  };
  const emit = (type, d = {}) => { try { q.push({ type, docId, seq: seq++, ts: performance.timeOrigin + performance.now(), ...d, href: location.href, at: nowMs() }); if (q.length > 500) q.shift(); flush(); } catch {} };
  const SECRET_NAME = /pass|pwd|secret|token|otp|one-?time|2fa|mfa|totp|cvv|cvc|card|ccnum|iban|pin(?![a-z])|pin(?=code|_|-)|ssn|api.?key/i;
  const secrets = new WeakSet();
  // Texts of the field's <label>s and of the elements its aria-labelledby points to, each checked on its own.
  const labelTexts = t => {
    try {
      const parts = [...(t.labels || [])].map(l => l.textContent);
      const ids = attr0(t, 'aria-labelledby'); const root = t.getRootNode ? t.getRootNode() : document;
      for (const id of ids.split(/\s+/).filter(Boolean)) { const el = root.getElementById ? root.getElementById(id) : document.getElementById(id); if (el) parts.push(el.textContent); }
      return parts.map(x => String(x || ''));
    } catch { return null; } // unreadable: the caller treats the field as secret
  };
  const attr0 = (t, n) => String((t.getAttribute && t.getAttribute(n)) || '');
  const isSecret = t => {
    if (!t || secrets.has(t)) return true;
    const ac = String(t.autocomplete || (t.getAttribute && t.getAttribute('autocomplete')) || '');
    const attr = n => String((t.getAttribute && t.getAttribute(n)) || '');
    let masked = true; try { const ts = getComputedStyle(t).webkitTextSecurity; masked = !!ts && ts !== 'none'; } catch {} // unreadable style: secret
    const labels = labelTexts(t);
    const s = t.type === 'password' || masked || labels === null || /password|one-time-code|cc-/i.test(ac)
      || [t.name, t.id, attr('placeholder'), attr('aria-label'), ...(labels || [])].some(x => x && SECRET_NAME.test(String(x)));
    if (s) secrets.add(t); // stays secret if a "show password" toggle later turns it into type=text
    return s;
  };
  const isField = t => t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
  // No text for fields, <option>s (a select's choices) or elements that contain fields (their text can include values).
  const hasField = t => { try { return !!(t.querySelector && t.querySelector('input,textarea,select,[contenteditable]')); } catch { return true; } };
  const tgt = e => { const t = e.target || {}; return { tag: t.tagName, id: t.id, text: isField(t) || t.tagName === 'OPTION' || hasField(t) ? '' : String(t.innerText || '').slice(0, 40) }; };
  const str = x => { try { return typeof x === 'string' ? x : String(x); } catch { return Object.prototype.toString.call(x); } };
  emit('doc-start', { readyState: document.readyState, top: window === window.top, late });
  document.addEventListener('readystatechange', () => emit('readystatechange', { readyState: document.readyState }));
  document.addEventListener('DOMContentLoaded', () => emit('DOMContentLoaded'));
  const top = window === window.top;
  if (document.readyState === 'complete') emit('load', { top }); else addEventListener('load', () => emit('load', { top }));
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
  const abs = u => { try { return new URL(u, document.baseURI).href; } catch { return str(u); } };
  const of = window.fetch;
  if (of) window.fetch = function (i) {
    let u = ''; try { u = abs(i && i.url || i); } catch {}
    if (!u) return of.apply(this, arguments); // URL unknown: it cannot be checked against block rules, so no event
    emit('fetch-start', { u });
    return of.apply(this, arguments).then(r => { emit('fetch-end', { u, status: r.status }); return r; }, e => { emit('fetch-end', { u, error: str(e).slice(0, 100) }); throw e; });
  };
  const xo = XMLHttpRequest.prototype.open; const xhrEnd = new WeakMap(); // one loadend listener per XHR, even if reopened
  XMLHttpRequest.prototype.open = function (m, u) {
    const url = abs(u); emit('xhr-start', { u: url });
    const prev = xhrEnd.get(this); if (prev) this.removeEventListener('loadend', prev);
    const end = () => emit('xhr-end', { u: url, status: this.status }); xhrEnd.set(this, end);
    this.addEventListener('loadend', end, { once: true });
    return xo.apply(this, arguments);
  };
  return true;
}
