const mongoose = require('mongoose');

// MIXED is set automatically when the linked orders/leads span more than one channel
const DISPATCH_CHANNELS = ['B2B', 'AMAZON', 'FLIPKART', 'SHOPIFY', 'OTHER', 'MIXED'];
const DISPATCH_STATUSES = ['DISPATCHED', 'DELIVERED', 'CANCELLED'];

const DispatchLineSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'Chair', required: true },
  colorId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // Snapshot so the dispatch still reads correctly if the product is renamed/deleted
  productName: String,
  colorName: String,
  quantity: { type: Number, required: true, min: 1 },
  // Key of the linked order/lead this line ships to (see parties)
  party: { type: String, default: '' }
}, { _id: false });

const AddressSchema = new mongoose.Schema({
  name: String,
  phone: String,
  address: String,
  city: String,
  state: String,
  pincode: String
}, { _id: false });

// A marketplace order or B2B lead shipped in this dispatch, with its own delivery address
const PartySchema = new mongoose.Schema({
  key: { type: String, required: true },
  kind: { type: String, enum: ['ORDER', 'LEAD'], required: true },
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'MarketplaceOrder' },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead' },
  channel: String,
  label: String,
  // Invoice shipped with this order/lead (CRM tax invoice or the marketplace's own invoice no.)
  invoiceNo: { type: String, trim: true },
  customer: AddressSchema
}, { _id: false });

const DispatchBoxSchema = new mongoose.Schema({
  box: { type: mongoose.Schema.Types.ObjectId, ref: 'PackedBox', required: true },
  boxNo: String,
  boxType: String,
  totalChairs: Number,
  party: { type: String, default: '' },
  items: [DispatchLineSchema]
}, { _id: false });

const DispatchSchema = new mongoose.Schema({
  dispatchNo: { type: String, required: true, unique: true, trim: true },
  dispatchDate: { type: Date, required: true, index: true },
  channel: { type: String, enum: DISPATCH_CHANNELS, required: true, index: true },

  // Optional links: any number of marketplace orders and B2B leads shipped together
  parties: { type: [PartySchema], default: [] },
  orders: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'MarketplaceOrder' }], default: [], index: true },
  leads: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Lead' }], default: [], index: true },
  reference: { type: String, trim: true },

  // Main consignee / delivery point (each linked party also keeps its own address)
  customer: AddressSchema,

  boxes: { type: [DispatchBoxSchema], default: [] },
  looseItems: { type: [DispatchLineSchema], default: [] },
  totalBoxes: { type: Number, default: 0 },
  totalChairs: { type: Number, default: 0 },

  courierName: { type: String, trim: true },
  trackingNo: { type: String, trim: true },
  vehicleType: { type: String, trim: true },
  vehicleNumber: { type: String, trim: true },
  driverName: { type: String, trim: true },
  driverPhone: { type: String, trim: true },

  status: { type: String, enum: DISPATCH_STATUSES, default: 'DISPATCHED', index: true },
  deliveredAt: Date,
  receivedBy: { type: String, trim: true },
  deliveryNotes: { type: String, trim: true },
  cancelledAt: Date,
  cancelReason: String,

  notes: String,
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

module.exports = mongoose.model('Dispatch', DispatchSchema);
module.exports.DISPATCH_CHANNELS = DISPATCH_CHANNELS;
module.exports.DISPATCH_STATUSES = DISPATCH_STATUSES;
