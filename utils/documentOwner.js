// PIs and Tax Invoices belong either to a B2B lead or to a B2C marketplace order (Amazon / Flipkart / Shopify).
// This resolves the owner from the route so the same controllers/views serve both.

const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const MarketplaceOrder = require('../models/MarketplaceOrder');
const { userCan } = require('./permissions');

const CHANNEL_LABELS = { AMAZON: 'Amazon', FLIPKART: 'Flipkart', SHOPIFY: 'Shopify', DIRECT: 'Direct' };

// Amazon/Flipkart issue the GST tax invoice to the buyer, so we don't create PIs/invoices for those orders
// (older ones were stored as internal records). Shopify is our own store: its PIs/invoices are real GST documents.
const INTERNAL_CHANNELS = ['AMAZON', 'FLIPKART'];
const documentsAllowedFor = (channel) => !INTERNAL_CHANNELS.includes(channel);

function orderOwner(order, user) {
  const channelLabel = CHANNEL_LABELS[order.channel] || order.channel;
  return {
    kind: 'order',
    id: String(order._id),
    doc: order,
    basePath: `/orders/${order._id}`,
    backUrl: `/orders/${order._id}`,
    backLabel: 'Back to Order',
    typeLabel: 'Order',
    customerName: order.customer?.name || `${channelLabel} customer`,
    reference: `${channelLabel} #${String(order.externalOrderId).replace(/^#/, '')}`,
    channel: order.channel,
    channelLabel,
    isInternal: INTERNAL_CHANNELS.includes(order.channel),
    documentsAllowed: documentsAllowedFor(order.channel),
    // Marketplace orders aren't assigned to a salesperson; any signed-in user can process them
    canEdit: !!user,
    query: { order: order._id }
  };
}

function leadOwner(lead, user) {
  // "Work on all leads" lets a user handle leads assigned to anyone
  const allLeads = userCan(user, 'leads', 'all');
  const isAssigned = !!(lead.assignedTo && user?.id && String(lead.assignedTo) === String(user.id));
  return {
    kind: 'lead',
    id: String(lead._id),
    doc: lead,
    basePath: `/leads/${lead._id}`,
    backUrl: `/leads/${lead._id}`,
    backLabel: 'Back to Lead',
    typeLabel: 'Lead',
    customerName: lead.customer_name || 'Customer',
    reference: '',
    channel: 'DIRECT',
    channelLabel: 'Direct',
    isInternal: false,
    documentsAllowed: true,
    canEdit: allLeads || isAssigned,
    query: { lead: lead._id }
  };
}

/**
 * Resolves the owner from :orderId (marketplace order) or :id / :leadId (lead).
 * Returns null when the id is invalid or the record doesn't exist.
 */
async function resolveOwner(req, { leadPopulate } = {}) {
  const user = req.currentUser || req.session?.user;

  if (req.params.orderId) {
    if (!mongoose.isValidObjectId(req.params.orderId)) return null;
    const order = await MarketplaceOrder.findById(req.params.orderId).populate('items.product').lean();
    return order ? orderOwner(order, user) : null;
  }

  const leadId = req.params.leadId || req.params.id;
  if (!mongoose.isValidObjectId(leadId)) return null;
  let query = Lead.findById(leadId);
  if (leadPopulate) query = query.populate(leadPopulate);
  const lead = await query.lean();
  return lead ? leadOwner(lead, user) : null;
}

// Base path for redirects from a saved PI / Tax Invoice
function ownerPathFor(doc) {
  return doc.order ? `/orders/${doc.order._id || doc.order}` : `/leads/${doc.lead?._id || doc.lead}`;
}

module.exports = { resolveOwner, ownerPathFor, CHANNEL_LABELS, INTERNAL_CHANNELS, documentsAllowedFor };
