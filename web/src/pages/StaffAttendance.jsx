import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'react-toastify';
import { Banknote, ChevronLeft, ChevronRight } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney, formatDate } from '../auth.jsx';
import { CancelButton, DateInput, Field, Loader, Modal, PageHeader, SubmitButton, inputCls } from '../components/ui.jsx';
import { BANK_ACCOUNT, BANK_TYPE_ERROR, VENDOR_METHODS, MethodButtons } from '../components/PaymentMethods.jsx';
import { today } from '../components/Expenses.jsx';
import { hoursText } from '../components/StaffPay.jsx';

// Staff Hours (REQ-12.05 to 12.07): one day at a time, each hourly staff member marked Present (with From
// and To) or Absent, and Pay out, which adds up a person's unpaid hours between two dates. The server
// (routes/staffAttendance.js) leaves the rate out for roles without Staff view; they mark, they don't pay.

const addDays = (day, n) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const timeCls = 'border border-gray-300 rounded-md px-2 py-1 text-sm w-32 disabled:bg-gray-50 disabled:text-gray-500';
const markBtn = (on, tone) =>
  `px-2.5 py-1 text-xs font-semibold rounded-md border cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 ${
    on ? tone : 'border-gray-300 text-gray-600 bg-white hover:bg-gray-50'
  }`;

function DayRow({ person, day, canMark, canPay, onMarked, onPayOut }) {
  const money = useMoney();
  const { marked } = person;
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setFrom(marked?.from || '');
    setTo(marked?.to || '');
  }, [marked]);
  const locked = !canMark || busy || Boolean(marked?.paid) || person.salaryBooked;
  const save = async (body) => {
    setBusy(true);
    try {
      const r = await api.put(`/staff-attendance/${person.id}/${day}`, body);
      onMarked(person.id, r.data);
      toast.success(r.message);
    } catch (e) {
      toast.error(e.errors?.from || e.errors?.to || e.message);
      setFrom(marked?.from || '');
      setTo(marked?.to || '');
    } finally {
      setBusy(false);
    }
  };
  // a changed time is saved when the box is left, once the day is marked Present
  const saveTimes = () => {
    if (marked?.present && from && to && (from !== marked.from || to !== marked.to)) save({ present: true, from, to });
  };
  return (
    <tr className="border-t border-gray-100" data-testid="staff-day">
      <td className="px-3 py-2">
        <span className="block font-semibold text-gray-950">{person.name}</span>
        <span className="block text-xs text-gray-500">
          {[person.jobTitle, person.locationName, person.shiftFrom && `usually ${person.shiftFrom}–${person.shiftTo}`].filter(Boolean).join(' · ')}
        </span>
      </td>
      <td className="px-3 py-2">
        <div className="flex gap-1.5" role="group" aria-label={`Mark ${person.name}`}>
          <button type="button" disabled={locked} aria-pressed={marked?.present === true} onClick={() => save({ present: true, from, to })}
            className={markBtn(marked?.present === true, 'border-emerald-600 bg-emerald-50 text-emerald-700')}>
            Present
          </button>
          <button type="button" disabled={locked} aria-pressed={marked?.present === false} onClick={() => save({ present: false })}
            className={markBtn(marked?.present === false, 'border-red-500 bg-red-50 text-red-700')}>
            Absent
          </button>
        </div>
      </td>
      <td className="px-3 py-2">
        <input type="time" aria-label={`From, ${person.name}`} value={from} disabled={locked} onChange={(e) => setFrom(e.target.value)} onBlur={saveTimes} className={timeCls} />
      </td>
      <td className="px-3 py-2">
        <input type="time" aria-label={`To, ${person.name}`} value={to} disabled={locked} onChange={(e) => setTo(e.target.value)} onBlur={saveTimes} className={timeCls} />
      </td>
      <td className="px-3 py-2 whitespace-nowrap" data-testid="day-hours">
        {person.salaryBooked && !marked
          ? <span className="text-gray-500" data-testid="salary-booked">Paid by a salary already booked</span>
          : marked?.present ? hoursText(marked.minutes) : marked ? <span className="text-gray-500">Absent</span> : <span className="text-gray-400">Not marked</span>}
        {marked?.paid && <span className="ml-2 inline-flex px-2 py-0.5 rounded-sm text-xs font-medium bg-green-100 text-green-800">Paid{marked.expenseNumber ? ` · ${marked.expenseNumber}` : ''}</span>}
      </td>
      {canPay && (
        <td className="px-3 py-2 text-right whitespace-nowrap">
          <span className="text-xs text-gray-500 mr-3">{money(person.hourlyRate)} / hour</span>
          <button type="button" onClick={() => onPayOut(person)} className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 hover:underline cursor-pointer">
            <Banknote size={14} /> Pay out
          </button>
        </td>
      )}
    </tr>
  );
}

// Pay one hourly staff member (`person`, a row of the day) for the unpaid hours between two dates: the
// week up to the day shown, to start with.
function PayOutModal({ person, day, onClose, onPaid }) {
  const money = useMoney();
  const [from, setFrom] = useState(addDays(day, -6));
  const [to, setTo] = useState(day);
  const [pay, setPay] = useState(null);
  const [problem, setProblem] = useState('');
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState(person.payMethod || 'cash');
  const [paidDate, setPaidDate] = useState(today());
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const workOut = useCallback(() => {
    if (!from || !to) return;
    api.get('/staff-attendance/payout', { staffId: person.id, from, to })
      .then((r) => {
        setPay(r.data);
        setProblem('');
        setAmount(r.data.total > 0 ? r.data.total.toFixed(2) : '');
      })
      .catch((e) => {
        setPay(null);
        setProblem(e.errors?.to || e.message);
      });
  }, [person, from, to]);
  useEffect(workOut, [workOut]);
  const refOf = VENDOR_METHODS.find((m) => m.id === method) || { ref: 'Reference #', ph: '' };
  // unpaid days, or a premium owed on paid ones
  const payable = Boolean(pay && (pay.days.length || pay.owedOvertimeMinutes));
  // overtime paid too much comes off a pay-out: it needs days that come to more
  const tooLittle = Boolean(pay && pay.overpaidOvertimeMinutes > 0 && pay.total <= 0);
  const save = async (e) => {
    e.preventDefault();
    if (method === BANK_ACCOUNT) return toast.error(BANK_TYPE_ERROR);
    setBusy(true);
    setErrors({});
    try {
      const r = await api.post('/staff-attendance/payout', { staffId: person.id, from, to, computedTotal: pay.total, amount, payMethod: method, paidDate, reference, notes });
      toast.success(r.message);
      onPaid();
      onClose();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
      // the hours were changed meanwhile: show the new total
      if (err.status === 409) workOut();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title={`Pay out ${person.name}`} size="2xl">
      <form onSubmit={save} className="space-y-4" data-testid="pay-out">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="From" required htmlFor="po-from">
            <DateInput id="po-from" required max={to || undefined} value={from} onChange={setFrom} className={inputCls} />
          </Field>
          <Field label="To" required htmlFor="po-to">
            <DateInput id="po-to" required min={from || undefined} value={to} onChange={setTo} className={inputCls} />
          </Field>
        </div>
        {problem && <p className="text-sm text-red-600">{problem}</p>}
        {pay && !payable && (
          <p className="text-sm text-gray-600" data-testid="pay-out-empty">
            {pay.salaried.length ? 'The marked days between these dates are inside a salary that is already booked.' : 'No unpaid hours between these dates.'}
          </p>
        )}
        {pay && !payable && pay.overpaidOvertimeMinutes > 0 && (
          <p className="text-sm text-gray-600" data-testid="pay-out-overpaid-later">
            {money(pay.overpaidOvertimePay)} of overtime premium was paid too much on days already paid. It comes off the next pay-out of that week.
          </p>
        )}
        {payable && (
          <>
            <div className="border border-gray-200 rounded-lg overflow-x-auto max-h-56 overflow-y-auto">
              <table className="w-full text-sm" data-testid="pay-out-days">
                <thead>
                  <tr className="bg-gray-50 text-left text-gray-600">
                    <th className="px-3 py-1.5">Day</th>
                    <th className="px-3 py-1.5">From – To</th>
                    <th className="px-3 py-1.5 text-right">Hours</th>
                    <th className="px-3 py-1.5 text-right">Of which overtime</th>
                  </tr>
                </thead>
                <tbody>
                  {pay.days.map((d) => (
                    <tr key={d.day} className="border-t border-gray-100">
                      <td className="px-3 py-1.5 whitespace-nowrap">{formatDate(d.day)}</td>
                      <td className="px-3 py-1.5">{d.from} – {d.to}</td>
                      <td className="px-3 py-1.5 text-right">{hoursText(d.minutes)}</td>
                      <td className="px-3 py-1.5 text-right">{d.overtimeMinutes ? hoursText(d.overtimeMinutes) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <dl className="text-sm text-gray-700 space-y-1" data-testid="pay-out-total">
              <div className="flex justify-between">
                <dt>{hoursText(pay.regularMinutes)} × {money(pay.hourlyRate)}</dt>
                <dd>{money(pay.regularPay)}</dd>
              </div>
              {pay.overtimeMinutes > 0 && (
                <div className="flex justify-between">
                  <dt>Overtime {hoursText(pay.overtimeMinutes)} × {money(pay.hourlyRate)} × {pay.overtimeMultiplier}</dt>
                  <dd>{money(pay.overtimePay)}</dd>
                </div>
              )}
              {pay.owedOvertimeMinutes > 0 && (
                <div className="flex justify-between" data-testid="pay-out-owed-overtime">
                  <dt>Overtime premium on {hoursText(pay.owedOvertimeMinutes)} of days already paid</dt>
                  <dd>{money(pay.owedOvertimePay)}</dd>
                </div>
              )}
              {pay.overpaidOvertimeMinutes > 0 && (
                <div className="flex justify-between" data-testid="pay-out-overpaid-overtime">
                  <dt>Overtime premium paid too much on {hoursText(pay.overpaidOvertimeMinutes)} of days already paid</dt>
                  <dd>{money(-pay.overpaidOvertimePay)}</dd>
                </div>
              )}
              <div className="flex justify-between font-bold text-gray-950 border-t border-gray-200 pt-1">
                <dt>Total</dt>
                <dd>{money(pay.total)}</dd>
              </div>
            </dl>
            {tooLittle && (
              <p className="text-sm text-red-600" data-testid="pay-out-too-little">
                These dates come to no more than the overtime paid too much. Pick more days: it comes off them.
              </p>
            )}
            <Field label="Amount to pay" required htmlFor="po-amount" error={errors.amount}>
              <input id="po-amount" type="number" required min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className={inputCls} />
            </Field>
            <MethodButtons methods={VENDOR_METHODS} value={method} onChange={setMethod} />
            {errors.payMethod && <p className="text-xs text-red-600">{errors.payMethod}</p>}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Paid on" htmlFor="po-paid" error={errors.paidDate}>
                <DateInput id="po-paid" value={paidDate} onChange={setPaidDate} className={inputCls} />
              </Field>
              <Field label={refOf.ref || 'Reference #'} htmlFor="po-ref" error={errors.reference}>
                <input id="po-ref" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} className={inputCls} placeholder={refOf.ph || ''} />
              </Field>
            </div>
            <Field label="Notes" htmlFor="po-notes" error={errors.notes}>
              <textarea id="po-notes" rows={2} maxLength={1500} value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} />
            </Field>
            <p className="text-xs text-gray-500">Saved as one paid salary expense. The days it pays can't be changed afterwards unless that expense is deleted.</p>
          </>
        )}
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={busy} isDisabled={!payable || tooLittle} mode="edit">{busy ? 'Paying...' : `Pay ${money(amount || 0)}`}</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}

export default function StaffAttendance() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [paying, setPaying] = useState(null);
  const day = params.get('day') || data?.today || '';
  const load = useCallback(() => {
    api.get('/staff-attendance', params.get('day') ? { day: params.get('day') } : undefined)
      .then((r) => { setData(r.data); setError(''); })
      .catch((e) => setError(e.message));
  }, [params]);
  useEffect(load, [load]);
  const go = (d) => setParams(d && d !== data?.today ? { day: d } : {});
  const onMarked = (id, marked) => setData((x) => ({ ...x, staff: x.staff.map((s) => (s.id === id ? { ...s, marked: { ...s.marked, ...marked } } : s)) }));
  const canMark = can('staff_attendance', 'edit');
  const canPay = canMark && can('staff');

  if (error) return <p className="p-6 text-center text-red-600 font-semibold">{error}</p>;
  if (!data) return <Loader className="h-64" />;
  return (
    <div className="space-y-4">
      <PageHeader title="Staff Hours">
        {data.dailyMarking && (
          <div className="flex items-center gap-1">
            <button type="button" aria-label="Previous day" onClick={() => go(addDays(day, -1))} className="p-1.5 border border-gray-300 rounded-md bg-white text-gray-600 hover:bg-gray-50 cursor-pointer">
              <ChevronLeft size={16} />
            </button>
            <DateInput aria-label="Day" max={data.today} value={day} onChange={(v) => v && go(v)} className="border border-gray-300 rounded-md px-2 py-1 text-sm bg-white" />
            <button type="button" aria-label="Next day" disabled={day >= data.today} onClick={() => go(addDays(day, 1))}
              className="p-1.5 border border-gray-300 rounded-md bg-white text-gray-600 hover:bg-gray-50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">
              <ChevronRight size={16} />
            </button>
          </div>
        )}
      </PageHeader>
      {!data.dailyMarking ? (
        <p className="bg-white border border-gray-200 rounded-lg p-6 text-sm text-gray-600" data-testid="marking-off">
          Daily marking is off, so there are no days to mark. Hourly staff are paid by adding a salary expense in Expenses.
          An admin can turn daily marking on in Settings → Staff pay.
        </p>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          <table className="w-full text-sm" data-testid="staff-days">
            <thead>
              <tr className="bg-gray-50 text-left text-gray-600">
                <th className="px-3 py-2">Hourly staff</th>
                <th className="px-3 py-2">{formatDate(day)}</th>
                <th className="px-3 py-2">From</th>
                <th className="px-3 py-2">To</th>
                <th className="px-3 py-2">Hours</th>
                {canPay && <th className="px-3 py-2" />}
              </tr>
            </thead>
            <tbody>
              {data.staff.map((s) => (
                <DayRow key={s.id} person={s} day={day} canMark={canMark} canPay={canPay} onMarked={onMarked} onPayOut={setPaying} />
              ))}
              {!data.staff.length && (
                <tr><td colSpan={canPay ? 6 : 5} className="px-3 py-6 text-center text-gray-500">No hourly staff working on this day</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {paying && <PayOutModal person={paying} day={day} onClose={() => setPaying(null)} onPaid={load} />}
    </div>
  );
}
