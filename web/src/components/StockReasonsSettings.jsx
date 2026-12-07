import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { CirclePlus, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { Loader, SubmitButton, inputCls } from './ui.jsx';

// Settings → the reasons a stock count picks from (server routes/settings.js /adjust-reasons). A renamed
// reason keeps its key, so it stays the same reason; the history keeps the name each count was saved with.
export default function StockReasonsSettings({ editable }) {
  const [reasons, setReasons] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.get('/settings/adjust-reasons').then((r) => setReasons(r.data.reasons)).catch((e) => toast.error(e.message));
  }, []);

  const rename = (i, name) => {
    setReasons((list) => list.map((x, n) => (n === i ? { ...x, name } : x)));
    setErrors({});
  };
  const remove = (i) => {
    setReasons((list) => list.filter((_, n) => n !== i));
    setErrors({});
  };
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const r = await api.put('/settings/adjust-reasons', { reasons });
      setReasons(r.data.reasons);
      setErrors({});
      toast.success(r.message);
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="stock-reasons">
      <h3 className="text-xl font-bold text-gray-950">Stock count reasons</h3>
      <p className="text-sm text-gray-500 mt-1 mb-4">
        The reasons staff pick from when they change a count by hand. Every change also needs a note. Counts already saved keep the reason they were saved with.
      </p>
      {reasons === null ? (
        <Loader className="h-16" />
      ) : (
        <form onSubmit={save} className="space-y-3" noValidate>
          <fieldset disabled={!editable || saving} className="space-y-2">
            {reasons.map((x, i) => (
              <div key={x.key || `new-${i}`} data-testid="stock-reason">
                <div className="flex items-center gap-2 max-w-md">
                  <input value={x.name} maxLength={60} onChange={(e) => rename(i, e.target.value)} className={`${inputCls} !mt-0`} aria-label={`Reason ${i + 1}`} placeholder="e.g. Sample given away" />
                  {editable && (
                    <button
                      type="button"
                      onClick={() => remove(i)}
                      disabled={reasons.length === 1}
                      title={reasons.length === 1 ? 'Keep at least one reason' : undefined}
                      className="text-gray-500 hover:text-red-600 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      aria-label={`Remove ${x.name || 'this reason'}`}
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
                {errors[`reasons.${i}.name`] && <p className="mt-1 text-xs text-red-600">{errors[`reasons.${i}.name`]}</p>}
              </div>
            ))}
          </fieldset>
          {editable && (
            <div className="flex flex-wrap items-center justify-between gap-2 max-w-md">
              <button
                type="button"
                onClick={() => setReasons((list) => [...list, { key: '', name: '' }])}
                disabled={reasons.length >= 30}
                className="flex items-center gap-1 text-sm text-purple-600 font-semibold cursor-pointer disabled:opacity-40"
              >
                <CirclePlus size={15} /> Add a reason
              </button>
              <SubmitButton isLoading={saving} mode="edit">Save Reasons</SubmitButton>
            </div>
          )}
        </form>
      )}
    </div>
  );
}
