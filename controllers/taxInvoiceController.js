const ProformaInvoice = require('../models/ProformaInvoice');
const TaxInvoice = require('../models/TaxInvoice');
const { parseDiscountInput, resolveGstType, computeInvoiceTotals } = require('../utils/invoiceTotals');
const Chair = require('../models/Chair');
const SparePart = require('../models/SparePart');
const SubAssembly = require('../models/SubAssembly');
const imageToBase64 = require('../utils/imageToBase64');
const pdfGenerator = require('../utils/pdfGenerator');
const { resolveOwner, ownerPathFor } = require('../utils/documentOwner');
const mongoose = require('mongoose');

const { nextDocumentNumber } = require('../utils/documentNumbers');
const { documentsAllowedFor } = require('../utils/documentOwner');

// Stock now leaves the warehouse at dispatch; only invoices created before that change moved stock
const invoiceMovedStock = (invoice) => invoice.stockDeducted !== false;

/**
 * Deducts or restores stock for items in a Tax Invoice.
 * @param {Array} items - Array of invoice item objects
 * @param {'deduct' | 'restore'} mode - Action mode
 */
async function updateStockForItems(items, mode = 'deduct') {
  const multiplier = mode === 'deduct' ? -1 : 1;

  for (const item of items) {
    const qty = (Number(item.quantity) || 0) * multiplier;
    if (!qty || !item.item) continue;

    const itemType = item.itemType || 'Chair';
    const itemId = item.item;

    if (itemType === 'Chair') {
      if (item.colorId) {
        // Update color-specific stock inside Chair document
        await Chair.updateOne(
          { _id: itemId, 'colors._id': item.colorId },
          { $inc: { 'colors.$.stock': qty } }
        );
      }
    } else if (itemType === 'SparePart' || itemType === 'Spare Part') {
      await SparePart.findByIdAndUpdate(itemId, {
        $inc: { stock: qty }
      });
    } else if (itemType === 'SubAssembly') {
      await SubAssembly.findByIdAndUpdate(itemId, {
        $inc: { stock: qty }
      });
    }
  }
}

exports.generateFromPI = async (req, res) => {
  try {
    const { piId } = req.params;

    const pi = await ProformaInvoice.findById(piId);
    if (!pi) {
      return res.status(404).send('Proforma Invoice not found');
    }

    // Amazon/Flipkart issue the buyer's GST invoice themselves; we don't create one for those orders
    if (pi.order && (pi.isInternal || !documentsAllowedFor(pi.channel))) {
      return res.redirect(`${ownerPathFor(pi)}?error=${encodeURIComponent('Invoices are not created for Amazon / Flipkart orders; the marketplace issues the GST invoice.')}`);
    }

    const invoiceCount = await TaxInvoice.countDocuments({ piId: pi._id });
    // GST and non-GST invoices are numbered in separate series (INV-… / INV-NG-…)
    const invoiceNumber = await nextDocumentNumber(TaxInvoice, 'invoiceNumber', 'INV', !!pi.gstEnabled);

    const taxInvoice = await TaxInvoice.create({
      piId: pi._id,
      lead: pi.lead,
      order: pi.order,
      channel: pi.channel || 'DIRECT',
      isInternal: !!pi.isInternal,
      stockDeducted: false,
      invoiceNumber,
      invoiceSequence: invoiceCount + 1,

      billingAddress: pi.billingAddress,
      shippingAddress: pi.shippingAddress,

      gstEnabled: pi.gstEnabled,
      gstType: pi.gstType,
      gstBreakup: pi.gstBreakup,

      items: pi.items,
      subTotal: pi.subTotal ?? pi.taxableAmount,
      discountType: pi.discountType || 'NONE',
      discountValue: pi.discountValue || 0,
      discountAmount: pi.discountAmount || 0,
      taxableAmount: pi.taxableAmount,
      gstAmount: pi.gstAmount,
      grandTotal: pi.grandTotal,

      poNumber: pi.poNumber,
      paymentMode: pi.paymentMode,
      estimatedDelivery: pi.estimatedDelivery,
      installationType: pi.installationType,
      notes: pi.notes,

      createdBy: new mongoose.mongo.ObjectId(req.session.user.id)
    });

    return res.redirect(`${ownerPathFor(pi)}/pi/${pi._id}/invoices`);
  } catch (err) {
    console.error('Generate Tax Invoice Error:', err);
    return res.status(500).send('Failed to generate Tax Invoice');
  }
};

exports.downloadPdf = async (req, res) => {
  try {
    const invoice = await TaxInvoice.findById(req.params.id)
      .populate('lead')
      .populate('order', 'channel externalOrderId')
      .populate('createdBy', 'fullName')
      .lean();

    if (!invoice) return res.status(404).send('Tax Invoice not found');

    const logoBase64 = imageToBase64('images/logo.png');
    const signBase64 = imageToBase64('images/sign.png');

    await pdfGenerator.generatePdf({
      res,
      template: 'pdf',
      templateData: {
        pi: invoice,
        logoBase64,
        signBase64,
        documentType: 'TAX_INVOICE'
      },
      filename: `${invoice.invoiceNumber}.pdf`,
      // Amazon/Flipkart invoice the buyer themselves; ours is a dispatch document for those orders
      headerTitle: invoice.isInternal ? 'INTERNAL INVOICE (NOT A TAX INVOICE)' : (invoice.gstEnabled ? 'TAX INVOICE' : 'INVOICE')
    });
  } catch (err) {
    console.error('TAX INVOICE PDF ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.invoiceHistory = async (req, res) => {
  const { piId } = req.params;

  const owner = await resolveOwner(req);
  const pi = await ProformaInvoice.findById(piId).lean();

  if (!owner || !pi) {
    return res.status(404).send('Not found');
  }

  const invoices = await TaxInvoice.find({ piId })
    .populate('createdBy', 'fullName')
    .populate('updatedBy', 'fullName')
    .sort({ createdAt: -1 })
    .lean();

  res.render('invoice/history', {
    owner,
    pi,
    invoices,
    user: req.session.user,
    canCreateInvoice: owner.canEdit && owner.documentsAllowed && req.can('invoices', 'create'),
    activePage: owner.kind === 'order' ? 'orders' : 'proformaInvoice',
    showBack: true
  });
};

exports.editForm = async (req, res) => {
  try {
    const { invoiceId } = req.params;
    const user = req.session.user;

    if (!req.can('invoices', 'edit')) {
      return res.status(403).send("You don't have access to edit Tax Invoices.");
    }

    const invoice = await TaxInvoice.findById(invoiceId).lean();
    if (!invoice) return res.status(404).send('Tax Invoice not found');

    // ===========================================
    // Backward compatibility for legacy Invoice items
    // ===========================================
    if (invoice.items?.length) {
      await Promise.all(
        invoice.items.map(async (item) => {
          // ------------------------------
          // New schema - item is ObjectId
          // ------------------------------
          if (item.item) {
            if (typeof item.item !== "object") {
              switch (item.itemType) {
                case "Chair":
                  item.item = await Chair.findById(item.item).lean();
                  break;

                case "SparePart":
                case "Spare Part":
                  item.item = await SparePart.findById(item.item).lean();
                  break;

                case "SubAssembly":
                case "Sub-Assembly":
                  item.item = await SubAssembly.findById(item.item).lean();
                  break;
              }
            }

            return;
          }

          // ------------------------------
          // Legacy Chair
          // ------------------------------
          if (item.chairModel) {
            item.itemType = "Chair";

            item.item = await Chair.findOne({
              modelName: item.chairModel,
            }).lean();

            return;
          }

          // ------------------------------
          // Legacy Spare Part
          // ------------------------------
          if (item.partName) {
            item.itemType = "SparePart";

            item.item = await SparePart.findOne({
              $or: [{ partName: item.partName }, { name: item.partName }],
            }).lean();

            return;
          }

          // ------------------------------
          // Legacy Sub Assembly
          // ------------------------------
          if (item.subAssemblyName) {
            item.itemType = "SubAssembly";

            item.item = await SubAssembly.findOne({
              name: item.subAssemblyName,
            }).lean();
          }
        })
      );
    }

    if (invoice.status === 'DELETED') {
      return res.status(400).send('Deleted Tax Invoices cannot be modified.');
    }

    const owner = await resolveOwner(req);
    if (!owner) return res.status(404).send('Not found');

    const chairs = await Chair.find().lean();
    const spareParts = await SparePart.find().lean();
    const subAssemblies = await SubAssembly.find().lean();

    res.render('invoice/edit', {
      invoice,
      owner,
      chairs,
      spareParts,
      subAssemblies,
      user,
      activePage: owner.kind === 'order' ? 'orders' : 'proformaInvoice',
      showBack: true
    });
  } catch (err) {
    console.error('TAX INVOICE EDIT FORM LOAD ERROR:', err);
    res.status(500).send('Internal Server Error');
  }
};

exports.update = async (req, res) => {
  try {
    const { piId, invoiceId } = req.params;
    const user = req.session.user;

    if (!req.can('invoices', 'edit')) {
      return res.status(403).send('Not authorized.');
    }

    const invoice = await TaxInvoice.findById(invoiceId);
    if (!invoice) return res.status(404).send('Tax Invoice not found');
    if (invoice.status === 'DELETED') {
      return res.status(400).send('Deleted Tax Invoices cannot be edited.');
    }

    const movedStock = invoiceMovedStock(invoice);

    // Step A: Older invoices deducted stock themselves; restore it before applying the edit
    if (movedStock && invoice.items && invoice.items.length > 0) {
      await updateStockForItems(invoice.items, 'restore');
    }

    // 1. Address Updates
    invoice.billingAddress = req.body.billing;
    const sameAsBilling = !!req.body.sameAsBilling;
    invoice.shippingAddress = sameAsBilling ? req.body.billing : req.body.shipping;

    // 2. Items Deep Snapshot Copy
    const itemsFromForm = Array.isArray(req.body.items)
      ? req.body.items
      : Object.values(req.body.items || {});

    invoice.items = [];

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

      invoice.items.push(item);
    }

    // Step B: Re-deduct for older invoices so their stock effect is unchanged
    if (movedStock) await updateStockForItems(invoice.items, 'deduct');

    // 3. Financial Recalculation Engine
    // GST on/off is fixed once an invoice is issued: its number belongs to the GST or non-GST series
    invoice.gstType = resolveGstType(!!invoice.gstEnabled, req.body.billing?.state);

    // Discount is applied before GST
    Object.assign(invoice, computeInvoiceTotals(invoice.items, { gstType: invoice.gstType, ...parseDiscountInput(req.body) }));

    // 4. Logistics & Overheads Data Capture
    invoice.shippingCost = Number(req.body.shippingCost || 0);
    invoice.poNumber = req.body.poNumber;
    invoice.paymentMode = req.body.paymentMode;
    invoice.estimatedDelivery = req.body.estimatedDelivery;
    invoice.installationType = req.body.installationType || 'FREE';
    invoice.notes = req.body.notes;

    invoice.updatedBy = new mongoose.mongo.ObjectId(req.session.user.id)

    await invoice.save();

    res.redirect(`${ownerPathFor(invoice)}/pi/${piId}/invoices`);
  } catch (err) {
    console.error('TAX INVOICE UPDATE CONTROLLER ERROR:', err);
    res.status(500).send(err.message);
  }
};

exports.deleteInvoice = async (req, res) => {
  try {
    const { id } = req.params;
    const { deleteReason } = req.body;

    if (!deleteReason || !deleteReason.trim()) {
      return res.status(400).send('Delete reason is required');
    }

    const invoice = await TaxInvoice.findById(id);
    if (!invoice) {
      return res.status(404).send('Tax Invoice not found');
    }

    if (invoice.status === 'DELETED') {
      return res.status(400).send('Invoice already deleted');
    }

    // Restore inventory only for older invoices that deducted it
    if (invoiceMovedStock(invoice) && invoice.items && invoice.items.length > 0) {
      await updateStockForItems(invoice.items, 'restore');
    }

    invoice.status = 'DELETED';
    invoice.deletedAt = new Date();
    invoice.deleteReason = deleteReason.trim();

    await invoice.save();

    return res.redirect(`${ownerPathFor(invoice)}/pi/${invoice.piId}/invoices`);
  } catch (err) {
    console.error('DELETE TAX INVOICE ERROR:', err);
    res.status(500).send('Failed to delete invoice');
  }
};