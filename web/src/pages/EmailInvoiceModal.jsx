import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { Send } from 'lucide-react';
import { api } from '../api.js';
import { CancelButton, Field, Modal, SubmitButton, inputCls } from '../components/ui.jsx';

// Email an invoice, or with kind="quote" a quotation (a draft one is then marked as sent), with its PDF.
// With Settings → Email on Balance only, what the customer owes goes instead of the PDF: the server says
// which (GET …/email) and decides it again on the send.
// `onSent(data)`: after the server accepted it.
export default function EmailInvoiceModal({ invoice, onClose, onSent, kind = 'invoice' }) {
  const [to, setTo] = useState('');
  const [sending, setSending] = useState(false);
  const [sends, setSends] = useState(null);
  const isQuote = kind === 'quote';
  useEffect(() => {
    setTo(invoice?.customerEmail || '');
    setSends(null);
    if (!invoice) return;
    api.get(`/${isQuote ? 'quotations' : 'invoices'}/${invoice.id}/email`).then((r) => setSends(r.data.sends)).catch(() => setSends('document'));
  }, [invoice, isQuote]);
  const number = isQuote ? invoice?.quoteNumber : invoice?.invoiceNumber;

  const send = async (e) => {
    e.preventDefault();
    setSending(true);
    try {
      const r = await api.post(`/${isQuote ? 'quotations' : 'invoices'}/${invoice.id}/email`, { to });
      toast.success(r.message);
      onSent?.(r.data);
      onClose();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal isOpen={Boolean(invoice)} onClose={onClose} title={`Email ${number || (isQuote ? 'Quotation' : 'Invoice')}`} size="md">
      <form onSubmit={send} className="space-y-4">
        <Field label="Send To" required htmlFor="email-to">
          <input id="email-to" type="email" required value={to} onChange={(e) => setTo(e.target.value)} className={inputCls} />
        </Field>
        <p className="text-xs text-gray-500" data-testid="email-sends">
          {sends === 'balance'
            ? 'Settings → Email is on Balance only: the email says what the customer owes, with no PDF.'
            : `The ${isQuote ? 'quotation' : 'invoice'} PDF is attached to the email.${isQuote && invoice?.status === 'draft' ? ' The quotation is then marked as sent.' : ''}`}
        </p>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={sending} isDisabled={sends === null} icon={<Send size={16} />}>{sending ? 'Sending...' : 'Send Email'}</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}
