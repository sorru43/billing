import { createContext, useContext, useEffect, useState } from 'react';
import { Check, ChevronDown, Globe } from 'lucide-react';

export const LANGUAGES = [
  { code: 'en', label: 'English', flag: '🇺🇸' },
  { code: 'fr', label: 'Français', flag: '🇫🇷' },
];

export const translations = {
  en: {
    // Navigation & Main
    'nav.main': 'Main',
    'nav.dashboard': 'Dashboard',
    'nav.inventory_sales': 'Inventory & Sales',
    'nav.products_services': 'Product / Services',
    'nav.products': 'Products',
    'nav.matrix_items': 'Matrix Items',
    'nav.categories': 'Categories',
    'nav.brands': 'Brands',
    'nav.customers': 'Customers',
    'nav.invoices': 'Invoices',
    'nav.payment_history': 'Payment History',
    'nav.returns': 'Returns',
    'nav.receiving_inventory': 'Receiving Inventory',
    'nav.receivings': 'Receivings',
    'nav.purchase_orders': 'Purchase Orders',
    'nav.vendors': 'Vendors',
    'nav.import_export': 'Import / Export',
    'nav.roles_permissions': 'Roles & Permissions',
    'nav.users': 'Users',
    'nav.roles': 'Roles & Permissions',
    'nav.reports': 'Reports',
    'nav.settings': 'Settings',
    'nav.company_settings': 'Company Settings',
    'nav.profile': 'Profile',
    'nav.logout': 'Logout',
    'nav.new_invoice': 'New Invoice',
    'nav.new_product': 'New Product',

    // Payment clearance (cheque / wire)
    'nav.payments': 'Payments',
    'nav.pending_payments': 'Pending Payments',
    'nav.vendor_cheques': 'Vendor Checks',
    'status.pending': 'Pending',
    'status.deposited': 'Deposited',
    'status.cleared': 'Cleared',
    'status.bounced': 'Bounced',
    'inv.zelle_only': 'Zelle',
    'inv.tab_all': 'All',
    'dash.pending_payments': 'Pending Payments',
    'dash.pending_cheques': 'Pending checks',
    'dash.pending_amount': 'Waiting to clear',
    'pay.cheque': 'Check',
    'pay.wire': 'Wire',
    'pay.payment': 'Payment',
    'pay.payments': 'Payments',
    'pay.payment_lc': 'payment',
    'pay.payments_lc': 'payments',
    'pay.pending_word': 'pending',
    'pay.bounced_word': 'bounced',
    'pay.bank_name': 'Bank (optional)',
    'pay.cheque_date': 'Date on check (optional)',
    'pay.pending_note': 'payments stay pending until someone marks them cleared. The invoice and the customer\'s balance only count the money then.',
    'pay.mark_cleared': 'Mark Cleared',
    'pay.clear_help': 'The money now counts: it pays the invoice it was taken for first, then the customer\'s oldest unpaid invoices; anything left becomes credit.',
    'pay.cleared_on': 'Cleared on',
    'pay.mark_deposited': 'Mark Deposited',
    'pay.change_deposit': 'Change deposit date',
    'pay.deposited': 'deposited',
    'pay.deposited_on': 'Deposited on',
    'pay.deposit_help': 'The check is at the bank. It still counts as unpaid until it is marked cleared.',
    'pay.to_deposit': 'To deposit today',
    'pay.remove_deposit': 'Remove date',
    'pay.note': 'Note (optional)',
    'pay.mark_bounced': 'Mark Bounced',
    'pay.mark_bounced_admin': 'Mark Bounced (Admin)',
    'pay.cancel_payment': 'Cancel Payment',
    'pay.cancel_payment_admin': 'Cancel Payment (Admin)',
    'pay.reverse_cleared_help': 'This payment has already cleared. It will be taken back: the invoices it paid owe it again, credit it left is removed, and anything that can\'t go back on an invoice (archived) is added to the customer\'s balance.',
    'pay.reverse_pending_help': 'It was never counted, so the invoice stays as it is.',
    'pay.bounced_on': 'Bounced on',
    'pay.cancelled_on': 'Cancelled on',
    'pay.reason': 'Reason',
    'pay.bounce_charge': 'Add bounce charge ($, optional)',
    'pay.pending_until_cleared': 'pending until cleared',
    'pay.ref_notes': 'Reference / Notes',
    'pay.recorded_by': 'Recorded By',
    'pay.search_history': 'Search payment #, customer, check #, invoice...',
    'pay.search_pending': 'Search customer, check #, bank, invoice...',
    'pay.found': 'found',
    'pay.total_counted': 'total (cleared + pending)',
    'pay.total_lc': 'total',
    'pay.bank_wire': 'Bank / Wire',
    'pay.wire_ref': 'Wire reference (optional)',
    'pay.bank_account': 'Bank Account',
    'pay.ach': 'ACH',
    'pay.ach_ref': 'ACH reference (optional)',
    'inv.select_method_amount': '(Select method & amount)',
    'pay.other_word': 'Other',
    'pay.pending_clearance': 'Pending clearance (not counted yet)',
    'pay.status_pending': 'Pending clearance',
    'pay.has_pending': 'Has pending payment',
    'pay.on_this_invoice': 'Payments on this invoice',
    'pay.date': 'Date',
    'pay.method': 'Method',
    'pay.reference': 'Reference / Bank',
    'pay.amount': 'Amount',
    'pay.applied_here': 'On this invoice',
    'pay.status': 'Status',
    'pay.cheque_dated': 'dated',
    'pay.received_pending': 'Payment received (pending clearance)',
    'pay.from': 'From',
    'pay.to': 'To',
    'pay.all_methods': 'All methods',
    'pay.all_statuses': 'All statuses',
    'pay.pending_total': 'Waiting for the bank',
    'pay.pending_help': 'These are not counted as paid yet. Mark them cleared when the money is in the bank, or bounced if the bank returns them.',
    'pay.clear_selected': 'Mark selected as Cleared',
    'pay.any_age': 'Any age',
    'pay.older_than': 'Older than',
    'pay.days': 'days',
    'pay.customer': 'Customer',
    'pay.invoice': 'Invoice',
    'pay.cheque_no': 'Check # / Ref',
    'pay.bank': 'Bank',
    'pay.cheque_date_short': 'Check Date',
    'pay.days_pending': 'Days Pending',
    'pay.none_pending': 'No payments waiting to clear',

    // Common Actions
    'action.save': 'Save',
    'action.saving': 'Saving...',
    'action.cancel': 'Cancel',
    'action.edit': 'Edit',
    'action.delete': 'Delete',
    'action.actions': 'Actions',
    'action.search': 'Search',
    'action.filter': 'Filter',
    'action.print': 'Print',
    'action.email': 'Email',
    'action.export': 'Export',
    'action.import': 'Import',
    'action.done': 'Done',
    'action.close': 'Close',
    'action.add_row': 'Add New Row',
    'action.scan_barcode': 'Scan Barcode',
    'action.lookup_api': 'Lookup API',
    'action.generate': 'Generate',
    'action.confirm': 'Confirm',
    'action.download': 'Download',

    // Invoices
    'inv.new_invoice': 'New Invoice',
    'inv.invoice_number': 'Invoice Number',
    'inv.invoice_date': 'Invoice Date',
    'inv.customer': 'Customer',
    'inv.price_level': 'Price Level',
    'inv.item': 'Item',
    'inv.description': 'Description',
    'inv.quantity': 'Quantity',
    'inv.price': 'Price ($)',
    'inv.total': 'Total',
    'inv.subtotal': 'Subtotal',
    'inv.discount': 'Discount',
    'inv.tax': 'Tax',
    'inv.notes': 'Additional Notes',
    'inv.invoice_total': 'Invoice Total',
    'inv.payment': 'Payment',
    'inv.not_paid': 'Not Paid (Credit / Owed)',
    'inv.cash': 'Cash',
    'inv.check': 'Check',
    'inv.check_num': 'Check # (optional)',
    'inv.zelle': 'Zelle',
    'inv.card': 'Card',
    'inv.full': 'Full',
    'inv.total_paid': 'Total Paid',
    'inv.balance_due': 'Balance Due',
    'inv.change': 'Change',
    'inv.status': 'Payment Status',
    'inv.status_unpaid': 'Unpaid',
    'inv.status_paid': 'Paid in Full',
    'inv.status_partial': 'Partial Payment',
    'inv.save_unpaid': 'Save as Unpaid',
    'inv.mark_paid': 'Mark as Paid',
    'inv.mark_unpaid': 'Mark as Unpaid',
    'inv.payment_option': 'Payment Option',
    'inv.payment_entered': 'Payment entered',
    'inv.search_customer': 'Search customer by name or phone...',
    'inv.add_new_customer': 'Add New Customer',
    'inv.customer_price': 'Customer price',
    'inv.remember_price': 'Keep as their price',
    'inv.matrix_price_all': 'Set price for all?',
    'inv.matrix_price_ask': 'Use the price set for this matrix?',
    'inv.matrix_price_yes': 'Yes',
    'inv.matrix_price_no': 'No',
    'inv.cost_up': 'cost up',
    'inv.next': 'Next',
    'inv.back': 'Back',
    'inv.back_to_items': 'Back to items',
    'inv.take_payment': 'Take payment',
    'inv.full_screen': 'Full screen',
    'inv.exit_full_screen': 'Exit full screen',
    'inv.price_locked': "Your role can't change prices",
    'inv.extra_kept': 'Extra (kept on their account)',
    'inv.extra_kept_note': "Not change: it pays this customer's older unpaid invoices first, and the rest stays as credit for their next invoice.",
    'inv.extra_info': 'Extra Information',

    // Customers
    'cust.customers': 'Customers',
    'cust.new_customer': 'New Customer',
    'cust.name': 'Customer Name',
    'cust.phone': 'Phone',
    'cust.email': 'Email',
    'cust.address': 'Address',
    'cust.total_sales': 'Total Sales',
    'cust.total_owed': 'Total Owed',
    'cust.balance': 'Balance',
    'cust.settle_balance': 'Settle Balance / Receive Payment',
    'cust.payment_history': 'Payment History',
    'cust.invoices': 'Invoices',

    // Products
    'prod.products': 'Products',
    'prod.new_product': 'New Product',
    'prod.name': 'Product Name',
    'prod.barcode': 'Barcode',
    'prod.category': 'Category',
    'prod.brand': 'Brand',
    'prod.cost': 'Cost',
    'prod.selling_price': 'Selling Price',
    'prod.top_customer_price': 'Top Customer Price',
    'prod.jobber_price': 'Jobber Price',
    'prod.stock': 'Stock',
    'prod.in_stock': 'in stock',
    'po.qty_title': 'Order quantity',
    'po.qty_in_stock': 'In stock now',
    'po.qty_on_order': 'Already on this order',
    'po.qty_label': 'Quantity to order',
    'po.qty_add_more': 'Quantity to add',
    'po.qty_invalid': 'Type a whole number, 1 or more',
    'po.qty_add': 'Add to order',
    'prod.alert_at': 'Alert at',
    'prod.status': 'Status',
    'prod.active': 'Active',
    'prod.inactive': 'Inactive',

    // Dashboard & Stats
    'dash.dashboard': 'Dashboard',
    'dash.morning': 'Good Morning',
    'dash.afternoon': 'Good Afternoon',
    'dash.evening': 'Good Evening',
    'dash.welcome': 'Welcome back! Stay on top of your products and invoices today.',
    'dash.change_login': 'Change Login',
    'dash.inventory': 'Inventory',
    'dash.products': 'Products',
    'dash.categories': 'Categories',
    'dash.low_stock': 'Low Stock',
    'dash.out_of_stock': 'Out of Stock',
    'dash.sales': 'Sales (live invoices)',
    'dash.invoices': 'Invoices',
    'dash.total_sales': 'Total Sales',
    'dash.paid_amount': 'Paid Amount',
    'dash.amount_due': 'Amount Due',
    'dash.overview': 'Overview',
    'dash.stock_value': 'Stock Value (Cost)',
    'dash.staff_users': 'Staff Users',
    'dash.recent_invoices': 'Recent Invoices',
    'dash.view_all': 'View all →',
    'dash.no_invoices': 'No invoices yet.',
    'dash.order_now': 'Order now →',
    'dash.well_stocked': 'All products are well stocked.',
    'dash.left': 'left',
    'dash.alert_at': 'alert at',
    'dash.product': 'Product',
    'dash.total': 'Total',
    'dash.welcome_stock': 'Welcome back! Stay on top of your stock today.',
    'dash.recent_transfers': 'Recent Transfers',
    'dash.no_transfers': 'No transfers yet.',
    'dash.units': 'units',

    // Language
    'lang.language': 'Language',
    'lang.english': 'English',
    'lang.french': 'Français',

    // Statuses
    'status.paid': 'Paid',
    'status.unpaid': 'Unpaid',
    'status.partial': 'Partial',
    'status.draft': 'Draft',
    'status.sent': 'Sent',
    'status.void': 'Void',
    'status.open': 'Open',
    'status.received': 'Received',
    'status.cancelled': 'Cancelled',

    // Login
    'login.welcome': 'Welcome Back',
    'login.signin_desc': 'Sign in to access the dashboard',
    'login.email': 'Employee code or email',
    'home.no_pages': 'Your role has no pages yet. Ask your admin.',
    'login.password': 'Password',
    'login.remember': 'Remember me',
    'login.button': 'Login',
    'login.logging_in': 'Logging in...',

    // Barcode scanning (New Invoice)
    'scan.start': 'Scan barcodes',
    'scan.stop': 'Stop scanning',
    'scan.box': 'Scan or type a barcode',
    'scan.box_hint': 'Scan barcode (or type + Enter)',
    'scan.ready': 'Ready. Each scan adds 1; scanning the same item again adds 1 more.',
    'scan.sound_on': 'Turn scan beep on',
    'scan.sound_off': 'Turn scan beep off',
    'scan.not_found': 'Product not found',
    'scan.not_found_text': 'No product has this barcode:',
    'scan.inactive': 'Product is turned off',
    'scan.inactive_text': 'is turned off, so it cannot be sold. Turn it on under Products.',
    'scan.no_stock': 'Not enough stock',
    'scan.only': 'only',
    'scan.in_stock': 'in stock',
    'scan.no_stock_text': 'It was not added again. Receive more stock, or allow out-of-stock sales in Settings.',
    'scan.failed': 'Scan failed',
    'scan.ask_manager': 'Ask a manager to add it under Products, or search for the item by name.',
    'scan.next_closes': 'Scanning the next item closes this message.',
    'scan.continue': 'Continue scanning',
    'scan.add_product': 'Add as new product',
    'scan.add_title': 'Add new product',
    'scan.barcode': 'Barcode',
    'scan.lookup': 'Fill in from barcode',
    'scan.found_via': 'Found via',
    'scan.lookup_none': 'No details found for this barcode. Type them in.',
    'scan.name': 'Product name',
    'scan.category': 'Category',
    'scan.pick_category': 'Select category',
    'scan.loading': 'Loading...',
    'scan.no_categories': 'No categories yet: add one under Categories first.',
    'scan.selling_price': 'Selling price',
    'scan.stock': 'Stock on hand',
    'scan.cost': 'Cost (optional)',
    'scan.price_note': 'Top customer and jobber prices start at the selling price; change them later under Products.',
    'scan.back': 'Back',
    'scan.save_add': 'Save & add to invoice',
    'scan.saved_not_found': 'Product saved, but it could not be added. Scan it again.',
    'scan.created': 'product added to the catalog',
    'scan.not_in_products': 'Not in your products',
    'scan.from_list': 'from your barcode list',
    'scan.listed_note': 'From your barcode list. It is not one of your products, so it has no price or stock.',
  },
  fr: {
    // Navigation & Main
    'nav.main': 'Principal',
    'nav.dashboard': 'Tableau de bord',
    'nav.inventory_sales': 'Stock & Ventes',
    'nav.products_services': 'Produits & Services',
    'nav.products': 'Produits',
    'nav.matrix_items': 'Articles matriciels',
    'nav.categories': 'Catégories',
    'nav.brands': 'Marques',
    'nav.customers': 'Clients',
    'nav.invoices': 'Factures',
    'nav.payment_history': 'Historique des paiements',
    'nav.returns': 'Retours',
    'nav.receiving_inventory': 'Réception de stock',
    'nav.receivings': 'Réceptions',
    'nav.purchase_orders': 'Bons de commande',
    'nav.vendors': 'Fournisseurs',
    'nav.import_export': 'Importer / Exporter',
    'nav.roles_permissions': 'Rôles & Permissions',
    'nav.users': 'Utilisateurs',
    'nav.roles': 'Rôles & Permissions',
    'nav.reports': 'Rapports',
    'nav.settings': 'Paramètres',
    'nav.company_settings': "Paramètres de l'entreprise",
    'nav.profile': 'Profil',
    'nav.logout': 'Déconnexion',
    'nav.new_invoice': 'Nouvelle facture',
    'nav.new_product': 'Nouveau produit',

    // Payment clearance (cheque / wire)
    'nav.payments': 'Paiements',
    'nav.pending_payments': 'Paiements en attente',
    'nav.vendor_cheques': 'Chèques fournisseurs',
    'status.pending': 'En attente',
    'status.deposited': 'Déposé',
    'status.cleared': 'Encaissé',
    'status.bounced': 'Rejeté',
    'inv.zelle_only': 'Zelle',
    'inv.tab_all': 'Toutes',
    'dash.pending_payments': 'Paiements en attente',
    'dash.pending_cheques': 'Chèques en attente',
    'dash.pending_amount': 'En attente d’encaissement',
    'pay.cheque': 'Chèque',
    'pay.wire': 'Virement',
    'pay.payment': 'Paiement',
    'pay.payments': 'Paiements',
    'pay.payment_lc': 'paiement',
    'pay.payments_lc': 'paiements',
    'pay.pending_word': 'en attente',
    'pay.bounced_word': 'rejeté',
    'pay.bank_name': 'Banque (optionnel)',
    'pay.cheque_date': 'Date du chèque (optionnel)',
    'pay.pending_note': 'Les paiements restent en attente jusqu\'à ce qu\'ils soient marqués encaissés. La facture et le solde du client ne les comptent qu\'à ce moment-là.',
    'pay.mark_cleared': 'Marquer encaissé',
    'pay.clear_help': 'L\'argent compte maintenant : il paie d\'abord la facture concernée, puis les plus anciennes factures impayées du client ; le reste devient un crédit.',
    'pay.cleared_on': 'Encaissé le',
    'pay.mark_deposited': 'Marquer déposé',
    'pay.change_deposit': 'Modifier la date de dépôt',
    'pay.deposited': 'déposé le',
    'pay.deposited_on': 'Déposé le',
    'pay.deposit_help': 'Le chèque est à la banque. Il reste impayé jusqu’à ce qu’il soit marqué encaissé.',
    'pay.to_deposit': 'À déposer aujourd’hui',
    'pay.remove_deposit': 'Retirer la date',
    'pay.note': 'Note (optionnel)',
    'pay.mark_bounced': 'Marquer rejeté',
    'pay.mark_bounced_admin': 'Marquer rejeté (Admin)',
    'pay.cancel_payment': 'Annuler le paiement',
    'pay.cancel_payment_admin': 'Annuler le paiement (Admin)',
    'pay.reverse_cleared_help': 'Ce paiement est déjà encaissé. Il sera repris : les factures qu\'il a payées redeviennent dues, le crédit qu\'il a laissé est retiré, et ce qui ne peut pas revenir sur une facture (archivée) est ajouté au solde du client.',
    'pay.reverse_pending_help': 'Il n\'a jamais été compté : la facture reste telle quelle.',
    'pay.bounced_on': 'Rejeté le',
    'pay.cancelled_on': 'Annulé le',
    'pay.reason': 'Motif',
    'pay.bounce_charge': 'Ajouter des frais de rejet (optionnel)',
    'pay.pending_until_cleared': 'en attente d\'encaissement',
    'pay.ref_notes': 'Référence / Notes',
    'pay.recorded_by': 'Enregistré par',
    'pay.search_history': 'Rechercher n° de paiement, client, n° de chèque, facture...',
    'pay.search_pending': 'Rechercher client, n° de chèque, banque, facture...',
    'pay.found': 'trouvé(s)',
    'pay.total_counted': 'total (encaissé + en attente)',
    'pay.total_lc': 'total',
    'pay.bank_wire': 'Banque / Virement',
    'pay.wire_ref': 'Référence du virement (optionnel)',
    'pay.bank_account': 'Compte bancaire',
    'pay.ach': 'ACH',
    'pay.ach_ref': 'Référence ACH (optionnel)',
    'inv.select_method_amount': '(Choisissez le mode et le montant)',
    'pay.other_word': 'Autres',
    'pay.pending_clearance': 'En attente d\'encaissement (pas encore compté)',
    'pay.status_pending': 'En attente d\'encaissement',
    'pay.has_pending': 'Paiement en attente',
    'pay.on_this_invoice': 'Paiements sur cette facture',
    'pay.date': 'Date',
    'pay.method': 'Mode',
    'pay.reference': 'Référence / Banque',
    'pay.amount': 'Montant',
    'pay.applied_here': 'Sur cette facture',
    'pay.status': 'Statut',
    'pay.cheque_dated': 'daté du',
    'pay.received_pending': 'Paiement reçu (en attente d\'encaissement)',
    'pay.from': 'Du',
    'pay.to': 'Au',
    'pay.all_methods': 'Tous les modes',
    'pay.all_statuses': 'Tous les statuts',
    'pay.pending_total': 'En attente de la banque',
    'pay.pending_help': 'Ils ne sont pas encore comptés comme payés. Marquez-les encaissés quand l\'argent est en banque, ou rejetés si la banque les renvoie.',
    'pay.clear_selected': 'Marquer la sélection encaissée',
    'pay.any_age': 'Toute ancienneté',
    'pay.older_than': 'Plus de',
    'pay.days': 'jours',
    'pay.customer': 'Client',
    'pay.invoice': 'Facture',
    'pay.cheque_no': 'N° chèque / Réf.',
    'pay.bank': 'Banque',
    'pay.cheque_date_short': 'Date du chèque',
    'pay.days_pending': 'Jours en attente',
    'pay.none_pending': 'Aucun paiement en attente d\'encaissement',

    // Common Actions
    'action.save': 'Enregistrer',
    'action.saving': 'Enregistrement...',
    'action.cancel': 'Annuler',
    'action.edit': 'Modifier',
    'action.delete': 'Supprimer',
    'action.actions': 'Actions',
    'action.search': 'Rechercher',
    'action.filter': 'Filtrer',
    'action.print': 'Imprimer',
    'action.email': 'Envoyer par email',
    'action.export': 'Exporter',
    'action.import': 'Importer',
    'action.done': 'Terminé',
    'action.close': 'Fermer',
    'action.add_row': 'Ajouter une ligne',
    'action.scan_barcode': 'Scanner code-barres',
    'action.lookup_api': 'Rechercher API',
    'action.generate': 'Générer',
    'action.confirm': 'Confirmer',
    'action.download': 'Télécharger',

    // Invoices
    'inv.new_invoice': 'Nouvelle facture',
    'inv.invoice_number': 'N° de facture',
    'inv.invoice_date': 'Date de facturation',
    'inv.customer': 'Client',
    'inv.price_level': 'Niveau de prix',
    'inv.item': 'Article',
    'inv.description': 'Description',
    'inv.quantity': 'Quantité',
    'inv.price': 'Prix unitaire ($)',
    'inv.total': 'Total',
    'inv.subtotal': 'Sous-total',
    'inv.discount': 'Remise',
    'inv.tax': 'Taxe',
    'inv.notes': 'Notes / Conditions',
    'inv.invoice_total': 'Total de la facture',
    'inv.payment': 'Paiement',
    'inv.not_paid': 'Non payé (À crédit)',
    'inv.cash': 'Espèces',
    'inv.check': 'Chèque',
    'inv.check_num': 'N° de chèque (optionnel)',
    'inv.zelle': 'Virement / Zelle',
    'inv.card': 'Carte bancaire',
    'inv.full': 'Tout',
    'inv.total_paid': 'Total payé',
    'inv.balance_due': 'Solde dû',
    'inv.change': 'Monnaie rendue',
    'inv.status': 'Statut du paiement',
    'inv.status_unpaid': 'Impayé',
    'inv.status_paid': 'Payé intégralement',
    'inv.status_partial': 'Paiement partiel',
    'inv.save_unpaid': 'Enregistrer comme impayé',
    'inv.mark_paid': 'Marquer comme payé',
    'inv.mark_unpaid': 'Marquer comme impayé',
    'inv.payment_option': 'Option de paiement',
    'inv.payment_entered': 'Paiement saisi',
    'inv.search_customer': 'Rechercher client par nom ou tél...',
    'inv.add_new_customer': 'Ajouter un client',
    'inv.customer_price': 'Prix du client',
    'inv.remember_price': 'Garder comme son prix',
    'inv.matrix_price_all': 'Appliquer ce prix à tous ?',
    'inv.matrix_price_ask': 'Utiliser le prix fixé pour cette matrice ?',
    'inv.matrix_price_yes': 'Oui',
    'inv.matrix_price_no': 'Non',
    'inv.cost_up': 'coût en hausse de',
    'inv.next': 'Suivant',
    'inv.back': 'Retour',
    'inv.back_to_items': 'Retour aux articles',
    'inv.take_payment': 'Encaisser',
    'inv.full_screen': 'Plein écran',
    'inv.exit_full_screen': 'Quitter le plein écran',
    'inv.price_locked': 'Votre rôle ne peut pas changer les prix',
    'inv.extra_kept': 'Excédent (gardé sur son compte)',
    'inv.extra_kept_note': "Ce n'est pas de la monnaie à rendre : il paie d'abord les anciennes factures impayées de ce client, et le reste est gardé en crédit pour sa prochaine facture.",
    'inv.extra_info': 'Informations complémentaires',

    // Customers
    'cust.customers': 'Clients',
    'cust.new_customer': 'Nouveau client',
    'cust.name': 'Nom du client',
    'cust.phone': 'Téléphone',
    'cust.email': 'Email',
    'cust.address': 'Adresse',
    'cust.total_sales': 'Ventes totales',
    'cust.total_owed': 'Total dû',
    'cust.balance': 'Solde',
    'cust.settle_balance': 'Encaisser un paiement / Régler le solde',
    'cust.payment_history': 'Historique des paiements',
    'cust.invoices': 'Factures',

    // Products
    'prod.products': 'Produits',
    'prod.new_product': 'Nouveau produit',
    'prod.name': 'Nom du produit',
    'prod.barcode': 'Code-barres',
    'prod.category': 'Catégorie',
    'prod.brand': 'Marque',
    'prod.cost': "Coût d'achat",
    'prod.selling_price': 'Prix de vente',
    'prod.top_customer_price': 'Prix client privilégié',
    'prod.jobber_price': 'Prix grossiste / Jobber',
    'prod.stock': 'Stock',
    'prod.in_stock': 'en stock',
    'po.qty_title': 'Quantité à commander',
    'po.qty_in_stock': 'En stock actuellement',
    'po.qty_on_order': 'Déjà sur cette commande',
    'po.qty_label': 'Quantité à commander',
    'po.qty_add_more': 'Quantité à ajouter',
    'po.qty_invalid': 'Saisissez un nombre entier, 1 ou plus',
    'po.qty_add': 'Ajouter à la commande',
    'prod.alert_at': 'Alerte à',
    'prod.status': 'Statut',
    'prod.active': 'Actif',
    'prod.inactive': 'Inactif',

    // Dashboard & Stats
    'dash.dashboard': 'Tableau de bord',
    'dash.morning': 'Bonjour',
    'dash.afternoon': 'Bon après-midi',
    'dash.evening': 'Bonsoir',
    'dash.welcome': "Bienvenue ! Suivez vos produits et factures aujourd'hui.",
    'dash.change_login': 'Modifier la connexion',
    'dash.inventory': 'Inventaire',
    'dash.products': 'Produits',
    'dash.categories': 'Catégories',
    'dash.low_stock': 'Stock bas',
    'dash.out_of_stock': 'Rupture de stock',
    'dash.sales': 'Ventes (factures en cours)',
    'dash.invoices': 'Factures',
    'dash.total_sales': 'Ventes totales',
    'dash.paid_amount': 'Montant encaissé',
    'dash.amount_due': 'Montant restant dû',
    'dash.overview': "Vue d'ensemble",
    'dash.stock_value': 'Valeur du stock (coût)',
    'dash.staff_users': 'Utilisateurs',
    'dash.recent_invoices': 'Factures récentes',
    'dash.view_all': 'Voir tout →',
    'dash.no_invoices': 'Aucune facture pour le moment.',
    'dash.order_now': 'Commander →',
    'dash.well_stocked': 'Tous les produits sont bien approvisionnés.',
    'dash.left': 'restant(s)',
    'dash.alert_at': 'alerte à',
    'dash.product': 'Produit',
    'dash.total': 'Total',
    'dash.welcome_stock': "Bienvenue ! Suivez votre stock aujourd'hui.",
    'dash.recent_transfers': 'Transferts récents',
    'dash.no_transfers': 'Aucun transfert pour le moment.',
    'dash.units': 'unités',

    // Language
    'lang.language': 'Langue',
    'lang.english': 'English',
    'lang.french': 'Français',

    // Statuses
    'status.paid': 'Payé',
    'status.unpaid': 'Impayé',
    'status.partial': 'Partiel',
    'status.draft': 'Brouillon',
    'status.sent': 'Envoyé',
    'status.void': 'Annulé',
    'status.open': 'Ouvert',
    'status.received': 'Reçu',
    'status.cancelled': 'Annulé',

    // Login
    'login.welcome': 'Bienvenue',
    'login.signin_desc': 'Connectez-vous pour accéder au tableau de bord',
    'login.email': 'Code employé ou email',
    'home.no_pages': "Votre rôle n'a encore aucune page. Demandez à votre administrateur.",
    'login.password': 'Mot de passe',
    'login.remember': 'Se souvenir de moi',
    'login.button': 'Connexion',
    'login.logging_in': 'Connexion en cours...',

    // Barcode scanning (New Invoice)
    'scan.start': 'Scanner des codes-barres',
    'scan.stop': 'Arrêter le scan',
    'scan.box': 'Scanner ou saisir un code-barres',
    'scan.box_hint': 'Scannez (ou saisissez + Entrée)',
    'scan.ready': 'Prêt. Chaque scan ajoute 1 ; rescanner le même article en ajoute 1 de plus.',
    'scan.sound_on': 'Activer le bip de scan',
    'scan.sound_off': 'Couper le bip de scan',
    'scan.not_found': 'Produit introuvable',
    'scan.not_found_text': "Aucun produit n'a ce code-barres :",
    'scan.inactive': 'Produit désactivé',
    'scan.inactive_text': 'est désactivé et ne peut pas être vendu. Activez-le dans Produits.',
    'scan.no_stock': 'Stock insuffisant',
    'scan.only': 'seulement',
    'scan.in_stock': 'en stock',
    'scan.no_stock_text': "Il n'a pas été ajouté. Réceptionnez du stock ou autorisez la vente hors stock dans les Paramètres.",
    'scan.failed': 'Échec du scan',
    'scan.ask_manager': "Demandez à un responsable de l'ajouter dans Produits, ou cherchez l'article par son nom.",
    'scan.next_closes': "Scanner l'article suivant ferme ce message.",
    'scan.continue': 'Continuer le scan',
    'scan.add_product': 'Ajouter comme nouveau produit',
    'scan.add_title': 'Nouveau produit',
    'scan.barcode': 'Code-barres',
    'scan.lookup': 'Remplir depuis le code-barres',
    'scan.found_via': 'Trouvé via',
    'scan.lookup_none': 'Aucune information trouvée pour ce code-barres. Saisissez-les.',
    'scan.name': 'Nom du produit',
    'scan.category': 'Catégorie',
    'scan.pick_category': 'Choisir une catégorie',
    'scan.loading': 'Chargement...',
    'scan.no_categories': "Aucune catégorie : créez-en une dans Catégories d'abord.",
    'scan.selling_price': 'Prix de vente',
    'scan.stock': 'Stock disponible',
    'scan.cost': 'Coût (facultatif)',
    'scan.price_note': 'Les prix client privilégié et grossiste reprennent le prix de vente ; modifiez-les plus tard dans Produits.',
    'scan.back': 'Retour',
    'scan.save_add': 'Enregistrer et ajouter à la facture',
    'scan.saved_not_found': "Produit enregistré, mais il n'a pas pu être ajouté. Scannez-le à nouveau.",
    'scan.created': 'produit ajouté au catalogue',
    'scan.not_in_products': 'Pas dans vos produits',
    'scan.from_list': 'de votre liste de codes-barres',
    'scan.listed_note': "Dans votre liste de codes-barres. Ce n'est pas un de vos produits : il n'a ni prix ni stock.",
  },
};

export function isShowcaseHost() {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return host === 'billing.wise-hustlers.com' || host === 'localhost' || host === '127.0.0.1';
}

const LanguageContext = createContext(null);

export function LanguageProvider({ children }) {
  const [lang, setLangState] = useState(() => {
    try {
      return localStorage.getItem('billing_lang') || 'en';
    } catch {
      return 'en';
    }
  });

  const setLang = (newLang) => {
    setLangState(newLang);
    try {
      localStorage.setItem('billing_lang', newLang);
      document.documentElement.lang = newLang;
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const t = (key, fallback) => {
    if (!isShowcaseHost()) return fallback ?? key;
    return translations[lang]?.[key] ?? translations['en']?.[key] ?? fallback ?? key;
  };

  return (
    <LanguageContext.Provider value={{ lang, setLang, t, languages: LANGUAGES }}>
      {children}
    </LanguageContext.Provider>
  );
}

export function useI18n() {
  const ctx = useContext(LanguageContext);
  if (!ctx) {
    return {
      lang: 'en',
      setLang: () => {},
      t: (key, fallback) => fallback ?? key,
      languages: LANGUAGES,
    };
  }
  return ctx;
}

export function LanguageSelector({ className = '' }) {
  if (!isShowcaseHost()) return null;
  const { lang, setLang, languages } = useI18n();
  const [open, setOpen] = useState(false);
  const current = languages.find((l) => l.code === lang) || languages[0];

  return (
    <div className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label="Select language"
        className="flex items-center gap-2 px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 shadow-xs hover:border-gray-300 transition-all cursor-pointer focus:outline-none focus:ring-2 focus:ring-purple-500/20"
        title="Change language / Changer de langue"
      >
        <span className="text-base leading-none select-none">{current.flag}</span>
        <span className="font-medium text-gray-800">{current.label}</span>
        <ChevronDown size={14} className={`text-gray-400 transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div
            className="absolute right-0 mt-2 w-44 bg-white rounded-xl shadow-xl border border-gray-100 py-1.5 z-50 animate-in fade-in zoom-in-95 duration-150 divide-y divide-gray-50"
            onMouseLeave={() => setOpen(false)}
          >
            <div className="px-3 py-1.5 text-[11px] font-medium text-gray-400 uppercase tracking-wider flex items-center gap-1.5">
              <Globe size={12} className="text-gray-400" />
              <span>Language / Langue</span>
            </div>
            <div className="py-1">
              {languages.map((item) => {
                const isSelected = lang === item.code;
                return (
                  <button
                    key={item.code}
                    type="button"
                    onClick={() => {
                      setLang(item.code);
                      setOpen(false);
                    }}
                    className={`flex items-center gap-2.5 w-full px-3 py-2 text-xs text-left cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-purple-50/80 text-purple-700 font-bold'
                        : 'text-gray-700 hover:bg-gray-50 hover:text-gray-950 font-normal'
                    }`}
                  >
                    <span className="text-base leading-none select-none">{item.flag}</span>
                    <span className="flex-1">{item.label}</span>
                    {isSelected && <Check size={14} className="text-purple-600 stroke-[2.5]" />}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
