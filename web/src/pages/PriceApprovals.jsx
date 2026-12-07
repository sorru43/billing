import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { useAuth, useMoney } from '../auth.jsx';
import { Loader, PageHeader } from '../components/ui.jsx';

// Pending approvals: invoices and quotations saved with a line below the minimum price by someone who may
// not sell at that price (server routes/priceApprovals.js). Approve or reject, each time with a note.
const when = (d) => (d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const tabCls = (on) => `px-4 py-2 text-sm font-semibold cursor-pointer ${on ? 'bg-purple-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`;

export default function PriceApprovals() {
  const { can } = useAuth();
  const money = useMoney();
  const [decided, setDecided] = useState(false);
  const [list, setList] = useState(null);
  const [notes, setNotes] = useState({});
  const [busy, setBusy] = useState('');

  const load = useCallback(() => {
    api.get('/price-approvals', decided ? { status: 'decided' } : undefined)
      .then((r) => setList(r.data))
      .catch((e) => {
        setList([]);
        toast.error(e.message);
      });
  }, [decided]);
  useEffect(() => {
    setList(null);
    load();
  }, [load]);

  const decide = async (a, approve) => {
    const note = (notes[a.id] || '').trim();
    if (!note) return toast.error('Add a note');
    setBusy(a.id);
    try {
      let r;
      try {
        r = await api.post(`/price-approvals/${a.id}/decide`, { approve, note });
      } catch (e) {
        // over the customer's credit limit: a warning to accept, or (the admin) an override with this note
        const mayPass = e.status === 409 && (e.body.needsAcknowledge || e.body.canOverride);
        const credit = (e.body.problems || []).find((x) => x.rule === 'credit_limit');
        if (!mayPass || !credit || !window.confirm(`${credit.title}\n${credit.message}\n\nApprove it anyway?`)) throw e;
        r = await api.post(`/price-approvals/${a.id}/decide`, { approve, note, overLimit: true });
      }
      toast.success(r.message);
      // the count beside the menu entry follows
      window.dispatchEvent(new Event('price-approvals-changed'));
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy('');
      load();
    }
    return undefined;
  };

  const linkOf = (a) => {
    if (a.kind === 'invoice') return can('invoices') ? `/admin/invoices/view/${a.documentId}` : null;
    return can('quotations') ? `/admin/quotations/view/${a.documentId}` : null;
  };

  return (
    <div className="space-y-4">
      <PageHeader title="Pending Approvals">
        <div className="inline-flex rounded-md border border-gray-300 overflow-hidden" role="tablist" aria-label="Requests">
          <button type="button" role="tab" aria-selected={!decided} className={tabCls(!decided)} onClick={() => setDecided(false)}>Waiting</button>
          <button type="button" role="tab" aria-selected={decided} className={tabCls(decided)} onClick={() => setDecided(true)}>Decided</button>
        </div>
      </PageHeader>
      <p className="text-sm text-gray-600">
        Invoices and quotations saved with a line below the minimum price. An approved invoice becomes an unpaid invoice; a rejected one is cancelled and its stock goes back.
      </p>
      {!list && <Loader className="h-40" />}
      {list && !list.length && (
        <p className="rounded-lg border border-gray-200 bg-white p-6 text-center text-sm text-gray-500" data-testid="price-approvals-empty">
          {decided ? 'Nothing decided yet.' : 'Nothing is waiting for approval.'}
        </p>
      )}
      <div className="space-y-3">
        {(list || []).map((a) => {
          const to = linkOf(a);
          const withMinimum = a.lines.some((l) => l.minimum !== undefined);
          return (
            <div key={a.id} className="rounded-lg border border-gray-200 bg-white p-4 space-y-3" data-testid="price-approval">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="font-semibold text-gray-950">
                    <span className="capitalize">{a.kind}</span>{' '}
                    {to ? <Link to={to} className="text-purple-600">{a.number}</Link> : a.number}
                    {' · '}{a.customerName} · {money(a.total)}
                  </p>
                  <p className="text-xs text-gray-500">
                    Asked by {a.requestedByName || 'staff'} · {when(a.requestedAt)}
                    {a.locationName ? ` · ${a.locationName}` : ''}
                  </p>
                  {a.note && <p className="mt-1 text-sm text-gray-700">"{a.note}"</p>}
                  {a.creditLimit && (
                    <p className="mt-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-sm text-amber-900" data-testid="approval-credit-limit">
                      Over the credit limit{a.creditLimit.blocked ? ", so it can't be approved" : ''}: {a.creditLimit.message}
                    </p>
                  )}
                </div>
                {decided && (
                  <p className={`text-sm font-semibold ${a.status === 'approved' ? 'text-emerald-700' : 'text-red-700'}`}>
                    <span className="capitalize">{a.status}</span> by {a.decidedByName || 'staff'} · {when(a.decidedAt)}
                    {a.decisionNote && <span className="block text-xs font-normal text-gray-600">"{a.decisionNote}"</span>}
                  </p>
                )}
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-gray-500">
                    <th className="pr-2 font-medium">Line</th>
                    <th className="pr-2 font-medium">Product</th>
                    <th className="pr-2 text-right font-medium">Qty</th>
                    <th className="pr-2 text-right font-medium">Price</th>
                    {withMinimum && <th className="pr-2 text-right font-medium">Minimum</th>}
                    {withMinimum && <th className="text-right font-medium">Cost</th>}
                  </tr>
                </thead>
                <tbody>
                  {a.lines.map((l, i) => (
                    <tr key={i} className="border-t border-gray-100">
                      <td className="pr-2 py-1">{l.line}</td>
                      <td className="pr-2 py-1 text-gray-950">{l.product}</td>
                      <td className="pr-2 py-1 text-right">{l.quantity}</td>
                      <td className="pr-2 py-1 text-right font-medium text-red-700">{money(l.price)}</td>
                      {withMinimum && <td className="pr-2 py-1 text-right">{money(l.minimum)}</td>}
                      {withMinimum && <td className="py-1 text-right">{money(l.cost)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
              {!decided && (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <input
                    aria-label={`Note for ${a.number}`}
                    placeholder="Note (needed)"
                    value={notes[a.id] || ''}
                    maxLength={500}
                    onChange={(e) => setNotes((n) => ({ ...n, [a.id]: e.target.value }))}
                    className="w-full sm:w-72 rounded-md border border-gray-300 px-3 py-1.5 text-sm"
                  />
                  <button type="button" disabled={busy === a.id} onClick={() => decide(a, false)} className="rounded-md border border-red-300 bg-white px-4 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">
                    Reject
                  </button>
                  <button type="button" disabled={busy === a.id} onClick={() => decide(a, true)} className="rounded-md bg-purple-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50">
                    Approve
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
