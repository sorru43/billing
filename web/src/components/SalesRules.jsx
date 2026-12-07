import { useEffect, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { formatDate, useMoney } from '../auth.jsx';

// Sales rules (server rules.js). When the server refuses an invoice (409 with `problems`), this popup
// shows why and offers what the mode and the user allow:
//   block                Cancel only (change the invoice or the customer's limit)
//   warn                 Save anyway (the request says acknowledge)
//   approval, admin      a reason + Approve & save (override)
//   approval, staff      a note + Request admin approval → waits (checks every 10 s) → Save invoice (approvalId)
// `refusal`: the 409 body; `sent`: the invoice that was sent (asked to be approved as it is);
// `resend(extra)`: save again with extra fields; `editId`: the invoice being edited.
// `onRemoveLines(lineNumbers)`: drop the lines a licence check stopped (quick fix), when the screen allows it.
// `lineLabel(n)`: the row number on the screen for the server's line n (blank rows are not sent).
export function SalesRulePopup({ refusal, sent, editId, resend, onClose, onRemoveLines, lineLabel = (n) => n }) {
  const money = useMoney();
  const problems = refusal?.problems || [];
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [approval, setApproval] = useState(null); // { id, status, decisionNote }
  const [busy, setBusy] = useState('');
  const timer = useRef(null);

  const check = async (id = approval?.id) => {
    if (!id) return;
    try {
      const { data } = await api.get(`/rule-approvals/${id}`);
      setApproval({ id, status: data.status, decisionNote: data.decisionNote });
    } catch (e) {
      toast.error(e.message);
    }
  };
  useEffect(() => {
    if (approval?.status !== 'requested') return undefined;
    timer.current = setInterval(() => check(), 10000);
    return () => clearInterval(timer.current);
  }, [approval?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  // Saving with the approval was refused (expired, used, the invoice changed, someone else's): say so and
  // offer to ask again.
  useEffect(() => {
    if (refusal?.approvalProblem) setApproval((a) => (a ? { ...a, status: 'invalid', problem: refusal.message } : a));
  }, [refusal]);

  if (!refusal) return null;
  const rules = [...new Set(problems.map((p) => p.rule))];
  const warnRules = problems.filter((p) => p.mode === 'warn').map((p) => p.rule);
  const send = async (extra) => {
    setBusy('save');
    try {
      await resend({ acknowledge: warnRules, ...extra });
    } finally {
      setBusy('');
    }
  };
  const ask = async () => {
    setBusy('ask');
    try {
      const { data, message } = await api.post('/invoices/rule-approvals', { ...sent, ...(editId ? { invoiceId: editId } : {}), note });
      setApproval({ id: data.id, status: data.status });
      toast.success(message);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy('');
    }
  };

  const describe = (p) => {
    const d = p.details || {};
    if (p.rule === 'credit_limit' && d.type === 'invoice_count') {
      return [
        ['Limit', `${d.limit} open invoice${d.limit === 1 ? '' : 's'}`],
        ['Open now', `${d.openCount}${d.pendingOpenCount ? ` (${d.pendingOpenCount} with a cheque / wire pending)` : ''}`],
        ...(d.heldCount ? [['Waiting for approval', String(d.heldCount)]] : []),
        ['This invoice', money(d.thisInvoice)],
      ];
    }
    if (p.rule === 'credit_limit') {
      return [
        ['Limit', money(d.limit)],
        ['Outstanding', money(d.outstanding)],
        ...(d.heldOwed > 0 ? [['Waiting for approval', money(d.heldOwed)]] : []),
        ['This invoice', money(d.thisInvoice)],
        ['Over by', money(d.overBy)],
        ...(d.openCount ? [['Open invoices', `${d.openCount}${d.pendingOpenCount ? ` (${d.pendingOpenCount} with a cheque / wire pending)` : ''}`]] : []),
      ];
    }
    return [];
  };
  // "View open invoices" only helps with the credit limit
  const customerId = problems.some((p) => p.rule === 'credit_limit') && sent?.customerId;
  // the server's message starts with one of the titles shown above it: show only the rest
  const lead = problems.map((p) => p.title).find((t) => t && refusal.message?.startsWith(t)) || '';
  const message = lead ? refusal.message.slice(lead.length).replace(/^[.\s]+/, '') : refusal.message;
  // two rules at once (credit limit and licence): each block gets its own heading
  const several = problems.length > 1;
  const heading = several ? `${problems.length} sales rules not met` : problems[0]?.title || 'Sales rule';
  const blockedHelp = problems.some((p) => p.mode === 'block' && p.rule === 'licence')
    ? "This invoice can't be saved: remove those lines or add the customer's licence."
    : "This invoice can't be saved. Change the invoice, or ask an admin to change the customer's limit.";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-labelledby="rule-title" data-testid="rule-popup">
      <div className="w-full max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-lg bg-white shadow-xl">
        <div className="border-b border-gray-200 px-5 py-4">
          <h2 id="rule-title" className="text-lg font-bold text-gray-950">{heading}</h2>
          {refusal.blocked && <p className="mt-1 text-sm text-red-700">{message && /can't be saved/.test(message) ? message : blockedHelp}</p>}
          {/* (an approval problem is shown once, in the approval status below) */}
          {!refusal.blocked && message && !refusal.approvalProblem && <p className="mt-1 text-sm text-gray-600" data-testid="rule-message">{message}</p>}
        </div>
        <div className="space-y-4 px-5 py-4">
          {problems.filter((p) => p.rule === 'licence').map((p, i) => (
            <div key={`lic${i}`} className="rounded-md bg-amber-50 p-3 text-sm" data-testid="licence-lines">
              {several && <p className="mb-1 font-semibold text-gray-950">{p.title}</p>}
              <ul className="space-y-1">
                {p.details.lines.map((l, k) => (
                  <li key={k}>
                    Line {lineLabel(l.line)} "{l.product}" ({l.category}) needs <b>{l.licenceType}</b>:{' '}
                    {l.status === 'missing' ? 'not on file' : <span className="text-red-700">#{l.number} expired {formatDate(l.expiry)}</span>}
                  </li>
                ))}
              </ul>
              {onRemoveLines && (
                <button type="button" onClick={() => onRemoveLines([...new Set(p.details.lines.map((l) => l.line))])}
                  className="mt-2 rounded-md border border-amber-600 px-3 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100">
                  Remove these lines
                </button>
              )}
            </div>
          ))}
          {problems.filter((p) => p.rule !== 'licence').map((p, i) => (
            <dl key={i} className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-md bg-amber-50 p-3 text-sm" data-testid="rule-problem">
              {several && <div className="col-span-2 font-semibold text-gray-950">{p.title}</div>}
              {describe(p).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-gray-600">{k}</dt>
                  <dd className={`font-medium ${k === 'Over by' ? 'text-red-700' : 'text-gray-950'}`}>{v}</dd>
                </div>
              ))}
            </dl>
          ))}
          {customerId && (
            <a href={`/admin/customers/${customerId}`} target="_blank" rel="noreferrer" className="inline-block text-sm text-purple-700 underline">
              View open invoices
            </a>
          )}

          {!refusal.blocked && refusal.canOverride && (
            <div>
              <label htmlFor="rule-reason" className="block text-sm font-medium text-gray-700">Reason (kept in the overrides report)</label>
              <input id="rule-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500}
                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm" placeholder="e.g. Customer pays on Friday" />
            </div>
          )}

          {!refusal.blocked && refusal.canRequestApproval && (!approval || ['declined', 'expired', 'used', 'invalid'].includes(approval.status)) && (
            <div>
              <label htmlFor="rule-note" className="block text-sm font-medium text-gray-700">Note for the admin (optional)</label>
              <input id="rule-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500}
                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm" />
            </div>
          )}

          {approval && (
            <p className={`rounded-md p-3 text-sm ${approval.status === 'approved' ? 'bg-emerald-50 text-emerald-800' : approval.status === 'requested' ? 'bg-gray-50 text-gray-700' : 'bg-red-50 text-red-700'}`} data-testid="approval-status">
              {approval.status === 'requested' && 'Waiting for an admin to approve… (checked every 10 seconds)'}
              {approval.status === 'approved' && `Approved${approval.decisionNote ? `: ${approval.decisionNote}` : ''}. Save the invoice now, without changing it.`}
              {approval.status === 'declined' && `Declined${approval.decisionNote ? `: ${approval.decisionNote}` : ''}.`}
              {approval.status === 'expired' && 'The approval has expired. Ask again.'}
              {approval.status === 'used' && 'This approval was already used.'}
              {approval.status === 'invalid' && `${approval.problem || 'This approval can no longer be used.'}`}
            </p>
          )}
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t border-gray-200 px-5 py-3">
          <button type="button" onClick={onClose} className="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
            Cancel
          </button>
          {!refusal.blocked && refusal.needsAcknowledge && !refusal.canOverride && !refusal.canRequestApproval && (
            <button type="button" disabled={!!busy} onClick={() => send({})} className="rounded-md bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-50">
              {busy === 'save' ? 'Saving...' : 'Save anyway'}
            </button>
          )}
          {!refusal.blocked && refusal.canOverride && (
            <button type="button" disabled={!!busy || !reason.trim()} onClick={() => send({ override: { rules, reason: reason.trim() } })}
              className="rounded-md bg-purple-600 px-4 py-2 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50">
              {busy === 'save' ? 'Saving...' : 'Approve & continue'}
            </button>
          )}
          {!refusal.blocked && refusal.canRequestApproval && (!approval || ['declined', 'expired', 'used', 'invalid'].includes(approval.status)) && (
            <button type="button" disabled={!!busy} onClick={ask} className="rounded-md bg-purple-600 px-4 py-2 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50">
              {busy === 'ask' ? 'Asking...' : approval ? 'Ask again' : 'Request admin approval'}
            </button>
          )}
          {approval?.status === 'requested' && (
            <button type="button" disabled={!!busy} onClick={() => check()} className="rounded-md border border-purple-600 px-4 py-2 text-sm font-medium text-purple-700 hover:bg-purple-50">
              Check approval
            </button>
          )}
          {approval?.status === 'approved' && (
            <button type="button" disabled={!!busy} onClick={() => send({ approvalId: approval.id })} className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
              {busy === 'save' ? 'Saving...' : 'Save invoice'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// "Credit used" bar for a customer with a limit (GET /customers/:id/credit-status). Nothing for none.
// `extra`: what this invoice adds (an edit: how much more it now owes); an edited invoice is already counted.
export function CreditBar({ customerId, extra = 0, editing = false, className = '' }) {
  const money = useMoney();
  const [st, setSt] = useState(null);
  useEffect(() => {
    setSt(null);
    if (!customerId) return undefined;
    let live = true;
    api.get(`/customers/${customerId}/credit-status`).then((r) => live && setSt(r.data)).catch(() => {});
    return () => { live = false; };
  }, [customerId]);
  if (!st || st.type === 'none' || !st.limit) return null;
  const count = st.type === 'invoice_count';
  // invoices waiting for a price approval count against the limit as the server counts them (rules.js)
  const held = count ? st.heldCount || 0 : st.heldOwed || 0;
  const used = (count ? st.openCount : st.outstanding) + held; // can be below 0: the customer is in credit
  const after = count ? used + (extra > 0 && !editing ? 1 : 0) : used + Math.max(0, extra);
  const pct = Math.max(0, Math.min(100, Math.round((after / st.limit) * 100)));
  const over = after > st.limit;
  const near = !over && pct >= 90;
  return (
    <div className={`rounded-md border p-2 text-xs ${over ? 'border-red-300 bg-red-50' : near ? 'border-amber-300 bg-amber-50' : 'border-gray-200 bg-gray-50'} ${className}`} data-testid="credit-bar">
      <div className="flex justify-between gap-2">
        <span className="font-medium text-gray-800">Credit used</span>
        <span className={over ? 'font-semibold text-red-700' : 'text-gray-700'}>
          {count ? `${used} of ${st.limit} open invoices` : `${money(Math.max(0, used))} of ${money(st.limit)}`}
          {held > 0 ? ` (${count ? held : money(held)} waiting for approval)` : ''}
          {extra > 0 && !count ? ` · with this invoice ${after < 0 ? `${money(0)} (still in credit)` : money(after)}` : ''}
        </span>
      </div>
      <div className="mt-1 h-1.5 rounded-full bg-gray-200">
        <div className={`h-1.5 rounded-full ${over ? 'bg-red-600' : near ? 'bg-amber-500' : 'bg-emerald-600'}`} style={{ width: `${pct}%` }} />
      </div>
      {over && <p className="mt-1 text-red-700">This invoice goes over the customer's credit limit.</p>}
    </div>
  );
}

// Admin: staff asking to save an invoice past a sales rule (Invoices page). Approve / Decline with a note;
// an approval is good for that exact invoice for Settings → Sales Rules → "approval valid for" minutes.
export function RuleApprovalRequests() {
  const money = useMoney();
  const [list, setList] = useState([]);
  const [notes, setNotes] = useState({});
  const [busy, setBusy] = useState('');
  const load = () => api.get('/rule-approvals').then((r) => setList(r.data)).catch(() => setList([]));
  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, []);
  const decide = async (a, approve) => {
    setBusy(a.id);
    try {
      const r = await api.post(`/rule-approvals/${a.id}/decide`, { approve, note: notes[a.id] || '' });
      toast.success(r.message);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy('');
      load();
    }
  };
  if (!list.length) return null;
  return (
    <div className="rounded-lg border border-purple-200 bg-purple-50 p-3" data-testid="rule-approvals">
      <h2 className="mb-2 text-sm font-bold text-purple-900">Approval requests ({list.length})</h2>
      <div className="divide-y divide-purple-200">
        {list.map((a) => (
          <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <div className="min-w-0">
              <p className="font-semibold text-gray-950">
                {a.customerName} · {money(a.draftTotal)}
                {a.editInvoiceNumber && <span className="ml-1 text-xs font-normal text-gray-600">(edit of {a.editInvoiceNumber})</span>}
              </p>
              <p className="text-xs text-gray-700">{(a.problems || []).map((p) => p.message).join(' | ')}</p>
              <p className="text-xs text-gray-500">
                Asked by {a.requestedByName || 'staff'} · {new Date(a.requestedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                {a.note ? ` · "${a.note}"` : ''}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input aria-label="Note" placeholder="Note (optional)" value={notes[a.id] || ''} maxLength={500}
                onChange={(e) => setNotes((n) => ({ ...n, [a.id]: e.target.value }))} className="w-40 rounded-md border border-gray-300 px-2 py-1 text-xs" />
              <button type="button" disabled={busy === a.id} onClick={() => decide(a, false)} className="rounded-md border border-gray-300 bg-white px-3 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">Decline</button>
              <button type="button" disabled={busy === a.id} onClick={() => decide(a, true)} className="rounded-md bg-purple-600 px-3 py-1 text-xs font-medium text-white hover:bg-purple-700 disabled:opacity-50">Approve</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
