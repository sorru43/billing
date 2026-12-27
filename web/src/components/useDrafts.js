import { useCallback, useEffect, useRef, useState } from 'react';

// Unfinished invoices and quotations, kept in this browser for the user who is making them, so a refresh, a
// closed tab or another page loses nothing. Each one is its own localStorage row, written on every change.
// sessionStorage says which one this tab is working on: that one comes back by itself. All the others are the
// "On hold" list: put there with Hold, or left behind by a tab that was closed.
// A tab holds a browser lock on the one it has open, so the same invoice is never open (and saved) twice.
const prefix = (userId) => `billing_draft:${userId}:`;
const openKey = (userId, kind) => `billing_draft_open:${userId}:${kind}`;
const lockName = (userId, id) => `billing_draft:${userId}:${id}`;

const attempt = (fn, otherwise = null) => {
  try {
    return fn();
  } catch {
    return otherwise; // storage is blocked or full, or the row is not ours to read
  }
};
const read = (userId, id) => attempt(() => JSON.parse(localStorage.getItem(prefix(userId) + id)));
const readAll = (userId, kind) => attempt(() => Object.keys(localStorage)
  .filter((k) => k.startsWith(prefix(userId)))
  .map((k) => attempt(() => JSON.parse(localStorage.getItem(k))))
  .filter((d) => d?.id && d.kind === kind && Array.isArray(d.data?.rows) && d.data.form)
  .sort((a, b) => b.at - a.at), []);
const setOpen = (userId, kind, id) => attempt(() => (id ? sessionStorage.setItem(openKey(userId, kind), id) : sessionStorage.removeItem(openKey(userId, kind))));

// The lock on one draft: a function that lets it go, or null when another tab has it. A refresh gives the
// old page's lock back a moment later, so it is waited for. A browser without locks just goes on.
function lock(userId, id, wait = 1500) {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), wait);
    navigator.locks
      .request(lockName(userId, id), { signal: stop.signal }, () => new Promise((release) => {
        clearTimeout(timer);
        resolve(release);
      }))
      .catch(() => resolve(null));
  });
}

// kind: 'invoice' | 'quote' (the Fast page's switch changes it, and the draft goes along).
// on: false while a saved document is edited or a quotation is converted: those are not drafts.
// start: the draft this tab was working on, for the page's first render. onTaken: another tab has it open
// (a duplicated tab), so this page must start empty.
export function useDrafts({ userId, kind, on, onTaken }) {
  const [start] = useState(() => {
    if (!on) return null;
    const id = attempt(() => sessionStorage.getItem(openKey(userId, kind)));
    const d = id && read(userId, id);
    return d?.kind === kind && Array.isArray(d.data?.rows) && d.data.form ? d : null;
  });
  const current = useRef(null);
  if (!current.current) current.current = start?.id || crypto.randomUUID();
  const mine = useRef(!start); // false until this tab has the lock on the draft it came back to
  const release = useRef(null);
  const [ready, setReady] = useState(!start); // turns true with `mine`, so the page saves what was typed meanwhile
  const [full, setFull] = useState(false); // the browser would not keep it
  const [held, setHeld] = useState([]);
  const refresh = useCallback(() => setHeld(on ? readAll(userId, kind).filter((d) => d.id !== current.current) : []), [on, userId, kind]);

  const latest = useRef({});
  latest.current = { onTaken };
  useEffect(() => {
    if (!on) return undefined;
    let live = true;
    const id = current.current;
    lock(userId, id).then((free) => {
      if (!live || current.current !== id) return free?.();
      if (free) {
        release.current = free;
        mine.current = true;
        setReady(true);
        return undefined;
      }
      current.current = crypto.randomUUID();
      mine.current = true;
      setReady(true);
      latest.current.onTaken?.();
      refresh();
      return undefined;
    });
    return () => {
      live = false;
      release.current?.();
      release.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, userId]);

  useEffect(() => {
    refresh();
    window.addEventListener('storage', refresh); // another tab held or finished one
    return () => window.removeEventListener('storage', refresh);
  }, [refresh]);

  // A new empty draft in this tab; what was here stays in the list (unless removed first).
  const fresh = (id = crypto.randomUUID(), free = null) => {
    release.current?.();
    current.current = id;
    release.current = free;
    mine.current = true;
    if (!free) {
      lock(userId, id).then((f) => {
        if (current.current === id && !release.current) release.current = f;
        else f?.();
      });
    }
  };

  return {
    start,
    ready,
    held,
    full,
    // what the page shows now, or null when there is nothing worth keeping
    save(content) {
      if (!on || !mine.current) return;
      const id = current.current;
      if (!content) {
        attempt(() => localStorage.removeItem(prefix(userId) + id));
        setOpen(userId, kind, null);
        return;
      }
      const kept = attempt(() => {
        localStorage.setItem(prefix(userId) + id, JSON.stringify({ ...content, id, kind, at: Date.now() }));
        return true;
      }, false);
      setFull(!kept);
      setOpen(userId, kind, id);
    },
    // Hold: it leaves the page and waits in the list.
    hold() {
      setOpen(userId, kind, null);
      fresh();
      refresh();
    },
    // Saved as a real invoice, or deleted.
    remove(id = current.current) {
      attempt(() => localStorage.removeItem(prefix(userId) + id));
      if (id === current.current) {
        setOpen(userId, kind, null);
        fresh();
      }
      refresh();
    },
    // Opens one from the list in this tab; null when another tab has it open or it is gone.
    async take(id) {
      const free = await lock(userId, id, 300);
      const d = free && read(userId, id);
      if (!d) {
        free?.();
        refresh();
        return null;
      }
      fresh(id, free);
      setOpen(userId, kind, id);
      refresh();
      return d;
    },
    // Deletes one from the list, unless another tab is working on it.
    async discard(id) {
      const free = await lock(userId, id, 300);
      if (free) attempt(() => localStorage.removeItem(prefix(userId) + id));
      free?.();
      refresh();
      return Boolean(free);
    },
    // The Fast page's switch: the draft is about to be of the other kind.
    leaveKind: () => setOpen(userId, kind, null),
  };
}
