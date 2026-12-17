const mongoose = require('mongoose');

// Goods coming back from a marketplace order or a B2B lead.
// REQUESTED → RECEIVED (inspected; good units go back into stock, credit note issued when a CRM tax invoice is linked)
// → CLOSED (refund recorded). CANCELLED undoes the stock and credit note.
const RETURN_STATUSES = ['REQUESTED', 'RECEIVED', 'CLOSED', 'CANCELLED'];
const CHANNELS = ['B2B', 'AMAZON', 'FLIPKART', 'SHOPIFY'];
const ITEM_TYPES = ['Chair', 'SparePart', 'SubAssembly'];
const REFUND_MODES = ['BANK_TRANSFER', 'UPI', 'CASH', 'CHEQUE', 'MARKETPLACE', 'ADJUSTED', 'NO_REFUND'];

const AddressSchema = new mongoose.Schema({
  name: String,
  phone: String,
  address: String,
  city: String,
  state: String,
  pincode: String
}, { _id: false });

const InvoiceAddressSchema = new mongoose.Schema({
  name: String,
  email: String,
  line1: String,
  line2: String,
  city: String,
  state: String,
  pincode: String,
  phone: String,
  gstin: String
}, { _id: false });

const ReturnLineSchema = new mongoose.Schema({
  itemType: { type: String, enum: ITEM_TYPES, required: true },
  item: { type: mongoose.Schema.Types.ObjectId, required: true },
  colorId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // Snapshot so the return still reads correctly if the item is renamed/deleted
  name: String,
  colorName: String,
  hsnCode: String,
  quantity: { type: Number, required: true, min: 1 },
  // Against a tax invoice: the invoice's pre-GST unit price. Otherwise: what the customer paid per unit.
  unitPrice: { type: Number, default: 0, min: 0 },
  // Filled when the goods are inspected (goodQty + damagedQty = quantity)
  goodQty: { type: Number, default: 0, min: 0 },
  damagedQty: { type: Number, default: 0, min: 0 }
}, { _id: true });

const CreditNoteSchema = new mongoose.Schema({
  number: { type: String, trim: true },
  date: Date,
  gstEnabled: Boolean,
  gstType: { type: String, enum: ['IGST', 'CGST_SGST', 'NONE'] },
  billingAddress: InvoiceAddressSchema,
  subTotal: Number,
  discountType: { type: String, enum: ['NONE', 'PERCENT', 'AMOUNT'], default: 'NONE' },
  discountValue: { type: Number, default: 0 },
  discountAmount: { type: Number, default: 0 },
  taxableAmount: Number,
  gstBreakup: { igst: Number, cgst: Number, sgst: Number },
  gstAmount: Number,
  grandTotal: Number,
  status: { type: String, enum: ['ACTIVE', 'CANCELLED'], default: 'ACTIVE' },
  cancelledAt: Date
}, { _id: false });

const RefundSchema = new mongoose.Schema({
  amount: { type: Number, default: 0, min: 0 },
  mode: { type: String, enum: REFUND_MODES },
  date: Date,
  reference: { type: String, trim: true },
  notes: { type: String, trim: true }
}, { _id: false });

const SalesReturnSchema = new mongoose.Schema({
  returnNo: { type: String, required: true, unique: true, trim: true },
  returnDate: { type: Date, required: true, index: true },

  // Linked marketplace order or B2B lead
  kind: { type: String, enum: ['ORDER', 'LEAD'], required: true },
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'MarketplaceOrder', index: true },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', index: true },
  channel: { type: String, enum: CHANNELS, required: true, index: true },
  partyLabel: String,
  customer: AddressSchema,

  // CRM tax invoice the return is against (credit note is issued for it); invoiceNo is also kept for
  // Amazon/Flipkart, where it's the marketplace's own invoice number
  invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'TaxInvoice', default: null },
  invoiceNo: { type: String, trim: true },

  reason: { type: String, required: true },
  reasonDetails: { type: String, trim: true },

  items: { type: [ReturnLineSchema], default: [] },
  totalQty: { type: Number, default: 0 },

  // Reverse pickup
  courierName: { type: String, trim: true },
  trackingNo: { type: String, trim: true },

  status: { type: String, enum: RETURN_STATUSES, default: 'REQUESTED', index: true },
  receivedAt: Date,
  inspectionNotes: { type: String, trim: true },

  creditNote: { type: CreditNoteSchema, default: undefined },
  refund: { type: RefundSchema, default: undefined },
  closedAt: Date,

  cancelledAt: Date,
  cancelReason: String,

  notes: String,
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

SalesReturnSchema.index(
  { 'creditNote.number': 1 },
  { unique: true, partialFilterExpression: { 'creditNote.number': { $type: 'string' } } }
);

module.exports = mongoose.model('SalesReturn', SalesReturnSchema);
module.exports.RETURN_STATUSES = RETURN_STATUSES;
module.exports.CHANNELS = CHANNELS;
module.exports.ITEM_TYPES = ITEM_TYPES;
module.exports.REFUND_MODES = REFUND_MODES;
