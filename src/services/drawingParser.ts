import * as pdfjsLib from 'pdfjs-dist';
// Bundled worker: the old CDN URL meant every PDF upload depended on a third-party request,
// which is not "offline" and failed silently behind a blocked CDN.
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import DxfParser from 'dxf-parser';
import { DeviceDetection, isSensor } from '../types';
import {
  extractVectorSymbols,
  inspectPageLinework,
  PageLinework,
  VectorSymbol,
  vectorSymbolsToDetections,
} from '../utils/vectorPdf';
import { dxfSymbols, wallSegmentsFromEntities } from '../utils/dxfGeometry';

if (typeof window !== 'undefined') {
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
}

export interface ParsedDrawingResult {
  pageCount: number;
  pages: {
    pageNumber: number;
    dataUrl: string;
    width: number;
    height: number;
    /** Symbols read straight from the page's linework. Empty when the page is a scan or a photo. */
    vectorSymbols?: VectorSymbol[];
    /** Whether the page carries real linework or is a picture wrapped in a PDF. */
    linework?: PageLinework;
  }[];
  extractedDetections?: Partial<DeviceDetection>[];
  layers?: string[];
  notes?: string;
  /** Height / width of the coordinate space the detections were normalised into. */
  coordinateAspect?: number;
  /** Walls read from the DXF's own linework, in the same 0..1000 space as the detections. */
  wallSegments?: { a: [number, number]; b: [number, number] }[];
  /** Room names printed on the drawing, with their position. */
  roomLabels?: { text: string; x: number; y: number }[];
}

/**
 * Renders PDF pages to high-resolution data URLs
 */
export async function parsePdfFile(file: File): Promise<ParsedDrawingResult> {
  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
  const pdfDocument = await loadingTask.promise;
  const pageCount = pdfDocument.numPages;

  const pages: ParsedDrawingResult['pages'] = [];

  for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
    const page = await pdfDocument.getPage(pageNum);
    const baseViewport = page.getViewport({ scale: 1.0 });
    const baseLongest = Math.max(baseViewport.width, baseViewport.height);
    const scale = Math.min(4.0, Math.max(2.0, 3000 / Math.max(1, baseLongest)));
    const viewport = page.getViewport({ scale }); // High resolution so small switch strokes stay sharp

    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');

    if (ctx) {
      // White background for electrical drawings
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({
        canvasContext: ctx,
        viewport,
        canvas,
      } as any).promise;

      // Vector linework first: a CAD-exported page needs no model call at all.
      let vectorSymbols: VectorSymbol[] = [];
      let linework: PageLinework = { pathOps: 0, imageOps: 0, imageOnly: false };
      try {
        const operatorList = await page.getOperatorList();
        linework = inspectPageLinework(operatorList as any, pdfjsLib.OPS as any);
        // A PDF that only wraps a picture has no linework to read, so any "symbol" found in its
        // handful of clip paths is noise. Drop it and let the page go to the image path.
        if (linework.imageOnly) {
          vectorSymbols = [];
        } else {
          vectorSymbols = extractVectorSymbols(operatorList as any, viewport, pdfjsLib.OPS as any);
        }
      } catch (err) {
        console.warn('[pdf] vector extraction failed, the page will go to Gemini:', err);
      }

      pages.push({
        pageNumber: pageNum,
        dataUrl: canvas.toDataURL('image/png'),
        width: viewport.width,
        height: viewport.height,
        vectorSymbols,
        linework,
      });
    }
  }

  const vectorPages = pages.filter(p => (p.vectorSymbols?.length ?? 0) > 0).length;
  // A page with no switch symbol is not a picture: it is linework that simply holds none. Only a
  // page that is nothing but an image needs the model.
  const picturePages = pages.filter(p => p.linework?.imageOnly === true).length;
  const quietPages = pageCount - vectorPages - picturePages;
  return {
    pageCount,
    pages,
    notes:
      vectorPages > 0
        ? `Read the linework of all ${pageCount} page(s) offline (no API call): switch symbols on ` +
          `${vectorPages} page(s)` +
          (quietPages > 0 ? `, no switch symbols on ${quietPages} page(s)` : '') +
          (picturePages > 0 ? `, ${picturePages} page(s) are pictures and need Gemini` : '') +
          '.'
        : picturePages > 0
          ? `Rendered ${pageCount} PDF page(s) at 200 DPI: ${picturePages} page(s) are pictures with no linework to read.`
          : `Read the linework of all ${pageCount} page(s) offline: no switch symbols on any of them.`,
  };
}

/**
 * Parses AutoCAD DXF file and renders entities to canvas, extracting layer symbols
 */
export interface DxfDeviceHit {
  category: DeviceDetection['category'];
  gangCount: number | null;
  /** Only set when the name says so, so a re-imported export keeps one-way/two-way. */
  way?: 'oneWay' | 'twoWay' | null;
  subType: string;
  /** 3 = block/text name, 2 = layer name, 1 = fallback guess. */
  strength: number;
  matchedOn: string;
}

/**
 * Reads a device type out of a block name, a text value or a layer name.
 *
 * Only tokens that name a device are accepted. A layer called LIGHTING holds the circuit
 * lines of the whole plan, so it is deliberately NOT treated as a device layer: doing that
 * turns every line on it into a fake switch.
 */
export function matchDxfDevice(raw: string): DxfDeviceHit | null {
  const value = String(raw || '').toUpperCase().trim();
  if (!value) return null;

  // Two-way is part of the device, not of the gang count, so it is read from the same name.
  const twoWay = /(^|[^A-Z])2\s*-?\s*W(\b|$)|TWO[ _-]*WAY/.test(value);
  const oneWay = /(^|[^A-Z])1\s*-?\s*W(\b|$)|ONE[ _-]*WAY/.test(value);

  const gang = (count: number): DxfDeviceHit => ({
    category: 'light_switch',
    way: twoWay ? 'twoWay' : oneWay ? 'oneWay' : null,
    gangCount: count,
    subType: `${count}-Gang ${twoWay ? 'Two Way ' : ''}Smart Light Switch`,
    strength: 2,
    matchedOn: value,
  });

  // Sensors report, they never switch, so they are read before anything that looks for a gang:
  // a block called "PS-GAS-1" is one gas sensor, not a 1-gang switch.
  if (/PRESENCE|OCCUPANCY/.test(value)) {
    return {
      category: 'presence_sensor',
      gangCount: null,
      subType: 'Presence Sensor (mmWave)',
      strength: 2,
      matchedOn: value,
    };
  }
  if (/MOTION|MOVEMENT|\bPIR\b/.test(value)) {
    return {
      category: 'motion_sensor',
      gangCount: null,
      subType: 'Motion Sensor (PIR)',
      strength: 2,
      matchedOn: value,
    };
  }
  if (/PS[_ -]*WATER|WATER[_ -]*(SENSOR|LEAK|DETECT)|LEAK|FLOOD/.test(value)) {
    return {
      category: 'water_sensor',
      gangCount: null,
      subType: 'Water Leak Sensor',
      strength: 2,
      matchedOn: value,
    };
  }
  if (/PS[_ -]*GAS|GAS[_ -]*(SENSOR|DETECT|ALARM|LEAK)|\bGAS\b/.test(value)) {
    return {
      category: 'gas_sensor',
      gangCount: null,
      subType: 'Gas Sensor',
      strength: 2,
      matchedOn: value,
    };
  }

  // Load points and dimmers first: they are not switches and must never add a gang.
  if (/FLOOR[_ -]*(LIGHT[_ -]*)?SOCKET|FLOOR[_ -]*LIGHT/.test(value)) {
    return {
      category: 'floor_light_socket',
      gangCount: null,
      subType: 'Floor Light Socket (load point)',
      strength: 2,
      matchedOn: value,
    };
  }
  if (/LIGHT[_ -]*SOCKET|LIGHT[_ -]*POINT|SOCKET/.test(value)) {
    return {
      category: 'light_socket',
      gangCount: null,
      subType: 'Light Socket (load point)',
      strength: 2,
      matchedOn: value,
    };
  }
  if (/DOUBLE[_ -]*DIMMER|DIMMER[_ -]*(2|DOUBLE|DUAL)|DIM[_ -]*2/.test(value)) {
    return {
      category: 'double_dimmer',
      gangCount: null,
      subType: 'Double Dimmer Switch',
      strength: 2,
      matchedOn: value,
    };
  }
  if (/DIMMER|\bDIM\b/.test(value)) {
    return {
      category: 'dimmer',
      gangCount: null,
      subType: 'Dimmer Switch',
      strength: 2,
      matchedOn: value,
    };
  }

  // 4 -> 1, most specific first. Word boundaries keep "S14" from reading as "S1".
  if (/\bS\s*-?\s*4\b|\bSW\s*-?\s*4\b|\bSWITCH\s*-?\s*4\b|\b4\s*-?\s*(G|GANG|GANGED)\b|\b4G\b/.test(value)) {
    return gang(4);
  }
  if (/\bS\s*-?\s*3\b|\bSW\s*-?\s*3\b|\bSWITCH\s*-?\s*3\b|\b3\s*-?\s*(G|GANG|GANGED)\b|\b3G\b/.test(value)) {
    return gang(3);
  }
  if (/\bS\s*-?\s*2\b|\bSW\s*-?\s*2\b|\bSWITCH\s*-?\s*2\b|\b2\s*-?\s*(G|GANG|GANGED)\b|\b2G\b/.test(value)) {
    return gang(2);
  }
  if (/\bS\s*-?\s*1\b|\bSW\s*-?\s*1\b|\bSWITCH\s*-?\s*1\b|\b1\s*-?\s*(G|GANG|GANGED)\b|\b1G\b/.test(value)) {
    return gang(1);
  }

  if (/SHUTTER|CURTAIN|BLIND|ROLLER|BLIND/.test(value)) {
    return {
      category: 'shutter_switch',
      gangCount: null,
      subType: 'Motorized Roller Shutter Switch',
      strength: 2,
      matchedOn: value,
    };
  }
  // The app's own export names its AC block PS-AC, and a sheet labels an AC unit just "AC", so
  // both are read: without this the round trip lost every AC it had just written.
  if (/THERMOSTAT|FCU|HVAC|AC[_ -]?(CONTROL|UNIT|THERMO)|AIR[_ -]?COND|^PS[_ -]*AC$|\bAC\b/.test(value)) {
    return {
      category: 'ac_control',
      gangCount: null,
      subType: 'Smart AC Thermostat',
      strength: 2,
      matchedOn: value,
    };
  }
  if (/GATEWAY|HUB|CONTROLLER/.test(value)) {
    return {
      category: 'gateway',
      gangCount: null,
      subType: 'Smart Gateway / Hub',
      strength: 2,
      matchedOn: value,
    };
  }

  // Real CAD sheets name the switching layer after the device: I-LITE-SWCH, LIGHT-SWITCH,
  // LITE_SWITCH. The gang is not in the layer name, so the count comes from the geometry.
  if (/SWCH|LITE[_ -]*SWITCH|LIGHT[_ -]*SWITCH/.test(value)) {
    return {
      category: 'light_switch',
      gangCount: null,
      subType: 'Light Switch (gang read from the symbol)',
      strength: 2,
      matchedOn: value,
    };
  }

  // A bare SWITCH / SW layer or block with no gang number: keep it, gang unknown, needs review.
  if (/^SWITCH(ES)?$|^SW$|^SWITCHES$/.test(value)) {
    return {
      category: 'light_switch',
      gangCount: null,
      subType: 'Light Switch (gang not readable from DXF)',
      strength: 2,
      matchedOn: value,
    };
  }

  return null;
}

interface DxfCandidate extends DxfDeviceHit {
  x: number; // normalized 0..1000
  y: number;
  layer: string;
  entityType: string;
}

function entityAnchor(ent: any): { x: number; y: number } | null {
  if (ent?.position && Number.isFinite(ent.position.x) && Number.isFinite(ent.position.y)) {
    return { x: ent.position.x, y: ent.position.y };
  }
  if (ent?.startPoint && Number.isFinite(ent.startPoint.x) && Number.isFinite(ent.startPoint.y)) {
    return { x: ent.startPoint.x, y: ent.startPoint.y };
  }
  if (ent?.center && Number.isFinite(ent.center.x) && Number.isFinite(ent.center.y)) {
    return { x: ent.center.x, y: ent.center.y };
  }
  if (Array.isArray(ent?.vertices) && ent.vertices.length > 0) {
    const v = ent.vertices[0];
    if (Number.isFinite(v?.x) && Number.isFinite(v?.y)) return { x: v.x, y: v.y };
  }
  return null;
}

/**
 * Parses an AutoCAD DXF file fully offline and reads the device symbols out of its own
 * geometry: block inserts, text labels and device-named layers. No network call is made.
 */
export async function parseDxfFile(file: File): Promise<ParsedDrawingResult> {
  const text = await file.text();
  const parser = new DxfParser();
  let dxf: any;

  try {
    dxf = parser.parseSync(text);
  } catch (err: any) {
    throw new Error(`DXF Parsing failed: ${err.message || 'Corrupted DXF file'}`);
  }

  if (!dxf || !dxf.entities) {
    throw new Error('DXF file contains no drawable entities or blocks.');
  }

  const layers = dxf.tables?.layer?.layers ? Object.keys(dxf.tables.layer.layers) : [];
  const entities: any[] = dxf.entities;

  // Bounding box over every entity that carries a usable point.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const ent of entities) {
    const anchor = entityAnchor(ent);
    if (anchor) {
      minX = Math.min(minX, anchor.x);
      maxX = Math.max(maxX, anchor.x);
      minY = Math.min(minY, anchor.y);
      maxY = Math.max(maxY, anchor.y);
    }
    if (Array.isArray(ent.vertices)) {
      for (const v of ent.vertices) {
        if (Number.isFinite(v?.x) && Number.isFinite(v?.y)) {
          minX = Math.min(minX, v.x);
          maxX = Math.max(maxX, v.x);
          minY = Math.min(minY, v.y);
          maxY = Math.max(maxY, v.y);
        }
      }
    }
  }

  if (minX === Infinity) {
    minX = 0;
    maxX = 1000;
    minY = 0;
    maxY = 1000;
  }

  const spanX = Math.max(maxX - minX, 1);
  const spanY = Math.max(maxY - minY, 1);

  // A drawing that names its device layers says where the devices are, exactly. Text labels are
  // then a second, weaker signal - and on a CAD sheet the legend is full of sentences like
  // "SINGLE SOCKET OUTLET (10A - 250V)" that would each become a device. So text is only read
  // when the drawing gives no device layers at all.
  const hasDeviceLayers = layers.some(layerName => matchDxfDevice(layerName) !== null);

  // The switches themselves, read from the drawing's geometry with the same comb rule the PDF
  // linework uses: one comb is one switch, the ticks on it are its gangs.
  const dxfSwitchSymbols = dxfSymbols(entities, { minX, maxX, minY, maxY });

  // Walls: the long lines of the drawing, normalised into the same 0..1000 space as the devices,
  // so the placement advice can count how many a signal has to cross. Symbol ticks and text
  // strokes are far shorter than 5% of the sheet, so the length filter drops them; the count is
  // capped because every candidate position is tested against every wall.
  // 2% of the diagonal rather than 5%: a bathroom wall is about 2 m on a 25 m sheet, and at 5% it
  // was dropped, so the plan looked like one open space and the advice could not tell a bathroom
  // from a bedroom. Short walls are what makes a small closed room readable.
  const wallSegments = wallSegmentsFromEntities(
    entities,
    { minX, maxX, minY, maxY },
    { minLengthFraction: 0.02, maxSegments: 4000 }
  );

  // Room names, so the placement advice can keep a gateway out of a bathroom or a kitchen.
  const roomLabels: { text: string; x: number; y: number }[] = [];
  for (const ent of entities) {
    const type = String(ent?.type || '').toUpperCase();
    if (type !== 'TEXT' && type !== 'MTEXT') continue;
    const raw = String(ent.text ?? ent.string ?? '').replace(/\\P/g, ' ').trim();
    if (!raw || raw.length > 40) continue;
    const anchor = entityAnchor(ent);
    if (!anchor) continue;
    roomLabels.push({
      text: raw,
      x: ((anchor.x - minX) / spanX) * 1000,
      y: ((maxY - anchor.y) / spanY) * 1000,
    });
  }
  const symbolDetections: Partial<DeviceDetection>[] = vectorSymbolsToDetections(dxfSwitchSymbols, {
    projectId: 'dxf',
    drawingId: 'dxf',
    pageNumber: 1,
    idPrefix: 'det-dxf-sym',
  });


  // Render the vector geometry so the drawing can be seen and clicked on.
  const canvas = document.createElement('canvas');
  const width = 1600;
  const height = 1200;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  const candidates: DxfCandidate[] = [];

  if (ctx) {
    // A floor plan reads as ink on paper: a white sheet with dark linework. It used to be drawn as
    // pale grey lines on a navy page, which at a glance looks like an empty dark screen.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1;

    const mapX = (x: number) => 60 + ((x - minX) / spanX) * (width - 120);
    const mapY = (y: number) => height - 60 - ((y - minY) / spanY) * (height - 120);

    for (const ent of entities) {
      const layer = ent.layer || '0';
      const isDeviceLayer = /^(S|SW)[1-4]$|SWITCH|SHUTTER|CURTAIN|HVAC|THERMO/i.test(layer);

      ctx.strokeStyle = isDeviceLayer ? '#0369a1' : '#1e293b';
      ctx.lineWidth = isDeviceLayer ? 1.5 : 1;

      if (ent.type === 'LINE' && Array.isArray(ent.vertices) && ent.vertices.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(mapX(ent.vertices[0].x), mapY(ent.vertices[0].y));
        ctx.lineTo(mapX(ent.vertices[1].x), mapY(ent.vertices[1].y));
        ctx.stroke();
      } else if (ent.type === 'LWPOLYLINE' && Array.isArray(ent.vertices)) {
        ctx.beginPath();
        ent.vertices.forEach((v: any, idx: number) => {
          if (idx === 0) ctx.moveTo(mapX(v.x), mapY(v.y));
          else ctx.lineTo(mapX(v.x), mapY(v.y));
        });
        if (ent.shape) ctx.closePath();
        ctx.stroke();
      } else if (ent.type === 'CIRCLE' && ent.center) {
        const r = (ent.radius / spanX) * (width - 120);
        ctx.beginPath();
        ctx.arc(mapX(ent.center.x), mapY(ent.center.y), Math.max(r, 2), 0, Math.PI * 2);
        ctx.stroke();
      } else if (ent.type === 'ARC' && ent.center) {
        const r = (ent.radius / spanX) * (width - 120);
        const start = ((ent.startAngle ?? 0) * Math.PI) / 180;
        const endAngle = ((ent.endAngle ?? 360) * Math.PI) / 180;
        ctx.beginPath();
        ctx.arc(mapX(ent.center.x), mapY(ent.center.y), Math.max(r, 2), start, endAngle);
        ctx.stroke();
      } else if (ent.type === 'INSERT' && ent.position) {
        // A block reference is where a symbol actually sits on the plan.
        const px = mapX(ent.position.x);
        const py = mapY(ent.position.y);
        ctx.strokeStyle = '#0284c7';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(px - 6, py);
        ctx.lineTo(px + 6, py);
        ctx.moveTo(px, py - 6);
        ctx.lineTo(px, py + 6);
        ctx.stroke();
      }

      // Our own exports carry a text label and a note beside every device. Those labels name the
      // gang ("3G-1W"), so reading them would count every device twice.
      const layerUpper = String(layer || '').toUpperCase();
      if (layerUpper === 'PS-LABELS' || layerUpper === 'PS-NOTES') continue;
      if (ent.type === 'TEXT' || ent.type === 'MTEXT') {
        if (/^PS-LABELS$|^PS-NOTES$/.test(layerUpper)) continue;
      }

      const anchor = entityAnchor(ent);
      if (!anchor) continue;

      // A block insert or a text label names the device directly; a device-named layer is a
      // weaker hint. Layer-only hits get clustered so one symbol cannot count many times.
      const isText = ent.type === 'TEXT' || ent.type === 'MTEXT';
      const nameHit = isText && hasDeviceLayers ? null : matchDxfDevice(ent.name || ent.text || '');
      const layerHit = matchDxfDevice(layer);
      const hit = nameHit || layerHit;
      if (!hit) continue;
      // The geometry already counted these switches, each with its own gang. Counting the layer
      // again would double every one of them.
      if (hit.category === 'light_switch' && symbolDetections.length > 0) continue;

      const strength = ent.type === 'INSERT' ? 3 : nameHit ? 2 : 1;

      candidates.push({
        ...hit,
        strength,
        x: Math.round(((anchor.x - minX) / spanX) * 1000),
        y: Math.round((1 - (anchor.y - minY) / spanY) * 1000),
        layer,
        entityType: ent.type || 'UNKNOWN',
      });
    }
  }

  // Cluster candidates that sit on the same spot: a symbol drawn from several lines on a
  // device-named layer is one device, not one device per line.
  const CLUSTER_RADIUS = 15; // out of 1000
  const clusters: { x: number; y: number; best: DxfCandidate }[] = [];

  for (const candidate of candidates.sort((a, b) => b.strength - a.strength)) {
    const near = clusters.find(
      cluster => Math.hypot(cluster.x - candidate.x, cluster.y - candidate.y) <= CLUSTER_RADIUS
    );
    if (!near) {
      clusters.push({ x: candidate.x, y: candidate.y, best: candidate });
      continue;
    }
    const bestGang = near.best.gangCount ?? 0;
    const candidateGang = candidate.gangCount ?? 0;
    if (
      candidate.strength > near.best.strength ||
      (candidate.strength === near.best.strength && candidateGang > bestGang)
    ) {
      near.best = candidate;
    }
  }

  const layerDetections: Partial<DeviceDetection>[] = clusters
    .slice(0, 500)
    .map(cluster => ({
      category: cluster.best.category,
      gangCount: cluster.best.gangCount,
      way: cluster.best.way ?? null,
      subType: cluster.best.subType,
      room: 'Unknown Room',
      x: Math.max(1, Math.min(999, cluster.best.x)),
      y: Math.max(1, Math.min(999, cluster.best.y)),
      source: 'cad_vector' as const,
      approximate: false,
      // A sensor runs on a battery: it reports over the mesh but cannot repeat it.
      isZigbeeRouter: !isSensor(cluster.best.category),
      notes:
        `Read from the DXF geometry, offline: ${cluster.best.entityType} matched on ` +
        `"${cluster.best.matchedOn}" (layer ${cluster.best.layer}). No API call.`,
    }));

  const extractedDetections: Partial<DeviceDetection>[] = [...symbolDetections, ...layerDetections];
  const switchCount = symbolDetections.length;
  const gangTotal = symbolDetections.reduce((sum, d) => sum + (d.gangCount ?? 0), 0);

  return {
    pageCount: 1,
    pages: [
      {
        pageNumber: 1,
        dataUrl: canvas.toDataURL('image/png'),
        width,
        height,
      },
    ],
    extractedDetections,
    layers,
    wallSegments,
    roomLabels,
    coordinateAspect: spanY / spanX,
    notes:
      `Parsed DXF vector geometry offline (${entities.length} entities, ${layers.length} layers). ` +
      (switchCount > 0
        ? `Read ${switchCount} switch symbol(s) from the linework: ${gangTotal} gang(s) in total. `
        : '') +
      `${layerDetections.length} other device(s) read from layers and labels. No API call.`,
  };
}

/**
 * Validates DWG binary file format and returns structured diagnostic
 */
export async function validateDwgFile(file: File): Promise<{
  isDwg: boolean;
  versionHeader?: string;
  recommendation: string;
}> {
  const buffer = await file.slice(0, 16).arrayBuffer();
  const headerStr = new TextDecoder().decode(buffer);

  if (headerStr.startsWith('AC10')) {
    // Recognized AutoCAD DWG magic header (e.g. AC1032 = AutoCAD 2018-2024, AC1027 = 2013, AC1024 = 2010)
    const versionMap: Record<string, string> = {
      AC1032: 'AutoCAD 2018 - 2024 (R32)',
      AC1027: 'AutoCAD 2013 - 2017 (R27)',
      AC1024: 'AutoCAD 2010 - 2012 (R24)',
      AC1021: 'AutoCAD 2007 - 2009 (R21)',
    };
    const verKey = headerStr.slice(0, 6);
    const verName = versionMap[verKey] || `AutoCAD Format (${verKey})`;

    return {
      isDwg: true,
      versionHeader: verName,
      recommendation:
        'DWG is Autodesk proprietary binary. To analyze this drawing with full layer and vector precision: open the file in AutoCAD or DWG TrueView and use "Save As DXF" or "Plot to PDF", then upload here.',
    };
  }

  return {
    isDwg: false,
    recommendation: 'The uploaded file does not match standard AutoCAD DWG binary headers.',
  };
}
