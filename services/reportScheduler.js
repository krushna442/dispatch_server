/**
 * reportScheduler.js
 * Lightweight, zero-dependency cron scheduler for RSB Despatch automated email reports.
 * Uses an atomic MySQL unique-key lock (`scheduled_job_runs`) so multiple worker
 * processes (e.g. cPanel Passenger / LiteSpeed workers) can never send duplicate reports.
 *
 * Scheduled Jobs:
 *  1. Shift Daily Report: Fires every day at 06:00 AM IST (covering previous 24h)
 *  2. Monthly Consolidated Report: Fires on the 1st of every month at 06:00 AM IST
 */

import { execute } from '../config/db.js';
import { sendDailyReport, sendMonthlyReport } from './mailService.js';

let schedulerInterval = null;
let lastDailyRunDate = null;
let lastMonthlyRunKey = null;

/**
 * Atomically claims a scheduled run across all Node.js worker processes.
 * Returns true ONLY for the single worker that inserts the (job_name, run_key) row.
 */
async function claimScheduledRun(jobName, runKey) {
  const result = await execute(
    'INSERT IGNORE INTO scheduled_job_runs (job_name, run_key) VALUES (?, ?)',
    [jobName, runKey]
  );
  return Number(result?.affectedRows) === 1;
}

export function initReportScheduler() {
  if (schedulerInterval) return;

  console.log('[Scheduler] Initializing automated daily & monthly email report scheduler (IST timezone, DB-locked)...');

  // Check every 30 seconds to avoid 60s timer drift skipping minute 00
  schedulerInterval = setInterval(async () => {
    try {
      // Get current date/time in Asia/Kolkata (IST, UTC+5:30)
      const istString = new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
      const istDate = new Date(istString);

      const hours = istDate.getHours();
      const minutes = istDate.getMinutes();
      const dayOfMonth = istDate.getDate();
      const month = istDate.getMonth() + 1;
      const year = istDate.getFullYear();

      const todayDateKey = `${year}-${String(month).padStart(2, '0')}-${String(dayOfMonth).padStart(2, '0')}`;
      const thisMonthKey = `${year}-${String(month).padStart(2, '0')}`;

      // ─── 1. DAILY SHIFT REPORT (06:00 AM IST every day) ─────────────────────────
      if (hours === 6 && minutes <= 2 && lastDailyRunDate !== todayDateKey) {
        lastDailyRunDate = todayDateKey;
        try {
          const claimed = await claimScheduledRun('daily_report', todayDateKey);
          if (!claimed) {
            console.log(`[Scheduler] Daily Shift Report for ${todayDateKey} already claimed by another worker — skipping.`);
          } else {
            console.log(`[Scheduler] ⏰ Claimed & triggering Daily Shift Report for ${todayDateKey} at 6:00 AM IST...`);
            await sendDailyReport();
            console.log(`[Scheduler] ✓ Daily Shift Report successfully enqueued for ${todayDateKey}`);
          }
        } catch (err) {
          console.error('[Scheduler] Error running scheduled daily report:', err.message);
        }
      }

      // ─── 2. MONTHLY REPORT (06:00 AM IST on 1st of every month) ────────────────
      if (dayOfMonth === 1 && hours === 6 && minutes <= 2 && lastMonthlyRunKey !== thisMonthKey) {
        lastMonthlyRunKey = thisMonthKey;
        try {
          const claimed = await claimScheduledRun('monthly_report', thisMonthKey);
          if (!claimed) {
            console.log(`[Scheduler] Monthly Report for ${thisMonthKey} already claimed by another worker — skipping.`);
          } else {
            console.log(`[Scheduler] ⏰ Claimed & triggering Monthly Report on 1st of month at 6:00 AM IST (${thisMonthKey})...`);
            await sendMonthlyReport();
            console.log(`[Scheduler] ✓ Monthly Report successfully enqueued for ${thisMonthKey}`);
          }
        } catch (err) {
          console.error('[Scheduler] Error running scheduled monthly report:', err.message);
        }
      }
    } catch (loopErr) {
      console.error('[Scheduler] Cron tick error:', loopErr.message);
    }
  }, 30000); // 30s tick
}

export function stopReportScheduler() {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
    console.log('[Scheduler] Stopped automated report scheduler.');
  }
}
