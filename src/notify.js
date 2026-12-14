// Customer emails about money and servers. Sending is best-effort: a failed email is logged and never
// fails the purchase, payment or renewal that caused it.
import * as billing from './billing.js';

const userRowById = (db, id) => billing.userRowById(db, id);

const usd = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;

/** Returns notify(userId, subject, text). Does nothing when no mailer is configured. */
export function makeNotifier(db, mailer, log = console) {
  return (userId, subject, text) => {
    if (!mailer) return;
    const user = userRowById(db, userId);
    if (!user) return;
    mailer
      .send({ to: user.email, subject, text: `Hello ${user.name},\n\n${text}\n\nReviactyl billing` })
      .catch((err) => log.error('[email] not sent:', err.message));
  };
}

export function invoiceIssuedText(db, invoiceId) {
  const invoice = db.prepare('SELECT number, description, amount_cents, due_at FROM invoices WHERE id = ?').get(invoiceId);
  if (!invoice) return null;
  return {
    subject: `Invoice ${invoice.number} is due`,
    text:
      `${invoice.description}\n` +
      `Amount due: ${usd(invoice.amount_cents)}, by ${new Date(invoice.due_at).toUTCString()}.\n\n` +
      'Invoices are paid from your account balance. Add credit with a top-up code on your account page and the invoice is paid automatically.',
  };
}

/** The reminder sent shortly before an unpaid invoice is due. */
export function invoiceReminderText(db, invoiceId) {
  const text = invoiceIssuedText(db, invoiceId);
  if (!text) return null;
  return { subject: `Reminder: ${text.subject.replace(' is due', ' is due soon')}`, text: text.text };
}

export const paymentReceivedText = ({ addedCents, invoicesPaid }) => ({
  subject: 'Payment received',
  text:
    `${usd(addedCents)} was added to your balance` +
    (invoicesPaid > 0 ? ` and paid ${invoicesPaid} invoice${invoicesPaid === 1 ? '' : 's'}.` : '.') +
    '\n\nYour server is restored or created automatically when its invoice is paid.',
});

export const serverSuspendedText = () => ({
  subject: 'Your server was suspended',
  text:
    `Your server was suspended because an invoice is overdue. Your files and data are kept for ${billing.SUSPENDED_DATA_DAYS} days. ` +
    `If the invoice is not paid within that time, the server is deleted. Add credit with a top-up code on your account page; ` +
    'the invoice is then paid and your server is restored with its data.',
});

export const serverDeletedText = () => ({
  subject: 'Your server was deleted',
  text:
    `Your server was deleted because it stayed suspended for ${billing.SUSPENDED_DATA_DAYS} days after an overdue invoice. ` +
    'Its files and data are gone. Paying again creates a new, empty server.',
});
