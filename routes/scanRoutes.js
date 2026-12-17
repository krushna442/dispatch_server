import express from 'express';
import crypto from 'crypto';
import { queryOne, execute, getConnection, query } from '../config/db.js';
import { protectRoute, authorizeRoles } from '../middleware/auth.js';
import { parseScanText } from '../utils/parseScanText.js';
import { emitToAll } from '../utils/socket.js';
import { logActivity } from '../utils/activityLogger.js';
import { notifyScan } from '../services/mailService.js';
import { normalizeCustomerPreset } from '../utils/customerConfig.js';

const router = express.Router();
router.use(protectRoute);

router.post('/', async (req, res) => {
  const { raw_scan_text } = req.body;
  if (!raw_scan_text) return res.status(400).json({ message: 'Scan text required' });

  let connection;
  try {
    const parsed = parseScanText(raw_scan_text);
    if (!parsed) {
      return res.status(400).json({ message: 'Could not parse scan text' });
    }

    const { format, partNo, vendorCode, partSlNo, dispatchDate, revNo } = parsed;
    
    if (req.user.vendor_code && vendorCode) {
      const userCode = req.user.vendor_code.trim().toUpperCase();
      const scanCode = vendorCode.trim().toUpperCase();
      const userNorm = userCode.replace(/^V/, '');
      const scanNorm = scanCode.replace(/^V/, '');
      if (userCode !== scanCode && userNorm !== scanNorm) {
        return res.status(400).json({ message: `Vendor code mismatch. Expected: ${req.user.vendor_code}, Got: ${vendorCode}` });
      }
    }

    const unique_key = `${partSlNo}_${dispatchDate || 'ND'}`;

    // Check if this part has already been successfully scanned
    const existingScan = await queryOne(
      "SELECT id, plan_id FROM scan_logs WHERE unique_key = ? AND (status IS NULL OR status = 'success')",
      [unique_key]
    );

    if (existingScan) {
      // Record duplicate scan attempt with status 'reject' and remark 'duplicate scan'
      const scanDateObj = new Date();
      const scanMonth = scanDateObj.getMonth() + 1;
      const scanYear = scanDateObj.getFullYear();
      const rejectUniqueKey = `${unique_key}_REJECT_${Date.now()}`;

      try {
        await execute(
          `INSERT INTO scan_logs 
           (user_id, plan_id, part_number, vendor_code, serial_number, scan_date, scan_month, scan_year, rev_no, format, raw_scan_text, scanned_label, unique_key, status, remark)
           VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, ?, ?, 'reject', 'duplicate scan')`,
          [
            req.user.id,
            existingScan.plan_id || null,
            partNo,
            vendorCode,
            partSlNo,
            scanMonth,
            scanYear,
            revNo,
            format,
            raw_scan_text,
            raw_scan_text,
            rejectUniqueKey
          ]
        );
      } catch (insertErr) {
        console.error('Error recording rejected scan:', insertErr);
      }

      const rejectDetails = {
        partNo,
        vendorCode,
        partSlNo,
        plan_id: existingScan.plan_id,
        raw_scan_text,
        scanned_label: raw_scan_text,
        status: 'reject',
        remark: 'duplicate scan',
        user_id: req.user.id,
        username: req.user.username,
        user_name: req.user.name,
        scanned_at: scanDateObj
      };
      emitToAll('despatch:scan', rejectDetails);

      await logActivity(req, {
        action: 'SCAN_REJECT',
        action_type: 'scan',
        description: `Rejected duplicate scan for part ${partNo} (SN: ${partSlNo || 'N/A'})`
      });

      return res.status(400).json({
        message: 'Duplicate scan detected',
        status: 'reject',
        remark: 'duplicate scan',
        raw_scan_text,
        scanned_label: raw_scan_text,
        user: req.user.username
      });
    }

    // Prioritize pending plans matching the operator's customer group / vendor code (exclude historical archive plans)
    let plan = null;
    if (req.user.vendor_code || req.user.customer_name) {
      plan = await queryOne(
        "SELECT * FROM despatch_plans WHERE part_number = ? AND balance_quantity > 0 AND status = 'pending' AND COALESCE(is_historical, 0) = 0 AND (vendor_code = ? OR customer_name = ?) ORDER BY plan_date ASC LIMIT 1",
        [partNo, req.user.vendor_code || '', req.user.customer_name || '']
      );
    }
    // If not matched yet, prioritize plan matching the vendor code parsed from scanned barcode
    if (!plan && vendorCode) {
      const scanCode = vendorCode.trim();
      const scanNorm = scanCode.toUpperCase().replace(/^V/, '');
      plan = await queryOne(
        `SELECT * FROM despatch_plans 
         WHERE part_number = ? AND balance_quantity > 0 AND status = 'pending' AND COALESCE(is_historical, 0) = 0
           AND (vendor_code = ? OR UPPER(vendor_code) = ? OR UPPER(REPLACE(vendor_code, 'V', '')) = ?) 
         ORDER BY plan_date ASC LIMIT 1`,
        [partNo, scanCode, scanCode.toUpperCase(), scanNorm]
      );
    }
    if (!plan) {
      plan = await queryOne(
        "SELECT * FROM despatch_plans WHERE part_number = ? AND balance_quantity > 0 AND status = 'pending' AND COALESCE(is_historical, 0) = 0 ORDER BY plan_date ASC LIMIT 1",
        [partNo]
      );
    }

    if (!plan) {
      return res.status(400).json({ message: 'Part number not found in despatch plan or already completed' });
    }

    connection = await getConnection();
    await connection.beginTransaction();

    const scanDateObj = new Date();
    const scanMonth = scanDateObj.getMonth() + 1;
    const scanYear = scanDateObj.getFullYear();

    await connection.execute(
      `INSERT INTO scan_logs 
       (user_id, plan_id, part_number, vendor_code, serial_number, scan_date, scan_month, scan_year, rev_no, format, raw_scan_text, scanned_label, unique_key, status, remark)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'success', 'verified')`,
      [req.user.id, plan.id, partNo, vendorCode, partSlNo, scanDateObj, scanMonth, scanYear, revNo, format, raw_scan_text, raw_scan_text, unique_key]
    );

    const newBalance = plan.balance_quantity - 1;
    const newStatus = newBalance === 0 ? 'completed' : 'pending';

    await connection.execute(
      'UPDATE despatch_plans SET balance_quantity = ?, scanned_quantity = scanned_quantity + 1, status = ?, updated_at = NOW() WHERE id = ?',
      [newBalance, newStatus, plan.id]
    );

    await connection.commit();
    connection.release();

    const scanDetails = {
      partNo,
      vendorCode,
      partSlNo,
      plan_id: plan.id,
      raw_scan_text,
      scanned_label: raw_scan_text,
      status: 'success',
      remark: 'verified',
      user_id: req.user.id,
      username: req.user.username,
      user_name: req.user.name,
      scanned_at: scanDateObj
    };
    emitToAll('despatch:scan', scanDetails);

    await logActivity(req, {
      action: 'SCAN_SUCCESS',
      action_type: 'scan',
      description: `Scanned part ${partNo} (SN: ${partSlNo || 'N/A'}) against plan #${plan.id}`
    });

    // Asynchronous non-blocking email notification to subscribed users (queued in background)
    notifyScan({
      part_number: partNo,
      serial_number: partSlNo,
      vendor_code: vendorCode || plan.vendor_code,
      customer_name: plan.customer_name,
      scanned_label: raw_scan_text,
      scanner_name: req.user.name,
      scanner_username: req.user.username,
      plan_id: plan.id,
      balance_quantity: newBalance,
      plan_quantity: plan.quantity
    }).catch((err) => console.error('[ScanMail] Background notification error:', err?.message || err));

    res.json({ message: 'Scan successful', parsed, plan_id: plan.id, raw_scan_text, scanned_label: raw_scan_text, status: 'success' });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); connection.release(); } catch(e) {}
    }
    console.error('Scan error:', error);
    res.status(500).json({ message: 'Server error processing scan' });
  }
});

router.get('/logs', async (req, res) => {
  try {
    let sql = `
      SELECT s.*, u.username, u.name as user_name 
      FROM scan_logs s 
      LEFT JOIN users u ON s.user_id = u.id 
      WHERE 1=1
    `;
    let params = [];
    
    if (req.user.role !== 'admin') {
      if (req.user.role === 'sales' && (req.user.vendor_code || req.user.customer_name)) {
        sql += ' AND (s.vendor_code = ? OR s.user_id = ? OR s.plan_id IN (SELECT id FROM despatch_plans WHERE customer_name = ? OR vendor_code = ?))';
        params.push(req.user.vendor_code || '', req.user.id, req.user.customer_name || '', req.user.vendor_code || '');
      } else if (req.user.vendor_code) {
        sql += ' AND (s.user_id = ? OR s.vendor_code = ?)';
        params.push(req.user.id, req.user.vendor_code);
      } else {
        sql += ' AND s.user_id = ?';
        params.push(req.user.id);
      }
    }
    
    const startDate = req.query.startDate || req.query.fromDate;
    const endDate = req.query.endDate || req.query.toDate;
    
    if (startDate && endDate) {
      sql += ' AND DATE(s.scan_date) BETWEEN ? AND ?';
      params.push(startDate, endDate);
    } else if (req.query.date) {
      sql += ' AND DATE(s.scan_date) = ?';
      params.push(req.query.date);
    }
    
    if (req.query.part_number) {
      sql += ' AND s.part_number = ?';
      params.push(req.query.part_number);
    }

    if (req.query.status) {
      sql += ' AND s.status = ?';
      params.push(req.query.status);
    }

    if (req.query.plan_id) {
      sql += ' AND s.plan_id = ?';
      params.push(req.query.plan_id);
    }

    if (req.query.gate_pass_number) {
      sql += ' AND s.gate_pass_number = ?';
      params.push(req.query.gate_pass_number);
    }
    
    sql += ' ORDER BY s.scanned_at DESC LIMIT 1000';
    
    const logs = await query(sql, params);
    res.json(logs);
  } catch (error) {
    console.error('Error fetching logs:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/export', async (req, res) => {
  try {
    let sql = `
      SELECT s.*, u.username, u.name as user_name 
      FROM scan_logs s 
      LEFT JOIN users u ON s.user_id = u.id 
      WHERE 1=1
    `;
    let params = [];
    
    if (req.user.role !== 'admin') {
      if (req.user.role === 'sales' && (req.user.vendor_code || req.user.customer_name)) {
        sql += ' AND (s.vendor_code = ? OR s.user_id = ? OR s.plan_id IN (SELECT id FROM despatch_plans WHERE customer_name = ? OR vendor_code = ?))';
        params.push(req.user.vendor_code || '', req.user.id, req.user.customer_name || '', req.user.vendor_code || '');
      } else if (req.user.vendor_code) {
        sql += ' AND (s.user_id = ? OR s.vendor_code = ?)';
        params.push(req.user.id, req.user.vendor_code);
      } else {
        sql += ' AND s.user_id = ?';
        params.push(req.user.id);
      }
    }

    const startDate = req.query.startDate || req.query.fromDate;
    const endDate = req.query.endDate || req.query.toDate;
    
    if (startDate && endDate) {
      sql += ' AND DATE(s.scan_date) BETWEEN ? AND ?';
      params.push(startDate, endDate);
    } else if (req.query.date) {
      sql += ' AND DATE(s.scan_date) = ?';
      params.push(req.query.date);
    }
    
    sql += ' ORDER BY s.scanned_at DESC';
    
    const logs = await query(sql, params);
    res.json(logs);
  } catch (error) {
    console.error('Error exporting logs:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// HISTORICAL SCAN BULK IMPORT ENDPOINTS (Admin Only)
// Designed for 55,000+ historical Excel rows via chunked multi-row SQL inserts
// ─────────────────────────────────────────────────────────────────────────────

function parseHistoricalDateTime(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  // Already YYYY-MM-DD HH:mm:ss or YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (isoMatch) {
    const [, y, m, d, hh = '00', mm = '00', ss = '00'] = isoMatch;
    return {
      mysqlDateTime: `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')} ${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:${ss.padStart(2, '0')}`,
      dateOnly: `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`,
      year: Number(y),
      month: Number(m)
    };
  }
  // DD/MM/YYYY HH:mm:ss or DD-MM-YYYY HH:mm:ss
  const dmyMatch = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (dmyMatch) {
    const [, d, m, y, hh = '00', mm = '00', ss = '00'] = dmyMatch;
    return {
      mysqlDateTime: `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')} ${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:${ss.padStart(2, '0')}`,
      dateOnly: `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`,
      year: Number(y),
      month: Number(m)
    };
  }
  const dt = new Date(s);
  if (!isNaN(dt.getTime())) {
    const y = dt.getFullYear();
    const m = dt.getMonth() + 1;
    const d = dt.getDate();
    const hh = dt.getHours();
    const mm = dt.getMinutes();
    const ss = dt.getSeconds();
    return {
      mysqlDateTime: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`,
      dateOnly: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      year: y,
      month: m
    };
  }
  return null;
}

function fallbackParseScan(scanText, blockPartNo, defaultVendorCode) {
  const text = String(scanText || '').trim();
  const parsed = parseScanText(text);
  if (parsed) return parsed;

  // Fallback for partial '$'-delimited legacy rows
  if (text.includes('$')) {
    const parts = text.split('$').map((p) => p.trim());
    return {
      format: 'F2',
      vendorCode: parts[0] || defaultVendorCode || null,
      partNo: parts[1] || blockPartNo || 'UNKNOWN',
      partSlNo: parts[2] || 'NA',
      revNo: parts.find((p) => p.includes('#')) || '#'
    };
  }

  return {
    format: 'LEGACY',
    vendorCode: defaultVendorCode || null,
    partNo: blockPartNo || 'UNKNOWN',
    partSlNo: 'NA',
    revNo: '#'
  };
}

// GET /api/scan/historical-summary - Returns summary of imported historical records
router.get('/historical-summary', authorizeRoles('admin'), async (req, res) => {
  try {
    const [plansStats, scansStats] = await Promise.all([
      queryOne(`
        SELECT COUNT(*) as total_plans
        FROM despatch_plans
        WHERE is_historical = 1
      `),
      queryOne(`
        SELECT 
          COUNT(*) as total_scans,
          SUM(CASE WHEN status IS NULL OR status = 'success' THEN 1 ELSE 0 END) as ok_scans,
          SUM(CASE WHEN status = 'reject' THEN 1 ELSE 0 END) as duplicate_scans,
          MIN(scan_date) as earliest_date,
          MAX(scan_date) as latest_date,
          COUNT(DISTINCT part_number) as unique_parts
        FROM scan_logs
        WHERE unique_key LIKE 'HIST_%'
      `)
    ]);

    res.json({
      total_plans: Number(plansStats?.total_plans || 0),
      total_scans: Number(scansStats?.total_scans || 0),
      ok_scans: Number(scansStats?.ok_scans || 0),
      duplicate_scans: Number(scansStats?.duplicate_scans || 0),
      unique_parts: Number(scansStats?.unique_parts || 0),
      earliest_date: scansStats?.earliest_date || null,
      latest_date: scansStats?.latest_date || null
    });
  } catch (error) {
    console.error('Error fetching historical summary:', error);
    res.status(500).json({ message: 'Failed to load historical import summary' });
  }
});

// POST /api/scan/import-historical-batch - Bulk insert a batch of historical plan blocks & scans
router.post('/import-historical-batch', authorizeRoles('admin'), async (req, res) => {
  let connection;
  try {
    const {
      uploadMode = 'plans_and_scans',
      assignUserId,
      defaultCustomerName = null,
      defaultVendorCode = null,
      blocks = [],
      isFinalBatch = false,
      totalSummary = null
    } = req.body;

    if (!Array.isArray(blocks) || blocks.length === 0) {
      return res.status(400).json({ message: 'No historical blocks provided in batch' });
    }

    const targetUserId = Number(assignUserId) || req.user.id;
    const includePlans = uploadMode === 'plans_and_scans';

    connection = await getConnection();
    await connection.beginTransaction();

    let insertedPlans = 0;
    let skippedPlans = 0;
    const planInsertRows = [];
    const sigToBlockMeta = new Map();
    const blockPlanIds = {};

    // Prepare historical despatch_plans rows if enabled
    if (includePlans) {
      for (const block of blocks) {
        if (block.existing_plan_id) {
          blockPlanIds[block.blockKey] = block.existing_plan_id;
          continue;
        }

        const firstScan = block.scans?.[0] || null;
        const firstParsed = firstScan
          ? fallbackParseScan(firstScan.scan_text, block.part_number, defaultVendorCode)
          : null;

        const cleanPart = String(block.part_number || firstParsed?.partNo || 'UNKNOWN').trim().toUpperCase();
        const rawVendor = firstParsed?.vendorCode || defaultVendorCode || null;
        const normCust = normalizeCustomerPreset(defaultCustomerName, rawVendor);
        const customerName = normCust.customer_name || defaultCustomerName || null;
        const vendorCode = normCust.vendor_code || rawVendor || null;

        const qty = Math.max(0, Number(block.quantity) || 0);
        const scannedQty = Math.max(0, Number(block.scanned_quantity) || 0);
        const balanceQty = block.balance_quantity !== undefined && block.balance_quantity !== null
          ? Math.max(0, Number(block.balance_quantity))
          : Math.max(0, qty - scannedQty);
        const planStatus = balanceQty === 0 && qty > 0 ? 'completed' : 'pending';

        const dtInfo = parseHistoricalDateTime(block.plan_date || firstScan?.scanned_date);
        const planDate = dtInfo ? dtInfo.dateOnly : new Date().toISOString().split('T')[0];

        const sigSource = `${cleanPart}|${planDate}|${qty}|${balanceQty}|${scannedQty}|${block.blockOcc || 1}|${firstScan?.scan_text || ''}`;
        const histSig = crypto.createHash('sha1').update(sigSource).digest('hex');

        if (!sigToBlockMeta.has(histSig)) {
          sigToBlockMeta.set(histSig, block.blockKey);
          planInsertRows.push([
            targetUserId,
            cleanPart,
            qty,
            balanceQty,
            scannedQty,
            planStatus,
            planDate,
            planDate,
            customerName,
            vendorCode,
            1,
            histSig
          ]);
        }
      }

      if (planInsertRows.length > 0) {
        const [planInsertResult] = await connection.query(
          `INSERT IGNORE INTO despatch_plans 
           (user_id, part_number, quantity, balance_quantity, scanned_quantity, status, plan_date, schedule_date, customer_name, vendor_code, is_historical, hist_sig)
           VALUES ?`,
          [planInsertRows]
        );
        insertedPlans = Number(planInsertResult.affectedRows || 0);
        skippedPlans = Math.max(0, planInsertRows.length - insertedPlans);

        const sigs = Array.from(sigToBlockMeta.keys());
        const [planRows] = await connection.query(
          'SELECT id, hist_sig FROM despatch_plans WHERE hist_sig IN (?)',
          [sigs]
        );
        for (const r of planRows) {
          const bKey = sigToBlockMeta.get(r.hist_sig);
          if (bKey !== undefined) {
            blockPlanIds[bKey] = r.id;
          }
        }
      }
    }

    // Prepare bulk scan_logs rows
    const scanInsertRows = [];
    for (const block of blocks) {
      const planId = includePlans ? (block.existing_plan_id || blockPlanIds[block.blockKey] || null) : null;
      const blockPart = String(block.part_number || '').trim().toUpperCase();

      for (const scan of (block.scans || [])) {
        const rawText = String(scan.scan_text || '').trim();
        const parsed = fallbackParseScan(rawText, blockPart, defaultVendorCode);
        const partNo = String(blockPart || parsed.partNo || 'UNKNOWN').trim().toUpperCase();
        const vendorCode = parsed.vendorCode || defaultVendorCode || null;
        const serialNo = String(parsed.partSlNo || 'NA').trim();
        const revNo = parsed.revNo || '#';
        const format = parsed.format || 'LEGACY';

        const dtInfo = parseHistoricalDateTime(scan.scanned_date) || {
          mysqlDateTime: `${new Date().toISOString().split('T')[0]} 00:00:00`,
          year: new Date().getFullYear(),
          month: new Date().getMonth() + 1
        };

        const rawRemark = String(scan.remark || '').trim();
        const remLower = rawRemark.toLowerCase();
        const isReject =
          remLower.includes('already') ||
          remLower.includes('dup') ||
          remLower.includes('reject') ||
          remLower.includes('fail') ||
          remLower.includes('error');
        const status = isReject ? 'reject' : 'success';
        const remark = rawRemark || (isReject ? 'Already Scanned' : 'Ok');

        const dateCompact = dtInfo.mysqlDateTime.replace(/[-: ]/g, '');
        const occ = scan.occ || 1;
        const hash = crypto
          .createHash('sha1')
          .update(`${partNo}|${rawText}|${dtInfo.mysqlDateTime}|${status}|${remark}|${occ}`)
          .digest('hex')
          .slice(0, 20);
        const uniqueKey = `HIST_${partNo.slice(0, 30)}_${serialNo.slice(0, 20)}_${dateCompact}_${hash}`.slice(0, 195);

        scanInsertRows.push([
          targetUserId,
          planId,
          partNo,
          vendorCode,
          serialNo,
          dtInfo.mysqlDateTime,
          dtInfo.month,
          dtInfo.year,
          revNo,
          format,
          rawText || null,
          rawText || null,
          uniqueKey,
          status,
          remark,
          dtInfo.mysqlDateTime
        ]);
      }
    }

    let insertedScans = 0;
    let skippedScans = 0;

    if (scanInsertRows.length > 0) {
      const [scanResult] = await connection.query(
        `INSERT IGNORE INTO scan_logs 
         (user_id, plan_id, part_number, vendor_code, serial_number, scan_date, scan_month, scan_year, rev_no, format, raw_scan_text, scanned_label, unique_key, status, remark, scanned_at)
         VALUES ?`,
        [scanInsertRows]
      );
      insertedScans = Number(scanResult.affectedRows || 0);
      skippedScans = Math.max(0, scanInsertRows.length - insertedScans);
    }

    await connection.commit();
    connection.release();
    connection = null;

    if (isFinalBatch) {
      const grandPlans = (Number(totalSummary?.insertedPlans) || 0) + insertedPlans;
      const grandScans = (Number(totalSummary?.insertedScans) || 0) + insertedScans;
      const grandSkipped = (Number(totalSummary?.skippedScans) || 0) + skippedScans;
      emitToAll('despatch:plans-changed', { action: 'historical-import' });
      await logActivity(req, {
        action: 'HISTORICAL_SCAN_IMPORT',
        action_type: 'scan',
        description: `Imported historical Excel archive: ${grandScans} scan logs (${grandPlans} plans), ${grandSkipped} duplicates skipped`
      });
    }

    res.json({
      insertedPlans,
      skippedPlans,
      insertedScans,
      skippedScans,
      totalInBatch: scanInsertRows.length,
      blockPlanIds
    });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); connection.release(); } catch (e) {}
    }
    console.error('Historical batch import error:', error);
    res.status(500).json({ message: error.message || 'Server error importing historical batch' });
  }
});

// DELETE /api/scan/historical-clear - Remove all previously imported historical records safely
router.delete('/historical-clear', authorizeRoles('admin'), async (req, res) => {
  let connection;
  try {
    connection = await getConnection();
    await connection.beginTransaction();

    const [scanDel] = await connection.execute("DELETE FROM scan_logs WHERE unique_key LIKE 'HIST_%'");
    const [planDel] = await connection.execute('DELETE FROM despatch_plans WHERE is_historical = 1');

    await connection.commit();
    connection.release();
    connection = null;

    emitToAll('despatch:plans-changed', { action: 'historical-clear' });
    await logActivity(req, {
      action: 'HISTORICAL_SCAN_CLEAR',
      action_type: 'system',
      description: `Cleared historical import archive (${scanDel.affectedRows || 0} scan logs, ${planDel.affectedRows || 0} plans)`
    });

    res.json({
      message: `Cleared ${scanDel.affectedRows || 0} historical scan logs and ${planDel.affectedRows || 0} historical plans`,
      deletedScans: scanDel.affectedRows || 0,
      deletedPlans: planDel.affectedRows || 0
    });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); connection.release(); } catch (e) {}
    }
    console.error('Error clearing historical data:', error);
    res.status(500).json({ message: error.message || 'Failed to clear historical data' });
  }
});

export default router;
