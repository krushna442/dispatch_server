import express from 'express';
import { query, queryOne } from '../config/db.js';
import { protectRoute, authorizeRoles } from '../middleware/auth.js';
import { normalizeCustomerPreset } from '../utils/customerConfig.js';

const router = express.Router();
router.use(protectRoute);

function getIstToday() {
  const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const y = ist.getFullYear();
  const m = String(ist.getMonth() + 1).padStart(2, '0');
  const d = String(ist.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function appendCustomerCondition(colPrefix, customerFilter, clauses, params) {
  if (!customerFilter || customerFilter === 'all') return;
  const norm = normalizeCustomerPreset(customerFilter, null);
  const custName = norm.customer_name || customerFilter;
  const vendCode = norm.vendor_code || customerFilter;

  if (colPrefix === 'dp') {
    if (custName === 'ASL PNR MBP' || vendCode === '7201012') {
      clauses.push("(dp.customer_name = 'ASL PNR MBP' OR dp.vendor_code = '7201012' OR dp.customer_name IN ('MBP', 'MBP (7201012)', 'ASL & Switch Mobility'))");
    } else {
      clauses.push('(dp.customer_name = ? OR dp.vendor_code = ?)');
      params.push(custName, vendCode);
    }
  } else {
    // scan_logs sl LEFT JOIN despatch_plans dp ON sl.plan_id = dp.id
    if (custName === 'ASL PNR MBP' || vendCode === '7201012') {
      clauses.push("(sl.vendor_code = '7201012' OR dp.vendor_code = '7201012' OR dp.customer_name IN ('ASL PNR MBP', 'MBP', 'MBP (7201012)', 'ASL & Switch Mobility'))");
    } else {
      clauses.push('(sl.vendor_code = ? OR dp.vendor_code = ? OR dp.customer_name = ?)');
      params.push(vendCode, vendCode, custName);
    }
  }
}

function buildAnalyticsFilters(req, { includeDates = true, includeStatus = true, includeSearch = true } = {}) {
  const { startDate, endDate, customer_name, status, search, user_id } = req.query;

  const dpClauses = ['1=1'];
  const dpParams = [];

  const slClauses = ["(sl.status IS NULL OR sl.status = 'success')"];
  const slParams = [];

  // Role scoping
  if (req.user.role !== 'admin') {
    if (req.user.customer_name || req.user.vendor_code) {
      dpClauses.push('(dp.customer_name = ? OR dp.vendor_code = ? OR dp.user_id = ?)');
      dpParams.push(req.user.customer_name || '', req.user.vendor_code || '', req.user.id);

      if (req.user.role === 'sales') {
        slClauses.push('(sl.vendor_code = ? OR sl.user_id = ? OR dp.customer_name = ? OR dp.vendor_code = ?)');
        slParams.push(req.user.vendor_code || '', req.user.id, req.user.customer_name || '', req.user.vendor_code || '');
      } else {
        slClauses.push('sl.user_id = ?');
        slParams.push(req.user.id);
      }
    } else {
      dpClauses.push('dp.user_id = ?');
      dpParams.push(req.user.id);
      slClauses.push('sl.user_id = ?');
      slParams.push(req.user.id);
    }
  }

  // Customer filter
  appendCustomerCondition('dp', customer_name, dpClauses, dpParams);
  appendCustomerCondition('sl', customer_name, slClauses, slParams);

  // Specific uploader filter
  if (user_id) {
    dpClauses.push('dp.user_id = ?');
    dpParams.push(user_id);
    slClauses.push('dp.user_id = ?');
    slParams.push(user_id);
  }

  // Plan status filter
  if (includeStatus && status && status !== 'all') {
    dpClauses.push('dp.status = ?');
    dpParams.push(status);
    slClauses.push('dp.status = ?');
    slParams.push(status);
  }

  // Date range filter
  if (includeDates) {
    if (startDate && endDate) {
      if (startDate === endDate) {
        dpClauses.push('dp.plan_date = ?');
        dpParams.push(startDate);
      } else {
        dpClauses.push('dp.plan_date BETWEEN ? AND ?');
        dpParams.push(startDate, endDate);
      }
      slClauses.push('sl.scan_date >= ? AND sl.scan_date <= ?');
      slParams.push(`${startDate} 00:00:00`, `${endDate} 23:59:59`);
    } else if (startDate) {
      dpClauses.push('dp.plan_date >= ?');
      dpParams.push(startDate);
      slClauses.push('sl.scan_date >= ?');
      slParams.push(`${startDate} 00:00:00`);
    } else if (endDate) {
      dpClauses.push('dp.plan_date <= ?');
      dpParams.push(endDate);
      slClauses.push('sl.scan_date <= ?');
      slParams.push(`${endDate} 23:59:59`);
    }
  }

  // Search filter
  if (includeSearch && search && String(search).trim()) {
    const term = `%${String(search).trim()}%`;
    dpClauses.push(`(
      dp.part_number LIKE ? 
      OR dp.customer_name LIKE ? 
      OR dp.vendor_code LIKE ? 
      OR EXISTS (SELECT 1 FROM users u2 WHERE u2.id = dp.user_id AND (u2.name LIKE ? OR u2.username LIKE ?))
      OR EXISTS (SELECT 1 FROM scan_logs sl2 JOIN users su2 ON sl2.user_id = su2.id WHERE sl2.plan_id = dp.id AND (su2.name LIKE ? OR su2.username LIKE ?))
    )`);
    dpParams.push(term, term, term, term, term, term, term);

    slClauses.push(`(
      sl.part_number LIKE ?
      OR sl.vendor_code LIKE ?
      OR dp.customer_name LIKE ?
      OR EXISTS (SELECT 1 FROM users su2 WHERE su2.id = sl.user_id AND (su2.name LIKE ? OR su2.username LIKE ?))
      OR EXISTS (SELECT 1 FROM users uu2 WHERE uu2.id = dp.user_id AND (uu2.name LIKE ? OR uu2.username LIKE ?))
    )`);
    slParams.push(term, term, term, term, term, term, term);
  }

  return {
    dpWhere: `WHERE ${dpClauses.join(' AND ')}`,
    dpParams,
    slWhere: `WHERE ${slClauses.join(' AND ')}`,
    slParams,
  };
}

router.get('/summary', async (req, res) => {
  try {
    const today = getIstToday();
    const { dpWhere, dpParams, slWhere, slParams } = buildAnalyticsFilters(req);
    const { slWhere: todayBaseWhere, slParams: todayBaseParams } = buildAnalyticsFilters(req, {
      includeDates: false,
      includeStatus: false,
      includeSearch: false,
    });

    const [plansStats, filteredScanStats, todayScanStats] = await Promise.all([
      queryOne(`
        SELECT 
          COUNT(*) as total_plans,
          SUM(CASE WHEN dp.status = 'completed' THEN 1 ELSE 0 END) as completed_plans,
          SUM(CASE WHEN dp.status = 'pending' THEN 1 ELSE 0 END) as pending_plans,
          COALESCE(SUM(dp.quantity), 0) as total_target_qty,
          COALESCE(SUM(dp.scanned_quantity), 0) as total_actual_qty
        FROM despatch_plans dp
        ${dpWhere}
      `, dpParams),
      queryOne(`
        SELECT COUNT(*) as total_scans
        FROM scan_logs sl
        LEFT JOIN despatch_plans dp ON sl.plan_id = dp.id
        ${slWhere}
      `, slParams),
      queryOne(`
        SELECT COUNT(*) as today_scans
        FROM scan_logs sl
        LEFT JOIN despatch_plans dp ON sl.plan_id = dp.id
        ${todayBaseWhere} AND sl.scan_date >= ? AND sl.scan_date <= ?
      `, [...todayBaseParams, `${today} 00:00:00`, `${today} 23:59:59`]),
    ]);

    const total = Number(plansStats?.total_plans || 0);
    const completed = Number(plansStats?.completed_plans || 0);
    const completion_rate = total > 0 ? Number(((completed / total) * 100).toFixed(2)) : 0;

    res.json({
      total_plans: total,
      completed_plans: completed,
      pending_plans: Number(plansStats?.pending_plans || 0),
      total_target_qty: Number(plansStats?.total_target_qty || 0),
      total_actual_qty: Number(plansStats?.total_actual_qty || 0),
      today_scans: Number(todayScanStats?.today_scans || 0),
      total_scans: Number(filteredScanStats?.total_scans || 0),
      completion_rate,
    });
  } catch (error) {
    console.error('Analytics summary error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/daily', async (req, res) => {
  try {
    const { slWhere, slParams } = buildAnalyticsFilters(req);
    const hasDates = Boolean(req.query.startDate || req.query.endDate);
    const fallbackRange = hasDates ? '' : ' AND sl.scan_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)';

    const stats = await query(`
      SELECT DATE(sl.scan_date) as date, COUNT(*) as count 
      FROM scan_logs sl
      LEFT JOIN despatch_plans dp ON sl.plan_id = dp.id
      ${slWhere}${fallbackRange}
      GROUP BY DATE(sl.scan_date)
      ORDER BY date ASC
    `, slParams);

    res.json(stats);
  } catch (error) {
    console.error('Analytics daily error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/parts', async (req, res) => {
  try {
    const { slWhere, slParams } = buildAnalyticsFilters(req);

    const stats = await query(`
      SELECT sl.part_number, COUNT(*) as scan_count 
      FROM scan_logs sl
      LEFT JOIN despatch_plans dp ON sl.plan_id = dp.id
      ${slWhere}
      GROUP BY sl.part_number
      ORDER BY scan_count DESC
      LIMIT 20
    `, slParams);

    res.json(stats);
  } catch (error) {
    console.error('Analytics parts error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/users', authorizeRoles('admin', 'sales'), async (req, res) => {
  try {
    let userFilter = '';
    const userParams = [];
    if (req.user.role === 'sales' && (req.user.customer_name || req.user.vendor_code)) {
      userFilter = 'WHERE u.customer_name = ? OR u.vendor_code = ?';
      userParams.push(req.user.customer_name || '', req.user.vendor_code || '');
    }

    const { dpWhere, dpParams, slWhere, slParams } = buildAnalyticsFilters(req);

    const [
      usersList,
      uploadedAgg,
      scanAgg,
      uploaderCustomers,
      scannerCustomers,
      scannedByRows,
      scannedForRows,
    ] = await Promise.all([
      query(`SELECT id, name, username, role, customer_name, vendor_code FROM users u ${userFilter}`, userParams),
      query(`
        SELECT 
          dp.user_id,
          COUNT(*) as uploaded_plans,
          SUM(CASE WHEN dp.status = 'completed' THEN 1 ELSE 0 END) as completed_uploaded_plans
        FROM despatch_plans dp
        ${dpWhere}
        GROUP BY dp.user_id
      `, dpParams),
      query(`
        SELECT 
          sl.user_id,
          COUNT(*) as scans,
          COUNT(DISTINCT sl.plan_id) as user_scanned_plans,
          COUNT(DISTINCT CASE WHEN dp.status = 'completed' THEN sl.plan_id ELSE NULL END) as completed_scanned_plans,
          MAX(sl.scan_date) as last_active
        FROM scan_logs sl
        LEFT JOIN despatch_plans dp ON sl.plan_id = dp.id
        ${slWhere}
        GROUP BY sl.user_id
      `, slParams),
      query(`
        SELECT DISTINCT dp.user_id, dp.customer_name
        FROM despatch_plans dp
        ${dpWhere} AND dp.customer_name IS NOT NULL AND dp.customer_name != ''
      `, dpParams),
      query(`
        SELECT DISTINCT sl.user_id, dp.customer_name
        FROM scan_logs sl
        JOIN despatch_plans dp ON sl.plan_id = dp.id
        ${slWhere} AND dp.customer_name IS NOT NULL AND dp.customer_name != ''
      `, slParams),
      query(`
        SELECT 
          dp.user_id as uploader_id,
          sl.user_id as scanner_id,
          su.name as scanner_name,
          su.username as scanner_username,
          su.role as scanner_role,
          COUNT(*) as scan_count
        FROM scan_logs sl
        JOIN despatch_plans dp ON sl.plan_id = dp.id
        JOIN users su ON sl.user_id = su.id
        ${slWhere}
        GROUP BY dp.user_id, sl.user_id, su.name, su.username, su.role
        ORDER BY scan_count DESC
      `, slParams),
      query(`
        SELECT 
          sl.user_id as scanner_id,
          dp.user_id as uploader_id,
          uu.name as uploader_name,
          uu.username as uploader_username,
          uu.role as uploader_role,
          COUNT(*) as scan_count,
          COUNT(DISTINCT dp.id) as plans_count
        FROM scan_logs sl
        JOIN despatch_plans dp ON sl.plan_id = dp.id
        JOIN users uu ON dp.user_id = uu.id
        ${slWhere}
        GROUP BY sl.user_id, dp.user_id, uu.name, uu.username, uu.role
        ORDER BY scan_count DESC
      `, slParams),
    ]);

    const uploadedMap = new Map(uploadedAgg.map((r) => [r.user_id, r]));
    const scanMap = new Map(scanAgg.map((r) => [r.user_id, r]));

    const customerMap = {};
    for (const r of uploaderCustomers) {
      if (!customerMap[r.user_id]) customerMap[r.user_id] = new Set();
      customerMap[r.user_id].add(r.customer_name);
    }
    for (const r of scannerCustomers) {
      if (!customerMap[r.user_id]) customerMap[r.user_id] = new Set();
      customerMap[r.user_id].add(r.customer_name);
    }

    const scannedByMap = {};
    for (const r of scannedByRows) {
      if (!scannedByMap[r.uploader_id]) scannedByMap[r.uploader_id] = [];
      scannedByMap[r.uploader_id].push({
        scanner_id: r.scanner_id,
        scanner_name: r.scanner_name || r.scanner_username || 'Unknown',
        scanner_username: r.scanner_username,
        scanner_role: r.scanner_role,
        scan_count: Number(r.scan_count),
      });
    }

    const scannedForMap = {};
    for (const r of scannedForRows) {
      if (!scannedForMap[r.scanner_id]) scannedForMap[r.scanner_id] = [];
      scannedForMap[r.scanner_id].push({
        uploader_id: r.uploader_id,
        uploader_name: r.uploader_name || r.uploader_username || 'Unknown',
        uploader_username: r.uploader_username,
        uploader_role: r.uploader_role,
        scan_count: Number(r.scan_count),
        plans_count: Number(r.plans_count),
      });
    }

    const enrichedStats = usersList.map((u) => {
      const up = uploadedMap.get(u.id);
      const sc = scanMap.get(u.id);

      const uploaded = Number(up?.uploaded_plans || 0);
      const completedUploaded = Number(up?.completed_uploaded_plans || 0);
      const scanned = Number(sc?.user_scanned_plans || 0);
      const completedScanned = Number(sc?.completed_scanned_plans || 0);
      const scans = Number(sc?.scans || 0);

      let total_plans = 0;
      let completed_plans = 0;

      if (u.role === 'operator') {
        total_plans = scanned;
        completed_plans = completedScanned;
      } else if (uploaded > 0) {
        total_plans = uploaded;
        completed_plans = completedUploaded;
      } else {
        total_plans = scanned;
        completed_plans = completedScanned;
      }

      const userCustomersSet = customerMap[u.id] || new Set();
      if (u.customer_name) userCustomersSet.add(u.customer_name);
      const activeCustomers = Array.from(userCustomersSet);

      return {
        id: u.id,
        name: u.name,
        username: u.username,
        role: u.role,
        customer_name: u.customer_name,
        vendor_code: u.vendor_code,
        customers: activeCustomers,
        total_plans,
        completed_plans,
        uploaded_plans: uploaded,
        completed_uploaded_plans: completedUploaded,
        scans,
        user_scanned_plans: scanned,
        completed_scanned_plans: completedScanned,
        last_active: sc?.last_active || null,
        scanned_by: scannedByMap[u.id] || [],
        scanned_for: scannedForMap[u.id] || [],
      };
    });

    enrichedStats.sort((a, b) => b.scans - a.scans || b.uploaded_plans - a.uploaded_plans);
    res.json(enrichedStats);
  } catch (error) {
    console.error('Analytics users error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/analytics/plans - Detailed audit of ALL matching plans (no 500 cap)
router.get('/plans', async (req, res) => {
  try {
    const { dpWhere, dpParams } = buildAnalyticsFilters(req);

    const plans = await query(`
      SELECT 
        dp.id,
        dp.user_id,
        dp.part_number,
        dp.quantity,
        dp.scanned_quantity,
        dp.balance_quantity,
        dp.status,
        dp.plan_date,
        dp.schedule_date,
        dp.customer_name,
        dp.vendor_code,
        dp.gate_pass_number,
        dp.is_historical,
        dp.created_at,
        dp.updated_at,
        u.name as uploader_name,
        u.username as uploader_username,
        u.role as uploader_role
      FROM despatch_plans dp
      LEFT JOIN users u ON dp.user_id = u.id
      ${dpWhere}
      ORDER BY dp.plan_date DESC, dp.id DESC
    `, dpParams);

    if (plans.length === 0) {
      return res.json([]);
    }

    // Aggregate scanners across all matching plans in a single query (avoids IN (...) param limits)
    const scanRows = await query(`
      SELECT 
        sl.plan_id,
        sl.user_id as scanner_id,
        su.name as scanner_name,
        su.username as scanner_username,
        su.role as scanner_role,
        COUNT(*) as scan_count,
        MAX(sl.scan_date) as last_scanned_at
      FROM scan_logs sl
      JOIN despatch_plans dp ON sl.plan_id = dp.id
      LEFT JOIN users su ON sl.user_id = su.id
      ${dpWhere} AND (sl.status IS NULL OR sl.status = 'success')
      GROUP BY sl.plan_id, sl.user_id, su.name, su.username, su.role
      ORDER BY scan_count DESC
    `, dpParams);

    const scannerMap = {};
    for (const r of scanRows) {
      if (!scannerMap[r.plan_id]) scannerMap[r.plan_id] = [];
      scannerMap[r.plan_id].push({
        scanner_id: r.scanner_id,
        scanner_name: r.scanner_name || r.scanner_username || 'Unknown',
        scanner_username: r.scanner_username,
        scanner_role: r.scanner_role,
        scan_count: Number(r.scan_count),
        last_scanned_at: r.last_scanned_at,
      });
    }

    const result = plans.map((p) => {
      const scanners = scannerMap[p.id] || [];
      const totalActualScanned = scanners.reduce((sum, s) => sum + s.scan_count, 0);
      const effectiveScanned = Math.max(p.scanned_quantity || 0, totalActualScanned);
      const targetQty = Number(p.quantity) || 0;
      const balanceQty = Math.max(0, targetQty - effectiveScanned);
      const fulfillment_pct =
        targetQty > 0 ? Math.min(100, Math.round((effectiveScanned / targetQty) * 100)) : 0;

      return {
        id: p.id,
        part_number: p.part_number,
        quantity: targetQty,
        scanned_quantity: effectiveScanned,
        balance_quantity: balanceQty,
        fulfillment_pct,
        status: targetQty > 0 && effectiveScanned >= targetQty ? 'completed' : p.status,
        plan_date: p.plan_date,
        schedule_date: p.schedule_date,
        customer_name: p.customer_name,
        vendor_code: p.vendor_code,
        gate_pass_number: p.gate_pass_number,
        is_historical: p.is_historical,
        created_at: p.created_at,
        uploader: {
          id: p.user_id,
          name: p.uploader_name || 'System / Unassigned',
          username: p.uploader_username,
          role: p.uploader_role,
        },
        scanners,
      };
    });

    res.json(result);
  } catch (error) {
    console.error('Analytics plans error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;
