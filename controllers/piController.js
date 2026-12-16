const ProformaInvoice = require('../models/ProformaInvoice');
const { parseDiscountInput, resolveGstType, computeInvoiceTotals } = require('../utils/invoiceTotals');
const Chair = require('../models/Chair');
const SparePart = require('../models/SparePart');
const SubAssembly = require('../models/SubAssembly');
const mongoose = require('mongoose');
const imageToBase64 = require('../utils/imageToBase64');
const pdfGenerator = require('../utils/pdfGenerator');
const { resolveOwner, ownerPathFor } = require('../utils/documentOwner');

const { nextDocumentNumber, isInSeries } = require('../utils/documentNumbers');

const NO_DOCUMENTS_MESSAGE = 'PIs and invoices are not created for Amazon / Flipkart orders; the marketplace issues the GST invoice. Record its invoice number on the order instead.';

const REQUIREMENT_MODELS = {
  Chair,
  SparePart,
  'Spare Part': SparePart,
  SubAssembly,
  'Sub-Assembly': SubAssembly
};

const isPopulatedDoc = (value) =>
  !!value && typeof value === 'object' && value._bsontype !== 'ObjectId' && !(value instanceof mongoose.Types.ObjectId);

/**
 * Resolves each lead requirement's item document. Older leads store the reference in
 * chair / sparePart / subAssembly instead of item (same fallback as the lead detail page).
 */
async function hydrateRequirementItems(requirements = []) {
  await Promise.all(requirements.map(async (req) => {
    if (isPopulatedDoc(req.item)) return;

    const legacy = [['chair', 'Chair'], ['sparePart', 'SparePart'], ['subAssembly', 'SubAssembly']]
      .find(([field]) => req[field]);

    if (!req.item && legacy) {
      const [field, type] = legacy;
      req.itemType = type;
      req.item = await REQUIREMENT_MODELS[type].findById(req[field]).lean();
      return;
    }

    const Model = REQUIREMENT_MODELS[req.itemType];
    if (req.item && Model) {
      req.item = (await Model.findById(req.item).lean()) || req.item;
    }
  }));
  return requirements;
}

function requirementDisplayName(req) {
  const item = isPopulatedDoc(req.item) ? req.item : {};
  return req.itemType === 'Chair'
    ? (item.modelName || item.name || 'Chair')
    : (item.name || item.partName || item.title || 'Item');
}

function requirementColorName(req) {
  const item = isPopulatedDoc(req.item) ? req.item : {};
  if (req.itemType !== 'Chair' || !req.colorId || !Array.isArray(item.colors)) return '';
  const color = item.colors.find(c => String(c._id) === String(req.colorId));
  return color ? color.name : '';
}

const TYPE_LABELS = { Chair: 'Product', SparePart: 'Spare Part', 'Spare Part': 'Spare Part', SubAssembly: 'Sub-Assembly', 'Sub-Assembly': 'Sub-Assembly' };
const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

function productColorName(product, colorId) {
  if (!product || !colorId || !Array.isArray(product.colors)) return '';
  const color = product.colors.find(c => String(c._id) === String(colorId));
  return color ? color.name : '';
}

// Marketplace customer → PI address
function addressFromCustomer(customer = {}) {
  return {
    name: customer.name || '',
    email: customer.email || '',
    phone: customer.phone || '',
    gstin: '',
    line1: [customer.line1, customer.line2].filter(Boolean).join(', '),
    city: customer.city || '',
    state: customer.state || '',
    pincode: customer.pincode || ''
  };
}

exports.createForm = async (req, res) => {
  try {
    const owner = await resolveOwner(req, { leadPopulate: 'normalizedRequirements.item' });
    if (!owner) return res.status(404).send('Not found');
    if (!owner.documentsAllowed) return res.redirect(`${owner.basePath}?error=${encodeURIComponent(NO_DOCUMENTS_MESSAGE)}`);

    let requirements = [];
    let prefill = null;
    let pricesIncludeGst = false;

    if (owner.kind === 'lead') {
      const lead = owner.doc;
      await hydrateRequirementItems(lead.normalizedRequirements);
      requirements = (lead.normalizedRequirements || []).map(r => ({
        name: requirementDisplayName(r),
        type: TYPE_LABELS[r.itemType] || 'Product',
        colorName: requirementColorName(r),
        quantity: Number(r.quantity) || 0,
        unitPrice: Number(r.unitPrice) || 0,
        shippingUnit: Number(r.shippingUnit) || 0,
        mapped: true
      }));
    } else {
      const order = owner.doc;
      // Marketplace selling prices already include GST
      pricesIncludeGst = true;
      requirements = (order.items || []).map(i => {
        const quantity = Number(i.quantity) || 0;
        return {
          name: i.product?.modelName || i.title || i.sku || 'Item',
          sku: i.sku,
          type: 'Product',
          colorName: productColorName(i.product, i.colorId),
          quantity,
          unitPrice: Number(i.unitPrice) || 0,
          shippingUnit: quantity ? (Number(i.shippingCharge) || 0) / quantity : 0,
          mapped: !!i.product
        };
      });
      const address = addressFromCustomer(order.customer);
      prefill = { billing: address, shipping: address, paymentMode: order.paymentMethod === 'COD' ? 'Cash' : '' };
    }

    requirements.forEach(r => { r.total = r.quantity * r.unitPrice; });

    res.render('pi/create', {
      owner,
      requirements,
      prefill,
      pricesIncludeGst,
      hasUnmapped: requirements.some(r => !r.mapped),
      user: req.session.user,
      activePage: owner.kind === 'order' ? 'orders' : 'proformaInvoice',
      showBack: true
    });
  } catch (err) {
    console.error('PI CREATE FORM ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.create = async (req, res) => {
  try {
    const owner = await resolveOwner(req, { leadPopulate: 'normalizedRequirements.item' });
    if (!owner) return res.status(404).send('Not found');
    if (!owner.documentsAllowed) return res.redirect(`${owner.basePath}?error=${encodeURIComponent(NO_DOCUMENTS_MESSAGE)}`);

    const gstEnabled = !!req.body.gstEnabled;
    const sameAsBilling = !!req.body.sameAsBilling;
    const gstType = resolveGstType(gstEnabled, req.body.billing?.state);
    const shippingAddress = sameAsBilling ? req.body.billing : req.body.shipping;

    let items;

    if (owner.kind === 'lead') {
      const lead = owner.doc;
      if (!lead.normalizedRequirements?.length) {
        return res.status(400).send('No requirements found');
      }

      await hydrateRequirementItems(lead.normalizedRequirements);

      // Support for Chair, SparePart, and SubAssembly items
      items = lead.normalizedRequirements.map(r => {
        const populatedItem = isPopulatedDoc(r.item) ? r.item : {};
        const colorName = requirementColorName(r) || '-';

        return {
          itemType: r.itemType === 'Spare Part' ? 'SparePart' : (r.itemType === 'Sub-Assembly' ? 'SubAssembly' : (r.itemType || 'Chair')),
          item: populatedItem._id || r.item,
          chairModel: requirementDisplayName(r),
          hsnCode: populatedItem.hsnCode || '94036000',
          colorId: r.colorId || null,
          colorName,
          quantity: r.quantity,
          unitPrice: r.unitPrice,
          shippingUnit: r.shippingUnit || 0
        };
      });
    } else {
      const order = owner.doc;
      if (!order.items?.length) return res.status(400).send('This order has no items');
      if (order.items.some(i => !i.product)) {
        return res.status(400).send('Some items in this order are not linked to a product. Edit the order and select a product for every item before generating a PI');
      }

      items = order.items.map(i => {
        const quantity = Number(i.quantity) || 0;
        const inclusive = Number(i.unitPrice) || 0;
        return {
          itemType: 'Chair',
          item: i.product._id,
          chairModel: i.product.modelName || i.title || 'Product',
          hsnCode: i.product.hsnCode || '94036000',
          colorId: i.colorId || null,
          colorName: productColorName(i.product, i.colorId) || '-',
          quantity,
          // GST is added back on top, so store the pre-GST price to keep the total equal to the order value
          unitPrice: gstEnabled ? round2(inclusive / 1.18) : inclusive,
          shippingUnit: quantity ? round2((Number(i.shippingCharge) || 0) / quantity) : 0
        };
      });
    }

    const totals = computeInvoiceTotals(items, { gstType, ...parseDiscountInput(req.body) });
    const piNumber = await nextDocumentNumber(ProformaInvoice, 'piNumber', 'PI', gstEnabled);

    await ProformaInvoice.create({
      ...(owner.kind === 'lead'
        ? { lead: owner.doc._id }
        : { order: owner.doc._id, channel: owner.channel, isInternal: owner.isInternal }),
      piNumber,
      billingAddress: req.body.billing,
      shippingAddress,
      gstEnabled,
      gstType,
      items,
      ...totals,
      poNumber: req.body.poNumber,
      paymentMode: req.body.paymentMode,
      estimatedDelivery: req.body.estimatedDelivery,
      installationType: req.body.installationType || 'FREE',
      notes: req.body.notes,
      createdBy: new mongoose.mongo.ObjectId(req.session.user.id)
    });

    res.redirect(`${owner.basePath}/pi`);
  } catch (err) {
    console.error('PI CREATE ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.history = async (req, res) => {
  try {
    const owner = await resolveOwner(req);
    if (!owner) return res.status(404).send('Not found');

    const piHistory = await ProformaInvoice.find(owner.query)
      .populate('createdBy', 'fullName')
      .populate('updatedBy', 'fullName')
      .sort({ createdAt: -1 })
      .lean();

    res.render('pi/history', {
      owner,
      piHistory,
      user: req.session.user,
      canCreateOrEditPI: owner.canEdit,
      activePage: owner.kind === 'order' ? 'orders' : 'proformaInvoice',
      showBack: true
    });
  } catch (err) {
    console.error('PI HISTORY ERROR:', err);
    res.status(500).send('Failed to load PI history');
  }
};

exports.downloadPdf = async (req, res) => {
  try {
    const { piId } = req.params;

    const pi = await ProformaInvoice.findById(piId)
      .populate('lead')
      .populate('order', 'channel externalOrderId')
      .populate('createdBy', 'fullName')
      .lean();

    if (!pi) return res.status(404).send('PI not found');

    const logoBase64 = imageToBase64('images/logo.png');
    const signBase64 = imageToBase64('images/sign.png');

    await pdfGenerator.generatePdf({
      res,
      template: 'pdf',
      templateData: {
        pi,
        logoBase64,
        signBase64,
        documentType: 'PROFORMA_INVOICE'
      },
      filename: `${pi.piNumber}.pdf`,
      headerTitle: pi.isInternal ? 'PROFORMA INVOICE (INTERNAL)' : 'PROFORMA INVOICE'
    });

  } catch (err) {
    console.error('PI PDF ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.editForm = async (req, res) => {
  try {
    const { piId } = req.params;

    const pi = await ProformaInvoice.findById(piId).lean();
    if (!pi) return res.status(404).send('PI not found');

    // ===========================================
    // Backward compatibility for legacy PI items
    // ===========================================
    if (pi.items?.length) {
      await Promise.all(
        pi.items.map(async (item) => {
          // Already normalized
          if (item.item) {
            if (typeof item.item !== "object") {
              switch (item.itemType) {
                case "Chair":
                  item.item = await Chair.findById(item.item).lean();
                  break;

                case "SparePart":
                  item.item = await SparePart.findById(item.item).lean();
                  break;

                case "SubAssembly":
                  item.item = await SubAssembly.findById(item.item).lean();
                  break;
              }
            }

            return;
          }

          // ==========================
          // Legacy Chair
          // ==========================
          if (item.chairModel) {
            item.itemType = "Chair";

            item.item = await Chair.findOne({
              modelName: item.chairModel,
            }).lean();

            return;
          }

          // ==========================
          // Legacy Spare Part
          // ==========================
          if (item.partName) {
            item.itemType = "SparePart";

            item.item = await SparePart.findOne({
              $or: [{ partName: item.partName }, { name: item.partName }],
            }).lean();

            return;
          }

          // ==========================
          // Legacy Sub Assembly
          // ==========================
          if (item.subAssemblyName) {
            item.itemType = "SubAssembly";

            item.item = await SubAssembly.findOne({
              name: item.subAssemblyName,
            }).lean();
          }
        })
      );
    }

    const owner = await resolveOwner(req);
    if (!owner) return res.status(404).send('Not found');
    if (!owner.canEdit) return res.status(403).send('Not authorized to edit this PI');

    const chairs = await Chair.find().lean();
    const spareParts = await SparePart.find().lean();
    const subAssemblies = await SubAssembly.find().lean();

    const user = req.session.user;

    res.render('pi/edit', {
      pi,
      owner,
      chairs,
      spareParts,
      subAssemblies,
      user,
      activePage: owner.kind === 'order' ? 'orders' : 'proformaInvoice',
      showBack: true
    });
  } catch (err) {
    console.error('PI EDIT FORM ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.update = async (req, res) => {
  try {
    const { piId } = req.params;

    const pi = await ProformaInvoice.findById(piId);
    if (!pi) return res.status(404).send('PI not found');

    if (pi.status === 'DELETED') {
      return res.status(400).send('Deleted PI cannot be edited');
    }

    const owner = await resolveOwner(req);
    if (!owner) return res.status(404).send('Not found');
    if (!owner.canEdit) return res.status(403).send('Not authorized');

    /* ===============================
    ADDRESS UPDATES
    =============================== */
    pi.billingAddress = req.body.billing;

    const sameAsBilling = !!req.body.sameAsBilling;
    pi.shippingAddress = sameAsBilling
      ? req.body.billing
      : req.body.shipping;

    /* ===============================
    ITEMS UPDATE (MULTI-TYPE SUPPORT)
    =============================== */
    const itemsFromForm = Array.isArray(req.body.items)
      ? req.body.items
      : Object.values(req.body.items || {});

    pi.items = [];

    for (const i of itemsFromForm) {
      const itemType = i.itemType || 'Chair';
      const selectedId = i.chair || i.subAssembly || i.chairId || i.item;

      if (!selectedId) continue;

      let itemDoc = null;
      let chairModel = 'Item';
      let hsnCode = '94036000';
      let colorId = null;
      let colorName = '-';

      if (itemType === 'Chair') {
        itemDoc = await Chair.findById(selectedId).lean();
        if (!itemDoc) continue;

        chairModel = itemDoc.modelName || 'Chair';
        hsnCode = itemDoc.hsnCode || '94036000';

        if (i.colorId && itemDoc.colors) {
          const color = itemDoc.colors.find(
            c => String(c._id) === String(i.colorId)
          );
          if (color) {
            colorId = color._id;
            colorName = color.name;
          }
        }
      } else if (itemType === 'SparePart' || itemType === 'Spare Part') {
        itemDoc = await SparePart.findById(selectedId).lean();
        if (!itemDoc) continue;

        chairModel = itemDoc.partName || itemDoc.name || 'Spare Part';
        hsnCode = itemDoc.hsnCode || '94036000';
      } else if (itemType === 'SubAssembly') {
        itemDoc = await SubAssembly.findById(selectedId).lean();
        if (!itemDoc) continue;

        chairModel = itemDoc.name || itemDoc.partName || 'Sub-Assembly';
        hsnCode = itemDoc.hsnCode || '94036000';
      }

      const item = {
        itemType,
        item: itemDoc._id,
        chairId: itemType === 'Chair' ? itemDoc._id : null,
        chairModel,
        hsnCode,
        colorId,
        colorName,
        quantity: Number(i.quantity) || 1,
        unitPrice: Number(i.unitPrice) || 0,
        shippingUnit: Number(i.shippingUnit || 0)
      };

      if (i.itemId) {
        item._id = i.itemId;
      }

      pi.items.push(item);
    }

    /* ===============================
    GST LOGIC (RECALCULATED)
    =============================== */
    const gstEnabled = !!req.body.gstEnabled;
    pi.gstEnabled = gstEnabled;
    pi.gstType = resolveGstType(gstEnabled, req.body.billing?.state);

    // Switching GST on/off moves the PI to the matching number series (PIs aren't filed, so renumbering is safe)
    if (!isInSeries(pi.piNumber, 'PI', gstEnabled)) {
      pi.piNumber = await nextDocumentNumber(ProformaInvoice, 'piNumber', 'PI', gstEnabled);
    }

    /* ===============================
    RE-CALCULATE TOTALS (discount before GST)
    =============================== */
    Object.assign(pi, computeInvoiceTotals(pi.items, { gstType: pi.gstType, ...parseDiscountInput(req.body) }));

    /* ===============================
    META FIELDS
    =============================== */
    pi.poNumber = req.body.poNumber;
    pi.paymentMode = req.body.paymentMode;
    pi.estimatedDelivery = req.body.estimatedDelivery;
    pi.installationType = req.body.installationType || 'FREE';
    pi.notes = req.body.notes;

    pi.updatedBy = new mongoose.mongo.ObjectId(req.session.user.id)

    await pi.save();

    res.redirect(`${owner.basePath}/pi`);
  } catch (err) {
    console.error('PI UPDATE ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.delete = async (req, res) => {
  const { piId } = req.params;
  const { deleteReason } = req.body;
  const user = req.session.user;

  if (!req.can('pis', 'delete')) {
    return res.status(403).send("You don't have access to delete PIs");
  }

  if (!deleteReason?.trim()) {
    return res.status(400).send('Delete reason is required');
  }

  const pi = await ProformaInvoice.findByIdAndUpdate(piId, {
    status: 'DELETED',
    deletedAt: new Date(),
    deleteReason: deleteReason.trim()
  }).lean();

  if (!pi) return res.status(404).send('PI not found');
  res.redirect(`${ownerPathFor(pi)}/pi`);
};