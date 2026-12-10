import { useEffect, useRef, useState } from 'react';
import { useMoney } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';

const ofMatrix = (r, matrixId) => Boolean(r.product) && r.matrixId === matrixId;
const isPrice = (rate) => rate !== '' && rate != null && Number.isFinite(Number(rate)) && Number(rate) >= 0;
// priced by the screen (price level or the customer's own), not typed, saved or quoted
const autoPriced = (r) => r.source === 'level' || r.source === 'customer';

// A price typed on one flavour of a matrix, for this invoice or quotation only (REQ-17.01, 17.02).
// The line it was typed on offers "Set price for all?" while other flavours of the matrix are listed;
// a flavour added afterwards asks "Use the price set for this matrix?". Nothing here is saved: the
// lines go to the server with their prices as any typed price does.
//
// rows: the screen's lines ({ key, product, matrixId, rate, source }).
// typePrice(key, rate): the screen's own "a price was typed on this line". Every price set here goes
// through it, line by line, so whatever the screen checks on a typed price is checked on each.
// setRow(key, patch): used only to put lines back as they were when "Set price for all?" is unticked.
export function useMatrixInvoicePrice({ rows, typePrice, setRow, canPrice }) {
  // matrixId -> { key: the line the price was typed on, all: ticked, before: the other lines as they
  // were before the tick, apart: lines that answered No }
  const [typed, setTyped] = useState(() => new Map());
  const [asking, setAsking] = useState(() => new Set()); // keys of added lines still to be answered
  const keep = (matrixId, entry) => setTyped((m) => new Map(m).set(matrixId, entry));
  const answered = (keys) => setAsking((a) => {
    if (!keys.some((k) => a.has(k))) return a;
    const next = new Set(a);
    for (const k of keys) next.delete(k);
    return next;
  });

  // The price set for a matrix is the one on the line it was typed on, for as long as that line holds it.
  const setFor = (matrixId) => {
    const entry = matrixId ? typed.get(matrixId) : null;
    const line = entry && rows.find((r) => r.key === entry.key);
    return line && ofMatrix(line, matrixId) && line.source === 'manual' ? { ...entry, rate: line.rate } : null;
  };
  const differs = (line, entry) => isPrice(entry.rate) && Number(line.rate) !== Number(entry.rate);

  // A line that got a product since the last render (search, scan or the grid): a different flavour
  // of a matrix with a price set asks. More of a product already listed adds no line, so never asks.
  const seen = useRef(new Map()); // line key -> product id
  useEffect(() => {
    const was = seen.current;
    seen.current = new Map(rows.map((r) => [r.key, r.product?.id]));
    if (!canPrice) return;
    const added = rows.filter((r) => r.product && was.get(r.key) !== r.product.id);
    if (!added.length) return;
    setAsking((a) => {
      const next = new Set(a);
      for (const r of added) {
        const entry = setFor(r.matrixId);
        if (entry && entry.key !== r.key && autoPriced(r) && differs(r, entry)) next.add(r.key);
        else next.delete(r.key);
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);

  // A price typed on a line. While "Set price for all?" is ticked on that line, the others follow.
  const type = (key, rate) => {
    typePrice(key, rate);
    answered([key]);
    const line = rows.find((r) => r.key === key);
    if (!line?.product || !line.matrixId) return;
    const entry = setFor(line.matrixId);
    if (entry?.key !== key) return keep(line.matrixId, { key, all: false, before: null, apart: new Set() });
    if (!entry.all) return;
    for (const r of rows) if (r.key !== key && ofMatrix(r, line.matrixId) && !entry.apart.has(r.key)) typePrice(r.key, rate);
  };

  const setAll = (matrixId, on) => {
    const entry = setFor(matrixId);
    if (!entry) return;
    const others = rows.filter((r) => r.key !== entry.key && ofMatrix(r, matrixId));
    if (on) {
      const before = new Map(others.map((r) => [r.key, { productId: r.product.id, rate: r.rate, source: r.source, rise: r.rise, remember: r.remember }]));
      for (const r of others) typePrice(r.key, entry.rate);
      keep(matrixId, { key: entry.key, all: true, before, apart: new Set() });
      answered(others.map((r) => r.key));
      return;
    }
    // unticked again: the other lines go back to the prices they had
    for (const r of others) {
      const was = entry.before?.get(r.key);
      if (was && was.productId === r.product.id) setRow(r.key, { rate: was.rate, source: was.source, rise: was.rise, remember: was.remember });
    }
    keep(matrixId, { key: entry.key, all: false, before: null, apart: entry.apart });
  };

  // What to show under a line's price: { all, onAll } on the line the price was typed on,
  // { ask: the price, onYes, onNo } on a flavour added afterwards, else null.
  const optionFor = (line) => {
    if (!canPrice || !line.product || !line.matrixId) return null;
    const entry = setFor(line.matrixId);
    if (!entry) return null;
    if (entry.key === line.key) {
      if (!rows.some((r) => r.key !== line.key && ofMatrix(r, line.matrixId))) return null;
      return { all: entry.all, onAll: (on) => setAll(line.matrixId, on) };
    }
    if (!asking.has(line.key) || !autoPriced(line) || !differs(line, entry)) return null;
    return {
      ask: Number(entry.rate),
      onYes: () => {
        typePrice(line.key, entry.rate);
        answered([line.key]);
      },
      // No holds even while "Set price for all?" stays ticked and the price is typed over again
      onNo: () => {
        keep(line.matrixId, { key: entry.key, all: entry.all, before: entry.before, apart: new Set(entry.apart).add(line.key) });
        answered([line.key]);
      },
    };
  };

  return { type, optionFor };
}

// Under a line's price: the tick box, or the question on a flavour added afterwards.
export default function MatrixPriceOption({ option }) {
  const { t } = useI18n();
  const money = useMoney();
  if (!option) return null;
  if (option.ask === undefined) {
    return (
      <label className="mt-1 flex items-center gap-1 text-[11px] text-gray-600 cursor-pointer select-none whitespace-nowrap" data-testid="matrix-price-all">
        <input type="checkbox" checked={option.all} onChange={(e) => option.onAll(e.target.checked)} className="h-3 w-3 accent-purple-600" />
        {t('inv.matrix_price_all', 'Set price for all?')}
      </label>
    );
  }
  const answer = 'px-1.5 py-0.5 rounded border border-gray-300 text-gray-700 hover:bg-gray-50 cursor-pointer';
  return (
    <div className="mt-1 text-[11px] text-gray-600" data-testid="matrix-price-ask">
      <p>{t('inv.matrix_price_ask', 'Use the price set for this matrix?')} <span className="font-semibold text-gray-950">{money(option.ask)}</span></p>
      <p className="mt-1 flex gap-1.5">
        <button type="button" onClick={option.onYes} className={answer}>{t('inv.matrix_price_yes', 'Yes')}</button>
        <button type="button" onClick={option.onNo} className={answer}>{t('inv.matrix_price_no', 'No')}</button>
      </p>
    </div>
  );
}
