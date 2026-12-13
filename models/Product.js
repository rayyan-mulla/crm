// "Products" (chairs, pillows, sofas, study desks, cafeteria items, ...) are stored with the
// original Chair model so existing leads, PIs, invoices, productions and POs keep working.
// Use this alias in new code; the stored model/collection name stays "Chair"/"chairs".
module.exports = require('./Chair');
