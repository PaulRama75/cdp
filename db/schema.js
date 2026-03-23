const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const path = require('path');

const DB_PATH = path.join(__dirname, '..', 'data', 'coke-drums.db');

let db;

function getDb() {
  if (!db) {
    const fs = require('fs');
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
  }
  return db;
}

function initializeDb() {
  const db = getDb();

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'inspector', 'viewer')),
      full_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS vessels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      pdf_path TEXT,
      imported_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS zones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vessel_id INTEGER NOT NULL REFERENCES vessels(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      order_index INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS checkpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
      category TEXT NOT NULL CHECK(category IN ('internal', 'external', 'repairs')),
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'na' CHECK(status IN ('pending', 'pass', 'fail', 'na', 'in_progress')),
      notes TEXT DEFAULT '',
      updated_by INTEGER REFERENCES users(id),
      updated_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vessel_id INTEGER NOT NULL REFERENCES vessels(id) ON DELETE CASCADE,
      format TEXT NOT NULL CHECK(format IN ('excel', 'word')),
      file_path TEXT NOT NULL,
      generated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vessel_id INTEGER NOT NULL REFERENCES vessels(id) ON DELETE CASCADE,
      cron_expression TEXT NOT NULL,
      format TEXT NOT NULL CHECK(format IN ('excel', 'word', 'both')),
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Migration: add parent_zone_id if it doesn't exist
  try {
    db.exec('ALTER TABLE zones ADD COLUMN parent_zone_id INTEGER REFERENCES zones(id) ON DELETE CASCADE');
  } catch (e) {
    // Column already exists - ignore
  }

  // Migration: add is_finalized if it doesn't exist
  try {
    db.exec('ALTER TABLE zones ADD COLUMN is_finalized INTEGER DEFAULT 0');
  } catch (e) {
    // Column already exists - ignore
  }

  // Migration: add pdf_path to zones
  try {
    db.exec('ALTER TABLE zones ADD COLUMN pdf_path TEXT');
  } catch (e) {
    // Column already exists - ignore
  }

  // Seed admin user if none exists
  const adminExists = db.prepare('SELECT id FROM users WHERE role = ?').get('admin');
  if (!adminExists) {
    const hash = bcrypt.hashSync('admin123', 10);
    db.prepare('INSERT INTO users (username, password_hash, role, full_name) VALUES (?, ?, ?, ?)')
      .run('admin', hash, 'admin', 'System Administrator');
    console.log('Default admin created: admin / admin123');
  }

  return db;
}

const VESSEL_ZONES = [
  { name: 'Top Head', order: 1 },
  { name: 'Upper Shell', order: 2 },
  { name: 'Middle Shell', order: 3 },
  { name: 'Lower Shell', order: 4 },
  { name: 'Bottom Head', order: 5 },
  { name: 'Skirt', order: 6 }
];

const CHECKPOINTS = [
  { category: 'internal', name: 'Int – PT' },
  { category: 'internal', name: 'Int – VT' },
  { category: 'internal', name: 'Int – Copper Sulfate' },
  { category: 'external', name: 'Ext – PAUT' },
  { category: 'external', name: 'Ext – MT' },
  { category: 'external', name: 'Ext – PT' },
  { category: 'external', name: 'Ext – AUT/GRID' },
  { category: 'external', name: 'Ext – VT' },
  { category: 'repairs', name: 'Repairs – Weld Repair' },
  { category: 'repairs', name: 'Repairs – Weld Overlay (ID)' },
  { category: 'repairs', name: 'Repair Callout' }
];

function createVesselWithZones(vesselId) {
  const db = getDb();
  const insertZone = db.prepare('INSERT INTO zones (vessel_id, name, order_index) VALUES (?, ?, ?)');
  const insertCheckpoint = db.prepare('INSERT INTO checkpoints (zone_id, category, name) VALUES (?, ?, ?)');

  const transaction = db.transaction(() => {
    for (const zone of VESSEL_ZONES) {
      const result = insertZone.run(vesselId, zone.name, zone.order);
      const zoneId = result.lastInsertRowid;
      for (const cp of CHECKPOINTS) {
        insertCheckpoint.run(zoneId, cp.category, cp.name);
      }
    }
  });

  transaction();
}

function addCustomZone(vesselId, zoneName) {
  const db = getDb();
  const maxOrder = db.prepare('SELECT MAX(order_index) as max_order FROM zones WHERE vessel_id = ?').get(vesselId);
  const nextOrder = (maxOrder.max_order || 0) + 1;

  const insertZone = db.prepare('INSERT INTO zones (vessel_id, name, order_index) VALUES (?, ?, ?)');
  const insertCheckpoint = db.prepare('INSERT INTO checkpoints (zone_id, category, name) VALUES (?, ?, ?)');

  const transaction = db.transaction(() => {
    const result = insertZone.run(vesselId, zoneName, nextOrder);
    const zoneId = result.lastInsertRowid;
    for (const cp of CHECKPOINTS) {
      insertCheckpoint.run(zoneId, cp.category, cp.name);
    }
    return zoneId;
  });

  return transaction();
}

function addCustomCheckpoint(vesselId, category, checkpointName) {
  const db = getDb();
  // Only add to leaf zones (zones with no children)
  const zones = db.prepare(`
    SELECT z.id FROM zones z
    WHERE z.vessel_id = ?
    AND NOT EXISTS (SELECT 1 FROM zones child WHERE child.parent_zone_id = z.id)
  `).all(vesselId);
  const insertCheckpoint = db.prepare('INSERT INTO checkpoints (zone_id, category, name) VALUES (?, ?, ?)');

  const transaction = db.transaction(() => {
    for (const zone of zones) {
      insertCheckpoint.run(zone.id, category, checkpointName);
    }
    return zones.length;
  });

  return transaction();
}

function addSubSection(parentZoneId, subSectionName) {
  const db = getDb();
  const parent = db.prepare('SELECT * FROM zones WHERE id = ?').get(parentZoneId);
  if (!parent) throw new Error('Parent zone not found');

  const maxOrder = db.prepare('SELECT MAX(order_index) as max_order FROM zones WHERE vessel_id = ? AND parent_zone_id = ?').get(parent.vessel_id, parentZoneId);
  const nextOrder = (maxOrder.max_order || 0) + 1;

  const insertZone = db.prepare('INSERT INTO zones (vessel_id, name, order_index, parent_zone_id) VALUES (?, ?, ?, ?)');
  const insertCheckpoint = db.prepare('INSERT INTO checkpoints (zone_id, category, name) VALUES (?, ?, ?)');

  // Get all unique checkpoints from sibling sub-sections, or use defaults
  let checkpointsToAdd = CHECKPOINTS;
  const siblings = db.prepare('SELECT id FROM zones WHERE parent_zone_id = ?').all(parentZoneId);
  if (siblings.length > 0) {
    const siblingCps = db.prepare(`
      SELECT DISTINCT category, name FROM checkpoints WHERE zone_id = ? ORDER BY category, name
    `).all(siblings[0].id);
    if (siblingCps.length > 0) checkpointsToAdd = siblingCps;
  }

  const transaction = db.transaction(() => {
    const result = insertZone.run(parent.vessel_id, subSectionName, nextOrder, parentZoneId);
    const zoneId = result.lastInsertRowid;
    for (const cp of checkpointsToAdd) {
      insertCheckpoint.run(zoneId, cp.category, cp.name);
    }
    return zoneId;
  });

  return transaction();
}

function getZonesWithSubSections(vesselId) {
  const db = getDb();
  const allZones = db.prepare('SELECT * FROM zones WHERE vessel_id = ? ORDER BY order_index').all(vesselId);

  // Build lookup
  const zoneMap = {};
  for (const z of allZones) {
    z.children = [];
    z.checkpoints = [];
    zoneMap[z.id] = z;
  }

  // Separate into roots and children
  const roots = [];
  for (const z of allZones) {
    if (z.parent_zone_id && zoneMap[z.parent_zone_id]) {
      zoneMap[z.parent_zone_id].children.push(z);
    } else {
      roots.push(z);
    }
  }

  // Load checkpoints for leaf zones and compute progress
  function loadCheckpoints(zone) {
    if (zone.children.length > 0) {
      // Parent zone — aggregate from children
      zone.isParent = true;
      let totalCp = 0, completedCp = 0;
      for (const child of zone.children) {
        loadCheckpoints(child);
        totalCp += child.totalCheckpoints;
        completedCp += child.completedCheckpoints;
      }
      zone.totalCheckpoints = totalCp;
      zone.completedCheckpoints = completedCp;
      zone.progress = totalCp > 0 ? Math.round((completedCp / totalCp) * 100) : 0;
    } else {
      // Leaf zone — load checkpoints
      zone.isParent = false;
      zone.checkpoints = db.prepare(`
        SELECT c.*, u.full_name as updated_by_name
        FROM checkpoints c
        LEFT JOIN users u ON c.updated_by = u.id
        WHERE c.zone_id = ?
        ORDER BY c.category, c.id
      `).all(zone.id);
      zone.totalCheckpoints = zone.checkpoints.length;
      // N/A counts as complete only if zone is finalized
      zone.completedCheckpoints = zone.checkpoints.filter(c =>
        c.status === 'pass' || (c.status === 'na' && zone.is_finalized)
      ).length;
      zone.progress = zone.totalCheckpoints > 0 ? Math.round((zone.completedCheckpoints / zone.totalCheckpoints) * 100) : 0;
    }
  }

  for (const root of roots) {
    loadCheckpoints(root);
  }

  return roots;
}

module.exports = { getDb, initializeDb, createVesselWithZones, addCustomZone, addCustomCheckpoint, addSubSection, getZonesWithSubSections, VESSEL_ZONES, CHECKPOINTS };
