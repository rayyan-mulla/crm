// Builds printable label data for packed boxes (used by the box-label PDF)
const Chair = require('../models/Chair');

async function nameResolver(productIds) {
  const ids = [...new Set(productIds.map(String))];
  const products = await Chair.find({ _id: { $in: ids } }).select('modelName colors').lean();
  const map = new Map(products.map(p => [String(p._id), p]));
  return (productId, colorId) => {
    const p = map.get(String(productId));
    const color = p && (p.colors || []).find(c => String(c._id) === String(colorId));
    return { productName: p ? p.modelName : 'Deleted product', colorName: color ? color.name : '-' };
  };
}

// Ship-to comes from the order/lead the box is assigned to, falling back to the dispatch consignee
function dispatchInfo(dispatch, party) {
  if (!dispatch) return null;
  return {
    dispatchNo: dispatch.dispatchNo,
    dispatchDate: dispatch.dispatchDate,
    reference: party ? party.label : dispatch.reference,
    invoiceNo: party ? party.invoiceNo : '',
    customer: (party && party.customer) || dispatch.customer || {},
    courierName: dispatch.courierName,
    trackingNo: dispatch.trackingNo
  };
}

/**
 * Labels for boxes (lean PackedBox docs). `dispatch` on each box may be populated;
 * pass `forDispatch` to label every box against that dispatch instead (keeps "Box i of N" order).
 * "Box i of N" counts the boxes going to the same order/lead within the dispatch.
 */
async function buildBoxLabels(boxes, { forDispatch = null } = {}) {
  const resolve = await nameResolver(boxes.flatMap(b => (b.items || []).map(i => i.product)));
  const order = forDispatch ? forDispatch.boxes.map(b => String(b.box)) : null;

  const labels = boxes.map(b => {
    const dispatch = forDispatch || (b.dispatch && typeof b.dispatch === 'object' && b.dispatch.dispatchNo ? b.dispatch : null);
    const entry = dispatch ? (dispatch.boxes || []).find(x => String(x.box) === String(b._id)) : null;
    const partyKey = entry ? (entry.party || '') : '';
    const party = partyKey ? (dispatch.parties || []).find(p => p.key === partyKey) : null;
    const sameParty = entry ? dispatch.boxes.filter(x => (x.party || '') === partyKey) : [];
    const position = entry ? sameParty.indexOf(entry) : -1;
    return {
      boxNo: b.boxNo,
      boxType: b.boxType,
      packedAt: b.packedAt,
      dimensions: b.dimensions,
      weightKg: b.weightKg,
      totalChairs: b.totalChairs,
      items: (b.items || []).map(i => ({ ...resolve(i.product, i.colorId), quantity: i.quantity })),
      dispatch: dispatchInfo(dispatch, party),
      partyKey,
      order: entry ? dispatch.boxes.indexOf(entry) : 0,
      seq: position >= 0 ? position + 1 : null,
      total: position >= 0 ? sameParty.length : null
    };
  });

  if (order) labels.sort((a, b) => a.order - b.order);
  return labels;
}

module.exports = { buildBoxLabels };
