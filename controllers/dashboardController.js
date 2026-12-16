// controllers/dashboardController.js
const Lead = require('../models/Lead');
const User = require('../models/User');
const Chair = require('../models/Chair');
const SparePart = require('../models/SparePart');
const SubAssembly = require('../models/SubAssembly');
const mongoose = require('mongoose');

const FIXED_STATUSES = [
  'New',
  'In Progress',
  'Assigned',
  'Deal Making',
  'Deal Done',
  'Deal Drop'
];

exports.getDashboard = async (req, res) => {
  try {
    const user = req.session.user;
    
    // Get the selected range, defaulting to 'current_month'
    const activeRange = req.query.range || 'current_month';
    const { from, to } = req.query;
    
    // Calculate the date boundary based on the filter
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();
    let dateFilter = {};

    if (activeRange === 'current_month') {
      const startOfMonth = new Date(currentYear, currentMonth, 1);
      dateFilter = { $gte: startOfMonth };

    } else if (activeRange === 'last_month') {
      const startOfLastMonth = new Date(currentYear, currentMonth - 1, 1);
      const endOfLastMonth = new Date(currentYear, currentMonth, 0, 23, 59, 59, 999);
      dateFilter = { $gte: startOfLastMonth, $lte: endOfLastMonth };

    } else if (activeRange === 'current_fy') {
      const fyStartYear = currentMonth >= 3 ? currentYear : currentYear - 1;
      const startOfFY = new Date(fyStartYear, 3, 1); // April 1st
      dateFilter = { $gte: startOfFY };

    } else if (activeRange === 'last_fy') {
      const currentFYStartYear = currentMonth >= 3 ? currentYear : currentYear - 1;
      const lastFYStartYear = currentFYStartYear - 1;
      
      const startOfLastFY = new Date(lastFYStartYear, 3, 1); // April 1st of last year
      const endOfLastFY = new Date(currentFYStartYear, 3, 0, 23, 59, 59, 999); // March 31st of this year
      dateFilter = { $gte: startOfLastFY, $lte: endOfLastFY };

    } else if (activeRange === 'custom' && from) {
      const startCustom = new Date(from);
      startCustom.setHours(0, 0, 0, 0);
      dateFilter = { $gte: startCustom };
      
      if (to) {
        const endCustom = new Date(to);
        endCustom.setHours(23, 59, 59, 999);
        dateFilter.$lte = endCustom;
      }
    }

    // Build conditional query filters depending on whether a date filter is applied
    let leadQueryCondition = {};
    if (Object.keys(dateFilter).length > 0) {
      leadQueryCondition = {
        $or: [
          { updatedAt: dateFilter },
          { statusHistory: { $elemMatch: { status: 'Deal Done', createdAt: dateFilter } } }
        ]
      };
    }

    const summary = {
      totalLeads: 0,
      newLeads: 0,
      inProgressLeads: 0,
      assignedLeads: 0,
      dealMakingLeads: 0,
      dealDoneLeads: 0,
      dealDropLeads: 0,
      otherLeads: 0
    };

    const charts = {
      status: { labels: [], data: [], colors: [] },
      source: { labels: [], data: [] },
      chairsByUser: { labels: [], data: [] },
      revenueByUser: { labels: [], data: [] },
      chairsByModel: { labels: [], data: [] },
      monthlyTrend: { labels: [], chairs: [], revenue: [] }
    };

    let usersData = [];
    let activity = [];

    const countStatuses = (leads) => {
      const counts = {};
      for (const lead of leads) {
        const s = lead.status || 'Other';
        if (FIXED_STATUSES.includes(s)) {
          counts[s] = (counts[s] || 0) + 1;
        } else {
          counts['Other'] = (counts['Other'] || 0) + 1;
        }
      }
      return counts;
    };

    // ================== TEAM VIEW (all users' leads) ==================
    const teamView = req.can('dashboard', 'team');
    if (teamView) {
      const allLeads = await Lead.find(leadQueryCondition)
        .populate('assignedTo', 'fullName')
        .populate('normalizedRequirements.item')
        .lean();

      // Resolve legacy requirements
      for (const lead of allLeads) {
        const requirements = lead.normalizedRequirements || [];

        for (const requirement of requirements) {

          // New schema — already populated
          if (requirement.item) {
            continue;
          }

          // Legacy Chair
          if (requirement.chair) {
            requirement.item = await Chair.findById(requirement.chair).lean();
            requirement.itemType = 'Chair';
          }

          // Legacy Spare Part
          else if (requirement.sparePart) {
            requirement.item = await SparePart.findById(
              requirement.sparePart
            ).lean();

            requirement.itemType = 'SparePart';
          }

          // Legacy Sub Assembly
          else if (requirement.subAssembly) {
            requirement.item = await SubAssembly.findById(
              requirement.subAssembly
            ).lean();

            requirement.itemType = 'SubAssembly';
          }
        }
      }

      // Summary
      const statusCount = countStatuses(allLeads);
      summary.totalLeads = allLeads.length;
      summary.newLeads = statusCount['New'] || 0;
      summary.inProgressLeads = statusCount['In Progress'] || 0;
      summary.assignedLeads = statusCount['Assigned'] || 0;
      summary.dealDropLeads = statusCount['Deal Drop'] || 0;
      summary.dealMakingLeads = statusCount['Deal Making'] || 0;
      summary.dealDoneLeads = statusCount['Deal Done'] || 0;
      summary.otherLeads = statusCount['Other'] || 0;

      // Leads by source
      const sourceCount = {};
      for (const l of allLeads) {
        const s = l.source || 'Other';
        sourceCount[s] = (sourceCount[s] || 0) + 1;
      }
      charts.source.labels = Object.keys(sourceCount);
      charts.source.data = Object.values(sourceCount);

      // User performance
      const allUsers = await User.find({ role: { $in: ['user', 'admin'] } }).lean();

      usersData = allUsers.map(u => {
        const userLeads = allLeads.filter(l => {
          const assignedToMatch = l.assignedTo?._id?.toString() === u._id.toString();
          const importedByMatch = l.sourceMeta?.importedBy?.toString() === u._id.toString();
          const uploadedByMatch = l.sourceMeta?.uploadedBy?.toString() === u._id.toString();
          const createdByMatch = l.sourceMeta?.createdBy?.toString() === u._id.toString();
          return assignedToMatch || importedByMatch || uploadedByMatch || createdByMatch;
        });

        const userStatus = countStatuses(userLeads);

        return {
          fullName: u.fullName,
          role: u.role,
          totalLeads: userLeads.length,
          newLeads: userStatus['New'] || 0,
          inProgressLeads: userStatus['In Progress'] || 0,
          assignedLeads: userStatus['Assigned'] || 0,
          dealMakingLeads: userStatus['Deal Making'] || 0,
          dealDoneLeads: userStatus['Deal Done'] || 0,
          dealDropLeads: userStatus['Deal Drop'] || 0,
          otherLeads: userStatus['Other'] || 0,
          conversionRate: userLeads.length
            ? Math.round(((userStatus['Deal Done'] || 0) / userLeads.length) * 100)
            : 0
        };
      });

      // Filter deal done list safely checking actual history entries
      const dealDoneWithReqs = allLeads.filter(l => {
        if (l.status !== 'Deal Done') return false;
        if (!Array.isArray(l.normalizedRequirements) || !l.normalizedRequirements.length) return false;
        
        // If date range filter active, ensure the 'Deal Done' timestamp fits within limits
        if (Object.keys(dateFilter).length > 0) {
          const dealDoneHistory = l.statusHistory?.find(h => h.status === 'Deal Done');
          if (dealDoneHistory) {
            const histTime = new Date(dealDoneHistory.createdAt).getTime();
            if (dateFilter.$gte && histTime < new Date(dateFilter.$gte).getTime()) return false;
            if (dateFilter.$lte && histTime > new Date(dateFilter.$lte).getTime()) return false;
          }
        }
        return true;
      });

      const chairsByUser = {};
      const revenueByUser = {};
      const chairsByModel = {};

      for (const l of dealDoneWithReqs) {
        for (const req of l.normalizedRequirements) {

          if (req.itemType !== 'Chair') continue;

          const userName = l.assignedTo?.fullName || 'Unassigned';
          const modelName = req.item?.modelName || 'Unknown Model';
          const qty = Number(req.quantity) || 0;
          const unit = Number(req.unitPrice) || 0;
          const totalAmount = unit * qty;

          chairsByUser[userName] = (chairsByUser[userName] || 0) + qty;
          revenueByUser[userName] = (revenueByUser[userName] || 0) + totalAmount;
          chairsByModel[modelName] = (chairsByModel[modelName] || 0) + qty;
        }
      }

      charts.chairsByUser = { labels: Object.keys(chairsByUser), data: Object.values(chairsByUser) };
      charts.revenueByUser = { labels: Object.keys(revenueByUser), data: Object.values(revenueByUser) };
      charts.chairsByModel = { labels: Object.keys(chairsByModel), data: Object.values(chairsByModel) };

      // Monthly trend using statusHistory timestamp
      const monthlyStats = {};
      for (const l of dealDoneWithReqs) {
        const dealDoneHistory = l.statusHistory?.find(h => h.status === 'Deal Done');
        const d = dealDoneHistory ? new Date(dealDoneHistory.createdAt) : new Date(l.updatedAt);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        
        for (const req of l.normalizedRequirements) {

          if (!monthlyStats[key]) {
            monthlyStats[key] = {
              chairs: 0,
              revenue: 0
            };
          }

          const qty = Number(req.quantity) || 0;
          const unit = Number(req.unitPrice) || 0;

          if (req.itemType === 'Chair') {
            monthlyStats[key].chairs += qty;
          }

          monthlyStats[key].revenue += unit * qty;
        }
      }
      const sortedKeys = Object.keys(monthlyStats).sort();
      charts.monthlyTrend = {
        labels: sortedKeys,
        chairs: sortedKeys.map(k => monthlyStats[k].chairs),
        revenue: sortedKeys.map(k => monthlyStats[k].revenue)
      };

      // Recent activity
      activity = allLeads
        .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
        .slice(0, 10)
        .map(l => ({
          message: `${l.customer_name} - ${l.status} (${l.assignedTo ? 'Assigned to ' + l.assignedTo.fullName : 'Unassigned'})`,
          time: new Date(l.updatedAt).toLocaleString()
        }));

    } else {
      // ================== USER ==================
      const userObjectId = new mongoose.Types.ObjectId(user.id);
      
      const userQuery = {
        $and: [
          ...(Object.keys(leadQueryCondition).length > 0 ? [leadQueryCondition] : []),
          {
            $or: [
              { assignedTo: userObjectId },
              { 'sourceMeta.createdBy': userObjectId }
            ]
          }
        ]
      };

      const myLeads = await Lead.find(userQuery)
        .populate('assignedTo', 'fullName')
        .populate('normalizedRequirements.item')
        .lean();

      // Resolve legacy requirements
      for (const lead of myLeads) {
        const requirements = lead.normalizedRequirements || [];

        for (const requirement of requirements) {

          // New schema — already populated
          if (requirement.item) {
            continue;
          }

          // Legacy Chair
          if (requirement.chair) {
            requirement.item = await Chair.findById(requirement.chair).lean();
            requirement.itemType = 'Chair';
          }

          // Legacy Spare Part
          else if (requirement.sparePart) {
            requirement.item = await SparePart.findById(
              requirement.sparePart
            ).lean();

            requirement.itemType = 'SparePart';
          }

          // Legacy Sub Assembly
          else if (requirement.subAssembly) {
            requirement.item = await SubAssembly.findById(
              requirement.subAssembly
            ).lean();

            requirement.itemType = 'SubAssembly';
          }
        }
      }

      // Summary
      const statusCount = countStatuses(myLeads);
      summary.totalLeads = myLeads.length;
      summary.newLeads = statusCount['New'] || 0;
      summary.inProgressLeads = statusCount['In Progress'] || 0;
      summary.assignedLeads = statusCount['Assigned'] || 0;
      summary.dealDropLeads = statusCount['Deal Drop'] || 0;
      summary.dealMakingLeads = statusCount['Deal Making'] || 0;
      summary.dealDoneLeads = statusCount['Deal Done'] || 0;
      summary.otherLeads = statusCount['Other'] || 0;

      // Leads by source
      const sourceCount = {};
      for (const l of myLeads) {
        const s = l.source || 'Other';
        sourceCount[s] = (sourceCount[s] || 0) + 1;
      }
      charts.source.labels = Object.keys(sourceCount);
      charts.source.data = Object.values(sourceCount);

      // Self performance
      usersData = [{
        fullName: user.fullName,
        role: user.role,
        totalLeads: summary.totalLeads,
        newLeads: summary.newLeads,
        inProgressLeads: summary.inProgressLeads,
        assignedLeads: summary.assignedLeads,
        dealMakingLeads: summary.dealMakingLeads,
        dealDoneLeads: summary.dealDoneLeads,
        dealDropLeads: summary.dealDropLeads,
        otherLeads: summary.otherLeads,
        conversionRate: summary.totalLeads
          ? Math.round((summary.dealDoneLeads / summary.totalLeads) * 100)
          : 0
      }];

      // Chair & revenue analytics
      const dealDoneWithReqs = myLeads.filter(l => {
        if (l.status !== 'Deal Done') return false;
        if (!Array.isArray(l.normalizedRequirements) || !l.normalizedRequirements.length) return false;
        
        if (Object.keys(dateFilter).length > 0) {
          const dealDoneHistory = l.statusHistory?.find(h => h.status === 'Deal Done');
          if (dealDoneHistory) {
            const histTime = new Date(dealDoneHistory.createdAt).getTime();
            if (dateFilter.$gte && histTime < new Date(dateFilter.$gte).getTime()) return false;
            if (dateFilter.$lte && histTime > new Date(dateFilter.$lte).getTime()) return false;
          }
        }
        return true;
      });

      const chairsByUser = {};
      const revenueByUser = {};
      const chairsByModel = {};

      for (const l of dealDoneWithReqs) {
        for (const req of l.normalizedRequirements) {

          if (req.itemType !== 'Chair') continue;

          const userName = user.fullName;
          const modelName = req.item?.modelName || 'Unknown Model';

          const qty = Number(req.quantity) || 0;
          const unit = Number(req.unitPrice) || 0;
          const totalAmount = unit * qty;

          chairsByUser[userName] =
            (chairsByUser[userName] || 0) + qty;

          revenueByUser[userName] =
            (revenueByUser[userName] || 0) + totalAmount;

          chairsByModel[modelName] =
            (chairsByModel[modelName] || 0) + qty;
        }
      }

      charts.chairsByUser = { labels: Object.keys(chairsByUser), data: Object.values(chairsByUser) };
      charts.revenueByUser = { labels: Object.keys(revenueByUser), data: Object.values(revenueByUser) };
      charts.chairsByModel = { labels: Object.keys(chairsByModel), data: Object.values(chairsByModel) };

      // Monthly trend using statusHistory timestamp
      const monthlyStats = {};
      for (const l of dealDoneWithReqs) {
        const dealDoneHistory = l.statusHistory?.find(h => h.status === 'Deal Done');
        const d = dealDoneHistory ? new Date(dealDoneHistory.createdAt) : new Date(l.updatedAt);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        
        for (const req of l.normalizedRequirements) {

          if (!monthlyStats[key]) {
            monthlyStats[key] = {
              chairs: 0,
              revenue: 0
            };
          }

          const qty = Number(req.quantity) || 0;
          const unit = Number(req.unitPrice) || 0;

          if (req.itemType === 'Chair') {
            monthlyStats[key].chairs += qty;
          }

          monthlyStats[key].revenue += unit * qty;
        }
      }
      const sortedKeys = Object.keys(monthlyStats).sort();
      charts.monthlyTrend = {
        labels: sortedKeys,
        chairs: sortedKeys.map(k => monthlyStats[k].chairs),
        revenue: sortedKeys.map(k => monthlyStats[k].revenue)
      };

      // Recent activity
      activity = myLeads
        .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
        .slice(0, 10)
        .map(l => ({
          message: `${l.customer_name} - ${l.status} (${l.assignedTo ? 'Assigned to ' + l.assignedTo.fullName : 'Unassigned'})`,
          time: new Date(l.updatedAt).toLocaleString()
        }));
    }

    // STATUS CHART Setup
    charts.status = {
      labels: [...FIXED_STATUSES, 'Other'],
      data: [
        summary.newLeads,
        summary.inProgressLeads,
        summary.assignedLeads,
        summary.dealMakingLeads,
        summary.dealDoneLeads,
        summary.dealDropLeads,
        summary.otherLeads
      ],
      colors: [
        '#0d6efd', // New
        '#ffc107', // In Progress
        '#0dcaf0', // Assigned
        '#6f42c1', // Deal Making
        '#198754', // Deal Done
        '#dc3545', // Deal Drop
        '#6c757d'  // Other
      ]
    };

    // Render view
    res.render('index', {
      user,
      summary,
      charts,
      users: usersData,
      activity,
      activePage: 'dashboard',
      activeRange,
      fromDate: from || '',
      toDate: to || ''
    });
  } catch (err) {
    console.error('Dashboard error', err);
    res.status(500).send('Server error');
  }
};