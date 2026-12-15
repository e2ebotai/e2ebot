// Copy buttons and the notice for old links. No dependencies, no requests.
const q = new URLSearchParams(location.search);
const old = q.has('port') || q.get('from') === 'local';
// An old link can carry #control=<token>: never keep it in the address bar or history.
history.replaceState(null, '', '/');
const upgrade = document.getElementById('upgrade');
if (old && upgrade) {
  upgrade.hidden = false;
  upgrade.scrollIntoView();
}
for (const b of document.querySelectorAll('button[data-copy]')) {
  b.addEventListener('click', async () => {
    const el = document.getElementById(b.dataset.copy);
    try {
      await navigator.clipboard.writeText(el.textContent);
      b.textContent = 'Copied';
      setTimeout(() => { b.textContent = 'Copy'; }, 1500);
    } catch {
      const r = document.createRange();
      r.selectNodeContents(el);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
    }
  });
}
