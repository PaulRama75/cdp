const express = require('express');
const bcrypt = require('bcryptjs');
const { getDb } = require('../db/schema');
const { requireRole } = require('../middleware/auth');
const { refreshJob } = require('../services/scheduler');

const router = express.Router();

// User management
router.get('/admin/users', requireRole('admin'), (req, res) => {
  const db = getDb();
  const users = db.prepare('SELECT id, username, role, full_name, created_at FROM users ORDER BY created_at DESC').all();
  res.render('admin/users', { users });
});

router.post('/admin/users', requireRole('admin'), (req, res) => {
  const { username, password, role, full_name } = req.body;
  const db = getDb();

  try {
    const hash = bcrypt.hashSync(password, 10);
    db.prepare('INSERT INTO users (username, password_hash, role, full_name) VALUES (?, ?, ?, ?)')
      .run(username, hash, role, full_name || username);
    req.flash('success', `User "${username}" created`);
  } catch (err) {
    req.flash('error', err.message.includes('UNIQUE') ? 'Username already exists' : err.message);
  }

  res.redirect('/admin/users');
});

router.post('/admin/users/:id/delete', requireRole('admin'), (req, res) => {
  const db = getDb();
  if (parseInt(req.params.id) === req.session.user.id) {
    req.flash('error', 'Cannot delete your own account');
    return res.redirect('/admin/users');
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  req.flash('success', 'User deleted');
  res.redirect('/admin/users');
});

router.post('/admin/users/:id/update', requireRole('admin'), (req, res) => {
  const db = getDb();
  const { role, full_name, password } = req.body;

  if (password && password.trim()) {
    const hash = bcrypt.hashSync(password, 10);
    db.prepare('UPDATE users SET role = ?, full_name = ?, password_hash = ? WHERE id = ?')
      .run(role, full_name, hash, req.params.id);
  } else {
    db.prepare('UPDATE users SET role = ?, full_name = ? WHERE id = ?')
      .run(role, full_name, req.params.id);
  }

  req.flash('success', 'User updated');
  res.redirect('/admin/users');
});

// Schedule management
router.get('/admin/schedules', requireRole('admin'), (req, res) => {
  const db = getDb();
  const schedules = db.prepare(`
    SELECT s.*, v.name as vessel_name
    FROM schedules s
    JOIN vessels v ON s.vessel_id = v.id
    ORDER BY s.created_at DESC
  `).all();
  const vessels = db.prepare('SELECT id, name FROM vessels ORDER BY name').all();
  res.render('admin/schedules', { schedules, vessels });
});

router.post('/admin/schedules', requireRole('admin'), (req, res) => {
  const db = getDb();
  const { vessel_id, cron_expression, format } = req.body;

  const result = db.prepare('INSERT INTO schedules (vessel_id, cron_expression, format) VALUES (?, ?, ?)')
    .run(vessel_id, cron_expression, format);

  refreshJob(result.lastInsertRowid);
  req.flash('success', 'Schedule created');
  res.redirect('/admin/schedules');
});

router.post('/admin/schedules/:id/toggle', requireRole('admin'), (req, res) => {
  const db = getDb();
  const schedule = db.prepare('SELECT * FROM schedules WHERE id = ?').get(req.params.id);
  if (schedule) {
    db.prepare('UPDATE schedules SET is_active = ? WHERE id = ?').run(schedule.is_active ? 0 : 1, schedule.id);
    refreshJob(schedule.id);
  }
  req.flash('success', `Schedule ${schedule.is_active ? 'paused' : 'activated'}`);
  res.redirect('/admin/schedules');
});

router.post('/admin/schedules/:id/delete', requireRole('admin'), (req, res) => {
  const db = getDb();
  const { stopJob } = require('../services/scheduler');
  stopJob(parseInt(req.params.id));
  db.prepare('DELETE FROM schedules WHERE id = ?').run(req.params.id);
  req.flash('success', 'Schedule deleted');
  res.redirect('/admin/schedules');
});

module.exports = router;
