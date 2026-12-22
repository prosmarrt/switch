import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { Project, DeviceDetection, SmartProtocol, SwitchHardwareType } from '../types';
import { calculateDeviceSummaries, calculateRoomBreakdown, calculateZigbeeMeshStatus, calculateFloorBreakdown } from '../utils/calculator';
import { buildInstallationPlan } from '../utils/installationPlan';
import { SMART_PROTOCOLS, SWITCH_HARDWARE_TYPES, getProductSkuDetails } from './smartHardwareConfig';
import { describeCountSource } from '../utils/countSource';
import { clientNameOf, contactDetailsOf, getUnitTypeLabel, preparedByOf } from '../utils/projectIdentity';

/** A colour stop of a radial signal cloud, in PDF's 0-255 space with its own opacity. */
interface CloudStop {
  offset: number;
  rgb: [number, number, number];
  alpha: number;
}

function sampleCloud(stops: CloudStop[], t: number): { rgb: [number, number, number]; alpha: number } {
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a.offset && t <= b.offset) {
      const span = b.offset - a.offset || 1;
      const k = (t - a.offset) / span;
      return {
        rgb: [
          Math.round(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * k),
          Math.round(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * k),
          Math.round(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * k),
        ],
        alpha: a.alpha + (b.alpha - a.alpha) * k,
      };
    }
  }
  const last = stops[stops.length - 1];
  return { rgb: last.rgb, alpha: last.alpha };
}

/**
 * Draws the same signal cloud the Drawing Viewer shows over the plan: concentric translucent
 * ellipses from the rim inwards, so the PDF carries the heat map instead of the bare upload.
 * The page's own x/y percentages decide where it sits and how far it reaches.
 */
function drawSignalCloud(
  doc: jsPDF,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  stops: CloudStop[],
  intensity: number
): void {
  const steps = 60;
  for (let step = steps; step >= 1; step--) {
    const t = step / steps;
    const sample = sampleCloud(stops, t);
    const alpha = Math.min(0.9, sample.alpha * intensity);
    if (alpha <= 0.004) continue;
    (doc as any).setGState(new (doc as any).GState({ opacity: alpha }));
    doc.setFillColor(sample.rgb[0], sample.rgb[1], sample.rgb[2]);
    doc.ellipse(cx, cy, Math.max(0.2, rx * t), Math.max(0.2, ry * t), 'F');
  }
  (doc as any).setGState(new (doc as any).GState({ opacity: 1 }));
}

const GATEWAY_CLOUD: CloudStop[][] = [
  // weak to the edge, good to 80%, strong inside half the reach: the viewer's three nested clouds
  [
    { offset: 0, rgb: [249, 115, 22], alpha: 0.5 },
    { offset: 0.7, rgb: [249, 115, 22], alpha: 0.3 },
    { offset: 1, rgb: [249, 115, 22], alpha: 0 },
  ],
  [
    { offset: 0, rgb: [234, 179, 8], alpha: 0.55 },
    { offset: 0.7, rgb: [234, 179, 8], alpha: 0.4 },
    { offset: 1, rgb: [234, 179, 8], alpha: 0 },
  ],
  [
    { offset: 0, rgb: [34, 197, 94], alpha: 0.6 },
    { offset: 0.7, rgb: [34, 197, 94], alpha: 0.45 },
    { offset: 1, rgb: [34, 197, 94], alpha: 0 },
  ],
];

const REPEATER_CLOUD: CloudStop[] = [
  { offset: 0, rgb: [6, 182, 212], alpha: 0.45 },
  { offset: 0.6, rgb: [56, 189, 248], alpha: 0.3 },
  { offset: 1, rgb: [56, 189, 248], alpha: 0 },
];

export async function exportProjectToPdfReport(project: Project): Promise<void> {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const activeProtocol: SmartProtocol = project.defaultProtocol || 'zigbee';
  const activeHardware: SwitchHardwareType = project.defaultSwitchHardwareType || 'touch_push';

  const summary = calculateDeviceSummaries(project.detections);
  const roomRows = calculateRoomBreakdown(project.detections);
  const zigbeeStatus = calculateZigbeeMeshStatus(project.detections, project.zigbeeConfig, project.drawings);
  // The installation plan is the one place a gateway / access point / bus count comes from, so the
  // summary table, the section further down and the screen all print the same number.
  const plan = buildInstallationPlan(project.detections, {
    protocol: activeProtocol,
    hardware: activeHardware,
    drawings: project.drawings,
    config: project.zigbeeConfig,
    floors: project.floors?.map(f => ({ id: f.id, name: f.name })),
  });

  /**
   * How trustworthy a gang row is, taken from the review state of the devices behind it.
   * "Confirmed" is only printed when every unit of that row was actually approved.
   */
  const reviewLabel = (predicate: (device: any) => boolean): string => {
    const matching = project.detections.filter(predicate);
    if (matching.length === 0) return '—';
    // A local estimate is never a confirmed figure, however the row is counted.
    if (matching.some(device => device.source === 'local')) return 'Approximate (local)';
    const pending = matching.filter(
      device => device.needsReview || device.status !== 'approved'
    ).length;
    return pending === 0 ? 'Confirmed' : `${pending} to review`;
  };

  const localDetectionCount = project.detections.filter(d => d.source === 'local').length;
  const countSource = describeCountSource(project.drawings);


  const floorRows = calculateFloorBreakdown(
    project.floors,
    project.detections,
    project.drawings,
    project.zigbeeConfig.hubs
  );

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 14;

  // Header Banner - ProSmart Egypt
  doc.setFillColor(15, 23, 42); // #0f172a
  doc.rect(0, 0, pageWidth, 32, 'F');

  // Accent Line
  doc.setFillColor(2, 132, 199); // #0284c7
  doc.rect(0, 32, pageWidth, 2.5, 'F');

  // ProSmart Logo & Brand Title
  doc.setTextColor(248, 250, 252);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(17);
  doc.text('PROSMART EGYPT', margin, 14);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(56, 189, 248);
  doc.text(`CONSOLIDATED MULTI-FLOOR REPORT · ALL STORIES (${floorRows.length} LEVEL${floorRows.length > 1 ? 'S' : ''})`, margin, 21);

  doc.setFontSize(7.5);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(148, 163, 184);
  const dateStr = new Date().toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
  doc.text(`Generated: ${dateStr} · Project ID: ${project.id.slice(0, 12)}`, pageWidth - margin, 21, { align: 'right' });

  // Project Information Box. The client block is read from the project at the moment of export, so
  // renaming the project or filling in a client field shows up in the next report with no other step.
  let yPos = 40;
  const clientName = clientNameOf(project);
  const siteAddress = (project.location || '').trim();
  const contactLine = contactDetailsOf(project);
  const preparedBy = preparedByOf(project);
  doc.setFillColor(241, 245, 249);
  doc.roundedRect(margin, yPos, pageWidth - margin * 2, 36, 2, 2, 'F');
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(margin, yPos, pageWidth - margin * 2, 36, 2, 2, 'S');

  doc.setTextColor(15, 23, 42);
  doc.setFontSize(10.5);
  doc.setFont('helvetica', 'bold');
  doc.text(`Project: ${project.name}`, margin + 5, yPos + 6.5);

  // The same four fields, in the same order and with the same wording as the WiFi planner's report.
  doc.setFontSize(6.5);
  doc.setTextColor(100, 116, 139);
  doc.text('CLIENT FULL NAME', margin + 5, yPos + 12.5);
  doc.text('PROJECT SITE / ADDRESS', margin + 94, yPos + 12.5);
  doc.text('PREPARED BY', margin + 5, yPos + 19.5);
  doc.text('CONTACT DETAILS', margin + 94, yPos + 19.5);

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text(clientName || 'Not stated', margin + 5, yPos + 16.5);
  doc.text(siteAddress || 'Not stated', margin + 94, yPos + 16.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text(preparedBy || 'Not stated', margin + 5, yPos + 23.5);
  doc.text(contactLine || 'Not stated', margin + 94, yPos + 23.5);

  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text(`Unit type: ${getUnitTypeLabel(project.unitType)} · Protocol: ${SMART_PROTOCOLS[activeProtocol].name}`, margin + 5, yPos + 30);
  const floorNames = floorRows.map(f => f.floorName).join(', ');
  doc.text(`Floors: ${floorRows.length} (${floorNames.length > 30 ? floorNames.slice(0, 30) + '...' : floorNames})`, margin + 94, yPos + 30);

  yPos += 41;

  // Where the numbers came from, before any figure is shown. jsPDF's built-in fonts carry no
  // Arabic glyphs, so this block is English here and Arabic on screen and in the printed report.
  doc.setFillColor(countSource.exact ? 236 : 254, countSource.exact ? 253 : 243, countSource.exact ? 245 : 199);
  doc.setDrawColor(countSource.exact ? 16 : 217, countSource.exact ? 185 : 119, countSource.exact ? 129 : 6);
  doc.roundedRect(margin, yPos, pageWidth - margin * 2, 13, 2, 2, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(countSource.exact ? 6 : 146, countSource.exact ? 95 : 64, countSource.exact ? 70 : 14);
  doc.text(countSource.exact ? 'CONFIRMED FIGURES' : 'ESTIMATED FIGURES - NOT CONFIRMED', margin + 4, yPos + 5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(51, 65, 85);
  doc.text(
    countSource.detail.length > 0
      ? 'Source: ' + countSource.detail.map(d => `${d.count} x ${d.en}`).join(' · ')
      : countSource.en,
    margin + 4,
    yPos + 10,
    { maxWidth: pageWidth - margin * 2 - 8 }
  );
  yPos += 17;

  // Section 1: Executive Consolidated Device Quantity Summary
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text('1. Consolidated Device Quantity Summary (All Floors)', margin, yPos);
  yPos += 3.5;

  const infraUnits = plan.architecture === 'wifi' ? plan.totals.accessPoints : plan.totals.gateways;

  // A gateway read from the drawing is the coordinator: report what was found rather than
  // asking for one that is already on the plan.
  const gatewaysFoundOnPlan = zigbeeStatus.detectedGatewayCount;
  const coordinatorsInUse = zigbeeStatus.coordinatorCount;
  const infraUnitsLabel =
    gatewaysFoundOnPlan > 0
      ? `${gatewaysFoundOnPlan} found on the plan${
          infraUnits > coordinatorsInUse ? ` · ${infraUnits - coordinatorsInUse} more to add` : ''
        }`
      : `${infraUnits} recommended`;

  // Only the gang sizes and device types the plan actually counts are listed. Making a client read
  // four switch rows to find the one with a quantity is what made the summary read like a catalogue.
  const gangRows = [
    { gang: 1, units: summary.lighting.oneGang.units, gangs: summary.lighting.oneGang.gangs },
    { gang: 2, units: summary.lighting.twoGang.units, gangs: summary.lighting.twoGang.gangs },
    { gang: 3, units: summary.lighting.threeGang.units, gangs: summary.lighting.threeGang.gangs },
    { gang: 4, units: summary.lighting.fourGang.units, gangs: summary.lighting.fourGang.gangs },
  ];
  const lightPointCount = summary.lightPoints.socketUnits + summary.lightPoints.floorSocketUnits;

  const summaryBody: string[][] = gangRows
    .filter(row => row.units > 0)
    .map(row => [
      `${row.gang}-Gang Switch (${SWITCH_HARDWARE_TYPES[activeHardware].shortName})`,
      `${row.units} units`,
      `${row.gangs} gangs (${row.gang}\u00d7${row.gang})`,
      reviewLabel(d => d.category === 'light_switch' && d.gangCount === row.gang),
    ]);

  if (summaryBody.length === 0) {
    summaryBody.push([
      `Lighting Switches (${SWITCH_HARDWARE_TYPES[activeHardware].shortName})`,
      '0 units',
      'Nothing counted yet',
      '\u2014',
    ]);
  }

  summaryBody.push([
    'TOTAL LIGHTING SWITCHES',
    `${summary.lighting.totalUnits} switches`,
    `${summary.lighting.totalGangs} lighting gangs`,
    summary.totals.totalUnreviewed + summary.totals.totalFlagged > 0
      ? `${summary.totals.totalUnreviewed + summary.totals.totalFlagged} device(s) still to review`
      : 'All devices reviewed',
  ]);

  if (summary.dimmers.totalUnits > 0) {
    summaryBody.push([
      'Dimmer Switches',
      `${summary.dimmers.totalUnits} units`,
      `${summary.dimmers.doubleUnits} of them double`,
      reviewLabel(d => d.category === 'dimmer' || d.category === 'double_dimmer'),
    ]);
  }

  if (lightPointCount > 0) {
    summaryBody.push([
      'Light Sockets (load points, not devices)',
      `${lightPointCount} points`,
      `${summary.lightPoints.socketUnits} socket, ${summary.lightPoints.floorSocketUnits} floor socket`,
      'Load only',
    ]);
  }

  if (summary.shutters.totalUnits > 0) {
    summaryBody.push([
      'Motorized Shutter Switches',
      `${summary.shutters.totalUnits} units`,
      `${summary.shutters.totalUnits} shutter channels`,
      reviewLabel(d => d.category === 'shutter_switch'),
    ]);
  }

  if (summary.acControls.totalUnits > 0) {
    summaryBody.push([
      'AC Control Units',
      `${summary.acControls.totalUnits} units`,
      `${summary.acControls.totalUnits} controlled AC units`,
      reviewLabel(d => d.category === 'ac_control'),
    ]);
  }

  if (summary.sensors.totalUnits > 0) {
    summaryBody.push([
      'Sensors (presence / motion / water / gas)',
      `${summary.sensors.totalUnits} units`,
      `${summary.sensors.presence} presence, ${summary.sensors.motion} motion, ` +
        `${summary.sensors.water} water, ${summary.sensors.gas} gas — no gang`,
      reviewLabel(d =>
        d.category === 'presence_sensor' ||
        d.category === 'motion_sensor' ||
        d.category === 'water_sensor' ||
        d.category === 'gas_sensor'
      ),
    ]);
  }

  if (summary.repeaters.totalUnits > 0) {
    summaryBody.push([
      'Range Extenders / Repeaters',
      `${summary.repeaters.totalUnits} units`,
      'Mesh only, no load switched',
      reviewLabel(d => d.category === 'repeater'),
    ]);
  }

  summaryBody.push([
    `${SMART_PROTOCOLS[activeProtocol].shortName} Gateways / Infra`,
    infraUnitsLabel,
    `${summary.totals.totalPhysicalDevices} smart nodes`,
    gatewaysFoundOnPlan > 0 ? 'Found on plan' : 'Network Sizing',
  ]);

  if (summary.unclassified.totalUnits > 0) {
    summaryBody.push([
      'Unclassified / In Review',
      `${summary.unclassified.totalUnits} units`,
      'Pending classification',
      'Action Required',
    ]);
  }

  autoTable(doc, {
    startY: yPos,
    head: [['Device Category', 'Consolidated Physical Units', 'Total Gangs / Channels', 'Verification Status']],
    body: summaryBody,
    theme: 'grid',
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 8.5,
    },
    bodyStyles: {
      fontSize: 8,
      textColor: [30, 41, 59],
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    margin: { left: margin, right: margin },
  });

  yPos = (doc as any).lastAutoTable.finalY + 8;

  // Section 2: Multi-Story Building Floor-by-Floor Consolidated Table
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text('2. Multi-Story Building Floor-by-Floor Consolidated Table', margin, yPos);
  yPos += 3.5;

  const floorTableBody = floorRows.map(row => [
    `${row.level >= 0 ? `L${row.level}` : `B${Math.abs(row.level)}`} - ${row.floorName}`,
    row.drawingNames && row.drawingNames.length > 0
      ? row.drawingNames.join(', ')
      : 'no drawing assigned',
    row.oneGang || '—',
    row.twoGang || '—',
    row.threeGang || '—',
    row.fourGang || '—',
    `${row.totalLightSwitches}`,
    `${row.totalLightingGangs}G`,
    row.shutters || '—',
    row.acControls || '—',
    `${row.totalDevices}`,
  ]);

  // Grand total row
  floorTableBody.push([
    'CONSOLIDATED TOTAL (ALL FLOORS)',
    `${floorRows.reduce((a, r) => a + (r.drawingNames?.length ?? r.drawingCount), 0)} drawing(s)`,
    `${floorRows.reduce((a, r) => a + r.oneGang, 0)}`,
    `${floorRows.reduce((a, r) => a + r.twoGang, 0)}`,
    `${floorRows.reduce((a, r) => a + r.threeGang, 0)}`,
    `${floorRows.reduce((a, r) => a + r.fourGang, 0)}`,
    `${floorRows.reduce((a, r) => a + r.totalLightSwitches, 0)}`,
    `${floorRows.reduce((a, r) => a + r.totalLightingGangs, 0)}G`,
    `${floorRows.reduce((a, r) => a + r.shutters, 0)}`,
    `${floorRows.reduce((a, r) => a + r.acControls, 0)}`,
    `${floorRows.reduce((a, r) => a + r.totalDevices, 0)}`,
  ]);

  autoTable(doc, {
    startY: yPos,
    head: [['Story / Floor', 'Dwg', '1G', '2G', '3G', '4G', 'Switches', 'Gangs', 'Shutters', 'AC', 'Total Dev']],
    body: floorTableBody,
    theme: 'grid',
    headStyles: {
      fillColor: [2, 132, 199], // #0284c7 ProSmart blue
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 8,
    },
    bodyStyles: {
      fontSize: 7.5,
      textColor: [30, 41, 59],
    },
    margin: { left: margin, right: margin },
  });

  yPos = (doc as any).lastAutoTable.finalY + 8;

  if (localDetectionCount > 0) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(180, 83, 9);
    const warningLines = doc.splitTextToSize(
      `WARNING: ${localDetectionCount} of these ${project.detections.length} device(s) come from the approximate ` +
        `local counter (offline estimate), not from a read of the drawing. They are marked ` +
        `"Approximate (local)" and must be confirmed before this report is quoted.`,
      pageWidth - margin * 2
    );
    doc.text(warningLines, margin, yPos);
    yPos += warningLines.length * 4 + 4;
    doc.setTextColor(15, 23, 42);
  }

  // Check page overflow before Section 3
  if (yPos > pageHeight - 65) {
    doc.addPage();
    yPos = 18;
  }

  // Section 3: Commercial Bill of Materials (BOM) & SKU List
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text('3. Consolidated Bill of Materials (BOM) & Hardware Specifications', margin, yPos);
  yPos += 3.5;

  const sku1G = getProductSkuDetails(activeProtocol, activeHardware, 'light_switch', 1);
  const sku2G = getProductSkuDetails(activeProtocol, activeHardware, 'light_switch', 2);
  const sku3G = getProductSkuDetails(activeProtocol, activeHardware, 'light_switch', 3);
  const sku4G = getProductSkuDetails(activeProtocol, activeHardware, 'light_switch', 4);
  const skuSht = getProductSkuDetails(activeProtocol, activeHardware, 'shutter_switch', 1);
  const skuAc = getProductSkuDetails(activeProtocol, activeHardware, 'ac_control', 1);

  // A line is quoted only when the plan counts something on it. Printing a 1-gang row, a dimmer row
  // and a shutter row at zero is what packed the page with products the client will not install.
  const skuDimmer = getProductSkuDetails(activeProtocol, activeHardware, 'dimmer', 1);
  const bomLine = (sku: ReturnType<typeof getProductSkuDetails>, qty: number) => ({
    cells: [sku.sku, sku.title, sku.techStandard, `${qty}`, sku.unit] as (string | number)[],
    qty,
  });

  // The counted switches and modules: the products the client actually installs, so they print bold.
  const bomDeviceLines = [
    bomLine(sku1G, summary.lighting.oneGang.units),
    bomLine(sku2G, summary.lighting.twoGang.units),
    bomLine(sku3G, summary.lighting.threeGang.units),
    bomLine(sku4G, summary.lighting.fourGang.units),
    bomLine(skuDimmer, summary.dimmers.totalUnits),
    bomLine(skuSht, summary.shutters.totalUnits),
    bomLine(skuAc, summary.acControls.totalUnits),
  ].filter(line => line.qty > 0);

  // Infrastructure: a repeater is a product of its own, and a wired gateway and a wireless one are
  // two different parts. Units the coverage maths adds on top of what he placed follow the uplink he
  // chose; a gateway read from the drawing is the wired Ethernet symbol.
  const infraTotal = Math.max(infraUnits, gatewaysFoundOnPlan);
  const wirelessUnits = Math.min(plan.totals.coordinatorsWireless, infraTotal);
  const wiredUnits = Math.max(0, infraTotal - wirelessUnits);
  const bomInfraLines: ReturnType<typeof bomLine>[] = [];
  if (summary.repeaters.totalUnits > 0) {
    bomInfraLines.push(
      bomLine(getProductSkuDetails(activeProtocol, activeHardware, 'repeater', 1), summary.repeaters.totalUnits)
    );
  }
  for (const line of [
    { connection: 'wired' as const, qty: wiredUnits },
    { connection: 'wireless' as const, qty: wirelessUnits },
  ]) {
    if (line.qty <= 0) continue;
    bomInfraLines.push(
      bomLine(getProductSkuDetails(activeProtocol, activeHardware, 'gateway', 1, line.connection), line.qty)
    );
  }

  const bomRows = [...bomDeviceLines, ...bomInfraLines].map(line => line.cells);
  const boldBomRows = new Set(bomDeviceLines.map((_, index) => index));

  // Nothing counted yet: one honest line beats a table with a header and no rows under it.
  if (bomRows.length === 0) {
    bomRows.push([
      '\u2014',
      'Nothing counted on this plan yet, so there is nothing to quote',
      '\u2014',
      '0',
      '\u2014',
    ]);
  }

  if (localDetectionCount > 0) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(180, 83, 9);
    const bomWarning = doc.splitTextToSize(
      `This bill of materials includes quantities from the approximate local counter ` +
        `(${localDetectionCount} device(s)). Do not order against it until those items are confirmed.`,
      pageWidth - margin * 2
    );
    doc.text(bomWarning, margin, yPos);
    yPos += bomWarning.length * 4 + 2;
    doc.setTextColor(15, 23, 42);
  }

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text('Only what this plan counts is quoted. Lines for products with a zero quantity are left out.', margin, yPos);
  yPos += 4.5;

  autoTable(doc, {
    startY: yPos,
    head: [['Item Code', 'Description', 'Tech Standard', 'Consolidated Qty', 'Unit']],
    body: bomRows,
    didParseCell: data => {
      // The counted switch and module lines carry the weight; the infrastructure lines stay light.
      if (data.section === 'body' && boldBomRows.has(data.row.index)) {
        data.cell.styles.fontStyle = 'bold';
      }
    },
    theme: 'grid',
    headStyles: {
      fillColor: [30, 41, 59],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 8,
    },
    bodyStyles: {
      fontSize: 7.5,
      textColor: [30, 41, 59],
    },
    margin: { left: margin, right: margin },
  });

  yPos = (doc as any).lastAutoTable.finalY + 8;

  // Check page overflow before Section 4
  if (yPos > pageHeight - 65) {
    doc.addPage();
    yPos = 18;
  }

  // Section 4: Network & RF Infrastructure Engineering
  const protoHeader = activeProtocol === 'wifi'
    ? '4. Wi-Fi (Direct IP) High-Density Access Point & LAN Infrastructure'
    : activeProtocol === 'thread'
    ? '4. Thread IPv6 Mesh & Multi-Floor Border Router Infrastructure'
    : activeProtocol === 'matter'
    ? '4. Matter Standard & Multi-Admin Commissioning Infrastructure'
    : '4. Zigbee 3.0 RF Mesh & Multi-Floor Gateway Infrastructure';

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text(protoHeader, margin, yPos);
  yPos += 3.5;

  const infraLabel = activeProtocol === 'wifi'
    ? gatewaysFoundOnPlan > 0 ? 'Access Points Found on the Plan' : 'Recommended Access Points'
    : activeProtocol === 'thread'
    ? gatewaysFoundOnPlan > 0 ? 'Border Routers Found on the Plan' : 'Recommended Thread Border Routers'
    : activeProtocol === 'matter'
    ? gatewaysFoundOnPlan > 0 ? 'Matter Controllers Found on the Plan' : 'Recommended Matter Controllers'
    : gatewaysFoundOnPlan > 0 ? 'Zigbee Gateways Found on the Plan' : 'Recommended Zigbee Gateways';

  const infraRec = activeProtocol === 'wifi'
    ? 'Enterprise Dual-Band Wi-Fi 6 AP (PoE Powered, 35 smart clients/AP recommended)'
    : activeProtocol === 'thread'
    ? 'Thread Border Router with Ethernet backhaul (1 per story level)'
    : activeProtocol === 'matter'
    ? 'Matter Controller with Thread Radio & Local Commissioning Engine'
    : 'ProSmart Zigbee 3.0 Ethernet Gateway (1 per floor/cluster recommended)';

  autoTable(doc, {
    startY: yPos,
    head: [['Network Parameter', 'Configured Value', 'Multi-Floor Engineering Recommendation']],
    body: [
      [
        infraLabel,
        gatewaysFoundOnPlan > 0
          ? `${gatewaysFoundOnPlan} on the plan${infraUnits > coordinatorsInUse ? `, ${infraUnits - coordinatorsInUse} more to add` : ''}`
          : `${infraUnits} unit(s) across building`,
        infraRec,
      ],
      [
        'Coordinators in Use',
        `${coordinatorsInUse} (${zigbeeStatus.placedHubCount} placed by hand, ${gatewaysFoundOnPlan} from the drawing) · ` +
          `${plan.totals.coordinatorsWired} wired, ${plan.totals.coordinatorsWireless} wireless uplink`,
        coordinatorsInUse >= infraUnits
          ? 'Sufficient capacity'
          : 'Place additional gateway / AP on upper/lower floors',
      ],
      ['RF Coverage Radius', `${project.zigbeeConfig.indoorRadiusMeters} meters`, `Effective attenuated reach: ${zigbeeStatus.effectiveRadiusMeters}m (${project.zigbeeConfig.wallType})`],
      [
        'Drawing Scale Used',
        `${project.zigbeeConfig.drawingScaleWidthMeters || 25} m across the sheet`,
        'Distances are read from this scale and the page proportions. Set the real width in the planner before quoting coverage.',
      ],
      ['RF Signal Health & Coverage', `${zigbeeStatus.coveragePercentage}% devices covered`, `${zigbeeStatus.inRangeCount} nodes reachable, ${zigbeeStatus.deadZoneCount} dead-zone warnings`],
      [
        'Mains-Powered Mesh Nodes',
        `${project.detections.filter(
          d =>
            d.isZigbeeRouter &&
            (d.category === 'light_switch' ||
              d.category === 'shutter_switch' ||
              d.category === 'ac_control')
        ).length} switch(es) + ${summary.repeaters.totalUnits} repeater(s)`,
        activeProtocol === 'wifi' ? 'Direct Wi-Fi client connection to designated AP SSID' : 'Line-powered nodes act as active repeaters for whole-building reliability'],
    ],
    theme: 'grid',
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 8,
    },
    bodyStyles: {
      fontSize: 7.5,
      textColor: [30, 41, 59],
    },
    margin: { left: margin, right: margin },
  });

  yPos = (doc as any).lastAutoTable.finalY + 6;

  // The one line that answers "is the plan covered?" without reading the table above: how many
  // devices are in reach, how many are dead zones, and how the mesh chains out from the gateway.
  const coverageSummary =
    zigbeeStatus.totalDevices === 0
      ? 'Coverage: no placed devices on this project yet, so there is nothing to cover.'
      : zigbeeStatus.deadZoneCount === 0
      ? `Coverage: all ${zigbeeStatus.totalDevices} placed device(s) in reach (100%) · no dead zones` +
        (zigbeeStatus.awaitingCoordinatorCount > 0
          ? ` · ${zigbeeStatus.awaitingCoordinatorCount} on a sheet with no gateway yet`
          : '') +
        ` · mesh ${zigbeeStatus.meshStats.depth} hop(s) deep: ${zigbeeStatus.meshStats.directToHub} direct to the gateway, ` +
        `${zigbeeStatus.meshStats.viaSwitch} through a switch, ${zigbeeStatus.meshStats.viaRepeater} through a repeater.`
      : `Coverage: ${zigbeeStatus.inRangeCount} of ${zigbeeStatus.totalDevices} placed device(s) in reach ` +
        `(${zigbeeStatus.coveragePercentage}%) · ${zigbeeStatus.deadZoneCount} dead zone(s)` +
        (zigbeeStatus.awaitingCoordinatorCount > 0
          ? ` · ${zigbeeStatus.awaitingCoordinatorCount} on a sheet with no gateway yet`
          : '') +
        ` · mesh ${zigbeeStatus.meshStats.depth} hop(s) deep: ${zigbeeStatus.meshStats.directToHub} direct to the gateway, ` +
        `${zigbeeStatus.meshStats.viaSwitch} through a switch, ${zigbeeStatus.meshStats.viaRepeater} through a repeater.`;

  doc.setFillColor(zigbeeStatus.deadZoneCount > 0 ? 254 : 236, zigbeeStatus.deadZoneCount > 0 ? 243 : 253, zigbeeStatus.deadZoneCount > 0 ? 199 : 245);
  doc.setDrawColor(zigbeeStatus.deadZoneCount > 0 ? 217 : 16, zigbeeStatus.deadZoneCount > 0 ? 119 : 185, zigbeeStatus.deadZoneCount > 0 ? 6 : 129);
  const summaryLines = doc.splitTextToSize(coverageSummary, pageWidth - margin * 2 - 8);
  doc.roundedRect(margin, yPos, pageWidth - margin * 2, summaryLines.length * 4 + 6, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(zigbeeStatus.deadZoneCount > 0 ? 146 : 6, zigbeeStatus.deadZoneCount > 0 ? 64 : 95, zigbeeStatus.deadZoneCount > 0 ? 14 : 70);
  doc.text(summaryLines, margin + 4, yPos + 4.5);
  yPos += summaryLines.length * 4 + 9;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.5);
  doc.setTextColor(100, 116, 139);
  doc.text(
    'Coverage is the model\u2019s own estimate from the drawing scale, the indoor reach and the wall factor; it is not a site survey.',
    margin,
    yPos
  );
  yPos += 9;

  if (yPos > pageHeight - 55) {
    doc.addPage();
    yPos = 18;
  }

  // Section 5: Room-by-Room Breakdown (All Floors)
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text('5. Room-by-Room Consolidated Device Allocation', margin, yPos);
  yPos += 3.5;

  const roomTableBody = roomRows.map(r => [
    r.room,
    r.oneGang > 0 ? `${r.oneGang}` : '-',
    r.twoGang > 0 ? `${r.twoGang}` : '-',
    r.threeGang > 0 ? `${r.threeGang}` : '-',
    r.fourGang > 0 ? `${r.fourGang}` : '-',
    r.shutters > 0 ? `${r.shutters}` : '-',
    r.acControls > 0 ? `${r.acControls}` : '-',
    `${r.totalDevices}`,
    `${r.totalLightingGangs}G`,
  ]);

  autoTable(doc, {
    startY: yPos,
    head: [['Room Name', '1-G', '2-G', '3-G', '4-G', 'Shutters', 'AC Ctrl', 'Total Units', 'Total Gangs']],
    body: roomTableBody,
    theme: 'grid',
    headStyles: {
      fillColor: [2, 132, 199],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 7.5,
      halign: 'center',
    },
    bodyStyles: {
      fontSize: 7.5,
      textColor: [30, 41, 59],
      halign: 'center',
    },
    columnStyles: {
      0: { halign: 'left', fontStyle: 'bold' },
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    margin: { left: margin, right: margin },
  });

  // Section 6: Installation plan — what to install, per room, with the arithmetic shown


  yPos = (doc as any).lastAutoTable.finalY + 10;
  if (yPos > pageHeight - 60) {
    doc.addPage();
    yPos = 18;
  }
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text(
    `6. Installation Plan — ${
      plan.architecture === 'knx_panel'
        ? 'KNX-style panel (keys, actuators, bus)'
        : plan.architecture === 'wifi'
        ? 'Wi-Fi modules and access points'
        : 'Wireless modules'
    }`,
    margin,
    yPos
  );
  yPos += 4;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(71, 85, 105);
  doc.text(
    `${plan.totals.units} device(s) across ${plan.rooms.length} room(s), ${plan.totals.gangs} gang(s). ` +
      (plan.architecture === 'knx_panel'
        ? `${plan.totals.keypads} keypad(s), ${plan.totals.actuatorChannels} actuator channel(s), ` +
          `${plan.totals.busPowerSupplies} bus power supply(ies), ${plan.totals.busCableMeters} m bus cable.`
        : `${plan.totals.modules} module(s), ${plan.totals.gateways} gateway(s)` +
          (plan.architecture === 'wifi' ? `, ${plan.totals.accessPoints} access point(s)` : '') +
          '.'),
    margin,
    yPos
  );
  yPos += 5;

  autoTable(doc, {
    startY: yPos,
    head: [[
      'Room',
      'Floor',
      'Devices',
      'Gangs',
      'Shutters',
      plan.architecture === 'knx_panel' ? 'Keypads / channels' : 'Modules',
      'Devices in the room (mark @ wall side)',
    ]],
    body: plan.rooms.map(room => [
      room.room,
      room.floor,
      `${room.units}`,
      `${room.gangs}`,
      room.shutters > 0 ? `${room.shutters}` : '-',
      plan.architecture === 'knx_panel' ? `${room.keypads} / ${room.actuatorChannels}` : `${room.modules}`,
      room.devices.map(d => `${d.mark}${d.wallSide !== 'Unassigned' ? ` @${d.wallSide}` : ''}`).join(', '),
    ]),
    theme: 'grid',
    headStyles: { fillColor: [2, 132, 199], textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 7, halign: 'center' },
    bodyStyles: { fontSize: 7, textColor: [30, 41, 59] },
    columnStyles: { 0: { fontStyle: 'bold' }, 6: { fontSize: 6.5 } },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    margin: { left: margin, right: margin },
  });

  yPos = (doc as any).lastAutoTable.finalY + 8;
  if (yPos > pageHeight - 50) {
    doc.addPage();
    yPos = 18;
  }

  autoTable(doc, {
    startY: yPos,
    head: [['Item Code', 'Description', 'Qty', 'Unit', 'How this number is reached']],
    body: plan.boq.map(line => [line.code, line.description, `${line.qty}`, line.unit, line.derivation]),
    theme: 'grid',
    headStyles: { fillColor: [15, 23, 42], textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 7, halign: 'center' },
    bodyStyles: { fontSize: 7, textColor: [30, 41, 59] },
    columnStyles: {
      0: { fontStyle: 'bold', textColor: [3, 105, 161] },
      2: { halign: 'center', fontStyle: 'bold' },
      3: { halign: 'center' },
      4: { fontSize: 6.5, textColor: [71, 85, 105] },
    },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    margin: { left: margin, right: margin },
  });

  // Everything below the last table is drawn by hand, so it needs its own page-space check. Without
  // one the gateway positions and the plan notes land on top of the table's final rows whenever the
  // table happens to end low on the page.
  const positionsToPrint = [...plan.hubPositions, ...plan.accessPoints];
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.5);
  const planNotes = doc.splitTextToSize(plan.notes.join(' '), pageWidth - margin * 2);
  const tailHeight =
    (positionsToPrint.length > 0 ? 18 + positionsToPrint.length * 3.6 : 0) + planNotes.length * 3.2 + 4;

  yPos = (doc as any).lastAutoTable.finalY + 6;
  if (yPos + tailHeight > pageHeight - 12) {
    doc.addPage();
    yPos = 18;
  }

  if (positionsToPrint.length > 0) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(15, 23, 42);
    doc.text(
      plan.architecture === 'wifi' ? 'Access point positions' : 'Gateway / hub positions',
      margin,
      yPos
    );
    yPos += 4;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(71, 85, 105);
    for (const position of positionsToPrint) {
      doc.text(
        `${position.label}: x ${position.x}, y ${position.y} page units \u2014 reach ${position.radiusMeters} m ` +
          `(${position.wallType} x ${position.wallFactor}), expected coverage ${position.coveragePercent}%`,
        margin,
        yPos
      );
      yPos += 3.6;
    }
    doc.setFontSize(6.5);
    doc.text(
      'Positions are chosen by the coverage model from the detected devices and the drawing scale, and are marked on the drawing.',
      margin,
      yPos
    );
    yPos += 5;
  }

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.5);
  doc.setTextColor(100, 116, 139);
  doc.text(planNotes, margin, yPos);

  // Appendix / Annotated Drawings for ALL Floors
  if (project.reportSettings.includeDrawings && project.drawings.length > 0) {
    project.drawings.forEach((drawing, index) => {
      if (!drawing.dataUrl) return;

      doc.addPage();
      doc.setFillColor(15, 23, 42);
      doc.rect(0, 0, pageWidth, 22, 'F');
      
      // Accent line
      doc.setFillColor(2, 132, 199);
      doc.rect(0, 22, pageWidth, 1.5, 'F');

      const floorObj = project.floors?.find(f => f.id === drawing.floorId || f.drawingIds?.includes(drawing.id));
      const floorLabel = floorObj ? `${floorObj.name.toUpperCase()} (LEVEL ${floorObj.level})` : `DRAWING ${index + 1}`;

      doc.setTextColor(255, 255, 255);
      doc.setFontSize(10.5);
      doc.setFont('helvetica', 'bold');
      doc.text(`APPENDIX ${index + 1}: ${floorLabel} · MARKED-UP CAD DRAWING`, margin, 12);

      doc.setFontSize(7.5);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(148, 163, 184);
      doc.text(`File: ${drawing.name} · Format: ${drawing.fileType.toUpperCase()}`, margin, 18);

      // This sheet's own devices, with the mesh verdict already attached to each one.
      const sheetPage = drawing.activePage || 1;
      const floorDetections = zigbeeStatus.evaluatedDetections.filter(
        d => d.drawingId === drawing.id && (d.pageNumber || 1) === sheetPage
      );
      const sheetHubs = zigbeeStatus.effectiveHubs.filter(
        h => h.drawingId === drawing.id && (h.pageNumber || 1) === sheetPage
      );
      const sheetLinks = zigbeeStatus.meshLinks.filter(
        link => link.drawingId === drawing.id && link.pageNumber === sheetPage
      );

      try {
        // Keep the sheet's own proportions: a squashed drawing puts the heat map in the wrong
        // place, because the overlay is read in the same 0..1000 space as the devices.
        const maxWidth = pageWidth - margin * 2;
        const maxHeight = 175;
        const aspect =
          drawing.coordinateAspect ||
          (drawing.imageWidth && drawing.imageHeight && drawing.imageWidth > 0
            ? drawing.imageHeight / drawing.imageWidth
            : 0.65);
        let imgWidth = maxWidth;
        let imgHeight = imgWidth * aspect;
        if (imgHeight > maxHeight) {
          imgHeight = maxHeight;
          imgWidth = maxHeight / aspect;
        }
        const originX = margin + (maxWidth - imgWidth) / 2;
        const originY = 28;
        doc.addImage(drawing.dataUrl, 'PNG', originX, originY, imgWidth, imgHeight);

        const px = (x: number) => originX + (x / 1000) * imgWidth;
        const py = (y: number) => originY + (y / 1000) * imgHeight;
        const radius = zigbeeStatus.normalizedRadius;
        const intensity = Math.max(0.6, project.zigbeeConfig.heatwaveIntensity || 0.8);

        // 1. The heat overlay, over the drawing, exactly where the viewer draws it. It is clipped
        // to the sheet, so a gateway near a wall glows across the plan and not across the page.
        doc.saveGraphicsState();
        doc.rect(originX, originY, imgWidth, imgHeight, null);
        doc.clip();
        doc.discardPath();
        for (const hub of sheetHubs) {
          for (const stops of GATEWAY_CLOUD) {
            const share = stops === GATEWAY_CLOUD[0] ? 1 : stops === GATEWAY_CLOUD[1] ? 0.8 : 0.5;
            drawSignalCloud(
              doc,
              px(hub.x),
              py(hub.y),
              (radius * share / 1000) * imgWidth,
              (radius * share / 1000) * imgHeight,
              stops,
              intensity * 0.55
            );
          }
        }
        for (const repeater of floorDetections.filter(d => d.category === 'repeater' && d.x !== null && d.y !== null)) {
          drawSignalCloud(
            doc,
            px(repeater.x as number),
            py(repeater.y as number),
            (radius * 0.7 / 1000) * imgWidth,
            (radius * 0.7 / 1000) * imgHeight,
            REPEATER_CLOUD,
            intensity * 0.45
          );
        }

        doc.restoreGraphicsState();

        // 2. The mesh links: each device to the node it reads from.
        for (const link of sheetLinks) {
          doc.setDrawColor(link.estimated ? 245 : 14, link.estimated ? 158 : 165, link.estimated ? 11 : 233);
          doc.setLineWidth(link.hop > 1 ? 0.18 : 0.28);
          doc.setLineDashPattern(link.estimated ? [0.8, 0.6] : [], 0);
          doc.line(px(link.x1), py(link.y1), px(link.x2), py(link.y2));
        }
        doc.setLineDashPattern([], 0);

        // 3. The devices, as marks on the sheet, each with the name the panel uses.
        const categoryColour: Record<string, [number, number, number]> = {
          light_switch: [2, 132, 199],
          dimmer: [124, 58, 237],
          double_dimmer: [124, 58, 237],
          shutter_switch: [5, 150, 105],
          ac_control: [217, 119, 6],
          repeater: [13, 148, 136],
          gateway: [147, 51, 234],
          unclassified: [225, 29, 72],
        };
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(3.6);
        for (const device of floorDetections) {
          if (device.x === null || device.y === null) continue;
          const [r, g, b] = categoryColour[device.category] || [100, 116, 139];
          const dead = device.zigbeeSignalLevel === 'unreachable';
          if (dead) {
            doc.setDrawColor(225, 29, 72);
            doc.setLineWidth(0.35);
            doc.circle(px(device.x), py(device.y), 1.7, 'S');
          }
          doc.setFillColor(r, g, b);
          doc.setDrawColor(255, 255, 255);
          doc.setLineWidth(0.25);
          doc.circle(px(device.x), py(device.y), 1.05, 'FD');
          if (device.meshLabel) {
            doc.setTextColor(30, 41, 59);
            doc.text(device.meshLabel, px(device.x) + 1.4, py(device.y) - 1.2);
          }
        }

        // 4. The gateways themselves.
        for (const [hubIndex, hub] of sheetHubs.entries()) {
          doc.setFillColor(126, 34, 206);
          doc.setDrawColor(255, 255, 255);
          doc.setLineWidth(0.35);
          doc.rect(px(hub.x) - 1.8, py(hub.y) - 1.8, 3.6, 3.6, 'FD');
          doc.setTextColor(30, 41, 59);
          doc.setFontSize(4.4);
          doc.text(
            hub.id.startsWith('hub-suggested') ? `GW ${hubIndex + 1} (suggested)` : `GW ${hubIndex + 1}`,
            px(hub.x) + 2.8,
            py(hub.y) - 2.4
          );
        }

        // 5. What the page is showing, in one line each.
        const inReach = floorDetections.filter(d => d.zigbeeSignalLevel !== 'unreachable').length;
        const deadZones = floorDetections.filter(d => d.zigbeeSignalLevel === 'unreachable').length;
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7.5);
        doc.setTextColor(15, 23, 42);
        doc.text(
          `Floor Plan: ${drawing.name} · ${floorDetections.length} device(s) marked on this sheet` +
            (sheetHubs.length > 0 ? ` · ${sheetHubs.length} gateway(s) placed` : ' · no gateway on this sheet'),
          margin,
          210
        );
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.8);
        doc.setTextColor(71, 85, 105);
        const appendixLines = [
          sheetHubs.length > 0
            ? `Heat map: ${project.zigbeeConfig.indoorRadiusMeters} m indoor reach × ${project.zigbeeConfig.wallType.replace(/_/g, ' ')} wall factor = ${zigbeeStatus.effectiveRadiusMeters} m effective · ${inReach} of ${floorDetections.length} in reach, ${deadZones} dead zone(s).`
            : 'No gateway is placed on this sheet, so no heat map is drawn: the coverage model has nothing to radiate from here.',
          `Mesh links (thin blue lines): ${floorDetections.filter(d => d.meshParent?.kind === 'hub').length} device(s) read from a gateway, ` +
            `${floorDetections.filter(d => d.meshParent?.kind === 'switch').length} from a switch, ` +
            `${floorDetections.filter(d => d.meshParent?.kind === 'repeater').length} from a repeater. ` +
            'Amber dashed lines are floor-level estimates across sheets.',
        ];
        let lineY = 215;
        for (const line of appendixLines) {
          for (const wrapped of doc.splitTextToSize(line, pageWidth - margin * 2)) {
            doc.text(wrapped, margin, lineY);
            lineY += 3.4;
          }
        }
      } catch (e) {
        console.warn(`Failed to embed drawing image for ${drawing.name} in PDF:`, e);
      }
    });
  }

  // Footer on all pages
  const totalPages = doc.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFontSize(7.5);
    doc.setTextColor(148, 163, 184);
    doc.text(
      `ProSmart Egypt · Consolidated Multi-Floor BOQ Report · Page ${i} of ${totalPages}`,
      pageWidth / 2,
      pageHeight - 6,
      { align: 'center' }
    );
  }

  // Trigger file download
  const safeProjectName = project.name.replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
  doc.save(`${safeProjectName}_consolidated_all_floors_boq_report.pdf`);
}
