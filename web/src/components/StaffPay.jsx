import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { Field, Loader, SubmitButton, inputCls } from './ui.jsx';

// Staff pay (REQ-12, server staffPay.js): hourly staff are paid from the days marked for them.

// 495 minutes -> "8.25 h"
export const hoursText = (minutes) => `${(minutes / 60).toFixed(2)} h`;

const ROUNDING = [[0, 'Off'], [15, 'Nearest 15 minutes'], [30, 'Nearest 30 minutes']];
const numberOrBlank = (v) => (v === '' ? '' : Number(v));

// Settings → Staff pay: daily marking, overtime, the break taken off long shifts and rounding.
export function StaffPaySettings({ editable }) {
  const [s, setS] = useState(null);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState({});
  useEffect(() => {
    api.get('/settings/staff-pay').then((r) => setS(r.data)).catch((e) => toast.error(e.message));
  }, []);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const r = await api.put('/settings/staff-pay', s);
      setS(r.data);
      toast.success(r.message);
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  const number = (k) => (e) => setS({ ...s, [k]: numberOrBlank(e.target.value) });
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="staff-pay-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">Staff pay</h3>
      <p className="text-sm text-gray-500 mb-4">How hourly staff are paid. With daily marking off, their pay is added by hand as a salary expense.</p>
      {s === null ? (
        <Loader className="h-16" />
      ) : (
        <form onSubmit={save} className="space-y-4">
          <fieldset disabled={!editable || saving} className="space-y-4">
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={s.dailyMarking} onChange={(e) => setS({ ...s, dailyMarking: e.target.checked })} className="h-4 w-4 accent-purple-600" />
              Daily marking: mark each hourly staff member Present or Absent with their hours (Staff Hours)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Overtime after (hours a week)" htmlFor="sp-ot-hours" error={errors.overtimeAfterHours}>
                <input id="sp-ot-hours" type="number" required min={1} max={168} step="0.5" value={s.overtimeAfterHours} onChange={number('overtimeAfterHours')} className={inputCls} />
              </Field>
              <Field label="Overtime is paid at (× the rate)" htmlFor="sp-ot-multiplier" error={errors.overtimeMultiplier}>
                <input id="sp-ot-multiplier" type="number" required min={1} max={5} step="0.01" value={s.overtimeMultiplier} onChange={number('overtimeMultiplier')} className={inputCls} />
              </Field>
            </div>
            <p className="text-xs text-gray-500">The week is the salary week set under Expenses. A multiplier of 1 pays overtime at the normal rate.</p>
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={s.breakDeduction} onChange={(e) => setS({ ...s, breakDeduction: e.target.checked })} className="h-4 w-4 accent-purple-600" />
              Take an unpaid break off long shifts
            </label>
            {s.breakDeduction && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field label="Shifts longer than (hours)" htmlFor="sp-break-after" error={errors.breakAfterHours}>
                  <input id="sp-break-after" type="number" required min={0} max={24} step="0.25" value={s.breakAfterHours} onChange={number('breakAfterHours')} className={inputCls} />
                </Field>
                <Field label="Break (minutes)" htmlFor="sp-break-minutes" error={errors.breakMinutes}>
                  <input id="sp-break-minutes" type="number" required min={0} max={240} step={1} value={s.breakMinutes} onChange={number('breakMinutes')} className={inputCls} />
                </Field>
              </div>
            )}
            <Field label="Round each shift" htmlFor="sp-round" error={errors.roundTo}>
              <select id="sp-round" value={s.roundTo} onChange={(e) => setS({ ...s, roundTo: Number(e.target.value) })} className={`${inputCls} bg-white sm:w-64`}>
                {ROUNDING.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
              </select>
            </Field>
          </fieldset>
          {editable && (
            <div className="flex justify-end">
              <SubmitButton isLoading={saving} mode="edit" />
            </div>
          )}
        </form>
      )}
    </div>
  );
}
