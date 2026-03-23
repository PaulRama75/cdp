const express = require('express');
const { getDb } = require('../db/schema');
const { requireLogin } = require('../middleware/auth');

const router = express.Router();

// Analytics for a specific vessel
router.get('/analytics/:vesselId', requireLogin, (req, res) => {
  const db = getDb();
  const vessel = db.prepare('SELECT * FROM vessels WHERE id = ?').get(req.params.vesselId);

  if (!vessel) {
    req.flash('error', 'Vessel not found');
    return res.redirect('/dashboard');
  }

  // Only leaf zones (no children) for chart data
  const zones = db.prepare(`
    SELECT z.*, pz.name as parent_name FROM zones z
    LEFT JOIN zones pz ON z.parent_zone_id = pz.id
    WHERE z.vessel_id = ?
    AND NOT EXISTS (SELECT 1 FROM zones child WHERE child.parent_zone_id = z.id)
    ORDER BY z.order_index
  `).all(vessel.id);

  // Gather all data for charts
  const zoneData = [];
  const totals = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
  const categoryTotals = {
    internal: { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0, total: 0 },
    external: { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0, total: 0 },
    repairs: { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0, total: 0 }
  };

  for (const zone of zones) {
    const checkpoints = db.prepare('SELECT * FROM checkpoints WHERE zone_id = ?').all(zone.id);
    const counts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };

    for (const cp of checkpoints) {
      counts[cp.status]++;
      totals[cp.status]++;
      if (categoryTotals[cp.category]) {
        categoryTotals[cp.category][cp.status]++;
        categoryTotals[cp.category].total++;
      }
    }

    zoneData.push({
      name: zone.parent_name ? zone.parent_name + ' / ' + zone.name : zone.name,
      total: checkpoints.length,
      ...counts
    });
  }

  const totalCheckpoints = Object.values(totals).reduce((a, b) => a + b, 0);

  // Recent activity - last 20 updates
  const recentActivity = db.prepare(`
    SELECT c.name as checkpoint_name, c.status, c.updated_at, c.notes,
           z.name as zone_name, u.full_name as updated_by_name
    FROM checkpoints c
    JOIN zones z ON c.zone_id = z.id
    LEFT JOIN users u ON c.updated_by = u.id
    WHERE z.vessel_id = ? AND c.updated_at IS NOT NULL
    ORDER BY c.updated_at DESC
    LIMIT 20
  `).all(vessel.id);

  res.render('analytics', {
    vessel,
    zoneData: JSON.stringify(zoneData),
    totals: JSON.stringify(totals),
    categoryTotals: JSON.stringify(categoryTotals),
    totalCheckpoints,
    totalsRaw: totals,
    recentActivity
  });
});

// Global analytics across all vessels
router.get('/analytics', requireLogin, (req, res) => {
  const db = getDb();
  const vessels = db.prepare('SELECT * FROM vessels ORDER BY created_at DESC').all();

  const vesselSummaries = [];
  const globalTotals = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };

  for (const vessel of vessels) {
    const counts = db.prepare(`
      SELECT c.status, COUNT(*) as count
      FROM checkpoints c
      JOIN zones z ON c.zone_id = z.id
      WHERE z.vessel_id = ?
      GROUP BY c.status
    `).all(vessel.id);

    const vesselCounts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    for (const row of counts) {
      vesselCounts[row.status] = row.count;
      globalTotals[row.status] += row.count;
    }

    const total = Object.values(vesselCounts).reduce((a, b) => a + b, 0);
    vesselSummaries.push({
      id: vessel.id,
      name: vessel.name,
      hasPdf: !!vessel.pdf_path,
      total,
      ...vesselCounts
    });
  }

  const globalTotal = Object.values(globalTotals).reduce((a, b) => a + b, 0);

  res.render('analytics-global', {
    vesselSummaries: JSON.stringify(vesselSummaries),
    globalTotals: JSON.stringify(globalTotals),
    globalTotal,
    globalsRaw: globalTotals,
    vesselCount: vessels.length
  });
});

module.exports = router;
