const mongoose = require('mongoose');

// Free replacement goods sent to a marketplace order or B2B lead, optionally collecting the faulty item back.
// REQUESTED → DISPATCHED (stock deducted) → DELIVERED. Collection runs alongside: PENDING → RECEIVED
// (inspected; good units back into stock). CANCELLED puts everything back.
const REPLACEMENT_STATUSES = ['REQUESTED', 'DISPATCHED', 'DELIVERED', 'CANCELLED'];
const COLLECTION_STATUSES = ['NOT_REQUIRED', 'PENDING', 'RECEIVED'];
const CHANNELS = ['B2B', 'AMAZON', 'FLIPKART', 'SHOPIFY'];
const ITEM_TYPES = ['Chair', 'SparePart', 'SubAssembly'];

const AddressSchema = new mongoose.Schema({
  name: String,
  phone: String,
  address: String,
  city: String,
  state: String,
  pincode: String
}, { _id: false });

const LineSchema = new mongoose.Schema({
  itemType: { type: String, enum: ITEM_TYPES, required: true },
  item: { type: mongoose.Schema.Types.ObjectId, required: true },
  colorId: { type: mongoose.Schema.Types.ObjectId, default: null },
  name: String,
  colorName: String,
  hsnCode: String,
  quantity: { type: Number, required: true, min: 1 },
  // Collected items only, filled on inspection (goodQty + damagedQty = quantity)
  goodQty: { type: Number, default: 0, min: 0 },
  damagedQty: { type: Number, default: 0, min: 0 }
}, { _id: true });

const ReplacementSchema = new mongoose.Schema({
  replacementNo: { type: String, required: true, unique: true, trim: true },
  replacementDate: { type: Date, required: true, index: true },

  kind: { type: String, enum: ['ORDER', 'LEAD'], required: true },
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'MarketplaceOrder', index: true },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', index: true },
  channel: { type: String, enum: CHANNELS, required: true, index: true },
  partyLabel: String,
  invoiceNo: { type: String, trim: true },

  reason: { type: String, required: true },
  reasonDetails: { type: String, trim: true },

  items: { type: [LineSchema], default: [] },
  totalQty: { type: Number, default: 0 },

  collectBack: { type: Boolean, default: false },
  collectItems: { type: [LineSchema], default: [] },
  collectQty: { type: Number, default: 0 },

  shipTo: AddressSchema,

  status: { type: String, enum: REPLACEMENT_STATUSES, default: 'REQUESTED', index: true },
  shippedAt: Date,
  courierName: { type: String, trim: true },
  trackingNo: { type: String, trim: true },
  vehicleType: { type: String, trim: true },
  vehicleNumber: { type: String, trim: true },
  driverName: { type: String, trim: true },
  driverPhone: { type: String, trim: true },

  deliveredAt: Date,
  receivedBy: { type: String, trim: true },
  deliveryNotes: { type: String, trim: true },

  collectionStatus: { type: String, enum: COLLECTION_STATUSES, default: 'NOT_REQUIRED', index: true },
  collectedAt: Date,
  collectionNotes: { type: String, trim: true },

  cancelledAt: Date,
  cancelReason: String,

  notes: String,
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

module.exports = mongoose.model('Replacement', ReplacementSchema);
module.exports.REPLACEMENT_STATUSES = REPLACEMENT_STATUSES;
module.exports.COLLECTION_STATUSES = COLLECTION_STATUSES;
module.exports.CHANNELS = CHANNELS;
