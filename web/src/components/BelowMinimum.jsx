import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { useMoney } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';

// The invoice or quotation form's lines below the minimum, told a moment after a price is typed rather than
// at the save (which decides on its own). `doc`: { invoiceId } or { quotationId }, the saved one being edited
// or converted. Returns low(line): false, or { minimum } (no number without "See cost prices").
export function useBelowMinimum(lines, doc = {}) {
  const [found, setFound] = useState(new Map()); // line key → { sig, minimum }
  const asked = useRef(0);
  const { invoiceId = null, quotationId = null } = doc;
  const sigOf = (l) => `${l.product?.id}|${l.quantity}|${l.rate}|${l.discount || 0}`;
  const checked = useMemo(
    () => lines.filter((l) => l.product && Number(l.quantity) > 0 && l.rate !== '' && l.rate !== null && Number(l.rate) >= 0)
      .map((l) => ({ key: l.key, sig: sigOf(l), productId: l.product.id, quantity: Number(l.quantity), rate: Number(l.rate), discount: Number(l.discount) || 0 })),
    [lines],
  );
  const all = JSON.stringify(checked);
  useEffect(() => {
    const mine = ++asked.current;
    const sent = JSON.parse(all);
    if (!sent.length) return undefined;
    const timer = setTimeout(() => {
      api.post('/price-approvals/check', { items: sent.map(({ key, sig, ...it }) => it), invoiceId, quotationId })
        .then((r) => mine === asked.current && setFound(new Map(r.data.lines.map((x) => [sent[x.line - 1].key, { sig: sent[x.line - 1].sig, minimum: x.minimum }]))))
        .catch(() => {}); // only a hint: the save checks
    }, 350);
    return () => clearTimeout(timer);
  }, [all, invoiceId, quotationId]);
  return (l) => {
    const f = found.get(l.key);
    return f && f.sig === sigOf(l) ? f : false;
  };
}
export function BelowMinimumNote({ low, className = '' }) {
  const { t } = useI18n();
  const money = useMoney();
  if (!low) return null;
  return (
    <p className={`text-[11px] font-semibold text-red-700 ${className}`} data-testid="line-below-minimum" role="status">
      {low.minimum === undefined ? t('inv.below_minimum', 'Below minimum price, needs approval') : `${t('inv.below_minimum_is', 'Below the minimum price')} ${money(low.minimum)}`}
    </p>
  );
}

// A line priced below the minimum (server minPrice.js). The server refuses the save (409 with
// `belowMinimum`) and this popup offers what the user may do:
//   holds "Sell below minimum price"   a note, then Save
//   everyone else                      an approver signs here (login or approval PIN) with a note, or the
//                                      document is saved as Pending approval for an approver to decide later
// Staff without "See cost prices" get the product names only: no cost, no minimum.
// `refusal`: the 409 body; `resend(extra, { pending })`: save again with `belowMinimum` added;
// `what`: 'invoice' or 'quotation'; `lineLabel(n)`: the row on the screen for the server's line n.
const field = 'mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm';
const tab = (on) => `flex-1 rounded-md px-3 py-1.5 text-sm font-medium ${on ? 'bg-purple-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`;

export function BelowMinimumPopup({ refusal, resend, onClose, what = 'invoice', lineLabel = (n) => n }) {
  const money = useMoney();
  const may = refusal?.belowMinimum;
  const [note, setNote] = useState('');
  const [way, setWay] = useState('approve'); // approve | pending
  const [by, setBy] = useState('login'); // login | pin
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [approvers, setApprovers] = useState([]);
  const [userId, setUserId] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);

  const onSpot = Boolean(may?.canApproveOnSpot);
  useEffect(() => {
    if (!onSpot) return;
    api.get('/price-approvals/approvers').then((r) => setApprovers(r.data)).catch(() => setApprovers([]));
  }, [onSpot]);

  if (!may) return null;
  const lines = refusal.problems?.find((p) => p.rule === 'min_price')?.details?.lines || [];
  const withMinimum = lines.some((l) => l.minimum !== undefined);
  const pending = !may.canSave && (way === 'pending' || !may.canApproveOnSpot);
  const signed = by === 'pin' ? Boolean(userId && pin) : Boolean(login.trim() && password);
  const ready = Boolean(note.trim()) && (may.canSave || pending || signed);

  const send = async () => {
    setBusy(true);
    const approver = by === 'pin' ? { userId, pin } : { login: login.trim(), password };
    try {
      if (may.canSave) await resend({ belowMinimum: { note: note.trim() } }, {});
      else if (pending) await resend({ belowMinimum: { note: note.trim(), pending: true } }, { pending: true });
      else await resend({ belowMinimum: { note: note.trim(), approver } }, {});
    } finally {
      setBusy(false);
      setPassword('');
      setPin('');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-labelledby="below-min-title" data-testid="below-minimum-popup">
      <form
        className="w-full max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-lg bg-white shadow-xl"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !busy) send();
        }}
      >
        <div className="border-b border-gray-200 px-5 py-4">
          <h2 id="below-min-title" className="text-lg font-bold text-gray-950">{may.canSave ? 'Below minimum price' : 'Below minimum price, needs approval'}</h2>
          {may.canSave && <p className="mt-1 text-sm text-gray-600">You may sell below the minimum. Add a note: it is kept in the overrides report.</p>}
        </div>
        <div className="space-y-4 px-5 py-4">
          <div className="rounded-md border border-yellow-300 bg-yellow-50 p-3 text-sm" data-testid="below-minimum-lines">
            {withMinimum ? (
              <table className="w-full">
                <thead>
                  <tr className="text-left text-xs text-gray-600">
                    <th className="pr-2 font-medium">Line</th>
                    <th className="pr-2 font-medium">Product</th>
                    <th className="pr-2 text-right font-medium">Price</th>
                    <th className="text-right font-medium">Minimum</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={i}>
                      <td className="pr-2">{lineLabel(l.line)}</td>
                      <td className="pr-2 text-gray-950">{l.product}</td>
                      <td className="pr-2 text-right font-medium text-red-700">{money(l.price)}</td>
                      <td className="text-right font-medium text-gray-950">{money(l.minimum)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <ul className="space-y-1">
                {lines.map((l, i) => (
                  <li key={i}>
                    Line {lineLabel(l.line)} <span className="text-gray-950">"{l.product}"</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {!may.canSave && may.canApproveOnSpot && may.canHold && (
            <div className="flex gap-2" role="tablist">
              <button type="button" role="tab" aria-selected={way === 'approve'} className={tab(way === 'approve')} onClick={() => setWay('approve')}>Approve now</button>
              <button type="button" role="tab" aria-selected={way === 'pending'} className={tab(way === 'pending')} onClick={() => setWay('pending')}>Ask for approval later</button>
            </div>
          )}

          {!may.canSave && !pending && (
            <div className="space-y-3 rounded-md border border-gray-200 p-3" data-testid="below-minimum-approver">
              <p className="text-sm text-gray-700">Someone who may sell below the minimum approves it here.</p>
              <div className="flex gap-4 text-sm">
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="approve-by" checked={by === 'login'} onChange={() => setBy('login')} /> Login and password
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="approve-by" checked={by === 'pin'} onChange={() => setBy('pin')} /> Approval PIN
                </label>
              </div>
              {by === 'login' ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="approver-login" className="block text-sm font-medium text-gray-700">Approver's email or username</label>
                    <input id="approver-login" value={login} onChange={(e) => setLogin(e.target.value)} maxLength={200} autoComplete="off" className={field} />
                  </div>
                  <div>
                    <label htmlFor="approver-password" className="block text-sm font-medium text-gray-700">Approver's password</label>
                    <input id="approver-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={200} autoComplete="new-password" className={field} />
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="approver-user" className="block text-sm font-medium text-gray-700">Approver</label>
                    <select id="approver-user" value={userId} onChange={(e) => setUserId(e.target.value)} className={`${field} bg-white`}>
                      <option value="">Choose</option>
                      {approvers.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                    {!approvers.length && <p className="mt-1 text-xs text-gray-500">No approver has set a PIN yet.</p>}
                  </div>
                  <div>
                    <label htmlFor="approver-pin" className="block text-sm font-medium text-gray-700">Approval PIN</label>
                    <input id="approver-pin" type="password" inputMode="numeric" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} maxLength={8} autoComplete="new-password" className={field} />
                  </div>
                </div>
              )}
            </div>
          )}

          {pending && (
            <p className="text-sm text-gray-700" data-testid="below-minimum-pending">
              {what === 'quotation'
                ? 'The quotation is saved as Pending approval. It is not sent or converted until an approver approves it.'
                : 'The invoice is saved as Pending approval with its stock held. It takes no payment and is not printed until an approver approves it.'}
            </p>
          )}

          <div>
            <label htmlFor="below-min-note" className="block text-sm font-medium text-gray-700">
              {pending ? 'Note for the approver' : 'Note (kept in the overrides report)'}
            </label>
            <input id="below-min-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} className={field} placeholder="e.g. Clearing old stock" />
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t border-gray-200 px-5 py-3">
          <button type="button" onClick={onClose} className="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
            Cancel
          </button>
          <button type="submit" disabled={busy || !ready} className="rounded-md bg-purple-600 px-4 py-2 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50">
            {busy ? 'Saving...' : may.canSave ? 'Save below minimum' : pending ? 'Save as Pending approval' : 'Approve & save'}
          </button>
        </div>
      </form>
    </div>
  );
}
