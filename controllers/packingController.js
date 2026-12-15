// Packing: finished chairs are packed into single boxes (1 chair each) or custom boxes (several chairs, mixed allowed).
// Packing doesn't change total stock; it only splits it into packed and unpacked.
const mongoose = require('mongoose');
const PackedBox = require('../models/PackedBox');
const Chair = require('../models/Chair');
const {
  buildStockRows, availabilityMap, pickerProducts, sumLines, nextBoxNumbers
} = require('../utils/warehouseStock');
const { istDateParts } = require('../utils/tableExport');
const { buildBoxLabels } = require('../utils/boxLabels');
const { renderBoxLabels } = require('./dispatchController');

const { BOX_TYPES, BOX_STATUSES } = PackedBox;
const BOX_TYPE_LABELS = { SINGLE: 'Single Box', CUSTOM: 'Custom Box' };
const BOX_STATUS_LABELS = { IN_STOCK: 'In Stock', DISPATCHED: 'Dispatched' };
const BOX_STATUS_BADGES = { IN_STOCK: 'bg-success', DISPATCHED: 'bg-secondary' };
const MAX_SINGLE_BOXES = 500;
const MAX_LABELS = 500;
const BOX_NO_PATTERN = /^BOX-\d{6}$/;

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pick = (value) => (Array.isArray(value) ? value[0] : value);
const str = (value) => (pick(value) === undefined || pick(value) === null ? '' : String(pick(value)).trim());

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

function labels() {
  return { BOX_TYPE_LABELS, BOX_STATUS_LABELS, BOX_STATUS_BADGES };
}

// Product/colour names for box contents
async function nameLookup(boxes) {
  const ids = [...new Set(boxes.flatMap(b => (b.items || []).map(i => String(i.product))))];
  const products = await Chair.find({ _id: { $in: ids } }).select('modelName colors').lean();
  const map = new Map(products.map(p => [String(p._id), p]));
  return (productId, colorId) => {
    const p = map.get(String(productId));
    const color = p && (p.colors || []).find(c => String(c._id) === String(colorId));
    return { productName: p ? p.modelName : 'Deleted product', colorName: color ? color.name : '-' };
  };
}

/* ===============================
   PACKED STOCK SUMMARY
   =============================== */
exports.stock = async (req, res) => {
  try {
    const allRows = await buildStockRows();
    let rows = allRows;
    const search = str(req.query.search).toLowerCase();
    const show = str(req.query.show) || 'in_stock';

    if (search) rows = rows.filter(r => `${r.productName} ${r.colorName}`.toLowerCase().includes(search));
    if (show === 'in_stock') rows = rows.filter(r => r.stock !== 0 || r.packed > 0);
    if (show === 'unpacked') rows = rows.filter(r => r.unpacked > 0);
    if (show === 'mismatch') rows = rows.filter(r => r.unpacked < 0);

    const totals = allRows.reduce((t, r) => ({
      stock: t.stock + r.stock,
      packedSingle: t.packedSingle + r.packedSingle,
      packedCustom: t.packedCustom + r.packedCustom,
      unpacked: t.unpacked + Math.max(r.unpacked, 0),
      mismatches: t.mismatches + (r.unpacked < 0 ? 1 : 0)
    }), { stock: 0, packedSingle: 0, packedCustom: 0, unpacked: 0, mismatches: 0 });

    const boxCounts = await PackedBox.aggregate([
      { $match: { status: 'IN_STOCK' } },
      { $group: { _id: '$boxType', count: { $sum: 1 } } }
    ]);
    const boxesInStock = Object.fromEntries(boxCounts.map(b => [b._id, b.count]));

    res.render('warehouse/stock', {
      rows,
      totals,
      boxesInStock,
      query: req.query,
      show,
      user: req.session.user,
      activePage: 'packedStock'
    });
  } catch (err) {
    console.error('packing.stock error', err);
    res.status(500).send('Failed to load packed stock');
  }
};

/* ===============================
   PACK FORM
   =============================== */
function renderPackForm(res, req, { form, products, error }) {
  res.status(error ? 400 : 200).render('warehouse/packForm', {
    form,
    products,
    error,
    toDateInput,
    ...labels(),
    user: req.session.user,
    activePage: 'packedStock',
    showBack: true
  });
}

exports.packForm = async (req, res) => {
  try {
    const boxType = BOX_TYPES.includes(str(req.query.type)) ? str(req.query.type) : 'SINGLE';
    const product = str(req.query.product);
    const colorId = str(req.query.color);
    const form = {
      boxType,
      packedAt: new Date(),
      items: [{ product, colorId, quantity: 1 }]
    };
    renderPackForm(res, req, { form, products: await pickerProducts({ includeIds: [product] }) });
  } catch (err) {
    console.error('packing.packForm error', err);
    res.status(500).send('Failed to load packing form');
  }
};

function parsePackForm(body) {
  const errors = [];
  const boxType = BOX_TYPES.includes(str(body.boxType)) ? str(body.boxType) : null;
  if (!boxType) errors.push('Select the box type.');

  const packedAt = parseIstDate(body.packedAt);
  if (!packedAt) errors.push('Enter a valid packing date.');

  const rawItems = Array.isArray(body.items) ? body.items : Object.values(body.items || {});
  const items = rawItems
    .filter(i => i && (str(i.product) || str(i.colorId)))
    .map(i => ({ product: str(i.product), colorId: str(i.colorId), quantity: Number(str(i.quantity)) }));
  if (!items.length) errors.push('Add at least one chair to pack.');

  items.forEach((i, idx) => {
    if (!mongoose.isValidObjectId(i.product)) errors.push(`Row ${idx + 1}: select a product.`);
    if (!mongoose.isValidObjectId(i.colorId)) errors.push(`Row ${idx + 1}: select a colour.`);
    if (!Number.isInteger(i.quantity) || i.quantity < 1) errors.push(`Row ${idx + 1}: quantity must be a whole number of 1 or more.`);
  });

  const weightRaw = str(body.weightKg);
  const weightKg = weightRaw === '' ? undefined : Number(weightRaw);
  if (weightKg !== undefined && (!Number.isFinite(weightKg) || weightKg < 0)) errors.push('Enter a valid weight.');

  return {
    errors,
    form: {
      boxType: boxType || 'SINGLE',
      packedAt,
      items: items.length ? items : [{ quantity: 1 }],
      dimensions: str(body.dimensions).slice(0, 100),
      weightKg,
      notes: str(body.notes).slice(0, 1000)
    }
  };
}

exports.pack = async (req, res) => {
  const { form, errors } = parsePackForm(req.body);
  const rerender = async (message) => renderPackForm(res, req, {
    form, products: await pickerProducts({ includeIds: form.items.map(i => i.product) }), error: message
  });
  if (errors.length) return rerender(errors.join(' '));

  const totalChairs = form.items.reduce((s, i) => s + i.quantity, 0);
  if (form.boxType === 'SINGLE' && totalChairs > MAX_SINGLE_BOXES) {
    return rerender(`You can pack up to ${MAX_SINGLE_BOXES} single boxes at a time.`);
  }

  const session = await mongoose.startSession();
  let created = [];
  try {
    await session.withTransaction(async () => {
      created = [];
      const available = await availabilityMap({ session });
      const problems = [];
      for (const [key, line] of sumLines(form.items)) {
        const row = available.get(key);
        if (!row) {
          problems.push('One of the selected product colours no longer exists.');
        } else if (line.quantity > row.unpacked) {
          problems.push(`${row.productName} (${row.colorName}): only ${Math.max(row.unpacked, 0)} unpacked chair(s) available, you tried to pack ${line.quantity}.`);
        }
      }
      if (problems.length) {
        const err = new Error(problems.join(' '));
        err.userFacing = true;
        throw err;
      }

      const userId = req.session.user?.id || null;
      const base = { boxType: form.boxType, packedAt: form.packedAt, notes: form.notes, createdBy: userId, status: 'IN_STOCK' };

      let docs;
      if (form.boxType === 'SINGLE') {
        const numbers = await nextBoxNumbers(totalChairs, { session });
        docs = [];
        for (const line of form.items) {
          for (let n = 0; n < line.quantity; n++) {
            docs.push({ ...base, boxNo: numbers[docs.length], items: [{ product: line.product, colorId: line.colorId, quantity: 1 }], totalChairs: 1 });
          }
        }
      } else {
        const [boxNo] = await nextBoxNumbers(1, { session });
        const lines = [...sumLines(form.items).values()];
        docs = [{
          ...base,
          boxNo,
          items: lines,
          totalChairs,
          dimensions: form.dimensions,
          ...(form.weightKg !== undefined ? { weightKg: form.weightKg } : {})
        }];
      }
      created = await PackedBox.insertMany(docs, { session });
    });
  } catch (err) {
    if (err.userFacing) return rerender(err.message);
    console.error('packing.pack error', err);
    return rerender('Failed to pack: ' + err.message);
  } finally {
    await session.endSession();
  }

  const first = created[0]?.boxNo;
  const last = created[created.length - 1]?.boxNo;
  const range = created.length > 1 ? `${first} to ${last}` : first;
  const msg = form.boxType === 'SINGLE'
    ? `Packed ${created.length} single box(es): ${range}`
    : `Packed custom box ${first} with ${totalChairs} chair(s)`;
  const labelRange = new URLSearchParams({ from: first, to: last }).toString();
  res.redirect(`/warehouse/boxes?status=IN_STOCK&labels=${encodeURIComponent(labelRange)}&success=${encodeURIComponent(msg)}`);
};

/* ===============================
   BOXES
   =============================== */
exports.boxes = async (req, res) => {
  try {
    const limit = [10, 25, 50, 100].includes(Number(req.query.limit)) ? Number(req.query.limit) : 25;
    const filter = {};

    const search = str(req.query.search);
    if (search) filter.boxNo = new RegExp(escapeRegex(search), 'i');
    if (BOX_TYPES.includes(str(req.query.type))) filter.boxType = str(req.query.type);
    if (BOX_STATUSES.includes(str(req.query.status))) filter.status = str(req.query.status);
    if (mongoose.isValidObjectId(str(req.query.product))) filter['items.product'] = str(req.query.product);

    const total = await PackedBox.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, parseInt(req.query.page, 10) || 1));

    const [boxes, products] = await Promise.all([
      PackedBox.find(filter).sort({ createdAt: -1, boxNo: -1 }).skip((page - 1) * limit).limit(limit)
        .populate('dispatch', 'dispatchNo').populate('createdBy', 'fullName').lean(),
      Chair.find({ 'colors.0': { $exists: true } }).select('modelName').sort({ modelName: 1 }).lean()
    ]);
    const lookup = await nameLookup(boxes);
    boxes.forEach(b => b.items.forEach(i => Object.assign(i, lookup(i.product, i.colorId))));

    res.render('warehouse/boxes', {
      boxes,
      products,
      query: req.query,
      page,
      limit,
      total,
      totalPages,
      boxTypes: BOX_TYPES,
      boxStatuses: BOX_STATUSES,
      ...labels(),
      user: req.session.user,
      activePage: 'boxes'
    });
  } catch (err) {
    console.error('packing.boxes error', err);
    res.status(500).send('Failed to load boxes');
  }
};

// Unpacking returns the chairs to unpacked stock (total stock doesn't change)
exports.unpack = async (req, res) => {
  const back = (type, msg) => res.redirect(`/warehouse/boxes?${type}=${encodeURIComponent(msg)}`);
  try {
    if (!mongoose.isValidObjectId(req.params.boxId)) return back('error', 'Box not found');
    const box = await PackedBox.findOneAndDelete({ _id: req.params.boxId, status: 'IN_STOCK' });
    if (!box) return back('error', 'Only boxes that are still in stock can be unpacked');
    back('success', `Box ${box.boxNo} unpacked; ${box.totalChairs} chair(s) moved back to unpacked stock`);
  } catch (err) {
    console.error('packing.unpack error', err);
    back('error', 'Failed to unpack box');
  }
};

/* ===============================
   BOX LABELS (PDF)
   =============================== */
const asArray = (value) => (value === undefined || value === null ? [] : (Array.isArray(value) ? value : [value]));

// Labels for selected boxes (?ids=...), a box-number range (?from=BOX-000001&to=BOX-000010) or one box (/:boxId/label)
exports.labels = async (req, res) => {
  try {
    let filter = null;
    if (req.params.boxId) {
      if (mongoose.isValidObjectId(req.params.boxId)) filter = { _id: req.params.boxId };
    } else {
      const ids = asArray(req.query.ids).flatMap(v => String(v).split(',')).map(s => s.trim()).filter(id => mongoose.isValidObjectId(id));
      const from = str(req.query.from).toUpperCase();
      const to = str(req.query.to).toUpperCase() || from;
      if (ids.length) filter = { _id: { $in: ids } };
      else if (BOX_NO_PATTERN.test(from) && BOX_NO_PATTERN.test(to)) filter = { boxNo: { $gte: from <= to ? from : to, $lte: from <= to ? to : from } };
    }
    if (!filter) return res.redirect('/warehouse/boxes?error=' + encodeURIComponent('Select the boxes to print labels for'));

    const boxes = await PackedBox.find(filter).sort({ boxNo: 1 }).limit(MAX_LABELS + 1)
      .populate('dispatch', 'dispatchNo dispatchDate reference customer courierName trackingNo parties boxes.box boxes.party')
      .lean();
    if (!boxes.length) return res.redirect('/warehouse/boxes?error=' + encodeURIComponent('No boxes found to label'));
    if (boxes.length > MAX_LABELS) return res.redirect('/warehouse/boxes?error=' + encodeURIComponent(`You can print up to ${MAX_LABELS} labels at a time`));

    const labels = await buildBoxLabels(boxes);
    const name = boxes.length === 1 ? boxes[0].boxNo : `${boxes[0].boxNo}-to-${boxes[boxes.length - 1].boxNo}`;
    await renderBoxLabels(res, labels, `${name}-labels.pdf`);
  } catch (err) {
    console.error('packing.labels error', err);
    if (!res.headersSent) res.status(500).send('Failed to generate box labels');
  }
};
