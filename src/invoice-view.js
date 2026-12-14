// Printable invoice page. Plain HTML with no scripts: the browser's print command does the rest.
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const usd = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;
const date = (ms) => (ms == null ? '—' : new Date(ms).toUTCString());

export function renderInvoice(row) {
  // amount_cents is what is still due; the discount and balance were taken off the gross amount.
  const subtotal = row.amount_cents + row.discount_cents + row.balance_cents;
  const line = (label, cents, sign = '') => `<tr><td>${esc(label)}</td><td class="num">${sign}${usd(cents)}</td></tr>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Invoice ${esc(row.number)}</title>
<style>
  body { font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #111; margin: 0; background: #f4f6fb; }
  .sheet { max-width: 760px; margin: 32px auto; background: #fff; padding: 40px; border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,.08); }
  header { display: flex; justify-content: space-between; gap: 24px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 26px; letter-spacing: -0.01em; }
  .muted { color: #666; }
  .status { display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; background: #eef2ff; color: #2b3fa8; text-transform: capitalize; }
  table { width: 100%; border-collapse: collapse; margin-top: 28px; }
  th, td { text-align: left; padding: 10px 6px; border-bottom: 1px solid #e5e7eb; }
  th { font-size: 12px; text-transform: uppercase; color: #666; letter-spacing: .05em; }
  .num { text-align: right; white-space: nowrap; }
  .total td { font-weight: 700; font-size: 17px; border-bottom: none; }
  .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-top: 24px; }
  .hint { margin-top: 32px; font-size: 13px; color: #666; }
  @media print { body { background: #fff; } .sheet { box-shadow: none; margin: 0; padding: 0; } .hint { display: none; } }
  @media (max-width: 560px) { .sheet { padding: 22px; margin: 0; border-radius: 0; } .meta { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main class="sheet">
  <header>
    <div>
      <h1>Invoice ${esc(row.number)}</h1>
      <p class="muted">Reviactyl billing</p>
    </div>
    <div><span class="status">${esc(row.status)}</span></div>
  </header>

  <div class="meta">
    <div>
      <div class="muted">Billed to</div>
      <div><strong>${esc(row.customer_name)}</strong></div>
      <div>${esc(row.email)}</div>
    </div>
    <div>
      <div>Issued: ${esc(date(row.issued_at))}</div>
      <div>Due: ${esc(date(row.due_at))}</div>
      <div>Paid: ${esc(date(row.paid_at))}</div>
    </div>
  </div>

  <table>
    <thead><tr><th>Description</th><th class="num">Amount</th></tr></thead>
    <tbody>
      <tr><td>${esc(row.description)}</td><td class="num">${usd(subtotal)}</td></tr>
      ${row.discount_cents > 0 ? line('Discount', row.discount_cents, '−') : ''}
      ${row.balance_cents > 0 ? line('Paid from account balance', row.balance_cents, '−') : ''}
      <tr class="total"><td>Amount due</td><td class="num">${usd(row.amount_cents)}</td></tr>
    </tbody>
  </table>

  <p class="hint">Use your browser's print command (Ctrl+P or Cmd+P) to save this invoice as a PDF.</p>
</main>
</body>
</html>`;
}
