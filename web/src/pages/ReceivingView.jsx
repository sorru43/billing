import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowLeft, DollarSign, Printer, Undo2 } from 'lucide-react';
import { api } from '../api.js';
import { confirmUnpaidReceiving, localToday } from '../unpaid.js';
import { useAuth, useMoney, formatDate } from '../auth.jsx';
import { Loader, StatusBadge } from '../components/ui.jsx';
import { PRICE_RULES } from './ReceivingCreate.jsx';
import PayVendorModal from '../components/PayVendorModal.jsx';

const btn = 'flex items-center gap-1 px-3 py-2 text-sm font-medium rounded-md cursor-pointer';
const th = 'text-left px-3 py-2 text-xs font-semibold text-gray-600 uppercase';
const td = 'px-3 py-2 text-sm text-gray-600 align-top';

export default function ReceivingView() {
  const { id } = useParams();
  const navigate = useNavigate();
  // someone who doesn't see prices (a Location Manager) gets what came in: no cost, prices or payments
  const { can, seesPrices } = useAuth();
  const money = useMoney();
  const [x, setX] = useState(null);
  const [error, setError] = useState('');
  const [paying, setPaying] = useState(false);
  const load = useCallback(() => {
    api.get(`/receivings/${id}`).then((r) => setX(r.data)).catch((e) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);

  const setStatus = async (status) => {
    if (status === 'unpaid' && !confirmUnpaidReceiving(x.receivingNumber)) return;
    try {
      const r = await api.patch(`/receivings/${id}/status`, { status, paymentDate: localToday() });
      toast.success(r.message || `Vendor invoice marked ${status}`, { autoClose: 6000 });
      load();
    } catch (e) {
      toast.error(e.message);
    }
  };

  if (error) return <p className="p-6 text-center text-red-600 font-semibold">{error} · <Link to="/admin/receiving" className="text-purple-600">Back</Link></p>;
  if (!x) return <Loader className="h-64" />;
  const price = (before, after) =>
    before !== after ? <><s className="text-gray-400">{money(before)}</s> <b className="text-amber-700">{money(after)}</b></> : money(after);

  const due = x.balance ?? Math.max(0, Number(x.total) - Number(x.paidAmount || 0));

  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex flex-wrap justify-between gap-2 no-print">
        <button onClick={() => navigate('/admin/receiving')} className={`${btn} text-gray-600 hover:bg-gray-100`}><ArrowLeft size={16} /> Receiving</button>
        <div className="flex gap-2">
          {seesPrices && can('receiving', 'edit') && (
            x.status === 'paid' ? (
              <button onClick={() => setStatus('unpaid')} className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}>
                <Undo2 size={16} /> Mark Unpaid
              </button>
            ) : (
              <button onClick={() => setPaying(true)} className={`${btn} bg-emerald-600 text-white hover:bg-emerald-700`}>
                <DollarSign size={16} /> Pay Portion / Settle
              </button>
            )
          )}
          <button onClick={() => window.print()} className={`${btn} bg-gray-200 text-gray-700 hover:bg-gray-300`}><Printer size={16} /> Print</button>
        </div>
      </div>
      <div className="border border-gray-200 rounded-md bg-white p-4 space-y-4">
        <div className="flex flex-wrap justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-gray-950">{x.receivingNumber}</h1>
            <p className="text-sm text-gray-600">Received {formatDate(x.receivedDate)} from <b>{x.vendorName}</b></p>
            {x.locationName && <p className="text-sm text-gray-600" data-testid="receiving-location">Into <b>{x.locationName}</b></p>}
            {x.vendorInvoiceNo && <p className="text-sm text-gray-600">Vendor invoice # {x.vendorInvoiceNo}</p>}
            {seesPrices && <p className="text-xs text-gray-500 mt-1">Price rule: {PRICE_RULES.find((r) => r.value === x.priceRule)?.label}</p>}
          </div>
          <div className="text-right space-y-1">
            {seesPrices && <StatusBadge status={x.status} />}
            {seesPrices && <div className="text-xs text-gray-500 space-y-0.5 mt-1">
              <div>Total: <span className="text-sm font-bold text-gray-950">{money(x.total)}</span></div>
              <div>Paid: <span className="font-semibold text-emerald-600">{money(x.paidAmount || 0)}</span></div>
              <div>Owed: <span className="font-bold text-rose-600">{money(due)}</span></div>
            </div>}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className={seesPrices ? 'w-full min-w-[760px]' : 'w-full'}>
            <thead className="bg-gray-50">
              <tr>
                <th className={th}>Item</th><th className={th}>Qty</th>
                {seesPrices && <>
                  <th className={th}>Cost</th>
                  <th className={th}>Selling</th><th className={th}>Top Customer</th><th className={th}>Jobber</th>
                  <th className={`${th} text-right`}>Total</th>
                </>}
              </tr>
            </thead>
            <tbody>
              {x.items.map((it) => (
                <tr key={it.productId} className="border-t border-gray-100">
                  <td className={td}><span className="text-gray-950">{it.name}</span>{it.barcode && <span className="block text-xs">{it.barcode}</span>}</td>
                  <td className={td}>{it.quantity}</td>
                  {seesPrices && <>
                    <td className={td}>{price(it.oldCost, it.cost)}</td>
                    <td className={td}>{price(it.oldPrices.selling, it.newPrices.selling)}</td>
                    <td className={td}>{price(it.oldPrices.topCustomer, it.newPrices.topCustomer)}</td>
                    <td className={td}>{price(it.oldPrices.jobber, it.newPrices.jobber)}</td>
                    <td className={`${td} text-right text-gray-950`}>{money(it.amount)}</td>
                  </>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {x.notes && <p className="text-sm text-gray-600 whitespace-pre-wrap"><b>Notes:</b> {x.notes}</p>}
      </div>
      <PayVendorModal
        isOpen={paying}
        receiving={x}
        onClose={() => setPaying(false)}
        onDone={load}
      />
    </div>
  );
}
