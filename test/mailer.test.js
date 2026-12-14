import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createMailer } from '../src/mailer.js';

/** A minimal SMTP server that records every message it accepts. Offers no STARTTLS. */
function fakeSmtp() {
  const received = [];
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    let data = '';
    let inData = false;
    let message = '';
    socket.write('220 test ready\r\n');
    socket.on('data', (chunk) => {
      data += chunk;
      let end;
      while ((end = data.indexOf('\r\n')) >= 0) {
        const line = data.slice(0, end);
        data = data.slice(end + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            received.push(message);
            message = '';
            socket.write('250 queued\r\n');
          } else {
            message += `${line}\n`;
          }
          continue;
        }
        const [command, ...rest] = line.split(' ');
        const word = command.toUpperCase();
        if (word === 'EHLO') socket.write('250-test\r\n250 AUTH PLAIN\r\n');
        else if (word === 'AUTH') {
          const token = Buffer.from(rest[1], 'base64').toString();
          socket.write(token === '\0me@example.com\0secret' ? '235 welcome\r\n' : '535 wrong login\r\n');
        } else if (word === 'MAIL' || word === 'RCPT') socket.write('250 ok\r\n');
        else if (word === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (word === 'QUIT') socket.end('221 bye\r\n');
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, received, port: server.address().port }))
  );
}

test('a plain-text message is delivered and its subject and body arrive', async () => {
  const smtp = await fakeSmtp();
  try {
    const mailer = createMailer({ host: '127.0.0.1', port: smtp.port, from: 'billing@example.com' });
    await mailer.send({ to: 'customer@example.com', subject: 'Invoice issued', text: 'Pay it soon.\n.A line starting with a dot' });
    assert.equal(smtp.received.length, 1);
    assert.match(smtp.received[0], /Subject: Invoice issued/);
    assert.match(smtp.received[0], /To: customer@example.com/);
    assert.match(smtp.received[0], /Pay it soon\./);
    assert.match(smtp.received[0], /\.\.A line starting with a dot/, 'a leading dot is stuffed');
  } finally {
    smtp.server.close();
  }
});

test('a password is never sent over a connection without STARTTLS', async () => {
  const smtp = await fakeSmtp();
  try {
    const mailer = createMailer({ host: '127.0.0.1', port: smtp.port, from: 'billing@example.com', user: 'me@example.com', pass: 'secret' });
    await assert.rejects(mailer.send({ to: 'c@example.com', subject: 's', text: 't' }), /did not send|STARTTLS/);
    assert.equal(smtp.received.length, 0);
  } finally {
    smtp.server.close();
  }
});

test('header values cannot inject extra headers', async () => {
  const mailer = createMailer({ host: '127.0.0.1', port: 1, from: 'billing@example.com' });
  await assert.rejects(mailer.send({ to: 'a@example.com\r\nBcc: spy@example.com', subject: 's', text: 't' }), /line breaks/);
});
