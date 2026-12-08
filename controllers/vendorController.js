const Vendor = require('../models/Vendor');
const PurchaseOrder = require('../models/PurchaseOrder');
const VendorPayment = require('../models/VendorPayment');
const User = require('../models/User');
const { describePaymentBill } = require('../utils/billLabel');

// Blank/invalid input means "due immediately" (0 days)
const parsePaymentTermDays = (value) => {
  const days = Math.floor(Number(value));
  if (!Number.isFinite(days) || days < 0) return 0;
  return Math.min(days, 365);
};


// LIST
exports.index = async (req, res) => {
  try {

    let page = parseInt(req.query.page) || 1;
    let limit = parseInt(req.query.limit) || 10;
    const search = (req.query.search || '').trim();

    const filter = {};

    if (search) {
      filter.name = new RegExp(search, 'i');
    }

    const total = await Vendor.countDocuments(filter);

    const vendors = await Vendor.find(filter)
      .populate('createdBy', 'fullName name')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    res.render('vendors/index', {
      vendors,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      query: req.query,
      user: req.session.user,
      activePage: 'vendors'
    });

  } catch (err) {
    console.error('vendors.index error', err);
    res.status(500).send('Server error');
  }
};


// VIEW DETAILS
exports.view = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.params.id)
      .populate('createdBy', 'fullName name')
      .populate('updatedBy', 'fullName name')
      .lean();

    if (!vendor) {
      return res.redirect('/purchasing/vendors');
    }

    // Fetch recent purchase orders for this vendor
    const purchaseOrders = await PurchaseOrder.find({ vendor: vendor._id })
      .populate('createdBy', 'fullName name')
      .sort({ purchaseDate: -1, createdAt: -1 })
      .limit(20)
      .lean();

    // Fetch recent payments for this vendor
    const payments = await VendorPayment.find({ vendor: vendor._id })
      .populate('purchaseOrder')
      .populate('createdBy', 'fullName name')
      .sort({ paymentDate: -1, createdAt: -1 })
      .limit(20)
      .lean();

    payments.forEach(p => {
      const bill = describePaymentBill(p);
      p.billLabel = bill?.label || '';
      p.billType = bill?.type || '';
    });

    // Calculate metrics
    const totalPosCount = await PurchaseOrder.countDocuments({ vendor: vendor._id });
    const allPos = await PurchaseOrder.find({ vendor: vendor._id, status: { $nin: ['DRAFT', 'CANCELLED'] } }).select('totalAmount receivedAmount').lean();
    const totalPoValue = allPos.reduce((sum, p) => sum + Number(p.totalAmount || 0), 0);
    const totalReceivedValue = allPos.reduce((sum, p) => sum + Number(p.receivedAmount || 0), 0);

    const allPayments = await VendorPayment.find({ vendor: vendor._id }).select('amount').lean();
    const totalPaymentsValue = allPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);

    res.render('vendors/view', {
      vendor,
      purchaseOrders,
      payments,
      totalPosCount,
      totalPoValue,
      totalReceivedValue,
      totalPaymentsValue,
      user: req.session.user,
      activePage: 'vendors',
      showBack: true
    });
  } catch (err) {
    console.error('vendors.view error', err);
    res.redirect('/purchasing/vendors');
  }
};


// NEW FORM
exports.newForm = (req, res) => {

  res.render('vendors/form', {
    mode: 'create',
    vendor: {},
    user: req.session.user,
    activePage: 'vendors',
    showBack: true
  });

};


// CREATE
exports.create = async (req, res) => {
  try {

    const { name, contactPerson, phone, email, gstin, address, isActive, paymentTermDays } = req.body;
    const createdBy = req.session?.user?.id || req.session?.user?._id || null;

    const vendorData = {
      name,
      contactPerson: (contactPerson || '').trim(),
      phone,
      email,
      gstin,
      address,
      paymentTermDays: parsePaymentTermDays(paymentTermDays),
      isActive: !!isActive
    };

    if (createdBy) {
      vendorData.createdBy = createdBy;
    }

    await Vendor.create(vendorData);

    res.redirect('/purchasing/vendors');

  } catch (err) {
    console.error('vendors.create error', err);
    res.redirect('/purchasing/vendors/new');
  }
};


// EDIT FORM
exports.editForm = async (req, res) => {
  try {

    const vendor = await Vendor.findById(req.params.id).lean();

    if (!vendor) return res.redirect('/purchasing/vendors');

    res.render('vendors/form', {
      mode: 'edit',
      vendor,
      user: req.session.user,
      activePage: 'vendors',
      showBack: true
    });

  } catch (err) {
    console.error(err);
    res.redirect('/purchasing/vendors');
  }
};


// UPDATE
exports.update = async (req, res) => {
  try {

    const { name, contactPerson, phone, email, gstin, address, isActive, paymentTermDays } = req.body;
    const updatedBy = req.session?.user?.id || req.session?.user?._id || null;

    const updateData = {
      name,
      contactPerson: (contactPerson || '').trim(),
      phone,
      email,
      gstin,
      address,
      paymentTermDays: parsePaymentTermDays(paymentTermDays),
      isActive: !!isActive
    };

    if (updatedBy) {
      updateData.updatedBy = updatedBy;
    }

    await Vendor.findByIdAndUpdate(
      req.params.id,
      updateData,
      { runValidators: true }
    );

    res.redirect(`/purchasing/vendors/${req.params.id}`);

  } catch (err) {
    console.error(err);
    res.redirect(`/purchasing/vendors/${req.params.id}/edit`);
  }
};


// DELETE
exports.destroy = async (req, res) => {
  try {

    await Vendor.findByIdAndDelete(req.params.id);

  } catch (err) {
    console.error(err);
  }

  res.redirect('/purchasing/vendors');
};