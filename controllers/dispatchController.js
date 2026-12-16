// Dispatch: chairs leave the warehouse (in boxes and/or unpacked). Creating a dispatch deducts stock;
// cancelling it puts the stock and boxes back.
const mongoose = require('mongoose');
const Dispatch = require('../models/Dispatch');
const PackedBox = require('../models/PackedBox');
const MarketplaceOrder = require('../models/MarketplaceOrder');
const Lead = require('../models/Lead');
const Chair = require('../models/Chair');
const TaxInvoice = require('../models/TaxInvoice');
const { CHANNEL_LABELS } = require('../utils/documentOwner');
const { keyOf, availabilityMap, pickerProducts, sumLines, adjustColorStock } = require('../utils/warehouseStock');
const { istDateParts, writeExcel, writeCsv, writePdf } = require('../utils/tableExport');
const { buildBoxLabels } = require('../utils/boxLabels');
const pdfGenerator = require('../utils/pdfGenerator');
const imageToBase64 = require('../utils/imageToBase64');

const { DISPATCH_CHANNELS, DISPATCH_STATUSES } = Dispatch;
const DISPATCH_CHANNEL_LABELS = { B2B: 'B2B', AMAZON: 'Amazon', FLIPKART: 'Flipkart', SHOPIFY: 'Shopify', OTHER: 'Other', MIXED: 'Mixed' };
// Channels a user can pick for an unlinked dispatch (linked ones are derived from their orders/leads)
const MANUAL_CHANNELS = DISPATCH_CHANNELS.filter(c => c !== 'MIXED');
const DISPATCH_STATUS_LABELS = { DISPATCHED: 'Dispatched', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };
const DISPATCH_STATUS_BADGES = { DISPATCHED: 'bg-primary', DELIVERED: 'bg-success', CANCELLED: 'bg-danger' };
const BOX_TYPE_LABELS = { SINGLE: 'Single Box', CUSTOM: 'Custom Box' };
const VEHICLE_TYPES = ['Courier Pickup', 'Tempo', 'Pickup Truck', 'Truck', 'Own Vehicle', 'Hand Delivery'];
const OPEN_ORDER_STATUSES = ['NEW', 'READY_TO_SHIP'];

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pick = (value) => (Array.isArray(value) ? value[0] : value);
const str = (value) => (pick(value) === undefined || pick(value) === null ? '' : String(pick(value)).trim());
const asArray = (value) => (value === undefined || value === null ? [] : (Array.isArray(value) ? value : [value]));

const parseIstDate = (value) => {
  const v = str(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00+05:30`);
  return isNaN(d) ? null : d;
};
const toDateInput = (value) => {
  const p = istDateParts(value);
  return p ? `${p.year}-${p.month}-${p.day}` : '';
};

const userFacing = (message) => Object.assign(new Error(message), { userFacing: true });

/* Linked orders/leads ("parties") are identified as ORDER:<id> or LEAD:<id> */
const PARTY_KEY = /^(ORDER|LEAD):([0-9a-f]{24})$/;
const partyKey = (kind, id) => `${kind}:${id}`;

function splitPartyKeys(keys) {
  const orders = [];
  const leads = [];
  keys.forEach(k => {
    const m = PARTY_KEY.exec(k);
    if (m) (m[1] === 'ORDER' ? orders : leads).push(m[2]);
  });
  return { orders, leads };
}

function orderAddress(o) {
  const c = o.customer || {};
  return {
    name: c.name || '', phone: c.phone || '', address: [c.line1, c.line2].filter(Boolean).join(', '),
    city: c.city || '', state: c.state || '', pincode: c.pincode || ''
  };
}

function leadAddress(l) {
  return { name: l.customer_name || '', phone: l.contact_number || '', address: '', city: l.city || '', state: '', pincode: '' };
}

const orderRef = (o) => `#${String(o.externalOrderId).replace(/^#/, '')}`;
const orderLabel = (o) => `${CHANNEL_LABELS[o.channel] || o.channel} ${orderRef(o)}`;

function labels() {
  return { DISPATCH_CHANNEL_LABELS, DISPATCH_STATUS_LABELS, DISPATCH_STATUS_BADGES, BOX_TYPE_LABELS, CHANNEL_LABELS, MANUAL_CHANNELS };
}

async function generateDispatchNumber(date, session) {
  const { month, year } = istDateParts(date || new Date());
  const prefix = `DSP-${month}-${year}-`;
  const last = await Dispatch.findOne({ dispatchNo: { $regex: `^${prefix}` } })
    .sort({ dispatchNo: -1 }).select('dispatchNo').session(session || null).lean();
  const next = last ? parseInt(last.dispatchNo.split('-').pop(), 10) + 1 : 1;
  return `${prefix}${String(next).padStart(3, '0')}`;
}

// Product/colour name lookup used for box contents and snapshots
async function productNames(productIds, session) {
  const ids = [...new Set(productIds.map(String))];
  const products = await Chair.find({ _id: { $in: ids } }).select('modelName colors').session(session || null).lean();
  const map = new Map(products.map(p => [String(p._id), p]));
  return (productId, colorId) => {
    const p = map.get(String(productId));
    const color = p && (p.colors || []).find(c => String(c._id) === String(colorId));
    return { productName: p ? p.modelName : 'Deleted product', colorName: color ? color.name : '-' };
  };
}

/* ===============================
   LIST
   =============================== */
const SORTS = { newest: { dispatchDate: -1, _id: -1 }, oldest: { dispatchDate: 1, _id: 1 } };

function buildQuery(raw = {}) {
  const filter = {};
  const filterLines = [];

  const search = str(raw.search);
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    filter.$or = [
      { dispatchNo: rx }, { reference: rx }, { 'customer.name': rx }, { 'customer.city': rx },
      { trackingNo: rx }, { courierName: rx }, { vehicleNumber: rx }, { driverName: rx }, { 'boxes.boxNo': rx },
      { 'parties.label': rx }, { 'parties.customer.name': rx }, { 'parties.invoiceNo': rx }
    ];
    filterLines.push(`Search: ${search}`);
  }
  if (DISPATCH_CHANNELS.includes(str(raw.channel))) {
    filter.channel = str(raw.channel);
    filterLines.push(`Channel: ${DISPATCH_CHANNEL_LABELS[filter.channel]}`);
  }
  if (DISPATCH_STATUSES.includes(str(raw.status))) {
    filter.status = str(raw.status);
    filterLines.push(`Status: ${DISPATCH_STATUS_LABELS[filter.status]}`);
  }
  const from = parseIstDate(raw.fromDate);
  const toStart = parseIstDate(raw.toDate);
  if (from || toStart) {
    filter.dispatchDate = {};
    if (from) filter.dispatchDate.$gte = from;
    if (toStart) filter.dispatchDate.$lte = new Date(toStart.getTime() + 24 * 60 * 60 * 1000 - 1);
    filterLines.push(`Dispatch date: ${str(raw.fromDate) || '…'} to ${str(raw.toDate) || '…'}`);
  }
  const sortKey = SORTS[str(raw.sort)] ? str(raw.sort) : 'newest';
  return { filter, sort: SORTS[sortKey], filterLines };
}

exports.list = async (req, res) => {
  try {
    const limit = [10, 25, 50, 100].includes(Number(req.query.limit)) ? Number(req.query.limit) : 25;
    const { filter, sort } = buildQuery(req.query);
    const total = await Dispatch.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, parseInt(req.query.page, 10) || 1));
    const dispatches = await Dispatch.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean();

    res.render('warehouse/dispatches', {
      dispatches,
      query: req.query,
      page,
      limit,
      total,
      totalPages,
      channels: DISPATCH_CHANNELS,
      statuses: DISPATCH_STATUSES,
      ...labels(),
      user: req.session.user,
      activePage: 'dispatches'
    });
  } catch (err) {
    console.error('dispatch.list error', err);
    res.status(500).send('Failed to load dispatches');
  }
};

const EXPORT_COLUMNS = [
  { header: '#', width: 5, type: 'index' },
  { header: 'Dispatch No', width: 18, value: d => d.dispatchNo },
  { header: 'Date', width: 12, type: 'date', value: d => d.dispatchDate },
  { header: 'Channel', width: 10, value: d => DISPATCH_CHANNEL_LABELS[d.channel] || d.channel },
  { header: 'Orders / Leads', width: 24, value: d => (d.parties || []).map(p => p.label).join(', ') },
  { header: 'Invoices', width: 18, value: d => (d.parties || []).map(p => p.invoiceNo).filter(Boolean).join(', ') },
  { header: 'Reference', width: 16, value: d => d.reference || '' },
  { header: 'Consignee', width: 20, value: d => d.customer?.name || ((d.parties || []).length > 1 ? `${d.parties.length} consignees` : '') },
  { header: 'City', width: 14, value: d => [d.customer?.city, d.customer?.state].filter(Boolean).join(', ') },
  { header: 'Boxes', width: 8, type: 'number', total: true, value: d => d.totalBoxes },
  { header: 'Chairs', width: 8, type: 'number', total: true, value: d => d.totalChairs },
  { header: 'Courier / AWB', width: 20, value: d => [d.courierName, d.trackingNo].filter(Boolean).join(' ') },
  { header: 'Vehicle', width: 16, value: d => [d.vehicleType, d.vehicleNumber].filter(Boolean).join(' ') },
  { header: 'Driver', width: 18, value: d => [d.driverName, d.driverPhone].filter(Boolean).join(' ') },
  { header: 'Status', width: 11, value: d => DISPATCH_STATUS_LABELS[d.status] || d.status }
];

exports.exportList = async (req, res) => {
  const format = String(req.params.format || '').toLowerCase();
  if (!['excel', 'csv', 'pdf'].includes(format)) return res.status(400).send('Unsupported export format');
  try {
    const { filter, sort, filterLines } = buildQuery(req.query);
    const rows = await Dispatch.find(filter).sort(sort).lean();
    const today = istDateParts(new Date());
    const fileBase = `dispatches-${today.year}-${today.month}-${today.day}`;
    const args = { title: 'Dispatches', sheetName: 'Dispatches', columns: EXPORT_COLUMNS, rows, filterLines };
    if (format === 'excel') return await writeExcel(res, { ...args, fileName: `${fileBase}.xlsx` });
    if (format === 'csv') return writeCsv(res, { ...args, fileName: `${fileBase}.csv` });
    return writePdf(res, { ...args, fileName: `${fileBase}.pdf` });
  } catch (err) {
    console.error('dispatch.exportList error', err);
    if (!res.headersSent) res.status(500).send('Failed to export dispatches');
  }
};

/* ===============================
   FORM DATA
   =============================== */
const PARTY_SEARCH_LIMIT = 8;

// Active tax invoices per order/lead, newest first: Map(partyKey → [invoiceNumber])
async function invoicesFor(orderIds, leadIds) {
  if (!orderIds.length && !leadIds.length) return new Map();
  const invoices = await TaxInvoice.find({
    status: 'ACTIVE',
    $or: [{ order: { $in: orderIds } }, { lead: { $in: leadIds } }]
  }).sort({ createdAt: -1 }).select('invoiceNumber order lead').lean();
  const map = new Map();
  invoices.forEach(inv => {
    const key = inv.order ? partyKey('ORDER', inv.order) : partyKey('LEAD', inv.lead);
    map.set(key, [...(map.get(key) || []), inv.invoiceNumber]);
  });
  return map;
}

/**
 * Orders/leads in the shape the dispatch form uses (channel, ship-to address, items, invoices).
 * `orderFilter` / `leadFilter` are Mongo filters; pass null to skip that kind.
 */
async function loadParties({ orderFilter = null, leadFilter = null, limit = 0 } = {}) {
  const [orders, leads] = await Promise.all([
    orderFilter ? MarketplaceOrder.find(orderFilter)
      .select('channel externalOrderId customer status items orderDate marketplaceInvoiceNo')
      .populate('items.product', 'modelName colors')
      .sort({ orderDate: -1 }).limit(limit).lean() : [],
    leadFilter ? Lead.find(leadFilter)
      .select('customer_name contact_number city')
      .sort({ updatedAt: -1 }).limit(limit).lean() : []
  ]);
  const invoices = await invoicesFor(orders.map(o => o._id), leads.map(l => l._id));

  const orderParties = orders.map(o => {
    const key = partyKey('ORDER', o._id);
    const items = (o.items || []).filter(i => i.product).map(i => {
      const color = (i.product.colors || []).find(c => String(c._id) === String(i.colorId));
      return { key: keyOf(i.product._id, i.colorId), label: `${i.product.modelName}${color ? ` (${color.name})` : ''}`, quantity: i.quantity };
    });
    return {
      key, kind: 'ORDER', channel: o.channel, label: orderLabel(o), shortLabel: orderRef(o), customer: orderAddress(o), items,
      details: items.map(i => `${i.label} × ${i.quantity}`).join(', '),
      // Amazon/Flipkart: the marketplace's own invoice no.; Shopify: CRM tax invoices
      invoices: [...new Set([o.marketplaceInvoiceNo, ...(invoices.get(key) || [])].filter(Boolean))]
    };
  });
  const leadParties = leads.map(l => {
    const key = partyKey('LEAD', l._id);
    return {
      key, kind: 'LEAD', channel: 'B2B', label: l.customer_name, shortLabel: l.customer_name, customer: leadAddress(l), items: [],
      details: l.contact_number || '',
      invoices: invoices.get(key) || []
    };
  });
  return [...orderParties, ...leadParties];
}

// Only the already-selected orders/leads are sent with the form; the rest are found via search
async function formOptions({ selectedKeys = [], includeProductIds = [] } = {}) {
  const selected = splitPartyKeys(selectedKeys);
  const [parties, boxes, products] = await Promise.all([
    loadParties({
      orderFilter: selected.orders.length ? { _id: { $in: selected.orders } } : null,
      leadFilter: selected.leads.length ? { _id: { $in: selected.leads } } : null
    }),
    PackedBox.find({ status: 'IN_STOCK' }).sort({ boxNo: 1 }).lean(),
    pickerProducts({ includeIds: includeProductIds })
  ]);

  const names = await productNames(boxes.flatMap(b => b.items.map(i => i.product)));
  const boxOptions = boxes.map(b => ({
    _id: String(b._id),
    boxNo: b.boxNo,
    boxType: b.boxType,
    totalChairs: b.totalChairs,
    keys: b.items.map(i => keyOf(i.product, i.colorId)),
    contents: b.items.map(i => {
      const n = names(i.product, i.colorId);
      return `${n.productName} (${n.colorName}) × ${i.quantity}`;
    }).join(', ')
  }));

  // Keep the order the user picked them in
  const byKey = new Map(parties.map(p => [p.key, p]));
  const selectedParties = selectedKeys.map(k => byKey.get(k)).filter(Boolean);
  return { selectedParties, boxOptions, products };
}

/* GET /warehouse/dispatches/party-search?q=&type=ORDER|LEAD — open orders and "Deal Done" leads for the picker */
exports.searchParties = async (req, res) => {
  try {
    const q = str(req.query.q).slice(0, 100);
    const type = str(req.query.type);
    const exclude = new Set(asArray(req.query.exclude).flatMap(v => String(v).split(',')).map(v => v.trim()));
    const rx = q ? new RegExp(escapeRegex(q), 'i') : null;

    const orderFilter = type === 'LEAD' ? null : {
      status: { $in: OPEN_ORDER_STATUSES },
      ...(rx ? { $or: [{ externalOrderId: rx }, { 'customer.name': rx }, { 'customer.city': rx }, { 'customer.phone': rx }] } : {})
    };
    const leadFilter = type === 'ORDER' ? null : {
      status: 'Deal Done',
      ...(rx ? { $or: [{ customer_name: rx }, { city: rx }, { contact_number: rx }] } : {})
    };

    // Fetch a wider set, then rank exact > prefix > other matches so typing a full ID/name finds it first
    const parties = await loadParties({ orderFilter, leadFilter, limit: q ? 50 : PARTY_SEARCH_LIMIT + exclude.size });
    const needle = q.toLowerCase();
    const rank = (p) => {
      if (!needle) return 0;
      const fields = [p.label, p.label.replace(/^\S+ #/, ''), p.customer.name].map(v => String(v || '').toLowerCase());
      if (fields.includes(needle)) return 0;
      if (fields.some(v => v.startsWith(needle))) return 1;
      return 2;
    };
    const ranked = parties.filter(p => !exclude.has(p.key))
      .map((p, idx) => ({ p, idx, r: rank(p) }))
      .sort((a, b) => a.r - b.r || a.idx - b.idx)
      .map(x => x.p);
    res.json({
      results: [
        ...ranked.filter(p => p.kind === 'ORDER').slice(0, PARTY_SEARCH_LIMIT),
        ...ranked.filter(p => p.kind === 'LEAD').slice(0, PARTY_SEARCH_LIMIT)
      ]
    });
  } catch (err) {
    console.error('dispatch.searchParties error', err);
    res.status(500).json({ error: 'Search failed' });
  }
};

function renderForm(res, req, { mode, dispatch, options, error }) {
  res.status(error ? 400 : 200).render('warehouse/dispatchForm', {
    mode,
    dispatch,
    ...options,
    error,
    channels: DISPATCH_CHANNELS,
    vehicleTypes: VEHICLE_TYPES,
    toDateInput,
    ...labels(),
    user: req.session.user,
    activePage: 'dispatches',
    showBack: true
  });
}

exports.newForm = async (req, res) => {
  try {
    // ?order=<id> and/or ?lead=<id> (repeatable) pre-select orders/leads
    const keys = [
      ...asArray(req.query.order).map(str).filter(id => mongoose.isValidObjectId(id)).map(id => partyKey('ORDER', id)),
      ...asArray(req.query.lead).map(str).filter(id => mongoose.isValidObjectId(id)).map(id => partyKey('LEAD', id))
    ];
    const options = await formOptions({ selectedKeys: keys });
    const partyKeys = options.selectedParties.map(p => p.key);

    const dispatch = {
      dispatchDate: new Date(),
      channel: '',
      partyKeys,
      partyInvoice: Object.fromEntries(options.selectedParties.map(p => [p.key, p.invoices[0] || ''])),
      customer: {},
      boxIds: [],
      boxParty: {},
      looseItems: []
    };
    renderForm(res, req, { mode: 'create', dispatch, options });
  } catch (err) {
    console.error('dispatch.newForm error', err);
    res.status(500).send('Failed to load dispatch form');
  }
};

const CUSTOMER_FIELDS = ['name', 'phone', 'address', 'city', 'state', 'pincode'];
const TRANSPORT_FIELDS = ['courierName', 'trackingNo', 'vehicleType', 'vehicleNumber', 'driverName', 'driverPhone'];

function readAddress(raw = {}) {
  const address = {};
  CUSTOMER_FIELDS.forEach(f => { address[f] = str(raw[f]).slice(0, 300); });
  return address;
}

const hasAddress = (a) => !!a && CUSTOMER_FIELDS.some(f => a[f]);

/**
 * Consignee rules: with several orders/leads it's an optional common delivery point (hub, courier pickup);
 * with one it defaults to that order's/lead's address; an unlinked dispatch needs one.
 */
function parseDetails(body, errors, { partyCount = 0 } = {}) {
  const dispatchDate = parseIstDate(body.dispatchDate);
  if (!dispatchDate) errors.push('Enter a valid dispatch date.');

  const customer = readAddress(body.customer);
  if (!customer.name && partyCount === 0) errors.push('Enter the consignee name.');
  if (hasAddress(customer) && !customer.name) errors.push('Enter the delivery point name, or clear its address.');

  const transport = {};
  TRANSPORT_FIELDS.forEach(f => { transport[f] = str(body[f]).slice(0, 100); });
  transport.vehicleNumber = transport.vehicleNumber.toUpperCase();
  if (!transport.courierName && !transport.vehicleNumber) errors.push('Enter the courier name or the vehicle number.');
  if (transport.driverPhone && !/^[0-9+\-\s]{6,15}$/.test(transport.driverPhone)) errors.push('Enter a valid driver phone number.');

  return {
    dispatchDate,
    customer,
    ...transport,
    reference: str(body.reference).slice(0, 100),
    notes: str(body.notes).slice(0, 2000)
  };
}

// Edited ship-to addresses per order/lead: partyAddress[<key>][name|phone|address|city|state|pincode]
function parsePartyAddresses(body, keys) {
  const raw = body.partyAddress && typeof body.partyAddress === 'object' ? body.partyAddress : {};
  const result = {};
  keys.forEach(k => { if (raw[k] && typeof raw[k] === 'object') result[k] = readAddress(raw[k]); });
  return result;
}

// Use the edited address when the form sent one; keep the order/lead name if it was blanked
function applyAddress(snapshot, edited) {
  if (!edited) return snapshot;
  return { ...edited, name: edited.name || snapshot.name || '' };
}

function parseDispatchForm(body) {
  const errors = [];
  const partyKeys = [...new Set(asArray(body.parties).map(str).filter(k => PARTY_KEY.test(k)))];

  // Linked dispatches take their channel from the orders/leads; unlinked ones need one chosen
  const channel = MANUAL_CHANNELS.includes(str(body.channel)) ? str(body.channel) : '';
  if (!partyKeys.length && !channel) errors.push('Select the channel, or link orders / leads.');

  const details = parseDetails(body, errors, { partyCount: partyKeys.length });
  const partyAddress = parsePartyAddresses(body, partyKeys);

  const boxIds = [...new Set(asArray(body.boxes).map(str).filter(id => mongoose.isValidObjectId(id)))];
  const rawBoxParty = body.boxParty && typeof body.boxParty === 'object' ? body.boxParty : {};
  const boxParty = {};
  boxIds.forEach(id => { boxParty[id] = str(rawBoxParty[id]); });

  const rawLoose = Array.isArray(body.looseItems) ? body.looseItems : Object.values(body.looseItems || {});
  const looseItems = rawLoose
    .filter(i => i && (str(i.product) || str(i.colorId)))
    .map(i => ({ product: str(i.product), colorId: str(i.colorId), quantity: Number(str(i.quantity)), party: str(i.party) }));
  looseItems.forEach((i, idx) => {
    if (!mongoose.isValidObjectId(i.product)) errors.push(`Unpacked row ${idx + 1}: select a product.`);
    if (!mongoose.isValidObjectId(i.colorId)) errors.push(`Unpacked row ${idx + 1}: select a colour.`);
    if (!Number.isInteger(i.quantity) || i.quantity < 1) errors.push(`Unpacked row ${idx + 1}: quantity must be a whole number of 1 or more.`);
  });
  if (!boxIds.length && !looseItems.length) errors.push('Select at least one box or add unpacked chairs.');

  const rawInvoices = body.partyInvoice && typeof body.partyInvoice === 'object' ? body.partyInvoice : {};
  const partyInvoice = {};
  partyKeys.forEach(k => { partyInvoice[k] = str(rawInvoices[k]).slice(0, 50); });

  return { errors, data: { channel, partyKeys, partyInvoice, partyAddress, ...details, boxIds, boxParty, looseItems } };
}

/* ===============================
   CREATE
   =============================== */
exports.create = async (req, res) => {
  const { data, errors } = parseDispatchForm(req.body);
  const rerender = async (message) => renderForm(res, req, {
    mode: 'create',
    dispatch: data,
    options: await formOptions({ selectedKeys: data.partyKeys, includeProductIds: data.looseItems.map(i => i.product) }),
    error: message
  });
  if (errors.length) return rerender(errors.join(' '));

  const session = await mongoose.startSession();
  let dispatch;
  try {
    await session.withTransaction(async () => {
      /* ---- Linked orders / leads ---- */
      const selected = splitPartyKeys(data.partyKeys);
      const [orders, leads] = await Promise.all([
        selected.orders.length ? MarketplaceOrder.find({ _id: { $in: selected.orders } }).session(session) : [],
        selected.leads.length ? Lead.find({ _id: { $in: selected.leads } }).select('customer_name contact_number city').session(session).lean() : []
      ]);
      if (orders.length !== selected.orders.length || leads.length !== selected.leads.length) {
        throw userFacing('One of the selected orders or leads no longer exists. Please reselect.');
      }
      const orderById = new Map(orders.map(o => [String(o._id), o]));
      const leadById = new Map(leads.map(l => [String(l._id), l]));
      const parties = data.partyKeys.map(key => {
        const [kind, id] = key.split(':');
        if (kind === 'ORDER') {
          const o = orderById.get(id);
          return { key, kind, order: o._id, channel: o.channel, label: orderLabel(o), invoiceNo: data.partyInvoice[key], customer: applyAddress(orderAddress(o), data.partyAddress[key]) };
        }
        const l = leadById.get(id);
        return { key, kind, lead: l._id, channel: 'B2B', label: l.customer_name, invoiceNo: data.partyInvoice[key], customer: applyAddress(leadAddress(l), data.partyAddress[key]) };
      });
      const partyChannels = new Set(parties.map(p => p.channel));
      const channel = parties.length ? (partyChannels.size === 1 ? [...partyChannels][0] : 'MIXED') : data.channel;

      // With one linked party everything ships to it; with several, each box/line must say which one
      const partyKeys = new Set(parties.map(p => p.key));
      const assign = (given, what) => {
        if (!parties.length) return '';
        if (parties.length === 1) return parties[0].key;
        if (!partyKeys.has(given)) throw userFacing(`Choose which order or lead ${what} is for.`);
        return given;
      };

      /* ---- Stock checks ---- */
      const boxes = await PackedBox.find({ _id: { $in: data.boxIds }, status: 'IN_STOCK' }).session(session);
      if (boxes.length !== data.boxIds.length) throw userFacing('Some selected boxes are no longer in stock. Please reselect.');

      const available = await availabilityMap({ session });
      const problems = [];

      // Loose chairs must come from unpacked stock
      for (const [key, line] of sumLines(data.looseItems)) {
        const row = available.get(key);
        if (!row) problems.push('One of the selected product colours no longer exists.');
        else if (line.quantity > row.unpacked) {
          problems.push(`${row.productName} (${row.colorName}): only ${Math.max(row.unpacked, 0)} unpacked chair(s) available, you tried to dispatch ${line.quantity}.`);
        }
      }

      // Boxed + loose chairs must not exceed total stock
      const boxLines = boxes.flatMap(b => b.items.map(i => ({ product: i.product, colorId: i.colorId, quantity: i.quantity })));
      const allLines = sumLines([...boxLines, ...data.looseItems]);
      for (const [key, line] of allLines) {
        const row = available.get(key);
        if (row && line.quantity > row.stock) {
          problems.push(`${row.productName} (${row.colorName}): stock is ${row.stock} but this dispatch needs ${line.quantity}. Check the production stock.`);
        }
      }
      if (problems.length) throw userFacing([...new Set(problems)].join(' '));

      /* ---- Assign boxes / unpacked lines to parties ---- */
      const names = await productNames([...allLines.values()].map(l => l.product), session);
      const snapshot = (l, party = '') => ({ product: l.product, colorId: l.colorId, quantity: l.quantity, party, ...names(l.product, l.colorId) });

      const boxEntries = boxes.map(b => {
        const party = assign(data.boxParty[String(b._id)], `box ${b.boxNo}`);
        return { box: b._id, boxNo: b.boxNo, boxType: b.boxType, totalChairs: b.totalChairs, party, items: b.items.map(i => snapshot(i, party)) };
      });

      const looseGroups = new Map();
      data.looseItems.forEach((l, idx) => {
        const party = assign(l.party, `unpacked row ${idx + 1}`);
        const key = `${party}|${keyOf(l.product, l.colorId)}`;
        const entry = looseGroups.get(key) || { product: l.product, colorId: l.colorId, quantity: 0, party };
        entry.quantity += l.quantity;
        looseGroups.set(key, entry);
      });
      const looseEntries = [...looseGroups.values()].map(l => snapshot(l, l.party));

      if (parties.length > 1) {
        const used = new Set([...boxEntries.map(b => b.party), ...looseEntries.map(l => l.party)]);
        const unused = parties.filter(p => !used.has(p.key));
        if (unused.length) throw userFacing(`Assign at least one box or unpacked chair to ${unused.map(p => p.label).join(', ')}, or untick it.`);
      }

      /* ---- Save ---- */
      const dispatchNo = await generateDispatchNumber(data.dispatchDate, session);
      const userId = req.session.user?.id || null;
      [dispatch] = await Dispatch.create([{
        dispatchNo,
        dispatchDate: data.dispatchDate,
        channel,
        parties,
        orders: parties.filter(p => p.order).map(p => p.order),
        leads: parties.filter(p => p.lead).map(p => p.lead),
        reference: data.reference,
        customer: parties.length === 1 && !data.customer.name ? parties[0].customer : data.customer,
        boxes: boxEntries,
        looseItems: looseEntries,
        totalBoxes: boxes.length,
        totalChairs: [...allLines.values()].reduce((s, l) => s + l.quantity, 0),
        courierName: data.courierName,
        trackingNo: data.trackingNo,
        vehicleType: data.vehicleType,
        vehicleNumber: data.vehicleNumber,
        driverName: data.driverName,
        driverPhone: data.driverPhone,
        status: 'DISPATCHED',
        notes: data.notes,
        createdBy: userId,
        updatedBy: userId
      }], { session });

      for (const line of allLines.values()) {
        const ok = await adjustColorStock(line.product, line.colorId, -line.quantity, { session });
        if (!ok) throw userFacing('Failed to update stock for one of the products. Please try again.');
      }
      await PackedBox.updateMany(
        { _id: { $in: boxes.map(b => b._id) } },
        { $set: { status: 'DISPATCHED', dispatch: dispatch._id } },
        { session }
      );

      for (const order of orders) {
        if (OPEN_ORDER_STATUSES.includes(order.status)) order.status = 'SHIPPED';
        if (!order.courier && data.courierName) order.courier = data.courierName;
        if (!order.trackingId && data.trackingNo) order.trackingId = data.trackingNo;
        order.updatedBy = userId;
        await order.save({ session });
      }
    });
  } catch (err) {
    if (err.userFacing) return rerender(err.message);
    console.error('dispatch.create error', err);
    return rerender('Failed to save dispatch: ' + err.message);
  } finally {
    await session.endSession();
  }

  res.redirect(`/warehouse/dispatches/${dispatch._id}?success=${encodeURIComponent(`Dispatch ${dispatch.dispatchNo} created and stock updated`)}`);
};

// Boxes and chairs per linked order/lead
function partyStats(dispatch) {
  return (dispatch.parties || []).map(p => {
    const boxes = dispatch.boxes.filter(b => b.party === p.key);
    const loose = dispatch.looseItems.filter(l => l.party === p.key);
    return {
      ...p,
      boxCount: boxes.length,
      boxNos: boxes.map(b => b.boxNo),
      chairs: boxes.reduce((s, b) => s + (b.totalChairs || 0), 0) + loose.reduce((s, l) => s + l.quantity, 0)
    };
  });
}

// Product-wise summary of everything in a dispatch (boxed + unpacked)
function dispatchSummary(dispatch) {
  const summary = new Map();
  const add = (l, field) => {
    const key = keyOf(l.product, l.colorId);
    const entry = summary.get(key) || { productName: l.productName, colorName: l.colorName, boxed: 0, loose: 0 };
    entry[field] += l.quantity;
    summary.set(key, entry);
  };
  dispatch.boxes.forEach(b => b.items.forEach(l => add(l, 'boxed')));
  dispatch.looseItems.forEach(l => add(l, 'loose'));
  return [...summary.values()];
}

const fmtDate = (value) => {
  if (!value) return '-';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' });
};

/* ===============================
   VIEW
   =============================== */
exports.view = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).send('Dispatch not found');
    const dispatch = await Dispatch.findById(req.params.id)
      .populate('createdBy', 'fullName')
      .populate('updatedBy', 'fullName')
      .lean();
    if (!dispatch) return res.status(404).send('Dispatch not found');

    res.render('warehouse/dispatchView', {
      dispatch,
      summary: dispatchSummary(dispatch),
      parties: partyStats(dispatch),
      todayInput: toDateInput(new Date()),
      dispatchDateInput: toDateInput(dispatch.dispatchDate),
      query: req.query,
      ...labels(),
      user: req.session.user,
      activePage: 'dispatches',
      showBack: true
    });
  } catch (err) {
    console.error('dispatch.view error', err);
    res.status(500).send('Failed to load dispatch');
  }
};

/* ===============================
   EDIT (details only; items are fixed once dispatched)
   =============================== */
exports.editForm = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).send('Dispatch not found');
    const dispatch = await Dispatch.findById(req.params.id).lean();
    if (!dispatch) return res.status(404).send('Dispatch not found');
    if (dispatch.status === 'CANCELLED') return res.redirect(`/warehouse/dispatches/${dispatch._id}?error=${encodeURIComponent('Cancelled dispatches cannot be edited')}`);
    renderForm(res, req, { mode: 'edit', dispatch, options: {} });
  } catch (err) {
    console.error('dispatch.editForm error', err);
    res.status(500).send('Failed to load dispatch');
  }
};

exports.update = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).send('Dispatch not found');
    const dispatch = await Dispatch.findById(req.params.id);
    if (!dispatch) return res.status(404).send('Dispatch not found');
    if (dispatch.status === 'CANCELLED') return res.redirect(`/warehouse/dispatches/${dispatch._id}?error=${encodeURIComponent('Cancelled dispatches cannot be edited')}`);

    const errors = [];
    const parties = dispatch.parties || [];
    const details = parseDetails(req.body, errors, { partyCount: parties.length });
    const edited = parsePartyAddresses(req.body, parties.map(p => p.key));
    const rawInvoices = req.body.partyInvoice && typeof req.body.partyInvoice === 'object' ? req.body.partyInvoice : {};
    const updatedParties = parties.map(p => {
      const plain = p.toObject ? p.toObject() : p;
      const invoiceNo = rawInvoices[p.key] !== undefined ? str(rawInvoices[p.key]).slice(0, 50) : plain.invoiceNo;
      return { ...plain, invoiceNo, customer: applyAddress(plain.customer || {}, edited[p.key]) };
    });
    if (errors.length) {
      const view = { ...dispatch.toObject(), ...details, parties: updatedParties };
      return renderForm(res, req, { mode: 'edit', dispatch: view, options: {}, error: errors.join(' ') });
    }

    if (parties.length === 1 && !details.customer.name) details.customer = updatedParties[0].customer;
    dispatch.set({ ...details, parties: updatedParties, updatedBy: req.session.user?.id || null });
    await dispatch.save();
    res.redirect(`/warehouse/dispatches/${dispatch._id}?success=${encodeURIComponent('Dispatch details updated')}`);
  } catch (err) {
    console.error('dispatch.update error', err);
    res.status(500).send('Failed to update dispatch');
  }
};

/* ===============================
   STATUS
   =============================== */
exports.markDelivered = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).send('Dispatch not found');
    const back = (msg) => res.redirect(`/warehouse/dispatches/${req.params.id}?error=${encodeURIComponent(msg)}`);

    const existing = await Dispatch.findById(req.params.id).select('dispatchDate').lean();
    if (!existing) return res.status(404).send('Dispatch not found');

    // Delivery date is optional (defaults to now) but can't be before dispatch or in the future
    let deliveredAt = new Date();
    if (str(req.body.deliveredAt)) {
      const day = parseIstDate(req.body.deliveredAt);
      if (!day) return back('Enter a valid delivery date');
      if (day > new Date()) return back('Delivery date cannot be in the future');
      if (day < parseIstDate(toDateInput(existing.dispatchDate))) return back('Delivery date cannot be before the dispatch date');
      deliveredAt = day;
    }

    const dispatch = await Dispatch.findOneAndUpdate(
      { _id: req.params.id, status: 'DISPATCHED' },
      {
        $set: {
          status: 'DELIVERED',
          deliveredAt,
          receivedBy: str(req.body.receivedBy).slice(0, 100),
          deliveryNotes: str(req.body.deliveryNotes).slice(0, 500),
          updatedBy: req.session.user?.id || null
        }
      },
      { new: true }
    );
    if (!dispatch) return res.redirect(`/warehouse/dispatches/${req.params.id}?error=${encodeURIComponent('Only dispatched shipments can be marked delivered')}`);

    // An order split across dispatches is delivered only when none of them is still on the way
    for (const orderId of dispatch.orders || []) {
      const stillShipping = await Dispatch.exists({ orders: orderId, status: 'DISPATCHED', _id: { $ne: dispatch._id } });
      if (!stillShipping) await MarketplaceOrder.updateOne({ _id: orderId, status: 'SHIPPED' }, { $set: { status: 'DELIVERED' } });
    }
    res.redirect(`/warehouse/dispatches/${dispatch._id}?success=${encodeURIComponent('Marked as delivered')}`);
  } catch (err) {
    console.error('dispatch.markDelivered error', err);
    res.status(500).send('Failed to update dispatch');
  }
};

exports.cancel = async (req, res) => {
  const id = req.params.id;
  // Cancelling from the list returns to the list; otherwise to the dispatch page
  const base = str(req.body.returnTo) === 'list' ? '/warehouse/dispatches' : `/warehouse/dispatches/${id}`;
  const back = (type, msg) => res.redirect(`${base}?${type}=${encodeURIComponent(msg)}`);
  if (!mongoose.isValidObjectId(id)) return res.status(404).send('Dispatch not found');

  const reason = str(req.body.cancelReason).slice(0, 500);
  if (!reason) return back('error', 'Enter a reason to cancel the dispatch');

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const dispatch = await Dispatch.findOne({ _id: id, status: 'DISPATCHED' }).session(session);
      if (!dispatch) throw userFacing('Only dispatches that are not delivered or cancelled can be cancelled');

      const lines = sumLines([
        ...dispatch.boxes.flatMap(b => b.items.map(i => ({ product: i.product, colorId: i.colorId, quantity: i.quantity }))),
        ...dispatch.looseItems.map(i => ({ product: i.product, colorId: i.colorId, quantity: i.quantity }))
      ]);
      for (const line of lines.values()) {
        await adjustColorStock(line.product, line.colorId, line.quantity, { session });
      }
      await PackedBox.updateMany(
        { _id: { $in: dispatch.boxes.map(b => b.box) }, dispatch: dispatch._id },
        { $set: { status: 'IN_STOCK', dispatch: null } },
        { session }
      );

      dispatch.set({ status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason, updatedBy: req.session.user?.id || null });
      await dispatch.save({ session });

      // Put orders back to Ready to Ship when no other dispatch is shipping them
      for (const orderId of dispatch.orders || []) {
        const otherActive = await Dispatch.exists({ orders: orderId, status: { $ne: 'CANCELLED' }, _id: { $ne: dispatch._id } }).session(session);
        if (!otherActive) {
          await MarketplaceOrder.updateOne({ _id: orderId, status: 'SHIPPED' }, { $set: { status: 'READY_TO_SHIP' } }, { session });
        }
      }
    });
  } catch (err) {
    if (err.userFacing) return back('error', err.message);
    console.error('dispatch.cancel error', err);
    return back('error', 'Failed to cancel dispatch: ' + err.message);
  } finally {
    await session.endSession();
  }
  back('success', 'Dispatch cancelled; stock and boxes restored');
};

/* ===============================
   DOCUMENTS (PDF)
   =============================== */
async function loadDispatchForPdf(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return Dispatch.findById(id).lean();
}

function pdfBaseData(dispatch) {
  return {
    dispatch,
    channelLabel: DISPATCH_CHANNEL_LABELS[dispatch.channel] || dispatch.channel,
    parties: partyStats(dispatch),
    BOX_TYPE_LABELS,
    fmtDate,
    logoBase64: imageToBase64('images/logo.png'),
    signBase64: imageToBase64('images/sign.png')
  };
}

exports.dispatchSlipPdf = async (req, res) => {
  try {
    const dispatch = await loadDispatchForPdf(req.params.id);
    if (!dispatch) return res.status(404).send('Dispatch not found');
    await pdfGenerator.generatePdf({
      res,
      template: 'warehouse/pdf/dispatchSlip',
      templateData: { ...pdfBaseData(dispatch), summary: dispatchSummary(dispatch), documentType: 'DISPATCH_SLIP' },
      filename: `${dispatch.dispatchNo}-dispatch-slip.pdf`,
      headerTitle: 'DISPATCH SLIP'
    });
  } catch (err) {
    console.error('dispatch.dispatchSlipPdf error', err);
    if (!res.headersSent) res.status(500).send('Failed to generate dispatch slip');
  }
};

exports.packingListPdf = async (req, res) => {
  try {
    const dispatch = await loadDispatchForPdf(req.params.id);
    if (!dispatch) return res.status(404).send('Dispatch not found');

    // Box size/weight live on the box; contents come from the dispatch snapshot
    const boxDocs = await PackedBox.find({ _id: { $in: dispatch.boxes.map(b => b.box) } }).select('dimensions weightKg').lean();
    const extra = new Map(boxDocs.map(b => [String(b._id), b]));
    const boxDetails = dispatch.boxes.map(b => ({ ...b, dimensions: extra.get(String(b.box))?.dimensions, weightKg: extra.get(String(b.box))?.weightKg }));

    // One section per linked order/lead (or a single section when nothing is linked)
    const known = new Set((dispatch.parties || []).map(p => p.key));
    const groups = (dispatch.parties || []).map(p => ({
      party: p,
      boxes: boxDetails.filter(b => b.party === p.key),
      loose: dispatch.looseItems.filter(l => l.party === p.key)
    }));
    const unassigned = { party: null, boxes: boxDetails.filter(b => !known.has(b.party)), loose: dispatch.looseItems.filter(l => !known.has(l.party)) };
    if (unassigned.boxes.length || unassigned.loose.length) groups.push(unassigned);

    await pdfGenerator.generatePdf({
      res,
      template: 'warehouse/pdf/packingList',
      templateData: { ...pdfBaseData(dispatch), boxDetails, groups, documentType: 'PACKING_LIST' },
      filename: `${dispatch.dispatchNo}-packing-list.pdf`,
      headerTitle: 'PACKING LIST'
    });
  } catch (err) {
    console.error('dispatch.packingListPdf error', err);
    if (!res.headersSent) res.status(500).send('Failed to generate packing list');
  }
};

exports.boxLabelsPdf = async (req, res) => {
  try {
    const dispatch = await loadDispatchForPdf(req.params.id);
    if (!dispatch) return res.status(404).send('Dispatch not found');
    if (!dispatch.boxes.length) {
      return res.redirect(`/warehouse/dispatches/${dispatch._id}?error=${encodeURIComponent('This dispatch has no boxes to label')}`);
    }
    const boxes = await PackedBox.find({ _id: { $in: dispatch.boxes.map(b => b.box) } }).lean();
    const labels = await buildBoxLabels(boxes, { forDispatch: dispatch });
    await renderBoxLabels(res, labels, `${dispatch.dispatchNo}-box-labels.pdf`);
  } catch (err) {
    console.error('dispatch.boxLabelsPdf error', err);
    if (!res.headersSent) res.status(500).send('Failed to generate box labels');
  }
};

// Two labels per A4 page; no repeating page header so the labels can be cut out
async function renderBoxLabels(res, labels, filename) {
  await pdfGenerator.generatePdf({
    res,
    template: 'warehouse/pdf/boxLabels',
    templateData: { labels, BOX_TYPE_LABELS, fmtDate, logoBase64: imageToBase64('images/logo.png'), documentType: 'BOX_LABELS' },
    filename,
    headerTitle: 'BOX LABELS',
    pdfOptions: { displayHeaderFooter: false, margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' } }
  });
}

exports.renderBoxLabels = renderBoxLabels;
