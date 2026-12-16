// Copy buttons, on the landing page and the 404 page. No dependencies, no requests.
// A link (an old one too) can carry a token in its query or fragment: never keep it in the address bar or history.
history.replaceState(null, '', location.origin + location.pathname); // absolute: a path like //host stays on this origin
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
