import { useState } from 'react';
import { Pause, Play, Trash2 } from 'lucide-react';
import { useMoney } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { ConfirmModal, Modal } from './ui.jsx';

// Hold and the list of held invoices, on New Invoice, New Quotation and the Fast page (useDrafts.js keeps them).
const btn = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border text-sm font-semibold cursor-pointer disabled:cursor-not-allowed disabled:opacity-50';

export function HoldButtons({ count, canHold, busy, onHold, onList, onClear, compact = false, hint = null }) {
  const { t } = useI18n();
  const size = compact ? 'h-9 px-2.5' : 'px-3 py-2';
  return (
    <div className="no-print flex items-center gap-2" data-testid="hold-buttons">
      <button type="button" disabled={!canHold || busy} onClick={onHold} title={t('hold.hint', 'Keep this one for later and start the next customer')} className={`${btn} ${size} border-gray-300 text-gray-700 hover:bg-gray-100`}>
        <Pause size={16} /> {t('hold.hold', 'Hold')} {hint}
      </button>
      <button
        type="button"
        disabled={!count || busy}
        onClick={onList}
        className={`${btn} ${size} ${count ? 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100' : 'border-gray-300 text-gray-500'}`}
      >
        {t('hold.on_hold', 'On hold')} <span data-testid="held-count" className={`rounded-full px-1.5 text-xs ${count ? 'bg-amber-600 text-white' : 'bg-gray-200 text-gray-600'}`}>{count}</span>
      </button>
      <button type="button" disabled={!canHold || busy} onClick={onClear} title={t('hold.clear', 'Clear everything')} aria-label={t('hold.clear', 'Clear everything')} className={`${btn} ${size} border-gray-300 text-gray-500 hover:bg-red-50 hover:text-red-600`}>
        <Trash2 size={16} />
      </button>
    </div>
  );
}

export function HeldModal({ isOpen, held, isQuote, onClose, onOpen, onDelete }) {
  const { t, lang } = useI18n();
  const money = useMoney();
  const [asking, setAsking] = useState(null); // the one about to be deleted
  const when = (at) => new Date(at).toLocaleString(lang === 'fr' ? 'fr-FR' : 'en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const nameOf = (d) => d.name || t('hold.no_name', 'No customer yet');
  return (
    <>
      <Modal isOpen={isOpen} onClose={onClose} title={isQuote ? t('hold.quotes_title', 'Quotations on hold') : t('hold.title', 'Invoices on hold')} size="2xl">
        <div className="space-y-2" data-testid="held-list">
          {!held.length && <p className="py-6 text-center text-sm text-gray-500">{t('hold.none', 'Nothing on hold.')}</p>}
          {held.map((d) => (
            <div key={d.id} data-testid="held-item" className="flex flex-wrap items-center gap-3 rounded-lg border border-gray-200 p-3">
              <div className="min-w-0 flex-1">
                <p className="truncate font-bold text-gray-950">{nameOf(d)}</p>
                <p className="text-xs text-gray-500">{d.count} {t('hold.items', 'item(s)')} · {when(d.at)}</p>
              </div>
              <p className="font-mono font-bold tabular-nums text-gray-950">{money(d.total)}</p>
              <button type="button" onClick={() => onOpen(d.id)} className={`${btn} border-purple-600 bg-purple-600 px-3 py-2 text-white hover:bg-purple-700`}>
                <Play size={15} /> {t('hold.continue', 'Continue')}
              </button>
              <button type="button" onClick={() => setAsking(d)} aria-label={`${t('hold.delete', 'Delete')}: ${nameOf(d)}`} className={`${btn} border-gray-300 p-2 text-gray-500 hover:bg-red-50 hover:text-red-600`}>
                <Trash2 size={16} />
              </button>
            </div>
          ))}
          <p className="pt-1 text-xs text-gray-500">{t('hold.where', 'Kept on this computer, for your login only. The stock is not reserved.')}</p>
        </div>
      </Modal>
      <ConfirmModal
        isOpen={Boolean(asking)}
        onClose={() => setAsking(null)}
        onConfirm={() => { onDelete(asking.id); setAsking(null); }}
        title={t('hold.delete_title', 'Delete it?')}
        message={asking ? `${nameOf(asking)} · ${asking.count} ${t('hold.items', 'item(s)')} · ${money(asking.total)}. ${t('hold.no_undo', "It can't be brought back.")}` : ''}
        confirmLabel={t('hold.delete', 'Delete')}
      />
    </>
  );
}

// Cancel on a page with something on it: nothing typed is thrown away by one wrong click.
export function LeaveModal({ isOpen, onClose, onHold, onDelete }) {
  const { t } = useI18n();
  return (
    <Modal isOpen={isOpen} onClose={onClose} title={t('hold.leave_title', 'Leave without saving?')} size="md">
      <p className="text-sm text-gray-700">{t('hold.leave_text', 'You can keep it on hold and finish it later.')}</p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onDelete} className={`${btn} mr-auto border-red-200 px-4 py-2 text-red-700 hover:bg-red-50`}><Trash2 size={16} /> {t('hold.delete', 'Delete')}</button>
        <button type="button" onClick={onClose} className={`${btn} border-gray-300 px-4 py-2 text-gray-700 hover:bg-gray-100`}>{t('hold.keep_editing', 'Keep editing')}</button>
        <button type="button" onClick={onHold} className={`${btn} border-purple-600 bg-purple-600 px-4 py-2 text-white hover:bg-purple-700`}><Pause size={16} /> {t('hold.hold', 'Hold')}</button>
      </div>
    </Modal>
  );
}
