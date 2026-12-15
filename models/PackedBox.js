const mongoose = require('mongoose');

// SINGLE = standard box with exactly one chair; CUSTOM = large box with several chairs (models/colours can be mixed)
const BOX_TYPES = ['SINGLE', 'CUSTOM'];
const BOX_STATUSES = ['IN_STOCK', 'DISPATCHED'];

const BoxItemSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'Chair', required: true },
  colorId: { type: mongoose.Schema.Types.ObjectId, required: true },
  quantity: { type: Number, required: true, min: 1 }
}, { _id: false });

const PackedBoxSchema = new mongoose.Schema({
  boxNo: { type: String, required: true, unique: true, trim: true },
  boxType: { type: String, enum: BOX_TYPES, required: true, index: true },
  items: {
    type: [BoxItemSchema],
    validate: { validator: (v) => Array.isArray(v) && v.length > 0, message: 'A box needs at least one chair' }
  },
  totalChairs: { type: Number, required: true, min: 1 },

  dimensions: { type: String, trim: true },
  weightKg: { type: Number, min: 0 },

  status: { type: String, enum: BOX_STATUSES, default: 'IN_STOCK', index: true },
  dispatch: { type: mongoose.Schema.Types.ObjectId, ref: 'Dispatch', default: null },

  packedAt: { type: Date, default: Date.now },
  notes: String,
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

PackedBoxSchema.index({ status: 1, 'items.product': 1, 'items.colorId': 1 });

module.exports = mongoose.model('PackedBox', PackedBoxSchema);
module.exports.BOX_TYPES = BOX_TYPES;
module.exports.BOX_STATUSES = BOX_STATUSES;
