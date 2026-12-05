import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { inputCls } from './ui.jsx';

// Turned-on warehouses and shops (server routes/locations.js /options), default first.
export function useLocationOptions() {
  const [locations, setLocations] = useState([]);
  useEffect(() => {
    api.get('/locations/options').then((r) => setLocations(r.data)).catch(() => setLocations([]));
  }, []);
  return locations;
}

// A location picker. `current` ({ id, name }) keeps a location that has since been turned off on the
// record that already has it. `blank` is the label of the empty choice; without it one must be chosen.
export function LocationSelect({ id, value, onChange, locations, current, blank, sellingOnly = false, className = '', ...rest }) {
  const shown = locations.filter((l) => !sellingOnly || l.canSell || l.id === value);
  const missing = current?.id && !shown.some((l) => l.id === current.id);
  return (
    <select id={id} value={value || ''} onChange={(e) => onChange(e.target.value)} className={className || `${inputCls} bg-white`} {...rest}>
      {blank != null && <option value="">{blank}</option>}
      {shown.map((l) => <option key={l.id} value={l.id}>{l.name}{l.isDefault ? ' (default)' : ''}</option>)}
      {missing && <option value={current.id}>{current.name} (turned off)</option>}
    </select>
  );
}
