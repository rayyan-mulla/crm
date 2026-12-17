// Sales returns: goods coming back from a marketplace order or B2B lead.
// REQUESTED → RECEIVED (inspected: good units go back into stock; a credit note is issued when the return is
// against a CRM tax invoice) → CLOSED (refund recorded). Cancelling undoes the stock and the credit note.
const mongoose = require('mongoose');
const SalesReturn = require('../models/SalesReturn');
const MarketplaceOrder = require('../models/MarketplaceOrder');
const TaxInvoice = require('../models/TaxInvoice');
const pdfGenerator = require('../utils/pdfGenerator');
const imageToBase64 = require('../utils/imageToBase64');
const { computeInvoiceTotals } = require('../utils/invoiceTotals');
const { nextDocumentNumber } = require('../utils/documentNumbers');
const { istDateParts, writeExcel, writeCsv, writePdf } = require('../utils/tableExport');
const AS = require('../utils/afterSales');

const { RETURN_STATUSES, REFUND_MODES } = SalesReturn;
const { str } = AS;
const BASE = '/after-sales/returns';
const enc = encodeURIComponent;

const userId = (req) => req.session.user?.id || null;

/* ===============================
   LIST
   =============================== */
const SORTS = { newest: { returnDate: -1, _id: -1 }, oldest: { returnDate: 1, _id: 1 } };

function buildQuery(raw = {}) {
  const filter = {};
  const filterLines = [];
  const search = str(raw.search);
  if (search) {
    const rx = new RegExp(AS.escapeRegex(search), 'i');
    filter.$or = [
      { returnNo: rx }, { partyLabel: rx }, { 'customer.name': rx }, { 'customer.phone': rx }, { 'customer.city': rx },
      { invoiceNo: rx }, { 'creditNote.number': rx }, { trackingNo: rx }, { 'items.name': rx }
    ];
    filterLines.push(`Search: ${search}`);
  }
  if (AS.CHANNEL_OPTIONS.includes(str(raw.channel))) {
    filter.channel = str(raw.channel);
    filterLines.push(`Channel: ${AS.AS_CHANNEL_LABELS[filter.channel]}`);
  }
  if (RETURN_STATUSES.includes(str(raw.status))) {
    filter.status = str(raw.status);
    filterLines.push(`Status: ${AS.RETURN_STATUS_LABELS[filter.status]}`);
  }
  if (AS.RETURN_REASONS[str(raw.reason)]) {
    filter.reason = str(raw.reason);
    filterLines.push(`Reason: ${AS.RETURN_REASONS[filter.reason]}`);
  }
  const from = AS.parseIstDate(raw.fromDate);
  const toStart = AS.parseIstDate(raw.toDate);
  if (from || toStart) {
    filter.returnDate = {};
    if (from) filter.returnDate.$gte = from;
    if (toStart) filter.returnDate.$lte = new Date(toStart.getTime() + 24 * 60 * 60 * 1000 - 1);
    filterLines.push(`Return date: ${str(raw.fromDate) || '…'} to ${str(raw.toDate) || '…'}`);
  }
  const sortKey = SORTS[str(raw.sort)] ? str(raw.sort) : 'newest';
  return { filter, sort: SORTS[sortKey], filterLines };
}

exports.list = async (req, res) => {
  try {
    const limit = [10, 25, 50, 100].includes(Number(req.query.limit)) ? Number(req.query.limit) : 25;
    const { filter, sort } = buildQuery(req.query);
    const total = await SalesReturn.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, parseInt(req.query.page, 10) || 1));
    const returns = await SalesReturn.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean();

    res.render('afterSales/returns', {
      returns, query: req.query, page, limit, total, totalPages,
      channels: AS.CHANNEL_OPTIONS, statuses: RETURN_STATUSES,
      ...AS.viewLabels(),
      user: req.session.user,
      activePage: 'returns'
    });
  } catch (err) {
    console.error('returns.list error', err);
    res.status(500).send('Failed to load returns');
  }
};

const EXPORT_COLUMNS = [
  { header: '#', width: 5, type: 'index' },
  { header: 'Return No', width: 18, value: r => r.returnNo },
  { header: 'Date', width: 12, type: 'date', value: r => r.returnDate },
  { header: 'Channel', width: 10, value: r => AS.AS_CHANNEL_LABELS[r.channel] || r.channel },
  { header: 'Order / Lead', width: 22, value: r => r.partyLabel || '' },
  { header: 'Customer', width: 20, value: r => r.customer?.name || '' },
  { header: 'Invoice', width: 18, value: r => r.invoiceNo || '' },
  { header: 'Reason', width: 20, value: r => AS.RETURN_REASONS[r.reason] || r.reason },
  { header: 'Items', width: 30, value: r => (r.items || []).map(i => `${AS.lineLabel(i)} x ${i.quantity}`).join(', ') },
  { header: 'Qty', width: 7, type: 'number', total: true, value: r => r.totalQty },
  { header: 'Good', width: 7, type: 'number', total: true, value: r => (r.items || []).reduce((s, i) => s + (i.goodQty || 0), 0) },
  { header: 'Damaged', width: 9, type: 'number', total: true, value: r => (r.items || []).reduce((s, i) => s + (i.damagedQty || 0), 0) },
  { header: 'Credit Note', width: 18, value: r => (r.creditNote?.number ? `${r.creditNote.number}${r.creditNote.status === 'CANCELLED' ? ' (cancelled)' : ''}` : '') },
  { header: 'Refund', width: 12, type: 'number', total: true, value: r => r.refund?.amount || 0 },
  { header: 'Status', width: 11, value: r => AS.RETURN_STATUS_LABELS[r.status] || r.status }
];

exports.exportList = async (req, res) => {
  const format = String(req.params.format || '').toLowerCase();
  if (!['excel', 'csv', 'pdf'].includes(format)) return res.status(400).send('Unsupported export format');
  try {
    const { filter, sort, filterLines } = buildQuery(req.query);
    const rows = await SalesReturn.find(filter).sort(sort).lean();
    const today = istDateParts(new Date());
    const fileBase = `returns-${today.year}-${today.month}-${today.day}`;
    const args = { title: 'Returns', sheetName: 'Returns', columns: EXPORT_COLUMNS, rows, filterLines };
    if (format === 'excel') return await writeExcel(res, { ...args, fileName: `${fileBase}.xlsx` });
    if (format === 'csv') return writeCsv(res, { ...args, fileName: `${fileBase}.csv` });
    return writePdf(res, { ...args, fileName: `${fileBase}.pdf` });
  } catch (err) {
    console.error('returns.exportList error', err);
    if (!res.headersSent) res.status(500).send('Failed to export returns');
  }
};

/* ===============================
   FORM DATA
   =============================== */

/**
 * Invoice a return is against. GET (no value) defaults to the latest invoice; 'none' / '' means no invoice.
 * Returns the id, null for none, or false when the given invoice isn't an active invoice of this order/lead.
 */
function chooseInvoice(party, raw, { defaultLatest = false } = {}) {
  if (raw === undefined && defaultLatest) return party.invoices[0] ? String(party.invoices[0]._id) : null;
  const value = str(raw);
  if (!value || value === 'none') return null;
  return party.invoices.some(i => String(i._id) === value) ? value : false;
}

/** Sold lines with how many are already returned (other non-cancelled returns against the same invoice / no invoice) */
async function sourceFor(party, invoiceId, { excludeId = null, session = null } = {}) {
  const invoice = invoiceId
    ? await TaxInvoice.findOne({ _id: invoiceId, status: 'ACTIVE', ...AS.partyFilter(party) }).session(session).lean()
    : null;
  if (invoiceId && !invoice) return null;
  const lines = await AS.soldLines(party, invoice, { session });
  const previous = await SalesReturn.find({
    ...AS.partyFilter(party),
    status: { $ne: 'CANCELLED' },
    invoice: invoice ? invoice._id : null,
    ...(excludeId ? { _id: { $ne: excludeId } } : {})
  }).select('items').session(session).lean();
  const returned = new Map();
  previous.forEach(r => r.items.forEach(i => returned.set(AS.lineKey(i), (returned.get(AS.lineKey(i)) || 0) + i.quantity)));
  lines.forEach(l => {
    l.alreadyReturned = returned.get(l.key) || 0;
    l.maxQty = Math.max(l.quantity - l.alreadyReturned, 0);
  });
  return { invoice, lines };
}

function renderForm(res, req, { mode, party, ret, source, invoiceId, error, status = 200 }) {
  res.status(error ? 400 : status).render('afterSales/returnForm', {
    mode, party, ret, lines: source ? source.lines : [], invoiceId: invoiceId || '',
    priceIsInvoice: !!(source && source.invoice),
    error,
    toDateInput: AS.toDateInput,
    fmtDate: AS.fmtDate,
    ...AS.viewLabels(),
    user: req.session.user,
    activePage: 'returns',
    showBack: true
  });
}

const blankReturn = () => ({ returnDate: new Date(), reason: '', reasonDetails: '', qty: {}, courierName: '', trackingNo: '', notes: '' });

exports.newForm = async (req, res) => {
  try {
    const party = await AS.loadParty({ order: str(req.query.order), lead: str(req.query.lead) });
    if (!party) return renderForm(res, req, { mode: 'create', party: null, ret: blankReturn(), error: str(req.query.error) || null });

    const invoiceId = chooseInvoice(party, req.query.invoice, { defaultLatest: true }) || null;
    const source = await sourceFor(party, invoiceId);
    const error = party.eligible ? null : 'Returns can be created only after the order has shipped.';
    renderForm(res, req, { mode: 'create', party, ret: blankReturn(), source, invoiceId, error, status: 200 });
  } catch (err) {
    console.error('returns.newForm error', err);
    res.status(500).send('Failed to load return form');
  }
};

function parseReturnForm(body) {
  const errors = [];
  const returnDate = AS.parseIstDate(body.returnDate);
  if (!returnDate) errors.push('Enter a valid return date.');
  else if (returnDate > AS.endOfTodayIst()) errors.push('The return date cannot be in the future.');

  const reason = str(body.reason);
  if (!AS.RETURN_REASONS[reason]) errors.push('Select the reason for the return.');

  const rawQty = body.qty && typeof body.qty === 'object' ? body.qty : {};
  const qty = {};
  Object.entries(rawQty).forEach(([k, v]) => { if (str(v) !== '') qty[k] = Number(str(v)); });

  return {
    errors,
    data: {
      returnDate, reason,
      reasonDetails: str(body.reasonDetails).slice(0, 500),
      invoice: body.invoice,
      qty,
      courierName: str(body.courierName).slice(0, 100),
      trackingNo: str(body.trackingNo).slice(0, 100),
      notes: str(body.notes).slice(0, 2000)
    }
  };
}

/** Lines picked on the form, checked against what's still returnable */
function pickLines(source, qty, errors) {
  const known = new Set(source.lines.map(l => l.key));
  if (Object.entries(qty).some(([k, q]) => !known.has(k) && q > 0)) {
    errors.push('Some items are no longer on the selected invoice / order. Please check the quantities again.');
  }
  const chosen = [];
  source.lines.forEach(l => {
    const q = qty[l.key];
    if (q === undefined || q === 0) return;
    if (!Number.isInteger(q) || q < 0) { errors.push(`${AS.lineLabel(l)}: enter a whole number.`); return; }
    if (q > l.maxQty) {
      errors.push(`${AS.lineLabel(l)}: only ${l.maxQty} can be returned (${l.quantity} sold${l.alreadyReturned ? `, ${l.alreadyReturned} already returned` : ''}).`);
      return;
    }
    chosen.push({
      itemType: l.itemType, item: l.item, colorId: l.colorId || null,
      name: l.name, colorName: l.colorName, hsnCode: l.hsnCode,
      quantity: q, unitPrice: AS.round2(l.unitPrice)
    });
  });
  if (!chosen.length && !errors.length) errors.push('Enter the quantity returned for at least one item.');
  return chosen;
}

const fields = (data, party, source, lines) => ({
  returnDate: data.returnDate,
  invoice: source.invoice ? source.invoice._id : null,
  invoiceNo: source.invoice ? source.invoice.invoiceNumber : (party.marketplaceInvoiceNo || ''),
  reason: data.reason,
  reasonDetails: data.reasonDetails,
  items: lines,
  totalQty: lines.reduce((s, l) => s + l.quantity, 0),
  courierName: data.courierName,
  trackingNo: data.trackingNo,
  notes: data.notes
});

/* ===============================
   CREATE / EDIT (while requested)
   =============================== */
exports.create = async (req, res) => {
  try {
    const party = await AS.loadParty({ order: str(req.body.order), lead: str(req.body.lead) });
    if (!party) return res.redirect(`${BASE}/new?error=${enc('Select the order or lead again.')}`);

    const { data, errors } = parseReturnForm(req.body);
    const invoiceId = chooseInvoice(party, data.invoice);
    if (invoiceId === false) errors.push('The selected invoice is no longer active.');
    if (!party.eligible) errors.push('Returns can be created only after the order has shipped.');

    const rerender = async (message) => renderForm(res, req, {
      mode: 'create', party, ret: data, invoiceId: invoiceId || null,
      source: await sourceFor(party, invoiceId || null), error: message
    });
    if (errors.length) return rerender(errors.join(' '));

    let saved;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const source = await sourceFor(party, invoiceId, { session });
        if (!source) throw AS.userFacing('The selected invoice is no longer active.');
        const problems = [];
        const lines = pickLines(source, data.qty, problems);
        if (problems.length) throw AS.userFacing(problems.join(' '));

        const returnNo = await nextDocumentNumber(SalesReturn, 'returnNo', 'RET', true, { date: data.returnDate, session });
        [saved] = await SalesReturn.create([{
          returnNo,
          kind: party.kind,
          order: party.kind === 'ORDER' ? party.order._id : undefined,
          lead: party.kind === 'LEAD' ? party.lead._id : undefined,
          channel: party.channel,
          partyLabel: party.label,
          customer: party.customer,
          ...fields(data, party, source, lines),
          status: 'REQUESTED',
          createdBy: userId(req),
          updatedBy: userId(req)
        }], { session });
      });
    } catch (err) {
      if (err.userFacing) return rerender(err.message);
      throw err;
    } finally {
      await session.endSession();
    }
    res.redirect(`${BASE}/${saved._id}?success=${enc(`Return ${saved.returnNo} created`)}`);
  } catch (err) {
    console.error('returns.create error', err);
    res.status(500).send('Failed to save return: ' + err.message);
  }
};

async function loadEditable(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).send('Return not found'); return null; }
  const ret = await SalesReturn.findById(req.params.id).lean();
  if (!ret) { res.status(404).send('Return not found'); return null; }
  if (ret.status !== 'REQUESTED') {
    res.redirect(`${BASE}/${ret._id}?error=${enc('Only requested returns can be edited (goods not yet received).')}`);
    return null;
  }
  const party = await AS.loadParty({ order: ret.order, lead: ret.lead });
  if (!party) {
    res.redirect(`${BASE}/${ret._id}?error=${enc('The linked order / lead no longer exists, so this return cannot be edited.')}`);
    return null;
  }
  return { ret, party };
}

exports.editForm = async (req, res) => {
  try {
    const loaded = await loadEditable(req, res);
    if (!loaded) return;
    const { ret, party } = loaded;
    // ?invoice= switches the invoice while editing; otherwise keep the saved one
    const current = ret.invoice ? String(ret.invoice) : 'none';
    let invoiceId = chooseInvoice(party, req.query.invoice !== undefined ? req.query.invoice : current);
    if (invoiceId === false) invoiceId = null;
    const source = await sourceFor(party, invoiceId, { excludeId: ret._id });
    const sameInvoice = String(invoiceId || '') === String(ret.invoice || '');
    const values = {
      ...ret,
      qty: sameInvoice ? Object.fromEntries(ret.items.map(i => [AS.lineKey(i), i.quantity])) : {}
    };
    renderForm(res, req, { mode: 'edit', party, ret: values, source, invoiceId });
  } catch (err) {
    console.error('returns.editForm error', err);
    res.status(500).send('Failed to load return');
  }
};

exports.update = async (req, res) => {
  try {
    const loaded = await loadEditable(req, res);
    if (!loaded) return;
    const { ret, party } = loaded;

    const { data, errors } = parseReturnForm(req.body);
    const invoiceId = chooseInvoice(party, data.invoice);
    if (invoiceId === false) errors.push('The selected invoice is no longer active.');
    const rerender = async (message) => renderForm(res, req, {
      mode: 'edit', party, ret: { ...ret, ...data }, invoiceId: invoiceId || null,
      source: await sourceFor(party, invoiceId || null, { excludeId: ret._id }), error: message
    });
    if (errors.length) return rerender(errors.join(' '));

    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const doc = await SalesReturn.findOne({ _id: ret._id, status: 'REQUESTED' }).session(session);
        if (!doc) throw AS.userFacing('This return was received or cancelled meanwhile and can no longer be edited.');
        const source = await sourceFor(party, invoiceId, { excludeId: ret._id, session });
        if (!source) throw AS.userFacing('The selected invoice is no longer active.');
        const problems = [];
        const lines = pickLines(source, data.qty, problems);
        if (problems.length) throw AS.userFacing(problems.join(' '));
        doc.set({ ...fields(data, party, source, lines), updatedBy: userId(req) });
        await doc.save({ session });
      });
    } catch (err) {
      if (err.userFacing) return rerender(err.message);
      throw err;
    } finally {
      await session.endSession();
    }
    res.redirect(`${BASE}/${ret._id}?success=${enc('Return updated')}`);
  } catch (err) {
    console.error('returns.update error', err);
    res.status(500).send('Failed to update return: ' + err.message);
  }
};

/* ===============================
   VIEW
   =============================== */
const lineAmount = (lines) => AS.round2(lines.reduce((s, l) => s + (Number(l.unitPrice) || 0) * l.quantity, 0));

exports.view = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).send('Return not found');
    const ret = await SalesReturn.findById(req.params.id)
      .populate('createdBy', 'fullName')
      .populate('updatedBy', 'fullName')
      .populate('invoice', 'invoiceNumber invoiceDate status')
      .lean();
    if (!ret) return res.status(404).send('Return not found');

    const activeCn = ret.creditNote && ret.creditNote.status === 'ACTIVE' ? ret.creditNote : null;
    res.render('afterSales/returnView', {
      ret,
      partyHref: ret.order ? `/orders/${ret.order}` : (ret.lead ? `/leads/${ret.lead}` : null),
      itemsValue: lineAmount(ret.items),
      refundSuggestion: activeCn ? AS.round2(activeCn.grandTotal) : lineAmount(ret.items),
      todayInput: AS.toDateInput(new Date()),
      toDateInput: AS.toDateInput,
      refundModes: REFUND_MODES,
      query: req.query,
      ...AS.viewLabels(),
      user: req.session.user,
      activePage: 'returns',
      showBack: true
    });
  } catch (err) {
    console.error('returns.view error', err);
    res.status(500).send('Failed to load return');
  }
};

/* ===============================
   RECEIVE (inspection) → stock + credit note
   =============================== */

// Credit note for the returned lines at the invoice's prices, with the invoice's discount share
async function buildCreditNote(ret, invoice, date, session) {
  const invoiceSubTotal = Number(invoice.subTotal ?? invoice.taxableAmount) || 0;
  const share = invoiceSubTotal > 0 ? Math.min((Number(invoice.discountAmount) || 0) / invoiceSubTotal, 1) : 0;
  const totals = computeInvoiceTotals(
    ret.items.map(i => ({ unitPrice: i.unitPrice, quantity: i.quantity })),
    { gstType: invoice.gstType || 'NONE', discountType: share > 0 ? 'PERCENT' : 'NONE', discountValue: share * 100 }
  );
  const gstEnabled = !!invoice.gstEnabled;
  const number = await nextDocumentNumber(SalesReturn, 'creditNote.number', 'CN', gstEnabled, { date, session });
  return {
    number,
    date,
    gstEnabled,
    gstType: invoice.gstType || 'NONE',
    billingAddress: invoice.billingAddress,
    subTotal: AS.round2(totals.subTotal),
    discountType: totals.discountType,
    discountValue: AS.round2(totals.discountValue),
    discountAmount: AS.round2(totals.discountAmount),
    taxableAmount: AS.round2(totals.taxableAmount),
    gstBreakup: {
      igst: AS.round2(totals.gstBreakup.igst), cgst: AS.round2(totals.gstBreakup.cgst), sgst: AS.round2(totals.gstBreakup.sgst)
    },
    gstAmount: AS.round2(totals.gstAmount),
    grandTotal: AS.round2(totals.grandTotal),
    status: 'ACTIVE'
  };
}

// Marks a marketplace order Returned once every unit has come back (and undoes that if a return is cancelled)
async function syncOrderStatus(orderId, session) {
  const order = await MarketplaceOrder.findById(orderId).select('status items').session(session).lean();
  if (!order || order.status === 'CANCELLED') return;
  const returns = await SalesReturn.find({ order: orderId, status: { $in: ['RECEIVED', 'CLOSED'] } }).select('items').session(session).lean();
  const returned = new Map();
  returns.forEach(r => r.items.forEach(i => {
    if (i.itemType !== 'Chair') return;
    const k = `${i.item}|${i.colorId}`;
    returned.set(k, (returned.get(k) || 0) + i.quantity);
  }));
  const ordered = new Map();
  (order.items || []).forEach(i => {
    if (!i.product) return;
    const k = `${i.product}|${i.colorId}`;
    ordered.set(k, (ordered.get(k) || 0) + (i.quantity || 0));
  });
  const fully = ordered.size > 0 && [...ordered].every(([k, q]) => (returned.get(k) || 0) >= q);
  if (fully && order.status !== 'RETURNED') {
    await MarketplaceOrder.updateOne({ _id: orderId }, { $set: { status: 'RETURNED' } }, { session });
  } else if (!fully && order.status === 'RETURNED') {
    await MarketplaceOrder.updateOne({ _id: orderId }, { $set: { status: 'DELIVERED' } }, { session });
  }
}

exports.receive = async (req, res) => {
  const id = req.params.id;
  if (!mongoose.isValidObjectId(id)) return res.status(404).send('Return not found');
  const back = (type, msg) => res.redirect(`${BASE}/${id}?${type}=${enc(msg)}`);

  let message = '';
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const ret = await SalesReturn.findOne({ _id: id, status: 'REQUESTED' }).session(session);
      if (!ret) throw AS.userFacing('Only requested returns can be received.');

      const errors = [];
      const receivedAt = AS.parseEventDate(req.body.receivedAt, errors, 'received date', { min: ret.returnDate });
      const rawGood = req.body.good && typeof req.body.good === 'object' ? req.body.good : {};
      ret.items.forEach(line => {
        const given = str(rawGood[String(line._id)]);
        const good = given === '' ? line.quantity : Number(given);
        if (!Number.isInteger(good) || good < 0 || good > line.quantity) {
          errors.push(`${AS.lineLabel(line)}: good quantity must be between 0 and ${line.quantity}.`);
          return;
        }
        line.goodQty = good;
        line.damagedQty = line.quantity - good;
      });
      if (errors.length) throw AS.userFacing(errors.join(' '));

      for (const line of ret.items) {
        if (!line.goodQty) continue;
        const ok = await AS.adjustItemStock(line, line.goodQty, { session });
        if (!ok) throw AS.userFacing(`${AS.lineLabel(line)} no longer exists in stock items — enter 0 good (damaged) for it.`);
      }

      if (ret.invoice) {
        const invoice = await TaxInvoice.findOne({ _id: ret.invoice, status: 'ACTIVE' }).session(session).lean();
        if (invoice) ret.creditNote = await buildCreditNote(ret, invoice, receivedAt, session);
      }

      ret.set({
        status: 'RECEIVED',
        receivedAt,
        inspectionNotes: str(req.body.inspectionNotes).slice(0, 1000),
        updatedBy: userId(req)
      });
      await ret.save({ session });
      if (ret.order) await syncOrderStatus(ret.order, session);

      const good = ret.items.reduce((s, l) => s + l.goodQty, 0);
      const damaged = ret.items.reduce((s, l) => s + l.damagedQty, 0);
      message = `Return received: ${good} unit(s) added back to stock${damaged ? `, ${damaged} damaged` : ''}`
        + (ret.creditNote ? `. Credit note ${ret.creditNote.number} issued.` : '.');
    });
  } catch (err) {
    if (err.userFacing) return back('error', err.message);
    console.error('returns.receive error', err);
    return back('error', 'Failed to receive return: ' + err.message);
  } finally {
    await session.endSession();
  }
  back('success', message);
};

/* ===============================
   CLOSE (refund)
   =============================== */
exports.close = async (req, res) => {
  const id = req.params.id;
  if (!mongoose.isValidObjectId(id)) return res.status(404).send('Return not found');
  const back = (type, msg) => res.redirect(`${BASE}/${id}?${type}=${enc(msg)}`);
  try {
    const ret = await SalesReturn.findById(id).select('status receivedAt').lean();
    if (!ret) return res.status(404).send('Return not found');
    if (ret.status !== 'RECEIVED') return back('error', 'Only received returns can be closed.');

    const errors = [];
    const mode = str(req.body.refundMode);
    if (!REFUND_MODES.includes(mode)) errors.push('Select how the refund was made.');
    let amount = 0;
    if (mode !== 'NO_REFUND') {
      amount = Number(str(req.body.refundAmount));
      if (!Number.isFinite(amount) || amount < 0) errors.push('Enter a valid refund amount.');
    }
    const date = AS.parseEventDate(req.body.refundDate, errors, 'refund date', { min: ret.receivedAt });
    if (errors.length) return back('error', errors.join(' '));

    const result = await SalesReturn.updateOne({ _id: id, status: 'RECEIVED' }, {
      $set: {
        status: 'CLOSED',
        closedAt: new Date(),
        refund: {
          amount: AS.round2(amount), mode, date,
          reference: str(req.body.refundReference).slice(0, 100),
          notes: str(req.body.refundNotes).slice(0, 500)
        },
        updatedBy: userId(req)
      }
    });
    if (!result.modifiedCount) return back('error', 'Only received returns can be closed.');
    back('success', 'Refund recorded and return closed');
  } catch (err) {
    console.error('returns.close error', err);
    back('error', 'Failed to close return: ' + err.message);
  }
};

/* ===============================
   CANCEL
   =============================== */
exports.cancel = async (req, res) => {
  const id = req.params.id;
  const base = str(req.body.returnTo) === 'list' ? BASE : `${BASE}/${id}`;
  const back = (type, msg) => res.redirect(`${base}?${type}=${enc(msg)}`);
  if (!mongoose.isValidObjectId(id)) return res.status(404).send('Return not found');

  const reason = str(req.body.cancelReason).slice(0, 500);
  if (!reason) return back('error', 'Enter a reason to cancel the return');

  let message = 'Return cancelled';
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const ret = await SalesReturn.findOne({ _id: id, status: { $in: ['REQUESTED', 'RECEIVED'] } }).session(session);
      if (!ret) throw AS.userFacing('Only requested or received returns can be cancelled (closed returns are final).');

      const wasReceived = ret.status === 'RECEIVED';
      if (wasReceived) {
        const goodLines = ret.items.filter(l => l.goodQty > 0).map(l => ({ ...l.toObject(), quantity: l.goodQty }));
        const problems = await AS.stockProblems(goodLines, { session });
        if (problems.length) throw AS.userFacing(`Can't take the returned units back out of stock: ${problems.join(' ')}`);
        for (const line of goodLines) await AS.adjustItemStock(line, -line.quantity, { session });
        if (ret.creditNote && ret.creditNote.status === 'ACTIVE') {
          ret.creditNote.status = 'CANCELLED';
          ret.creditNote.cancelledAt = new Date();
          message = `Return cancelled; stock reversed and credit note ${ret.creditNote.number} cancelled`;
        } else {
          message = 'Return cancelled; stock reversed';
        }
      }
      ret.set({ status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason, updatedBy: userId(req) });
      await ret.save({ session });
      if (wasReceived && ret.order) await syncOrderStatus(ret.order, session);
    });
  } catch (err) {
    if (err.userFacing) return back('error', err.message);
    console.error('returns.cancel error', err);
    return back('error', 'Failed to cancel return: ' + err.message);
  } finally {
    await session.endSession();
  }
  back('success', message);
};

/* ===============================
   DOCUMENTS (PDF)
   =============================== */
async function loadForPdf(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return SalesReturn.findById(id).populate('invoice', 'invoiceNumber invoiceDate').lean();
}

const pdfBase = (ret) => ({
  ret,
  ...AS.viewLabels(),
  fmtDate: AS.fmtDate,
  lineLabel: AS.lineLabel,
  amountInWords: AS.amountInWords,
  logoBase64: imageToBase64('images/logo.png'),
  signBase64: imageToBase64('images/sign.png')
});

exports.receiptPdf = async (req, res) => {
  try {
    const ret = await loadForPdf(req.params.id);
    if (!ret) return res.status(404).send('Return not found');
    await pdfGenerator.generatePdf({
      res,
      template: 'afterSales/pdf/returnReceipt',
      templateData: { ...pdfBase(ret), documentType: 'RETURN_RECEIPT' },
      filename: `${ret.returnNo}-return-receipt.pdf`,
      headerTitle: 'RETURN RECEIPT'
    });
  } catch (err) {
    console.error('returns.receiptPdf error', err);
    if (!res.headersSent) res.status(500).send('Failed to generate return receipt');
  }
};

exports.creditNotePdf = async (req, res) => {
  try {
    const ret = await loadForPdf(req.params.id);
    if (!ret) return res.status(404).send('Return not found');
    if (!ret.creditNote || !ret.creditNote.number) {
      return res.redirect(`${BASE}/${ret._id}?error=${enc('No credit note for this return. It is issued when goods against a CRM tax invoice are received.')}`);
    }
    await pdfGenerator.generatePdf({
      res,
      template: 'afterSales/pdf/creditNote',
      templateData: { ...pdfBase(ret), cn: ret.creditNote, documentType: 'CREDIT_NOTE' },
      filename: `${ret.creditNote.number}.pdf`,
      headerTitle: 'CREDIT NOTE'
    });
  } catch (err) {
    console.error('returns.creditNotePdf error', err);
    if (!res.headersSent) res.status(500).send('Failed to generate credit note');
  }
};

/* ===============================
   ORDER / LEAD PICKER (shared with replacements)
   =============================== */
exports.searchParties = async (req, res) => {
  try {
    const type = ['ORDER', 'LEAD'].includes(str(req.query.type)) ? str(req.query.type) : '';
    const results = await AS.searchParties({ q: str(req.query.q).slice(0, 100), type });
    res.json({ results });
  } catch (err) {
    console.error('afterSales.searchParties error', err);
    res.status(500).json({ error: 'Search failed' });
  }
};
