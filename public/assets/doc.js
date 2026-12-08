// Toolbar buttons on the generated documents (kept out of the page so the CSP can forbid inline scripts).
document.getElementById('print').onclick = () => window.print();
const flash = m => { const el = document.getElementById('copied'); el.textContent = m; setTimeout(() => el.textContent = '', 2000); };
document.getElementById('copyRich').onclick = async () => {
  const doc = document.getElementById('doc').cloneNode(true);
  doc.querySelectorAll('.no-print').forEach(n => n.remove());
  const html = doc.innerHTML;
  const text = document.getElementById('plain').value;
  await navigator.clipboard.write([new ClipboardItem({
    'text/html': new Blob([html], { type: 'text/html' }),
    'text/plain': new Blob([text], { type: 'text/plain' }) })]);
  flash('Copied — paste into Google Docs');
};
document.getElementById('copyPlain').onclick = async () => {
  await navigator.clipboard.writeText(document.getElementById('plain').value); flash('Copied');
};
