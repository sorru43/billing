import { useEffect, useMemo, useState } from 'react';
import { toast } from 'react-toastify';
import { Send } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney, formatDate, formatDateTime } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { ConfirmModal, DateInput, Field, Loader, Modal, PageHeader, inputCls, useDebounced } from '../components/ui.jsx';

const card = 'bg-white rounded-lg shadow p-4 space-y-3';
const th = 'px-3 py-2 text-left border-b border-gray-100 whitespace-nowrap';
const td = 'px-3 py-2 text-sm text-gray-600';
const STATUS = {
  sent: ['Sent', 'bg-green-100 text-green-800'],
  pending: ['Waiting', 'bg-amber-100 text-amber-800'],
  failed: ['Not sent', 'bg-red-100 text-red-800'],
};

// Customer Messages (REQ-21): email every customer a message applies to, or the ones ticked. The server
// decides who it applies to and writes each email out; this page picks the message, shows who gets it and
// what the first of them reads, and lists what was sent.
export default function CustomerMessages() {
  const { t } = useI18n();
  const { can } = useAuth();
  const money = useMoney();
  const [setup, setSetup] = useState(null);
  const [kind, setKind] = useState('balance');
  const [asOf, setAsOf] = useState('');
  const [idleDays, setIdleDays] = useState(60);
  const [month, setMonth] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [errors, setErrors] = useState({});
  const [list, setList] = useState(null);
  const [toAll, setToAll] = useState(true);
  const [picked, setPicked] = useState(new Set());
  const [search, setSearch] = useState('');
  const [showOthers, setShowOthers] = useState(false);
  const [preview, setPreview] = useState(undefined);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState([]);
  const [opened, setOpened] = useState(null);
  const [testAddress, setTestAddress] = useState(null);

  useEffect(() => {
    api.get('/customer-messages/templates').then((r) => {
      setSetup(r.data);
      setAsOf(r.data.today);
      setMonth(r.data.months[0]);
      setSubject(r.data.templates.balance.subject);
      setBody(r.data.templates.balance.body);
    }).catch((e) => toast.error(e.message));
    if (can('settings')) api.get('/settings/email').then((r) => setTestAddress(r.data.testAddress || null)).catch(() => {});
  }, [can]);

  const loadSent = () => api.get('/customer-messages/batches').then((r) => setSent(r.data.batches)).catch((e) => toast.error(e.message));
  useEffect(() => {
    loadSent();
  }, []);
  // while some are still going out, the counts follow
  const waiting = sent.some((b) => b.waiting > 0);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(loadSent, 5000);
    return () => clearInterval(timer);
  }, [waiting]);

  const who = useMemo(() => {
    if (kind === 'balance') return { kind, asOf };
    if (kind === 'monthly') return { kind, month };
    return { kind, idleDays };
  }, [kind, asOf, idleDays, month]);
  useEffect(() => {
    if (!setup || (kind === 'balance' && !asOf)) return;
    setList(null);
    api.get('/customer-messages/recipients', who).then((r) => {
      setList(r.data.customers);
      setPicked((p) => new Set(r.data.customers.filter((c) => c.sendable && p.has(c.id)).map((c) => c.id)));
    }).catch((e) => {
      setErrors(e.errors || {});
      toast.error(e.message);
    });
  }, [setup, who, kind, asOf]);

  const chooseKind = (k) => {
    if (!setup || k === kind) return;
    // the standard text follows the message; text the user changed stays
    const was = setup.templates[kind];
    if (subject === was.subject) setSubject(setup.templates[k].subject);
    if (body === was.body) setBody(setup.templates[k].body);
    setKind(k);
    setErrors({});
  };

  const sendable = (list || []).filter((c) => c.sendable);
  const shown = (list || [])
    .filter((c) => showOthers || c.sendable)
    .filter((c) => !search.trim() || `${c.name} ${c.email}`.toLowerCase().includes(search.trim().toLowerCase()));
  const count = toAll ? sendable.length : picked.size;
  const message = { ...who, subject, body, ...(toAll ? { all: true } : { customerIds: [...picked] }) };

  const debounced = useDebounced(JSON.stringify(message), 400);
  useEffect(() => {
    if (!setup || !list) return;
    api.post('/customer-messages/preview', JSON.parse(debounced)).then((r) => {
      setPreview(r.data);
      setErrors({});
    }).catch((e) => {
      setPreview(undefined);
      setErrors(e.errors || {});
    });
  }, [debounced, setup, list]);

  const toggle = (id) => setPicked((p) => {
    const next = new Set(p);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const shownSendable = shown.filter((c) => c.sendable);
  const allShownPicked = shownSendable.length > 0 && shownSendable.every((c) => picked.has(c.id));
  const toggleShown = () => setPicked((p) => {
    const next = new Set(p);
    shownSendable.forEach((c) => (allShownPicked ? next.delete(c.id) : next.add(c.id)));
    return next;
  });

  const send = async () => {
    setSending(true);
    try {
      const r = await api.post('/customer-messages', message);
      toast.success(r.message);
      setPicked(new Set());
      loadSent();
    } catch (e) {
      setErrors(e.errors || {});
      toast.error(e.message);
    } finally {
      setSending(false);
      setConfirming(false);
    }
  };

  if (!setup) return <Loader className="py-24" />;
  const mayCreate = can('customer_messages', 'create');

  return (
    <div className="space-y-4">
      <PageHeader title={t('nav.customer_messages', 'Customer Messages')} />
      {testAddress && (
        <p className="text-sm bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-4 py-2">
          On this server every customer email goes to {testAddress} instead of the customer.
        </p>
      )}

      <section className={card} data-testid="message-kind">
        <h2 className="font-semibold text-gray-900">1. What to send</h2>
        <div className="grid md:grid-cols-3 gap-3">
          {[
            ['balance', 'Unpaid balance', 'What each customer still owes on bills up to a date.'],
            ['come_back', "It's been a while", "To customers who haven't bought for some time."],
            ['monthly', 'Monthly breakdown', "A month's bills and payments, line by line, and the total owed."],
          ].map(([k, title, help]) => (
            <label key={k} className={`border rounded-lg p-3 cursor-pointer ${kind === k ? 'border-purple-600 bg-purple-50' : 'border-gray-200'}`}>
              <input type="radio" name="message-kind" value={k} checked={kind === k} onChange={() => chooseKind(k)} className="mr-2 accent-purple-600" />
              <b className="text-gray-900">{title}</b>
              <span className="block text-xs text-gray-500 mt-1">{help}</span>
            </label>
          ))}
        </div>
        {kind === 'monthly' && (
          <div className="max-w-xs">
            <Field label="Month" htmlFor="month" error={errors.month}>
              <select id="month" value={month} onChange={(e) => setMonth(e.target.value)} className={inputCls}>
                {setup.months.map((m) => (
                  <option key={m} value={m}>{new Date(`${m}-01T00:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}</option>
                ))}
              </select>
            </Field>
            <p className="text-xs text-gray-500 mt-1">Checks waiting to clear count as received. The total owed is at the end of the month.</p>
          </div>
        )}
        {kind === 'monthly' ? null : kind === 'balance' ? (
          <div className="max-w-xs">
            <Field label="Balance as of" htmlFor="as-of" error={errors.asOf}>
              <DateInput id="as-of" value={asOf} max={setup.today} onChange={setAsOf} />
            </Field>
            <p className="text-xs text-gray-500 mt-1">Bills dated after this day are left out. Checks waiting to clear count as paid.</p>
          </div>
        ) : (
          <div className="max-w-xs">
            <Field label="Not bought for" htmlFor="idle-days" error={errors.idleDays}>
              <select id="idle-days" value={idleDays} onChange={(e) => setIdleDays(Number(e.target.value))} className={inputCls}>
                {setup.idleDayChoices.map((d) => (
                  <option key={d} value={d}>{d === 365 ? '1 year' : `${d} days`}</option>
                ))}
              </select>
            </Field>
          </div>
        )}
      </section>

      <section className={card} data-testid="message-who">
        <h2 className="font-semibold text-gray-900">2. Who gets it</h2>
        <div className="flex flex-wrap gap-4 text-sm text-gray-700">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="radio" name="message-who" checked={toAll} onChange={() => setToAll(true)} className="accent-purple-600" />
            All customers it applies to ({list ? sendable.length : '…'})
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="radio" name="message-who" checked={!toAll} onChange={() => setToAll(false)} className="accent-purple-600" />
            Only the customers I tick ({picked.size})
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <input
            type="text"
            autoComplete="off"
            placeholder="Search customer or email..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="border border-gray-300 rounded-md px-3 py-2 w-full md:w-1/3 text-sm focus:outline-none focus:ring-2 focus:ring-purple-600"
          />
          <label className="flex items-center gap-2 text-sm text-gray-600 cursor-pointer">
            <input type="checkbox" checked={showOthers} onChange={(e) => setShowOthers(e.target.checked)} className="accent-purple-600" />
            Also show customers who won't get it ({list ? list.length - sendable.length : '…'})
          </label>
        </div>
        <div className="max-h-96 overflow-auto border border-gray-100 rounded" data-testid="message-recipients">
          <table className="min-w-full">
            <thead className="bg-gray-50 text-xs text-gray-500 uppercase sticky top-0">
              <tr>
                <th className={th}>
                  {!toAll && <input type="checkbox" aria-label="Tick all shown" checked={allShownPicked} onChange={toggleShown} className="accent-purple-600" />}
                </th>
                <th className={th}>Customer</th>
                <th className={th}>Email</th>
                <th className={th}>{kind === 'come_back' ? 'Last purchase' : 'Owes'}</th>
                <th className={th}>Note</th>
              </tr>
            </thead>
            <tbody>
              {!list && (
                <tr><td colSpan={5}><Loader size={24} className="py-6" /></td></tr>
              )}
              {list && !shown.length && (
                <tr><td colSpan={5} className="px-3 py-6 text-center text-sm text-gray-500">No customer gets this message.</td></tr>
              )}
              {shown.map((c) => (
                <tr key={c.id} className={`border-b border-gray-50 ${c.sendable ? '' : 'opacity-60'}`}>
                  <td className={td}>
                    {c.sendable && (toAll
                      ? <input type="checkbox" checked readOnly disabled aria-label={c.name} className="accent-purple-600" />
                      : <input type="checkbox" checked={picked.has(c.id)} onChange={() => toggle(c.id)} aria-label={c.name} className="accent-purple-600" />)}
                  </td>
                  <td className={`${td} text-gray-900 font-medium`}>{c.name}</td>
                  <td className={td}>{c.email || '-'}</td>
                  <td className={td}>{kind === 'come_back' ? formatDate(c.lastPurchase) : money(c.balance)}</td>
                  <td className={td}>{c.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {errors.customerIds && <p className="text-xs text-red-600">{errors.customerIds}</p>}
      </section>

      <section className={card} data-testid="message-text">
        <div className="flex flex-wrap justify-between items-center gap-2">
          <h2 className="font-semibold text-gray-900">3. The email</h2>
          <button
            type="button"
            onClick={() => {
              setSubject(setup.templates[kind].subject);
              setBody(setup.templates[kind].body);
            }}
            className="text-sm text-purple-700 hover:underline cursor-pointer"
          >
            Back to the standard text
          </button>
        </div>
        <div className="grid lg:grid-cols-2 gap-4">
          <div className="space-y-3">
            <Field label="Subject" htmlFor="message-subject" error={errors.subject}>
              <input id="message-subject" autoComplete="off" value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} className={inputCls} />
            </Field>
            <Field label="Message" htmlFor="message-body" error={errors.body}>
              <textarea id="message-body" autoComplete="off" rows={9} value={body} maxLength={5000} onChange={(e) => setBody(e.target.value)} className={inputCls} />
            </Field>
            <p className="text-xs text-gray-500">
              Filled in for each customer: {setup.placeholders.map((p) => `{${p}}`).join(' ')}
            </p>
          </div>
          <div className="border border-gray-200 rounded-lg p-3 bg-gray-50 text-sm" data-testid="message-preview">
            <p className="text-xs text-gray-500 mb-2">What the first customer gets</p>
            {preview === undefined && <p className="text-gray-500">…</p>}
            {preview === null && <p className="text-gray-500">No customer gets this message.</p>}
            {preview && (
              <>
                <p className="text-gray-600">To: {preview.customer.name} &lt;{preview.customer.email}&gt;</p>
                <p className="text-gray-900 font-semibold my-2">{preview.subject}</p>
                {/* written and escaped by the server (customerMessages.js compose) */}
                <div className="text-gray-800" dangerouslySetInnerHTML={{ __html: preview.html }} />
              </>
            )}
          </div>
        </div>
        {mayCreate && (
          <div className="flex justify-end">
            <button
              type="button"
              disabled={!count || sending || !list}
              onClick={() => setConfirming(true)}
              className="bg-purple-600 hover:bg-gray-950 disabled:bg-purple-300 disabled:cursor-not-allowed text-white px-4 py-2 rounded-md flex items-center gap-2 cursor-pointer"
            >
              <Send size={16} /> Send to {count} customer{count === 1 ? '' : 's'}
            </button>
          </div>
        )}
      </section>

      <section className={card} data-testid="message-history">
        <h2 className="font-semibold text-gray-900">Sent messages</h2>
        {!sent.length ? (
          <p className="text-sm text-gray-500">Nothing sent from here yet.</p>
        ) : (
          <table className="min-w-full">
            <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
              <tr>
                <th className={th}>When</th>
                <th className={th}>Message</th>
                <th className={th}>By</th>
                <th className={th}>Customers</th>
                <th className={th}>Sent</th>
                <th className={th}>Waiting</th>
                <th className={th}>Not sent</th>
              </tr>
            </thead>
            <tbody>
              {sent.map((b) => (
                <tr key={b.id} className="border-b border-gray-50 hover:bg-gray-50 cursor-pointer" onClick={() => setOpened(b)}>
                  <td className={td}>{formatDateTime(b.createdAt)}</td>
                  <td className={`${td} text-gray-900`}>
                    {b.subject}
                    <span className="block text-xs text-gray-500">
                      {b.kind === 'balance' && `Unpaid balance as of ${formatDate(b.asOf)}`}
                      {b.kind === 'come_back' && `Not bought for ${b.idleDays} days`}
                      {b.kind === 'monthly' && `Monthly breakdown, ${b.monthName}`}
                    </span>
                  </td>
                  <td className={td}>{b.sentBy || '-'}</td>
                  <td className={td}>{b.total}</td>
                  <td className={td}>{b.sent}</td>
                  <td className={td}>{b.waiting}</td>
                  <td className={`${td} ${b.failed ? 'text-red-700 font-semibold' : ''}`}>{b.failed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <ConfirmModal
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={send}
        isDeleting={sending}
        title={`Email ${count} customer${count === 1 ? '' : 's'}?`}
        message="Each customer gets their own email, as the preview shows. They go out over the next few minutes and can't be taken back."
        confirmLabel="Send"
        cancelLabel="Not now"
      />
      <BatchModal batch={opened} onClose={() => setOpened(null)} />
    </div>
  );
}

function BatchModal({ batch, onClose }) {
  const [messages, setMessages] = useState(null);
  const [reading, setReading] = useState(null);
  useEffect(() => {
    setMessages(null);
    setReading(null);
    if (batch) api.get(`/customer-messages/batches/${batch.id}`).then((r) => setMessages(r.data.messages)).catch((e) => toast.error(e.message));
  }, [batch]);
  return (
    <Modal isOpen={Boolean(batch)} onClose={onClose} title={batch?.subject || ''} size="5xl">
      {!messages ? (
        <Loader size={24} className="py-6" />
      ) : (
        <div className="space-y-3">
          <table className="min-w-full" data-testid="batch-messages">
            <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
              <tr>
                <th className={th}>Customer</th>
                <th className={th}>To</th>
                <th className={th}>Status</th>
                <th className={th}>Note</th>
              </tr>
            </thead>
            <tbody>
              {messages.map((m) => {
                const [label, cls] = STATUS[m.status];
                return (
                  <tr key={m.id} className="border-b border-gray-50 hover:bg-gray-50 cursor-pointer" onClick={() => setReading(m)}>
                    <td className={`${td} text-gray-900`}>{m.customerName}</td>
                    <td className={td}>{m.to}</td>
                    <td className={td}><span className={`px-2 py-0.5 rounded text-xs ${cls}`}>{label}</span></td>
                    <td className={td}>{m.note || (m.sentAt ? formatDateTime(m.sentAt) : '')}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {reading && (
            <div className="border border-gray-200 rounded-lg p-3 bg-gray-50 text-sm">
              <p className="text-gray-900 font-semibold mb-2">{reading.subject}</p>
              {reading.html
                ? <div className="text-gray-800" dangerouslySetInnerHTML={{ __html: reading.html }} />
                : <p className="whitespace-pre-wrap text-gray-800">{reading.body}</p>}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
