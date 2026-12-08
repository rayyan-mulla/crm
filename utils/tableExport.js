// Shared Excel / CSV / PDF table exports.
// Column definition: { header, width, type?: 'index' | 'date' | 'number', total?: boolean, value?: (row, idx) => any }

const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');

const roundTo = (value, decimals = 2) => {
  const factor = 10 ** decimals;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
};

function istDateParts(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const get = (type) => parts.find(p => p.type === type).value;
  return { year: get('year'), month: get('month'), day: get('day') };
}

function formatExportDate(value) {
  const p = istDateParts(value);
  return p ? `${p.day}/${p.month}/${p.year}` : '';
}

// Excel stores dates without a timezone, so write the IST calendar date at UTC midnight
function toExcelDate(value) {
  const p = istDateParts(value);
  return p ? new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day))) : null;
}

const formatMoney = (value) => Number(value || 0).toLocaleString('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

function rawCellValue(col, row, idx) {
  if (col.type === 'index') return idx + 1;
  return col.value(row, idx);
}

function textCellValue(col, row, idx) {
  const value = rawCellValue(col, row, idx);
  if (col.type === 'date') return formatExportDate(value);
  if (col.type === 'number') return formatMoney(value);
  return value === undefined || value === null ? '' : String(value);
}

function columnTotals(columns, rows) {
  return columns.map(col => (
    col.total ? roundTo(rows.reduce((s, row, idx) => s + Number(rawCellValue(col, row, idx) || 0), 0)) : null
  ));
}

async function writeExcel(res, { title, sheetName, columns, rows, filterLines, fileName }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Olive Chairs ERP';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 1 }] });

  sheet.columns = columns.map((col, i) => ({
    header: col.header,
    key: `c${i}`,
    width: col.width + 2,
    style: col.type === 'number'
      ? { numFmt: '#,##0.00' }
      : (col.type === 'date' ? { numFmt: 'dd/mm/yyyy' } : {})
  }));

  rows.forEach((row, idx) => {
    const record = {};
    columns.forEach((col, i) => {
      const value = rawCellValue(col, row, idx);
      if (col.type === 'date') record[`c${i}`] = toExcelDate(value);
      else if (col.type === 'number') record[`c${i}`] = roundTo(Number(value || 0));
      else record[`c${i}`] = value;
    });
    sheet.addRow(record);
  });

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true };
  headerRow.eachCell(cell => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9ECEF' } };
    cell.border = { bottom: { style: 'thin' } };
  });
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

  const totals = columnTotals(columns, rows);
  if (rows.length && totals.some(t => t !== null)) {
    const record = { c0: 'Total' };
    totals.forEach((t, i) => { if (t !== null) record[`c${i}`] = t; });
    const totalRow = sheet.addRow(record);
    totalRow.font = { bold: true };
    totalRow.eachCell(cell => { cell.border = { top: { style: 'thin' } }; });
  }

  const summarySheet = workbook.addWorksheet('Summary');
  summarySheet.columns = [{ width: 28 }, { width: 40 }];
  summarySheet.addRow([title]).font = { bold: true, size: 14 };
  summarySheet.addRow(['Generated On', formatExportDate(new Date())]);
  summarySheet.addRow(['Records', rows.length]);
  summarySheet.addRow(['Filters', filterLines.length ? filterLines.join(' | ') : 'None']);
  totals.forEach((t, i) => {
    if (t !== null) {
      const r = summarySheet.addRow([`Total ${columns[i].header}`, t]);
      r.getCell(2).numFmt = '#,##0.00';
    }
  });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  await workbook.xlsx.write(res);
  res.end();
}

function writeCsv(res, { columns, rows, fileName }) {
  const escapeCsv = (value, col) => {
    let str = value === undefined || value === null ? '' : String(value);
    // Prevent spreadsheet formula injection from user-entered text
    if (col && !col.type && /^[=+\-@\t\r]/.test(str)) str = `'${str}`;
    return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };

  const lines = [columns.map(c => escapeCsv(c.header)).join(',')];
  rows.forEach((row, idx) => {
    lines.push(columns.map(col => {
      const value = rawCellValue(col, row, idx);
      if (col.type === 'date') return escapeCsv(formatExportDate(value));
      if (col.type === 'number') return roundTo(Number(value || 0)).toFixed(2);
      return escapeCsv(value, col);
    }).join(','));
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  // BOM so Excel opens UTF-8 correctly
  res.send('\uFEFF' + lines.join('\r\n'));
}

function writePdf(res, { title, columns, rows, filterLines, fileName }) {
  const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape', bufferPages: true });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  doc.pipe(res);

  const margin = 30;
  const pad = 3;
  const fontSize = 8;
  const usableWidth = doc.page.width - margin * 2;
  const totalWeight = columns.reduce((s, c) => s + c.width, 0);
  const widths = columns.map(c => (c.width / totalWeight) * usableWidth);
  const bottomLimit = () => doc.page.height - margin - 15;

  doc.font('Helvetica-Bold').fontSize(14).text(title, margin, margin, { width: usableWidth, align: 'center' });
  doc.font('Helvetica').fontSize(8).fillColor('#555555');
  doc.text(`Generated on ${formatExportDate(new Date())}  |  ${rows.length} record(s)`, { width: usableWidth, align: 'center' });
  if (filterLines.length) {
    doc.text(`Filters: ${filterLines.join('  |  ')}`, { width: usableWidth, align: 'center' });
  }
  doc.fillColor('#000000');

  let y = doc.y + 10;

  const measureRow = (texts, font) => {
    doc.font(font).fontSize(fontSize);
    const heights = texts.map((t, i) => doc.heightOfString(t || ' ', { width: widths[i] - pad * 2 }));
    return Math.max(...heights) + pad * 2;
  };

  const drawRow = (texts, { font = 'Helvetica', fill = null } = {}) => {
    const height = measureRow(texts, font);
    let x = margin;
    texts.forEach((text, i) => {
      if (fill) {
        doc.rect(x, y, widths[i], height).fillAndStroke(fill, '#999999');
      } else {
        doc.rect(x, y, widths[i], height).strokeColor('#999999').stroke();
      }
      doc.fillColor('#000000').font(font).fontSize(fontSize).text(text, x + pad, y + pad, {
        width: widths[i] - pad * 2,
        align: columns[i].type === 'number' ? 'right' : 'left'
      });
      x += widths[i];
    });
    y += height;
  };

  const headerTexts = columns.map(c => c.header);
  const drawHeader = () => drawRow(headerTexts, { font: 'Helvetica-Bold', fill: '#E9ECEF' });

  const ensureSpace = (texts, font) => {
    if (y + measureRow(texts, font) > bottomLimit()) {
      doc.addPage();
      y = margin;
      drawHeader();
    }
  };

  drawHeader();

  if (!rows.length) {
    doc.font('Helvetica').fontSize(10).text('No records found for the selected filters.', margin, y + 10, { width: usableWidth, align: 'center' });
  }

  rows.forEach((row, idx) => {
    const texts = columns.map(col => textCellValue(col, row, idx));
    ensureSpace(texts, 'Helvetica');
    drawRow(texts);
  });

  const totals = columnTotals(columns, rows);
  if (rows.length && totals.some(t => t !== null)) {
    // Put the label in the first text column so it doesn't wrap inside a narrow "#" column
    const labelIndex = Math.max(0, columns.findIndex(c => c.type !== 'index' && !c.total));
    const texts = totals.map((t, i) => (t !== null ? formatMoney(t) : (i === labelIndex ? 'Total' : '')));
    ensureSpace(texts, 'Helvetica-Bold');
    drawRow(texts, { font: 'Helvetica-Bold', fill: '#F8F9FA' });
  }

  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const originalBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(7).fillColor('#777777').text(
      `Page ${i + 1} of ${range.count}`,
      margin,
      doc.page.height - margin + 5,
      { width: usableWidth, align: 'right', lineBreak: false }
    );
    doc.page.margins.bottom = originalBottom;
  }

  doc.end();
}

module.exports = {
  istDateParts,
  formatExportDate,
  formatMoney,
  writeExcel,
  writeCsv,
  writePdf
};
