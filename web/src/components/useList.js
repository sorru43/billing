import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { useDebounced } from './ui.jsx';

// Shared state for list pages: search/limit/page live in the URL like the original app.
// `filters` names extra URL params passed through to the API (e.g. ['vendorId']).
export function useList(endpoint, key, filters = []) {
  const [params, setParams] = useSearchParams();
  const search = params.get('search') || '';
  const limit = Number(params.get('limit') || 10);
  const page = Number(params.get('page') || 1);
  const debounced = useDebounced(search);
  const extra = filters.map((f) => [f, params.get(f) || '']).filter(([, v]) => v);
  const extraKey = JSON.stringify(extra);
  const [rows, setRows] = useState([]);
  const [meta, setMeta] = useState({});
  const [pagination, setPagination] = useState({ total: 0, page: 1, limit: 10, totalPages: 0 });
  const [loading, setLoading] = useState(true);
  // Answers can come back out of order (a filter changed while the first load is still out): only the
  // answer to the latest request is shown, or an older one would overwrite the list the URL asks for.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const asked = ++latest.current;
    setLoading(true);
    try {
      const { data } = await api.get(endpoint, { search: debounced, limit, page, ...Object.fromEntries(JSON.parse(extraKey)) });
      if (asked !== latest.current) return;
      const { [key]: list, pagination: p, ...rest } = data;
      setRows(list || []);
      setPagination(p);
      setMeta(rest);
    } catch (e) {
      if (asked === latest.current) toast.error(e.message);
    } finally {
      if (asked === latest.current) setLoading(false);
    }
  }, [endpoint, key, debounced, limit, page, extraKey]);

  useEffect(() => {
    load();
  }, [load]);

  // Built from the address bar, not this render's params: two changes before a re-render (a tab click,
  // then a date typed straight away) would otherwise undo the first one.
  const set = (next) => {
    const live = new URLSearchParams(window.location.search);
    const kept = filters.map((f) => [f, live.get(f) || '']).filter(([, v]) => v);
    setParams({ ...Object.fromEntries(kept), search: live.get('search') || '', limit: live.get('limit') || '10', page: live.get('page') || '1', ...next });
  };
  return {
    rows, meta, pagination, loading, reload: load, search, limit, page,
    setSearch: (v) => set({ search: v, page: '1' }),
    setLimit: (v) => set({ limit: String(v), page: '1' }),
    setPage: (v) => set({ page: String(v) }),
    // one of the extra URL filters (blank = no filter); back to page 1
    filter: (k) => params.get(k) || '',
    setFilter: (k, v) => set({ [k]: v, page: '1' }),
  };
}
