// Settings → Email (REQ-19): the automatic customer email (on / off, what it sends, how long it waits),
// the account emails go from (a Gmail account saved here, else the server's own), a test email, and a
// link to the customer emails (pages/CustomerEmails.jsx).
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'react-toastify';
import { Mail } from 'lucide-react';
import { api } from '../api.js';
import { Field, Loader, SubmitButton, Toggle, inputCls } from './ui.jsx';

const CONTENT_CHOICES = [
  { value: 'balance', title: 'Balance only', text: 'A short email with amounts only: no invoice number, no products, no PDF.' },
  { value: 'document', title: 'The whole invoice or quote', text: 'Each new bill’s invoice as a PDF, with the balance. A new quotation for the customer is emailed as a PDF too.' },
];

// the same steps the server accepts (balanceEmail.js DELAY_CHOICES)
const WAIT_CHOICES = [
  { seconds: 0, label: 'Right away' },
  { seconds: 30, label: '30 seconds' },
  { seconds: 60, label: '1 minute' },
  { seconds: 120, label: '2 minutes' },
  { seconds: 300, label: '5 minutes' },
  { seconds: 600, label: '10 minutes' },
  { seconds: 900, label: '15 minutes' },
  { seconds: 1800, label: '30 minutes' },
  { seconds: 3600, label: '1 hour' },
];
const waitLabel = (sec) => (sec % 60 ? `${sec} seconds` : `${sec / 60} minute${sec === 60 ? '' : 's'}`);

export default function EmailSettings({ editable }) {
  const [s, setS] = useState(null);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState({});
  const load = () => api.get('/settings/email').then((r) => setS(r.data));
  useEffect(() => {
    load().catch((e) => toast.error(e.message));
  }, []);

  const put = async (body) => {
    setSaving(true);
    setErrors({});
    try {
      const r = await api.put('/settings/email', body);
      setS(r.data);
      toast.success(r.message);
    } catch (e) {
      setErrors(e.errors || {});
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };
  const wait = s ? (s.delaySeconds ?? s.defaultDelaySeconds) : null;

  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200 space-y-6" data-testid="email-settings">
      <h3 className="text-xl font-bold text-gray-950">Email</h3>
      {s === null ? (
        <Loader className="h-16" />
      ) : (
        <>
          <div className="flex items-start justify-between gap-6">
            <div>
              <p className="font-semibold text-gray-950">Email customers automatically</p>
              <p className="text-sm text-gray-500 mt-1">
                These emails go to your customers. A customer with an email address gets an email after a new bill, a payment, a bounced check, a return or a cancelled bill.
                Customers with no email address get nothing. To leave one customer out, turn it off on their record.
              </p>
              {s.testAddress && (
                <p className="text-sm text-amber-700 mt-2">On this server every customer email goes to {s.testAddress} instead of the customer.</p>
              )}
            </div>
            <Toggle name="customer-balance-emails" checked={s.customerBalanceEmails} disabled={!editable || saving} onChange={(v) => put({ customerBalanceEmails: v })} />
          </div>

          <div>
            <p className="text-sm font-medium text-gray-700 mb-2">What the email sends</p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2" role="radiogroup" aria-label="What the email sends">
              {CONTENT_CHOICES.map((m) => (
                <label key={m.value} className={`flex items-start gap-2 p-3 rounded-md border text-sm ${editable ? 'cursor-pointer' : ''} ${s.emailContent === m.value ? 'border-purple-600 bg-purple-50' : 'border-gray-200'}`}>
                  <input type="radio" name="email-content" value={m.value} checked={s.emailContent === m.value} disabled={!editable || saving}
                    onChange={() => put({ emailContent: m.value })} className="mt-0.5 accent-purple-600" />
                  <span>
                    <span className="block font-semibold text-gray-950">{m.title}</span>
                    <span className="block text-xs text-gray-500">{m.text}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <Field label="Wait before sending" htmlFor="email-delay" error={errors.delaySeconds}>
              <select id="email-delay" value={String(wait)} disabled={!editable || saving}
                onChange={(e) => put({ delaySeconds: Number(e.target.value) })} className={`${inputCls} w-48`}>
                {!WAIT_CHOICES.some((c) => c.seconds === wait) && <option value={String(wait)}>{waitLabel(wait)}</option>}
                {WAIT_CHOICES.map((c) => <option key={c.seconds} value={String(c.seconds)}>{c.label}</option>)}
              </select>
            </Field>
            <p className="text-xs text-gray-500 w-full">
              {wait === 0 ? 'Each change is emailed on its own, within a few seconds.' : 'Changes made close together go in one email.'}{' '}
              A new bill can be cancelled for 5 minutes: with a shorter wait a customer may be emailed a bill that is then cancelled (a second email corrects the balance).
            </p>
          </div>

          <SenderSettings s={s} setS={setS} editable={editable} />
          {editable && <TestEmail />}
          <div className="border-t border-gray-200 pt-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-semibold text-gray-950">Customer emails sent</p>
              <p className="text-sm text-gray-500 mt-1">Every email that went to a customer, or is waiting to go, with its status.</p>
            </div>
            <Link to="/admin/settings/customer-emails" className="inline-flex items-center gap-2 rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
              <Mail size={16} /> View customer emails
            </Link>
          </div>
        </>
      )}
    </div>
  );
}

function SenderSettings({ s, setS, editable }) {
  const [gmail, setGmail] = useState(s.sender.gmail);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState({});
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErrors({});
    try {
      const r = await api.put('/settings/email/sender', { gmail, appPassword: password });
      setS(r.data);
      setPassword('');
      toast.success(r.message);
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      const r = await api.del('/settings/email/sender');
      setS(r.data);
      setGmail('');
      setPassword('');
      toast.success(r.message);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };
  const inUse = s.sender.gmail || s.sender.serverAddress;
  return (
    <form onSubmit={save} className="border-t border-gray-200 pt-5 space-y-3" data-testid="email-sender">
      <div>
        <p className="font-semibold text-gray-950">Send emails from</p>
        <p className="text-sm text-gray-500 mt-1">
          {inUse ? <>Emails now go from <b>{inUse}</b>{s.sender.gmail ? ' (Gmail, saved here)' : ' (the server’s own account)'}.</> : 'No email account is set up yet.'}
          {' '}To send from a Gmail account, enter its address and an app password: in that Google account go to Security → 2-Step Verification → App passwords.
          The login is checked with Gmail before it is saved, and the password is kept encrypted.
        </p>
      </div>
      <fieldset disabled={!editable || busy} className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Field label="Gmail address" htmlFor="sender-gmail" error={errors.gmail}>
          <input id="sender-gmail" type="email" autoComplete="off" value={gmail} onChange={(e) => setGmail(e.target.value)} placeholder="yourshop@gmail.com" className={inputCls} />
        </Field>
        <Field label="App password (16 letters)" htmlFor="sender-password" error={errors.appPassword}>
          <input id="sender-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)}
            placeholder={s.sender.passwordSaved ? 'Saved: leave blank to keep it' : 'xxxx xxxx xxxx xxxx'} className={inputCls} />
        </Field>
      </fieldset>
      {editable && (
        <div className="flex flex-wrap justify-end gap-2">
          {s.sender.gmail && (
            <button type="button" onClick={remove} disabled={busy} className="px-4 py-2 rounded-md border border-gray-300 text-sm text-gray-700 hover:bg-gray-50">
              Remove Gmail
            </button>
          )}
          <SubmitButton isLoading={busy} isDisabled={!gmail} mode="edit">Check and save</SubmitButton>
        </div>
      )}
    </form>
  );
}

function TestEmail() {
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      toast.success((await api.post('/settings/email/test', { to })).message);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={send} className="flex flex-wrap items-end gap-3" data-testid="email-test">
      <Field label="Send a test email to" htmlFor="email-test-to">
        <input id="email-test-to" type="email" required value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@example.com" className={`${inputCls} w-72`} />
      </Field>
      <SubmitButton isLoading={busy} mode="create">Send test</SubmitButton>
    </form>
  );
}
