// Shared helpers for Returns and Replacements. Both link to one marketplace order (B2C) or one B2B lead
// and move chairs (per colour), spare parts and sub-assemblies in and out of stock.
const mongoose = require('mongoose');
const Chair = require('../models/Chair');
const SparePart = require('../models/SparePart');
const SubAssembly = require('../models/SubAssembly');
const Lead = require('../models/Lead');
const MarketplaceOrder = require('../models/MarketplaceOrder');
const TaxInvoice = require('../models/TaxInvoice');
const { CHANNEL_LABELS, documentsAllowedFor } = require('./documentOwner');
const { availabilityMap, pickerProducts, adjustColorStock, keyOf } = require('./warehouseStock');
const { istDateParts } = require('./tableExport');

const CHANNEL_OPTIONS = ['B2B', 'AMAZON', 'FLIPKART', 'SHOPIFY'];
const AS_CHANNEL_LABELS = { B2B: 'B2B', AMAZON: 'Amazon', FLIPKART: 'Flipkart', SHOPIFY: 'Shopify' };
const ITEM_TYPES = ['Chair', 'SparePart', 'SubAssembly'];
const ITEM_TYPE_LABELS = { Chair: 'Product', SparePart: 'Spare Part', SubAssembly: 'Sub Assembly' };

const RETURN_REASONS = {
  DAMAGED_IN_TRANSIT: 'Damaged in transit',
  DEFECTIVE: 'Defective / manufacturing fault',
  WRONG_ITEM: 'Wrong item or colour sent',
  MISSING_PARTS: 'Missing parts',
  NOT_AS_DESCRIBED: 'Not as described',
  CHANGED_MIND: 'Customer changed mind',
  RTO: 'Undelivered / RTO',
  OTHER: 'Other'
};
const REPLACEMENT_REASONS = {
  DAMAGED_IN_TRANSIT: 'Damaged in transit',
  DEFECTIVE: 'Defective / manufacturing fault',
  WRONG_ITEM: 'Wrong item or colour sent',
  MISSING_PARTS: 'Missing parts',
  WARRANTY: 'Warranty claim',
  OTHER: 'Other'
};
const REFUND_MODE_LABELS = {
  BANK_TRANSFER: 'Bank Transfer', UPI: 'UPI', CASH: 'Cash', CHEQUE: 'Cheque',
  MARKETPLACE: 'Refunded by Marketplace', ADJUSTED: 'Adjusted against next order', NO_REFUND: 'No Refund'
};

const RETURN_STATUS_LABELS = { REQUESTED: 'Requested', RECEIVED: 'Received', CLOSED: 'Closed', CANCELLED: 'Cancelled' };
const RETURN_STATUS_BADGES = { REQUESTED: 'bg-warning text-dark', RECEIVED: 'bg-primary', CLOSED: 'bg-success', CANCELLED: 'bg-danger' };
const REPLACEMENT_STATUS_LABELS = { REQUESTED: 'Requested', DISPATCHED: 'Shipped', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };
const REPLACEMENT_STATUS_BADGES = { REQUESTED: 'bg-warning text-dark', DISPATCHED: 'bg-primary', DELIVERED: 'bg-success', CANCELLED: 'bg-danger' };
const COLLECTION_STATUS_LABELS = { NOT_REQUIRED: 'Not required', PENDING: 'Pending', RECEIVED: 'Received' };
const COLLECTION_STATUS_BADGES = { NOT_REQUIRED: 'bg-secondary', PENDING: 'bg-warning text-dark', RECEIVED: 'bg-success' };

// Orders become eligible once they've left the warehouse
const ORDER_STATUSES_ALLOWED = ['SHIPPED', 'DELIVERED', 'RETURNED'];

const VEHICLE_TYPES = ['Courier Pickup', 'Tempo', 'Pickup Truck', 'Truck', 'Own Vehicle', 'Hand Delivery'];
const ADDRESS_FIELDS = ['name', 'phone', 'address', 'city', 'state', 'pincode'];

/* ---------- small parsing helpers ---------- */
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pick = (value) => (Array.isArray(value) ? value[0] : value);
const str = (value) => (pick(value) === undefined || pick(value) === null ? '' : String(pick(value)).trim());
const asArray = (value) => (value === undefined || value === null ? [] : (Array.isArray(value) ? value : [value]));
const rowsOf = (value) => (Array.isArray(value) ? value : Object.values(value && typeof value === 'object' ? value : {}));
const userFacing = (message) => Object.assign(new Error(message), { userFacing: true });
const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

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
const fmtDate = (value) => {
  if (!value) return '-';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' });
};
// End of today in IST, for "not in the future" checks on date-only inputs
const endOfTodayIst = () => new Date(parseIstDate(toDateInput(new Date())).getTime() + 24 * 60 * 60 * 1000 - 1);

/**
 * Validates an optional date-only field: defaults to today, can't be in the future or before `min`.
 * Pushes a message to `errors` and returns null when invalid.
 */
function parseEventDate(value, errors, label, { min = null } = {}) {
  if (!str(value)) return new Date();
  const day = parseIstDate(value);
  if (!day) { errors.push(`Enter a valid ${label}.`); return null; }
  if (day > endOfTodayIst()) { errors.push(`The ${label} cannot be in the future.`); return null; }
  if (min && day < parseIstDate(toDateInput(min))) { errors.push(`The ${label} cannot be before ${fmtDate(min)}.`); return null; }
  return day;
}

function readAddress(raw = {}) {
  const a = {};
  ADDRESS_FIELDS.forEach(f => { a[f] = str(raw[f]).slice(0, 300); });
  return a;
}

const lineKey = (l) => `${l.itemType}|${l.item}|${l.colorId || ''}`;
const lineLabel = (l) => `${l.name || 'Item'}${l.colorName ? ` (${l.colorName})` : ''}`;

/* ---------- linked order / lead ---------- */
const orderRef = (o) => `#${String(o.externalOrderId).replace(/^#/, '')}`;

function invoiceAddressToShip(a = {}) {
  return {
    name: a.name || '', phone: a.phone || '', address: [a.line1, a.line2].filter(Boolean).join(', '),
    city: a.city || '', state: a.state || '', pincode: a.pincode || ''
  };
}

/**
 * Loads the order or lead a return/replacement belongs to, in one shape:
 * { kind, key, id, channel, label, href, customer, invoices[], marketplaceInvoiceNo, documentsAllowed, order|lead }
 */
async function loadParty({ order: orderId, lead: leadId } = {}, { session = null } = {}) {
  if (orderId) {
    if (!mongoose.isValidObjectId(orderId)) return null;
    const o = await MarketplaceOrder.findById(orderId).populate('items.product', 'modelName colors hsnCode').session(session).lean();
    if (!o) return null;
    const documentsAllowed = documentsAllowedFor(o.channel);
    const invoices = documentsAllowed
      ? await TaxInvoice.find({ order: o._id, status: 'ACTIVE' }).sort({ createdAt: -1 })
        .select('invoiceNumber invoiceDate gstEnabled grandTotal').session(session).lean()
      : [];
    const c = o.customer || {};
    return {
      kind: 'ORDER', key: `ORDER:${o._id}`, id: String(o._id), channel: o.channel,
      label: `${CHANNEL_LABELS[o.channel] || o.channel} ${orderRef(o)}`,
      href: `/orders/${o._id}`,
      customer: {
        name: c.name || '', phone: c.phone || '', address: [c.line1, c.line2].filter(Boolean).join(', '),
        city: c.city || '', state: c.state || '', pincode: c.pincode || ''
      },
      invoices,
      marketplaceInvoiceNo: documentsAllowed ? '' : (o.marketplaceInvoiceNo || ''),
      documentsAllowed,
      eligible: ORDER_STATUSES_ALLOWED.includes(o.status),
      order: o
    };
  }
  if (leadId) {
    if (!mongoose.isValidObjectId(leadId)) return null;
    const l = await Lead.findById(leadId).select('customer_name contact_number city status normalizedRequirements').session(session).lean();
    if (!l) return null;
    const invoices = await TaxInvoice.find({ lead: l._id, status: 'ACTIVE' }).sort({ createdAt: -1 })
      .select('invoiceNumber invoiceDate gstEnabled grandTotal shippingAddress').session(session).lean();
    // The latest invoice usually has the full delivery address; a lead only has a city
    const ship = invoices[0]?.shippingAddress;
    return {
      kind: 'LEAD', key: `LEAD:${l._id}`, id: String(l._id), channel: 'B2B',
      label: l.customer_name,
      href: `/leads/${l._id}`,
      customer: ship && ship.name
        ? invoiceAddressToShip(ship)
        : { name: l.customer_name || '', phone: l.contact_number || '', address: '', city: l.city || '', state: '', pincode: '' },
      invoices,
      marketplaceInvoiceNo: '',
      documentsAllowed: true,
      eligible: true,
      lead: l
    };
  }
  return null;
}

const partyFilter = (party) => (party.kind === 'ORDER' ? { order: party.order._id } : { lead: party.lead._id });

/* ---------- item names / catalogue ---------- */

/** Name lookup for chairs (with colour), spare parts and sub-assemblies: returns fn(line) → { name, colorName, hsnCode, exists } */
async function describeItems(lines, { session = null } = {}) {
  const ids = { Chair: new Set(), SparePart: new Set(), SubAssembly: new Set() };
  lines.forEach(l => { if (ids[l.itemType] && mongoose.isValidObjectId(String(l.item))) ids[l.itemType].add(String(l.item)); });
  const [chairs, parts, subs] = await Promise.all([
    ids.Chair.size ? Chair.find({ _id: { $in: [...ids.Chair] } }).select('modelName colors hsnCode').session(session).lean() : [],
    ids.SparePart.size ? SparePart.find({ _id: { $in: [...ids.SparePart] } }).select('partName hsnCode').session(session).lean() : [],
    ids.SubAssembly.size ? SubAssembly.find({ _id: { $in: [...ids.SubAssembly] } }).select('name hsnCode').session(session).lean() : []
  ]);
  const maps = {
    Chair: new Map(chairs.map(c => [String(c._id), c])),
    SparePart: new Map(parts.map(p => [String(p._id), p])),
    SubAssembly: new Map(subs.map(s => [String(s._id), s]))
  };
  return (line) => {
    const doc = maps[line.itemType] && maps[line.itemType].get(String(line.item));
    if (!doc) return { exists: false, name: 'Deleted item', colorName: '', hsnCode: '' };
    if (line.itemType === 'Chair') {
      const color = (doc.colors || []).find(c => String(c._id) === String(line.colorId));
      return { exists: !!color, name: doc.modelName, colorName: color ? color.name : '', hsnCode: doc.hsnCode || '' };
    }
    return { exists: true, name: doc.partName || doc.name, colorName: '', hsnCode: doc.hsnCode || '' };
  };
}

/** Everything that can be sent / collected, for the item pickers. Chairs show unpacked stock (what can leave without a box). */
async function itemCatalogue({ includeIds = [] } = {}) {
  const keep = new Set(includeIds.filter(Boolean).map(String));
  const [chairs, parts, subs] = await Promise.all([
    pickerProducts({ includeIds: [...keep] }),
    SparePart.find().select('partName stock isActive').sort({ partName: 1 }).lean(),
    SubAssembly.find().select('name stock isActive').sort({ name: 1 }).lean()
  ]);
  const simple = (docs, field) => docs
    .filter(d => d.isActive !== false || keep.has(String(d._id)))
    .map(d => ({ _id: String(d._id), name: d[field] + (d.isActive === false ? ' (Inactive)' : ''), available: Number(d.stock) || 0 }));
  return {
    Chair: chairs.map(p => ({
      _id: String(p._id), name: p.name,
      colors: p.colors.map(c => ({ _id: String(c._id), name: c.name, available: Math.max(Number(c.unpacked) || 0, 0) }))
    })),
    SparePart: simple(parts, 'partName'),
    SubAssembly: simple(subs, 'name')
  };
}

/**
 * Reads item rows from a form (rows[i][itemType|item|colorId|quantity]) and snapshots their names.
 * Same item rows are merged. Returns { lines, errors }.
 */
async function parseItemRows(raw, label) {
  const errors = [];
  const rows = rowsOf(raw)
    .filter(r => r && (str(r.item) || str(r.itemType) === 'Chair' && str(r.colorId)))
    .map(r => ({ itemType: str(r.itemType), item: str(r.item), colorId: str(r.colorId) || null, quantity: Number(str(r.quantity)) }));

  rows.forEach((r, idx) => {
    const where = `${label} row ${idx + 1}`;
    if (!ITEM_TYPES.includes(r.itemType)) errors.push(`${where}: select the item type.`);
    if (!mongoose.isValidObjectId(r.item)) errors.push(`${where}: select an item.`);
    if (r.itemType === 'Chair' && !mongoose.isValidObjectId(r.colorId)) errors.push(`${where}: select a colour.`);
    if (r.itemType !== 'Chair') r.colorId = null;
    if (!Number.isInteger(r.quantity) || r.quantity < 1) errors.push(`${where}: quantity must be a whole number of 1 or more.`);
  });
  if (errors.length) return { lines: rows, errors };

  const merged = new Map();
  rows.forEach(r => {
    const k = lineKey(r);
    const entry = merged.get(k) || { ...r, quantity: 0 };
    entry.quantity += r.quantity;
    merged.set(k, entry);
  });
  const describe = await describeItems([...merged.values()]);
  const lines = [...merged.values()].map(l => {
    const d = describe(l);
    if (!d.exists) errors.push(`${label}: one of the selected items no longer exists.`);
    return { ...l, name: d.name, colorName: d.colorName, hsnCode: d.hsnCode };
  });
  return { lines, errors: [...new Set(errors)] };
}

/* ---------- what was sold (for returns) ---------- */

/**
 * Lines the customer bought. Against a CRM tax invoice → the invoice lines (pre-GST prices).
 * Otherwise the order items (GST-inclusive selling price) or the lead's requirement (price incl. GST if applicable).
 */
async function soldLines(party, invoice, { session = null } = {}) {
  let lines;
  if (invoice) {
    lines = (invoice.items || []).filter(i => i.item).map(i => ({
      itemType: i.itemType || 'Chair', item: i.item, colorId: i.colorId || null,
      name: i.chairModel, colorName: i.colorName && i.colorName !== '-' ? i.colorName : '', hsnCode: i.hsnCode || '',
      quantity: Number(i.quantity) || 0, unitPrice: Number(i.unitPrice) || 0
    }));
  } else if (party.kind === 'ORDER') {
    lines = (party.order.items || []).filter(i => i.product).map(i => ({
      itemType: 'Chair', item: i.product._id || i.product, colorId: i.colorId || null,
      quantity: Number(i.quantity) || 0, unitPrice: Number(i.unitPrice) || 0
    }));
  } else {
    lines = (party.lead.normalizedRequirements || []).filter(r => r.item).map(r => ({
      itemType: r.itemType || 'Chair', item: r.item, colorId: r.colorId || null,
      quantity: Number(r.quantity) || 0,
      unitPrice: r.quantity ? round2((Number(r.totalPrice) || 0) / r.quantity) : Number(r.unitPrice) || 0
    }));
  }

  const describe = await describeItems(lines, { session });
  const merged = new Map();
  lines.forEach(l => {
    const k = lineKey(l);
    if (merged.has(k)) { merged.get(k).quantity += l.quantity; return; }
    const d = describe(l);
    merged.set(k, { ...l, key: k, name: l.name || d.name, colorName: l.colorName || d.colorName, hsnCode: l.hsnCode || d.hsnCode });
  });
  return [...merged.values()].filter(l => l.quantity > 0);
}

/* ---------- stock ---------- */

async function adjustItemStock(line, delta, { session = null } = {}) {
  if (line.itemType === 'Chair') return adjustColorStock(line.item, line.colorId, delta, { session });
  const Model = line.itemType === 'SparePart' ? SparePart : SubAssembly;
  const result = await Model.updateOne({ _id: line.item }, { $inc: { stock: delta } }, { session });
  return result.modifiedCount === 1;
}

/**
 * Problems taking `lines` out of stock: chairs must be unpacked (packed ones are in boxes), parts need stock.
 * Returns a list of messages (empty when everything is available).
 */
async function stockProblems(lines, { session = null } = {}) {
  const sums = new Map();
  lines.forEach(raw => {
    // Lines may be Mongoose subdocuments; spreading those would drop the fields
    const l = raw && typeof raw.toObject === 'function' ? raw.toObject() : raw;
    const k = lineKey(l);
    const entry = sums.get(k) || { ...l, quantity: 0 };
    entry.quantity += Number(l.quantity) || 0;
    sums.set(k, entry);
  });
  const wanted = [...sums.values()].filter(l => l.quantity > 0);
  if (!wanted.length) return [];

  const problems = [];
  const chairLines = wanted.filter(l => l.itemType === 'Chair');
  const available = chairLines.length ? await availabilityMap({ session }) : new Map();
  chairLines.forEach(l => {
    const row = available.get(keyOf(l.item, l.colorId));
    if (!row) problems.push(`${lineLabel(l)} no longer exists.`);
    else if (l.quantity > row.unpacked) {
      problems.push(`${lineLabel(l)}: only ${Math.max(row.unpacked, 0)} unpacked in stock, ${l.quantity} needed${row.packed ? ` (${row.packed} are packed in boxes — unpack one first)` : ''}.`);
    }
  });

  for (const [type, Model] of [['SparePart', SparePart], ['SubAssembly', SubAssembly]]) {
    const typed = wanted.filter(l => l.itemType === type);
    if (!typed.length) continue;
    const docs = await Model.find({ _id: { $in: typed.map(l => l.item) } }).select('stock').session(session).lean();
    const stock = new Map(docs.map(d => [String(d._id), Number(d.stock) || 0]));
    typed.forEach(l => {
      if (!stock.has(String(l.item))) problems.push(`${lineLabel(l)} no longer exists.`);
      else if (l.quantity > stock.get(String(l.item))) problems.push(`${lineLabel(l)}: only ${stock.get(String(l.item))} in stock, ${l.quantity} needed.`);
    });
  }
  return problems;
}

/* ---------- order / lead picker ---------- */
const SEARCH_LIMIT = 8;

/** Orders that have shipped and B2B leads that are "Deal Done" or invoiced, for the new return/replacement picker */
async function searchParties({ q = '', type = '' } = {}) {
  const rx = q ? new RegExp(escapeRegex(q), 'i') : null;
  const [orders, invoicedLeadIds] = await Promise.all([
    type === 'LEAD' ? [] : MarketplaceOrder.find({
      status: { $in: ORDER_STATUSES_ALLOWED },
      ...(rx ? { $or: [{ externalOrderId: rx }, { 'customer.name': rx }, { 'customer.city': rx }, { 'customer.phone': rx }] } : {})
    }).select('channel externalOrderId customer status orderDate items').sort({ orderDate: -1 }).limit(SEARCH_LIMIT).lean(),
    type === 'ORDER' ? [] : TaxInvoice.distinct('lead', { status: 'ACTIVE', lead: { $ne: null } })
  ]);
  const leads = type === 'ORDER' ? [] : await Lead.find({
    $and: [
      { $or: [{ status: 'Deal Done' }, { _id: { $in: invoicedLeadIds } }] },
      ...(rx ? [{ $or: [{ customer_name: rx }, { city: rx }, { contact_number: rx }] }] : [])
    ]
  }).select('customer_name contact_number city status').sort({ updatedAt: -1 }).limit(SEARCH_LIMIT).lean();

  return [
    ...orders.map(o => ({
      kind: 'ORDER', id: String(o._id), channel: o.channel,
      label: `${CHANNEL_LABELS[o.channel] || o.channel} ${orderRef(o)}`,
      details: [o.customer?.name, o.customer?.city, `${(o.items || []).reduce((s, i) => s + (i.quantity || 0), 0)} unit(s)`].filter(Boolean).join(' · ')
    })),
    ...leads.map(l => ({
      kind: 'LEAD', id: String(l._id), channel: 'B2B', label: l.customer_name,
      details: [l.contact_number, l.city, l.status].filter(Boolean).join(' · ')
    }))
  ];
}

/* ---------- numbers & words ---------- */
function amountInWords(number) {
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = (n) => (n < 20 ? ones[n] : tens[Math.floor(n / 10)] + (n % 10 ? ' ' + ones[n % 10] : ''));
  const three = (n) => (n < 100 ? two(n) : ones[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' ' + two(n % 100) : ''));
  let n = Math.round(Number(number) || 0);
  if (n === 0) return 'Zero Rupees Only';
  const parts = [];
  const crore = Math.floor(n / 10000000); n %= 10000000;
  const lakh = Math.floor(n / 100000); n %= 100000;
  const thousand = Math.floor(n / 1000); n %= 1000;
  if (crore) parts.push(three(crore) + ' Crore');
  if (lakh) parts.push(two(lakh) + ' Lakh');
  if (thousand) parts.push(two(thousand) + ' Thousand');
  if (n) parts.push(three(n));
  return parts.join(' ') + ' Rupees Only';
}

/** Labels for views (lists, detail pages, order/lead cards) */
function viewLabels() {
  return {
    AS_CHANNEL_LABELS, ITEM_TYPE_LABELS, RETURN_REASONS, REPLACEMENT_REASONS, REFUND_MODE_LABELS,
    RETURN_STATUS_LABELS, RETURN_STATUS_BADGES, REPLACEMENT_STATUS_LABELS, REPLACEMENT_STATUS_BADGES,
    COLLECTION_STATUS_LABELS, COLLECTION_STATUS_BADGES
  };
}

module.exports = {
  CHANNEL_OPTIONS, ITEM_TYPES, ORDER_STATUSES_ALLOWED, VEHICLE_TYPES, ADDRESS_FIELDS,
  RETURN_REASONS, REPLACEMENT_REASONS, REFUND_MODE_LABELS,
  RETURN_STATUS_LABELS, REPLACEMENT_STATUS_LABELS, COLLECTION_STATUS_LABELS, AS_CHANNEL_LABELS,
  escapeRegex, str, asArray, rowsOf, userFacing, round2, parseIstDate, toDateInput, fmtDate, endOfTodayIst, parseEventDate,
  readAddress, lineKey, lineLabel,
  loadParty, partyFilter, describeItems, itemCatalogue, parseItemRows, soldLines,
  adjustItemStock, stockProblems, searchParties, amountInWords, viewLabels
};
