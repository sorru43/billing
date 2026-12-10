import { Transform } from 'node:stream';
import nodemailer from 'nodemailer';
import { getSmtp, getSetting } from './settings.js';

export async function sendMail({ to, subject, text, html, attachments }) {
  const smtp = getSmtp();
  if (!smtp.host || !smtp.user) throw new Error('Email is not configured on the server (SMTP_* in server/.env).');
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
  // Once the whole message has gone down the wire, a lost connection no longer says it was not taken:
  // the server may have accepted it and its answer never arrived.
  let handedOver = false;
  transport.use('stream', (mail, done) => {
    mail.message.transform(() => new Transform({
      transform(chunk, encoding, next) { next(null, chunk); },
      flush(next) { handedOver = true; next(); },
    }));
    done();
  });
  const company = await getSetting('company');
  const from = company.companyName ? `"${company.companyName.replace(/"/g, '')}" <${smtp.from}>` : smtp.from;
  try {
    return await transport.sendMail({ from, to, subject, text, html, attachments });
  } catch (e) {
    // a refusal from the server (it answered with a code) is a clear no at any point
    e.mayHaveBeenSent = handedOver && !e.responseCode;
    throw e;
  }
}

export const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
