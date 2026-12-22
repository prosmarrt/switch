/**
 * Exports the confirmed marks as a DXF he can correct in AutoCAD and hand back.
 *
 * The round trip is the point: this file is the AI's proposal on top of his own drawing, at the
 * drawing's own coordinates, so it lands in the right place when he opens it beside the sheet.
 * He adds what was missed, deletes what is wrong, saves, and uploads the same file back — the DXF
 * path then counts it exactly, with no model and no quota.
 *
 * Every device is an INSERT of a named block on a layer named after its category, plus a text
 * label carrying the gang count and the one-way/two-way type. Those names are what the importer
 * reads, so the file survives the round trip unchanged.
 */

import { DeviceDetection } from '../types';

interface BlockDef {
  name: string;
  layer: string;
  color: number;
  /** Half-size of the drawn marker, in drawing units. */
  size: number;
  comb: number;
}

const BLOCKS: BlockDef[] = [
  { name: 'PS-SW-1G', layer: 'PS-SWITCH-1G', color: 5, size: 8, comb: 1 },
  { name: 'PS-SW-2G', layer: 'PS-SWITCH-2G', color: 3, size: 8, comb: 2 },
  { name: 'PS-SW-3G', layer: 'PS-SWITCH-3G', color: 4, size: 8, comb: 3 },
  { name: 'PS-SW-4G', layer: 'PS-SWITCH-4G', color: 6, size: 8, comb: 4 },
  { name: 'PS-SW-1G-2W', layer: 'PS-SWITCH-1G-2W', color: 5, size: 8, comb: 1 },
  { name: 'PS-SW-2G-2W', layer: 'PS-SWITCH-2G-2W', color: 3, size: 8, comb: 2 },
  { name: 'PS-SW-3G-2W', layer: 'PS-SWITCH-3G-2W', color: 4, size: 8, comb: 3 },
  { name: 'PS-SW-4G-2W', layer: 'PS-SWITCH-4G-2W', color: 6, size: 8, comb: 4 },
  { name: 'PS-DIM-1', layer: 'PS-DIMMER', color: 30, size: 8, comb: 0 },
  { name: 'PS-DIM-2', layer: 'PS-DIMMER', color: 30, size: 9, comb: 0 },
  { name: 'PS-SOCKET', layer: 'PS-SOCKET', color: 2, size: 8, comb: 0 },
  { name: 'PS-SOCKET-FLOOR', layer: 'PS-SOCKET', color: 2, size: 8, comb: 0 },
  { name: 'PS-SHUTTER', layer: 'PS-SHUTTER', color: 94, size: 8, comb: 0 },
  { name: 'PS-AC', layer: 'PS-AC', color: 40, size: 8, comb: 0 },
  // Sensors carry no gang: each one is its own block so the round trip keeps the type, and the
  // importer reads them back as sensors rather than as a switch with no gang count.
  { name: 'PS-PRESENCE', layer: 'PS-PRESENCE', color: 140, size: 7, comb: 0 },
  { name: 'PS-MOTION', layer: 'PS-MOTION', color: 150, size: 7, comb: 0 },
  { name: 'PS-WATER', layer: 'PS-WATER', color: 152, size: 7, comb: 0 },
  { name: 'PS-GAS', layer: 'PS-GAS', color: 30, size: 7, comb: 0 },
  { name: 'PS-GATEWAY', layer: 'PS-GATEWAY', color: 200, size: 9, comb: 0 },
  { name: 'PS-UNKNOWN', layer: 'PS-UNKNOWN', color: 9, size: 8, comb: 0 },
];

const LAYERS = [
  { name: '0', color: 7 },
  ...BLOCKS.map(block => ({ name: block.layer, color: block.color })),
  { name: 'PS-LABELS', color: 7 },
  { name: 'PS-NOTES', color: 8 },
];

function blockFor(det: DeviceDetection): BlockDef {
  const category = String(det.category);
  if (category === 'light_switch') {
    const gang = det.gangCount && det.gangCount >= 1 && det.gangCount <= 4 ? det.gangCount : 0;
    const suffix = det.way === 'twoWay' ? '-2W' : '';
    if (gang === 0) return BLOCKS.find(b => b.name === 'PS-UNKNOWN')!;
    return BLOCKS.find(b => b.name === `PS-SW-${gang}G${suffix}`)!;
  }
  if (category === 'dimmer') return BLOCKS.find(b => b.name === 'PS-DIM-1')!;
  if (category === 'double_dimmer') return BLOCKS.find(b => b.name === 'PS-DIM-2')!;
  if (category === 'light_socket') return BLOCKS.find(b => b.name === 'PS-SOCKET')!;
  if (category === 'floor_light_socket') return BLOCKS.find(b => b.name === 'PS-SOCKET-FLOOR')!;
  if (category === 'shutter_switch') return BLOCKS.find(b => b.name === 'PS-SHUTTER')!;
  if (category === 'ac_control') return BLOCKS.find(b => b.name === 'PS-AC')!;
  if (category === 'presence_sensor') return BLOCKS.find(b => b.name === 'PS-PRESENCE')!;
  if (category === 'motion_sensor') return BLOCKS.find(b => b.name === 'PS-MOTION')!;
  if (category === 'water_sensor') return BLOCKS.find(b => b.name === 'PS-WATER')!;
  if (category === 'gas_sensor') return BLOCKS.find(b => b.name === 'PS-GAS')!;
  if (category === 'gateway') return BLOCKS.find(b => b.name === 'PS-GATEWAY')!;
  return BLOCKS.find(b => b.name === 'PS-UNKNOWN')!;
}

function labelFor(det: DeviceDetection): string {
  const category = String(det.category);
  if (category === 'light_switch') {
    const gang = det.gangCount ?? 0;
    return `${gang || '?'}G${det.way === 'twoWay' ? '-2W' : det.way === 'oneWay' ? '-1W' : ''}`;
  }
  return category.replace(/_/g, ' ').toUpperCase();
}

export interface MarksDxfOptions {
  drawingName?: string;
  /** The drawing image size: the export is placed in the same space, so it lands on the sheet. */
  widthPx?: number;
  heightPx?: number;
  /** Set when the count came from an image proposal rather than a corrected DXF. */
  isAiProposal?: boolean;
}

/** DXF R12 (AC1009) is the format every CAD reads without a translator. */
export function buildMarksDxf(detections: DeviceDetection[], options: MarksDxfOptions = {}): string {
  const width = options.widthPx && options.widthPx > 0 ? options.widthPx : 1000;
  const height = options.heightPx && options.heightPx > 0 ? options.heightPx : 1000;
  const placed = detections.filter(det => typeof det.x === 'number' && typeof det.y === 'number');
  const out: string[] = [];
  const push = (...lines: (string | number)[]) => {
    for (const line of lines) out.push(String(line));
  };

  push('0', 'SECTION', '2', 'HEADER');
  push('9', '$ACADVER', '1', 'AC1009');
  push('9', '$INSBASE', '10', 0, '20', 0, '30', 0);
  push('9', '$EXTMIN', '10', 0, '20', 0, '30', 0);
  push('9', '$EXTMAX', '10', width, '20', height, '30', 0);
  push('0', 'ENDSEC');

  push('0', 'SECTION', '2', 'TABLES');
  push('0', 'TABLE', '2', 'LTYPE', '70', 1);
  push('0', 'LTYPE', '2', 'CONTINUOUS', '70', 64, '3', 'Solid line', '72', 65, '73', 0, '40', 0);
  push('0', 'ENDTAB');
  push('0', 'TABLE', '2', 'LAYER', '70', LAYERS.length);
  for (const layer of LAYERS) {
    push('0', 'LAYER', '2', layer.name, '70', 0, '62', layer.color, '6', 'CONTINUOUS');
  }
  push('0', 'ENDTAB');
  push('0', 'TABLE', '2', 'STYLE', '70', 1);
  push('0', 'STYLE', '2', 'STANDARD', '70', 0, '40', 0, '41', 1, '50', 0, '71', 0, '42', 2.5, '3', 'txt', '4', '');
  push('0', 'ENDTAB');
  push('0', 'ENDSEC');

  // One block per category: a circle with its comb, so the marker looks like the symbol it stands for.
  push('0', 'SECTION', '2', 'BLOCKS');
  for (const block of BLOCKS) {
    push('0', 'BLOCK', '8', '0', '2', block.name, '70', 0, '10', 0, '20', 0, '30', 0, '3', block.name, '1', '');
    push('0', 'CIRCLE', '8', '0', '10', 0, '20', 0, '30', 0, '40', block.size);
    for (let tick = 0; tick < block.comb; tick++) {
      const y = block.size * 1.4 + tick * block.size * 0.7;
      push('0', 'LINE', '8', '0', '10', block.size * 0.9, '20', y, '30', 0, '11', block.size * 2.1, '21', y, '31', 0);
    }
    push('0', 'ENDBLK');
  }
  push('0', 'ENDSEC');

  push('0', 'SECTION', '2', 'ENTITIES');
  for (const det of placed) {
    const x = ((det.x as number) / 1000) * width;
    // DXF y grows upwards; the app's page coordinates grow downwards.
    const y = height - ((det.y as number) / 1000) * height;
    const block = blockFor(det);
    push('0', 'INSERT', '8', block.layer, '2', block.name, '10', x.toFixed(2), '20', y.toFixed(2), '30', 0);
    push(
      '0', 'TEXT', '8', 'PS-LABELS',
      '10', (x + block.size * 1.6).toFixed(2), '20', (y + block.size * 1.2).toFixed(2), '30', 0,
      '40', (block.size * 0.9).toFixed(2), '1', labelFor(det)
    );
  }

  const note = options.isAiProposal
    ? `AI PROPOSAL from ${options.drawingName || 'the drawing'} - correct it, save, and upload it back. The count is exact only after you check it.`
    : `Corrected device list for ${options.drawingName || 'the drawing'}.`;
  push('0', 'TEXT', '8', 'PS-NOTES', '10', 4, '20', height - 8, '30', 0, '40', Math.max(6, height * 0.012), '1', note);
  push('0', 'ENDSEC', '0', 'EOF');

  return out.join('\r\n') + '\r\n';
}

export function marksDxfFileName(drawingName?: string): string {
  const base = (drawingName || 'drawing').replace(/\.[^.]+$/, '').replace(/[^a-z0-9_-]+/gi, '-');
  return `${base}-devices.dxf`;
}
