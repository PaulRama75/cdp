const cron = require('node-cron');
const { getDb } = require('../db/schema');
const { generateExcel, generateWord } = require('./exportService');

const activeJobs = new Map();

function startScheduler() {
  const db = getDb();
  const schedules = db.prepare('SELECT * FROM schedules WHERE is_active = 1').all();

  for (const schedule of schedules) {
    startJob(schedule);
  }

  console.log(`Scheduler started with ${schedules.length} active job(s)`);
}

function startJob(schedule) {
  if (activeJobs.has(schedule.id)) {
    activeJobs.get(schedule.id).stop();
  }

  if (!cron.validate(schedule.cron_expression)) {
    console.error(`Invalid cron expression for schedule ${schedule.id}: ${schedule.cron_expression}`);
    return;
  }

  const job = cron.schedule(schedule.cron_expression, async () => {
    console.log(`Running scheduled report for vessel ${schedule.vessel_id} (schedule ${schedule.id})`);
    try {
      if (schedule.format === 'excel' || schedule.format === 'both') {
        await generateExcel(schedule.vessel_id);
        console.log(`Excel report generated for vessel ${schedule.vessel_id}`);
      }
      if (schedule.format === 'word' || schedule.format === 'both') {
        await generateWord(schedule.vessel_id);
        console.log(`Word report generated for vessel ${schedule.vessel_id}`);
      }
    } catch (err) {
      console.error(`Scheduled report failed for vessel ${schedule.vessel_id}:`, err.message);
    }
  });

  activeJobs.set(schedule.id, job);
}

function stopJob(scheduleId) {
  if (activeJobs.has(scheduleId)) {
    activeJobs.get(scheduleId).stop();
    activeJobs.delete(scheduleId);
  }
}

function refreshJob(scheduleId) {
  const db = getDb();
  const schedule = db.prepare('SELECT * FROM schedules WHERE id = ?').get(scheduleId);
  if (schedule && schedule.is_active) {
    startJob(schedule);
  } else {
    stopJob(scheduleId);
  }
}

module.exports = { startScheduler, startJob, stopJob, refreshJob };
