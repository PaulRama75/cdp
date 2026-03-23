const express = require('express');
const path = require('path');
const { getDb } = require('../db/schema');
const { requireLogin } = require('../middleware/auth');
const { generateExcel, generateExcelAll, generateWord } = require('../services/exportService');

const router = express.Router();
const REPORTS_DIR = path.join(__dirname, '..', 'reports');

// Reports listing page
router.get('/reports', requireLogin, (req, res) => {
  const db = getDb();
  const reports = db.prepare(`
    SELECT r.*, v.name as vessel_name
    FROM reports r
    JOIN vessels v ON r.vessel_id = v.id
    ORDER BY r.generated_at DESC
  `).all();
  const vessels = db.prepare('SELECT id, name FROM vessels ORDER BY name').all();

  // Build vessel summaries for the overview
  const vesselSummaries = [];
  for (const v of vessels) {
    const counts = db.prepare(`
      SELECT c.status, COUNT(*) as count
      FROM checkpoints c
      JOIN zones z ON c.zone_id = z.id
      WHERE z.vessel_id = ?
      GROUP BY c.status
    `).all(v.id);

    const s = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    counts.forEach(r => { s[r.status] = r.count; });
    const total = Object.values(s).reduce((a, b) => a + b, 0);
    const zoneCount = db.prepare('SELECT COUNT(*) as c FROM zones WHERE vessel_id = ?').get(v.id).c;

    vesselSummaries.push({ id: v.id, name: v.name, zoneCount, total, ...s, progress: total > 0 ? Math.round((s.pass / total) * 100) : 0 });
  }

  res.render('reports', { reports, vessels, vesselSummaries });
});

// Vessel detail report
router.get('/reports/vessel/:id', requireLogin, (req, res) => {
  const db = getDb();
  const vessel = db.prepare('SELECT v.*, u.full_name as imported_by_name FROM vessels v LEFT JOIN users u ON v.imported_by = u.id WHERE v.id = ?').get(req.params.id);

  if (!vessel) {
    req.flash('error', 'Vessel not found');
    return res.redirect('/reports');
  }

  const zones = db.prepare('SELECT * FROM zones WHERE vessel_id = ? ORDER BY order_index').all(vessel.id);
  const totals = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };

  for (const zone of zones) {
    zone.checkpoints = db.prepare(`
      SELECT c.*, u.full_name as updated_by_name
      FROM checkpoints c
      LEFT JOIN users u ON c.updated_by = u.id
      WHERE c.zone_id = ?
      ORDER BY c.category, c.id
    `).all(zone.id);

    zone.counts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    zone.checkpoints.forEach(cp => {
      zone.counts[cp.status]++;
      totals[cp.status]++;
    });
    zone.total = zone.checkpoints.length;
    zone.progress = zone.total > 0 ? Math.round((zone.counts.pass / zone.total) * 100) : 0;

    zone.grouped = {
      internal: zone.checkpoints.filter(c => c.category === 'internal'),
      external: zone.checkpoints.filter(c => c.category === 'external'),
      repairs: zone.checkpoints.filter(c => c.category === 'repairs')
    };
  }

  const totalCheckpoints = Object.values(totals).reduce((a, b) => a + b, 0);
  const reports = db.prepare(`
    SELECT r.* FROM reports r WHERE r.vessel_id = ? ORDER BY r.generated_at DESC
  `).all(vessel.id);

  const allVessels = db.prepare('SELECT id, name FROM vessels ORDER BY name').all();

  // Collect unique updaters
  const updaters = db.prepare(`
    SELECT DISTINCT u.full_name
    FROM checkpoints c
    JOIN zones z ON c.zone_id = z.id
    JOIN users u ON c.updated_by = u.id
    WHERE z.vessel_id = ? AND c.updated_by IS NOT NULL
    ORDER BY u.full_name
  `).all(vessel.id).map(r => r.full_name);

  res.render('report-vessel', { vessel, zones, totals, totalCheckpoints, reports, allVessels, updaters });
});

// All vessels inspection report
router.get('/reports/all', requireLogin, (req, res) => {
  const db = getDb();
  const allVessels = db.prepare('SELECT v.*, u.full_name as imported_by_name FROM vessels v LEFT JOIN users u ON v.imported_by = u.id ORDER BY v.name').all();

  const grandTotals = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
  const vesselData = [];

  for (const vessel of allVessels) {
    const zones = db.prepare('SELECT * FROM zones WHERE vessel_id = ? ORDER BY order_index').all(vessel.id);
    const vesselTotals = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };

    for (const zone of zones) {
      zone.checkpoints = db.prepare(`
        SELECT c.*, u.full_name as updated_by_name
        FROM checkpoints c
        LEFT JOIN users u ON c.updated_by = u.id
        WHERE c.zone_id = ?
        ORDER BY c.category, c.id
      `).all(zone.id);

      zone.counts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
      zone.checkpoints.forEach(cp => {
        zone.counts[cp.status]++;
        vesselTotals[cp.status]++;
        grandTotals[cp.status]++;
      });
      zone.total = zone.checkpoints.length;
      zone.progress = zone.total > 0 ? Math.round((zone.counts.pass / zone.total) * 100) : 0;
      zone.grouped = {
        internal: zone.checkpoints.filter(c => c.category === 'internal'),
        external: zone.checkpoints.filter(c => c.category === 'external'),
        repairs: zone.checkpoints.filter(c => c.category === 'repairs')
      };
    }

    const vesselTotal = Object.values(vesselTotals).reduce((a, b) => a + b, 0);
    vesselData.push({
      vessel,
      zones,
      totals: vesselTotals,
      totalCheckpoints: vesselTotal,
      progress: vesselTotal > 0 ? Math.round((vesselTotals.pass / vesselTotal) * 100) : 0
    });
  }

  const grandTotal = Object.values(grandTotals).reduce((a, b) => a + b, 0);

  const updaters = db.prepare(`
    SELECT DISTINCT u.full_name
    FROM checkpoints c
    JOIN users u ON c.updated_by = u.id
    WHERE c.updated_by IS NOT NULL
    ORDER BY u.full_name
  `).all().map(r => r.full_name);

  res.render('report-all', { vesselData, allVessels, grandTotals, grandTotal, updaters });
});

// Generate report on demand
router.post('/reports/generate', requireLogin, async (req, res) => {
  const { vessel_id, format, from_date, to_date } = req.body;

  try {
    if (vessel_id === 'all') {
      // All vessels combined report
      if (format === 'excel' || format === 'both') {
        await generateExcelAll(from_date, to_date);
      }
      if (format === 'word' || format === 'both') {
        // Generate Word for each vessel
        const db = getDb();
        const vessels = db.prepare('SELECT id FROM vessels').all();
        for (const v of vessels) {
          await generateWord(v.id);
        }
      }
    } else {
      if (format === 'excel' || format === 'both') {
        await generateExcel(vessel_id, from_date, to_date);
      }
      if (format === 'word' || format === 'both') {
        await generateWord(vessel_id);
      }
    }
    req.flash('success', 'Report generated successfully');
  } catch (err) {
    req.flash('error', 'Failed to generate report: ' + err.message);
  }

  res.redirect('/reports');
});

// Download report
router.get('/reports/:id/download', requireLogin, (req, res) => {
  const db = getDb();
  const report = db.prepare('SELECT r.*, v.name as vessel_name FROM reports r JOIN vessels v ON r.vessel_id = v.id WHERE r.id = ?').get(req.params.id);

  if (!report) {
    req.flash('error', 'Report not found');
    return res.redirect('/reports');
  }

  const filepath = path.join(REPORTS_DIR, report.file_path);
  const ext = report.format === 'excel' ? '.xlsx' : '.docx';
  const downloadName = `${report.vessel_name}-report-${report.id}${ext}`;

  res.download(filepath, downloadName, (err) => {
    if (err) {
      req.flash('error', 'File not found on disk');
      res.redirect('/reports');
    }
  });
});

// Delete report (admin)
router.post('/reports/:id/delete', requireLogin, (req, res) => {
  if (req.session.user.role !== 'admin') {
    req.flash('error', 'Access denied');
    return res.redirect('/reports');
  }

  const db = getDb();
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(req.params.id);
  if (report) {
    const fs = require('fs');
    const filepath = path.join(REPORTS_DIR, report.file_path);
    if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
    db.prepare('DELETE FROM reports WHERE id = ?').run(req.params.id);
  }

  req.flash('success', 'Report deleted');
  res.redirect('/reports');
});

module.exports = router;
