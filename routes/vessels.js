const express = require('express');
const multer = require('multer');
const path = require('path');
const { getDb, createVesselWithZones, addCustomZone, addCustomCheckpoint, addSubSection, getZonesWithSubSections } = require('../db/schema');
const { requireLogin, requireRole } = require('../middleware/auth');

const router = express.Router();

const storage = multer.diskStorage({
  destination: path.join(__dirname, '..', 'uploads'),
  filename: (req, file, cb) => {
    const uniqueName = Date.now() + '-' + file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    cb(null, uniqueName);
  }
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Only PDF files are allowed'));
  },
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB
});

// Dashboard - list all vessels
router.get('/dashboard', requireLogin, (req, res) => {
  const db = getDb();
  const vessels = db.prepare(`
    SELECT v.*, u.full_name as imported_by_name,
      (SELECT COUNT(*) FROM zones WHERE vessel_id = v.id) as zone_count,
      (SELECT COUNT(*) FROM checkpoints c JOIN zones z ON c.zone_id = z.id WHERE z.vessel_id = v.id AND c.status = 'pass') as completed_checks,
      (SELECT COUNT(*) FROM checkpoints c JOIN zones z ON c.zone_id = z.id WHERE z.vessel_id = v.id) as total_checks
    FROM vessels v
    LEFT JOIN users u ON v.imported_by = u.id
    ORDER BY v.created_at DESC
  `).all();
  res.render('dashboard', { vessels });
});

// Import vessel form
router.get('/vessels/import', requireRole('admin'), (req, res) => {
  res.render('vessel-import');
});

// Handle PDF upload
router.post('/vessels/import', requireRole('admin'), upload.single('pdf'), (req, res) => {
  if (!req.file) {
    req.flash('error', 'Please upload a PDF file');
    return res.redirect('/vessels/import');
  }

  const db = getDb();
  const { name, description } = req.body;

  const result = db.prepare(
    'INSERT INTO vessels (name, description, pdf_path, imported_by) VALUES (?, ?, ?, ?)'
  ).run(name || req.file.originalname, description || '', req.file.filename, req.session.user.id);

  createVesselWithZones(result.lastInsertRowid);

  req.flash('success', `Vessel "${name}" imported successfully with 6 zones and inspection checkpoints`);
  res.redirect('/vessels/' + result.lastInsertRowid);
});

// Vessel setup page (admin only) - manage zones and sub-sections
router.get('/vessels/:id/setup', requireRole('admin'), (req, res) => {
  const db = getDb();
  const vessel = db.prepare('SELECT v.*, u.full_name as imported_by_name FROM vessels v LEFT JOIN users u ON v.imported_by = u.id WHERE v.id = ?').get(req.params.id);
  if (!vessel) {
    req.flash('error', 'Vessel not found');
    return res.redirect('/dashboard');
  }
  const zones = getZonesWithSubSections(vessel.id);
  res.render('vessel-setup', { vessel, zones });
});

// Rename zone/sub-section (admin only)
router.post('/zones/:id/rename', requireRole('admin'), (req, res) => {
  const { new_name } = req.body;
  const db = getDb();
  const zone = db.prepare('SELECT * FROM zones WHERE id = ?').get(req.params.id);
  if (!zone) {
    req.flash('error', 'Zone not found');
    return res.redirect('/dashboard');
  }
  if (!new_name || !new_name.trim()) {
    req.flash('error', 'Name cannot be empty');
    return res.redirect('/vessels/' + zone.vessel_id + '/setup');
  }
  db.prepare('UPDATE zones SET name = ? WHERE id = ?').run(new_name.trim(), zone.id);
  req.flash('success', `Renamed to "${new_name.trim()}"`);
  res.redirect('/vessels/' + zone.vessel_id + '/setup');
});

// Vessel detail - show zones
router.get('/vessels/:id', requireLogin, (req, res) => {
  const db = getDb();
  const vessel = db.prepare('SELECT v.*, u.full_name as imported_by_name FROM vessels v LEFT JOIN users u ON v.imported_by = u.id WHERE v.id = ?').get(req.params.id);

  if (!vessel) {
    req.flash('error', 'Vessel not found');
    return res.redirect('/dashboard');
  }

  const zones = getZonesWithSubSections(vessel.id);

  // Get all top-level zones for parent dropdown in add-section form
  const parentZones = db.prepare('SELECT id, name FROM zones WHERE vessel_id = ? AND parent_zone_id IS NULL ORDER BY order_index').all(vessel.id);

  res.render('vessel', { vessel, zones, parentZones });
});

// Add custom section/zone (admin or inspector)
router.post('/vessels/:id/add-section', requireRole('admin', 'inspector'), (req, res) => {
  const { zone_name } = req.body;
  const vesselId = req.params.id;

  if (!zone_name || !zone_name.trim()) {
    req.flash('error', 'Section name is required');
    return res.redirect('/vessels/' + vesselId);
  }

  const db = getDb();
  const vessel = db.prepare('SELECT * FROM vessels WHERE id = ?').get(vesselId);
  if (!vessel) {
    req.flash('error', 'Vessel not found');
    return res.redirect('/dashboard');
  }

  // Check for duplicate zone name
  const existing = db.prepare('SELECT id FROM zones WHERE vessel_id = ? AND name = ?').get(vesselId, zone_name.trim());
  if (existing) {
    req.flash('error', `Section "${zone_name}" already exists on this vessel`);
    return res.redirect('/vessels/' + vesselId);
  }

  addCustomZone(vesselId, zone_name.trim());
  req.flash('success', `Section "${zone_name}" added with all inspection checkpoints`);
  res.redirect('/vessels/' + vesselId);
});

// Add custom checkpoint to vessel (admin or inspector)
router.post('/vessels/:id/add-checkpoint', requireRole('admin', 'inspector'), (req, res) => {
  const { checkpoint_name, checkpoint_category } = req.body;
  const vesselId = req.params.id;

  if (!checkpoint_name || !checkpoint_name.trim()) {
    req.flash('error', 'Checkpoint name is required');
    return res.redirect('/vessels/' + vesselId);
  }

  const validCategories = ['internal', 'external', 'repairs'];
  if (!checkpoint_category || !validCategories.includes(checkpoint_category)) {
    req.flash('error', 'Invalid category selected');
    return res.redirect('/vessels/' + vesselId);
  }

  const db = getDb();
  const vessel = db.prepare('SELECT * FROM vessels WHERE id = ?').get(vesselId);
  if (!vessel) {
    req.flash('error', 'Vessel not found');
    return res.redirect('/dashboard');
  }

  // Check for duplicate checkpoint name in any zone of this vessel
  const existingCp = db.prepare(`
    SELECT c.id FROM checkpoints c
    JOIN zones z ON c.zone_id = z.id
    WHERE z.vessel_id = ? AND c.name = ? AND c.category = ?
    LIMIT 1
  `).get(vesselId, checkpoint_name.trim(), checkpoint_category);

  if (existingCp) {
    req.flash('error', `Checkpoint "${checkpoint_name}" already exists in ${checkpoint_category} category`);
    return res.redirect('/vessels/' + vesselId);
  }

  const zonesUpdated = addCustomCheckpoint(vesselId, checkpoint_category, checkpoint_name.trim());
  const categoryLabel = checkpoint_category === 'internal' ? 'Internal NDE' : checkpoint_category === 'external' ? 'External NDE' : 'Repairs';
  req.flash('success', `Checkpoint "${checkpoint_name}" added to ${categoryLabel} across ${zonesUpdated} zones`);
  res.redirect('/vessels/' + vesselId);
});

// Add sub-section to a zone (admin or inspector)
router.post('/vessels/:vesselId/zones/:zoneId/add-subsection', requireRole('admin', 'inspector'), (req, res) => {
  const { sub_section_name } = req.body;
  const { vesselId, zoneId } = req.params;

  if (!sub_section_name || !sub_section_name.trim()) {
    req.flash('error', 'Sub-section name is required');
    return res.redirect('/vessels/' + vesselId);
  }

  const db = getDb();
  const parentZone = db.prepare('SELECT * FROM zones WHERE id = ? AND vessel_id = ?').get(zoneId, vesselId);
  if (!parentZone) {
    req.flash('error', 'Parent section not found');
    return res.redirect('/vessels/' + vesselId);
  }

  // Check for duplicate sub-section name under same parent
  const existing = db.prepare('SELECT id FROM zones WHERE parent_zone_id = ? AND name = ?').get(zoneId, sub_section_name.trim());
  if (existing) {
    req.flash('error', `Sub-section "${sub_section_name}" already exists under "${parentZone.name}"`);
    return res.redirect('/vessels/' + vesselId);
  }

  addSubSection(parseInt(zoneId), sub_section_name.trim());
  req.flash('success', `Sub-section "${sub_section_name}" added under "${parentZone.name}" with all checkpoints`);
  res.redirect('/vessels/' + vesselId);
});

// Delete zone (admin only)
router.post('/zones/:id/delete', requireRole('admin'), (req, res) => {
  const db = getDb();
  const zone = db.prepare('SELECT * FROM zones WHERE id = ?').get(req.params.id);
  if (!zone) {
    req.flash('error', 'Section not found');
    return res.redirect('/dashboard');
  }
  db.prepare('DELETE FROM zones WHERE id = ?').run(req.params.id);
  req.flash('success', `Section "${zone.name}" deleted`);
  res.redirect('/vessels/' + zone.vessel_id);
});

// PDF Viewer with zone overlays
router.get('/vessels/:id/pdf-view', requireLogin, (req, res) => {
  const db = getDb();
  const vessel = db.prepare('SELECT * FROM vessels WHERE id = ?').get(req.params.id);
  if (!vessel) {
    req.flash('error', 'Vessel not found');
    return res.redirect('/dashboard');
  }

  // For PDF view, show top-level zones with aggregated data from sub-sections
  const topZones = db.prepare('SELECT * FROM zones WHERE vessel_id = ? AND parent_zone_id IS NULL ORDER BY order_index').all(vessel.id);
  const zones = [];
  for (const zone of topZones) {
    // Get checkpoints from this zone AND all its sub-sections
    const checkpoints = db.prepare(`
      SELECT c.* FROM checkpoints c
      JOIN zones z ON c.zone_id = z.id
      WHERE z.id = ? OR z.parent_zone_id = ?
    `).all(zone.id, zone.id);
    const counts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    checkpoints.forEach(cp => counts[cp.status]++);
    zone.total = checkpoints.length;
    zone.counts = counts;
    // Check if all sub-zones are finalized
    const subZones = db.prepare('SELECT is_finalized FROM zones WHERE parent_zone_id = ?').all(zone.id);
    const allFinalized = subZones.length > 0 ? subZones.every(sz => sz.is_finalized) : !!zone.is_finalized;
    const completed = counts.pass + (allFinalized ? counts.na : 0);
    zone.progress = zone.total > 0 ? Math.round((completed / zone.total) * 100) : 0;

    if (counts.fail > 0) zone.overallStatus = 'fail';
    else if (counts.in_progress > 0) zone.overallStatus = 'in_progress';
    else if (completed === zone.total && zone.total > 0) zone.overallStatus = 'pass';
    else if (completed > 0) zone.overallStatus = 'in_progress';
    else zone.overallStatus = 'pending';

    // Get sub-section names for PDF text matching
    const children = db.prepare('SELECT name FROM zones WHERE parent_zone_id = ? ORDER BY order_index').all(zone.id);
    zone.childNames = children.map(c => c.name);

    zones.push(zone);
  }

  res.render('pdf-viewer', { vessel, zones, zonesJson: JSON.stringify(zones) });
});

// Serve uploaded PDF files
router.get('/uploads/:filename', requireLogin, (req, res) => {
  const filepath = path.join(__dirname, '..', 'uploads', req.params.filename);
  res.sendFile(filepath);
});

// Generate annotated PDF with highlights
router.get('/vessels/:id/annotated-pdf', requireLogin, async (req, res) => {
  const { generateAnnotatedPdf } = require('../services/pdfAnnotationService');
  try {
    const buffer = await generateAnnotatedPdf(req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="vessel-annotated-report.pdf"');
    res.send(buffer);
  } catch (err) {
    req.flash('error', 'Failed to generate annotated PDF: ' + err.message);
    res.redirect('/vessels/' + req.params.id);
  }
});

// Replace PDF for a vessel
router.post('/vessels/:id/replace-pdf', requireRole('admin'), upload.single('pdf'), (req, res) => {
  if (!req.file) {
    req.flash('error', 'Please upload a PDF file');
    return res.redirect('/vessels/' + req.params.id);
  }

  const db = getDb();
  const vessel = db.prepare('SELECT * FROM vessels WHERE id = ?').get(req.params.id);
  if (!vessel) {
    req.flash('error', 'Vessel not found');
    return res.redirect('/dashboard');
  }

  // Delete old PDF file if it exists
  if (vessel.pdf_path) {
    const fs = require('fs');
    const oldPath = path.join(__dirname, '..', 'uploads', vessel.pdf_path);
    if (fs.existsSync(oldPath)) {
      fs.unlinkSync(oldPath);
    }
  }

  db.prepare('UPDATE vessels SET pdf_path = ? WHERE id = ?').run(req.file.filename, req.params.id);
  req.flash('success', 'PDF replaced successfully');
  res.redirect('/vessels/' + req.params.id);
});

// Delete vessel (admin only)
router.post('/vessels/:id/delete', requireRole('admin'), (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM vessels WHERE id = ?').run(req.params.id);
  req.flash('success', 'Vessel deleted');
  res.redirect('/dashboard');
});

module.exports = router;
