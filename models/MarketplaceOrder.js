const mongoose = require('mongoose');

// Orders are entered manually from each seller panel; externalOrderId links back to it for reference only
const ORDER_CHANNELS = ['AMAZON', 'FLIPKART', 'SHOPIFY'];

const ORDER_STATUSES = ['NEW', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'RETURNED'];

const PAYMENT_METHODS = ['PREPAID', 'COD', 'OTHER'];

const AddressSchema = new mongoose.Schema({
  name: String,
  phone: String,
  email: String,
  line1: String,
  line2: String,
  city: String,
  state: String,
  pincode: String,
  country: { type: String, default: 'IN' }
}, { _id: false });

const OrderItemSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'Chair', required: true },
  colorId: { type: mongoose.Schema.Types.ObjectId },

  // Marketplace SKU / ASIN / FSN / Shopify variant, for reference only
  sku: { type: String, trim: true },
  title: { type: String, trim: true },
  quantity: { type: Number, default: 1, min: 1 },

  // Marketplace selling prices are GST-inclusive (B2C retail prices)
  unitPrice: { type: Number, default: 0, min: 0 },
  shippingCharge: { type: Number, default: 0, min: 0 },
  itemTotal: { type: Number, default: 0 }
}, { _id: true });

const MarketplaceOrderSchema = new mongoose.Schema({
  channel: { type: String, enum: ORDER_CHANNELS, required: true, index: true },
  externalOrderId: { type: String, required: true, trim: true },

  orderDate: { type: Date, index: true },
  dispatchBy: Date,

  status: { type: String, enum: ORDER_STATUSES, default: 'NEW', index: true },
  paymentMethod: { type: String, enum: PAYMENT_METHODS, default: 'PREPAID' },
  fulfillment: { type: String, trim: true },
  // Amazon/Flipkart issue the buyer's GST invoice; keep its number for reference (we don't create PIs/invoices for them)
  marketplaceInvoiceNo: { type: String, trim: true },
  courier: { type: String, trim: true },
  trackingId: { type: String, trim: true },

  customer: AddressSchema,
  items: { type: [OrderItemSchema], default: [] },

  currency: { type: String, default: 'INR' },
  orderTotal: { type: Number, default: 0 },

  notes: String,
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

MarketplaceOrderSchema.index({ channel: 1, externalOrderId: 1 }, { unique: true });

module.exports = mongoose.model('MarketplaceOrder', MarketplaceOrderSchema);
module.exports.ORDER_CHANNELS = ORDER_CHANNELS;
module.exports.ORDER_STATUSES = ORDER_STATUSES;
module.exports.PAYMENT_METHODS = PAYMENT_METHODS;
