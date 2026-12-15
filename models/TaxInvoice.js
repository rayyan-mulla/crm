const mongoose = require('mongoose');

const AddressSchema = new mongoose.Schema({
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

const TaxInvoiceItemSchema = new mongoose.Schema({
  itemType: {
    type: String,
    enum: ['Chair', 'SparePart', 'SubAssembly'],
    required: true,
    default: 'Chair'
  },
  // Dynamic reference based on itemType
  item: {
    type: mongoose.Schema.Types.ObjectId,
    refPath: 'items.itemType'
  },
  // Snapshot field for item model/part name
  chairModel: String,
  hsnCode: String,

  // Color fields applicable when itemType is 'Chair'
  colorId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null
  },
  colorName: {
    type: String,
    default: '-'
  },

  quantity: { type: Number, required: true, default: 1 },
  unitPrice: { type: Number, required: true },
  shippingUnit: { type: Number, default: 0 }
}, { _id: true });

const TaxInvoiceSchema = new mongoose.Schema({
  piId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ProformaInvoice',
    required: true,
    index: true
  },

  // B2B documents belong to a lead; B2C marketplace documents belong to an order
  lead: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Lead',
    required: function () { return !this.order; }
  },

  order: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MarketplaceOrder',
    index: true
  },

  channel: {
    type: String,
    enum: ['DIRECT', 'AMAZON', 'FLIPKART', 'SHOPIFY'],
    default: 'DIRECT'
  },

  // Amazon/Flipkart invoice the buyer themselves; our documents for them are for records/dispatch only
  // and must not be counted as a separate GST sale
  isInternal: {
    type: Boolean,
    default: false,
    index: true
  },

  // Stock now leaves at dispatch. Invoices created before that change deducted stock themselves;
  // those have no value here (no default on purpose) and still restore/re-deduct on edit/delete.
  stockDeducted: {
    type: Boolean
  },

  invoiceNumber: {
    type: String,
    required: true,
    unique: true,
    index: true
  },

  invoiceSequence: {
    type: Number,
    required: true
  },

  invoiceDate: {
    type: Date,
    default: Date.now
  },

  billingAddress: AddressSchema,
  shippingAddress: AddressSchema,

  gstEnabled: Boolean,

  gstType: {
    type: String,
    enum: ['IGST', 'CGST_SGST', 'NONE']
  },

  gstBreakup: {
    igst: Number,
    cgst: Number,
    sgst: Number
  },

  items: [TaxInvoiceItemSchema],

  // Item total before discount (older records only have taxableAmount)
  subTotal: Number,

  // Discount is applied before GST: taxableAmount = subTotal - discountAmount
  discountType: {
    type: String,
    enum: ['NONE', 'PERCENT', 'AMOUNT'],
    default: 'NONE'
  },
  discountValue: { type: Number, default: 0, min: 0 },
  discountAmount: { type: Number, default: 0, min: 0 },

  taxableAmount: Number,
  gstAmount: Number,
  grandTotal: Number,

  poNumber: {
    type: String,
    trim: true
  },
  paymentMode: String,
  estimatedDelivery: String,
  installationType: {
    type: String,
    enum: ['FREE', 'DIY'],
    default: 'FREE'
  },
  notes: String,

  status: {
    type: String,
    enum: ['ACTIVE', 'DELETED'],
    default: 'ACTIVE',
    index: true
  },

  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },

  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },

  deletedAt: {
    type: Date
  },

  deleteReason: {
    type: String,
    trim: true
  }
}, { timestamps: true });

module.exports = mongoose.model('TaxInvoice', TaxInvoiceSchema);