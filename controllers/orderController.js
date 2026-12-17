// B2C marketplace orders (Amazon / Flipkart / Shopify), entered manually from each seller panel
const mongoose = require('mongoose');
const MarketplaceOrder = require('../models/MarketplaceOrder');
const ProformaInvoice = require('../models/ProformaInvoice');
const TaxInvoice = require('../models/TaxInvoice');
const Chair = require('../models/Chair');
const Dispatch = require('../models/Dispatch');
const SalesReturn = require('../models/SalesReturn');
const Replacement = require('../models/Replacement');
const { viewLabels: afterSalesLabels } = require('../utils/afterSales');
const { CHANNEL_LABELS, INTERNAL_CHANNELS } = require('../utils/documentOwner');
const { istDateParts, writeExcel, writeCsv, writePdf } = require('../utils/tableExport');

const { ORDER_CHANNELS, ORDER_STATUSES, PAYMENT_METHODS } = MarketplaceOrder;

const STATUS_LABELS = {
  NEW: 'New',
  READY_TO_SHIP: 'Ready to Ship',
  SHIPPED: 'Shipped',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
  RETURNED: 'Returned'
};
const STATUS_BADGES = {
  NEW: 'bg-primary',
  READY_TO_SHIP: 'bg-info text-dark',
  SHIPPED: 'bg-warning text-dark',
  DELIVERED: 'bg-success',
  CANCELLED: 'bg-danger',
  RETURNED: 'bg-secondary'
};
const PAYMENT_LABELS = { PREPAID: 'Prepaid', COD: 'Cash on Delivery', OTHER: 'Other' };
const DOCUMENT_OPTIONS = { without_pi: 'PI not created', with_pi: 'PI created', with_invoice: 'Invoice generated' };
const SORT_OPTIONS = {
  newest: 'Newest First',
  oldest: 'Oldest First',
  dispatch: 'Dispatch By (soonest)',
  amount_desc: 'Amount (High → Low)',
  amount_asc: 'Amount (Low → High)'
};
const SORTS = {
  newest: { orderDate: -1, _id: -1 },
  oldest: { orderDate: 1, _id: 1 },
  dispatch: { dispatchBy: 1, orderDate: -1 },
  amount_desc: { orderTotal: -1, orderDate: -1 },
  amount_asc: { orderTotal: 1, orderDate: -1 }
};

const FULFILLMENT_OPTIONS = {
  AMAZON: ['Easy Ship', 'Self Ship', 'FBA', 'Seller Flex'],
  FLIPKART: ['Flipkart Shipping', 'Self Ship', 'Smart Fulfilment'],
  SHOPIFY: ['Self Ship', 'Shiprocket', 'Delhivery']
};

const INDIAN_STATES = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
  'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
  'Uttar Pradesh', 'Uttarakhand', 'West Bengal'
];

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pick = (value) => (Array.isArray(value) ? value[0] : value);
const str = (value) => (pick(value) === undefined || pick(value) === null ? '' : String(pick(value)).trim());
const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

// <input type="date"> values are IST calendar dates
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

function viewHelpers() {
  return { CHANNEL_LABELS, STATUS_LABELS, STATUS_BADGES, PAYMENT_LABELS, INTERNAL_CHANNELS };
}

function colorNameFor(product, colorId) {
  if (!product || !colorId) return '';
  const color = (product.colors || []).find(c => String(c._id) === String(colorId));
  return color ? color.name : '';
}

async function buildOrderQuery(rawQuery = {}) {
  const filter = {};
  const filterLines = [];

  const search = str(rawQuery.search);
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    filter.$or = [
      { externalOrderId: rx }, { 'customer.name': rx }, { 'customer.phone': rx },
      { 'customer.city': rx }, { 'items.sku': rx }, { 'items.title': rx }, { trackingId: rx }, { marketplaceInvoiceNo: rx }
    ];
    filterLines.push(`Search: ${search}`);
  }

  const channel = str(rawQuery.channel);
  if (ORDER_CHANNELS.includes(channel)) {
    filter.channel = channel;
    filterLines.push(`Channel: ${CHANNEL_LABELS[channel]}`);
  }

  const status = str(rawQuery.status);
  if (ORDER_STATUSES.includes(status)) {
    filter.status = status;
    filterLines.push(`Status: ${STATUS_LABELS[status]}`);
  }

  const paymentMethod = str(rawQuery.paymentMethod);
  if (PAYMENT_LABELS[paymentMethod]) {
    filter.paymentMethod = paymentMethod;
    filterLines.push(`Payment: ${PAYMENT_LABELS[paymentMethod]}`);
  }

  const fromDate = str(rawQuery.fromDate);
  const toDate = str(rawQuery.toDate);
  const from = fromDate ? new Date(`${fromDate}T00:00:00+05:30`) : null;
  const to = toDate ? new Date(`${toDate}T23:59:59.999+05:30`) : null;
  if ((from && !isNaN(from)) || (to && !isNaN(to))) {
    filter.orderDate = {};
    if (from && !isNaN(from)) filter.orderDate.$gte = from;
    if (to && !isNaN(to)) filter.orderDate.$lte = to;
    filterLines.push(`Order date: ${fromDate || '…'} to ${toDate || '…'}`);
  }

  const documents = str(rawQuery.documents);
  if (DOCUMENT_OPTIONS[documents]) {
    const model = documents === 'with_invoice' ? TaxInvoice : ProformaInvoice;
    const ids = await model.distinct('order', { order: { $ne: null }, status: 'ACTIVE' });
    filter._id = documents === 'without_pi' ? { $nin: ids } : { $in: ids };
    // Amazon/Flipkart never get a PI, so "PI not created" only means something for Shopify
    if (documents === 'without_pi') {
      if (!filter.channel) filter.channel = { $nin: INTERNAL_CHANNELS };
      else if (INTERNAL_CHANNELS.includes(filter.channel)) filter.channel = { $in: [] };
    }
    filterLines.push(`Documents: ${DOCUMENT_OPTIONS[documents]}`);
  }

  const sortKey = SORTS[str(rawQuery.sort)] ? str(rawQuery.sort) : 'newest';
  if (sortKey !== 'newest') filterLines.push(`Sort: ${SORT_OPTIONS[sortKey]}`);

  return { filter, sort: SORTS[sortKey], filterLines };
}

// PI / invoice counts per order, for the list and detail pages
async function documentCounts(orderIds) {
  if (!orderIds.length) return {};
  const match = { order: { $in: orderIds }, status: 'ACTIVE' };
  const [pis, invoices] = await Promise.all([
    ProformaInvoice.aggregate([{ $match: match }, { $group: { _id: '$order', count: { $sum: 1 } } }]),
    TaxInvoice.aggregate([{ $match: match }, { $group: { _id: '$order', count: { $sum: 1 } } }])
  ]);
  const counts = {};
  pis.forEach(p => { counts[p._id] = { pis: p.count, invoices: 0 }; });
  invoices.forEach(i => { counts[i._id] = { pis: counts[i._id]?.pis || 0, invoices: i.count }; });
  return counts;
}

exports.list = async (req, res) => {
  try {
    const limit = [10, 25, 50, 100].includes(Number(req.query.limit)) ? Number(req.query.limit) : 25;
    const { filter, sort } = await buildOrderQuery(req.query);

    const total = await MarketplaceOrder.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, parseInt(req.query.page, 10) || 1));

    const orders = await MarketplaceOrder.find(filter).sort(sort).skip((page - 1) * limit).limit(limit)
      .populate('items.product', 'modelName colors').lean();
    const counts = await documentCounts(orders.map(o => o._id));

    orders.forEach(o => (o.items || []).forEach(i => { i.colorName = colorNameFor(i.product, i.colorId); }));

    res.render('orders/index', {
      orders,
      counts,
      query: req.query,
      page,
      limit,
      total,
      totalPages,
      filterOptions: {
        channels: ORDER_CHANNELS,
        statuses: ORDER_STATUSES,
        payments: PAYMENT_LABELS,
        documents: DOCUMENT_OPTIONS,
        sortOptions: SORT_OPTIONS
      },
      ...viewHelpers(),
      user: req.session.user,
      activePage: 'orders'
    });
  } catch (err) {
    console.error('orders.list error', err);
    res.status(500).send('Failed to load orders');
  }
};

const EXPORT_COLUMNS = [
  { header: '#', width: 5, type: 'index' },
  { header: 'Channel', width: 10, value: o => CHANNEL_LABELS[o.channel] || o.channel },
  { header: 'Order ID', width: 24, value: o => o.externalOrderId },
  { header: 'Order Date', width: 12, type: 'date', value: o => o.orderDate },
  { header: 'Dispatch By', width: 12, type: 'date', value: o => o.dispatchBy },
  { header: 'Customer', width: 20, value: o => o.customer?.name || '' },
  { header: 'City', width: 14, value: o => [o.customer?.city, o.customer?.state].filter(Boolean).join(', ') },
  {
    header: 'Items', width: 30,
    value: o => (o.items || []).map(i => {
      const color = colorNameFor(i.product, i.colorId);
      return `${i.product?.modelName || i.title || i.sku || 'Item'}${color ? ` (${color})` : ''} ×${i.quantity}`;
    }).join(', ')
  },
  { header: 'Payment', width: 10, value: o => PAYMENT_LABELS[o.paymentMethod] || '' },
  { header: 'Marketplace Invoice', width: 16, value: o => o.marketplaceInvoiceNo || '' },
  { header: 'Tracking', width: 16, value: o => [o.courier, o.trackingId].filter(Boolean).join(' ') },
  { header: 'Status', width: 13, value: o => STATUS_LABELS[o.status] || o.status },
  { header: 'Order Total (INR)', width: 15, type: 'number', total: true, value: o => o.orderTotal }
];

exports.exportList = async (req, res) => {
  const format = String(req.params.format || '').toLowerCase();
  if (!['excel', 'csv', 'pdf'].includes(format)) return res.status(400).send('Unsupported export format');

  try {
    const { filter, sort, filterLines } = await buildOrderQuery(req.query);
    const rows = await MarketplaceOrder.find(filter).sort(sort).populate('items.product', 'modelName colors').lean();

    const today = istDateParts(new Date());
    const fileBase = `marketplace-orders-${today.year}-${today.month}-${today.day}`;
    const args = { title: 'Marketplace Orders', sheetName: 'Orders', columns: EXPORT_COLUMNS, rows, filterLines };

    if (format === 'excel') return await writeExcel(res, { ...args, fileName: `${fileBase}.xlsx` });
    if (format === 'csv') return writeCsv(res, { ...args, fileName: `${fileBase}.csv` });
    return writePdf(res, { ...args, fileName: `${fileBase}.pdf` });
  } catch (err) {
    console.error('orders.exportList error', err);
    if (!res.headersSent) res.status(500).send('Failed to export orders');
  }
};

exports.view = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(404).send('Order not found');
    const order = await MarketplaceOrder.findById(req.params.orderId)
      .populate('items.product', 'modelName colors hsnCode')
      .populate('createdBy', 'fullName')
      .populate('updatedBy', 'fullName')
      .lean();
    if (!order) return res.status(404).send('Order not found');

    const [pis, invoices, dispatches, returns, replacements] = await Promise.all([
      ProformaInvoice.find({ order: order._id, status: 'ACTIVE' }).sort({ createdAt: -1 }).populate('createdBy', 'fullName').lean(),
      TaxInvoice.find({ order: order._id, status: 'ACTIVE' }).sort({ createdAt: -1 }).lean(),
      Dispatch.find({ orders: order._id }).sort({ dispatchDate: -1, _id: -1 }).lean(),
      req.can('returns', 'view') ? SalesReturn.find({ order: order._id }).sort({ returnDate: -1, _id: -1 }).lean() : [],
      req.can('replacements', 'view') ? Replacement.find({ order: order._id }).sort({ replacementDate: -1, _id: -1 }).lean() : []
    ]);

    order.items.forEach(item => { item.colorName = colorNameFor(item.product, item.colorId); });

    res.render('orders/view', {
      order,
      pis,
      invoices,
      dispatches,
      afterSales: { returns, replacements, labels: afterSalesLabels() },
      hasUnmapped: order.items.some(i => !i.product),
      statuses: ORDER_STATUSES,
      ...viewHelpers(),
      query: req.query,
      user: req.session.user,
      activePage: 'orders',
      showBack: true
    });
  } catch (err) {
    console.error('orders.view error', err);
    res.status(500).send('Failed to load order');
  }
};

/* ===============================
   MANUAL ORDER FORM
   =============================== */

async function loadFormProducts(selectedIds = []) {
  const selected = new Set(selectedIds.filter(Boolean).map(String));
  const products = await Chair.find().select('modelName colors isActive').sort({ modelName: 1 }).lean();
  // Inactive products/colours stay available only when the order already uses them
  return products
    .filter(p => p.isActive !== false || selected.has(String(p._id)))
    .map(p => ({
      _id: String(p._id),
      name: p.modelName + (p.isActive === false ? ' (Inactive)' : ''),
      colors: (p.colors || []).map(c => ({
        _id: String(c._id),
        name: c.name + (c.isActive === false ? ' (Inactive)' : ''),
        isActive: c.isActive !== false,
        stock: Number(c.stock) || 0
      }))
    }));
}

function renderForm(res, req, { mode, order, products, error, hasDocuments = false }) {
  res.status(error ? 400 : 200).render('orders/form', {
    mode,
    order,
    products,
    error,
    hasDocuments,
    channels: ORDER_CHANNELS,
    statuses: ORDER_STATUSES,
    payments: PAYMENT_METHODS,
    states: INDIAN_STATES,
    fulfillmentOptions: FULFILLMENT_OPTIONS,
    toDateInput,
    ...viewHelpers(),
    user: req.session.user,
    activePage: 'orders',
    showBack: true
  });
}

const CUSTOMER_FIELDS = ['name', 'phone', 'email', 'line1', 'line2', 'city', 'state', 'pincode'];

/**
 * Reads and validates the order form. Returns { data, errors }; `data` is also used to
 * re-render the form with what the user typed when validation fails.
 */
async function parseOrderForm(body) {
  const errors = [];

  const channel = str(body.channel).toUpperCase();
  if (!ORDER_CHANNELS.includes(channel)) errors.push('Select the channel (Amazon, Flipkart or Shopify).');

  const externalOrderId = str(body.externalOrderId).slice(0, 100);
  if (!externalOrderId) errors.push('Enter the marketplace order ID.');

  const orderDate = parseIstDate(body.orderDate);
  if (!orderDate) errors.push('Enter a valid order date.');
  const dispatchBy = parseIstDate(body.dispatchBy);

  const status = ORDER_STATUSES.includes(str(body.status)) ? str(body.status) : 'NEW';
  const paymentMethod = PAYMENT_METHODS.includes(str(body.paymentMethod)) ? str(body.paymentMethod) : 'PREPAID';

  const rawCustomer = body.customer || {};
  const customer = { country: 'IN' };
  CUSTOMER_FIELDS.forEach(f => { customer[f] = str(rawCustomer[f]).slice(0, 300); });
  if (!customer.name) errors.push('Enter the customer name.');
  if (!customer.line1) errors.push('Enter the delivery address.');
  if (!customer.city) errors.push('Enter the city.');
  if (!customer.state) errors.push('Enter the state.');
  if (customer.pincode && !/^\d{6}$/.test(customer.pincode)) errors.push('Pincode must be 6 digits.');

  const rawItems = Array.isArray(body.items) ? body.items : Object.values(body.items || {});
  const lines = rawItems
    // Skip rows left completely blank
    .filter(i => i && (str(i.product) || str(i.sku) || str(i.title) || str(i.unitPrice)))
    .map(i => ({
      _id: mongoose.isValidObjectId(str(i.itemId)) ? str(i.itemId) : undefined,
      product: str(i.product),
      colorId: str(i.colorId),
      sku: str(i.sku).slice(0, 100),
      title: str(i.title).slice(0, 300),
      quantity: Number(str(i.quantity)),
      unitPrice: str(i.unitPrice) === '' ? NaN : Number(str(i.unitPrice)),
      shippingCharge: Number(str(i.shippingCharge) || 0)
    }));

  if (!lines.length) errors.push('Add at least one item.');

  const productIds = [...new Set(lines.map(i => i.product).filter(id => mongoose.isValidObjectId(id)))];
  const productDocs = await Chair.find({ _id: { $in: productIds } }).select('modelName colors').lean();
  const productMap = new Map(productDocs.map(p => [String(p._id), p]));

  const items = lines.map((line, idx) => {
    const n = idx + 1;
    const product = productMap.get(line.product);
    if (!product) errors.push(`Item ${n}: select a product.`);

    let colorId = null;
    if (product && (product.colors || []).length) {
      const color = product.colors.find(c => String(c._id) === line.colorId);
      // Stock is tracked per colour, so a colour is required whenever the product has colours
      if (!color) errors.push(`Item ${n}: select a colour for ${product.modelName}.`);
      else colorId = color._id;
    }

    if (!Number.isInteger(line.quantity) || line.quantity < 1) errors.push(`Item ${n}: quantity must be a whole number of 1 or more.`);
    if (!Number.isFinite(line.unitPrice) || line.unitPrice < 0) errors.push(`Item ${n}: enter a valid selling price.`);
    if (!Number.isFinite(line.shippingCharge) || line.shippingCharge < 0) errors.push(`Item ${n}: enter a valid shipping charge.`);

    const quantity = Number.isFinite(line.quantity) ? line.quantity : 0;
    const unitPrice = Number.isFinite(line.unitPrice) ? round2(line.unitPrice) : 0;
    const shippingCharge = Number.isFinite(line.shippingCharge) ? round2(line.shippingCharge) : 0;

    return {
      ...(line._id ? { _id: line._id } : {}),
      product: product ? product._id : (line.product || null),
      colorId: colorId || line.colorId || null,
      sku: line.sku,
      title: line.title,
      quantity,
      unitPrice,
      shippingCharge,
      itemTotal: round2(quantity * unitPrice)
    };
  });

  const orderTotal = round2(items.reduce((sum, i) => sum + i.itemTotal + i.shippingCharge, 0));

  return {
    errors,
    data: {
      channel,
      externalOrderId,
      orderDate,
      dispatchBy,
      status,
      paymentMethod,
      fulfillment: str(body.fulfillment).slice(0, 100),
      // Only Amazon/Flipkart orders carry the marketplace's invoice number
      marketplaceInvoiceNo: INTERNAL_CHANNELS.includes(channel) ? str(body.marketplaceInvoiceNo).slice(0, 50) : '',
      courier: str(body.courier).slice(0, 100),
      trackingId: str(body.trackingId).slice(0, 100),
      customer,
      items,
      orderTotal,
      notes: str(body.notes).slice(0, 2000)
    }
  };
}

const isDuplicateKey = (err) => err && err.code === 11000;

async function duplicateOrderMessage(channel, externalOrderId, excludeId) {
  const existing = await MarketplaceOrder.findOne({
    channel,
    externalOrderId,
    ...(excludeId ? { _id: { $ne: excludeId } } : {})
  }).select('_id').lean();
  return existing ? `${CHANNEL_LABELS[channel]} order ${externalOrderId} has already been added.` : null;
}

exports.newForm = async (req, res) => {
  try {
    const channel = ORDER_CHANNELS.includes(str(req.query.channel)) ? str(req.query.channel) : '';
    const order = { channel, orderDate: new Date(), status: 'NEW', paymentMethod: 'PREPAID', customer: {}, items: [{ quantity: 1 }] };
    renderForm(res, req, { mode: 'create', order, products: await loadFormProducts() });
  } catch (err) {
    console.error('orders.newForm error', err);
    res.status(500).send('Failed to load order form');
  }
};

exports.create = async (req, res) => {
  try {
    const { data, errors } = await parseOrderForm(req.body);
    if (!errors.length) {
      const duplicate = await duplicateOrderMessage(data.channel, data.externalOrderId);
      if (duplicate) errors.push(duplicate);
    }
    if (errors.length) {
      const products = await loadFormProducts(data.items.map(i => i.product));
      return renderForm(res, req, { mode: 'create', order: data, products, error: errors.join(' ') });
    }

    const userId = req.session.user?.id || null;
    const order = await MarketplaceOrder.create({ ...data, createdBy: userId, updatedBy: userId });
    res.redirect(`/orders/${order._id}?success=${encodeURIComponent('Order added')}`);
  } catch (err) {
    console.error('orders.create error', err);
    if (isDuplicateKey(err)) return res.redirect('/orders?error=' + encodeURIComponent('This order has already been added.'));
    res.status(500).send('Failed to save order');
  }
};

exports.editForm = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(404).send('Order not found');
    const order = await MarketplaceOrder.findById(req.params.orderId).lean();
    if (!order) return res.status(404).send('Order not found');

    const [products, docs] = await Promise.all([
      loadFormProducts(order.items.map(i => i.product)),
      ProformaInvoice.countDocuments({ order: order._id, status: 'ACTIVE' })
    ]);
    if (!order.items.length) order.items = [{ quantity: 1 }];
    renderForm(res, req, { mode: 'edit', order, products, hasDocuments: docs > 0 });
  } catch (err) {
    console.error('orders.editForm error', err);
    res.status(500).send('Failed to load order');
  }
};

exports.update = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(404).send('Order not found');
    const order = await MarketplaceOrder.findById(req.params.orderId);
    if (!order) return res.status(404).send('Order not found');

    const { data, errors } = await parseOrderForm(req.body);
    if (!errors.length) {
      const duplicate = await duplicateOrderMessage(data.channel, data.externalOrderId, order._id);
      if (duplicate) errors.push(duplicate);
    }
    if (errors.length) {
      const [products, docs] = await Promise.all([
        loadFormProducts(data.items.map(i => i.product)),
        ProformaInvoice.countDocuments({ order: order._id, status: 'ACTIVE' })
      ]);
      return renderForm(res, req, {
        mode: 'edit', order: { ...data, _id: order._id }, products, hasDocuments: docs > 0, error: errors.join(' ')
      });
    }

    order.set({ ...data, updatedBy: req.session.user?.id || null });
    await order.save();
    res.redirect(`/orders/${order._id}?success=${encodeURIComponent('Order updated')}`);
  } catch (err) {
    console.error('orders.update error', err);
    if (isDuplicateKey(err)) return res.redirect(`/orders/${req.params.orderId}?error=` + encodeURIComponent('Another order already uses this order ID.'));
    res.status(500).send('Failed to update order');
  }
};

exports.updateStatus = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(404).send('Order not found');
    const status = str(req.body.status);
    if (!ORDER_STATUSES.includes(status)) {
      return res.redirect(`/orders/${req.params.orderId}?error=${encodeURIComponent('Invalid status')}`);
    }
    const set = { status, updatedBy: req.session.user?.id || null };
    if (req.body.courier !== undefined) set.courier = str(req.body.courier).slice(0, 100);
    if (req.body.trackingId !== undefined) set.trackingId = str(req.body.trackingId).slice(0, 100);

    const result = await MarketplaceOrder.updateOne({ _id: req.params.orderId }, { $set: set });
    if (!result.matchedCount) return res.status(404).send('Order not found');
    res.redirect(`/orders/${req.params.orderId}?success=${encodeURIComponent(`Status updated to ${STATUS_LABELS[status]}`)}`);
  } catch (err) {
    console.error('orders.updateStatus error', err);
    res.status(500).send('Failed to update status');
  }
};

exports.remove = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(404).send('Order not found');
    const order = await MarketplaceOrder.findById(req.params.orderId).select('channel externalOrderId').lean();
    if (!order) return res.status(404).send('Order not found');

    const [pis, invoices, dispatches, afterSalesCount] = await Promise.all([
      ProformaInvoice.countDocuments({ order: order._id, status: 'ACTIVE' }),
      TaxInvoice.countDocuments({ order: order._id, status: 'ACTIVE' }),
      Dispatch.countDocuments({ orders: order._id, status: { $ne: 'CANCELLED' } }),
      Promise.all([
        SalesReturn.countDocuments({ order: order._id, status: { $ne: 'CANCELLED' } }),
        Replacement.countDocuments({ order: order._id, status: { $ne: 'CANCELLED' } })
      ]).then(([r, p]) => r + p)
    ]);
    if (pis || invoices) {
      return res.redirect(`/orders/${order._id}?error=${encodeURIComponent('Delete the PIs for this order before deleting the order.')}`);
    }
    if (dispatches) {
      return res.redirect(`/orders/${order._id}?error=${encodeURIComponent('Cancel the dispatches for this order before deleting the order.')}`);
    }
    if (afterSalesCount) {
      return res.redirect(`/orders/${order._id}?error=${encodeURIComponent('Cancel the returns and replacements for this order before deleting the order.')}`);
    }

    await MarketplaceOrder.deleteOne({ _id: order._id });
    res.redirect('/orders?success=' + encodeURIComponent(`${CHANNEL_LABELS[order.channel]} order ${order.externalOrderId} deleted`));
  } catch (err) {
    console.error('orders.remove error', err);
    res.status(500).send('Failed to delete order');
  }
};

exports.updateNotes = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(404).send('Order not found');
    await MarketplaceOrder.updateOne({ _id: req.params.orderId }, { $set: { notes: String(req.body.notes || '').slice(0, 2000) } });
    res.redirect(`/orders/${req.params.orderId}?success=${encodeURIComponent('Notes saved')}`);
  } catch (err) {
    console.error('orders.updateNotes error', err);
    res.status(500).send('Failed to save notes');
  }
};
