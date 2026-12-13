// Products are stored with the Chair model (see models/Product.js)
const Chair = require('../models/Product');
const ProductCategory = require('../models/ProductCategory');
const SparePart = require('../models/SparePart');
const SubAssembly = require('../models/SubAssembly');
const Production = require('../models/Production');
const TaxInvoice = require('../models/TaxInvoice');
const mongoose = require('mongoose');

// Form arrays: a single row arrives as a string, several rows as an array
const asArray = (value) => (Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value]));
// Color GST/Active flags are sent as one hidden "1"/"0" per row so they stay aligned with colorName
const isOn = (value) => ['1', 'true', 'on'].includes(String(value).toLowerCase());

const STOCK_FILTERS = {
  in_stock: 'In stock (10+)',
  low_stock: 'Low stock (1–9)',
  out_of_stock: 'Out of stock'
};
const SORT_OPTIONS = {
  newest: { label: 'Newest first', sort: { createdAt: -1 } },
  oldest: { label: 'Oldest first', sort: { createdAt: 1 } },
  name_asc: { label: 'Name: A → Z', sort: { modelName: 1 } },
  name_desc: { label: 'Name: Z → A', sort: { modelName: -1 } },
  price_asc: { label: 'Price: low to high', sort: { minPrice: 1, modelName: 1 } },
  price_desc: { label: 'Price: high to low', sort: { maxPrice: -1, modelName: 1 } },
  stock_desc: { label: 'Stock: high to low', sort: { totalStock: -1, modelName: 1 } },
  stock_asc: { label: 'Stock: low to high', sort: { totalStock: 1, modelName: 1 } }
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const parseAmount = (value) => {
  const str = String(value ?? '').trim();
  if (str === '') return null;
  const num = Number(str);
  return Number.isFinite(num) ? num : null;
};

// List
exports.index = async (req, res) => {
  try {
    const pick = (key) => String((Array.isArray(req.query[key]) ? req.query[key][0] : req.query[key]) || '').trim();

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));

    const search = pick('search');
    const category = pick('category');
    const status = pick('status');
    const stock = pick('stock');
    const components = pick('components');
    const gst = pick('gst');
    const minPrice = parseAmount(pick('minPrice'));
    const maxPrice = parseAmount(pick('maxPrice'));
    const sortKey = SORT_OPTIONS[pick('sort')] ? pick('sort') : 'newest';

    const match = {};
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      match.$or = [{ modelName: regex }, { hsnCode: regex }, { 'colors.name': regex }];
    }
    if (mongoose.isValidObjectId(category)) match.category = new mongoose.Types.ObjectId(category);
    if (status === 'active') match.isActive = true;
    if (status === 'inactive') match.isActive = false;
    if (components === 'with') match['components.0'] = { $exists: true };
    if (components === 'without') match['components.0'] = { $exists: false };
    if (gst === 'with') match['colors.gstApplicable'] = true;
    if (gst === 'without') match['colors.gstApplicable'] = { $ne: true };
    if (minPrice !== null || maxPrice !== null) {
      // Any color priced within the range
      const range = {};
      if (minPrice !== null) range.$gte = minPrice;
      if (maxPrice !== null) range.$lte = maxPrice;
      match.colors = { $elemMatch: { finalPrice: range } };
    }

    const stockMatch = {
      in_stock: { totalStock: { $gte: 10 } },
      low_stock: { totalStock: { $gte: 1, $lte: 9 } },
      out_of_stock: { totalStock: { $lte: 0 } }
    }[stock];

    const pipeline = [
      { $match: match },
      {
        $addFields: {
          totalStock: { $sum: '$colors.stock' },
          minPrice: { $min: { $map: { input: { $ifNull: ['$colors', []] }, as: 'c', in: { $ifNull: ['$$c.finalPrice', '$$c.basePrice'] } } } },
          maxPrice: { $max: { $map: { input: { $ifNull: ['$colors', []] }, as: 'c', in: { $ifNull: ['$$c.finalPrice', '$$c.basePrice'] } } } },
          componentCount: { $size: { $ifNull: ['$components', []] } }
        }
      },
      ...(stockMatch ? [{ $match: stockMatch }] : []),
      {
        $facet: {
          rows: [
            { $sort: SORT_OPTIONS[sortKey].sort },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            { $lookup: { from: ProductCategory.collection.name, localField: 'category', foreignField: '_id', as: 'category' } },
            { $set: { category: { $first: '$category' } } }
          ],
          total: [{ $count: 'count' }]
        }
      }
    ];

    const [[result], categories] = await Promise.all([
      Chair.aggregate(pipeline),
      ProductCategory.find({}).sort({ name: 1 }).lean()
    ]);

    const total = result?.total?.[0]?.count || 0;

    res.render('products/index', {
      products: result?.rows || [],
      categories,
      filterOptions: {
        stock: STOCK_FILTERS,
        sort: Object.fromEntries(Object.entries(SORT_OPTIONS).map(([k, v]) => [k, v.label]))
      },
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      query: req.query,
      user: req.session.user,
      activePage: 'products'
    });
  } catch (err) {
    console.error('products.index error', err);
    res.status(500).send('Server error');
  }
};

// View (details page)
exports.view = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.redirect('/production/products');

    const product = await Chair.findById(req.params.id)
      .populate('category')
      .populate('components.item')
      .lean();

    if (!product) return res.redirect('/production/products');

    const productId = product._id;
    const [productions, invoices, salesTotals] = await Promise.all([
      Production.find({ 'items.chair': productId })
        .populate('createdBy', 'fullName')
        .sort({ date: -1, createdAt: -1 })
        .limit(10)
        .lean(),
      TaxInvoice.find({ status: { $ne: 'DELETED' }, items: { $elemMatch: { itemType: 'Chair', item: productId } } })
        .populate('lead', 'customer_name')
        .sort({ invoiceDate: -1, createdAt: -1 })
        .limit(10)
        .lean(),
      TaxInvoice.aggregate([
        { $match: { status: { $ne: 'DELETED' }, 'items.item': productId } },
        { $unwind: '$items' },
        { $match: { 'items.item': productId, 'items.itemType': 'Chair' } },
        {
          $group: {
            _id: null,
            units: { $sum: '$items.quantity' },
            amount: { $sum: { $multiply: ['$items.quantity', '$items.unitPrice'] } }
          }
        }
      ])
    ]);

    const colorNames = new Map((product.colors || []).map(c => [String(c._id), c.name]));

    // One row per matching line item, so a production/invoice with two colors shows both
    const productionRows = productions.flatMap(p => (p.items || [])
      .filter(i => String(i.chair) === String(productId))
      .map(i => ({
        _id: p._id,
        productionNo: p.productionNo,
        date: p.date,
        type: p.type,
        status: p.status,
        colorName: colorNames.get(String(i.chairColor)) || '-',
        quantityTarget: i.quantityTarget,
        quantityProduced: i.quantityProduced
      })));

    const salesRows = invoices.flatMap(inv => (inv.items || [])
      .filter(i => i.itemType === 'Chair' && String(i.item) === String(productId))
      .map(i => ({
        _id: inv._id,
        invoiceNumber: inv.invoiceNumber,
        invoiceDate: inv.invoiceDate || inv.createdAt,
        customer: inv.lead?.customer_name || inv.billingAddress?.name || '-',
        colorName: i.colorName && i.colorName !== '-' ? i.colorName : (colorNames.get(String(i.colorId)) || '-'),
        quantity: i.quantity,
        amount: (Number(i.quantity) || 0) * (Number(i.unitPrice) || 0)
      })));

    res.render('products/view', {
      product,
      productionRows,
      salesRows,
      unitsSold: salesTotals[0]?.units || 0,
      salesAmount: salesTotals[0]?.amount || 0,
      user: req.session.user,
      activePage: 'products',
      showBack: true
    });
  } catch (err) {
    console.error('products.view error', err);
    res.redirect('/production/products');
  }
};

// New form
exports.newForm = async (req, res) => {
  try {
    const categories = await ProductCategory.find({ isActive: true }).lean();
    const spareParts = await SparePart.find({ isActive:true }).lean();
    const subAssemblies = await SubAssembly.find({ isActive:true }).lean();
    res.render('products/form', {
      mode: 'create',
      chair: { modelName: '', colors: [], components: [] },
      categories,
      spareParts,
      subAssemblies,
      user: req.session.user,
      activePage: 'products',
      showBack: true
    });
  } catch (err) {
    console.error('products.newForm error', err);
    res.status(500).send('Server error');
  }
};

// Create
exports.create = async (req, res) => {
  try {
    const { modelName, hsnCode, category } = req.body;

    // Parse colors sent as arrays: colorName[], colorPrice[]
    const colors = [];
    const colorName = asArray(req.body.colorName);
    const colorPrice = asArray(req.body.colorPrice);
    const colorGST = asArray(req.body.colorGST);
    const colorActive = asArray(req.body.colorActive);

    for (let i = 0; i < colorName.length; i++) {
      const name = (colorName[i] || '').trim();
      if (!name) continue;

      const basePrice = Number(colorPrice[i]);
      const gstApplicable = isOn(colorGST[i]);

      // Calculate Final Price (18% GST)
      const finalPrice = gstApplicable ? basePrice * 1.18 : basePrice;

      colors.push({
        name,
        basePrice: isNaN(basePrice) ? 0 : basePrice,
        gstApplicable,
        finalPrice: Math.round(finalPrice * 100) / 100,
        isActive: colorActive[i] === undefined ? true : isOn(colorActive[i])
      });
    }

    const components = [];
    const types = Array.isArray(req.body.componentType) ? req.body.componentType : (req.body.componentType ? [req.body.componentType] : []);
    const items = Array.isArray(req.body.componentItem) ? req.body.componentItem : (req.body.componentItem ? [req.body.componentItem] : []);
    const qtns  = Array.isArray(req.body.componentQty) ? req.body.componentQty : (req.body.componentQty ? [req.body.componentQty] : []);

    for (let i = 0; i < types.length; i++) {
      const itemId = (items[i] || '').trim();
      if (!itemId) continue; // Discard invalid or unselected drops

      const modelRefString = types[i] === 'sparePart' ? 'SparePart' : 'SubAssembly';

      components.push({
        componentType: types[i],
        item: itemId,
        componentModel: modelRefString,
        quantity: Number(qtns[i] || 1)
      });
    }

    await Chair.create({ modelName, hsnCode, category: category || undefined, colors, components });
    res.redirect('/production/products');
  } catch (err) {
    console.error('products.create error', err);
    res.redirect('/production/products/new');
  }
};

// Edit form
exports.editForm = async (req, res) => {
  try {
    const chair = await Chair.findById(req.params.id).lean();
    const categories = await ProductCategory.find({ isActive: true }).lean();
    const spareParts = await SparePart.find({ isActive:true }).lean();
    const subAssemblies = await SubAssembly.find({ isActive:true }).lean();
    if (!chair) return res.redirect('/production/products');
    res.render('products/form', {
      mode: 'edit',
      chair,
      categories,
      spareParts,
      subAssemblies,
      user: req.session.user,
      activePage: 'products',
      showBack: true
    });
  } catch (err) {
    console.error('products.editForm error', err);
    res.status(500).send('Server error');
  }
};

// Update (whole chair + colors)
exports.update = async (req, res) => {
  try {
    const { modelName, hsnCode, category, isActive } = req.body;

    // Rebuild colors from form (edit view sends arrays + each row has rowId if existing)
    const names = asArray(req.body.colorName);
    const prices = asArray(req.body.colorPrice);
    const ids = asArray(req.body.colorId);
    const gstFlags = asArray(req.body.colorGST);
    const actives = asArray(req.body.colorActive);

    // Stock isn't edited on this form; keep each existing color's stock when the list is rebuilt
    const existing = await Chair.findById(req.params.id).select('colors._id colors.stock').lean();
    const stockById = new Map((existing?.colors || []).map(c => [String(c._id), Number(c.stock) || 0]));

    const colors = [];
    for (let i = 0; i < names.length; i++) {
      const name = (names[i] || '').trim();
      if (!name) continue;
      const basePrice = Number(prices[i]);
      const _id = ids[i] || undefined;
      const gstApplicable = isOn(gstFlags[i]);
      // Calculate Final Price (18% GST)
      const finalPrice = gstApplicable ? basePrice * 1.18 : basePrice;
      const isActiveRow = actives[i] === undefined ? true : isOn(actives[i]);
      colors.push({
        _id,
        name,
        basePrice: isNaN(basePrice) ? 0 : basePrice,
        gstApplicable,
        finalPrice: Math.round(finalPrice * 100) / 100,
        isActive: isActiveRow,
        stock: _id ? (stockById.get(String(_id)) ?? 0) : 0
      });
    }

    const components = [];
    const types = Array.isArray(req.body.componentType) ? req.body.componentType : (req.body.componentType ? [req.body.componentType] : []);
    const items = Array.isArray(req.body.componentItem) ? req.body.componentItem : (req.body.componentItem ? [req.body.componentItem] : []);
    const qtns  = Array.isArray(req.body.componentQty) ? req.body.componentQty : (req.body.componentQty ? [req.body.componentQty] : []);

    for (let i = 0; i < types.length; i++) {
      const itemId = (items[i] || '').trim();
      if (!itemId) continue; // Discard invalid or unselected drops

      const modelRefString = types[i] === 'sparePart' ? 'SparePart' : 'SubAssembly';

      components.push({
        componentType: types[i],
        item: itemId,
        componentModel: modelRefString,
        quantity: Number(qtns[i] || 1)
      });
    }

    await Chair.findByIdAndUpdate(req.params.id, {
      modelName,
      hsnCode,
      category: category || undefined,
      isActive: !!isActive,
      colors,
      components
    }, { runValidators: true });

    res.redirect('/production/products');
  } catch (err) {
    console.error('products.update error', err);
    res.redirect(`/production/products/${req.params.id}/edit`);
  }
};

// Delete chair
exports.destroy = async (req, res) => {
  try {
    await Chair.findByIdAndDelete(req.params.id);
  } catch (err) {
    console.error('products.destroy error', err);
  }
  res.redirect('/production/products');
};

// Delete single color (AJAX or regular POST)
exports.deleteColor = async (req, res) => {
  try {
    const { id, colorId } = req.params;
    await Chair.findByIdAndUpdate(id, { $pull: { colors: { _id: colorId } } });
    res.redirect(`/production/products/${id}/edit`);
  } catch (err) {
    console.error('products.deleteColor error', err);
    res.redirect(`/production/products/${req.params.id}/edit`);
  }
};
