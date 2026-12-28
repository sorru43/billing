import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { useI18n } from '../i18n.jsx';
import { Field, Loader, SubmitButton, inputCls } from './ui.jsx';

// Settings → Forecast: the days the Forecast page counts with (server forecast.js).
export default function ForecastSettings({ editable }) {
  const { t } = useI18n();
  const { hash } = useLocation();
  const box = useRef(null);
  const [s, setS] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.get('/settings/forecast').then((r) => setS(r.data)).catch((e) => toast.error(e.message));
  }, []);
  // from the Forecast page's "Change"; the cards above grow as they load, so once more a moment later
  useEffect(() => {
    if (hash !== '#forecast') return undefined;
    const go = () => box.current?.scrollIntoView({ block: 'center' });
    go();
    const later = setTimeout(go, 600);
    return () => clearTimeout(later);
  }, [hash]);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const r = await api.put('/settings/forecast', s);
      setS(r.data);
      toast.success(r.message);
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  const fields = [
    ['leadDays', t('forecast.set_lead', 'Delivery takes (days)'), 0, 365],
    ['safetyDays', t('forecast.set_safety', 'Safety stock (days)'), 0, 180],
    ['coverDays', t('forecast.set_cover', 'Each order should last (days)'), 1, 365],
  ];
  return (
    <div ref={box} id="forecast" className="bg-white p-6 rounded-lg border border-gray-200" data-testid="forecast-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">{t('forecast.title', 'Forecast')}</h3>
      <p className="text-sm text-gray-500 mb-4">{t('forecast.set_text', 'Used on the Forecast page for every product: when to order, and how many.')}</p>
      {!s ? <Loader className="h-16" /> : (
        <form onSubmit={save} className="space-y-3">
          <fieldset disabled={!editable || saving} className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {fields.map(([k, label, min, max]) => (
              <Field key={k} label={label} required htmlFor={`forecast-${k}`} error={errors[k]}>
                <input id={`forecast-${k}`} type="number" required min={min} max={max} step="1" value={s[k]} onChange={(e) => setS((x) => ({ ...x, [k]: e.target.value }))} className={inputCls} />
              </Field>
            ))}
          </fieldset>
          {editable && <div className="flex justify-end"><SubmitButton isLoading={saving} mode="edit" /></div>}
        </form>
      )}
    </div>
  );
}
