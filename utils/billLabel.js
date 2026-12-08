// Human-friendly bill labels. Stored bill numbers are kept unchanged because payments are matched on them.

const SERVICE_SUFFIX = / \(Service\)$/;

function serviceBillLabel(purchaseOrder) {
  const names = [...new Set(
    (purchaseOrder?.items || [])
      .filter(i => i.itemType === 'service')
      .map(i => (i.serviceName || 'Seat Making').trim())
      .filter(Boolean)
  )];
  return names.length ? names.join(', ') : 'Service Charges';
}

function isServiceBillRef(billNumber, receiptIndex) {
  return Number(receiptIndex) === -1 || SERVICE_SUFFIX.test(String(billNumber || ''));
}

/**
 * Describes the bill a payment was made against.
 * Returns null for on-account payments.
 */
function describePaymentBill(payment) {
  const billNumber = String(payment?.billNumber || '').trim();
  const po = payment?.purchaseOrder && typeof payment.purchaseOrder === 'object' ? payment.purchaseOrder : null;
  const poNumber = po?.purchaseNumber || '';

  if (!billNumber && !po) return null;

  if (isServiceBillRef(billNumber, payment?.receiptIndex)) {
    return { label: serviceBillLabel(po), type: 'Service Bill', poNumber };
  }

  if (poNumber) {
    const receiptMatch = billNumber.match(new RegExp(`^${poNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-R(\\d+)$`));
    if (receiptMatch) return { label: `Receipt ${receiptMatch[1]}`, type: 'Material Bill', poNumber };
    if (!billNumber || billNumber === poNumber) return { label: 'Material Receipt', type: 'Material Bill', poNumber };
  }

  return { label: billNumber, type: 'Material Bill', poNumber };
}

module.exports = { serviceBillLabel, describePaymentBill };
