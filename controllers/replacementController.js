// Replacements: free goods sent to a marketplace order or B2B lead (a full chair, or a spare part /
// sub-assembly such as a wheel or gas lift), optionally collecting the faulty item back.
// REQUESTED → DISPATCHED (stock deducted) → DELIVERED; collection PENDING → RECEIVED (good units back into stock).
const mongoose = require('mongoose');
const Replacement = require('../models/Replacement');
const pdfGenerator = require('../utils/pdfGenerator');
const imageToBase64 = require('../utils/imageToBase64');
const { nextDocumentNumber } = require('../utils/documentNumbers');
const { istDateParts, writeExcel, writeCsv, writePdf } = require('../utils/tableExport');
const AS = require('../utils/afterSales');

const { REPLACEMENT_STATUSES, COLLECTION_STATUSES } = Replacement;
const { str } = AS;
const BASE = '/after-sales/replacements';
const enc = encodeURIComponent;
const userId = (req) => req.session.user?.id || null;

/* ===============================
   LIST
   =============================== */
const SORTS = { newest: { replacementDate: -1, _id: -1 }, oldest: { replacementDate: 1, _id: 1 } };

function buildQuery(raw = {}) {
  const filter = {};
  const filterLines = [];
  const search = str(raw.search);
  if (search) {
    const rx = new RegExp(AS.escapeRegex(search), 'i');
    filter.$or = [
      { replacementNo: rx }, { partyLabel: rx }, { 'shipTo.name': rx }, { 'shipTo.phone': rx }, { 'shipTo.city': rx },
      { invoiceNo: rx }, { trackingNo: rx }, { courierName: rx }, { vehicleNumber: rx }, { 'items.name': rx }
    ];
    filterLines.push(`Search: ${search}`);
  }
  if (AS.CHANNEL_OPTIONS.includes(str(raw.channel))) {
    filter.channel = str(raw.channel);
    filterLines.push(`Channel: ${AS.AS_CHANNEL_LABELS[filter.channel]}`);
  }
  if (REPLACEMENT_STATUSES.includes(str(raw.status))) {
    filter.status = str(raw.status);
    filterLines.push(`Status: ${AS.REPLACEMENT_STATUS_LABELS[filter.status]}`);
  }
  if (COLLECTION_STATUSES.includes(str(raw.collection))) {
    filter.collectionStatus = str(raw.collection);
    filterLines.push(`Collection: ${AS.COLLECTION_STATUS_LABELS[filter.collectionStatus]}`);
  }
  const from = AS.parseIstDate(raw.fromDate);
  const toStart = AS.parseIstDate(raw.toDate);
  if (from || toStart) {
    filter.replacementDate = {};
    if (from) filter.replacementDate.$gte = from;
    if (toStart) filter.replacementDate.$lte = new Date(toStart.getTime() + 24 * 60 * 60 * 1000 - 1);
    filterLines.push(`Replacement date: ${str(raw.fromDate) || '…'} to ${str(raw.toDate) || '…'}`);
  }
  const sortKey = SORTS[str(raw.sort)] ? str(raw.sort) : 'newest';
  return { filter, sort: SORTS[sortKey], filterLines };
}

exports.list = async (req, res) => {
  try {
    const limit = [10, 25, 50, 100].includes(Number(req.query.limit)) ? Number(req.query.limit) : 25;
    const { filter, sort } = buildQuery(req.query);
    const total = await Replacement.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, parseInt(req.query.page, 10) || 1));
    const replacements = await Replacement.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean();

    res.render('afterSales/replacements', {
      replacements, query: req.query, page, limit, total, totalPages,
      channels: AS.CHANNEL_OPTIONS, statuses: REPLACEMENT_STATUSES, collectionStatuses: COLLECTION_STATUSES,
      ...AS.viewLabels(),
      user: req.session.user,
      activePage: 'replacements'
    });
  } catch (err) {
    console.error('replacements.list error', err);
    res.status(500).send('Failed to load replacements');
  }
};

const EXPORT_COLUMNS = [
  { header: '#', width: 5, type: 'index' },
  { header: 'Replacement No', width: 18, value: r => r.replacementNo },
  { header: 'Date', width: 12, type: 'date', value: r => r.replacementDate },
  { header: 'Channel', width: 10, value: r => AS.AS_CHANNEL_LABELS[r.channel] || r.channel },
  { header: 'Order / Lead', width: 22, value: r => r.partyLabel || '' },
  { header: 'Ship To', width: 20, value: r => [r.shipTo?.name, r.shipTo?.city].filter(Boolean).join(', ') },
  { header: 'Reason', width: 20, value: r => AS.REPLACEMENT_REASONS[r.reason] || r.reason },
  { header: 'Items Sent', width: 30, value: r => (r.items || []).map(i => `${AS.lineLabel(i)} x ${i.quantity}`).join(', ') },
  { header: 'Qty', width: 7, type: 'number', total: true, value: r => r.totalQty },
  { header: 'Collect Back', width: 26, value: r => (r.collectBack ? (r.collectItems || []).map(i => `${AS.lineLabel(i)} x ${i.quantity}`).join(', ') : '') },
  { header: 'Courier / Vehicle', width: 20, value: r => [r.courierName, r.trackingNo, r.vehicleNumber].filter(Boolean).join(' ') },
  { header: 'Status', width: 11, value: r => AS.REPLACEMENT_STATUS_LABELS[r.status] || r.status },
  { header: 'Collection', width: 12, value: r => AS.COLLECTION_STATUS_LABELS[r.collectionStatus] || '' }
];

exports.exportList = async (req, res) => {
  const format = String(req.params.format || '').toLowerCase();
  if (!['excel', 'csv', 'pdf'].includes(format)) return res.status(400).send('Unsupported export format');
  try {
    const { filter, sort, filterLines } = buildQuery(req.query);
    const rows = await Replacement.find(filter).sort(sort).lean();
    const today = istDateParts(new Date());
    const fileBase = `replacements-${today.year}-${today.month}-${today.day}`;
    const args = { title: 'Replacements', sheetName: 'Replacements', columns: EXPORT_COLUMNS, rows, filterLines };
    if (format === 'excel') return await writeExcel(res, { ...args, fileName: `${fileBase}.xlsx` });
    if (format === 'csv') return writeCsv(res, { ...args, fileName: `${fileBase}.csv` });
    return writePdf(res, { ...args, fileName: `${fileBase}.pdf` });
  } catch (err) {
    console.error('replacements.exportList error', err);
    if (!res.headersSent) res.status(500).send('Failed to export replacements');
  }
};

/* ===============================
   FORM
   =============================== */
const invoiceChoices = (party) => [...new Set([party.marketplaceInvoiceNo, ...party.invoices.map(i => i.invoiceNumber)].filter(Boolean))];

async function renderForm(res, req, { mode, party, rep, error }) {
  const includeIds = [...(rep.items || []), ...(rep.collectItems || [])].map(i => String(i.item || ''));
  const [catalogue, sold] = await Promise.all([
    AS.itemCatalogue({ includeIds }),
    party ? AS.soldLines(party, null) : []
  ]);
  res.status(error ? 400 : 200).render('afterSales/replacementForm', {
    mode, party, rep, error,
    catalogue,
    soldItems: sold.map(l => ({ itemType: l.itemType, item: String(l.item), colorId: l.colorId ? String(l.colorId) : '', label: `${AS.lineLabel(l)} × ${l.quantity}` })),
    invoiceOptions: party ? invoiceChoices(party) : [],
    toDateInput: AS.toDateInput,
    ...AS.viewLabels(),
    user: req.session.user,
    activePage: 'replacements',
    showBack: true
  });
}

const blankReplacement = (party) => ({
  replacementDate: new Date(), reason: '', reasonDetails: '',
  invoiceNo: party ? (invoiceChoices(party)[0] || '') : '',
  items: [], collectBack: false, collectItems: [],
  shipTo: party ? party.customer : {}, notes: ''
});

exports.newForm = async (req, res) => {
  try {
    const party = await AS.loadParty({ order: str(req.query.order), lead: str(req.query.lead) });
    const error = party && !party.eligible ? 'Replacements can be created only after the order has shipped.' : (str(req.query.error) || null);
    await renderForm(res, req, { mode: 'create', party, rep: blankReplacement(party), error });
  } catch (err) {
    console.error('replacements.newForm error', err);
    res.status(500).send('Failed to load replacement form');
  }
};

async function parseForm(body, party) {
  const errors = [];
  const replacementDate = AS.parseIstDate(body.replacementDate);
  if (!replacementDate) errors.push('Enter a valid replacement date.');
  else if (replacementDate > AS.endOfTodayIst()) errors.push('The replacement date cannot be in the future.');

  const reason = str(body.reason);
  if (!AS.REPLACEMENT_REASONS[reason]) errors.push('Select the reason for the replacement.');

  const invoiceNo = str(body.invoiceNo).slice(0, 50);
  if (invoiceNo && !invoiceChoices(party).includes(invoiceNo)) errors.push('Select an invoice of this order / lead.');

  const sent = await AS.parseItemRows(body.items, 'Items to send');
  errors.push(...sent.errors);
  if (!sent.errors.length && !sent.lines.length) errors.push('Add at least one item to send.');

  const collectBack = str(body.collectBack) === '1';
  const collected = collectBack ? await AS.parseItemRows(body.collectItems, 'Items to collect') : { lines: [], errors: [] };
  errors.push(...collected.errors);
  if (collectBack && !collected.errors.length && !collected.lines.length) errors.push('Add the faulty item(s) to collect, or untick "Collect the faulty item back".');

  const shipTo = AS.readAddress(body.shipTo || {});
  if (!shipTo.name) errors.push('Enter the ship-to name.');
  if (!shipTo.address && !shipTo.city) errors.push('Enter the ship-to address.');

  return {
    errors,
    data: {
      replacementDate, reason,
      reasonDetails: str(body.reasonDetails).slice(0, 500),
      invoiceNo,
      items: sent.lines,
      totalQty: sent.lines.reduce((s, l) => s + (Number(l.quantity) || 0), 0),
      collectBack,
      collectItems: collected.lines,
      collectQty: collected.lines.reduce((s, l) => s + (Number(l.quantity) || 0), 0),
      shipTo,
      notes: str(body.notes).slice(0, 2000)
    }
  };
}

exports.create = async (req, res) => {
  try {
    const party = await AS.loadParty({ order: str(req.body.order), lead: str(req.body.lead) });
    if (!party) return res.redirect(`${BASE}/new?error=${enc('Select the order or lead again.')}`);
    const { data, errors } = await parseForm(req.body, party);
    if (!party.eligible) errors.push('Replacements can be created only after the order has shipped.');
    if (errors.length) return renderForm(res, req, { mode: 'create', party, rep: data, error: errors.join(' ') });

    let saved;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const replacementNo = await nextDocumentNumber(Replacement, 'replacementNo', 'RPL', true, { date: data.replacementDate, session });
        [saved] = await Replacement.create([{
          replacementNo,
          kind: party.kind,
          order: party.kind === 'ORDER' ? party.order._id : undefined,
          lead: party.kind === 'LEAD' ? party.lead._id : undefined,
          channel: party.channel,
          partyLabel: party.label,
          ...data,
          collectItems: data.collectBack ? data.collectItems : [],
          status: 'REQUESTED',
          collectionStatus: data.collectBack ? 'PENDING' : 'NOT_REQUIRED',
          createdBy: userId(req),
          updatedBy: userId(req)
        }], { session });
      });
    } finally {
      await session.endSession();
    }
    res.redirect(`${BASE}/${saved._id}?success=${enc(`Replacement ${saved.replacementNo} created. Ship it from this page when it's ready.`)}`);
  } catch (err) {
    console.error('replacements.create error', err);
    res.status(500).send('Failed to save replacement: ' + err.message);
  }
};

async function loadEditable(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).send('Replacement not found'); return null; }
  const rep = await Replacement.findById(req.params.id).lean();
  if (!rep) { res.status(404).send('Replacement not found'); return null; }
  if (rep.status !== 'REQUESTED' || rep.collectionStatus === 'RECEIVED') {
    res.redirect(`${BASE}/${rep._id}?error=${enc('Only replacements that are not shipped or collected yet can be edited.')}`);
    return null;
  }
  const party = await AS.loadParty({ order: rep.order, lead: rep.lead });
  if (!party) {
    res.redirect(`${BASE}/${rep._id}?error=${enc('The linked order / lead no longer exists, so this replacement cannot be edited.')}`);
    return null;
  }
  return { rep, party };
}

exports.editForm = async (req, res) => {
  try {
    const loaded = await loadEditable(req, res);
    if (!loaded) return;
    await renderForm(res, req, { mode: 'edit', party: loaded.party, rep: loaded.rep });
  } catch (err) {
    console.error('replacements.editForm error', err);
    res.status(500).send('Failed to load replacement');
  }
};

exports.update = async (req, res) => {
  try {
    const loaded = await loadEditable(req, res);
    if (!loaded) return;
    const { rep, party } = loaded;
    const { data, errors } = await parseForm(req.body, party);
    if (errors.length) return renderForm(res, req, { mode: 'edit', party, rep: { ...rep, ...data }, error: errors.join(' ') });

    const result = await Replacement.updateOne(
      { _id: rep._id, status: 'REQUESTED', collectionStatus: { $ne: 'RECEIVED' } },
      {
        $set: {
          ...data,
          collectItems: data.collectBack ? data.collectItems : [],
          collectionStatus: data.collectBack ? 'PENDING' : 'NOT_REQUIRED',
          updatedBy: userId(req)
        }
      }
    );
    if (!result.matchedCount) {
      return res.redirect(`${BASE}/${rep._id}?error=${enc('This replacement was shipped or collected meanwhile and can no longer be edited.')}`);
    }
    res.redirect(`${BASE}/${rep._id}?success=${enc('Replacement updated')}`);
  } catch (err) {
    console.error('replacements.update error', err);
    res.status(500).send('Failed to update replacement: ' + err.message);
  }
};

/* ===============================
   VIEW
   =============================== */
exports.view = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).send('Replacement not found');
    const rep = await Replacement.findById(req.params.id)
      .populate('createdBy', 'fullName')
      .populate('updatedBy', 'fullName')
      .lean();
    if (!rep) return res.status(404).send('Replacement not found');

    // Stock check shown before shipping
    const shortages = rep.status === 'REQUESTED' ? await AS.stockProblems(rep.items) : [];
    res.render('afterSales/replacementView', {
      rep,
      shortages,
      partyHref: rep.order ? `/orders/${rep.order}` : (rep.lead ? `/leads/${rep.lead}` : null),
      todayInput: AS.toDateInput(new Date()),
      toDateInput: AS.toDateInput,
      vehicleTypes: AS.VEHICLE_TYPES,
      query: req.query,
      ...AS.viewLabels(),
      user: req.session.user,
      activePage: 'replacements',
      showBack: true
    });
  } catch (err) {
    console.error('replacements.view error', err);
    res.status(500).send('Failed to load replacement');
  }
};

/* ===============================
   SHIP / DELIVER / COLLECT
   =============================== */
const TRANSPORT_FIELDS = ['courierName', 'trackingNo', 'vehicleType', 'vehicleNumber', 'driverName', 'driverPhone'];

exports.ship = async (req, res) => {
  const id = req.params.id;
  if (!mongoose.isValidObjectId(id)) return res.status(404).send('Replacement not found');
  const back = (type, msg) => res.redirect(`${BASE}/${id}?${type}=${enc(msg)}`);

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const rep = await Replacement.findOne({ _id: id, status: 'REQUESTED' }).session(session);
      if (!rep) throw AS.userFacing('Only requested replacements can be shipped.');

      const errors = [];
      const shippedAt = AS.parseEventDate(req.body.shippedAt, errors, 'ship date', { min: rep.replacementDate });
      const transport = {};
      TRANSPORT_FIELDS.forEach(f => { transport[f] = str(req.body[f]).slice(0, 100); });
      transport.vehicleNumber = transport.vehicleNumber.toUpperCase();
      if (!transport.courierName && !transport.vehicleNumber) errors.push('Enter the courier name or the vehicle number.');
      if (transport.driverPhone && !/^[0-9+\-\s]{6,15}$/.test(transport.driverPhone)) errors.push('Enter a valid driver phone number.');
      if (errors.length) throw AS.userFacing(errors.join(' '));

      const problems = await AS.stockProblems(rep.items, { session });
      if (problems.length) throw AS.userFacing(problems.join(' '));
      for (const line of rep.items) {
        const ok = await AS.adjustItemStock(line, -line.quantity, { session });
        if (!ok) throw AS.userFacing(`Failed to update stock for ${AS.lineLabel(line)}. Please try again.`);
      }
      rep.set({ status: 'DISPATCHED', shippedAt, ...transport, updatedBy: userId(req) });
      await rep.save({ session });
    });
  } catch (err) {
    if (err.userFacing) return back('error', err.message);
    console.error('replacements.ship error', err);
    return back('error', 'Failed to ship replacement: ' + err.message);
  } finally {
    await session.endSession();
  }
  back('success', 'Replacement shipped and stock updated');
};

exports.markDelivered = async (req, res) => {
  const id = req.params.id;
  if (!mongoose.isValidObjectId(id)) return res.status(404).send('Replacement not found');
  const back = (type, msg) => res.redirect(`${BASE}/${id}?${type}=${enc(msg)}`);
  try {
    const rep = await Replacement.findById(id).select('status shippedAt').lean();
    if (!rep) return res.status(404).send('Replacement not found');
    if (rep.status !== 'DISPATCHED') return back('error', 'Only shipped replacements can be marked delivered.');
    const errors = [];
    const deliveredAt = AS.parseEventDate(req.body.deliveredAt, errors, 'delivery date', { min: rep.shippedAt });
    if (errors.length) return back('error', errors.join(' '));

    const result = await Replacement.updateOne({ _id: id, status: 'DISPATCHED' }, {
      $set: {
        status: 'DELIVERED', deliveredAt,
        receivedBy: str(req.body.receivedBy).slice(0, 100),
        deliveryNotes: str(req.body.deliveryNotes).slice(0, 500),
        updatedBy: userId(req)
      }
    });
    if (!result.modifiedCount) return back('error', 'Only shipped replacements can be marked delivered.');
    back('success', 'Marked as delivered');
  } catch (err) {
    console.error('replacements.markDelivered error', err);
    back('error', 'Failed to update replacement: ' + err.message);
  }
};

exports.collect = async (req, res) => {
  const id = req.params.id;
  if (!mongoose.isValidObjectId(id)) return res.status(404).send('Replacement not found');
  const back = (type, msg) => res.redirect(`${BASE}/${id}?${type}=${enc(msg)}`);

  let message = '';
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const rep = await Replacement.findOne({ _id: id, collectionStatus: 'PENDING', status: { $ne: 'CANCELLED' } }).session(session);
      if (!rep) throw AS.userFacing('There is no pending collection on this replacement.');

      const errors = [];
      const collectedAt = AS.parseEventDate(req.body.collectedAt, errors, 'collected date', { min: rep.replacementDate });
      const rawGood = req.body.good && typeof req.body.good === 'object' ? req.body.good : {};
      rep.collectItems.forEach(line => {
        const given = str(rawGood[String(line._id)]);
        // Faulty items are usually not resaleable, so an empty field means none are good
        const good = given === '' ? 0 : Number(given);
        if (!Number.isInteger(good) || good < 0 || good > line.quantity) {
          errors.push(`${AS.lineLabel(line)}: good quantity must be between 0 and ${line.quantity}.`);
          return;
        }
        line.goodQty = good;
        line.damagedQty = line.quantity - good;
      });
      if (errors.length) throw AS.userFacing(errors.join(' '));

      for (const line of rep.collectItems) {
        if (!line.goodQty) continue;
        const ok = await AS.adjustItemStock(line, line.goodQty, { session });
        if (!ok) throw AS.userFacing(`${AS.lineLabel(line)} no longer exists in stock items — enter 0 good (damaged) for it.`);
      }
      rep.set({
        collectionStatus: 'RECEIVED', collectedAt,
        collectionNotes: str(req.body.collectionNotes).slice(0, 1000),
        updatedBy: userId(req)
      });
      await rep.save({ session });
      const good = rep.collectItems.reduce((s, l) => s + l.goodQty, 0);
      const damaged = rep.collectItems.reduce((s, l) => s + l.damagedQty, 0);
      message = `Faulty item(s) received: ${good} added back to stock${damaged ? `, ${damaged} damaged` : ''}`;
    });
  } catch (err) {
    if (err.userFacing) return back('error', err.message);
    console.error('replacements.collect error', err);
    return back('error', 'Failed to receive the collected items: ' + err.message);
  } finally {
    await session.endSession();
  }
  back('success', message);
};

/* ===============================
   CANCEL
   =============================== */
exports.cancel = async (req, res) => {
  const id = req.params.id;
  const base = str(req.body.returnTo) === 'list' ? BASE : `${BASE}/${id}`;
  const back = (type, msg) => res.redirect(`${base}?${type}=${enc(msg)}`);
  if (!mongoose.isValidObjectId(id)) return res.status(404).send('Replacement not found');

  const reason = str(req.body.cancelReason).slice(0, 500);
  if (!reason) return back('error', 'Enter a reason to cancel the replacement');

  let message = 'Replacement cancelled';
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const rep = await Replacement.findOne({ _id: id, status: { $in: ['REQUESTED', 'DISPATCHED'] } }).session(session);
      if (!rep) throw AS.userFacing('Only replacements that are not delivered can be cancelled.');

      const notes = [];
      if (rep.collectionStatus === 'RECEIVED') {
        const goodLines = rep.collectItems.filter(l => l.goodQty > 0).map(l => ({ ...l.toObject(), quantity: l.goodQty }));
        const problems = await AS.stockProblems(goodLines, { session });
        if (problems.length) throw AS.userFacing(`Can't take the collected units back out of stock: ${problems.join(' ')}`);
        for (const line of goodLines) await AS.adjustItemStock(line, -line.quantity, { session });
        if (goodLines.length) notes.push('collected items taken back out of stock');
      }
      if (rep.status === 'DISPATCHED') {
        for (const line of rep.items) await AS.adjustItemStock(line, line.quantity, { session });
        notes.push('shipped items returned to stock');
      }
      rep.set({ status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason, updatedBy: userId(req) });
      await rep.save({ session });
      if (notes.length) message = `Replacement cancelled; ${notes.join(' and ')}`;
    });
  } catch (err) {
    if (err.userFacing) return back('error', err.message);
    console.error('replacements.cancel error', err);
    return back('error', 'Failed to cancel replacement: ' + err.message);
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
  return Replacement.findById(id).lean();
}

const pdfBase = (rep) => ({
  rep,
  ...AS.viewLabels(),
  fmtDate: AS.fmtDate,
  lineLabel: AS.lineLabel,
  logoBase64: imageToBase64('images/logo.png'),
  signBase64: imageToBase64('images/sign.png')
});

exports.challanPdf = async (req, res) => {
  try {
    const rep = await loadForPdf(req.params.id);
    if (!rep) return res.status(404).send('Replacement not found');
    await pdfGenerator.generatePdf({
      res,
      template: 'afterSales/pdf/replacementChallan',
      templateData: { ...pdfBase(rep), documentType: 'REPLACEMENT_CHALLAN' },
      filename: `${rep.replacementNo}-delivery-challan.pdf`,
      headerTitle: 'DELIVERY CHALLAN'
    });
  } catch (err) {
    console.error('replacements.challanPdf error', err);
    if (!res.headersSent) res.status(500).send('Failed to generate delivery challan');
  }
};

exports.collectionReceiptPdf = async (req, res) => {
  try {
    const rep = await loadForPdf(req.params.id);
    if (!rep) return res.status(404).send('Replacement not found');
    if (!rep.collectBack) {
      return res.redirect(`${BASE}/${rep._id}?error=${enc('This replacement does not collect any item back.')}`);
    }
    await pdfGenerator.generatePdf({
      res,
      template: 'afterSales/pdf/collectionReceipt',
      templateData: { ...pdfBase(rep), documentType: 'COLLECTION_RECEIPT' },
      filename: `${rep.replacementNo}-collection-receipt.pdf`,
      headerTitle: 'COLLECTION RECEIPT'
    });
  } catch (err) {
    console.error('replacements.collectionReceiptPdf error', err);
    if (!res.headersSent) res.status(500).send('Failed to generate collection receipt');
  }
};
