/**
 * Turns the counted devices into what he must install: per room, per protocol, with the
 * arithmetic of every number shown next to it.
 *
 * Three architectures, three different sums:
 *  - Zigbee / Matter / Thread: one module behind each physical switch, sized by its gang count.
 *  - Wi-Fi: one module per switch, plus access points placed where the coverage maths puts them.
 *  - KNX-style panel: nothing behind the switches. Keys on the bus, actuators and relays in a
 *    panel, a bus power supply, and bus cable. Its BOQ counts channels and metres, not modules.
 *
 * Every row carries its derivation, so a number can never appear without the geometry behind it.
 */

import { DeviceDetection, DrawingFile, SmartProtocol, SwitchHardwareType, ZigbeeProjectConfig, isLoadPoint } from '../types';
import { withoutDuplicateSheets } from './sheetIdentity';
import { buildPlacementRecommendation, PlacementRecommendation } from './placementAdvisor';
import { getProductSkuDetails } from '../services/smartHardwareConfig';

export interface PlacedDevice {
  id: string;
  room: string;
  label: string;
  category: string;
  gangCount: number | null;
  /** 0..1000 on the page. */
  x: number | null;
  y: number | null;
  /** Position in metres from the drawing's own scale, when the drawing has one. */
  metresFromLeft: number | null;
  metresFromTop: number | null;
  /** Which side of the room the nearest drawn line sits on, or Unassigned when there is none. */
  wallSide: string;
  floor: string;
  mark: string;
}

export interface RoomPlan {
  room: string;
  floor: string;
  devices: PlacedDevice[];
  units: number;
  gangs: number;
  modules: number;
  keypads: number;
  actuatorChannels: number;
  shutters: number;
  /** Range extenders in this room. They extend the mesh; they are not a module behind a switch. */
  repeaters: number;
  /** Coordinators drawn on the plan in this room: they are the infrastructure, not a module. */
  gateways: number;
}

export interface BoqLine {
  code: string;
  description: string;
  qty: number;
  unit: string;
  /** How this number was reached, printed in the report. */
  derivation: string;
}

export interface InstallationPlan {
  protocol: SmartProtocol;
  hardware: SwitchHardwareType;
  architecture: 'wireless' | 'wifi' | 'knx_panel';
  rooms: RoomPlan[];
  totals: {
    units: number;
    gangs: number;
    modules: number;
    keypads: number;
    actuatorChannels: number;
    accessPoints: number;
    gateways: number;
    /** The coordinators that get bought (gateways, or access points on Wi-Fi), split by uplink. */
    coordinatorsWired: number;
    coordinatorsWireless: number;
    repeaters: number;
    busCableMeters: number;
    busPowerSupplies: number;
    shutters: number;
    shutterChannels: number;
  };
  placements: PlacedDevice[];
  accessPoints: {
    label: string;
    room: string;
    x: number;
    y: number;
    radiusMeters: number;
    coversDevices: number;
    wallFactor: number;
    wallType: string;
    coveragePercent: number;
    drawingId: string;
    pageNumber: number;
    reason?: string;
  }[];
  /** Zigbee/Thread hubs: the coordinator the coverage maths puts on the plan. */
  hubPositions: {
    label: string;
    x: number;
    y: number;
    radiusMeters: number;
    wallFactor: number;
    wallType: string;
    coveragePercent: number;
    drawingId: string;
    pageNumber: number;
    reason?: string;
  }[];
  boq: BoqLine[];
  notes: string[];
  placement: PlacementRecommendation;
}

const KNX_CHANNEL_SIZES = [4, 8, 12];

function actuatorsFor(channels: number): { size: number; qty: number }[] {
  const rows: { size: number; qty: number }[] = [];
  let remaining = channels;
  for (const size of [...KNX_CHANNEL_SIZES].reverse()) {
    if (remaining <= 0) break;
    const qty = Math.floor(remaining / size);
    if (qty > 0) {
      rows.push({ size, qty });
      remaining -= qty * size;
    }
  }
  if (remaining > 0) {
    const existing = rows.find(r => r.size === 4);
    if (existing) existing.qty += 1;
    else rows.push({ size: 4, qty: 1 });
  }
  return rows;
}

function markLabel(device: DeviceDetection): string {
  const category = String(device.category);
  if (category === 'light_switch') {
    const gang = device.gangCount ?? 0;
    return `${gang}G${device.way === 'twoWay' ? '-2W' : device.way === 'oneWay' ? '-1W' : ''}`;
  }
  if (category === 'repeater') return 'RPT';
  return category.replace(/_/g, ' ').toUpperCase();
}

export function buildInstallationPlan(
  detections: DeviceDetection[],
  options: {
    protocol: SmartProtocol;
    hardware: SwitchHardwareType;
    drawings?: DrawingFile[];
    floors?: { id: string; name: string }[];
    config: ZigbeeProjectConfig;
  }
): InstallationPlan {
  const { protocol, hardware, drawings = [], config, floors = [] } = options;
  const architecture: InstallationPlan['architecture'] =
    hardware === 'knx_panel' ? 'knx_panel' : protocol === 'wifi' ? 'wifi' : 'wireless';

  // A sheet uploaded twice is one sheet: its devices and its gateway must not be counted twice.
  detections = withoutDuplicateSheets(detections, drawings);
  const devices = detections.filter(d => !isLoadPoint(d.category));
  const metresPerUnit = Math.max(0.001, (config.drawingScaleWidthMeters || 25) / 1000);
  const aspectByDrawing: Record<string, number> = {};
  drawings.forEach(drawing => {
    if (drawing.imageWidth && drawing.imageHeight && drawing.imageWidth > 0) {
      aspectByDrawing[drawing.id] = drawing.imageHeight / drawing.imageWidth;
    } else if (drawing.coordinateAspect) {
      aspectByDrawing[drawing.id] = drawing.coordinateAspect;
    }
  });

  const floorName = (device: DeviceDetection) => {
    const drawing = drawings.find(d => d.id === device.drawingId);
    const floorId = device.floorId || drawing?.floorId;
    const floor = floors.find(f => f.id === floorId);
    return floor?.name || 'Ground Floor';
  };

  const placements: PlacedDevice[] = devices.map(device => {
    const aspect = aspectByDrawing[device.drawingId] ?? 1;
    const x = typeof device.x === 'number' ? device.x : null;
    const y = typeof device.y === 'number' ? device.y : null;
    return {
      id: device.id,
      room: !device.room || device.room === 'Unknown Room' ? 'Unassigned' : device.room,
      label: markLabel(device),
      category: String(device.category),
      gangCount: device.gangCount ?? null,
      x,
      y,
      metresFromLeft: x === null ? null : Number(((x / 1000) * (config.drawingScaleWidthMeters || 25)).toFixed(2)),
      metresFromTop:
        y === null
          ? null
          : Number(((y / 1000) * (config.drawingScaleWidthMeters || 25) * aspect).toFixed(2)),
      wallSide: (device as any).wallSide || 'Unassigned',
      floor: floorName(device),
      mark: markLabel(device),
    };
  });

  // ---- per room
  const roomMap = new Map<string, RoomPlan>();
  for (const placement of placements) {
    const key = `${placement.floor}||${placement.room}`;
    if (!roomMap.has(key)) {
      roomMap.set(key, {
        room: placement.room,
        floor: placement.floor,
        devices: [],
        units: 0,
        gangs: 0,
        modules: 0,
        keypads: 0,
        actuatorChannels: 0,
        shutters: 0,
        repeaters: 0,
        gateways: 0,
      });
    }
    const row = roomMap.get(key)!;
    row.devices.push(placement);
    row.units += 1;
    row.gangs += placement.gangCount ?? 0;
    if (placement.category === 'shutter_switch') row.shutters += 1;
    if (placement.category === 'repeater') row.repeaters += 1;
    if (placement.category === 'gateway') row.gateways += 1;
  }

  const rooms = [...roomMap.values()].sort((a, b) =>
    a.floor === b.floor ? a.room.localeCompare(b.room) : a.floor.localeCompare(b.floor)
  );

  const totalUnits = rooms.reduce((sum, room) => sum + room.units, 0);
  const shutterDevices = devices.filter(d => String(d.category) === 'shutter_switch');
  const shutterCount = shutterDevices.length;
  const repeaterCount = devices.filter(d => String(d.category) === 'repeater').length;
  const totalGangs = rooms.reduce((sum, room) => sum + room.gangs, 0);

  for (const room of rooms) {
    if (architecture === 'knx_panel') {
      // A KNX keypad sits at the switch position itself: one keypad per switch drawn on the plan,
      // with a key for each gang that position controls. The gangs are what the panel has to
      // switch, so they become actuator channels, not extra keypads.
      room.keypads = room.devices.filter(device => device.category === 'light_switch').length;
      room.actuatorChannels = room.gangs;
      room.modules = 0;
    } else {
      // One module behind each physical switch, whatever its gang count. A repeater is not a
      // switch and a gateway is the coordinator itself, so neither is a module behind a faceplate.
      room.modules = room.units - room.repeaters - room.gateways;
      room.keypads = 0;
      room.actuatorChannels = 0;
    }
  }

  const placement = buildPlacementRecommendation(detections, config, config.hubs || [], protocol, drawings);

  const wallLabel = placement.assumptions.find(a => a.startsWith('Reach:')) || '';
  const wallType = (config.wallType || 'concrete_brick').replace(/_/g, ' ');
  // A Wi-Fi project is served by access points, not gateways: the same point must not be drawn
  // twice, once as GW 1 and once as AP 1.
  const hubPositions =
    architecture === 'knx_panel' || architecture === 'wifi'
      ? []
      : [
          ...(placement.bestPosition
            ? [
                {
                  label: 'GW 1',
                  x: placement.bestPosition.x,
                  y: placement.bestPosition.y,
                  radiusMeters: placement.effectiveRadiusMeters,
                  wallFactor: placement.wallFactor,
                  wallType,
                  coveragePercent: placement.recommendedCoveragePercent,
                  drawingId: placement.bestPosition.drawingId,
                  pageNumber: placement.bestPosition.pageNumber,
                  reason: placement.bestPosition.reason,
                },
              ]
            : []),
          ...placement.extraPositions.map((position, index) => ({
            label: `GW ${index + 2}`,
            x: position.x,
            y: position.y,
            radiusMeters: placement.effectiveRadiusMeters,
            wallFactor: placement.wallFactor,
            wallType,
            coveragePercent: Math.round((position.devicesCovered / Math.max(1, position.totalDevices)) * 100),
            drawingId: position.drawingId,
            pageNumber: position.pageNumber,
            reason: position.reason,
          })),
        ];

  const accessPoints =
    architecture === 'wifi' || protocol === 'wifi'
      ? [
          ...(placement.bestPosition
            ? [
                {
                  label: 'AP 1',
                  room: 'Best coverage point',
                  x: placement.bestPosition.x,
                  y: placement.bestPosition.y,
                  radiusMeters: placement.effectiveRadiusMeters,
                  coversDevices: Math.round((placement.recommendedCoveragePercent / 100) * totalUnits),
                  wallFactor: placement.wallFactor,
                  wallType,
                  coveragePercent: placement.recommendedCoveragePercent,
                  drawingId: placement.bestPosition.drawingId,
                  pageNumber: placement.bestPosition.pageNumber,
                  reason: placement.bestPosition.reason,
                },
              ]
            : []),
          ...placement.extraPositions.map((position, index) => ({
            label: `AP ${index + 2}`,
            room: 'Extra coverage point',
            x: position.x,
            y: position.y,
            radiusMeters: placement.effectiveRadiusMeters,
            coversDevices: position.devicesCovered,
            wallFactor: placement.wallFactor,
            wallType,
            coveragePercent: Math.round((position.devicesCovered / Math.max(1, position.totalDevices)) * 100),
            drawingId: position.drawingId,
            pageNumber: position.pageNumber,
            reason: position.reason,
          })),
        ]
      : [];

  // The bill of materials must carry the points the advice actually asks for: on Wi-Fi the
  // coverage maths often needs more access points than the device-count rule does, and the BOM
  // said "1 access point" while the plan listed four.
  const accessPointCount =
    architecture === 'wifi' ? Math.max(1, placement.hubsNeeded || 0, accessPoints.length) : 0;
  // One figure for the infrastructure, and the same figure everywhere it is printed: the summary
  // header, the BOM and the installation plan all read this. A project with nothing on it needs no
  // gateway, which is why the header used to say 0 while the plan said 1.
  const gatewayCount =
    totalUnits === 0
      ? 0
      : architecture === 'knx_panel'
      ? Math.max(1, new Set(rooms.map(r => r.floor)).size) // one bus line/IP interface per floor
      : Math.max(1, placement.hubsNeeded, hubPositions.length);

  // How the coordinators reach the network. The hubs he placed carry the property; units the
  // coverage maths adds on top take the kind most of his already are, so a wireless-only plan
  // never grows a wired gateway in the BOM. With nothing placed, everything is wired, which is
  // what a ProSmart gateway ships as.
  const placedHubs = config.hubs || [];
  const placedWired = placedHubs.filter(hub => (hub.connection || 'wired') === 'wired').length;
  const placedWireless = placedHubs.length - placedWired;
  const infraUnitsForSplit = architecture === 'wifi' ? accessPointCount : gatewayCount;
  const extraCoordinators = Math.max(0, infraUnitsForSplit - placedHubs.length);
  const extraWireless = placedWireless > placedWired ? extraCoordinators : 0;
  const coordinatorsWireless = Math.min(infraUnitsForSplit, placedWireless + extraWireless);
  const coordinatorsWired = Math.max(0, infraUnitsForSplit - coordinatorsWireless);

  const knxChannels = rooms.reduce((sum, room) => sum + room.actuatorChannels, 0);
  const keypads = rooms.reduce((sum, room) => sum + room.keypads, 0);
  // Bus power: a KNX line supplies about 64 bus devices; keys and actuators both draw on it.
  const busDevices = keypads + Math.ceil(knxChannels / 8) + 1;
  const busPowerSupplies =
    architecture === 'knx_panel' && totalUnits > 0 ? Math.max(1, Math.ceil(busDevices / 64)) : 0;
  // Cable: the bus runs from the panel to every switch position, so it is measured per position,
  // not per room: one average run out to a point, plus 25% for routing around corners.
  const averageRun = (config.drawingScaleWidthMeters || 25) * 0.35;
  const busCableMeters =
    architecture === 'knx_panel' ? Math.round(totalUnits * averageRun * 1.25) : 0;

  // Switch positions by gang count: on the bus each position is a keypad with that many keys.
  const gangUnits = new Map<number, number>();
  for (const device of devices) {
    if (String(device.category) !== 'light_switch') continue;
    const gang = device.gangCount ?? 0;
    if (gang < 1 || gang > 4) continue;
    gangUnits.set(gang, (gangUnits.get(gang) ?? 0) + 1);
  }

  const boq: BoqLine[] = [];
  if (architecture === 'knx_panel') {
    const panels = Math.max(1, new Set(rooms.map(r => r.floor)).size);
    boq.push({
      code: 'PS-KNX-PANEL',
      description: 'KNX panel enclosure with IP interface (bus power supply on its own line)',
      qty: panels,
      unit: 'PCS',
      derivation: `${panels} panel(s): one per floor (${[...new Set(rooms.map(r => r.floor))].join(', ')})`,
    });
    // One keypad per switch position, sized to the gangs that position controls.
    for (const [gang, qty] of [...gangUnits.entries()].sort((a, b) => a[0] - b[0])) {
      const keypad = getProductSkuDetails(protocol, hardware, 'light_switch', gang);
      boq.push({
        code: keypad.sku,
        description: keypad.title,
        qty,
        unit: 'PCS',
        derivation:
          `${qty} switch position(s) of ${gang} gang(s): one keypad at each position, ` +
          `${gang * 2} key(s) per keypad`,
      });
    }
    if (shutterCount > 0) {
      const shutterSku = getProductSkuDetails(protocol, hardware, 'shutter_switch', 0);
      boq.push({
        code: shutterSku.sku,
        description: shutterSku.title,
        qty: Math.ceil(shutterCount / 4),
        unit: 'PCS',
        derivation:
          `${shutterCount} electric blind/shutter(s) ÷ 4 drives per shutter actuator, ` +
          'on its own channel block, separate from lighting',
      });
    }
    for (const actuator of actuatorsFor(knxChannels)) {
      boq.push({
        code: `PS-KNX-ACT${actuator.size}`,
        description: `KNX switching actuator, ${actuator.size} channels`,
        qty: actuator.qty,
        unit: 'PCS',
        derivation: `${knxChannels} actuator channel(s) packed into ${actuator.size}-channel units`,
      });
    }
    boq.push({
      code: 'PS-KNX-PSU',
      description: 'Bus power supply, 640 mA',
      qty: busPowerSupplies,
      unit: 'PCS',
      derivation: `${busDevices} bus device(s) (${keypads} keypad + ${Math.ceil(knxChannels / 8)} actuator + 1 interface) ÷ 64 per supply`,
    });
    boq.push({
      code: 'PS-KNX-CABLE',
      description: 'KNX bus cable',
      qty: busCableMeters,
      unit: 'M',
      derivation: `${totalUnits} switch position(s) × ${averageRun.toFixed(1)} m average run from the panel × 1.25 routing allowance`,
    });
  } else {
    for (const room of rooms) {
      const byGang = new Map<number, number>();
      for (const device of room.devices) {
        if (device.category !== 'light_switch') continue;
        const gang = device.gangCount ?? 0;
        if (gang < 1 || gang > 4) continue;
        byGang.set(gang, (byGang.get(gang) ?? 0) + 1);
      }
      for (const [gang, qty] of [...byGang.entries()].sort((a, b) => a[0] - b[0])) {
        const sku = getProductSkuDetails(protocol, hardware, 'light_switch', gang);
        boq.push({
          code: sku.sku,
          description: sku.title,
          qty,
          unit: 'PCS',
          derivation: `${room.room}: ${qty} × ${gang}-gang switch(es) read from the drawing`,
        });
      }
    }
    if (shutterCount > 0) {
      const shutterSku = getProductSkuDetails(protocol, hardware, 'shutter_switch', 0);
      boq.push({
        code: shutterSku.sku,
        description: shutterSku.title,
        qty: shutterCount,
        unit: 'PCS',
        derivation:
          `${shutterCount} electric blind/shutter symbol(s) on the sheet, each its own module. ` +
          'Counted separately from lighting switches and never added to the gang total.',
      });
    }

    const infraQty = architecture === 'wifi' ? accessPointCount : gatewayCount;
    // One line per uplink: a wired coordinator and a wireless one are different parts.
    const infraLines: { connection: 'wired' | 'wireless'; qty: number }[] = [
      { connection: 'wired', qty: coordinatorsWired },
      { connection: 'wireless', qty: coordinatorsWireless },
    ];
    for (const line of infraLines) {
      if (line.qty <= 0) continue;
      const hubSku = getProductSkuDetails(protocol, hardware, 'gateway', 0, line.connection);
      boq.push({
        code: hubSku.sku,
        description: hubSku.title,
        qty: line.qty,
        unit: 'PCS',
        derivation:
          (architecture === 'wifi'
            ? `${totalUnits} device(s); ${infraQty} access point(s) from the coverage maths ` +
              `(capacity rule ${placement.devicesPerHub} device(s) per AP, best single point covers ${placement.recommendedCoveragePercent}%)`
            : `${totalUnits} device(s); ${infraQty} needed by mesh capacity and coverage ` +
              `(capacity rule ${placement.devicesPerHub}/unit, coverage ${placement.recommendedCoveragePercent}%)`) +
          ` · ${line.connection === 'wired' ? 'wired uplink' : 'wireless uplink'}`,
      });
    }
  }

  // A repeater is its own product with its own code, in every architecture: it extends the mesh
  // and switches nothing, so it never hides inside the module count.
  if (repeaterCount > 0) {
    const repeaterSku = getProductSkuDetails(protocol, hardware, 'repeater', 0);
    boq.push({
      code: repeaterSku.sku,
      description: repeaterSku.title,
      qty: repeaterCount,
      unit: 'PCS',
      derivation: `${repeaterCount} repeater(s) placed on the plan to carry the mesh; each one is a mains-powered router node and switches no load`,
    });
  }

  const notes: string[] = [
    `Architecture: ${
      architecture === 'knx_panel'
        ? 'KNX-style wired panel: keys on the bus, actuators and relays in a panel, no module behind each switch'
        : architecture === 'wifi'
        ? 'Wi-Fi: one module per switch plus access points placed by coverage'
        : 'Wireless mesh: one module behind each switch'
    }.`,
    `Positions are read from the drawing's own scale (drawing width ${(config.drawingScaleWidthMeters || 25).toFixed(1)} m).`,
    'Wall side is the nearest drawn line to each device, read from the sheet; it is approximate where the sheet does not draw walls clearly.',
    wallLabel ? `Coverage: ${wallLabel}` : '',
    'Shutters drawn as a window or wall element are not switch symbols, so they are not counted here; if this sheet has them, add them by hand.',
    ...placement.assumptions,
  ];

  return {
    protocol,
    hardware,
    architecture,
    rooms,
    totals: {
      units: totalUnits,
      gangs: totalGangs,
      modules: rooms.reduce((sum, room) => sum + room.modules, 0),
      keypads,
      actuatorChannels: knxChannels,
      accessPoints: accessPointCount,
      gateways: gatewayCount,
      coordinatorsWired,
      coordinatorsWireless,
      repeaters: repeaterCount,
      busCableMeters,
      busPowerSupplies,
      shutters: shutterCount,
      shutterChannels: shutterCount,
    },
    placements,
    accessPoints,
    hubPositions,
    // A line with nothing to buy is not a line: an empty project has no gateway to quote.
    boq: boq.filter(line => line.qty > 0),
    notes,
    placement,
  };
}
