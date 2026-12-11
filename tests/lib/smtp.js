// A tiny SMTP server for tests that read the mail the app sends: it accepts everything and keeps each
// raw message. Start the app with smtpEnv(smtp) so it sends here.
// For a send that fails: set `reject` on what fakeSmtp() returns and every message is refused (451) until
// it is cleared. `badLogin`: every login is refused (535), as Gmail answers a wrong app password. `gate`: a promise the server waits for before it answers a message, to hold a send open.
// `dropAfterData`: the server takes the whole message, keeps it, and hangs up without answering.
// `dropOn`: a command ('MAIL', 'RCPT', 'DATA') the server hangs up on a moment after getting it, without
// answering: the connection is lost before any of the message was sent.
import net from 'node:net';

export function fakeSmtp() {
  const mails = [];
  const box = { mails, reject: false, badLogin: false, gate: null, dropAfterData: false, dropOn: null };
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    let buf = '';
    let inData = false;
    let msg = '';
    sock.write('220 qa ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            mails.push(msg);
            msg = '';
            if (box.dropAfterData) sock.destroy();
            else sock.write('250 OK queued\r\n');
          } else msg += `${line.startsWith('..') ? line.slice(1) : line}\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (box.dropOn === cmd) {
          setTimeout(() => sock.destroy(), 150);
          return;
        }
        if (cmd === 'EHLO') sock.write('250-qa\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n');
        else if (cmd === 'HELO') sock.write('250 qa\r\n');
        else if (cmd === 'AUTH') sock.write(box.badLogin ? '535 5.7.8 Username and Password not accepted\r\n' : '235 2.7.0 OK\r\n');
        else if (cmd === 'MAIL') Promise.resolve(box.gate).then(() => sock.write(box.reject ? '451 4.3.0 try again later\r\n' : '250 OK\r\n'));
        else if (cmd === 'DATA') { inData = true; sock.write('354 go\r\n'); }
        else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 OK\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(Object.assign(box, { server, port: server.address().port }))));
}

export const smtpEnv = (smtp) => ({
  SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false', SMTP_USER: 'qa', SMTP_PASSWORD: 'qa', EMAIL_FROM: 'qa@test.local',
});

// The bytes of one base64 attachment (by file-name pattern) in a raw MIME message, or null.
export function attachmentBytes(raw, nameRe) {
  const lines = raw.split('\n');
  const at = lines.findIndex((l) => nameRe.test(l));
  if (at < 0) return null;
  let start = at;
  while (start < lines.length && lines[start].trim() !== '') start++;
  const body = [];
  for (let k = start + 1; k < lines.length && !lines[k].startsWith('--'); k++) body.push(lines[k].trim());
  return Buffer.from(body.join(''), 'base64');
}

// The plain-text part of a raw MIME message, quoted-printable decoded.
export function plainText(raw) {
  const m = raw.match(/Content-Type: text\/plain[\s\S]*?\n\n([\s\S]*?)\n--/);
  if (!m) return '';
  return m[1].replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}
