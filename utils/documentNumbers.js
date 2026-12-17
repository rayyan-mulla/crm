// PI / Tax Invoice / Credit Note numbers. GST and non-GST documents use separate monthly series so GST filing
// sees an unbroken GST sequence:
//   GST:     PI-12-2026-001      INV-12-2026-001      CN-12-2026-001
//   Non-GST: PI-NG-12-2026-001   INV-NG-12-2026-001   CN-NG-12-2026-001

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function seriesPrefix(base, gstEnabled, date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${base}${gstEnabled ? '' : '-NG'}-${month}-${date.getFullYear()}-`;
}

/**
 * Next number in a series. Looks at every number with the prefix (deleted ones included, so numbers
 * are never reused) and takes the highest sequence numerically.
 */
async function nextDocumentNumber(Model, field, base, gstEnabled, { date = new Date(), session = null } = {}) {
  const prefix = seriesPrefix(base, gstEnabled, date);
  const docs = await Model.find({ [field]: { $regex: `^${escapeRegex(prefix)}\\d+$` } })
    .select(field).session(session).lean();
  // field may be a nested path, e.g. 'creditNote.number'
  const valueOf = (d) => field.split('.').reduce((obj, key) => (obj == null ? obj : obj[key]), d);
  const last = docs.reduce((max, d) => Math.max(max, parseInt(String(valueOf(d)).slice(prefix.length), 10) || 0), 0);
  return `${prefix}${String(last + 1).padStart(3, '0')}`;
}

// True when a stored number belongs to the series matching its GST setting
const isInSeries = (number, base, gstEnabled) =>
  new RegExp(`^${escapeRegex(base)}${gstEnabled ? '' : '-NG'}-\\d{2}-\\d{4}-\\d+$`).test(String(number || ''));

module.exports = { nextDocumentNumber, seriesPrefix, isInSeries };
