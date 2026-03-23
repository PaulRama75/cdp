const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const { getDb } = require('../db/schema');

const STATUS_COLORS = {
  pass:        { r: 0.15, g: 0.68, b: 0.38, label: 'PASS' },
  fail:        { r: 0.91, g: 0.30, b: 0.24, label: 'FAIL' },
  in_progress: { r: 0.95, g: 0.61, b: 0.07, label: 'IN PROGRESS' },
  pending:     { r: 0.74, g: 0.76, b: 0.78, label: 'PENDING' },
  na:          { r: 0.58, g: 0.65, b: 0.65, label: 'N/A' }
};

async function generateAnnotatedPdf(vesselId) {
  const db = getDb();
  const vessel = db.prepare('SELECT * FROM vessels WHERE id = ?').get(vesselId);
  if (!vessel) throw new Error('Vessel not found');

  const zones = db.prepare('SELECT * FROM zones WHERE vessel_id = ? ORDER BY order_index').all(vesselId);

  // Compute status per zone
  for (const zone of zones) {
    const checkpoints = db.prepare('SELECT * FROM checkpoints WHERE zone_id = ?').all(zone.id);
    const counts = { pass: 0, fail: 0, pending: 0, in_progress: 0, na: 0 };
    checkpoints.forEach(cp => counts[cp.status]++);
    zone.total = checkpoints.length;
    zone.counts = counts;
    zone.progress = zone.total > 0 ? Math.round((counts.pass / zone.total) * 100) : 0;

    if (counts.fail > 0) zone.overallStatus = 'fail';
    else if (counts.in_progress > 0) zone.overallStatus = 'in_progress';
    else if (counts.pass === zone.total && zone.total > 0) zone.overallStatus = 'pass';
    else if (counts.pass > 0) zone.overallStatus = 'in_progress';
    else zone.overallStatus = 'pending';
  }

  let pdfDoc;

  // Try to load the original PDF
  if (vessel.pdf_path) {
    const pdfPath = path.join(__dirname, '..', 'uploads', vessel.pdf_path);
    if (fs.existsSync(pdfPath)) {
      const existingPdf = fs.readFileSync(pdfPath);
      try {
        pdfDoc = await PDFDocument.load(existingPdf, { ignoreEncryption: true });
      } catch {
        pdfDoc = await PDFDocument.create();
        pdfDoc.addPage([612, 792]);
      }
    } else {
      pdfDoc = await PDFDocument.create();
      pdfDoc.addPage([612, 792]);
    }
  } else {
    pdfDoc = await PDFDocument.create();
    pdfDoc.addPage([612, 792]);
  }

  const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const pages = pdfDoc.getPages();

  // Annotate every page with full-width zone highlight bands
  for (const page of pages) {
    const { width, height } = page.getSize();

    const margin = 0;
    const bandAreaHeight = height - margin * 2;
    const zoneHeight = zones.length > 0 ? bandAreaHeight / zones.length : bandAreaHeight;

    zones.forEach((zone, i) => {
      const sc = STATUS_COLORS[zone.overallStatus];
      const bandY = height - margin - (i + 1) * zoneHeight;

      // Full-width semi-transparent color band
      page.drawRectangle({
        x: margin, y: bandY,
        width: width - margin * 2, height: zoneHeight,
        color: rgb(sc.r, sc.g, sc.b),
        opacity: 0.15
      });

      // Colored left accent strip
      page.drawRectangle({
        x: margin, y: bandY,
        width: 6, height: zoneHeight,
        color: rgb(sc.r, sc.g, sc.b),
        opacity: 0.85
      });

      // Horizontal divider line between zones
      if (i > 0) {
        page.drawLine({
          start: { x: margin, y: bandY + zoneHeight },
          end: { x: width - margin, y: bandY + zoneHeight },
          thickness: 0.75, color: rgb(sc.r, sc.g, sc.b), opacity: 0.5
        });
      }

      // Zone label background pill (top-left of each band)
      const labelText = `${zone.name}  —  ${sc.label}  (${zone.progress}%)`;
      const labelW = font.widthOfTextAtSize(labelText, 8) + 12;
      const labelH = 14;
      const labelX = margin + 10;
      const labelY = bandY + zoneHeight - labelH - 4;

      page.drawRectangle({
        x: labelX, y: labelY,
        width: labelW, height: labelH,
        color: rgb(sc.r, sc.g, sc.b),
        opacity: 0.85,
      });

      page.drawText(labelText, {
        x: labelX + 6, y: labelY + 3,
        size: 8, font, color: rgb(1, 1, 1)
      });

      // Progress bar at bottom of each band
      const barW = 80;
      const barH = 5;
      const barX = labelX;
      const barY = bandY + 5;

      // Bar background
      page.drawRectangle({
        x: barX, y: barY, width: barW, height: barH,
        color: rgb(0.85, 0.85, 0.85), opacity: 0.7
      });
      // Bar fill
      if (zone.progress > 0) {
        page.drawRectangle({
          x: barX, y: barY,
          width: barW * (zone.progress / 100), height: barH,
          color: rgb(sc.r, sc.g, sc.b), opacity: 0.8
        });
      }

      // Checkpoint counts next to progress bar
      const countsText = `P:${zone.counts.pass} F:${zone.counts.fail} IP:${zone.counts.in_progress} Pnd:${zone.counts.pending}`;
      page.drawText(countsText, {
        x: barX + barW + 6, y: barY,
        size: 6, font: fontRegular, color: rgb(0.3, 0.3, 0.3)
      });
    });

    // Small legend bar at the very bottom of the page
    const legendBarH = 14;
    page.drawRectangle({
      x: 0, y: 0, width, height: legendBarH,
      color: rgb(0.17, 0.24, 0.31), opacity: 0.9
    });

    let lx = 10;
    page.drawText(vessel.name + '  |', {
      x: lx, y: 4, size: 7, font, color: rgb(1, 1, 1)
    });
    lx += font.widthOfTextAtSize(vessel.name + '  |', 7) + 8;

    for (const [status, sc] of Object.entries(STATUS_COLORS)) {
      page.drawRectangle({
        x: lx, y: 3, width: 8, height: 8,
        color: rgb(sc.r, sc.g, sc.b)
      });
      page.drawText(sc.label, {
        x: lx + 10, y: 4, size: 6, font: fontRegular, color: rgb(0.85, 0.85, 0.85)
      });
      lx += 10 + fontRegular.widthOfTextAtSize(sc.label, 6) + 10;
    }
  }

  return Buffer.from(await pdfDoc.save());
}

module.exports = { generateAnnotatedPdf };
