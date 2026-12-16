/**
 * Exports the marks as a DXF he can open on top of his own drawing.
 *
 * One point, one small circle and one text label per device, on a layer per category, in model
 * space that matches the drawing image (percentages scaled to the image pixel size). Nothing is
 * invented: the geometry here is only the mark the model placed and the user kept, so opening the
 * file next to the sheet shows the same count the app shows, and it can be edited in CAD.
 */

import { DeviceDetection } from '../types';

const LAYERS: { name: string; color: number; label: string }[] = [
  { name: 'PS-SWITCH-1G', color: 5, label: '1-gang switch' },
  { name: 'PS-SWITCH-2G', color: 3, label: '2-gang switch' },
  { name: 'PS-SWITCH-3G', color: 4, label: '3-gang switch' },
  { name: 'PS-SWITCH-4G', color: 6, label: '4-gang switch' },
  { name: 'PS-SWITCH-UNKNOWN', color: 8, label: 'switch, gang unclear' },
  { name: 'PS-DIMMER', color: 30, label: 'dimmer' },
  { name: 'PS-SOCKET', color: 2, label: 'light socket (load point)' },
  { name: 'PS-SHUTTER', color: 94, label: 'shutter switch' },
  { name: 'PS-AC', color: 40, label: 'AC control' },
  { name: 'PS-GATEWAY', color: 200, label: 'gateway / hub' },
  { name: 'PS-UNKNOWN', color: 9, label: 'unclassified' },
];

function layerFor(det: DeviceDetection): string {
  const category = String(det.category);
  if (category === 'light_switch') {
    const gang = det.gangCount ?? 0;
    return gang >= 1 && gang <= 4 ? `PS-SWITCH-${gang}G` : 'PS-SWITCH-UNKNOWN';
  }
  if (category === 'dimmer' || category === 'double_dimmer') return 'PS-DIMMER';
  if (category === 'light_socket' || category === 'floor_light_socket') return 'PS-SOCKET';
  if (category === 'shutter_switch') return 'PS-SHUTTER';
  if (category === 'ac_control') return 'PS-AC';
  if (category === 'gateway') return 'PS-GATEWAY';
  return 'PS-UNKNOWN';
}

function labelFor(det: DeviceDetection): string {
  if (String(det.category) === 'light_switch') {
    const gang = det.gangCount ?? 0;
    const way = det.way === 'twoWay' ? '2W' : det.way === 'oneWay' ? '1W' : '';
    return `${gang || '?'}G${way ? '-' + way : ''}`;
  }
  return String(det.category).replace(/_/g, ' ').toUpperCase();
}

/** DXF R12 (AC1009) is the format every CAD reads without a translator. */
export function buildMarksDxf(
  detections: DeviceDetection[],
  options: { drawingName?: string; widthPx?: number; heightPx?: number } = {}
): string {
  const width = options.widthPx && options.widthPx > 0 ? options.widthPx : 1000;
  const height = options.heightPx && options.heightPx > 0 ? options.heightPx : 1000;
  const placed = detections.filter(
    det => typeof det.x === 'number' && typeof det.y === 'number'
  );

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
  push('0', 'TABLE', '2', 'LAYER', '70', LAYERS.length + 1);
  push('0', 'LAYER', '2', '0', '70', 0, '62', 7, '6', 'CONTINUOUS');
  for (const layer of LAYERS) {
    push('0', 'LAYER', '2', layer.name, '70', 0, '62', layer.color, '6', 'CONTINUOUS');
  }
  push('0', 'ENDTAB', '0', 'ENDSEC');

  push('0', 'SECTION', '2', 'ENTITIES');
  for (const det of placed) {
    const x = ((det.x as number) / 1000) * width;
    // DXF y grows upwards; the drawing coordinates grow downwards.
    const y = height - ((det.y as number) / 1000) * height;
    const layer = layerFor(det);
    const radius = Math.max(6, Math.min(width, height) * 0.006);

    push('0', 'POINT', '8', layer, '10', x.toFixed(2), '20', y.toFixed(2), '30', 0);
    push('0', 'CIRCLE', '8', layer, '10', x.toFixed(2), '20', y.toFixed(2), '30', 0, '40', radius.toFixed(2));
    push(
      '0', 'TEXT', '8', layer,
      '10', (x + radius * 1.4).toFixed(2), '20', (y + radius * 1.4).toFixed(2), '30', 0,
      '40', (radius * 1.6).toFixed(2), '1', labelFor(det)
    );
  }
  push('0', 'ENDSEC', '0', 'EOF');

  return out.join('\r\n') + '\r\n';
}

export function marksDxfFileName(drawingName?: string): string {
  const base = (drawingName || 'drawing').replace(/\.[^.]+$/, '').replace(/[^a-z0-9_-]+/gi, '-');
  return `${base}-marks.dxf`;
}
