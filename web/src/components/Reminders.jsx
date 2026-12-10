import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Bell, FileCheck, HandCoins, Scale, Truck } from 'lucide-react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';

// Reminders (server reminders.js): what needs doing today, as { type, count, amount, text, link }. The bell
// in the top bar shows how many; the dashboard lists the same items. A screen that changes what a
// reminder counts (a cheque marked deposited, a transfer dispatched or received) calls refreshReminders().
const REFRESH = 'reminders:refresh';
export const refreshReminders = () => window.dispatchEvent(new Event(REFRESH));

const KINDS = {
  customer_cheques: { label: 'Cheques from customers', icon: <FileCheck size={16} /> },
  vendor_cheques: { label: 'Our cheques to vendors', icon: <HandCoins size={16} /> },
  transfer_incoming: { label: 'Stock transfers', icon: <Truck size={16} /> },
  transfer_discrepancy: { label: 'Short receipts', icon: <Scale size={16} /> },
};

function useReminders() {
  const [items, setItems] = useState([]);
  useEffect(() => {
    let live = true;
    const load = () => api.get('/reminders').then((r) => live && setItems(r.data.items)).catch(() => {});
    load();
    const timer = setInterval(load, 5 * 60 * 1000);
    window.addEventListener(REFRESH, load);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener(REFRESH, load);
    };
  }, []);
  return items;
}

// One reminder as a link to its list.
export function ReminderLink({ item, onClick }) {
  const kind = KINDS[item.type] || {};
  return (
    <Link to={item.link} onClick={onClick} className="flex items-start gap-2 px-3 py-2 rounded-md hover:bg-amber-50" data-testid={`reminder-${item.type}`}>
      <span className="mt-0.5 text-amber-700 shrink-0">{kind.icon || <Bell size={16} />}</span>
      <span className="min-w-0">
        {kind.label && <span className="block text-[11px] font-semibold uppercase text-gray-500">{kind.label}</span>}
        <span className="block text-sm font-medium text-gray-950">{item.text}</span>
      </span>
    </Link>
  );
}

// The bell: for the admin and roles with Payment clearance, and for anyone who has a reminder (stock on
// its way to their location, for one).
export function ReminderBell() {
  const { can } = useAuth();
  const items = useReminders();
  const [open, setOpen] = useState(false);
  const count = items.reduce((a, i) => a + i.count, 0);
  if (!items.length && !can('payment_clearance')) return null;
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="relative flex items-center justify-center w-10 h-10 rounded-full text-gray-600 hover:bg-gray-100 cursor-pointer"
        aria-label={count ? `Reminders (${count})` : 'Reminders'}
        aria-expanded={open}
        data-testid="reminder-bell"
      >
        <Bell size={22} />
        {count > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-5 h-5 px-1 rounded-full bg-red-600 text-white text-[11px] font-bold flex items-center justify-center" data-testid="reminder-count">
            {count}
          </span>
        )}
      </button>
      {open && (
        <div className="fixed left-2 right-2 top-16 sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-80 bg-white rounded-xl shadow-lg ring-1 ring-black/5 z-50 p-1" onMouseLeave={() => setOpen(false)} data-testid="reminder-list">
          {items.map((i) => <ReminderLink key={i.type} item={i} onClick={() => setOpen(false)} />)}
          {!items.length && <p className="px-3 py-3 text-sm text-gray-500">Nothing to do today.</p>}
        </div>
      )}
    </div>
  );
}
