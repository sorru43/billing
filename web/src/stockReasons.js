// The name of each reason stock moves for (server stock.js MOVE_REASONS), the same names the server's
// reports use (server/src/stock.js REASON_NAMES): the product page's history and the Reports page.
export const REASON_LABELS = {
  opening: 'Opening stock',
  invoice: 'Sale',
  invoice_edit: 'Invoice edit',
  invoice_cancel: 'Invoice cancelled',
  return: 'Return',
  receiving: 'Receiving',
  transfer_out: 'Transfer out',
  transfer_in: 'Transfer in',
  transfer_cancel: 'Transfer cancelled',
  adjustment: 'Adjustment',
  transfer_dispatch: 'Transfer dispatched',
  transfer_receive: 'Transfer received',
  transfer_return: 'Returned to sender',
  transfer_write_off: 'Lost in transit',
};
