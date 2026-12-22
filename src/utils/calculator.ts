import {
  DeviceDetection,
  DeviceCountSummary,
  DrawingFile,
  isLoadPoint,
  isSensor,
  MeshLink,
  RoomBreakdownRow,
  ZigbeeProjectConfig,
  ZigbeeHub,
} from '../types';
import { withoutDuplicateSheets } from './sheetIdentity';

/**
 * Only a permanently powered device can repeat a mesh. A battery sensor or an unclassified
 * symbol cannot, so it is not counted as a router (that used to inflate coverage).
 */
export function isMeshRouter(detection: DeviceDetection): boolean {
  // A repeater exists for no other reason than to carry the mesh, so it is always a router.
  if (detection.category === 'repeater') return true;
  if (!detection.isZigbeeRouter) return false;
  return (
    detection.category === 'light_switch' ||
    detection.category === 'shutter_switch' ||
    detection.category === 'ac_control'
  );
}

/**
 * Detections are stored as 0..1000 across the width and 0..1000 down the height of the page,
 * so one unit is a different number of metres vertically unless the page is square. This returns
 * the vertical scale factor (page height / width) for each drawing.
 */
export function verticalScaleByDrawing(drawings: DrawingFile[] = []): Record<string, number> {
  const map: Record<string, number> = {};
  drawings.forEach(drawing => {
    if (drawing.coordinateAspect && drawing.coordinateAspect > 0) {
      map[drawing.id] = drawing.coordinateAspect;
    } else if (drawing.imageWidth && drawing.imageHeight && drawing.imageWidth > 0) {
      map[drawing.id] = drawing.imageHeight / drawing.imageWidth;
    }
  });
  return map;
}

export function calculateDeviceSummaries(detections: DeviceDetection[]): DeviceCountSummary {
  const summary: DeviceCountSummary = {
    lighting: {
      oneGang: { units: 0, gangs: 0 },
      twoGang: { units: 0, gangs: 0 },
      threeGang: { units: 0, gangs: 0 },
      fourGang: { units: 0, gangs: 0 },
      otherGang: { units: 0, gangs: 0 },
      oneWay: { units: 0, gangs: 0 },
      twoWay: { units: 0, gangs: 0 },
      totalUnits: 0,
      totalGangs: 0,
    },
    shutters: {
      totalUnits: 0,
      breakdownByType: {},
    },
    acControls: {
      totalUnits: 0,
      breakdownByType: {},
    },
    gateways: {
      totalUnits: 0,
    },
    repeaters: {
      totalUnits: 0,
    },
    dimmers: {
      totalUnits: 0,
      doubleUnits: 0,
    },
    lightPoints: {
      socketUnits: 0,
      floorSocketUnits: 0,
    },
    sensors: {
      presence: 0,
      motion: 0,
      water: 0,
      gas: 0,
      totalUnits: 0,
      breakdownByType: {},
    },
    unclassified: {
      totalUnits: 0,
    },
    totals: {
      totalPhysicalDevices: 0,
      totalApproved: 0,
      totalUnreviewed: 0,
      totalFlagged: 0,
      fromDrawing: 0,
      byHand: 0,
    },
  };

  for (const item of detections) {
    // A light socket is a load point on the plan, not a smart device to supply.
    if (!isLoadPoint(item.category)) {
      summary.totals.totalPhysicalDevices++;
      // A count read from the drawing and a count put on it by hand are not the same claim, so
      // they are kept apart here and shown apart in the summary.
      if (item.source === 'manual') summary.totals.byHand++;
      else summary.totals.fromDrawing++;
    }

    if (item.status === 'approved') summary.totals.totalApproved++;
    else if (item.status === 'unreviewed') summary.totals.totalUnreviewed++;
    else if (item.status === 'flagged') summary.totals.totalFlagged++;

    if (item.category === 'light_switch') {
      summary.lighting.totalUnits++;

      const itemGangs =
        typeof item.gangCount === 'number' && Number.isFinite(item.gangCount) && item.gangCount > 0
          ? item.gangCount
          : 0;
      if (item.way === 'oneWay') {
        summary.lighting.oneWay.units++;
        summary.lighting.oneWay.gangs += itemGangs;
      } else if (item.way === 'twoWay') {
        summary.lighting.twoWay.units++;
        summary.lighting.twoWay.gangs += itemGangs;
      }

      switch (item.gangCount) {
        case 1:
          summary.lighting.oneGang.units++;
          summary.lighting.oneGang.gangs += 1;
          summary.lighting.totalGangs += 1;
          break;
        case 2:
          summary.lighting.twoGang.units++;
          summary.lighting.twoGang.gangs += 2;
          summary.lighting.totalGangs += 2;
          break;
        case 3:
          summary.lighting.threeGang.units++;
          summary.lighting.threeGang.gangs += 3;
          summary.lighting.totalGangs += 3;
          break;
        case 4:
          summary.lighting.fourGang.units++;
          summary.lighting.fourGang.gangs += 4;
          summary.lighting.totalGangs += 4;
          break;
        default:
          summary.lighting.otherGang.units++;
          if (item.gangCount && item.gangCount > 4) {
            summary.lighting.otherGang.gangs += item.gangCount;
            summary.lighting.totalGangs += item.gangCount;
          }
          break;
      }
    } else if (item.category === 'shutter_switch') {
      summary.shutters.totalUnits++;
      const typeKey = item.subType || 'Standard Roller Shutter';
      summary.shutters.breakdownByType[typeKey] = (summary.shutters.breakdownByType[typeKey] || 0) + 1;
    } else if (item.category === 'ac_control') {
      summary.acControls.totalUnits++;
      const typeKey = item.subType || 'Smart AC Thermostat';
      summary.acControls.breakdownByType[typeKey] = (summary.acControls.breakdownByType[typeKey] || 0) + 1;
    } else if (item.category === 'gateway') {
      summary.gateways.totalUnits++;
    } else if (item.category === 'repeater') {
      summary.repeaters.totalUnits++;
    } else if (item.category === 'dimmer') {
      summary.dimmers.totalUnits++;
    } else if (item.category === 'double_dimmer') {
      summary.dimmers.totalUnits++;
      summary.dimmers.doubleUnits++;
    } else if (item.category === 'presence_sensor') {
      summary.sensors.presence++;
      summary.sensors.totalUnits++;
      summary.sensors.breakdownByType[item.subType || 'Presence Sensor'] =
        (summary.sensors.breakdownByType[item.subType || 'Presence Sensor'] || 0) + 1;
    } else if (item.category === 'motion_sensor') {
      summary.sensors.motion++;
      summary.sensors.totalUnits++;
      summary.sensors.breakdownByType[item.subType || 'Motion Sensor'] =
        (summary.sensors.breakdownByType[item.subType || 'Motion Sensor'] || 0) + 1;
    } else if (item.category === 'water_sensor') {
      summary.sensors.water++;
      summary.sensors.totalUnits++;
      summary.sensors.breakdownByType[item.subType || 'Water Leak Sensor'] =
        (summary.sensors.breakdownByType[item.subType || 'Water Leak Sensor'] || 0) + 1;
    } else if (item.category === 'gas_sensor') {
      summary.sensors.gas++;
      summary.sensors.totalUnits++;
      summary.sensors.breakdownByType[item.subType || 'Gas Sensor'] =
        (summary.sensors.breakdownByType[item.subType || 'Gas Sensor'] || 0) + 1;
    } else if (item.category === 'light_socket') {
      summary.lightPoints.socketUnits++;
    } else if (item.category === 'floor_light_socket') {
      summary.lightPoints.floorSocketUnits++;
    } else {
      summary.unclassified.totalUnits++;
    }
  }

  return summary;
}

export function calculateRoomBreakdown(detections: DeviceDetection[]): RoomBreakdownRow[] {
  const roomMap: Record<string, RoomBreakdownRow> = {};

  for (const item of detections) {
    const roomName = (item.room || 'Unknown Room').trim() || 'Unknown Room';

    if (!roomMap[roomName]) {
      roomMap[roomName] = {
        room: roomName,
        oneGang: 0,
        twoGang: 0,
        threeGang: 0,
        fourGang: 0,
        otherGang: 0,
        shutters: 0,
        acControls: 0,
        gateways: 0,
        repeaters: 0,
        dimmers: 0,
        lightPoints: 0,
        sensors: 0,
        unclassified: 0,
        totalDevices: 0,
        totalLightingGangs: 0,
      };
    }

    const row = roomMap[roomName];
    row.totalDevices++;

    if (item.category === 'light_switch') {
      if (item.gangCount === 1) {
        row.oneGang++;
        row.totalLightingGangs += 1;
      } else if (item.gangCount === 2) {
        row.twoGang++;
        row.totalLightingGangs += 2;
      } else if (item.gangCount === 3) {
        row.threeGang++;
        row.totalLightingGangs += 3;
      } else if (item.gangCount === 4) {
        row.fourGang++;
        row.totalLightingGangs += 4;
      } else {
        row.otherGang++;
        if (item.gangCount && item.gangCount > 4) {
          row.totalLightingGangs += item.gangCount;
        }
      }
    } else if (item.category === 'shutter_switch') {
      row.shutters++;
    } else if (item.category === 'ac_control') {
      row.acControls++;
    } else if (item.category === 'gateway') {
      row.gateways++;
    } else if (item.category === 'repeater') {
      row.repeaters++;
    } else if (item.category === 'dimmer' || item.category === 'double_dimmer') {
      row.dimmers++;
    } else if (isSensor(item.category)) {
      row.sensors++;
    } else if (item.category === 'light_socket' || item.category === 'floor_light_socket') {
      row.lightPoints++;
    } else {
      row.unclassified++;
    }
  }

  // Sort by room name, keeping Unknown Room at the bottom
  return Object.values(roomMap).sort((a, b) => {
    if (a.room === 'Unknown Room') return 1;
    if (b.room === 'Unknown Room') return -1;
    return a.room.localeCompare(b.room);
  });
}

/**
 * A gateway drawn on the plan IS the coordinator. Nothing else has to be placed for the mesh
 * to be evaluated, so every gateway detection becomes a coordinator at its own coordinates.
 */
export function gatewayDetectionsAsHubs(detections: DeviceDetection[]): ZigbeeHub[] {
  return detections
    .filter(device => device.category === 'gateway' && device.x !== null && device.y !== null)
    .map(device => ({
      id: `hub-from-plan-${device.id}`,
      name:
        device.room && device.room !== 'Unknown Room'
          ? `${device.room} gateway (read from the drawing)`
          : 'Gateway read from the drawing',
      drawingId: device.drawingId,
      pageNumber: device.pageNumber || 1,
      floorId: device.floorId,
      x: device.x as number,
      y: device.y as number,
      model: 'Gateway read from the drawing',
      maxChildNodes: 128,
      // The symbol on the plan is the Ethernet gateway; a wireless uplink is set in the planner.
      connection: 'wired',
      ipOrLocationNotes: 'Found on the plan, not placed by hand in the planner',
    }));
}

export interface CoordinatorSet {
  /** Hand-placed hubs plus the gateways read from the drawings. */
  effectiveHubs: ZigbeeHub[];
  placedHubCount: number;
  detectedGatewayCount: number;
  coordinatorCount: number;
}

export function collectCoordinatorHubs(
  detections: DeviceDetection[],
  hubs: ZigbeeHub[]
): CoordinatorSet {
  const fromPlan = gatewayDetectionsAsHubs(detections);
  return {
    effectiveHubs: [...hubs, ...fromPlan],
    placedHubCount: hubs.length,
    detectedGatewayCount: fromPlan.length,
    coordinatorCount: hubs.length + fromPlan.length,
  };
}

/**
 * Calculates Zigbee RF Mesh Coverage, Link Quality, and Dead Zones.
 * Gateways read from the drawing count as coordinators, so a plan that already shows its
 * gateway is never reported as "0% covered, place a gateway".
 */
export function calculateZigbeeMeshStatus(
  detections: DeviceDetection[],
  config: ZigbeeProjectConfig,
  drawings: DrawingFile[] = []
) {
  const { indoorRadiusMeters, wallType, drawingScaleWidthMeters } = config;
  // A sheet uploaded twice is one sheet: its devices must not be counted twice.
  detections = withoutDuplicateSheets(detections, drawings);
  const coordinators = collectCoordinatorHubs(detections, config.hubs);
  // A gateway drawn on the plan IS the coordinator, so it is not a node that has to be covered:
  // counting it as a device made the mesh look 100% covered and gave it a parent of itself.
  const meshDevices = detections.filter(device => device.category !== 'gateway');

  // A page that carries devices but no coordinator is not "0% covered": the app already works out
  // the position it would put there, so coverage is reported for that position and labelled as
  // suggested. Without this the mesh screen said 0% while the bill of materials listed three
  // gateways for the same project.
  const floorOfDrawing = (drawingId: string | undefined) =>
    drawings.find(drawing => drawing.id === drawingId)?.floorId || drawingId || 'unassigned';
  const floorOfDevice = (device: DeviceDetection) => device.floorId || floorOfDrawing(device.drawingId);
  const floorsWithCoordinator = new Set(
    coordinators.effectiveHubs.map(hub => hub.floorId || floorOfDrawing(hub.drawingId))
  );
  // One coordinator per floor: the sheet with the most devices on that floor carries the position.
  const byFloor = new Map<string, DeviceDetection[]>();
  for (const device of meshDevices) {
    if (device.x === null || device.y === null) continue;
    const floor = floorOfDevice(device);
    const list = byFloor.get(floor);
    if (list) list.push(device);
    else byFloor.set(floor, [device]);
  }
  const suggestedHubs: ZigbeeHub[] = [];
  for (const [floor, floorDevices] of byFloor) {
    if (floorsWithCoordinator.has(floor)) continue;
    // Put the point on the floor's busiest sheet, where most of its devices are.
    const perSheet = new Map<string, DeviceDetection[]>();
    for (const device of floorDevices) {
      const key = `${device.drawingId}:${device.pageNumber || 1}`;
      const list = perSheet.get(key);
      if (list) list.push(device);
      else perSheet.set(key, [device]);
    }
    const busiest = [...perSheet.entries()].sort((a, b) => b[1].length - a[1].length)[0];
    if (!busiest) continue;
    const group = busiest[1];
    const separator = busiest[0].lastIndexOf(':');
    const drawingId = busiest[0].slice(0, separator);
    const pageNumber = Number(busiest[0].slice(separator + 1)) || 1;
    // The middle of the devices: the same starting point the placement model uses.
    const x = Math.round(group.reduce((sum, d) => sum + (d.x as number), 0) / group.length);
    const y = Math.round(group.reduce((sum, d) => sum + (d.y as number), 0) / group.length);
    suggestedHubs.push({
      id: `hub-suggested-${floor}-${pageNumber}`,
      name: 'Suggested gateway position (not placed)',
      drawingId,
      pageNumber,
      floorId: group[0].floorId,
      x,
      y,
      model: 'Suggested by the coverage model',
      maxChildNodes: 64,
      ipOrLocationNotes: 'Suggested position: place it in the planner to make it real',
    });
  }
  const hubs = [...coordinators.effectiveHubs, ...suggestedHubs];

  // Wall attenuation factor reduces effective radius
  const wallFactor =
    wallType === 'concrete_brick' ? 0.8 : wallType === 'drywall_gypsum' ? 0.95 : 1.1;
  const effectiveRadiusMeters = indoorRadiusMeters * wallFactor;

  // Real meters per normalized coordinate unit (1000 width = drawingScaleWidthMeters)
  const metersPerUnit = drawingScaleWidthMeters / 1000;
  const verticalScale = verticalScaleByDrawing(drawings);
  const scaleFor = (drawingId: string) => verticalScale[drawingId] ?? 1;

  // Effective normalized radius
  const normalizedRadius = effectiveRadiusMeters / metersPerUnit;

  let inRangeCount = 0;
  let deadZoneCount = 0;
  // Devices on a sheet that carries no coordinator at all are not dead zones: they are waiting for
  // a gateway. Counting them as dead zones put a warning on a plan where everything was covered.
  let awaitingCoordinatorCount = 0;

  // ---------------------------------------------------------------------------------------------
  // The mesh tree: what every device actually reads from.
  //
  // The rule he gave: a repeater connects to the hub or to the nearest switch; a switch connects to
  // the hub, and when it is too far it connects to another switch or to a repeater. So each device
  // gets one named parent, the hop count is the parent's hop plus one, and the tree grows outwards
  // from the gateway one level at a time. It no longer takes whichever of "distance to hub" and
  // "0.9 x distance to a router" happened to be smaller, which gave a hop number with no link.
  // ---------------------------------------------------------------------------------------------
  const sheetKey = (item: { drawingId: string; pageNumber?: number }) =>
    `${item.drawingId}:${item.pageNumber || 1}`;
  const sheetDevices = new Map<string, DeviceDetection[]>();
  for (const device of meshDevices) {
    if (device.x === null || device.y === null) continue;
    const key = sheetKey(device);
    const list = sheetDevices.get(key);
    if (list) list.push(device);
    else sheetDevices.set(key, [device]);
  }

  interface TreeNode {
    id: string;
    kind: 'hub' | 'switch' | 'repeater';
    label: string;
    x: number;
    y: number;
    hop: number;
    estimated: boolean;
  }

  const meshLabels = new Map<string, string>();
  const treeNodeOf = new Map<string, TreeNode>();
  const parentOfDevice = new Map<string, { node: TreeNode; distanceMeters?: number; estimated: boolean }>();
  const meshLinks: MeshLink[] = [];

  const metresBetween = (
    a: { x: number; y: number },
    b: { x: number; y: number },
    drawingId: string
  ) => {
    const dyScale = metersPerUnit * scaleFor(drawingId);
    const dx = (a.x - b.x) * metersPerUnit;
    const dy = (a.y - b.y) * dyScale;
    return Math.sqrt(dx * dx + dy * dy);
  };

  const readingOrder = (list: DeviceDetection[]) =>
    [...list].sort(
      (a, b) =>
        (a.y as number) - (b.y as number) ||
        (a.x as number) - (b.x as number) ||
        a.id.localeCompare(b.id)
    );

  // Short names, numbered per sheet in reading order, so "SW 3" on the drawing is "SW 3" in the panel.
  for (const [, list] of sheetDevices) {
    let switches = 0;
    let repeaters = 0;
    let nodes = 0;
    for (const device of readingOrder(list)) {
      if (device.category === 'gateway') continue;
      if (device.category === 'repeater') {
        repeaters += 1;
        meshLabels.set(device.id, `RPT ${repeaters}`);
      } else if (isMeshRouter(device)) {
        switches += 1;
        meshLabels.set(device.id, `SW ${switches}`);
      } else {
        nodes += 1;
        meshLabels.set(device.id, `NODE ${nodes}`);
      }
    }
  }

  const hubLabel = (hub: ZigbeeHub, index: number): string => {
    if (hub.id.startsWith('hub-suggested')) return `GW ${index + 1} (suggested)`;
    if (hub.id.startsWith('hub-from-plan')) return `GW ${index + 1} (on the plan)`;
    const name = (hub.name || '').trim();
    return name.length > 0 ? name : `GW ${index + 1}`;
  };

  for (const [key, list] of sheetDevices) {
    const first = list[0];
    const drawingId = first.drawingId;
    const pageNumber = first.pageNumber || 1;
    const sheetHubs = hubs.filter(
      hub => hub.drawingId === drawingId && (hub.pageNumber || 1) === pageNumber
    );
    const hubNodes: TreeNode[] = sheetHubs.map((hub, index) => ({
      id: hub.id,
      kind: 'hub',
      label: hubLabel(hub, index),
      x: hub.x,
      y: hub.y,
      hop: 0,
      estimated: hub.id.startsWith('hub-suggested'),
    }));

    const ordered = readingOrder(list);
    const byId = new Map(ordered.map(device => [device.id, device]));
    const remaining = new Set(ordered.map(device => device.id));
    let assigned: TreeNode[] = [...hubNodes];

    // One pass per hop level. Within a pass every device picks its parent from the nodes that were
    // already reachable before the pass, so a device never attaches to something that only became
    // reachable in the same round, and the result does not depend on array order.
    for (let pass = 0; pass < 8 && remaining.size > 0; pass++) {
      const snapshot = [...assigned];
      if (snapshot.length === 0) break;
      const candidates = [...remaining]
        .map(id => byId.get(id)!)
        .sort((a, b) => {
          const nearest = (device: DeviceDetection) =>
            Math.min(...snapshot.map(node => metresBetween(device as { x: number; y: number }, node, drawingId)));
          const delta = nearest(a) - nearest(b);
          return delta !== 0 ? delta : a.id.localeCompare(b.id);
        });

      const added: TreeNode[] = [];
      for (const device of candidates) {
        const isRepeater = device.category === 'repeater';
        let best: { node: TreeNode; distance: number } | null = null;
        for (const node of snapshot) {
          // A repeater reads from the gateway or from a switch; never from another repeater.
          if (isRepeater && node.kind === 'repeater') continue;
          const distance = metresBetween(device as { x: number; y: number }, node, drawingId);
          if (distance > effectiveRadiusMeters) continue;
          if (
            !best ||
            node.hop < best.node.hop ||
            (node.hop === best.node.hop && distance < best.distance)
          ) {
            best = { node, distance };
          }
        }
        if (!best) continue;

        const label = meshLabels.get(device.id) || device.id;
        parentOfDevice.set(device.id, {
          node: best.node,
          // A suggested gateway sits on the centroid of the devices, so the distance to it is not a
          // measurement: the link is shown, the metres are not.
          distanceMeters: best.node.estimated ? undefined : best.distance,
          estimated: best.node.estimated,
        });
        treeNodeOf.set(device.id, {
          id: device.id,
          kind: isRepeater ? 'repeater' : 'switch',
          label,
          x: device.x as number,
          y: device.y as number,
          hop: best.node.hop + 1,
          estimated: best.node.estimated,
        });
        meshLinks.push({
          parentId: best.node.id,
          parentLabel: best.node.label,
          parentKind: best.node.kind,
          childId: device.id,
          childLabel: label,
          hop: best.node.hop + 1,
          drawingId,
          pageNumber,
          x1: best.node.x,
          y1: best.node.y,
          x2: device.x as number,
          y2: device.y as number,
          dead: false,
          estimated: best.node.estimated,
        });
        added.push(treeNodeOf.get(device.id)!);
        remaining.delete(device.id);
      }

      if (added.length === 0) break;
      assigned = [...assigned, ...added];
    }

    // A device left over on this sheet is served by the floor's coordinator on another sheet. The
    // two sheets are separate coordinate spaces, so no link is drawn: it is an estimate, and the
    // screen and the report both say so.
    if (remaining.size > 0) {
      const floor = first.floorId || floorOfDrawing(drawingId);
      const floorHub = hubs.find(
        hub =>
          (hub.floorId || floorOfDrawing(hub.drawingId)) === floor &&
          !(hub.drawingId === drawingId && (hub.pageNumber || 1) === pageNumber)
      );
      if (floorHub) {
        const index = hubs.indexOf(floorHub);
        const node: TreeNode = {
          id: floorHub.id,
          kind: 'hub',
          label: hubLabel(floorHub, index),
          x: floorHub.x,
          y: floorHub.y,
          hop: 1,
          estimated: true,
        };
        for (const id of remaining) {
          const device = byId.get(id)!;
          parentOfDevice.set(id, { node, estimated: true });
          treeNodeOf.set(id, {
            id,
            kind: device.category === 'repeater' ? 'repeater' : 'switch',
            label: meshLabels.get(id) || id,
            x: device.x as number,
            y: device.y as number,
            hop: 2,
            estimated: true,
          });
        }
      }
    }

    void key;
  }

  // Map each device to the node it reads from, and to the signal on that link.
  const evaluatedDetections = meshDevices.map(device => {
    if (device.x === null || device.y === null) {
      return {
        ...device,
        zigbeeSignalLevel: undefined,
        distanceToHubOrRouterMeters: undefined,
        meshHopCount: undefined,
      };
    }

    // Distance to nearest hub
    let minDistanceToHub = Infinity;

    for (const hub of hubs) {
      if (hub.drawingId !== device.drawingId || hub.pageNumber !== device.pageNumber) continue;
      const dyScale = metersPerUnit * scaleFor(device.drawingId);
      const dx = (device.x - hub.x) * metersPerUnit;
      const dy = (device.y - hub.y) * dyScale;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < minDistanceToHub) {
        minDistanceToHub = dist;
      }
    }

    // Also check distance to nearest Zigbee Router (mains powered switch)
    let minDistanceToRouter = Infinity;
    for (const other of meshDevices) {
      if (other.id === device.id) continue;
      if (!isMeshRouter(other)) continue;
      if (other.x === null || other.y === null) continue;
      if (other.drawingId !== device.drawingId || other.pageNumber !== device.pageNumber) continue;

      const dyScale = metersPerUnit * scaleFor(device.drawingId);
      const dx = (device.x - other.x) * metersPerUnit;
      const dy = (device.y - other.y) * dyScale;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < minDistanceToRouter) {
        minDistanceToRouter = dist;
      }
    }

    // A mesh router only helps when a gateway on this page is coordinating it. With no
    // gateway placed, nothing is connected, so the device is unreachable however close a
    // mains switch happens to be.
    const hasHubOnPage = hubs.some(
      hub => hub.drawingId === device.drawingId && hub.pageNumber === device.pageNumber
    );
    // A floor's coordinator serves the whole floor, so a device on another sheet of the same floor
    // is reached by it even though the two sheets are separate coordinate spaces. That is an
    // estimate from the floor plan, not a measured distance, and the screen says so.
    const hasHubOnFloor = hubs.some(
      hub => (hub.floorId || floorOfDrawing(hub.drawingId)) === floorOfDevice(device)
    );
    const effectiveDistance = hasHubOnPage
      ? Math.min(minDistanceToHub, minDistanceToRouter * 0.9)
      : hasHubOnFloor
      ? effectiveRadiusMeters * 0.5
      : Infinity;

    let signalLevel: 'strong' | 'good' | 'marginal' | 'unreachable' = 'unreachable';

    // The signal is the quality of the link the device actually has, not a band picked from a
    // distance to something it is not connected to. A device with no parent is a dead zone.
    const tree = treeNodeOf.get(device.id);
    const parent = parentOfDevice.get(device.id);
    if (parent && parent.distanceMeters !== undefined) {
      const link = parent.distanceMeters;
      signalLevel =
        link <= effectiveRadiusMeters * 0.5
          ? 'strong'
          : link <= effectiveRadiusMeters * 0.8
          ? 'good'
          : 'marginal';
    } else if (parent) {
      // A link to a coordinator on another sheet of the floor: estimated, so it is never "strong".
      signalLevel = 'good';
    } else {
      signalLevel = 'unreachable';
    }

    const isConnected = signalLevel !== 'unreachable';
    if (isConnected) inRangeCount++;
    else if (!hasHubOnPage && !hasHubOnFloor) awaitingCoordinatorCount++;
    else deadZoneCount++;

    const linkDistance =
      parent && parent.distanceMeters !== undefined ? Math.round(parent.distanceMeters * 10) / 10 : undefined;

    return {
      ...device,
      zigbeeSignalLevel: signalLevel,
      distanceToHubOrRouterMeters: linkDistance,
      meshHopCount: tree ? tree.hop : 0,
      meshLabel: meshLabels.get(device.id),
      meshParent: parent
        ? {
            kind: parent.node.kind,
            id: parent.node.id,
            label: parent.node.label,
            distanceMeters: linkDistance,
            estimated: parent.estimated || undefined,
          }
        : undefined,
    };
  });

  const totalDevices = meshDevices.length;
  const coveragePercentage = totalDevices > 0 ? Math.round((inRangeCount / totalDevices) * 100) : 0;
  const maxNodesPerHub = hubs.length > 0 ? hubs[0].maxChildNodes : 100;
  const recommendedHubs =
    totalDevices > 0
      ? Math.max(1, Math.ceil(totalDevices / maxNodesPerHub), coordinators.coordinatorCount + suggestedHubs.length)
      : 0;

  const parents = [...parentOfDevice.values()];
  const meshStats = {
    /** Longest chain from a coordinator to a device, in hops. */
    depth: treeNodeOf.size > 0 ? Math.max(...[...treeNodeOf.values()].map(node => node.hop)) : 0,
    directToHub: parents.filter(entry => entry.node.kind === 'hub').length,
    viaSwitch: parents.filter(entry => entry.node.kind === 'switch').length,
    viaRepeater: parents.filter(entry => entry.node.kind === 'repeater').length,
    repeaters: meshDevices.filter(device => device.category === 'repeater').length,
    /** Placed devices the model could not attach to anything. */
    unparented: evaluatedDetections.filter(device => !device.meshParent).length,
    estimatedLinks: parents.filter(entry => entry.estimated).length,
  };

  return {
    evaluatedDetections,
    /** Every parent-child link of the mesh tree, for drawing the real hops on the plan. */
    meshLinks,
    meshStats,
    totalDevices,
    inRangeCount,
    deadZoneCount,
    coveragePercentage,
    awaitingCoordinatorCount,
    recommendedHubs,
    currentHubsCount: hubs.length,
    placedHubCount: coordinators.placedHubCount,
    detectedGatewayCount: coordinators.detectedGatewayCount,
    coordinatorCount: coordinators.coordinatorCount,
    /** Coordinators that are only a suggested position so far. */
    suggestedCoordinatorCount: suggestedHubs.length,
    effectiveHubs: hubs,
    effectiveRadiusMeters: Math.round(effectiveRadiusMeters * 10) / 10,
    normalizedRadius,
  };
}

export function calculateFloorBreakdown(
  floors: import('../types').Floor[] | undefined,
  detections: DeviceDetection[],
  drawings: import('../types').DrawingFile[],
  hubs: ZigbeeHub[] = []
): import('../types').FloorBreakdownRow[] {
  detections = withoutDuplicateSheets(detections, drawings);
  const floorList = (floors && floors.length > 0)
    ? [...floors].sort((a, b) => a.level - b.level)
    : [
        {
          id: 'ground-floor',
          name: 'Ground Floor (Story 0)',
          level: 0,
          drawingIds: drawings.map(d => d.id),
        },
      ];

  // Map drawing ID -> floor ID
  const drawingToFloorMap: Record<string, string> = {};
  drawings.forEach(d => {
    if (d.floorId) drawingToFloorMap[d.id] = d.floorId;
  });
  floorList.forEach(f => {
    f.drawingIds.forEach(did => {
      drawingToFloorMap[did] = f.id;
    });
  });

  const breakdownRows: import('../types').FloorBreakdownRow[] = floorList.map(floor => {
    // Floor detections: match either detection.floorId === floor.id OR drawingId belongs to this floor
    const floorDetections = detections.filter(d => {
      if (d.floorId === floor.id) return true;
      if (!d.floorId && drawingToFloorMap[d.drawingId] === floor.id) return true;
      // If single floor and nothing matched, assign here
      if (floorList.length === 1) return true;
      return false;
    });

    const floorHubs = hubs.filter(h => {
      if (h.floorId === floor.id) return true;
      if (!h.floorId && drawingToFloorMap[h.drawingId] === floor.id) return true;
      if (floorList.length === 1) return true;
      return false;
    });

    // A drawing with no floor assigned still belongs to the only floor of a single-story
    // project, which is how detections are counted too. Without this the report showed
    // "0 dwg" for a project that had a drawing on that floor.
    const floorDrawings = drawings.filter(drawing => {
      if (drawing.floorId) return drawing.floorId === floor.id;
      if (floor.drawingIds.includes(drawing.id)) return true;
      if (drawingToFloorMap[drawing.id]) return drawingToFloorMap[drawing.id] === floor.id;
      return floorList.length === 1;
    });

    let oneG = 0;
    let twoG = 0;
    let threeG = 0;
    let fourG = 0;
    let otherG = 0;
    let totalLightSwitches = 0;
    let totalLightingGangs = 0;
    let shutters = 0;
    let acControls = 0;
    let gateways = 0;
    let repeaters = 0;
    let dimmers = 0;
    let lightPoints = 0;
    let sensors = 0;
    let unclassified = 0;

    for (const d of floorDetections) {
      if (d.category === 'light_switch') {
        totalLightSwitches++;
        if (d.gangCount === 1) {
          oneG++;
          totalLightingGangs += 1;
        } else if (d.gangCount === 2) {
          twoG++;
          totalLightingGangs += 2;
        } else if (d.gangCount === 3) {
          threeG++;
          totalLightingGangs += 3;
        } else if (d.gangCount === 4) {
          fourG++;
          totalLightingGangs += 4;
        } else {
          otherG++;
          if (d.gangCount && d.gangCount > 4) {
            totalLightingGangs += d.gangCount;
          }
        }
      } else if (d.category === 'shutter_switch') {
        shutters++;
      } else if (d.category === 'ac_control') {
        acControls++;
      } else if (d.category === 'gateway') {
        gateways++;
      } else if (d.category === 'repeater') {
        repeaters++;
      } else if (d.category === 'dimmer' || d.category === 'double_dimmer') {
        dimmers++;
      } else if (isSensor(d.category)) {
        sensors++;
      } else if (d.category === 'light_socket' || d.category === 'floor_light_socket') {
        lightPoints++;
      } else {
        unclassified++;
      }
    }

    return {
      floorId: floor.id,
      floorName: floor.name,
      level: floor.level,
      drawingCount: floorDrawings.length,
      drawingNames: floorDrawings.map(drawing => drawing.name),
      oneGang: oneG,
      twoGang: twoG,
      threeGang: threeG,
      fourGang: fourG,
      otherGang: otherG,
      totalLightSwitches,
      totalLightingGangs,
      shutters,
      acControls,
      gateways,
      repeaters,
      dimmers,
      lightPoints,
      sensors,
      unclassified,
      totalDevices: floorDetections.filter(d => !isLoadPoint(d.category)).length,
      zigbeeHubs: floorHubs.length + gateways,
    };
  });

  return breakdownRows;
}

