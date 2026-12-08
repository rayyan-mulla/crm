// controllers/vendorPaymentController.js

const VendorPayment = require('../models/VendorPayment');
const Vendor = require('../models/Vendor');
const PurchaseOrder = require('../models/PurchaseOrder');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { serviceBillLabel, describePaymentBill } = require('../utils/billLabel');

const PAYMENT_METHODS = ['cash', 'bank', 'upi', 'cheque'];
const PAYMENT_METHOD_LABELS = { cash: 'Cash', bank: 'Bank Transfer', upi: 'UPI', cheque: 'Cheque' };
const BILL_STATUSES = ['PENDING', 'UNPAID', 'PARTIAL', 'PAID'];
const BILL_STATUS_LABELS = { PENDING: 'Pending (Unpaid + Partial)', UNPAID: 'Unpaid', PARTIAL: 'Partial', PAID: 'Paid' };
const BILL_TYPES = ['Material Bill', 'Service Bill'];
const LINK_TYPES = { bill: 'Against Bill / PO', onaccount: 'On Account' };
const ENTRY_TYPES = { bill: 'Bills', payment: 'Payments' };
const SORT_OPTIONS = {
  date_desc: 'Newest first',
  date_asc: 'Oldest first',
  amount_desc: 'Amount: high to low',
  amount_asc: 'Amount: low to high',
  due_desc: 'Balance due: high to low'
};
const AGEING_BUCKETS = {
  today: 'Due today',
  '1_30': '1–30 days overdue',
  '31_60': '31–60 days overdue',
  '61_90': '61–90 days overdue',
  '90_plus': '90+ days overdue'
};
const TABS = ['bills', 'due', 'payments', 'ledger'];
const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;
const EXPORT_FORMATS = ['excel', 'csv', 'pdf'];
const MAX_BULK_ITEMS = 200;

const roundTo = (value, decimals = 2) => {
  const factor = 10 ** decimals;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
};

// Calendar day index in IST, used to compare due dates by day rather than by time
function istDayNumber(value) {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : Math.floor((time + IST_OFFSET_MS) / DAY_MS);
}

function addDays(value, days) {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : new Date(time + days * DAY_MS);
}

const termDaysOf = (vendor) => Math.max(0, Math.floor(Number(vendor?.paymentTermDays) || 0));

/**
 * Generate sequential payment numbers: VP-MM-YYYY-001, VP-MM-YYYY-002, ...
 */
async function generatePaymentNumbers(count = 1) {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const year = now.getFullYear();
  const prefix = `VP-${month}-${year}-`;

  const lastPayment = await VendorPayment.findOne({
    paymentNumber: { $regex: `^${prefix}` }
  })
    .sort({ paymentNumber: -1 })
    .select('paymentNumber')
    .lean();

  let nextSeq = 1;
  if (lastPayment?.paymentNumber) {
    const lastSeq = parseInt(lastPayment.paymentNumber.split('-').pop(), 10);
    if (!isNaN(lastSeq)) {
      nextSeq = lastSeq + 1;
    }
  }

  return Array.from({ length: count }, (_, i) => `${prefix}${String(nextSeq + i).padStart(3, '0')}`);
}

async function generatePaymentNumber() {
  const [paymentNumber] = await generatePaymentNumbers(1);
  return paymentNumber;
}

/**
 * Retrieve all bills generated from purchase order deliveries/validations.
 * Each validation receipt represents one distinct Bill from the vendor.
 */
async function getVendorBills(vendorId = null) {
  const poFilter = { status: { $nin: ['DRAFT', 'CANCELLED'] } };
  if (vendorId) {
    poFilter.vendor = vendorId;
  }

  const purchaseOrders = await PurchaseOrder.find(poFilter)
    .populate('vendor')
    .sort({ purchaseDate: 1, createdAt: 1 })
    .lean();

  const paymentFilter = vendorId ? { vendor: vendorId } : {};
  const payments = await VendorPayment.find(paymentFilter).sort({ paymentDate: 1, createdAt: 1 }).lean();

  const vendors = await Vendor.find(vendorId ? { _id: vendorId } : {}).lean();
  const vendorMap = new Map();
  vendors.forEach(v => vendorMap.set(v._id.toString(), v));

  const bills = [];

  for (const po of purchaseOrders) {
    const vendorTermDays = termDaysOf(po.vendor);
    const serviceTotal = (po.items || [])
      .filter(i => i.itemType === 'service')
      .reduce((sum, i) => roundTo(sum + (i.totalCost || 0)), 0);

    // 1. Material bills from physical deliveries (receiptHistory)
    if (Array.isArray(po.receiptHistory) && po.receiptHistory.length > 0) {
      po.receiptHistory.forEach((receipt, rIdx) => {
        const billNo = receipt.billNumber || `${po.purchaseNumber}-R${rIdx + 1}`;
        const billAmount = roundTo(Number(receipt.receivedAmount || 0));
        // Receipts validated before payment terms existed fall back to the vendor's current terms
        const paymentTermDays = receipt.dueDate ? Number(receipt.paymentTermDays || 0) : vendorTermDays;
        const dueDate = receipt.dueDate || addDays(receipt.receivedAt || po.purchaseDate || po.createdAt, vendorTermDays);

        bills.push({
          billKey: `${po._id}_receipt_${rIdx}`,
          purchaseOrderId: po._id,
          poNumber: po.purchaseNumber,
          receiptIndex: rIdx,
          billNumber: billNo,
          invoiceNumber: receipt.billNumber || null,
          billLabel: receipt.billNumber || `Receipt ${rIdx + 1}`,
          billDate: receipt.receivedAt || po.purchaseDate,
          vendor: po.vendor,
          vendorId: (po.vendor?._id || po.vendor).toString(),
          vendorName: po.vendor?.name || '-',
          billAmount,
          paidAmount: 0,
          pendingAmount: billAmount,
          type: 'Material Bill',
          itemCount: (receipt.items || []).length,
          paymentTermDays,
          dueDate
        });
      });
    } else {
      // Legacy PO without receiptHistory: only if physical material was received
      const materialAmount = roundTo(Number(po.receivedAmount || 0) - serviceTotal);
      if (materialAmount > 0) {
        const billNo = po.billNumber || po.purchaseNumber;
        bills.push({
          billKey: `${po._id}_legacy`,
          purchaseOrderId: po._id,
          poNumber: po.purchaseNumber,
          receiptIndex: 0,
          billNumber: billNo,
          invoiceNumber: po.billNumber || null,
          billLabel: po.billNumber || 'Material Receipt',
          billDate: po.receivedAt || po.purchaseDate,
          vendor: po.vendor,
          vendorId: (po.vendor?._id || po.vendor).toString(),
          vendorName: po.vendor?.name || '-',
          billAmount: materialAmount,
          paidAmount: 0,
          pendingAmount: materialAmount,
          type: 'Material Bill',
          itemCount: (po.items || []).filter(i => i.itemType !== 'service').length,
          paymentTermDays: vendorTermDays,
          dueDate: addDays(po.receivedAt || po.purchaseDate || po.createdAt, vendorTermDays)
        });
      }
    }

    // 2. Service bills (Seat Making)
    if (serviceTotal > 0) {
      const billNo = po.billNumber ? `${po.billNumber} (Service)` : `${po.purchaseNumber} (Service)`;
      // Service bills follow the PO's first validation. Services-only POs are auto-validated on save,
      // so they use the terms locked on the PO (or the PO date for older records).
      const firstReceipt = (po.receiptHistory || [])[0];
      const isServiceOnly = !(po.items || []).some(i => i.itemType !== 'service');
      let serviceTermDays = vendorTermDays;
      let serviceDueDate = null;
      if (firstReceipt) {
        serviceTermDays = firstReceipt.dueDate ? Number(firstReceipt.paymentTermDays || 0) : vendorTermDays;
        serviceDueDate = firstReceipt.dueDate || addDays(firstReceipt.receivedAt, vendorTermDays);
      } else if (po.paymentDueDate) {
        serviceTermDays = Number(po.paymentTermDays || 0);
        serviceDueDate = po.paymentDueDate;
      } else if (po.receivedAt) {
        serviceDueDate = addDays(po.receivedAt, vendorTermDays);
      } else if (isServiceOnly) {
        serviceDueDate = addDays(po.purchaseDate || po.createdAt, vendorTermDays);
      }
      bills.push({
        billKey: `${po._id}_service`,
        purchaseOrderId: po._id,
        poNumber: po.purchaseNumber,
        receiptIndex: -1,
        billNumber: billNo,
        invoiceNumber: null,
        billLabel: serviceBillLabel(po),
        billDate: po.purchaseDate,
        vendor: po.vendor,
        vendorId: (po.vendor?._id || po.vendor).toString(),
        vendorName: po.vendor?.name || '-',
        billAmount: serviceTotal,
        paidAmount: 0,
        pendingAmount: serviceTotal,
        type: 'Service Bill',
        itemCount: (po.items || []).filter(i => i.itemType === 'service').length,
        paymentTermDays: serviceTermDays,
        dueDate: serviceDueDate
      });
    }
  }

  // Group bills by vendor to allocate payments
  const billsByVendor = new Map();
  for (const b of bills) {
    if (!billsByVendor.has(b.vendorId)) {
      billsByVendor.set(b.vendorId, []);
    }
    billsByVendor.get(b.vendorId).push(b);
  }

  for (const [vId, vBills] of billsByVendor.entries()) {
    const vPayments = payments.filter(p => (p.vendor?._id || p.vendor).toString() === vId);

    // 1. Allocate bill-specific payments
    for (const pay of vPayments) {
      if (pay.purchaseOrder) {
        const matchedBill = vBills.find(b =>
          b.purchaseOrderId.toString() === pay.purchaseOrder.toString() &&
          (b.receiptIndex === pay.receiptIndex || (pay.billNumber && b.billNumber === pay.billNumber))
        );
        if (matchedBill) {
          const alloc = Math.min(matchedBill.pendingAmount, Number(pay.amount || 0));
          matchedBill.paidAmount = roundTo(matchedBill.paidAmount + alloc);
          matchedBill.pendingAmount = Math.max(0, roundTo(matchedBill.billAmount - matchedBill.paidAmount));
          pay._allocated = true;
        }
      }
    }

    // 2. Allocate general / on-account payments in FIFO order across remaining pending bills
    for (const pay of vPayments) {
      if (!pay._allocated) {
        let unalloc = Number(pay.amount || 0);
        for (const b of vBills) {
          if (unalloc <= 0) break;
          if (b.pendingAmount <= 0) continue;
          const alloc = Math.min(b.pendingAmount, unalloc);
          b.paidAmount = roundTo(b.paidAmount + alloc);
          b.pendingAmount = Math.max(0, roundTo(b.billAmount - b.paidAmount));
          unalloc = roundTo(unalloc - alloc);
        }
      }
    }

    // 3. Update status label based on actual payments
    vBills.forEach(b => {
      b.status = b.pendingAmount <= 0 ? 'PAID' : (b.paidAmount > 0 ? 'PARTIAL' : 'UNPAID');
    });
  }

  // Bills move to "Due Payments" once their due date (IST calendar day) has arrived
  const todayDay = istDayNumber(new Date());
  bills.forEach(b => {
    const dueDay = b.dueDate ? istDayNumber(b.dueDate) : null;
    b.overdueDays = dueDay === null ? null : todayDay - dueDay;
    b.isDue = b.pendingAmount > 0 && b.overdueDays !== null && b.overdueDays >= 0;
  });

  // Sort bills newest first for display
  bills.sort((a, b) => new Date(b.billDate) - new Date(a.billDate));

  return bills;
}

// ---------- Filtering helpers ----------

const firstValue = (value) => (Array.isArray(value) ? value[0] : value);

function parseFilterDate(value, endOfDay = false) {
  const str = String(firstValue(value) || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
  // Day boundaries are interpreted in IST, matching how dates are displayed
  const date = new Date(`${str}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+05:30`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseFilterAmount(value) {
  const str = String(firstValue(value) ?? '').trim();
  if (str === '') return null;
  const num = Number(str);
  return Number.isFinite(num) ? num : null;
}

function normalizeFilters(query = {}) {
  const pick = (key) => String(firstValue(query[key]) || '').trim();
  const vendor = pick('vendor');
  const tab = pick('tab');
  const billStatus = pick('billStatus');
  const billType = pick('billType');
  const paymentMethod = pick('paymentMethod');
  const linkType = pick('linkType');
  const entryType = pick('entryType');
  const ageing = pick('ageing');
  const sort = pick('sort');
  const activeTab = TABS.includes(tab) ? tab : 'bills';

  return {
    tab: activeTab,
    vendor: mongoose.isValidObjectId(vendor) ? vendor : '',
    search: pick('search').toLowerCase(),
    from: parseFilterDate(query.fromDate),
    to: parseFilterDate(query.toDate, true),
    minAmount: parseFilterAmount(query.minAmount),
    maxAmount: parseFilterAmount(query.maxAmount),
    billStatus: BILL_STATUSES.includes(billStatus) ? billStatus : '',
    billType: BILL_TYPES.includes(billType) ? billType : '',
    paymentMethod: PAYMENT_METHODS.includes(paymentMethod) ? paymentMethod : '',
    linkType: LINK_TYPES[linkType] ? linkType : '',
    entryType: ENTRY_TYPES[entryType] ? entryType : '',
    ageing: AGEING_BUCKETS[ageing] ? ageing : '',
    // Due Payments default to the most overdue bills first
    sort: SORT_OPTIONS[sort] ? sort : (activeTab === 'due' ? 'date_asc' : 'date_desc')
  };
}

function matchesSearch(search, fields) {
  if (!search) return true;
  return fields.some(v => v !== undefined && v !== null && String(v).toLowerCase().includes(search));
}

function inDateRange(value, filters) {
  if (!filters.from && !filters.to) return true;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  if (filters.from && date < filters.from) return false;
  if (filters.to && date > filters.to) return false;
  return true;
}

function inAmountRange(value, filters) {
  const amount = Number(value || 0);
  if (filters.minAmount !== null && amount < filters.minAmount) return false;
  if (filters.maxAmount !== null && amount > filters.maxAmount) return false;
  return true;
}

function matchesBillStatus(bill, status) {
  if (!status) return true;
  if (status === 'PENDING') return bill.pendingAmount > 0;
  return bill.status === status;
}

function matchesAgeing(bill, ageing) {
  if (!ageing) return true;
  const days = bill.overdueDays;
  if (ageing === 'today') return days === 0;
  if (ageing === '1_30') return days >= 1 && days <= 30;
  if (ageing === '31_60') return days >= 31 && days <= 60;
  if (ageing === '61_90') return days >= 61 && days <= 90;
  return days > 90;
}

function matchesLinkType(payment, linkType) {
  if (!linkType) return true;
  const linked = !!(payment.purchaseOrder || payment.billNumber);
  return linkType === 'bill' ? linked : !linked;
}

function sortRows(rows, sort, { dateKey, amountKey, dueKey }) {
  const time = (v) => {
    const t = new Date(v).getTime();
    return Number.isNaN(t) ? 0 : t;
  };
  const comparators = {
    date_desc: (a, b) => time(b[dateKey]) - time(a[dateKey]),
    date_asc: (a, b) => time(a[dateKey]) - time(b[dateKey]),
    amount_desc: (a, b) => Number(b[amountKey] || 0) - Number(a[amountKey] || 0),
    amount_asc: (a, b) => Number(a[amountKey] || 0) - Number(b[amountKey] || 0),
    due_desc: dueKey ? (a, b) => Number(b[dueKey] || 0) - Number(a[dueKey] || 0) : null
  };
  return [...rows].sort(comparators[sort] || comparators.date_desc);
}

// Bills as debits, payments as credits, with a running balance in chronological order
function buildLedger(bills, payments) {
  const ledger = [];

  bills.forEach(b => {
    ledger.push({
      date: b.billDate,
      type: b.type,
      ref: b.billLabel,
      poNumber: b.poNumber,
      vendor: b.vendorName,
      vendorId: b.vendorId,
      debit: b.billAmount,
      credit: 0,
      id: b.purchaseOrderId,
      source: 'bill'
    });
  });

  payments.forEach(p => {
    ledger.push({
      date: p.paymentDate,
      type: 'Payment',
      ref: p.billLabel ? `${p.billLabel} (${p.reference || p.paymentNumber || 'PAY'})` : (p.reference || p.paymentNumber || 'PAY'),
      poNumber: p.purchaseOrder?.purchaseNumber || '-',
      vendor: p.vendor?.name || '-',
      vendorId: p.vendor?._id,
      debit: 0,
      credit: p.amount,
      id: p._id,
      source: 'payment',
      paymentMethod: p.paymentMethod
    });
  });

  ledger.sort((a, b) => new Date(a.date) - new Date(b.date));

  let balance = 0;
  return ledger.map(l => {
    balance = roundTo(balance + (l.debit - l.credit));
    return { ...l, balance };
  });
}

/**
 * Loads bills, payments and ledger for the vendor payments page/exports
 * and applies all filters from the query string.
 */
async function buildVendorPaymentData(query = {}) {
  const filters = normalizeFilters(query);
  const vendorId = filters.vendor || null;

  const [vendors, allBills, allPayments] = await Promise.all([
    Vendor.find({ isActive: true }).sort({ name: 1 }).lean(),
    getVendorBills(vendorId),
    VendorPayment.find(vendorId ? { vendor: vendorId } : {})
      .populate('vendor')
      .populate('purchaseOrder')
      .populate('createdBy', 'fullName name')
      .sort({ paymentDate: -1, createdAt: -1 })
      .lean()
  ]);

  allPayments.forEach(p => {
    const bill = describePaymentBill(p);
    p.billLabel = bill?.label || '';
    p.billType = bill?.type || '';
  });

  // Running balance is computed on the unfiltered ledger so filtering doesn't distort it
  const fullLedger = buildLedger(allBills, allPayments);

  const bills = sortRows(
    allBills.filter(b =>
      matchesSearch(filters.search, [b.billLabel, b.billNumber, b.poNumber, b.vendorName]) &&
      inDateRange(b.billDate, filters) &&
      inAmountRange(b.billAmount, filters) &&
      matchesBillStatus(b, filters.billStatus) &&
      (!filters.billType || b.type === filters.billType)
    ),
    filters.sort,
    { dateKey: 'billDate', amountKey: 'billAmount', dueKey: 'pendingAmount' }
  );

  // Date and amount filters apply to the due date and the outstanding amount here
  const dueBills = sortRows(
    allBills.filter(b =>
      b.isDue &&
      matchesSearch(filters.search, [b.billLabel, b.billNumber, b.poNumber, b.vendorName]) &&
      inDateRange(b.dueDate, filters) &&
      inAmountRange(b.pendingAmount, filters) &&
      (!filters.billType || b.type === filters.billType) &&
      matchesAgeing(b, filters.ageing)
    ),
    filters.sort,
    { dateKey: 'dueDate', amountKey: 'pendingAmount' }
  );

  const payments = sortRows(
    allPayments.filter(p =>
      matchesSearch(filters.search, [
        p.paymentNumber,
        p.billNumber,
        p.billLabel,
        p.reference,
        p.notes,
        p.purchaseOrder?.purchaseNumber,
        p.vendor?.name
      ]) &&
      inDateRange(p.paymentDate, filters) &&
      inAmountRange(p.amount, filters) &&
      (!filters.paymentMethod || (p.paymentMethod || 'cash') === filters.paymentMethod) &&
      matchesLinkType(p, filters.linkType)
    ),
    filters.sort,
    { dateKey: 'paymentDate', amountKey: 'amount' }
  );

  const ledger = fullLedger.filter(l =>
    matchesSearch(filters.search, [l.ref, l.poNumber, l.vendor]) &&
    inDateRange(l.date, filters) &&
    inAmountRange(l.debit || l.credit, filters) &&
    (!filters.entryType || l.source === filters.entryType)
  );

  const sum = (rows, key) => roundTo(rows.reduce((s, r) => s + Number(r[key] || 0), 0));

  const summary = {
    totalBilled: sum(bills, 'billAmount'),
    totalPaidOnBills: sum(bills, 'paidAmount'),
    totalOutstanding: sum(bills, 'pendingAmount'),
    pendingBillsCount: bills.filter(b => b.pendingAmount > 0).length,
    totalDueNow: sum(dueBills, 'pendingAmount'),
    dueBillsCount: dueBills.length,
    totalPaymentsAmount: sum(payments, 'amount'),
    paymentsCount: payments.length
  };

  const currentVendor = vendorId
    ? vendors.find(v => v._id.toString() === vendorId) || null
    : null;

  return { filters, vendors, bills, dueBills, payments, ledger, summary, currentVendor };
}

// 🔹 INDEX (BILLS, PAYMENTS & LEDGER)
exports.index = async (req, res) => {
  try {
    const { filters, vendors, bills, dueBills, payments, ledger, summary, currentVendor } =
      await buildVendorPaymentData(req.query);

    res.render('vendorPayments/index', {
      ledger,
      bills,
      dueBills,
      payments,
      vendors,
      selectedVendor: filters.vendor,
      currentVendor,
      vendorBalance: summary.totalOutstanding,
      totalPaymentsAmount: summary.totalPaymentsAmount,
      paymentsCount: summary.paymentsCount,
      summary,
      filters,
      activeTab: filters.tab,
      filterOptions: {
        paymentMethods: PAYMENT_METHOD_LABELS,
        billStatuses: BILL_STATUS_LABELS,
        billTypes: BILL_TYPES,
        linkTypes: LINK_TYPES,
        entryTypes: ENTRY_TYPES,
        ageingBuckets: AGEING_BUCKETS,
        sortOptions: SORT_OPTIONS
      },
      query: req.query,
      user: req.session.user,
      activePage: 'vendorPayments'
    });
  } catch (err) {
    console.error('vendorPayment.index error:', err);
    res.status(500).send('Server Error');
  }
};

// 🔹 API: GET BILLS BY VENDOR (FOR DYNAMIC DROPDOWN)
exports.getBillsByVendor = async (req, res) => {
  try {
    const bills = await getVendorBills(req.params.vendorId);
    res.json({ success: true, bills });
  } catch (err) {
    console.error('getBillsByVendor error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch vendor bills.' });
  }
};

// 🔹 NEW FORM
exports.newForm = async (req, res) => {
  try {
    const vendors = await Vendor.find({ isActive: true }).sort({ name: 1 }).lean();
    const selectedVendor = req.query.vendor || '';
    const selectedPo = req.query.po || '';
    const selectedReceipt = req.query.receipt !== undefined && req.query.receipt !== '' ? Number(req.query.receipt) : null;
    const selectedBill = req.query.bill || '';

    let bills = [];
    if (selectedVendor) {
      bills = await getVendorBills(selectedVendor);
    }

    res.render('vendorPayments/form', {
      vendors,
      bills,
      selectedVendor,
      selectedPo,
      selectedReceipt,
      selectedBill,
      payment: null,
      mode: 'create',
      user: req.session.user,
      activePage: 'vendorPayments',
      showBack: true
    });
  } catch (err) {
    console.error('vendorPayment.newForm error:', err);
    res.status(500).send('Server Error');
  }
};

// 🔹 CREATE PAYMENT
exports.create = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const {
      vendor,
      purchaseOrder,
      receiptIndex,
      billNumber,
      amount,
      paymentDate,
      paymentMethod,
      reference,
      notes
    } = req.body;

    const amt = Number(amount);
    const paymentNumber = await generatePaymentNumber();

    const paymentData = {
      vendor,
      paymentNumber,
      amount: amt,
      paymentDate,
      paymentMethod,
      reference,
      notes
    };

    const userId = req.session?.user?.id || req.session?.user?._id || null;
    if (userId) {
      paymentData.createdBy = userId;
    }

    if (purchaseOrder) {
      paymentData.purchaseOrder = purchaseOrder;
    }
    if (receiptIndex !== undefined && receiptIndex !== '' && !Number.isNaN(Number(receiptIndex))) {
      paymentData.receiptIndex = Number(receiptIndex);
    }
    if (billNumber) {
      paymentData.billNumber = billNumber.trim();
    }

    await VendorPayment.create([paymentData], { session });

    await Vendor.findByIdAndUpdate(
      vendor,
      { $inc: { balance: -amt } },
      { session }
    );

    await session.commitTransaction();
    session.endSession();

    res.redirect('/purchasing/vendor-payments');
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    console.error('vendorPayment.create error:', err);
    res.redirect('/purchasing/vendor-payments/new');
  }
};

// 🔹 VIEW
exports.view = async (req, res) => {
  try {
    const payment = await VendorPayment.findById(req.params.id)
      .populate('vendor')
      .populate('purchaseOrder')
      .populate('createdBy', 'name')
      .populate('updatedBy', 'name')
      .lean();

    if (!payment) {
      return res.redirect('/purchasing/vendor-payments');
    }

    const bill = describePaymentBill(payment);
    payment.billLabel = bill?.label || '';
    payment.billType = bill?.type || '';

    res.render('vendorPayments/view', {
      payment,
      user: req.session.user,
      activePage: 'vendorPayments'
    });
  } catch (err) {
    console.error('vendorPayment.view error:', err);
    res.redirect('/purchasing/vendor-payments');
  }
};

// 🔹 EDIT FORM
exports.editForm = async (req, res) => {
  try {
    const payment = await VendorPayment.findById(req.params.id).lean();
    if (!payment) {
      return res.redirect('/purchasing/vendor-payments');
    }

    const vendors = await Vendor.find({ isActive: true }).sort({ name: 1 }).lean();
    const vendorId = payment.vendor?._id || payment.vendor;
    const bills = vendorId ? await getVendorBills(vendorId) : [];

    res.render('vendorPayments/form', {
      vendors,
      bills,
      selectedVendor: String(vendorId || ''),
      selectedPo: String(payment.purchaseOrder || ''),
      selectedReceipt: payment.receiptIndex !== undefined ? payment.receiptIndex : null,
      selectedBill: payment.billNumber || '',
      payment,
      mode: 'edit',
      user: req.session.user,
      activePage: 'vendorPayments'
    });
  } catch (err) {
    console.error('vendorPayment.editForm error:', err);
    res.redirect('/purchasing/vendor-payments');
  }
};

// 🔹 UPDATE
exports.update = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const payment = await VendorPayment.findById(req.params.id).session(session);
    if (!payment) {
      await session.abortTransaction();
      session.endSession();
      return res.redirect('/purchasing/vendor-payments');
    }

    // reverse old amount on vendor balance
    await Vendor.findByIdAndUpdate(
      payment.vendor,
      { $inc: { balance: payment.amount } },
      { session }
    );

    const newAmount = Number(req.body.amount);

    payment.vendor = req.body.vendor || payment.vendor;
    payment.amount = newAmount;
    payment.paymentDate = req.body.paymentDate;
    payment.paymentMethod = req.body.paymentMethod;
    payment.reference = req.body.reference;
    payment.notes = req.body.notes;
    payment.purchaseOrder = req.body.purchaseOrder || undefined;
    payment.receiptIndex = req.body.receiptIndex !== undefined && req.body.receiptIndex !== ''
      ? Number(req.body.receiptIndex)
      : undefined;
    payment.billNumber = req.body.billNumber ? req.body.billNumber.trim() : undefined;
    const updateUserId = req.session?.user?.id || req.session?.user?._id || null;
    if (updateUserId) {
      payment.updatedBy = updateUserId;
    }

    await payment.save({ session });

    // apply new amount on vendor balance
    await Vendor.findByIdAndUpdate(
      payment.vendor,
      { $inc: { balance: -newAmount } },
      { session }
    );

    await session.commitTransaction();
    session.endSession();

    res.redirect('/purchasing/vendor-payments');
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    console.error('vendorPayment.update error:', err);
    res.redirect(`/purchasing/vendor-payments/${req.params.id}/edit`);
  }
};

// 🔹 DELETE
exports.delete = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const payment = await VendorPayment.findById(req.params.id).session(session);
    if (!payment) {
      await session.abortTransaction();
      session.endSession();
      return res.redirect('/purchasing/vendor-payments');
    }

    await Vendor.findByIdAndUpdate(
      payment.vendor,
      { $inc: { balance: payment.amount } },
      { session }
    );

    await VendorPayment.findByIdAndDelete(req.params.id, { session });

    await session.commitTransaction();
    session.endSession();

    res.redirect('/purchasing/vendor-payments');
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    console.error('vendorPayment.delete error:', err);
    res.redirect('/purchasing/vendor-payments');
  }
};

// ---------- Bulk actions ----------

const toIdArray = (value) => (Array.isArray(value) ? value : (value ? [value] : []));

// 🔹 BULK PAY (record payments for multiple bills at once)
exports.bulkPay = async (req, res) => {
  const { items, paymentDate, paymentMethod, reference, notes } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ success: false, error: 'Select at least one bill to pay.' });
  }
  if (items.length > MAX_BULK_ITEMS) {
    return res.status(400).json({ success: false, error: `You can pay at most ${MAX_BULK_ITEMS} bills at once.` });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(paymentDate || '')) || Number.isNaN(new Date(paymentDate).getTime())) {
    return res.status(400).json({ success: false, error: 'A valid payment date is required.' });
  }

  const method = paymentMethod || 'cash';
  if (!PAYMENT_METHODS.includes(method)) {
    return res.status(400).json({ success: false, error: 'Invalid payment method.' });
  }

  const errors = [];
  const seenKeys = new Set();
  const requested = items.map((item, i) => {
    const billKey = String(item?.billKey || '');
    const vendorId = String(item?.vendorId || '');
    const amount = roundTo(Number(item?.amount));

    if (!billKey || !mongoose.isValidObjectId(vendorId)) {
      errors.push(`Row ${i + 1}: invalid bill selection.`);
    } else if (seenKeys.has(billKey)) {
      errors.push(`Row ${i + 1}: bill selected more than once.`);
    } else if (!Number.isFinite(amount) || amount <= 0) {
      errors.push(`Row ${i + 1}: amount must be greater than zero.`);
    }
    seenKeys.add(billKey);
    return { billKey, vendorId, amount };
  });

  if (errors.length) {
    return res.status(400).json({ success: false, error: 'Some bills could not be paid.', errors });
  }

  // Re-compute pending amounts server-side so stale pages can't overpay a bill
  const vendorIds = [...new Set(requested.map(r => r.vendorId))];
  const billsByVendor = new Map(
    await Promise.all(vendorIds.map(async vId => [vId, await getVendorBills(vId)]))
  );

  const resolved = [];
  requested.forEach((r, i) => {
    const bill = (billsByVendor.get(r.vendorId) || []).find(b => b.billKey === r.billKey);
    if (!bill) {
      errors.push(`Row ${i + 1}: bill not found for the selected vendor.`);
      return;
    }
    if (r.amount > roundTo(bill.pendingAmount) + 0.001) {
      errors.push(`${bill.billLabel} (${bill.poNumber}): amount ₹${r.amount.toFixed(2)} exceeds balance due ₹${Number(bill.pendingAmount).toFixed(2)}.`);
      return;
    }
    resolved.push({ bill, amount: r.amount });
  });

  if (errors.length) {
    return res.status(400).json({ success: false, error: 'Some bills could not be paid.', errors });
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const paymentNumbers = await generatePaymentNumbers(resolved.length);
    const userId = req.session?.user?.id || req.session?.user?._id || null;
    const trimmedReference = String(reference || '').trim();
    const trimmedNotes = String(notes || '').trim();

    const docs = resolved.map(({ bill, amount }, i) => {
      const doc = {
        vendor: bill.vendorId,
        paymentNumber: paymentNumbers[i],
        purchaseOrder: bill.purchaseOrderId,
        receiptIndex: bill.receiptIndex,
        billNumber: bill.billNumber,
        amount,
        paymentDate,
        paymentMethod: method,
        reference: trimmedReference,
        notes: trimmedNotes
      };
      if (userId) doc.createdBy = userId;
      return doc;
    });

    await VendorPayment.insertMany(docs, { session });

    const totalsByVendor = new Map();
    docs.forEach(d => totalsByVendor.set(d.vendor, roundTo((totalsByVendor.get(d.vendor) || 0) + d.amount)));

    for (const [vId, total] of totalsByVendor.entries()) {
      await Vendor.findByIdAndUpdate(vId, { $inc: { balance: -total } }, { session });
    }

    await session.commitTransaction();
    session.endSession();

    return res.json({
      success: true,
      created: docs.length,
      totalAmount: roundTo(docs.reduce((s, d) => s + d.amount, 0)),
      paymentNumbers
    });
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    console.error('vendorPayment.bulkPay error:', err);
    return res.status(500).json({ success: false, error: 'Failed to record payments. Please try again.' });
  }
};

// 🔹 BULK DELETE
exports.bulkDelete = async (req, res) => {
  const requestedIds = toIdArray(req.body?.paymentIds).map(String);
  const validIds = [...new Set(requestedIds.filter(id => mongoose.isValidObjectId(id)))];

  if (validIds.length === 0) {
    return res.json({ success: true, deleted: 0, skipped: requestedIds.length, deletedIds: [], skippedIds: requestedIds });
  }
  if (validIds.length > MAX_BULK_ITEMS) {
    return res.status(400).json({ success: false, error: `You can delete at most ${MAX_BULK_ITEMS} payments at once.` });
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const payments = await VendorPayment.find({ _id: { $in: validIds } })
      .select('vendor amount')
      .session(session)
      .lean();

    const totalsByVendor = new Map();
    payments.forEach(p => {
      const vId = String(p.vendor);
      totalsByVendor.set(vId, roundTo((totalsByVendor.get(vId) || 0) + Number(p.amount || 0)));
    });

    for (const [vId, total] of totalsByVendor.entries()) {
      await Vendor.findByIdAndUpdate(vId, { $inc: { balance: total } }, { session });
    }

    const deletedIds = payments.map(p => String(p._id));
    const result = await VendorPayment.deleteMany({ _id: { $in: deletedIds } }, { session });

    await session.commitTransaction();
    session.endSession();

    const deletedSet = new Set(deletedIds);
    const skippedIds = requestedIds.filter(id => !deletedSet.has(id));

    return res.json({
      success: true,
      deleted: result.deletedCount || 0,
      skipped: skippedIds.length,
      deletedIds,
      skippedIds
    });
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    console.error('vendorPayment.bulkDelete error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete payments. Please try again.' });
  }
};

// ---------- Export (Excel / CSV / PDF) ----------

function istDateParts(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const get = (type) => parts.find(p => p.type === type).value;
  return { year: get('year'), month: get('month'), day: get('day') };
}

function formatExportDate(value) {
  const p = istDateParts(value);
  return p ? `${p.day}/${p.month}/${p.year}` : '';
}

// Excel stores dates without a timezone, so write the IST calendar date at UTC midnight
function toExcelDate(value) {
  const p = istDateParts(value);
  return p ? new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day))) : null;
}

const formatMoney = (value) => Number(value || 0).toLocaleString('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

const BILL_STATUS_TEXT = { PAID: 'Paid', PARTIAL: 'Partial', UNPAID: 'Unpaid' };

function getExportConfig(tab) {
  if (tab === 'payments') {
    return {
      title: 'Vendor Payments',
      sheetName: 'Payments',
      columns: [
        { header: '#', width: 5, type: 'index' },
        { header: 'Payment No.', width: 17, value: p => p.paymentNumber || '' },
        { header: 'Date', width: 12, type: 'date', value: p => p.paymentDate },
        { header: 'Vendor', width: 26, value: p => p.vendor?.name || '' },
        { header: 'Against Bill', width: 22, value: p => p.billLabel || 'On Account' },
        { header: 'PO Number', width: 16, value: p => p.purchaseOrder?.purchaseNumber || '' },
        { header: 'Method', width: 14, value: p => PAYMENT_METHOD_LABELS[p.paymentMethod || 'cash'] || p.paymentMethod || '' },
        { header: 'Reference', width: 20, value: p => p.reference || '' },
        { header: 'Notes', width: 26, value: p => p.notes || '' },
        { header: 'Created By', width: 16, value: p => p.createdBy?.fullName || p.createdBy?.name || '' },
        { header: 'Amount (INR)', width: 15, type: 'number', total: true, value: p => p.amount }
      ]
    };
  }

  if (tab === 'due') {
    return {
      title: 'Vendor Due Payments',
      sheetName: 'Due Payments',
      columns: [
        { header: '#', width: 5, type: 'index' },
        { header: 'Bill / Invoice', width: 22, value: b => b.billLabel || '' },
        { header: 'PO Number', width: 15, value: b => b.poNumber || '' },
        { header: 'Vendor', width: 24, value: b => b.vendorName || '' },
        { header: 'Type', width: 13, value: b => b.type || '' },
        { header: 'Bill Date', width: 12, type: 'date', value: b => b.billDate },
        { header: 'Terms (Days)', width: 10, value: b => Number(b.paymentTermDays || 0) },
        { header: 'Due Date', width: 12, type: 'date', value: b => b.dueDate },
        { header: 'Overdue (Days)', width: 11, value: b => Number(b.overdueDays || 0) },
        { header: 'Bill Amount (INR)', width: 15, type: 'number', total: true, value: b => b.billAmount },
        { header: 'Paid (INR)', width: 14, type: 'number', total: true, value: b => b.paidAmount },
        { header: 'Balance Due (INR)', width: 15, type: 'number', total: true, value: b => b.pendingAmount }
      ]
    };
  }

  if (tab === 'ledger') {
    return {
      title: 'Vendor Ledger History',
      sheetName: 'Ledger',
      columns: [
        { header: 'Date', width: 12, type: 'date', value: l => l.date },
        { header: 'Type', width: 14, value: l => l.type || '' },
        { header: 'Vendor', width: 26, value: l => l.vendor || '' },
        { header: 'Ref / Bill No.', width: 30, value: l => l.ref || '' },
        { header: 'PO Number', width: 16, value: l => (l.poNumber && l.poNumber !== '-' ? l.poNumber : '') },
        { header: 'Method', width: 14, value: l => (l.source === 'payment' ? (PAYMENT_METHOD_LABELS[l.paymentMethod || 'cash'] || '') : '') },
        { header: 'Debit (INR)', width: 15, type: 'number', total: true, value: l => l.debit },
        { header: 'Credit (INR)', width: 15, type: 'number', total: true, value: l => l.credit },
        { header: 'Running Balance (INR)', width: 18, type: 'number', value: l => l.balance }
      ]
    };
  }

  return {
    title: 'Vendor Payable Bills',
    sheetName: 'Bills',
    columns: [
      { header: '#', width: 5, type: 'index' },
      { header: 'Bill / Invoice', width: 24, value: b => b.billLabel || '' },
      { header: 'PO Number', width: 16, value: b => b.poNumber || '' },
      { header: 'Date', width: 12, type: 'date', value: b => b.billDate },
      { header: 'Due Date', width: 12, type: 'date', value: b => b.dueDate },
      { header: 'Vendor', width: 26, value: b => b.vendorName || '' },
      { header: 'Type', width: 14, value: b => b.type || '' },
      { header: 'Bill Amount (INR)', width: 16, type: 'number', total: true, value: b => b.billAmount },
      { header: 'Paid (INR)', width: 15, type: 'number', total: true, value: b => b.paidAmount },
      { header: 'Balance Due (INR)', width: 16, type: 'number', total: true, value: b => b.pendingAmount },
      { header: 'Status', width: 10, value: b => BILL_STATUS_TEXT[b.status] || b.status || '' }
    ]
  };
}

function describeFilters({ filters, currentVendor }) {
  const lines = [];
  if (currentVendor) lines.push(`Vendor: ${currentVendor.name}`);
  if (filters.from) lines.push(`From: ${formatExportDate(filters.from)}`);
  if (filters.to) lines.push(`To: ${formatExportDate(filters.to)}`);
  if (filters.minAmount !== null) lines.push(`Min Amount: ${formatMoney(filters.minAmount)}`);
  if (filters.maxAmount !== null) lines.push(`Max Amount: ${formatMoney(filters.maxAmount)}`);
  if (filters.search) lines.push(`Search: "${filters.search}"`);

  if (filters.tab === 'bills') {
    if (filters.billStatus) lines.push(`Status: ${BILL_STATUS_LABELS[filters.billStatus]}`);
    if (filters.billType) lines.push(`Type: ${filters.billType}`);
  } else if (filters.tab === 'due') {
    if (filters.ageing) lines.push(`Ageing: ${AGEING_BUCKETS[filters.ageing]}`);
    if (filters.billType) lines.push(`Type: ${filters.billType}`);
  } else if (filters.tab === 'payments') {
    if (filters.paymentMethod) lines.push(`Method: ${PAYMENT_METHOD_LABELS[filters.paymentMethod]}`);
    if (filters.linkType) lines.push(`Linked: ${LINK_TYPES[filters.linkType]}`);
  } else if (filters.entryType) {
    lines.push(`Entries: ${ENTRY_TYPES[filters.entryType]}`);
  }
  return lines;
}

function rawCellValue(col, row, idx) {
  if (col.type === 'index') return idx + 1;
  return col.value(row, idx);
}

function textCellValue(col, row, idx) {
  const value = rawCellValue(col, row, idx);
  if (col.type === 'date') return formatExportDate(value);
  if (col.type === 'number') return formatMoney(value);
  return value === undefined || value === null ? '' : String(value);
}

function columnTotals(columns, rows) {
  return columns.map(col => (
    col.total ? roundTo(rows.reduce((s, row, idx) => s + Number(rawCellValue(col, row, idx) || 0), 0)) : null
  ));
}

function buildExportFileName(tab, currentVendor, ext) {
  const today = istDateParts(new Date());
  const vendorSlug = currentVendor
    ? '-' + String(currentVendor.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
    : '';
  return `vendor-payments-${tab}${vendorSlug}-${today.year}-${today.month}-${today.day}.${ext}`;
}

async function writeExcel(res, { title, sheetName, columns, rows, filterLines, fileName }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Olive Chairs ERP';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 1 }] });

  sheet.columns = columns.map((col, i) => ({
    header: col.header,
    key: `c${i}`,
    width: col.width + 2,
    style: col.type === 'number'
      ? { numFmt: '#,##0.00' }
      : (col.type === 'date' ? { numFmt: 'dd/mm/yyyy' } : {})
  }));

  rows.forEach((row, idx) => {
    const record = {};
    columns.forEach((col, i) => {
      const value = rawCellValue(col, row, idx);
      if (col.type === 'date') record[`c${i}`] = toExcelDate(value);
      else if (col.type === 'number') record[`c${i}`] = roundTo(Number(value || 0));
      else record[`c${i}`] = value;
    });
    sheet.addRow(record);
  });

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true };
  headerRow.eachCell(cell => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9ECEF' } };
    cell.border = { bottom: { style: 'thin' } };
  });
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

  const totals = columnTotals(columns, rows);
  if (rows.length && totals.some(t => t !== null)) {
    const record = { c0: 'Total' };
    totals.forEach((t, i) => { if (t !== null) record[`c${i}`] = t; });
    const totalRow = sheet.addRow(record);
    totalRow.font = { bold: true };
    totalRow.eachCell(cell => { cell.border = { top: { style: 'thin' } }; });
  }

  const summarySheet = workbook.addWorksheet('Summary');
  summarySheet.columns = [{ width: 28 }, { width: 40 }];
  summarySheet.addRow([title]).font = { bold: true, size: 14 };
  summarySheet.addRow(['Generated On', formatExportDate(new Date())]);
  summarySheet.addRow(['Records', rows.length]);
  summarySheet.addRow(['Filters', filterLines.length ? filterLines.join(' | ') : 'None']);
  totals.forEach((t, i) => {
    if (t !== null) {
      const r = summarySheet.addRow([`Total ${columns[i].header}`, t]);
      r.getCell(2).numFmt = '#,##0.00';
    }
  });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  await workbook.xlsx.write(res);
  res.end();
}

function writeCsv(res, { columns, rows, fileName }) {
  const escapeCsv = (value, col) => {
    let str = value === undefined || value === null ? '' : String(value);
    // Prevent spreadsheet formula injection from user-entered text
    if (col && !col.type && /^[=+\-@\t\r]/.test(str)) str = `'${str}`;
    return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };

  const lines = [columns.map(c => escapeCsv(c.header)).join(',')];
  rows.forEach((row, idx) => {
    lines.push(columns.map(col => {
      const value = rawCellValue(col, row, idx);
      if (col.type === 'date') return escapeCsv(formatExportDate(value));
      if (col.type === 'number') return roundTo(Number(value || 0)).toFixed(2);
      return escapeCsv(value, col);
    }).join(','));
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  // BOM so Excel opens UTF-8 correctly
  res.send('\uFEFF' + lines.join('\r\n'));
}

function writePdf(res, { title, columns, rows, filterLines, fileName }) {
  const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape', bufferPages: true });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  doc.pipe(res);

  const margin = 30;
  const pad = 3;
  const fontSize = 8;
  const usableWidth = doc.page.width - margin * 2;
  const totalWeight = columns.reduce((s, c) => s + c.width, 0);
  const widths = columns.map(c => (c.width / totalWeight) * usableWidth);
  const bottomLimit = () => doc.page.height - margin - 15;

  doc.font('Helvetica-Bold').fontSize(14).text(title, margin, margin, { width: usableWidth, align: 'center' });
  doc.font('Helvetica').fontSize(8).fillColor('#555555');
  doc.text(`Generated on ${formatExportDate(new Date())}  |  ${rows.length} record(s)`, { width: usableWidth, align: 'center' });
  if (filterLines.length) {
    doc.text(`Filters: ${filterLines.join('  |  ')}`, { width: usableWidth, align: 'center' });
  }
  doc.fillColor('#000000');

  let y = doc.y + 10;

  const measureRow = (texts, font) => {
    doc.font(font).fontSize(fontSize);
    const heights = texts.map((t, i) => doc.heightOfString(t || ' ', { width: widths[i] - pad * 2 }));
    return Math.max(...heights) + pad * 2;
  };

  const drawRow = (texts, { font = 'Helvetica', fill = null } = {}) => {
    const height = measureRow(texts, font);
    let x = margin;
    texts.forEach((text, i) => {
      if (fill) {
        doc.rect(x, y, widths[i], height).fillAndStroke(fill, '#999999');
      } else {
        doc.rect(x, y, widths[i], height).strokeColor('#999999').stroke();
      }
      doc.fillColor('#000000').font(font).fontSize(fontSize).text(text, x + pad, y + pad, {
        width: widths[i] - pad * 2,
        align: columns[i].type === 'number' ? 'right' : 'left'
      });
      x += widths[i];
    });
    y += height;
  };

  const headerTexts = columns.map(c => c.header);
  const drawHeader = () => drawRow(headerTexts, { font: 'Helvetica-Bold', fill: '#E9ECEF' });

  const ensureSpace = (texts, font) => {
    if (y + measureRow(texts, font) > bottomLimit()) {
      doc.addPage();
      y = margin;
      drawHeader();
    }
  };

  drawHeader();

  if (!rows.length) {
    doc.font('Helvetica').fontSize(10).text('No records found for the selected filters.', margin, y + 10, { width: usableWidth, align: 'center' });
  }

  rows.forEach((row, idx) => {
    const texts = columns.map(col => textCellValue(col, row, idx));
    ensureSpace(texts, 'Helvetica');
    drawRow(texts);
  });

  const totals = columnTotals(columns, rows);
  if (rows.length && totals.some(t => t !== null)) {
    const texts = totals.map((t, i) => (t !== null ? formatMoney(t) : (i === 0 ? 'Total' : '')));
    ensureSpace(texts, 'Helvetica-Bold');
    drawRow(texts, { font: 'Helvetica-Bold', fill: '#F8F9FA' });
  }

  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const originalBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(7).fillColor('#777777').text(
      `Page ${i + 1} of ${range.count}`,
      margin,
      doc.page.height - margin + 5,
      { width: usableWidth, align: 'right', lineBreak: false }
    );
    doc.page.margins.bottom = originalBottom;
  }

  doc.end();
}

// 🔹 EXPORT (current tab with active filters)
exports.exportData = async (req, res) => {
  const format = String(req.params.format || '').toLowerCase();
  if (!EXPORT_FORMATS.includes(format)) {
    return res.status(400).send('Unsupported export format');
  }

  try {
    const data = await buildVendorPaymentData(req.query);
    const tab = data.filters.tab;
    const rowsByTab = { bills: data.bills, due: data.dueBills, payments: data.payments, ledger: data.ledger };
    const rows = rowsByTab[tab] || data.bills;
    const config = getExportConfig(tab);
    const exportArgs = {
      ...config,
      title: data.currentVendor ? `${config.title} - ${data.currentVendor.name}` : config.title,
      rows,
      filterLines: describeFilters(data)
    };

    if (format === 'excel') {
      return await writeExcel(res, { ...exportArgs, fileName: buildExportFileName(tab, data.currentVendor, 'xlsx') });
    }
    if (format === 'csv') {
      return writeCsv(res, { ...exportArgs, fileName: buildExportFileName(tab, data.currentVendor, 'csv') });
    }
    return writePdf(res, { ...exportArgs, fileName: buildExportFileName(tab, data.currentVendor, 'pdf') });
  } catch (err) {
    console.error('vendorPayment.exportData error:', err);
    if (!res.headersSent) {
      res.status(500).send('Failed to export vendor payments');
    }
  }
};
