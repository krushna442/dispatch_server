import express from 'express';
import { query, queryOne, execute } from '../config/db.js';
import { protectRoute, authorizeRoles } from '../middleware/auth.js';
import { emitToAll } from '../utils/socket.js';
import { logActivity } from '../utils/activityLogger.js';
import { notifyPlanAdd } from '../services/mailService.js';
import { normalizeCustomerPreset } from '../utils/customerConfig.js';

const router = express.Router();
router.use(protectRoute);

// Standard customer presets with their respective vendor codes
const PRESET_CUSTOMERS = [
  { customer_name: 'ASL PNR MBP', vendor_code: '7201012' },
  { customer_name: 'ASL ALW MBP', vendor_code: '7205761' },
  { customer_name: 'ASL ALH MBP', vendor_code: '7200868' },
  { customer_name: 'Switch Mobility', vendor_code: '7207001' },
  { customer_name: 'Tata Motors (TML)', vendor_code: 'R64535' },
  { customer_name: 'IPLT', vendor_code: '10830-6' },
  { customer_name: 'VE Commercial Vehicles (VECV)', vendor_code: 'V113072' },
];

// Helper to find vendor code by customer name (with smart alias & keyword matching)
function getPresetVendorCode(customerName) {
  if (!customerName) return null;
  const norm = normalizeCustomerPreset(customerName, null);
  if (norm.vendor_code) return norm.vendor_code;
  return null;
}

// GET /api/plans/customers - Unique customers list merged with standard presets
router.get('/customers', async (req, res) => {
  try {
    const dbCustomers = await query(`
      SELECT DISTINCT customer_name, vendor_code 
      FROM (
        SELECT customer_name, vendor_code FROM despatch_plans WHERE customer_name IS NOT NULL AND customer_name != ''
        UNION
        SELECT customer_name, vendor_code FROM users WHERE customer_name IS NOT NULL AND customer_name != ''
      ) AS combined
      ORDER BY customer_name ASC
    `);

    const customerMap = new Map();
    // 1. Add standard presets
    for (const p of PRESET_CUSTOMERS) {
      customerMap.set(p.customer_name.toLowerCase().trim(), {
        customer_name: p.customer_name,
        vendor_code: p.vendor_code,
      });
    }
    // 2. Add or update with database entries, strictly normalized
    for (const row of dbCustomers) {
      const norm = normalizeCustomerPreset(row.customer_name, row.vendor_code);
      if (norm.customer_name) {
        const key = norm.customer_name.toLowerCase().trim();
        if (customerMap.has(key)) {
          if (norm.vendor_code) {
            customerMap.get(key).vendor_code = norm.vendor_code;
          }
        } else {
          customerMap.set(key, norm);
        }
      }
    }

    res.json(Array.from(customerMap.values()));
  } catch (error) {
    console.error('Error fetching customers:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const startDate = req.query.startDate || req.query.fromDate;
    const endDate = req.query.endDate || req.query.toDate;
    const singleDate = req.query.date;
    const customerFilter = req.query.customer_name || req.query.customer;
    
    let sql = `
      SELECT 
        dp.*,
        u.name as uploader_name,
        u.username as uploader_username,
        u.role as uploader_role
      FROM despatch_plans dp
      LEFT JOIN users u ON dp.user_id = u.id
      WHERE 1=1
    `;
    let params = [];

    // Filter by customer if requested (or 'all' for all customers)
    if (customerFilter && customerFilter !== 'all') {
      const normFilter = normalizeCustomerPreset(customerFilter, null);
      if (normFilter.customer_name === 'ASL PNR MBP' || customerFilter === '7201012') {
        sql += " AND (dp.customer_name = 'ASL PNR MBP' OR dp.vendor_code = '7201012' OR dp.customer_name IN ('MBP', 'MBP (7201012)', 'ASL & Switch Mobility'))";
      } else {
        sql += ' AND (dp.customer_name = ? OR dp.vendor_code = ?)';
        params.push(normFilter.customer_name || customerFilter, normFilter.vendor_code || customerFilter);
      }
    }

    // Role-based visibility:
    // Operator is constrained to their assigned customer group / vendor code if set
    // Sales users with a dedicated customer see plans matching their customer OR any plan they uploaded
    // Admins see all plans across all customers
    if (req.user.role === 'operator') {
      if (req.user.customer_name || req.user.vendor_code) {
        sql += ' AND (dp.customer_name = ? OR dp.vendor_code = ? OR dp.user_id = ?)';
        params.push(req.user.customer_name || '', req.user.vendor_code || '', req.user.id);
      }
    } else if (req.user.role === 'sales' && req.user.customer_name) {
      sql += ' AND (dp.customer_name = ? OR dp.vendor_code = ? OR dp.user_id = ?)';
      params.push(req.user.customer_name, req.user.vendor_code || '', req.user.id);
    }
    
    if (startDate && endDate) {
      if (startDate === endDate) {
        if (startDate === today) {
          sql += " AND (dp.plan_date = ? OR (dp.plan_date < ? AND dp.status = 'pending' AND dp.balance_quantity > 0 AND COALESCE(dp.is_historical, 0) = 0))";
          params.push(startDate, startDate);
        } else {
          sql += ' AND dp.plan_date = ?';
          params.push(startDate);
        }
      } else {
        if (endDate >= today) {
          sql += " AND ((dp.plan_date BETWEEN ? AND ?) OR (dp.plan_date < ? AND dp.status = 'pending' AND dp.balance_quantity > 0 AND COALESCE(dp.is_historical, 0) = 0))";
          params.push(startDate, endDate, startDate);
        } else {
          sql += ' AND dp.plan_date BETWEEN ? AND ?';
          params.push(startDate, endDate);
        }
      }
    } else {
      const dateFilter = singleDate || today;
      const isToday = dateFilter === today;
      if (isToday) {
        // Include today's plans + active pending carryovers (exclude historical archive plans)
        sql += " AND (dp.plan_date = ? OR (dp.plan_date < ? AND dp.status = 'pending' AND dp.balance_quantity > 0 AND COALESCE(dp.is_historical, 0) = 0))";
        params.push(dateFilter, dateFilter);
      } else {
        sql += ' AND dp.plan_date = ?';
        params.push(dateFilter);
      }
    }
    
    sql += ' ORDER BY dp.plan_date DESC, dp.id DESC';
    
    const plans = await query(sql, params);
    const normalizedPlans = plans.map(p => {
      const norm = normalizeCustomerPreset(p.customer_name, p.vendor_code);
      return {
        ...p,
        customer_name: norm.customer_name || p.customer_name,
        vendor_code: norm.vendor_code || p.vendor_code
      };
    });
    res.json(normalizedPlans);
  } catch (error) {
    console.error('Error fetching plans:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Shared helper to upsert a dispatch plan item (merges with open non-gate-passed plan if same user/part/customer)
async function upsertPlanRecord({
  userId,
  partNumber,
  quantity,
  customer,
  vendor,
  targetDate,
  scheduleDate
}) {
  const cleanPart = String(partNumber || '').trim().toUpperCase();
  const qty = Number(quantity);
  if (!cleanPart || !Number.isFinite(qty) || qty <= 0) {
    return null;
  }

  let existing = [];
  if (customer) {
    existing = await query(
      `SELECT * FROM despatch_plans 
       WHERE user_id = ? 
         AND part_number = ? 
         AND gate_pass_number IS NULL
         AND COALESCE(is_historical, 0) = 0
         AND (customer_name = ? OR (vendor_code IS NOT NULL AND vendor_code != '' AND vendor_code = ?))
         AND (plan_date = ? OR (plan_date < ? AND status = 'pending' AND balance_quantity > 0))
       ORDER BY (plan_date = ?) DESC, plan_date DESC, id DESC
       LIMIT 1`,
      [userId, cleanPart, customer, vendor || '', targetDate, targetDate, targetDate]
    );
  } else {
    existing = await query(
      `SELECT * FROM despatch_plans 
       WHERE user_id = ? 
         AND part_number = ? 
         AND gate_pass_number IS NULL
         AND COALESCE(is_historical, 0) = 0
         AND (customer_name IS NULL OR customer_name = '')
         AND (plan_date = ? OR (plan_date < ? AND status = 'pending' AND balance_quantity > 0))
       ORDER BY (plan_date = ?) DESC, plan_date DESC, id DESC
       LIMIT 1`,
      [userId, cleanPart, targetDate, targetDate, targetDate]
    );
  }

  if (existing.length > 0) {
    const e = existing[0];
    const newQuantity = Number(e.quantity) + qty;
    const newBalance = Number(e.balance_quantity) + qty;
    const newStatus = newBalance > 0 ? 'pending' : 'completed';

    await execute(
      'UPDATE despatch_plans SET quantity = ?, balance_quantity = ?, status = ?, vendor_code = COALESCE(?, vendor_code), updated_at = NOW() WHERE id = ?',
      [newQuantity, newBalance, newStatus, vendor, e.id]
    );
    return { action: 'updated', id: e.id, quantity: newQuantity, balance_quantity: newBalance, status: newStatus };
  }

  const insertRes = await execute(
    "INSERT INTO despatch_plans (user_id, part_number, quantity, balance_quantity, scanned_quantity, status, plan_date, schedule_date, customer_name, vendor_code) VALUES (?, ?, ?, ?, 0, 'pending', ?, ?, ?, ?)",
    [userId, cleanPart, qty, qty, targetDate, scheduleDate || targetDate, customer, vendor]
  );
  return { action: 'created', id: insertRes.insertId, quantity: qty, balance_quantity: qty, status: 'pending' };
}

router.post('/import', authorizeRoles('admin', 'sales'), async (req, res) => {
  try {
    const plans = req.body;
    if (!Array.isArray(plans)) {
      return res.status(400).json({ message: 'Invalid format. Expected array of plans.' });
    }
    
    const today = new Date().toISOString().split('T')[0];
    
    for (const plan of plans) {
      const { part_number, quantity, user_id, customer_name, vendor_code, schedule_date, plan_date } = plan;
      const targetUserId = user_id || req.user.id;
      const rawCustomer = (customer_name && String(customer_name).trim()) || req.user.customer_name || null;
      const rawVendor = (vendor_code && String(vendor_code).trim()) || req.user.vendor_code || null;
      const normalized = normalizeCustomerPreset(rawCustomer, rawVendor);
      const customer = normalized.customer_name;
      let vendor = normalized.vendor_code;
      const targetDate = plan_date || schedule_date || today;

      // Auto-lookup vendor_code if customer name is known but vendor_code is missing
      if (customer && !vendor) {
        vendor = getPresetVendorCode(customer);
        if (!vendor) {
          const known = await queryOne(
            'SELECT vendor_code FROM despatch_plans WHERE customer_name = ? AND vendor_code IS NOT NULL AND vendor_code != "" LIMIT 1',
            [customer]
          ) || await queryOne(
            'SELECT vendor_code FROM users WHERE customer_name = ? AND vendor_code IS NOT NULL AND vendor_code != "" LIMIT 1',
            [customer]
          );
          if (known && known.vendor_code) {
            vendor = known.vendor_code;
          }
        }
      }

      await upsertPlanRecord({
        userId: targetUserId,
        partNumber: part_number,
        quantity,
        customer,
        vendor,
        targetDate,
        scheduleDate: schedule_date || targetDate
      });
    }
    
    emitToAll('despatch:plans-changed', { action: 'import' });
    await logActivity(req, {
      action: 'PLAN_IMPORT',
      action_type: 'plan',
      description: `Imported ${plans.length} dispatch plan items`
    });

    // Asynchronously notify subscribed users with attached plan spreadsheet
    notifyPlanAdd({
      uploader: req.user,
      plans,
      customerName: plans[0]?.customer_name || req.user.customer_name,
      vendorCode: plans[0]?.vendor_code || req.user.vendor_code,
      source: 'Excel Import'
    }).catch((err) => console.error('[PlanMail] Notification error:', err?.message || err));

    res.json({ message: 'Plans imported successfully' });
  } catch (error) {
    console.error('Error importing plans:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/', authorizeRoles('admin', 'sales'), async (req, res) => {
  try {
    const { part_number, quantity, user_id, plan_date, schedule_date, customer_name, vendor_code } = req.body;
    const targetUserId = user_id || req.user.id;
    const date = plan_date || new Date().toISOString().split('T')[0];
    const rawCustomer = (customer_name && String(customer_name).trim()) || req.user.customer_name || null;
    const rawVendor = (vendor_code && String(vendor_code).trim()) || req.user.vendor_code || null;
    const normalized = normalizeCustomerPreset(rawCustomer, rawVendor);
    const customer = normalized.customer_name;
    let vendor = normalized.vendor_code;
    
    if (customer && !vendor) {
      vendor = getPresetVendorCode(customer);
      if (!vendor) {
        const known = await queryOne(
          'SELECT vendor_code FROM despatch_plans WHERE customer_name = ? AND vendor_code IS NOT NULL AND vendor_code != "" LIMIT 1',
          [customer]
        ) || await queryOne(
          'SELECT vendor_code FROM users WHERE customer_name = ? AND vendor_code IS NOT NULL AND vendor_code != "" LIMIT 1',
          [customer]
        );
        if (known && known.vendor_code) {
          vendor = known.vendor_code;
        }
      }
    }

    const result = await upsertPlanRecord({
      userId: targetUserId,
      partNumber: part_number,
      quantity,
      customer,
      vendor,
      targetDate: date,
      scheduleDate: schedule_date || date
    });

    if (!result) {
      return res.status(400).json({ message: 'Valid part number and positive quantity are required' });
    }
    
    emitToAll('despatch:plans-changed', { action: result.action === 'updated' ? 'update' : 'create' });
    await logActivity(req, {
      action: result.action === 'updated' ? 'PLAN_UPDATE' : 'PLAN_CREATE',
      action_type: 'plan',
      description: `${result.action === 'updated' ? 'Added to existing' : 'Created'} plan for part ${String(part_number).trim().toUpperCase()} (+Qty: ${quantity}, Total: ${result.quantity})${customer ? ` for customer "${customer}"` : ''}`
    });

    // Asynchronously notify subscribed users
    notifyPlanAdd({
      uploader: req.user,
      plans: [{
        part_number: String(part_number).trim().toUpperCase(),
        quantity: Number(quantity),
        schedule_date: schedule_date || date,
        plan_date: date,
        customer_name: customer,
        vendor_code: vendor
      }],
      customerName: customer,
      vendorCode: vendor,
      source: 'Manual Form'
    }).catch((err) => console.error('[PlanMail] Notification error:', err?.message || err));

    res.status(result.action === 'updated' ? 200 : 201).json({
      message: result.action === 'updated' ? 'Quantity added to existing plan successfully' : 'Plan created successfully',
      plan: result
    });
  } catch (error) {
    console.error('Error creating plan:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/:id', authorizeRoles('admin', 'sales'), async (req, res) => {
  try {
    const { quantity, schedule_date, customer_name, vendor_code } = req.body;
    const planId = req.params.id;
    
    const plan = await query('SELECT * FROM despatch_plans WHERE id = ?', [planId]);
    if (!plan.length) return res.status(404).json({ message: 'Plan not found' });
    
    const normalized = normalizeCustomerPreset(customer_name, vendor_code);
    const customer = normalized.customer_name;
    const vendor = normalized.vendor_code;
    
    const p = plan[0];
    const scanned = p.scanned_quantity;
    
    if (quantity < scanned) {
      return res.status(400).json({ message: 'Quantity cannot be less than scanned amount' });
    }
    
    const newBalance = quantity - scanned;
    const newStatus = newBalance === 0 ? 'completed' : 'pending';
    const updatedCustomer = customer_name !== undefined ? (customer_name ? customer_name.trim() : null) : p.customer_name;
    let updatedVendor = vendor_code !== undefined ? (vendor_code ? vendor_code.trim() : null) : p.vendor_code;
    
    if (updatedCustomer && !updatedVendor) {
      updatedVendor = getPresetVendorCode(updatedCustomer) || p.vendor_code;
    }

    await execute(
      'UPDATE despatch_plans SET quantity = ?, balance_quantity = ?, status = ?, schedule_date = ?, customer_name = ?, vendor_code = ?, updated_at = NOW() WHERE id = ?',
      [quantity, newBalance, newStatus, schedule_date || p.schedule_date, updatedCustomer, updatedVendor, planId]
    );
    
    emitToAll('despatch:plans-changed', { action: 'update', id: planId });
    await logActivity(req, {
      action: 'PLAN_UPDATE',
      action_type: 'plan',
      description: `Updated plan #${planId} (${p.part_number}, Qty: ${quantity})`
    });
    res.json({ message: 'Plan updated successfully' });
  } catch (error) {
    console.error('Error updating plan:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/:id', authorizeRoles('admin', 'sales'), async (req, res) => {
  try {
    const plan = await query('SELECT * FROM despatch_plans WHERE id = ?', [req.params.id]);
    if (!plan.length) return res.status(404).json({ message: 'Plan not found' });
    
    if (plan[0].scanned_quantity > 0) {
      return res.status(400).json({ message: 'Cannot delete plan with existing scans' });
    }
    
    await execute('DELETE FROM despatch_plans WHERE id = ?', [req.params.id]);
    
    emitToAll('despatch:plans-changed', { action: 'delete', id: req.params.id });
    await logActivity(req, {
      action: 'PLAN_DELETE',
      action_type: 'plan',
      description: `Deleted plan #${req.params.id} (${plan[0].part_number})`
    });
    res.json({ message: 'Plan deleted successfully' });
  } catch (error) {
    console.error('Error deleting plan:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;
