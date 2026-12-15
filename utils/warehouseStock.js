// Finished-goods stock split for the warehouse.
// Chair.colors[].stock (added by Production, deducted by Dispatch) is the total on hand.
// Part of it sits in packed boxes that haven't been dispatched; the rest is unpacked:
//   stock = packed in single boxes + packed in custom boxes + unpacked

const mongoose = require('mongoose');
const Chair = require('../models/Chair');
const PackedBox = require('../models/PackedBox');

const keyOf = (productId, colorId) => `${productId}|${colorId}`;

/** Chairs in IN_STOCK boxes per product/colour: Map(key → { single, custom }) */
async function packedQuantities({ session } = {}) {
  const rows = await PackedBox.aggregate([
    { $match: { status: 'IN_STOCK' } },
    { $unwind: '$items' },
    {
      $group: {
        _id: { product: '$items.product', colorId: '$items.colorId', boxType: '$boxType' },
        quantity: { $sum: '$items.quantity' }
      }
    }
  ]).session(session || null);

  const map = new Map();
  for (const r of rows) {
    const key = keyOf(r._id.product, r._id.colorId);
    const entry = map.get(key) || { single: 0, custom: 0 };
    if (r._id.boxType === 'SINGLE') entry.single += r.quantity;
    else entry.custom += r.quantity;
    map.set(key, entry);
  }
  return map;
}

/** Products that carry stock (stock is tracked per colour, so only products with colours) */
async function loadStockProducts({ session } = {}) {
  const products = await Chair.find({ 'colors.0': { $exists: true } })
    .select('modelName colors isActive')
    .sort({ modelName: 1 })
    .session(session || null)
    .lean();
  return products;
}

/** One row per product colour with stock, packed and unpacked quantities */
async function buildStockRows({ session } = {}) {
  const [products, packed] = await Promise.all([loadStockProducts({ session }), packedQuantities({ session })]);
  const rows = [];
  for (const p of products) {
    for (const c of p.colors || []) {
      const pk = packed.get(keyOf(p._id, c._id)) || { single: 0, custom: 0 };
      const stock = Number(c.stock) || 0;
      const packedTotal = pk.single + pk.custom;
      rows.push({
        productId: String(p._id),
        productName: p.modelName,
        productActive: p.isActive !== false,
        colorId: String(c._id),
        colorName: c.name,
        colorActive: c.isActive !== false,
        stock,
        packedSingle: pk.single,
        packedCustom: pk.custom,
        packed: packedTotal,
        unpacked: stock - packedTotal
      });
    }
  }
  return rows;
}

/** Map(key → row) for quick availability checks */
async function availabilityMap({ session } = {}) {
  const rows = await buildStockRows({ session });
  return new Map(rows.map(r => [keyOf(r.productId, r.colorId), r]));
}

/** Products and colours for item pickers, with unpacked/stock figures */
async function pickerProducts({ session, includeIds = [] } = {}) {
  const rows = await buildStockRows({ session });
  const keep = new Set(includeIds.filter(Boolean).map(String));
  const byProduct = new Map();
  for (const r of rows) {
    if (!r.productActive && !keep.has(r.productId)) continue;
    if (!byProduct.has(r.productId)) {
      byProduct.set(r.productId, {
        _id: r.productId,
        name: r.productName + (r.productActive ? '' : ' (Inactive)'),
        colors: []
      });
    }
    byProduct.get(r.productId).colors.push({
      _id: r.colorId,
      name: r.colorName + (r.colorActive ? '' : ' (Inactive)'),
      isActive: r.colorActive,
      stock: r.stock,
      unpacked: r.unpacked
    });
  }
  return [...byProduct.values()];
}

/** Sums lines into Map(key → { product, colorId, quantity }) */
function sumLines(lines) {
  const map = new Map();
  for (const l of lines) {
    const key = keyOf(l.product, l.colorId);
    const entry = map.get(key) || { product: l.product, colorId: l.colorId, quantity: 0 };
    entry.quantity += Number(l.quantity) || 0;
    map.set(key, entry);
  }
  return map;
}

/** Next `count` box numbers, e.g. BOX-000001 */
async function nextBoxNumbers(count, { session } = {}) {
  const last = await PackedBox.findOne({ boxNo: /^BOX-\d+$/ })
    .sort({ boxNo: -1 })
    .select('boxNo')
    .session(session || null)
    .lean();
  const start = last ? parseInt(last.boxNo.slice(4), 10) + 1 : 1;
  return Array.from({ length: count }, (_, i) => `BOX-${String(start + i).padStart(6, '0')}`);
}

/** Adds `delta` to a colour's stock (negative to deduct) */
async function adjustColorStock(productId, colorId, delta, { session } = {}) {
  const result = await Chair.updateOne(
    { _id: new mongoose.Types.ObjectId(String(productId)), 'colors._id': new mongoose.Types.ObjectId(String(colorId)) },
    { $inc: { 'colors.$.stock': delta } },
    { session }
  );
  return result.modifiedCount === 1;
}

module.exports = {
  keyOf,
  packedQuantities,
  loadStockProducts,
  buildStockRows,
  availabilityMap,
  pickerProducts,
  sumLines,
  nextBoxNumbers,
  adjustColorStock
};
