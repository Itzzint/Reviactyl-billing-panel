// Plain-text email over SMTP, with implicit TLS or STARTTLS. No dependencies.
// A password is only sent over an encrypted connection.
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { once } from 'node:events';

/** A mailer from SMTP_* environment variables, or null when SMTP_HOST is not set (no email is sent). */
export function mailerFromEnv(env = process.env) {
  if (!env.SMTP_HOST) return null;
  const secure = env.SMTP_SECURE === 'true';
  return createMailer({
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT) || (secure ? 465 : 587),
    secure,
    user: env.SMTP_USER || undefined,
    pass: env.SMTP_PASS || undefined,
    from: env.SMTP_FROM || env.SMTP_USER,
  });
}

export function createMailer({ host, port, secure = false, user, pass, from, timeoutMs = 20000 }) {
  if (!host || !from) throw new Error('A mailer needs a host and a from address');
  const options = { host, port, secure, user, pass, from, timeoutMs };
  return {
    send: ({ to, subject, text }) => deliver(options, { to, subject, text }),
  };
}

function assertHeaderSafe(value, label) {
  if (/[\r\n]/.test(value)) throw new Error(`${label} must not contain line breaks`);
}

function buildMessage({ from, to, subject, text }) {
  const encodedSubject = /^[\x20-\x7e]*$/.test(subject)
    ? subject
    : `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
  // Dot-stuffing: a line that starts with a dot is sent with an extra dot.
  const body = text
    .split(/\r?\n/)
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    body,
  ].join('\r\n');
}

/** Reads SMTP replies (a reply ends with a line "NNN text", continuation lines use "NNN-text"). */
class Smtp {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.lines = [];
    this.waiting = [];
    this.error = null;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buffer += chunk;
      this.parse();
    });
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => this.fail(new Error('SMTP connection closed')));
  }

  fail(err) {
    this.error = this.error ?? err;
    for (const waiter of this.waiting.splice(0)) waiter.reject(this.error);
  }

  parse() {
    let end;
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end).replace(/\r$/, '');
      this.buffer = this.buffer.slice(end + 1);
      this.lines.push(line);
      if (/^\d{3} /.test(line)) {
        const reply = { code: Number(line.slice(0, 3)), text: this.lines.join('\n') };
        this.lines = [];
        this.waiting.shift()?.resolve(reply);
      }
    }
  }

  reply() {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  async expect(codes, step) {
    const reply = await this.reply();
    if (!codes.includes(reply.code)) throw new Error(`SMTP ${reply.code} at ${step}: ${reply.text}`);
    return reply;
  }

  async command(line, codes) {
    this.socket.write(`${line}\r\n`);
    return this.expect(codes, line.split(' ')[0]);
  }
}

async function deliver(options, { to, subject, text }) {
  const { host, port, secure, user, pass, from, timeoutMs } = options;
  assertHeaderSafe(from, 'From');
  assertHeaderSafe(to, 'To');
  assertHeaderSafe(subject, 'Subject');

  let socket = secure ? tlsConnect({ host, port, servername: host }) : netConnect({ host, port });
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP timed out')));
  let smtp = new Smtp(socket);
  try {
    await smtp.expect([220], 'greeting');
    const ehlo = await smtp.command('EHLO localhost', [250]);

    if (!secure && /STARTTLS/i.test(ehlo.text)) {
      await smtp.command('STARTTLS', [220]);
      const upgraded = tlsConnect({ socket, servername: host });
      await once(upgraded, 'secureConnect');
      socket = upgraded;
      smtp = new Smtp(socket);
      await smtp.command('EHLO localhost', [250]);
    }
    if (user) {
      if (!secure && socket.constructor.name !== 'TLSSocket') {
        throw new Error('The mail server does not offer STARTTLS, so the password was not sent');
      }
      const token = Buffer.from(`\0${user}\0${pass ?? ''}`, 'utf8').toString('base64');
      await smtp.command(`AUTH PLAIN ${token}`, [235]);
    }
    await smtp.command(`MAIL FROM:<${from}>`, [250]);
    await smtp.command(`RCPT TO:<${to}>`, [250, 251]);
    await smtp.command('DATA', [354]);
    socket.write(`${buildMessage({ from, to, subject, text })}\r\n.\r\n`);
    await smtp.expect([250], 'end of message');
    await smtp.command('QUIT', [221]).catch(() => {});
  } finally {
    socket.destroy();
  }
}
