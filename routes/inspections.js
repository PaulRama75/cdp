const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { getDb } = require('../db/schema');
const { requireLogin, requireRole } = require('../middleware/auth');

const router = express.Router();

const storage = multer.diskStorage({
  destination: path.join(__dirname, '..', 'uploads'),
  filename: (req, file, cb) => {
    const uniqueName = Date.now() + '-' + file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    cb(null, uniqueName);
  }
});
const allowedTypes = ['application/pdf', 'image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff'];
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (allowedTypes.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only PDF and image files are allowed'));
  },
  limits: { fileSize: 50 * 1024 * 1024 }
});

// Zone inspection page
router.get('/zones/:id', requireLogin, (req, res) => {
  const db = getDb();
  const zone = db.prepare(`
    SELECT z.*, v.name as vessel_name, v.id as vessel_id, v.pdf_path as vessel_pdf_path, z.parent_zone_id
    FROM zones z
    JOIN vessels v ON z.vessel_id = v.id
    WHERE z.id = ?
  `).get(req.params.id);

  if (!zone) {
    req.flash('error', 'Zone not found');
    return res.redirect('/dashboard');
  }

  // If zone is a parent (has children), redirect to vessel page
  const hasChildren = db.prepare('SELECT COUNT(*) as c FROM zones WHERE parent_zone_id = ?').get(zone.id);
  if (hasChildren.c > 0) {
    return res.redirect('/vessels/' + zone.vessel_id);
  }

  // Get parent zone name and sibling sub-sections for breadcrumb/dropdown
  let siblings = [];
  if (zone.parent_zone_id) {
    const parent = db.prepare('SELECT name FROM zones WHERE id = ?').get(zone.parent_zone_id);
    zone.parent_name = parent ? parent.name : null;
    siblings = db.prepare('SELECT id, name FROM zones WHERE parent_zone_id = ? ORDER BY order_index').all(zone.parent_zone_id);
  }

  const checkpoints = db.prepare(`
    SELECT c.*, u.full_name as updated_by_name
    FROM checkpoints c
    LEFT JOIN users u ON c.updated_by = u.id
    WHERE c.zone_id = ?
    ORDER BY c.category, c.id
  `).all(zone.id);

  // Group by category
  const grouped = {
    internal: checkpoints.filter(c => c.category === 'internal'),
    external: checkpoints.filter(c => c.category === 'external'),
    repairs: checkpoints.filter(c => c.category === 'repairs')
  };

  res.render('zone', { zone, grouped, checkpoints, siblings });
});

// Update checkpoint (inspector or admin)
router.post('/checkpoints/:id', requireRole('admin', 'inspector'), (req, res) => {
  const db = getDb();
  const { status, notes } = req.body;

  const checkpoint = db.prepare(`
    SELECT c.*, z.id as zone_id, z.vessel_id
    FROM checkpoints c
    JOIN zones z ON c.zone_id = z.id
    WHERE c.id = ?
  `).get(req.params.id);

  if (!checkpoint) {
    req.flash('error', 'Checkpoint not found');
    return res.redirect('/dashboard');
  }

  db.prepare(`
    UPDATE checkpoints
    SET status = ?, notes = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(status, notes || '', req.session.user.id, req.params.id);

  req.flash('success', `Checkpoint "${checkpoint.name}" updated`);
  res.redirect('/zones/' + checkpoint.zone_id);
});

// Bulk update checkpoints for a zone
router.post('/zones/:id/update', requireRole('admin', 'inspector'), (req, res) => {
  const db = getDb();
  const zone = db.prepare('SELECT * FROM zones WHERE id = ?').get(req.params.id);

  if (!zone) {
    req.flash('error', 'Zone not found');
    return res.redirect('/dashboard');
  }

  const checkpoints = db.prepare('SELECT * FROM checkpoints WHERE zone_id = ?').all(zone.id);
  const update = db.prepare('UPDATE checkpoints SET status = ?, notes = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?');

  const transaction = db.transaction(() => {
    for (const cp of checkpoints) {
      const status = req.body['status_' + cp.id] || cp.status;
      const notes = req.body['notes_' + cp.id] || cp.notes || '';
      update.run(status, notes, req.session.user.id, cp.id);
    }
  });
  transaction();

  req.flash('success', `All checkpoints for "${zone.name}" updated`);
  res.redirect('/zones/' + zone.id);
});

// Final Save - finalize a zone (N/A counts as complete)
router.post('/zones/:id/finalize', requireRole('admin', 'inspector'), (req, res) => {
  const db = getDb();
  const zone = db.prepare('SELECT * FROM zones WHERE id = ?').get(req.params.id);
  if (!zone) {
    req.flash('error', 'Zone not found');
    return res.redirect('/dashboard');
  }
  db.prepare('UPDATE zones SET is_finalized = 1 WHERE id = ?').run(zone.id);
  req.flash('success', `"${zone.name}" finalized — N/A checkpoints now count as complete`);
  res.redirect('/zones/' + zone.id);
});

// Unfinalize a zone (reopen)
router.post('/zones/:id/unfinalize', requireRole('admin', 'inspector'), (req, res) => {
  const db = getDb();
  const zone = db.prepare('SELECT * FROM zones WHERE id = ?').get(req.params.id);
  if (!zone) {
    req.flash('error', 'Zone not found');
    return res.redirect('/dashboard');
  }
  db.prepare('UPDATE zones SET is_finalized = 0 WHERE id = ?').run(zone.id);
  req.flash('success', `"${zone.name}" reopened`);
  res.redirect('/zones/' + zone.id);
});

// Upload PDF or image to a zone (admin or inspector)
router.post('/zones/:id/upload-pdf', requireRole('admin', 'inspector'), upload.single('file'), (req, res) => {
  const db = getDb();
  const zone = db.prepare('SELECT * FROM zones WHERE id = ?').get(req.params.id);
  if (!zone) {
    req.flash('error', 'Zone not found');
    return res.redirect('/dashboard');
  }
  if (!req.file) {
    req.flash('error', 'Please select a PDF file');
    return res.redirect('/zones/' + zone.id);
  }
  // Delete old PDF if exists
  if (zone.pdf_path) {
    const oldPath = path.join(__dirname, '..', 'uploads', zone.pdf_path);
    try { fs.unlinkSync(oldPath); } catch (e) { /* ignore */ }
  }
  db.prepare('UPDATE zones SET pdf_path = ? WHERE id = ?').run(req.file.filename, zone.id);
  req.flash('success', `PDF uploaded for "${zone.name}"`);
  res.redirect('/zones/' + zone.id);
});

// Delete PDF from a zone (admin only)
router.post('/zones/:id/delete-pdf', requireRole('admin'), (req, res) => {
  const db = getDb();
  const zone = db.prepare('SELECT * FROM zones WHERE id = ?').get(req.params.id);
  if (!zone) {
    req.flash('error', 'Zone not found');
    return res.redirect('/dashboard');
  }
  if (zone.pdf_path) {
    const filePath = path.join(__dirname, '..', 'uploads', zone.pdf_path);
    try { fs.unlinkSync(filePath); } catch (e) { /* ignore */ }
    db.prepare('UPDATE zones SET pdf_path = NULL WHERE id = ?').run(zone.id);
    req.flash('success', `PDF removed from "${zone.name}"`);
  }
  res.redirect('/zones/' + zone.id);
});

// Download zone PDF report (generated)
router.get('/zones/:id/download-pdf', requireLogin, async (req, res) => {
  try {
    const { generateZonePdfReport } = require('../services/zonePdfService');
    const pdfBytes = await generateZonePdfReport(req.params.id);
    const db = getDb();
    const zone = db.prepare('SELECT z.name FROM zones z WHERE z.id = ?').get(req.params.id);
    const filename = `${(zone ? zone.name : 'zone').replace(/[^a-zA-Z0-9]/g, '_')}-report.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(Buffer.from(pdfBytes));
  } catch (err) {
    console.error('Zone PDF report error:', err);
    req.flash('error', 'Failed to generate PDF report');
    res.redirect('/zones/' + req.params.id);
  }
});

module.exports = router;
