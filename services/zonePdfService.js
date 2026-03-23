const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
const { getDb } = require('../db/schema');

const STATUS_COLORS = {
  pass: rgb(0.15, 0.68, 0.38),
  fail: rgb(0.91, 0.30, 0.24),
  in_progress: rgb(0.95, 0.61, 0.07),
  pending: rgb(0.74, 0.76, 0.78),
  na: rgb(0.58, 0.65, 0.65)
};

const STATUS_BG = {
  pass: rgb(0.83, 0.96, 0.88),
  fail: rgb(0.98, 0.86, 0.85),
  in_progress: rgb(1.0, 0.95, 0.80),
  pending: rgb(0.93, 0.93, 0.93),
  na: rgb(0.90, 0.90, 0.90)
};

async function generateZonePdfReport(zoneId) {
  const db = getDb();

  const zone = db.prepare(`
    SELECT z.*, v.name as vessel_name, pz.name as parent_name
    FROM zones z
    JOIN vessels v ON z.vessel_id = v.id
    LEFT JOIN zones pz ON z.parent_zone_id = pz.id
    WHERE z.id = ?
  `).get(zoneId);

  if (!zone) throw new Error('Zone not found');

  const checkpoints = db.prepare(`
    SELECT c.*, u.full_name as updated_by_name
    FROM checkpoints c
    LEFT JOIN users u ON c.updated_by = u.id
    WHERE c.zone_id = ?
    ORDER BY c.category, c.id
  `).all(zoneId);

  const grouped = {
    internal: checkpoints.filter(c => c.category === 'internal'),
    external: checkpoints.filter(c => c.category === 'external'),
    repairs: checkpoints.filter(c => c.category === 'repairs')
  };

  const counts = { pass: 0, fail: 0, in_progress: 0, pending: 0, na: 0 };
  for (const cp of checkpoints) counts[cp.status]++;
  const total = checkpoints.length;
  const completed = counts.pass + (zone.is_finalized ? counts.na : 0);
  const progress = total > 0 ? Math.round((completed / total) * 100) : 0;

  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pageW = 612; // Letter width
  const pageH = 792; // Letter height
  const margin = 40;
  const colW = pageW - margin * 2;
  let page = pdfDoc.addPage([pageW, pageH]);
  let y = pageH - margin;

  function addPage() {
    page = pdfDoc.addPage([pageW, pageH]);
    y = pageH - margin;
  }

  function checkSpace(needed) {
    if (y - needed < margin) addPage();
  }

  // === HEADER ===
  // Dark header band
  page.drawRectangle({ x: 0, y: pageH - 80, width: pageW, height: 80, color: rgb(0.11, 0.13, 0.14) });
  page.drawText(zone.name, { x: margin, y: pageH - 35, size: 20, font: fontBold, color: rgb(0.31, 0.76, 0.97) });

  const subtitleParts = [zone.vessel_name];
  if (zone.parent_name) subtitleParts.push(zone.parent_name);
  page.drawText(subtitleParts.join(' > '), { x: margin, y: pageH - 55, size: 10, font, color: rgb(0.8, 0.8, 0.8) });
  page.drawText('Generated: ' + new Date().toLocaleString(), { x: margin, y: pageH - 70, size: 8, font, color: rgb(0.6, 0.6, 0.6) });

  y = pageH - 100;

  // === SUMMARY STATS ===
  checkSpace(50);
  const statBoxW = (colW - 40) / 5;
  const statX = margin;
  const statLabels = ['PASS', 'FAIL', 'IN PROGRESS', 'PENDING', 'N/A'];
  const statValues = [counts.pass, counts.fail, counts.in_progress, counts.pending, counts.na];
  const statColors = [STATUS_COLORS.pass, STATUS_COLORS.fail, STATUS_COLORS.in_progress, STATUS_COLORS.pending, STATUS_COLORS.na];

  for (let i = 0; i < 5; i++) {
    const bx = statX + i * (statBoxW + 10);
    page.drawRectangle({ x: bx, y: y - 40, width: statBoxW, height: 40, color: rgb(0.15, 0.17, 0.18), borderColor: rgb(0.23, 0.25, 0.28), borderWidth: 1 });
    const valStr = String(statValues[i]);
    const valW = fontBold.widthOfTextAtSize(valStr, 18);
    page.drawText(valStr, { x: bx + (statBoxW - valW) / 2, y: y - 22, size: 18, font: fontBold, color: statColors[i] });
    const labW = font.widthOfTextAtSize(statLabels[i], 7);
    page.drawText(statLabels[i], { x: bx + (statBoxW - labW) / 2, y: y - 35, size: 7, font, color: rgb(0.6, 0.6, 0.6) });
  }
  y -= 55;

  // Progress bar
  checkSpace(25);
  page.drawText(`Progress: ${progress}% (${completed}/${total})`, { x: margin, y, size: 10, font: fontBold, color: rgb(0.2, 0.2, 0.2) });
  y -= 12;
  page.drawRectangle({ x: margin, y: y - 8, width: colW, height: 8, color: rgb(0.85, 0.85, 0.85) });
  if (progress > 0) {
    page.drawRectangle({ x: margin, y: y - 8, width: colW * (progress / 100), height: 8, color: STATUS_COLORS.pass });
  }
  y -= 25;

  // Finalized status
  if (zone.is_finalized) {
    page.drawText('FINALIZED', { x: margin, y, size: 9, font: fontBold, color: STATUS_COLORS.pass });
    y -= 15;
  }

  // === CHECKPOINT TABLES ===
  const categories = [
    { key: 'internal', label: 'Internal NDE', color: rgb(0.17, 0.24, 0.31) },
    { key: 'external', label: 'External NDE', color: rgb(0.11, 0.26, 0.20) },
    { key: 'repairs', label: 'Repairs', color: rgb(0.57, 0.17, 0.13) }
  ];

  for (const cat of categories) {
    const cps = grouped[cat.key];
    if (!cps || cps.length === 0) continue;

    checkSpace(60);

    // Category header
    page.drawRectangle({ x: margin, y: y - 20, width: colW, height: 20, color: cat.color });
    page.drawText(cat.label, { x: margin + 8, y: y - 15, size: 10, font: fontBold, color: rgb(1, 1, 1) });
    y -= 25;

    // Table header
    checkSpace(20);
    page.drawRectangle({ x: margin, y: y - 16, width: colW, height: 16, color: rgb(0.90, 0.90, 0.90) });
    const cols = [margin + 5, margin + 160, margin + 240, margin + 370];
    const headers = ['CHECKPOINT', 'STATUS', 'NOTES', 'UPDATED BY'];
    for (let i = 0; i < headers.length; i++) {
      page.drawText(headers[i], { x: cols[i], y: y - 12, size: 7, font: fontBold, color: rgb(0.3, 0.3, 0.3) });
    }
    y -= 20;

    // Rows
    for (const cp of cps) {
      checkSpace(20);
      const rowH = 18;

      // Status background
      const bgColor = STATUS_BG[cp.status] || STATUS_BG.pending;
      page.drawRectangle({ x: margin + 155, y: y - rowH + 2, width: 80, height: rowH - 2, color: bgColor });

      // Row border
      page.drawLine({ start: { x: margin, y: y - rowH + 1 }, end: { x: margin + colW, y: y - rowH + 1 }, thickness: 0.5, color: rgb(0.85, 0.85, 0.85) });

      // Checkpoint name
      const nameText = cp.name.length > 25 ? cp.name.substring(0, 25) + '...' : cp.name;
      page.drawText(nameText, { x: cols[0], y: y - 12, size: 8, font: fontBold, color: rgb(0.1, 0.1, 0.1) });

      // Status
      const statusText = cp.status.toUpperCase().replace('_', ' ');
      const statusColor = STATUS_COLORS[cp.status] || STATUS_COLORS.pending;
      page.drawText(statusText, { x: cols[1] + 5, y: y - 12, size: 8, font: fontBold, color: statusColor });

      // Notes
      const notesText = (cp.notes || '-').substring(0, 20);
      page.drawText(notesText, { x: cols[2], y: y - 12, size: 8, font, color: rgb(0.3, 0.3, 0.3) });

      // Updated by
      const updatedText = cp.updated_by_name ? cp.updated_by_name.substring(0, 18) : '-';
      page.drawText(updatedText, { x: cols[3], y: y - 12, size: 8, font, color: rgb(0.4, 0.4, 0.4) });

      y -= rowH;
    }
    y -= 10;
  }

  // Footer
  checkSpace(20);
  page.drawText('Coke Drum Inspection Portal', { x: margin, y: margin - 10, size: 7, font, color: rgb(0.6, 0.6, 0.6) });

  return await pdfDoc.save();
}

module.exports = { generateZonePdfReport };
