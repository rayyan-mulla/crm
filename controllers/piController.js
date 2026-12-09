const Lead = require('../models/Lead');
const ProformaInvoice = require('../models/ProformaInvoice');
const { parseDiscountInput, resolveGstType, computeInvoiceTotals } = require('../utils/invoiceTotals');
const Chair = require('../models/Chair');
const SparePart = require('../models/SparePart');
const SubAssembly = require('../models/SubAssembly');
const mongoose = require('mongoose');
const imageToBase64 = require('../utils/imageToBase64');
const pdfGenerator = require('../utils/pdfGenerator');

async function generatePiNumber() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const year = now.getFullYear();

  const prefix = `PI-${month}-${year}-`;

  // Find last PI for this month/year (ACTIVE + DELETED)
  const lastPi = await ProformaInvoice.findOne({
    piNumber: { $regex: `^${prefix}` }
  })
    .sort({ piNumber: -1 })
    .select('piNumber')
    .lean();

  let nextSeq = 1;

  if (lastPi?.piNumber) {
    const lastSeq = parseInt(lastPi.piNumber.split('-').pop(), 10);
    nextSeq = lastSeq + 1;
  }

  return `${prefix}${String(nextSeq).padStart(3, '0')}`;
}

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

exports.createForm = async (req, res) => {
  const leadId = req.params.id;

  if (!mongoose.Types.ObjectId.isValid(leadId)) {
    return res.status(400).send('Invalid lead');
  }

  // FIXED: Populating .item instead of .chair
  const lead = await Lead.findById(leadId)
    .populate('normalizedRequirements.item')
    .lean();

  if (!lead) return res.status(404).send('Lead not found');

  await hydrateRequirementItems(lead.normalizedRequirements);
  lead.normalizedRequirements = (lead.normalizedRequirements || []).map(r => ({
    ...r,
    displayName: requirementDisplayName(r),
    colorName: requirementColorName(r)
  }));

  res.render('pi/create', {
    lead,
    user: req.session.user,
    activePage: 'proformaInvoice',
    showBack: true
  });
};

exports.create = async (req, res) => {
  try {
    // FIXED: Populating .item instead of .chair
    const lead = await Lead.findById(req.params.id)
      .populate('normalizedRequirements.item')
      .lean();

    if (!lead) return res.status(404).send('Lead not found');
    if (!lead.normalizedRequirements?.length) {
      return res.status(400).send('No requirements found');
    }

    await hydrateRequirementItems(lead.normalizedRequirements);

    const piNumber = await generatePiNumber();

    const gstEnabled = !!req.body.gstEnabled;
    const sameAsBilling = !!req.body.sameAsBilling;

    const gstType = resolveGstType(gstEnabled, req.body.billing?.state);

    const shippingAddress = sameAsBilling
      ? req.body.billing
      : req.body.shipping;

    // Support for Chair, SparePart, and SubAssembly items
    const items = lead.normalizedRequirements.map(r => {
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

    const totals = computeInvoiceTotals(items, { gstType, ...parseDiscountInput(req.body) });

    const pi = await ProformaInvoice.create({
      lead: lead._id,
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

    res.redirect(`/leads/${lead._id}/pi`);
  } catch (err) {
    console.error('PI CREATE ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.history = async (req, res) => {
  try {
    const leadId = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(leadId)) {
      return res.status(400).send('Invalid lead ID');
    }

    const lead = await Lead.findById(leadId).lean();
    if (!lead) return res.status(404).send('Lead not found');

    const piHistory = await ProformaInvoice.find({ lead: leadId })
      .populate('createdBy', 'fullName')
      .populate('updatedBy', 'fullName')
      .sort({ createdAt: -1 })
      .lean();

    const user = req.session.user;

    const canCreateOrEditPI =
      user?.role === 'admin' ||
      (lead.assignedTo && String(lead.assignedTo) === String(user?.id));

    res.render('pi/history', {
      lead,
      piHistory,
      user,
      canCreateOrEditPI,
      activePage: 'proformaInvoice',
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
      headerTitle: 'PROFORMA INVOICE'
    });

  } catch (err) {
    console.error('PI PDF ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.editForm = async (req, res) => {
  try {
    const { leadId, piId } = req.params;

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

    const lead = await Lead.findById(leadId).lean();
    if (!lead) return res.status(404).send('Lead not found');

    const chairs = await Chair.find().lean();
    const spareParts = await SparePart.find().lean();
    const subAssemblies = await SubAssembly.find().lean();

    const user = req.session.user;

    const isAdmin = user.role === 'admin';
    const isAssignedUser =
      lead.assignedTo &&
      user?.id &&
      lead.assignedTo.toString() === user.id.toString();

    if (!isAdmin && !isAssignedUser) {
      return res.status(403).send('Not authorized to edit this PI');
    }

    res.render('pi/edit', {
      pi,
      lead,
      chairs,
      spareParts,
      subAssemblies,
      user,
      activePage: 'proformaInvoice',
      showBack: true
    });
  } catch (err) {
    console.error('PI EDIT FORM ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.update = async (req, res) => {
  try {
    const { leadId, piId } = req.params;

    const pi = await ProformaInvoice.findById(piId);
    if (!pi) return res.status(404).send('PI not found');

    if (pi.status === 'DELETED') {
      return res.status(400).send('Deleted PI cannot be edited');
    }

    const lead = await Lead.findById(leadId).lean();
    if (!lead) return res.status(404).send('Lead not found');

    const user = req.session.user;

    const isAdmin = user.role === 'admin';
    const isAssignedUser =
      lead.assignedTo &&
      user?.id &&
      lead.assignedTo.toString() === user.id.toString();

    if (!isAdmin && !isAssignedUser) {
      return res.status(403).send('Not authorized');
    }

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

    res.redirect(`/leads/${leadId}/pi`);
  } catch (err) {
    console.error('PI UPDATE ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.delete = async (req, res) => {
  const { leadId, piId } = req.params;
  const { deleteReason } = req.body;
  const user = req.session.user;

  if (user.role !== 'admin') {
    return res.status(403).send('Only admin can delete PI');
  }

  if (!deleteReason?.trim()) {
    return res.status(400).send('Delete reason is required');
  }

  await ProformaInvoice.findByIdAndUpdate(piId, {
    status: 'DELETED',
    deletedAt: new Date(),
    deleteReason: deleteReason.trim()
  });

  res.redirect(`/leads/${leadId}/pi`);
};