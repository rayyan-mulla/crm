const PurchaseOrder = require('../models/PurchaseOrder');
const Vendor = require('../models/Vendor');
const SparePart = require('../models/SparePart');
const Chair = require('../models/Chair');
const SparePartCategory = require('../models/SparePartCategory');
const mongoose = require('mongoose');
const imageToBase64 = require('../utils/imageToBase64');
const pdfGenerator = require('../utils/pdfGenerator');
const { istDateParts, formatExportDate, formatMoney, writeExcel, writeCsv, writePdf } = require('../utils/tableExport');

const roundTo = (value, decimals = 6) => {
  const factor = 10 ** decimals;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
};

/**
 * Automatically backfill poItemIndex on legacy receivedItems records
 * that were created before poItemIndex was introduced.
 */
function resolveLegacyReceivedItems(purchase) {
  if (!purchase || !Array.isArray(purchase.receivedItems) || !Array.isArray(purchase.items)) {
    return;
  }

  for (let rIdx = 0; rIdx < purchase.receivedItems.length; rIdx++) {
    const item = purchase.receivedItems[rIdx];
    if (
      item.poItemIndex === undefined ||
      item.poItemIndex === null ||
      Number.isNaN(Number(item.poItemIndex))
    ) {
      let matchIndex = purchase.items.findIndex(poItem => {
        if (poItem.itemType !== item.itemType) return false;
        if (item.itemType === 'sparePart') {
          const poSpare = (poItem.sparePart?._id || poItem.sparePart)?.toString();
          const recSpare = (item.sparePart?._id || item.sparePart)?.toString();
          return poSpare && recSpare && poSpare === recSpare;
        }
        if (item.itemType === 'chair') {
          const poChair = (poItem.chair?._id || poItem.chair)?.toString();
          const recChair = (item.chair?._id || item.chair)?.toString();
          const poColor = (poItem.chairColor?._id || poItem.chairColor)?.toString();
          const recColor = (item.chairColor?._id || item.chairColor)?.toString();
          return poChair && recChair && poChair === recChair && (!poColor || poColor === recColor);
        }
        return false;
      });

      if (matchIndex === -1 && rIdx < purchase.items.length) {
        matchIndex = rIdx;
      }

      if (matchIndex !== -1) {
        item.poItemIndex = matchIndex;
      }
    }
  }
}

async function generatePoNumber() {
  const now = new Date();

  const month = String(now.getMonth() + 1).padStart(2, '0');
  const year = now.getFullYear();

  const prefix = `PO-${month}-${year}-`;

  const lastPurchase = await PurchaseOrder.findOne({
    purchaseNumber: { $regex: `^${prefix}` }
  })
    .sort({ purchaseNumber: -1 }) // works due to zero padding
    .select('purchaseNumber')
    .lean();

  let nextSeq = 1;

  if (lastPurchase?.purchaseNumber) {
    const lastSeq = parseInt(
      lastPurchase.purchaseNumber.split('-').pop(),
      10
    );

    if (!isNaN(lastSeq)) {
      nextSeq = lastSeq + 1;
    }
  }

  return `${prefix}${String(nextSeq).padStart(3, '0')}`;
}

const PO_STATUSES = ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED', 'SHORT_CLOSED', 'CANCELLED'];
const PO_VALIDATION_STATUSES = {
  NOT_VALIDATED: 'Not Validated',
  PARTIALLY_VALIDATED: 'Partially Validated',
  FULLY_VALIDATED: 'Fully Validated'
};
const PO_ORDER_TYPES = {
  material: 'Materials only',
  service: 'Services only',
  mixed: 'Materials + Services'
};
const PO_SORT_OPTIONS = {
  newest: { label: 'Newest first', sort: { createdAt: -1 } },
  oldest: { label: 'Oldest first', sort: { createdAt: 1 } },
  date_desc: { label: 'PO date: latest', sort: { purchaseDate: -1, createdAt: -1 } },
  date_asc: { label: 'PO date: earliest', sort: { purchaseDate: 1, createdAt: 1 } },
  amount_desc: { label: 'Amount: high to low', sort: { totalAmount: -1, createdAt: -1 } },
  amount_asc: { label: 'Amount: low to high', sort: { totalAmount: 1, createdAt: -1 } }
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Day boundaries in IST, matching how dates are displayed
function parseIstDate(value, endOfDay = false) {
  const str = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
  const date = new Date(`${str}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+05:30`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseAmount(value) {
  const str = String(value ?? '').trim();
  if (str === '') return null;
  const num = Number(str);
  return Number.isFinite(num) ? num : null;
}

async function buildPurchaseOrderQuery(query = {}) {
  const pick = (key) => String((Array.isArray(query[key]) ? query[key][0] : query[key]) || '').trim();
  const conditions = [];
  const filterLines = [];

  const search = pick('search');
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    const vendorIds = await Vendor.find({ name: regex }).distinct('_id');
    conditions.push({
      $or: [
        { purchaseNumber: regex },
        { billNumber: regex },
        { 'receiptHistory.billNumber': regex },
        { vendor: { $in: vendorIds } }
      ]
    });
    filterLines.push(`Search: "${search}"`);
  }

  const vendor = pick('vendor');
  if (mongoose.isValidObjectId(vendor)) {
    conditions.push({ vendor: new mongoose.Types.ObjectId(vendor) });
    const vendorDoc = await Vendor.findById(vendor).select('name').lean();
    filterLines.push(`Vendor: ${vendorDoc?.name || 'Unknown'}`);
  }

  const from = parseIstDate(pick('fromDate'));
  const to = parseIstDate(pick('toDate'), true);
  if (from || to) {
    const range = {};
    if (from) range.$gte = from;
    if (to) range.$lte = to;
    conditions.push({ purchaseDate: range });
    if (from) filterLines.push(`From: ${formatExportDate(from)}`);
    if (to) filterLines.push(`To: ${formatExportDate(to)}`);
  }

  const minAmount = parseAmount(pick('minAmount'));
  const maxAmount = parseAmount(pick('maxAmount'));
  if (minAmount !== null || maxAmount !== null) {
    const range = {};
    if (minAmount !== null) range.$gte = minAmount;
    if (maxAmount !== null) range.$lte = maxAmount;
    conditions.push({ totalAmount: range });
    if (minAmount !== null) filterLines.push(`Min Amount: ${formatMoney(minAmount)}`);
    if (maxAmount !== null) filterLines.push(`Max Amount: ${formatMoney(maxAmount)}`);
  }

  const status = pick('status');
  if (PO_STATUSES.includes(status)) {
    conditions.push({ status });
    filterLines.push(`Status: ${status.replace(/_/g, ' ')}`);
  }

  const validationStatus = pick('validationStatus');
  if (PO_VALIDATION_STATUSES[validationStatus]) {
    // Older records may not have validationStatus set at all
    conditions.push(validationStatus === 'NOT_VALIDATED'
      ? { validationStatus: { $in: ['NOT_VALIDATED', null] } }
      : { validationStatus });
    filterLines.push(`Validation: ${PO_VALIDATION_STATUSES[validationStatus]}`);
  }

  const orderType = pick('orderType');
  if (orderType === 'material') {
    conditions.push({ 'items.0': { $exists: true } }, { 'items.itemType': { $ne: 'service' } });
  } else if (orderType === 'service') {
    conditions.push({ 'items.0': { $exists: true } }, { items: { $not: { $elemMatch: { itemType: { $ne: 'service' } } } } });
  } else if (orderType === 'mixed') {
    conditions.push({ 'items.itemType': 'service' }, { items: { $elemMatch: { itemType: { $ne: 'service' } } } });
  }
  if (PO_ORDER_TYPES[orderType]) filterLines.push(`Order Type: ${PO_ORDER_TYPES[orderType]}`);

  const sortKey = PO_SORT_OPTIONS[pick('sort')] ? pick('sort') : 'newest';

  return {
    filter: conditions.length ? { $and: conditions } : {},
    sort: PO_SORT_OPTIONS[sortKey].sort,
    filterLines
  };
}

function poOrderType(purchase) {
  const items = purchase.items || [];
  const hasService = items.some(i => i.itemType === 'service');
  const hasMaterial = items.some(i => i.itemType !== 'service');
  if (hasService && hasMaterial) return 'Materials + Services';
  return hasService ? 'Services only' : 'Materials only';
}

const PO_EXPORT_COLUMNS = [
  { header: '#', width: 5, type: 'index' },
  { header: 'PO Number', width: 17, value: p => p.purchaseNumber || '' },
  { header: 'PO Date', width: 12, type: 'date', value: p => p.purchaseDate },
  { header: 'Vendor', width: 26, value: p => p.vendor?.name || '' },
  { header: 'Order Type', width: 18, value: p => poOrderType(p) },
  { header: 'Items', width: 7, value: p => (p.items || []).length },
  { header: 'Status', width: 16, value: p => (p.status || '').replace(/_/g, ' ') },
  { header: 'Validation', width: 18, value: p => PO_VALIDATION_STATUSES[p.validationStatus || 'NOT_VALIDATED'] || '' },
  {
    header: 'Bill / Invoice No(s).',
    width: 24,
    value: p => [...new Set([...(p.receiptHistory || []).map(r => r.billNumber), p.billNumber].filter(Boolean))].join(', ')
  },
  { header: 'Created By', width: 16, value: p => p.createdBy?.fullName || '' },
  { header: 'Total (INR)', width: 15, type: 'number', total: true, value: p => p.totalAmount },
  { header: 'Received (INR)', width: 15, type: 'number', total: true, value: p => p.receivedAmount }
];

// EXPORT LIST (all rows matching the active filters)
exports.exportList = async (req, res) => {
  const format = String(req.params.format || '').toLowerCase();
  if (!['excel', 'csv', 'pdf'].includes(format)) {
    return res.status(400).send('Unsupported export format');
  }

  try {
    const { filter, sort, filterLines } = await buildPurchaseOrderQuery(req.query);

    const rows = await PurchaseOrder.find(filter)
      .populate('vendor', 'name')
      .populate('createdBy', 'fullName')
      .sort(sort)
      .lean();

    const today = istDateParts(new Date());
    const fileBase = `purchase-orders-${today.year}-${today.month}-${today.day}`;
    const args = { title: 'Purchase Orders', sheetName: 'Purchase Orders', columns: PO_EXPORT_COLUMNS, rows, filterLines };

    if (format === 'excel') return await writeExcel(res, { ...args, fileName: `${fileBase}.xlsx` });
    if (format === 'csv') return writeCsv(res, { ...args, fileName: `${fileBase}.csv` });
    return writePdf(res, { ...args, fileName: `${fileBase}.pdf` });
  } catch (err) {
    console.error('purchaseOrder.exportList error', err);
    if (!res.headersSent) res.status(500).send('Failed to export purchase orders');
  }
};

// LIST (with pagination like other modules)
exports.index = async (req, res) => {

  try {

    let page = Math.max(1, parseInt(req.query.page) || 1);
    let limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));

    const { filter, sort } = await buildPurchaseOrderQuery(req.query);

    const [total, vendors] = await Promise.all([
      PurchaseOrder.countDocuments(filter),
      Vendor.find({}).select('name isActive').sort({ name: 1 }).lean()
    ]);

    const purchases = await PurchaseOrder.find(filter)
      .populate('vendor')
      .populate('createdBy', 'fullName')
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    res.render('purchaseOrders/index', {
      purchases,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      vendors,
      filterOptions: {
        statuses: PO_STATUSES,
        validationStatuses: PO_VALIDATION_STATUSES,
        orderTypes: PO_ORDER_TYPES,
        sortOptions: Object.fromEntries(Object.entries(PO_SORT_OPTIONS).map(([k, v]) => [k, v.label]))
      },
      query: req.query,
      user: req.session.user,
      activePage: 'purchaseOrders'
    });

  } catch (err) {

    console.error('purchaseOrder.index error', err);
    res.status(500).send('Server Error');

  }

};

// NEW FORM
exports.newForm = async (req, res) => {

  try {

    const vendors = await Vendor.find({ isActive: true })
      .sort({ name: 1 })
      .lean();

    const spareParts = await SparePart.find({ isActive: true })
      .sort({ partName: 1 })
      .lean();

    const chairs = await Chair.find({ isActive: true })
      .sort({ modelName: 1 })
      .lean();

    const categories = await SparePartCategory
    .find({ isActive: true })
    .lean();

    res.render('purchaseOrders/form', {
      vendors,
      spareParts,
      chairs,
      categories,
      purchase: null,
      mode: 'create',
      user: req.session.user,
      activePage: 'purchaseOrders',
      showBack: true
    });

  } catch (err) {

    console.error('purchaseOrder.newForm error', err);
    res.status(500).send('Server Error');

  }

};

// CREATE PURCHASE ORDER
// Services-only POs skip material validation, so lock the vendor's payment terms when they are saved
async function buildServiceOnlyPaymentTerms(vendorId, purchaseDate, session) {
  const vendorDoc = await Vendor.findById(vendorId).select('paymentTermDays').session(session).lean();
  const paymentTermDays = Math.max(0, Math.floor(Number(vendorDoc?.paymentTermDays) || 0));
  const base = new Date(purchaseDate || Date.now());
  const baseTime = Number.isNaN(base.getTime()) ? Date.now() : base.getTime();
  return {
    paymentTermDays,
    paymentDueDate: new Date(baseTime + paymentTermDays * 24 * 60 * 60 * 1000)
  };
}

exports.create = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const {
      vendor,
      purchaseDate,
      deliverySchedule,
      deliveryAt,
      status,
      notes,
      items
    } = req.body;

    let formattedItems = [];
    let totalAmount = 0;

    for (const item of items || []) {
      // 1. Determine item identifier and type from separate form fields
      const itemType = item.itemType === 'chair' ? 'chair' : (item.itemType === 'service' ? 'service' : 'sparePart');
      const itemId = item.itemType === 'chair'
        ? (item.chair || item.itemId)
        : (item.itemType === 'service' ? (item.serviceName || 'Seat Making') : (item.sparePart || item.itemId));

      // Skip invalid/empty entries
      if (!itemId) continue;

      const quantity = Number(item.quantity) || 0;
      const basePrice = Number(item.basePrice) || 0;
      const unitCost = Number(item.unitCost) || 0;
      const gstApplicable = item.gstApplicable === 'true' || item.gstApplicable === true;

      let gstPercentage = 0;

      if (gstApplicable) {
        if (itemType === 'sparePart') {
          const sparePart = await SparePart.findById(itemId).lean();

          if (!sparePart) {
            throw new Error('Spare part not found');
          }

          gstPercentage =
            sparePart.gstPercentage !== undefined &&
            sparePart.gstPercentage !== null
              ? Number(sparePart.gstPercentage)
              : 18;
        } else if (itemType === 'chair') {
          gstPercentage = 18;
        } else if (itemType === 'service') {
          gstPercentage =
            item.gstPercentage !== undefined &&
            item.gstPercentage !== null &&
            item.gstPercentage !== ''
              ? Math.max(0, Number(item.gstPercentage))
              : 18;
        }
      }

      const finalRate = gstApplicable
        ? unitCost + (unitCost * gstPercentage / 100)
        : unitCost;

      const totalCost = quantity * finalRate;

      totalAmount += totalCost;

      let itemData = {
        itemType,
        quantity,
        basePrice,
        unitCost,
        gstApplicable,
        gstPercentage,
        finalRate,
        totalCost
      };

      if (itemType === 'sparePart') {
        itemData.sparePart = itemId;
      } else if (itemType === 'chair') {
        itemData.chair = itemId;
        if (item.chairColor || item.colorId) {
          itemData.chairColor = item.chairColor || item.colorId;
        }
      } else if (itemType === 'service') {
        itemData.serviceName = item.serviceName || 'Seat Making';
      }

      formattedItems.push(itemData);
    }

    const serviceTotal = formattedItems
      .filter(i => i.itemType === 'service')
      .reduce((sum, i) => roundTo(sum + i.totalCost), 0);

    const hasPhysicalItems = formattedItems.some(i => i.itemType !== 'service');
    const poStatus = !hasPhysicalItems && formattedItems.length > 0
      ? 'RECEIVED'
      : (status || 'ORDERED');

    const poValidationStatus = !hasPhysicalItems && formattedItems.length > 0
      ? 'FULLY_VALIDATED'
      : 'NOT_VALIDATED';

    if (serviceTotal > 0 && poStatus !== 'DRAFT' && poStatus !== 'CANCELLED') {
      const vendorDoc = await Vendor.findById(vendor).session(session);
      if (vendorDoc) {
        vendorDoc.balance = roundTo(Number(vendorDoc.balance || 0) + serviceTotal);
        await vendorDoc.save({ session });
      }
    }

    const serviceOnlyTerms = poStatus === 'RECEIVED' && !hasPhysicalItems
      ? await buildServiceOnlyPaymentTerms(vendor, purchaseDate, session)
      : {};

    const purchaseNumber = await generatePoNumber();

    const purchase = await PurchaseOrder.create([{
      purchaseNumber,
      vendor,
      purchaseDate,
      deliverySchedule,
      deliveryAt,
      status: poStatus,
      notes,
      items: formattedItems,
      receivedItems: [],
      totalAmount,
      receivedAmount: serviceTotal,
      validationStatus: poValidationStatus,
      ...serviceOnlyTerms,
      createdBy: req.session.user.id
    }], { session });

    await session.commitTransaction();
    session.endSession();

    res.redirect('/purchasing/purchase-orders');

  } catch (err) {
    await session.abortTransaction();
    session.endSession();

    console.error(err);
    res.redirect('/purchasing/purchase-orders/new');
  }
};

exports.downloadPdf = async (req, res) => {
  try {
    const purchase = await PurchaseOrder.findById(req.params.id)
      .populate('vendor')
      .populate({
        path: 'items.sparePart',
        populate: {
          path: 'category'
        }
      })
      .populate('items.chair')
      .populate('createdBy', 'fullName')
      .lean();

    if (!purchase) {
      return res.status(404).send('Purchase Order not found');
    }

    const logoBase64 = imageToBase64('images/logo.png');
    const signBase64 = imageToBase64('images/sign.png');
    const qrBase64 = imageToBase64('images/qr.jpeg')

    await pdfGenerator.generatePdf({
      res,
      template: 'pdf',
      templateData: {
        purchase,
        logoBase64,
        signBase64,
        qrBase64,
        documentType: 'PURCHASE_ORDER'
      },
      filename: `${purchase.purchaseNumber}.pdf`,
      headerTitle: 'PURCHASE ORDER'
    });

  } catch (err) {
    console.error('PURCHASE ORDER PDF ERROR:', err);
    res.status(500).send(err.message);
  }
};

// VIEW PURCHASE ORDER
exports.view = async (req, res) => {

  try {

    const purchase = await PurchaseOrder.findById(req.params.id)
      .populate('vendor')
      .populate({
        path: 'items.sparePart',
        populate: { path: 'category' }
      })
      .populate({
        path: 'receivedItems.sparePart',
        populate: { path: 'category' }
      })
      .populate('receivedItems.chair')
      .populate('items.chair')
      .populate({
        path: 'receiptHistory.items.sparePart',
        populate: { path: 'category' }
      })
      .populate('receiptHistory.items.chair')
      .populate('receiptHistory.receivedBy', 'fullName')
      .populate('shortClosedBy', 'fullName')
      .populate('createdBy', 'fullName')
      .populate('updatedBy', 'fullName')
      .lean();

    if (!purchase) {
      return res.redirect('/purchasing/purchase-orders');
    }

    resolveLegacyReceivedItems(purchase);

    res.render('purchaseOrders/view', {
      purchase,
      user: req.session.user,
      activePage: 'purchaseOrders',
      showBack: true
    });

  } catch (err) {

    console.error(err);
    res.redirect('/purchasing/purchase-orders');

  }

};

exports.editForm = async (req, res) => {
  try {
    const purchase = await PurchaseOrder.findById(req.params.id).lean();

    if (!purchase) {
      return res.redirect('/purchasing/purchase-orders');
    }

    const vendors = await Vendor.find({ isActive: true }).lean();
    const spareParts = await SparePart.find({ isActive: true }).lean();
    const chairs = await Chair.find({ isActive: true }).populate('colors').lean();
    const categories = await SparePartCategory.find({ isActive: true }).lean();

    res.render('purchaseOrders/form', {
      purchase,
      vendors,
      spareParts,
      chairs,
      categories,
      mode: 'edit',
      user: req.session.user,
      activePage: 'purchaseOrders',
      showBack: true
    });

  } catch (err) {
    console.error(err);
    res.redirect('/purchasing/purchase-orders');
  }
};

exports.update = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const {
      vendor,
      purchaseDate,
      deliverySchedule,
      deliveryAt,
      status,
      notes,
      items
    } = req.body;

    const existingPurchase = await PurchaseOrder.findById(req.params.id).session(session);

    if (!existingPurchase) {
      await session.abortTransaction();
      session.endSession();
      return res.redirect('/purchasing/purchase-orders');
    }

    // Prevent updates only if explicitly already validated
    if (existingPurchase.validationStatus === 'VALIDATED') {
      await PurchaseOrder.findByIdAndUpdate(
        req.params.id,
        {
          status: req.body.status,
          notes: req.body.notes,
          updatedBy: req.session.user.id
        },
        { session, runValidators: true }
      );

      await session.commitTransaction();
      session.endSession();
      return res.redirect('/purchasing/purchase-orders');
    }

    const oldServiceTotal = (existingPurchase.items || [])
      .filter(i => i.itemType === 'service')
      .reduce((sum, i) => roundTo(sum + (i.totalCost || 0)), 0);
    const oldVendorId = (existingPurchase.vendor?._id || existingPurchase.vendor).toString();
    const oldStatus = existingPurchase.status;

    let formattedItems = [];
    let totalAmount = 0;

    for (const item of items || []) {
      // Handle actual form field structure sent by HTML form
      const itemType = item.itemType === 'chair' ? 'chair' : (item.itemType === 'service' ? 'service' : 'sparePart');
      const itemId = item.itemType === 'chair'
        ? (item.chair || item.itemId)
        : (item.itemType === 'service' ? (item.serviceName || 'Seat Making') : (item.sparePart || item.itemId));

      if (!itemId) continue;

      const quantity = Number(item.quantity) || 0;
      const basePrice = Number(item.basePrice) || 0;
      const unitCost = Number(item.unitCost) || 0;
      const gstApplicable = item.gstApplicable === 'true' || item.gstApplicable === true;

      let gstPercentage = 0;

      if (gstApplicable) {
        if (itemType === 'sparePart') {
          const sparePart = await SparePart.findById(itemId).lean();

          if (!sparePart) {
            throw new Error('Spare part not found');
          }

          gstPercentage =
            sparePart.gstPercentage !== undefined &&
            sparePart.gstPercentage !== null
              ? Number(sparePart.gstPercentage)
              : 18;
        } else if (itemType === 'chair') {
          gstPercentage = 18;
        } else if (itemType === 'service') {
          gstPercentage =
            item.gstPercentage !== undefined &&
            item.gstPercentage !== null &&
            item.gstPercentage !== ''
              ? Math.max(0, Number(item.gstPercentage))
              : 18;
        }
      }

      const finalRate = gstApplicable
        ? unitCost + (unitCost * gstPercentage / 100)
        : unitCost;

      const totalCost = quantity * finalRate;

      totalAmount += totalCost;

      let itemData = {
        itemType,
        quantity,
        basePrice,
        unitCost,
        gstApplicable,
        gstPercentage,
        finalRate,
        totalCost
      };

      if (itemType === 'sparePart') {
        itemData.sparePart = itemId;
      } else if (itemType === 'chair') {
        itemData.chair = itemId;
        if (item.chairColor || item.colorId || item.color) {
          itemData.chairColor = item.chairColor || item.colorId || item.color;
        }
      } else if (itemType === 'service') {
        itemData.serviceName = item.serviceName || 'Seat Making';
      }

      formattedItems.push(itemData);
    }

    const newServiceTotal = formattedItems
      .filter(i => i.itemType === 'service')
      .reduce((sum, i) => roundTo(sum + i.totalCost), 0);
    const newVendorId = (vendor?._id || vendor).toString();
    const newStatus = status || existingPurchase.status;

    const oldActive = oldStatus !== 'DRAFT' && oldStatus !== 'CANCELLED';
    const newActive = newStatus !== 'DRAFT' && newStatus !== 'CANCELLED';

    if (oldVendorId === newVendorId) {
      const delta = (newActive ? newServiceTotal : 0) - (oldActive ? oldServiceTotal : 0);
      if (delta !== 0) {
        await Vendor.findByIdAndUpdate(
          newVendorId,
          { $inc: { balance: delta } },
          { session }
        );
      }
    } else {
      if (oldActive && oldServiceTotal > 0) {
        await Vendor.findByIdAndUpdate(
          oldVendorId,
          { $inc: { balance: -oldServiceTotal } },
          { session }
        );
      }
      if (newActive && newServiceTotal > 0) {
        await Vendor.findByIdAndUpdate(
          newVendorId,
          { $inc: { balance: newServiceTotal } },
          { session }
        );
      }
    }

    const serviceDifference = (newActive ? newServiceTotal : 0) - (oldActive ? oldServiceTotal : 0);
    const updatedReceivedAmount = Math.max(0, roundTo(Number(existingPurchase.receivedAmount || 0) + serviceDifference));

    const hasPhysicalItems = formattedItems.some(i => i.itemType !== 'service');
    let finalStatus = newStatus;
    let finalValidationStatus = existingPurchase.validationStatus;

    const isServiceOnly = !hasPhysicalItems && formattedItems.length > 0;
    if (isServiceOnly) {
      finalStatus = 'RECEIVED';
      finalValidationStatus = 'FULLY_VALIDATED';
    }

    // Keep locked terms unless the vendor or PO date changed; mixed POs take terms from receipts instead
    const purchaseDateChanged = (purchaseDate ? new Date(purchaseDate).getTime() : null) !==
      (existingPurchase.purchaseDate ? new Date(existingPurchase.purchaseDate).getTime() : null);
    let paymentTermsUpdate = {};
    if (isServiceOnly) {
      if (!existingPurchase.paymentDueDate || oldVendorId !== newVendorId || purchaseDateChanged) {
        paymentTermsUpdate = await buildServiceOnlyPaymentTerms(newVendorId, purchaseDate, session);
      }
    } else if (existingPurchase.paymentDueDate) {
      paymentTermsUpdate = { $unset: { paymentTermDays: 1, paymentDueDate: 1 } };
    }

    const updatedPurchase = await PurchaseOrder.findByIdAndUpdate(
      req.params.id,
      {
        vendor,
        purchaseDate,
        deliverySchedule,
        deliveryAt,
        status: finalStatus,
        validationStatus: finalValidationStatus,
        receivedAmount: updatedReceivedAmount,
        notes,
        items: formattedItems,
        totalAmount,
        ...paymentTermsUpdate,
        updatedBy: req.session.user.id
      },
      { new: true, session, runValidators: true }
    );

    await session.commitTransaction();
    session.endSession();

    res.redirect(`/purchasing/purchase-orders`);

  } catch (err) {
    await session.abortTransaction();
    session.endSession();

    console.error('Update Purchase Order Error:', err);
    res.redirect(`/purchasing/purchase-orders/${req.params.id}/edit`);
  }
};

exports.delete = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const purchase = await PurchaseOrder.findById(req.params.id).session(session);

    if (!purchase) {
      await session.abortTransaction();
      session.endSession();
      return res.redirect('/purchasing/purchase-orders');
    }

    const hasReceivedPhysical = (purchase.receivedItems || []).some(
      item => Number(item.receivedQuantity || 0) > 0
    );

    if (purchase.status === 'RECEIVED' && hasReceivedPhysical) {
      await session.abortTransaction();
      session.endSession();
      return res.redirect(`/purchasing/purchase-orders/${purchase._id}`);
    }

    const serviceTotal = (purchase.items || [])
      .filter(i => i.itemType === 'service')
      .reduce((sum, i) => roundTo(sum + (i.totalCost || 0)), 0);

    if (serviceTotal > 0 && purchase.status !== 'DRAFT' && purchase.status !== 'CANCELLED') {
      await Vendor.findByIdAndUpdate(
        purchase.vendor,
        { $inc: { balance: -serviceTotal } },
        { session }
      );
    }

    await PurchaseOrder.findByIdAndDelete(req.params.id, { session });

    await session.commitTransaction();
    session.endSession();

    res.redirect('/purchasing/purchase-orders');

  } catch (err) {
    await session.abortTransaction();
    session.endSession();

    console.error(err);
    res.redirect('/purchasing/purchase-orders');
  }
};

exports.validateForm = async (req, res) => {
  const isAjax = req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest' || req.headers.accept?.includes('json');

  try {
    const purchase = await PurchaseOrder.findById(req.params.id)
      .populate('vendor')
      .populate('items.sparePart')
      .populate('items.chair')
      .lean();

    /* =====================================================
       VALIDATION CHECKS
    ===================================================== */
    if (!purchase) {
      throw new Error('Purchase Order not found');
    }

    if (
      purchase.status !== 'ORDERED' &&
      purchase.status !== 'PARTIALLY_RECEIVED'
    ) {
      throw new Error(`Purchase Order cannot be validated because its status is ${purchase.status}`);
    }

    const hasPhysicalItems = (purchase.items || []).some(item => item.itemType !== 'service');
    if (!hasPhysicalItems) {
      throw new Error('This purchase order contains only services and does not require validation.');
    }

    /* =====================================================
       BUILD VALIDATION ITEMS DATA
    ===================================================== */
    resolveLegacyReceivedItems(purchase);

    const receivedMap = new Map();
    for (const receivedItem of purchase.receivedItems || []) {
      const poItemIndex = Number(receivedItem.poItemIndex);
      if (!Number.isNaN(poItemIndex)) {
        receivedMap.set(poItemIndex, Number(receivedItem.receivedQuantity || 0));
      }
    }

    const validationItems = [];
    (purchase.items || []).forEach((item, index) => {
      if (item.itemType === 'service') return;

      const orderedQuantity = Number(item.quantity || 0);
      const previouslyReceived = Number(receivedMap.get(index) || 0);
      const remainingQuantity = roundTo(
        Math.max(0, orderedQuantity - previouslyReceived)
      );

      let itemId = item.itemType === 'sparePart' 
        ? (item.sparePart?._id || item.sparePart || '') 
        : (item.chair?._id || item.chair || '');

      const colorId = item.chairColor?._id || item.chairColor || '';
      let colorName = '';

      if (item.itemType === 'chair') {
        if (item.chairColor && typeof item.chairColor === 'object' && item.chairColor.name) {
          colorName = item.chairColor.name;
        } else if (item.chair && Array.isArray(item.chair.colors)) {
          const matchedColor = item.chair.colors.find(c => String(c._id) === String(colorId));
          if (matchedColor) colorName = matchedColor.name || '';
        }
      }

      let itemName = '-';
      if (item.itemType === 'chair') {
        itemName = item.chair?.modelName || item.chair?.name || '-';
      } else if (item.itemType === 'sparePart') {
        itemName = item.sparePart?.partName || item.sparePart?.name || '-';
      }

      validationItems.push({
        poItemIndex: index,
        itemType: item.itemType,
        itemId: String(itemId || ''),
        colorId: String(colorId || ''),
        itemName,
        colorName,
        orderedQuantity,
        previouslyReceived,
        remainingQuantity,
        chair: item.chair,
        chairColor: item.chairColor,
        sparePart: item.sparePart,
        unitCost: Number(item.unitCost || 0),
        finalRate: Number(item.finalRate || 0)
      });
    });

    /* =====================================================
       FETCH CATALOG DATA & RENDER
    ===================================================== */
    const spareParts = await SparePart.find({ isActive: true })
      .populate('category')
      .sort({ partName: 1 })
      .lean();

    const chairs = await Chair.find({ isActive: true })
      .sort({ modelName: 1 })
      .lean();

    // Safely resolve active user session
    const currentUser = req.session?.user || req.user;

    // AJAX Call -> Return JSON payload
    if (isAjax) {
      return res.json({
        success: true,
        purchase,
        validationItems,
        spareParts,
        chairs
      });
    }

    // Standard Browser Load -> Render View
    res.render('purchaseOrders/validate', {
      purchase,
      validationItems,
      spareParts,
      chairs,
      user: currentUser,
      activePage: 'purchaseOrders',
      showBack: true,
      error: null
    });

  } catch (err) {
    console.error('purchaseOrder.validateForm error:', err);

    if (isAjax) {
      return res.status(400).json({
        success: false,
        message: err.message || 'Error loading validation form.'
      });
    }

    res.redirect('/purchasing/purchase-orders?error=' + encodeURIComponent(err.message || 'Server error loading validation form.'));
  }
};


/**
 * POST
 * /purchasing/purchase-orders/:id/validate
 *
 * Receives one physical delivery.
 *
 * IMPORTANT:
 * receivedQuantity in the request means:
 *
 * "How much arrived in THIS delivery?"
 *
 * It does NOT mean cumulative quantity.
 */
exports.validate = async (req, res) => {
  try {
    const purchase = await PurchaseOrder.findById(req.params.id)
      .populate('vendor')
      .populate('items.sparePart')
      .populate('items.chair');

    if (!purchase) {
      return res.status(404).json({
        success: false,
        message: 'Purchase Order not found.'
      });
    }

    /**
     * Receiving is allowed only while ORDERED or PARTIALLY_RECEIVED.
     */
    if (
      purchase.status !== 'ORDERED' &&
      purchase.status !== 'PARTIALLY_RECEIVED'
    ) {
      return res.status(400).json({
        success: false,
        message: `Purchase Order cannot be received because its status is ${purchase.status}.`
      });
    }

    let submittedItems = req.body.items || [];

    if (!Array.isArray(submittedItems)) {
      submittedItems = Object.values(submittedItems);
    }

    if (!submittedItems.length) {
      return res.status(400).json({
        success: false,
        message: 'No receiving items were submitted.'
      });
    }

    /**
     * Prevent duplicate PO item indexes.
     */
    const indexes = submittedItems.map(item =>
      Number(item.poItemIndex)
    );

    if (new Set(indexes).size !== indexes.length) {
      return res.status(400).json({
        success: false,
        message: 'Duplicate purchase items were submitted.'
      });
    }

    /**
     * Build current cumulative receiving map.
     */
    resolveLegacyReceivedItems(purchase);

    const receivedMap = new Map();

    for (const receivedItem of purchase.receivedItems || []) {
      receivedMap.set(
        Number(receivedItem.poItemIndex),
        Number(receivedItem.receivedQuantity || 0)
      );
    }

    const receiptItems = [];

    let currentDeliveryAmount = 0;

    /**
     * Validate every submitted item.
     */
    for (const submitted of submittedItems) {
      const poItemIndex = Number(submitted.poItemIndex);

      if (
        !Number.isInteger(poItemIndex) ||
        poItemIndex < 0 ||
        poItemIndex >= purchase.items.length
      ) {
        return res.status(400).json({
          success: false,
          message: 'Invalid purchase item.'
        });
      }

      const purchaseItem = purchase.items[poItemIndex];

      if (purchaseItem.itemType === 'service') {
        return res.status(400).json({
          success: false,
          message: 'Services cannot be received via material validation.'
        });
      }

      const orderedQuantity = Number(purchaseItem.quantity || 0);
      const previouslyReceived = Number(
        receivedMap.get(poItemIndex) || 0
      );

      /**
       * This is the quantity received TODAY.
       */
      const receivedNow = roundTo(
        Number(submitted.receivedQuantity || 0)
      );

      if (
        !Number.isFinite(receivedNow) ||
        receivedNow < 0
      ) {
        return res.status(400).json({
          success: false,
          message: `Invalid receiving quantity for item ${poItemIndex + 1}.`
        });
      }

      const remainingBefore = roundTo(
        Math.max(0, orderedQuantity - previouslyReceived)
      );

      /**
       * Do not allow over-receiving.
       */
      if (receivedNow > remainingBefore) {
        return res.status(400).json({
          success: false,
          message:
            `Item ${poItemIndex + 1}: ` +
            `only ${remainingBefore} remaining, ` +
            `but ${receivedNow} was entered.`
        });
      }

      /**
       * Ignore rows where nothing was received.
       */
      if (receivedNow === 0) {
        continue;
      }

      const totalReceived = roundTo(
        previouslyReceived + receivedNow
      );

      const remainingAfter = roundTo(
        Math.max(0, orderedQuantity - totalReceived)
      );

      const unitCost = roundTo(
        Number(purchaseItem.unitCost || 0)
      );

      const currentItemCost = roundTo(
        receivedNow * unitCost
      );

      currentDeliveryAmount = roundTo(
        currentDeliveryAmount + currentItemCost
      );

      /**
       * Determine item identity.
       */
      const itemId =
        purchaseItem.itemType === 'sparePart'
          ? purchaseItem.sparePart?._id || purchaseItem.sparePart
          : purchaseItem.chair?._id || purchaseItem.chair;

      const colorId =
        purchaseItem.chairColor?._id ||
        purchaseItem.chairColor ||
        null;

      /**
       * Match status for this delivery.
       *
       * At this point material comes from
       * the PO itself, so material is matched.
       */
      let matchStatus = 'MATCHED';

      if (receivedNow !== remainingBefore) {
        matchStatus = 'QUANTITY_MISMATCH';
      }

      receiptItems.push({
        poItemIndex,
        itemType: purchaseItem.itemType,
        sparePart:
          purchaseItem.itemType === 'sparePart'
            ? itemId
            : undefined,
        chair:
          purchaseItem.itemType === 'chair'
            ? itemId
            : undefined,
        chairColor: colorId || undefined,
        orderedQuantity,
        previouslyReceived,
        receivedQuantity: receivedNow,
        totalReceived,
        remainingQuantity: remainingAfter,
        unitCost,
        totalCost: currentItemCost
      });

      /**
       * Update cumulative received quantity.
       */
      receivedMap.set(
        poItemIndex,
        totalReceived
      );
    }

    if (!receiptItems.length) {
      return res.status(400).json({
        success: false,
        message: 'Please enter at least one quantity greater than zero.'
      });
    }

    /**
     * ---------------------------------------------------------
     * UPDATE STOCK
     * ---------------------------------------------------------
     *
     * IMPORTANT:
     * Only add the CURRENT DELIVERY quantity.
     *
     * Do NOT add cumulative received quantity.
     */
    for (const receiptItem of receiptItems) {
      const quantity = Number(receiptItem.receivedQuantity);

      if (receiptItem.itemType === 'sparePart') {
        const sparePart = await SparePart.findById(
          receiptItem.sparePart
        );

        if (!sparePart) {
          return res.status(400).json({
            success: false,
            message: `Spare part not found for item ${receiptItem.poItemIndex + 1}.`
          });
        }

        sparePart.stock =
          Number(sparePart.stock || 0) + quantity;

        await sparePart.save();
      }

      if (receiptItem.itemType === 'chair') {
        const chair = await Chair.findById(
          receiptItem.chair
        );

        if (!chair) {
          return res.status(400).json({
            success: false,
            message: `Chair not found for item ${receiptItem.poItemIndex + 1}.`
          });
        }

        /**
         * IMPORTANT:
         * Keep your existing chair/color stock
         * update logic here if your Chair model
         * stores stock differently.
         *
         * This assumes chair.stock exists.
         */
        chair.stock =
          Number(chair.stock || 0) + quantity;

        await chair.save();
      }
    }

    /**
     * ---------------------------------------------------------
     * UPDATE VENDOR BALANCE
     * ---------------------------------------------------------
     *
     * Only current delivery amount is added.
     *
     * If your existing Vendor model uses another
     * balance field, keep that existing field here.
     */
    if (currentDeliveryAmount > 0) {
      const vendor = await Vendor.findById(
        purchase.vendor._id || purchase.vendor
      );

      if (vendor) {
        vendor.balance = roundTo(
          Number(vendor.balance || 0) + currentDeliveryAmount
        );

        await vendor.save();
      }
    }

    /**
     * ---------------------------------------------------------
     * UPDATE CUMULATIVE RECEIVED ITEMS
     * ---------------------------------------------------------
     */
    for (const receiptItem of receiptItems) {
      const existingIndex =
        purchase.receivedItems.findIndex(
          item =>
            Number(item.poItemIndex) ===
            Number(receiptItem.poItemIndex)
        );

      const purchaseItem =
        purchase.items[receiptItem.poItemIndex];

      const cumulativeReceived =
        Number(receiptItem.totalReceived);

      const orderedQuantity =
        Number(receiptItem.orderedQuantity);

      const difference =
        orderedQuantity - cumulativeReceived;

      let matchStatus = 'MATCHED';

      if (cumulativeReceived < orderedQuantity) {
        matchStatus = 'QUANTITY_MISMATCH';
      }

      const cumulativeTotalCost = roundTo(
        cumulativeReceived * Number(purchaseItem.unitCost || 0)
      );

      const cumulativeItem = {
        poItemIndex: receiptItem.poItemIndex,
        itemType: receiptItem.itemType,
        sparePart: receiptItem.sparePart,
        chair: receiptItem.chair,
        chairColor: receiptItem.chairColor,
        orderedQuantity,
        receivedQuantity: cumulativeReceived,
        difference,
        unitCost: Number(purchaseItem.unitCost || 0),
        totalCost: cumulativeTotalCost,
        matchStatus
      };

      if (existingIndex === -1) {
        purchase.receivedItems.push(cumulativeItem);
      } else {
        purchase.receivedItems[existingIndex] = cumulativeItem;
      }
    }

    /**
     * ---------------------------------------------------------
     * CREATE RECEIPT HISTORY ENTRY
     * ---------------------------------------------------------
     */
    const billNumber = (req.body.billNumber || '').trim();
    const receivedAt = new Date();
    const paymentTermDays = Math.max(0, Math.floor(Number(purchase.vendor?.paymentTermDays) || 0));

    purchase.receiptHistory.push({
      receivedAt,
      receivedBy: req.session.user.id,
      items: receiptItems,
      receivedAmount: currentDeliveryAmount,
      billNumber,
      paymentTermDays,
      dueDate: new Date(receivedAt.getTime() + paymentTermDays * 24 * 60 * 60 * 1000),
      notes: req.body.validationNotes || ''
    });

    if (billNumber) {
      purchase.billNumber = billNumber;
    }

    /**
     * Cumulative received amount.
     */
    purchase.receivedAmount = roundTo(
      Number(purchase.receivedAmount || 0) + currentDeliveryAmount
    );

    purchase.validationNotes = req.body.validationNotes || '';
    purchase.receivedAt = new Date();
    purchase.receivedBy = req.session.user.id;

    /**
     * ---------------------------------------------------------
     * DETERMINE WHETHER EVERYTHING IS RECEIVED
     * ---------------------------------------------------------
     */
    let fullyReceived = true;

    for (let index = 0; index < purchase.items.length; index++) {
      if (purchase.items[index].itemType === 'service') continue;

      const orderedQuantity = Number(
        purchase.items[index].quantity || 0
      );

      const receivedQuantity = Number(
        receivedMap.get(index) || 0
      );

      if (receivedQuantity < orderedQuantity) {
        fullyReceived = false;
        break;
      }
    }

    if (fullyReceived) {
      purchase.status = 'RECEIVED';
      purchase.validationStatus = 'FULLY_VALIDATED';
      purchase.receivedAt = new Date();
      purchase.receivedBy = req.session.user.id;
    } else {
      /**
       * Still waiting for another delivery.
       */
      purchase.status = 'PARTIALLY_RECEIVED';
      purchase.validationStatus = 'PARTIALLY_VALIDATED';
    }

    purchase.updatedBy = req.session.user.id;

    await purchase.save();

    /**
     * ---------------------------------------------------------
     * REDIRECTION
     * ---------------------------------------------------------
     *
     * Fully received:
     *     → Purchase Order View
     *
     * Partial:
     *     → Receiving page again
     */
    const redirectUrl = fullyReceived
      ? `/purchasing/purchase-orders/${purchase._id}`
      : `/purchasing/purchase-orders/${purchase._id}/validate`;

    return res.status(200).json({
      success: true,
      fullyReceived,
      message: fullyReceived
        ? 'Purchase Order fully received.'
        : 'Partial receipt recorded successfully.',
      redirectUrl
    });
  } catch (error) {
    console.error('Error validating purchase order:', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to receive purchase order.'
    });
  }
};


/**
 * POST
 * /purchasing/purchase-orders/:id/short-close
 */
exports.shortClose = async (req, res) => {
  try {
    const purchase = await PurchaseOrder.findById(req.params.id);

    if (!purchase) {
      return res.status(404).json({
        success: false,
        message: 'Purchase Order not found.'
      });
    }

    if (
      purchase.status !== 'ORDERED' &&
      purchase.status !== 'PARTIALLY_RECEIVED'
    ) {
      return res.status(400).json({
        success: false,
        message: `Purchase Order cannot be short closed because its status is ${purchase.status}.`
      });
    }

    const reason = String(req.body.reason || '').trim();

    if (!reason) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a reason for short closing the purchase order.'
      });
    }

    /**
     * Make sure there really is something remaining.
     */
    resolveLegacyReceivedItems(purchase);

    let remainingQuantity = 0;

    for (let index = 0; index < purchase.items.length; index++) {
      if (purchase.items[index].itemType === 'service') continue;

      const ordered = Number(
        purchase.items[index].quantity || 0
      );

      const receivedItem = purchase.receivedItems.find(
        item => Number(item.poItemIndex) === index
      );

      const received = Number(
        receivedItem?.receivedQuantity || 0
      );

      remainingQuantity += Math.max(0, ordered - received);
    }

    if (remainingQuantity <= 0) {
      return res.status(400).json({
        success: false,
        message: 'This purchase order is already fully received.'
      });
    }

    purchase.status = 'SHORT_CLOSED';
    purchase.shortClosedAt = new Date();
    purchase.shortClosedBy = req.session.user.id;
    purchase.shortCloseReason = reason;
    purchase.updatedBy = req.session.user.id;

    await purchase.save();

    return res.status(200).json({
      success: true,
      message: 'Purchase Order short closed successfully.',
      redirectUrl: `/purchasing/purchase-orders/${purchase._id}`
    });
  } catch (error) {
    console.error('Error short closing purchase order:', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to short close purchase order.'
    });
  }
};