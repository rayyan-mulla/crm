// Shared PI / Tax Invoice totals. Discount is applied before GST (reduces the taxable value).

const DISCOUNT_TYPES = ['NONE', 'PERCENT', 'AMOUNT'];
const COMPANY_STATE = 'Maharashtra';

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/**
 * Reads discount fields from a submitted form body.
 * A blank/zero value means no discount.
 */
function parseDiscountInput(body = {}) {
  let discountType = String(body.discountType || 'NONE').toUpperCase();
  if (!DISCOUNT_TYPES.includes(discountType)) discountType = 'NONE';

  let discountValue = Number(body.discountValue);
  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    return { discountType: 'NONE', discountValue: 0 };
  }

  if (discountType === 'PERCENT') discountValue = Math.min(discountValue, 100);
  if (discountType === 'NONE') discountValue = 0;

  return { discountType, discountValue: round2(discountValue) };
}

function resolveGstType(gstEnabled, billingState) {
  if (!gstEnabled) return 'NONE';
  return String(billingState || '').trim() === COMPANY_STATE ? 'CGST_SGST' : 'IGST';
}

function computeInvoiceTotals(items = [], { gstType = 'NONE', discountType = 'NONE', discountValue = 0 } = {}) {
  const subTotal = items.reduce(
    (sum, i) => sum + (Number(i.unitPrice) || 0) * (Number(i.quantity) || 0),
    0
  );

  let discountAmount = 0;
  if (discountType === 'PERCENT') {
    discountAmount = subTotal * (Math.min(Math.max(Number(discountValue) || 0, 0), 100) / 100);
  } else if (discountType === 'AMOUNT') {
    discountAmount = Math.max(Number(discountValue) || 0, 0);
  }
  // A flat discount can never exceed the item total
  discountAmount = round2(Math.min(discountAmount, subTotal));

  const taxableAmount = subTotal - discountAmount;

  const gstBreakup = { igst: 0, cgst: 0, sgst: 0 };
  if (gstType === 'IGST') {
    gstBreakup.igst = taxableAmount * 0.18;
  } else if (gstType === 'CGST_SGST') {
    gstBreakup.cgst = taxableAmount * 0.09;
    gstBreakup.sgst = taxableAmount * 0.09;
  }

  const gstAmount = gstBreakup.igst + gstBreakup.cgst + gstBreakup.sgst;

  return {
    subTotal,
    discountType: discountAmount > 0 ? discountType : 'NONE',
    discountValue: discountAmount > 0 ? Number(discountValue) : 0,
    discountAmount,
    taxableAmount,
    gstBreakup,
    gstAmount,
    grandTotal: taxableAmount + gstAmount
  };
}

module.exports = { DISCOUNT_TYPES, COMPANY_STATE, parseDiscountInput, resolveGstType, computeInvoiceTotals };
