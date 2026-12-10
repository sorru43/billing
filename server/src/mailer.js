import nodemailer from 'nodemailer';
import { getSmtp, getSetting } from './settings.js';

export async function sendMail({ to, subject, text, html, attachments }) {
  const smtp = getSmtp();
  if (!smtp.host || !smtp.user) throw new Error('Email is not configured on the server (SMTP_* in server/.env).');
  // The server's 354 to DATA is where "was it sent?" stops having an answer. Before it no part of the
  // message has left, so a lost connection is a plain failure and the email is tried again. After it the
  // server may have accepted the message and its answer never arrived.
  let handedOver = false;
  const quiet = () => {};
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
    // the server's answers are read for that one line and kept nowhere
    transactionLog: true,
    logger: {
      trace: quiet,
      debug(entry, line) {
        if (entry.tnx === 'server' && /^354[ -]/.test(line)) handedOver = true;
      },
      info: quiet,
      warn: quiet,
      error: quiet,
      fatal: quiet,
    },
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
