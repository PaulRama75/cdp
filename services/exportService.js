const ExcelJS = require('exceljs');
const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, HeadingLevel, BorderStyle, AlignmentType } = require('docx');
const path = require('path');
const fs = require('fs');
const { getDb } = require('../db/schema');

const REPORTS_DIR = path.join(__dirname, '..', 'reports');

function ensureReportsDir() {
  if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });
}

const STATUS_FILLS = {
  pass:        { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF27AE60' } },
  fail:        { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE74C3C' } },
  in_progress: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF39C12' } },
  pending:     { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBDC3C7' } },
  na:          { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF95A5A6' } },
};

const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2C3E50' } };
const HEADER_FONT = { bold: true, color: { argb: 'FFFFFFFF' } };

function formatDateTime(dt) {
  if (!dt) return { dateStr: '-', timeStr: '-' };
  const d = new Date(dt);
  if (isNaN(d.getTime())) return { dateStr: '-', timeStr: '-' };
  const dateStr = d.toLocaleDateString('en-US', { year: 'numeric', month: '2-digit', day: '2-digit' });
  const timeStr = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
  return { dateStr, timeStr };
}

function getCheckpointsForVessel(vesselId, fromDate, toDate) {
  const db = getDb();
  let query = `
    SELECT c.*, z.name as zone_name, pz.name as parent_zone_name, u.full_name as updated_by_name
    FROM checkpoints c
    JOIN zones z ON c.zone_id = z.id
    LEFT JOIN zones pz ON z.parent_zone_id = pz.id
    LEFT JOIN users u ON c.updated_by = u.id
    WHERE z.vessel_id = ?
  `;
  const params = [vesselId];

  if (fromDate && toDate) {
    query += ' AND (c.updated_at BETWEEN ? AND ? OR c.updated_at IS NULL)';
    params.push(fromDate, toDate + ' 23:59:59');
  }

  query += ' ORDER BY z.order_index, c.category, c.id';
  return db.prepare(query).all(...params);
}

function getZoneSummary(vesselId) {
  const db = getDb();
  const zones = db.prepare(`
    SELECT z.*, pz.name as parent_zone_name
    FROM zones z
    LEFT JOIN zones pz ON z.parent_zone_id = pz.id
    WHERE z.vessel_id = ?
    ORDER BY z.order_index
  `).all(vesselId);

  const result = [];
  for (const zone of zones) {
    const cps = db.prepare('SELECT status FROM checkpoints WHERE zone_id = ?').all(zone.id);
    if (cps.length === 0) continue; // parent zones with no direct checkpoints
    const counts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    cps.forEach(cp => counts[cp.status]++);
    const total = cps.length;
    const completed = counts.pass + (zone.is_finalized ? counts.na : 0);
    const progress = total > 0 ? Math.round((completed / total) * 100) : 0;
    result.push({
      zone: zone.parent_zone_name ? zone.parent_zone_name + ' > ' + zone.name : zone.name,
      total, ...counts, progress
    });
  }
  return result;
}

function styleStatusCell(cell, status) {
  if (STATUS_FILLS[status]) {
    cell.fill = STATUS_FILLS[status];
    if (status === 'pass' || status === 'fail') {
      cell.font = { color: { argb: 'FFFFFFFF' }, bold: true };
    } else {
      cell.font = { bold: true };
    }
  }
}

async function generateExcel(vesselId, fromDate, toDate) {
  ensureReportsDir();
  const db = getDb();
  const vessel = db.prepare('SELECT * FROM vessels WHERE id = ?').get(vesselId);
  if (!vessel) throw new Error('Vessel not found');

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Coke Drum Inspection Portal';
  workbook.created = new Date();

  // --- Sheet 1: Summary ---
  const summary = workbook.addWorksheet('Summary');
  summary.columns = [
    { header: 'Zone / Sub-Section', key: 'zone', width: 30 },
    { header: 'Total', key: 'total', width: 10 },
    { header: 'Pass', key: 'pass', width: 10 },
    { header: 'Fail', key: 'fail', width: 10 },
    { header: 'Pending', key: 'pending', width: 10 },
    { header: 'In Progress', key: 'in_progress', width: 14 },
    { header: 'N/A', key: 'na', width: 10 },
    { header: 'Progress %', key: 'progress', width: 14 }
  ];
  summary.getRow(1).font = HEADER_FONT;
  summary.getRow(1).fill = HEADER_FILL;

  const zoneSummary = getZoneSummary(vesselId);
  let grandTotal = { total: 0, pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
  for (const z of zoneSummary) {
    const row = summary.addRow({
      zone: z.zone, total: z.total, pass: z.pass, fail: z.fail,
      pending: z.pending, in_progress: z.in_progress, na: z.na,
      progress: z.progress + '%'
    });
    // Color the pass/fail cells
    if (z.fail > 0) styleStatusCell(row.getCell('fail'), 'fail');
    if (z.pass > 0) styleStatusCell(row.getCell('pass'), 'pass');
    grandTotal.total += z.total;
    grandTotal.pass += z.pass;
    grandTotal.fail += z.fail;
    grandTotal.pending += z.pending;
    grandTotal.in_progress += z.in_progress;
    grandTotal.na += z.na;
  }
  // Grand total row
  const gtProg = grandTotal.total > 0 ? Math.round((grandTotal.pass / grandTotal.total) * 100) : 0;
  const gtRow = summary.addRow({
    zone: 'TOTAL', total: grandTotal.total, pass: grandTotal.pass, fail: grandTotal.fail,
    pending: grandTotal.pending, in_progress: grandTotal.in_progress, na: grandTotal.na,
    progress: gtProg + '%'
  });
  gtRow.font = { bold: true };
  gtRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8E8E8' } };

  // Add date range info if filtered
  if (fromDate || toDate) {
    summary.addRow({});
    summary.addRow({ zone: 'Date Range: ' + (fromDate || 'Start') + ' to ' + (toDate || 'Now') });
  }

  // --- Separate sheets per category: Internal NDE, External NDE, Repairs ---
  const checkpoints = getCheckpointsForVessel(vesselId, fromDate, toDate);
  const categories = [
    { key: 'internal', label: 'Internal NDE' },
    { key: 'external', label: 'External NDE' },
    { key: 'repairs', label: 'Repairs' }
  ];

  for (const cat of categories) {
    const catCps = checkpoints.filter(cp => cp.category === cat.key);
    const ws = workbook.addWorksheet(cat.label);
    ws.columns = [
      { header: 'Zone', key: 'zone', width: 20 },
      { header: 'Sub-Section', key: 'sub', width: 18 },
      { header: 'Checkpoint', key: 'name', width: 28 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Notes', key: 'notes', width: 35 },
      { header: 'Updated By', key: 'updated_by', width: 20 },
      { header: 'Date', key: 'date', width: 14 },
      { header: 'Time', key: 'time', width: 12 }
    ];
    ws.getRow(1).font = HEADER_FONT;
    ws.getRow(1).fill = HEADER_FILL;
    ws.autoFilter = { from: 'A1', to: 'H1' };
    ws.views = [{ state: 'frozen', ySplit: 1 }];

    for (const cp of catCps) {
      const { dateStr, timeStr } = formatDateTime(cp.updated_at);
      const row = ws.addRow({
        zone: cp.parent_zone_name || cp.zone_name,
        sub: cp.parent_zone_name ? cp.zone_name : '-',
        name: cp.name,
        status: cp.status.toUpperCase(),
        notes: cp.notes || '',
        updated_by: cp.updated_by_name || '-',
        date: dateStr,
        time: timeStr
      });
      styleStatusCell(row.getCell('status'), cp.status);
    }

    // Category subtotal
    const catCounts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    catCps.forEach(cp => catCounts[cp.status]++);
    ws.addRow({});
    const totRow = ws.addRow({ zone: 'TOTAL', sub: '', name: catCps.length + ' checkpoints', status: '', notes: '', updated_by: '', date: '', time: '' });
    totRow.font = { bold: true };
    ws.addRow({ zone: 'Pass: ' + catCounts.pass, sub: 'Fail: ' + catCounts.fail, name: 'Pending: ' + catCounts.pending, status: 'IP: ' + catCounts.in_progress, notes: 'N/A: ' + catCounts.na });
  }

  const filename = `vessel-${vesselId}-report-${Date.now()}.xlsx`;
  const filepath = path.join(REPORTS_DIR, filename);
  await workbook.xlsx.writeFile(filepath);

  db.prepare('INSERT INTO reports (vessel_id, format, file_path) VALUES (?, ?, ?)').run(vesselId, 'excel', filename);
  return { filename, filepath };
}

// --- All Vessels Combined Excel ---
async function generateExcelAll(fromDate, toDate) {
  ensureReportsDir();
  const db = getDb();
  const vessels = db.prepare('SELECT * FROM vessels ORDER BY name').all();

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Coke Drum Inspection Portal';
  workbook.created = new Date();

  // --- Sheet 1: Grand Summary ---
  const grand = workbook.addWorksheet('Grand Summary');
  grand.columns = [
    { header: 'Vessel', key: 'vessel', width: 28 },
    { header: 'Total', key: 'total', width: 10 },
    { header: 'Pass', key: 'pass', width: 10 },
    { header: 'Fail', key: 'fail', width: 10 },
    { header: 'Pending', key: 'pending', width: 10 },
    { header: 'In Progress', key: 'in_progress', width: 14 },
    { header: 'N/A', key: 'na', width: 10 },
    { header: 'Progress %', key: 'progress', width: 14 }
  ];
  grand.getRow(1).font = HEADER_FONT;
  grand.getRow(1).fill = HEADER_FILL;

  let allGrand = { total: 0, pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };

  for (const vessel of vessels) {
    const zoneSummary = getZoneSummary(vessel.id);
    const vTotal = { total: 0, pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    for (const z of zoneSummary) {
      vTotal.total += z.total; vTotal.pass += z.pass; vTotal.fail += z.fail;
      vTotal.pending += z.pending; vTotal.in_progress += z.in_progress; vTotal.na += z.na;
    }
    const prog = vTotal.total > 0 ? Math.round((vTotal.pass / vTotal.total) * 100) : 0;
    const row = grand.addRow({
      vessel: vessel.name, total: vTotal.total, pass: vTotal.pass, fail: vTotal.fail,
      pending: vTotal.pending, in_progress: vTotal.in_progress, na: vTotal.na,
      progress: prog + '%'
    });
    if (vTotal.fail > 0) styleStatusCell(row.getCell('fail'), 'fail');
    allGrand.total += vTotal.total; allGrand.pass += vTotal.pass; allGrand.fail += vTotal.fail;
    allGrand.pending += vTotal.pending; allGrand.in_progress += vTotal.in_progress; allGrand.na += vTotal.na;

    // --- Per-vessel summary sheet ---
    const sheetName = vessel.name.substring(0, 31).replace(/[\\\/\*\?\[\]]/g, '');
    const vs = workbook.addWorksheet(sheetName);
    vs.columns = [
      { header: 'Zone / Sub-Section', key: 'zone', width: 30 },
      { header: 'Total', key: 'total', width: 10 },
      { header: 'Pass', key: 'pass', width: 10 },
      { header: 'Fail', key: 'fail', width: 10 },
      { header: 'Pending', key: 'pending', width: 10 },
      { header: 'In Progress', key: 'in_progress', width: 14 },
      { header: 'N/A', key: 'na', width: 10 },
      { header: 'Progress %', key: 'progress', width: 14 }
    ];
    vs.getRow(1).font = HEADER_FONT;
    vs.getRow(1).fill = HEADER_FILL;
    for (const z of zoneSummary) {
      const zr = vs.addRow({
        zone: z.zone, total: z.total, pass: z.pass, fail: z.fail,
        pending: z.pending, in_progress: z.in_progress, na: z.na,
        progress: z.progress + '%'
      });
      if (z.fail > 0) styleStatusCell(zr.getCell('fail'), 'fail');
      if (z.pass > 0) styleStatusCell(zr.getCell('pass'), 'pass');
    }
  }

  // Grand total row
  const agProg = allGrand.total > 0 ? Math.round((allGrand.pass / allGrand.total) * 100) : 0;
  const agRow = grand.addRow({
    vessel: 'GRAND TOTAL', total: allGrand.total, pass: allGrand.pass, fail: allGrand.fail,
    pending: allGrand.pending, in_progress: allGrand.in_progress, na: allGrand.na,
    progress: agProg + '%'
  });
  agRow.font = { bold: true };
  agRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8E8E8' } };

  if (fromDate || toDate) {
    grand.addRow({});
    grand.addRow({ vessel: 'Date Range: ' + (fromDate || 'Start') + ' to ' + (toDate || 'Now') });
  }

  // --- Separate sheets: Internal NDE, External NDE, Repairs ---
  const allCheckpoints = [];
  for (const vessel of vessels) {
    const cps = getCheckpointsForVessel(vessel.id, fromDate, toDate);
    cps.forEach(cp => { cp._vesselName = vessel.name; });
    allCheckpoints.push(...cps);
  }

  const categories = [
    { key: 'internal', label: 'Internal NDE' },
    { key: 'external', label: 'External NDE' },
    { key: 'repairs', label: 'Repairs' }
  ];

  for (const cat of categories) {
    const catCps = allCheckpoints.filter(cp => cp.category === cat.key);
    const ws = workbook.addWorksheet(cat.label);
    ws.columns = [
      { header: 'Vessel', key: 'vessel', width: 22 },
      { header: 'Zone', key: 'zone', width: 18 },
      { header: 'Sub-Section', key: 'sub', width: 16 },
      { header: 'Checkpoint', key: 'name', width: 26 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Notes', key: 'notes', width: 30 },
      { header: 'Updated By', key: 'updated_by', width: 18 },
      { header: 'Date', key: 'date', width: 14 },
      { header: 'Time', key: 'time', width: 12 }
    ];
    ws.getRow(1).font = HEADER_FONT;
    ws.getRow(1).fill = HEADER_FILL;
    ws.autoFilter = { from: 'A1', to: 'I1' };
    ws.views = [{ state: 'frozen', ySplit: 1 }];

    for (const cp of catCps) {
      const { dateStr, timeStr } = formatDateTime(cp.updated_at);
      const row = ws.addRow({
        vessel: cp._vesselName,
        zone: cp.parent_zone_name || cp.zone_name,
        sub: cp.parent_zone_name ? cp.zone_name : '-',
        name: cp.name,
        status: cp.status.toUpperCase(),
        notes: cp.notes || '',
        updated_by: cp.updated_by_name || '-',
        date: dateStr,
        time: timeStr
      });
      styleStatusCell(row.getCell('status'), cp.status);
    }

    // Category subtotal
    const catCounts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    catCps.forEach(cp => catCounts[cp.status]++);
    ws.addRow({});
    const totRow = ws.addRow({ vessel: 'TOTAL', zone: '', sub: '', name: catCps.length + ' checkpoints' });
    totRow.font = { bold: true };
    ws.addRow({ vessel: 'Pass: ' + catCounts.pass, zone: 'Fail: ' + catCounts.fail, sub: 'Pending: ' + catCounts.pending, name: 'IP: ' + catCounts.in_progress, status: 'N/A: ' + catCounts.na });
  }

  const filename = `all-vessels-report-${Date.now()}.xlsx`;
  const filepath = path.join(REPORTS_DIR, filename);
  await workbook.xlsx.writeFile(filepath);

  // Save with vessel_id = 0 or first vessel
  db.prepare('INSERT INTO reports (vessel_id, format, file_path) VALUES (?, ?, ?)').run(vessels[0]?.id || 0, 'excel', filename);
  return { filename, filepath };
}

async function generateWord(vesselId) {
  ensureReportsDir();
  const db = getDb();
  const vessel = db.prepare('SELECT * FROM vessels WHERE id = ?').get(vesselId);
  if (!vessel) throw new Error('Vessel not found');

  const checkpoints = getCheckpointsForVessel(vesselId);
  const sections = [];

  sections.push(
    new Paragraph({ text: `Vessel Inspection Report: ${vessel.name}`, heading: HeadingLevel.HEADING_1, spacing: { after: 200 } }),
    new Paragraph({ children: [new TextRun({ text: `Generated: ${new Date().toLocaleString()}`, italics: true })], spacing: { after: 400 } })
  );
  if (vessel.description) {
    sections.push(new Paragraph({ children: [new TextRun({ text: `Description: ${vessel.description}` })], spacing: { after: 300 } }));
  }

  // Group by zone
  const zoneGroups = {};
  for (const cp of checkpoints) {
    const key = cp.parent_zone_name ? cp.parent_zone_name + ' > ' + cp.zone_name : cp.zone_name;
    if (!zoneGroups[key]) zoneGroups[key] = [];
    zoneGroups[key].push(cp);
  }

  for (const [zoneName, cps] of Object.entries(zoneGroups)) {
    sections.push(new Paragraph({ text: zoneName, heading: HeadingLevel.HEADING_2, spacing: { before: 400, after: 200 } }));

    const headerRow = new TableRow({
      tableHeader: true,
      children: ['Category', 'Checkpoint', 'Status', 'Notes', 'Updated By', 'Updated At'].map(text =>
        new TableCell({
          children: [new Paragraph({ children: [new TextRun({ text, bold: true, color: 'FFFFFF', font: 'Calibri' })] })],
          shading: { fill: '2C3E50' },
          width: { size: text === 'Notes' ? 2500 : 1500, type: WidthType.DXA }
        })
      )
    });

    const dataRows = cps.map(cp =>
      new TableRow({
        children: [
          cp.category.charAt(0).toUpperCase() + cp.category.slice(1),
          cp.name, cp.status.toUpperCase(), cp.notes || '-',
          cp.updated_by_name || '-', cp.updated_at || '-'
        ].map(text =>
          new TableCell({
            children: [new Paragraph({ children: [new TextRun({ text: String(text), font: 'Calibri' })] })],
            width: { size: 1500, type: WidthType.DXA }
          })
        )
      })
    );

    sections.push(new Table({ rows: [headerRow, ...dataRows], width: { size: 100, type: WidthType.PERCENTAGE } }));

    const counts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    cps.forEach(cp => counts[cp.status]++);
    sections.push(new Paragraph({
      children: [
        new TextRun({ text: 'Summary: ', bold: true }),
        new TextRun({ text: `Pass: ${counts.pass} | Fail: ${counts.fail} | Pending: ${counts.pending} | In Progress: ${counts.in_progress} | N/A: ${counts.na}` })
      ],
      spacing: { before: 200, after: 200 }
    }));
  }

  const doc = new Document({ sections: [{ children: sections }] });
  const filename = `vessel-${vesselId}-report-${Date.now()}.docx`;
  const filepath = path.join(REPORTS_DIR, filename);
  const buffer = await Packer.toBuffer(doc);
  fs.writeFileSync(filepath, buffer);

  db.prepare('INSERT INTO reports (vessel_id, format, file_path) VALUES (?, ?, ?)').run(vesselId, 'word', filename);
  return { filename, filepath };
}

module.exports = { generateExcel, generateExcelAll, generateWord };
