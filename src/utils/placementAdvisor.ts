/**
 * Local RF placement advice for Zigbee and Wi-Fi.
 *
 * Pure geometry: no network, no API. It answers the three questions a site engineer
 * actually asks before a first fix:
 *
 *   1. Where do I put the gateway / access point?
 *   2. Which devices will not reach it?
 *   3. What do I move or add?
 *
 * Basis (all of it visible to the user in `assumptions`):
 *  - distance is measured in metres using the drawing's own width
 *    (`zigbeeConfig.drawingScaleWidthMeters`, i.e. 1000 normalised units = that many metres),
 *  - reach is the planner's indoor radius times a wall factor for the chosen wall type,
 *  - on a mesh (Zigbee / Thread) a device can also reach the gateway through a nearby
 *    mains-powered switch acting as a router, at 90% of its own reach,
 *  - on Wi-Fi there is no routing between switches, so only the distance to the access
 *    point counts,
 *  - walls are NOT read from the plan. The wall type is applied as one blanket attenuation
 *    factor, which is why the output calls out the devices sitting in the outer band where
 *    a single wall decides the outcome.
 */
import { DeviceDetection, DrawingFile, SmartProtocol, ZigbeeHub, ZigbeeProjectConfig } from '../types';
import { SMART_PROTOCOLS } from '../services/smartHardwareConfig';
import { withoutDuplicateSheets } from './sheetIdentity';
import { collectCoordinatorHubs, isMeshRouter, verticalScaleByDrawing } from './calculator';

export interface PlacementDeviceIssue {
  id: string;
  label: string;
  room: string;
  pageNumber: number;
  drawingName?: string;
  distanceMeters: number | null;
  why: string;
}

export interface PlacementPosition {
  drawingId: string;
  drawingName?: string;
  pageNumber: number;
  x: number;
  y: number;
  devicesCovered: number;
  totalDevices: number;
  /** Furthest device that reaches the coordinator directly, in metres. */
  worstCaseMeters?: number | null;
  /** Reach left at that furthest direct device: the number that decides if it holds. */
  marginMeters?: number | null;
  /** How many devices reach the coordinator directly, inside the in-wall reach. */
  directDevices?: number;
  /** How many only reach it through a mains-powered switch acting as a repeater. */
  hoppedDevices?: number;
  /** Furthest straight-line distance among the devices that need a repeater. */
  hoppedFurthestMeters?: number | null;
  /** Plain sentence saying why this point was chosen, printed next to the marker. */
  reason?: string;
}

export interface PlacementRecommendation {
  protocol: SmartProtocol;
  protocolLabel: string;
  hubTypeName: string;
  usesMeshRouting: boolean;
  wallFactor: number;
  effectiveRadiusMeters: number;
  hubsPlaced: number;
  /** Gateways found on the drawings; they count as coordinators. */
  detectedGatewayCount: number;
  hubsNeeded: number;
  devicesPerHub: number;
  currentCoveragePercent: number;
  recommendedCoveragePercent: number;
  bestPosition: PlacementPosition | null;
  /** True when the page the best position belongs to already has a gateway drawn on it. */
  bestPageHasGatewayFromPlan: boolean;
  extraPositions: PlacementPosition[];
  outOfRange: PlacementDeviceIssue[];
  marginal: PlacementDeviceIssue[];
  actions: string[];
  assumptions: string[];
}

const WALL_FACTORS: Record<string, { mesh: number; wifi: number }> = {
  concrete_brick: { mesh: 0.8, wifi: 0.65 },
  drywall_gypsum: { mesh: 0.95, wifi: 0.85 },
  open_plan: { mesh: 1.1, wifi: 1.1 },
};

const WALL_LABELS: Record<string, string> = {
  concrete_brick: 'concrete / brick',
  drywall_gypsum: 'drywall / gypsum',
  open_plan: 'open layout',
};

/**
 * An access point or a gateway is never mounted in free air: it sits in a wall box or a ceiling
 * back-box, and the box plus the wall it is set into costs a few dB before the signal leaves the
 * room it is in. That is modelled here as a further factor on the reach, applied on top of the
 * wall-type factor, and it is printed as an assumption so nobody mistakes it for a measurement.
 */
const IN_WALL_FACTOR: Record<'mesh' | 'wifi', number> = { mesh: 0.85, wifi: 0.8 };

function protocolUsesMesh(protocol: SmartProtocol): boolean {
  // Thread is the same 802.15.4 mesh as Zigbee. Matter runs over Thread or Wi-Fi; treat it as
  // the mesh case because that is how it is specified on these projects.
  return protocol === 'zigbee' || protocol === 'thread' || protocol === 'matter';
}

function protocolForRadius(protocol: SmartProtocol): SmartProtocol {
  return protocolUsesMesh(protocol) ? 'zigbee' : 'wifi';
}

function labelFor(device: DeviceDetection): string {
  return device.subType || device.category;
}

interface Group {
  key: string;
  drawingId: string;
  pageNumber: number;
  devices: DeviceDetection[];
}

function groupByPage(devices: DeviceDetection[]): Group[] {
  const groups = new Map<string, Group>();
  for (const device of devices) {
    if (device.x === null || device.y === null) continue;
    const pageNumber = device.pageNumber || 1;
    const key = `${device.drawingId}#${pageNumber}`;
    if (!groups.has(key)) {
      groups.set(key, { key, drawingId: device.drawingId, pageNumber, devices: [] });
    }
    groups.get(key)!.devices.push(device);
  }
  return Array.from(groups.values());
}

interface Point {
  x: number;
  y: number;
}

function distanceMeters(
  a: Point,
  b: Point,
  metersPerUnit: number,
  verticalScale: number = 1
): number {
  const dx = (a.x - b.x) * metersPerUnit;
  const dy = (a.y - b.y) * metersPerUnit * verticalScale;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Walls, read from the drawing's own linework: every long line on the sheet is a wall or a
 * partition, and a signal that crosses one loses power before it arrives. Thickness is not in the
 * file, so the loss is per wall of the chosen type, which is stated as an assumption.
 */
export interface WallSegment {
  a: [number, number];
  b: [number, number];
}

const WALL_LOSS_DB: Record<string, number> = {
  concrete_brick: 7,
  drywall_gypsum: 3,
  open_plan: 4,
};

function sideOf(a: Point, b: Point, c: [number, number]): number {
  return (b.x - a.x) * (c[1] - a.y) - (b.y - a.y) * (c[0] - a.x);
}

function segmentsCross(p1: Point, p2: Point, q1: [number, number], q2: [number, number]): boolean {
  const q1p: Point = { x: q1[0], y: q1[1] };
  const q2p: Point = { x: q2[0], y: q2[1] };
  const d1 = sideOf(p1, p2, q1);
  const d2 = sideOf(p1, p2, q2);
  const d3 = sideOf(q1p, q2p, [p1.x, p1.y]);
  const d4 = sideOf(q1p, q2p, [p2.x, p2.y]);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

/**
 * How many walls sit between two points, and what they cost in dB.
 *
 * A wall on a plan is two parallel lines (its two faces), so a straight path crosses it twice a few
 * centimetres apart. Crossings closer together than WALL_FACE_MERGE along the path count as one.
 */
/** Extra loss through a closed door or a partition into a small room, in dB. */
const DOOR_LOSS_DB = 6;

const WALL_FACE_MERGE = 0.35; // metres between the two faces of the same wall

function wallsBetween(
  from: Point,
  to: Point,
  walls: WallSegment[],
  wallKey: string,
  metresPerUnit: number = 0.025
): { count: number; lossDb: number } {
  const perWall = WALL_LOSS_DB[wallKey] ?? WALL_LOSS_DB.concrete_brick;
  const hits: number[] = [];
  for (const wall of walls) {
    if (!segmentsCross(from, to, wall.a, wall.b)) continue;
    const mx = (wall.a[0] + wall.b[0]) / 2;
    const my = (wall.a[1] + wall.b[1]) / 2;
    hits.push(Math.hypot((mx - from.x) * metresPerUnit, (my - from.y) * metresPerUnit));
  }
  hits.sort((a, b) => a - b);
  let count = 0;
  let last = -Infinity;
  for (const hit of hits) {
    if (hit - last > WALL_FACE_MERGE) {
      count += 1;
      last = hit;
    }
  }
  return { count, lossDb: count * perWall };
}

/** Reach left after the walls on the way: range falls with 10^(-dB/20). */
function reachAfterWalls(radius: number, lossDb: number): number {
  return radius * Math.pow(10, -lossDb / 20);
}

/**
 * Is this point inside the building? A ray cast to the right of the point crosses an odd number of
 * wall lines when it starts inside the outline. Without it the search happily puts a gateway on the
 * blank paper outside the flat, which is exactly where nobody mounts one.
 */
function insideEnvelope(point: Point, walls: WallSegment[]): boolean {
  if (walls.length === 0) return true;
  const far: Point = { x: 1010, y: point.y };
  let crossings = 0;
  for (const wall of walls) {
    if (segmentsCross(point, far, wall.a, wall.b)) crossings += 1;
  }
  return crossings % 2 === 1;
}

/**
 * Rooms the drawing names, so a gateway is not put in a bathroom. A point belongs to the room whose
 * printed name is nearest to it, which is how a plan reads without room polygons.
 */
const WET_ROOM = /(bath|toilet|\bwc\b|kitchen|laundry|shower|store|pantry|حمام|مطبخ|تواليت|مخزن)/i;
const CIRCULATION_ROOM = /(hall|corridor|lobby|passage|stair|riser|entry|طرقة|صاعد|مدخل|كوريدور)/i;

/**
 * Free space around a point: the distance to the nearest wall. A bathroom or a store is a small
 * closed cell, so a point in one has very little clearance; a hall or a living area has more. The
 * drawing used here has no room names on it, so this is the proxy for "not in a wet room".
 */
function clearanceMetres(point: Point, walls: WallSegment[], metresPerUnit: number): number {
  let nearest = Infinity;
  for (const wall of walls) {
    const ax = wall.a[0];
    const ay = wall.a[1];
    const dx = wall.b[0] - ax;
    const dy = wall.b[1] - ay;
    const lengthSquared = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((point.x - ax) * dx + (point.y - ay) * dy) / lengthSquared));
    const distance = Math.hypot(point.x - (ax + t * dx), point.y - (ay + t * dy));
    if (distance < nearest) nearest = distance;
  }
  return Number.isFinite(nearest) ? nearest * metresPerUnit : Infinity;
}

/**
 * A plan's text layer also carries the legend ("SINGLE SOCKET OUTLET", "AT HEIGHT 30 cm", "FB"), and
 * naming a room after one of those reads as nonsense, so only text that can be a room name is used.
 */
const NOT_A_ROOM_NAME =
  /(outlet|height|legend|socket|camera|speaker|floor box|board|thermostat|intercom|module|indicated|typical|detail|drawing|scale|sheet|notes|signature|revision|plan|electrical|layout|title|block|f\.f\.l|^fb$|^wp$|^tv$|^data$|^rev$|^date$)/i;

function roomAt(point: Point, labels: { text: string; x: number; y: number }[]) {
  let best: { text: string; x: number; y: number } | null = null;
  let bestDistance = Infinity;
  for (const label of labels) {
    if (label.text.trim().length < 4) continue;
    if (NOT_A_ROOM_NAME.test(label.text)) continue;
    const distance = Math.hypot(label.x - point.x, label.y - point.y);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = label;
    }
  }
  return best;
}

/**
 * Mesh repeaters, as a graph: two mains-powered devices within repeat range of each other can
 * carry each other's traffic. Coverage is then connectivity to the coordinator, not "some router
 * is near me" — the earlier version claimed a single gateway covered everything because every
 * switch had a neighbour within reach, which says nothing about a path back to the gateway.
 */
function meshLinks(
  devices: DeviceDetection[],
  radius: number,
  metersPerUnit: number,
  verticalScale: number,
  usesMesh: boolean
): number[][] {
  const links: number[][] = devices.map(() => []);
  if (!usesMesh) return links;
  const hop = radius * 0.9;
  devices.forEach((device, i) => {
    devices.forEach((other, j) => {
      if (i === j) return;
      if (!isMeshRouter(other)) return;
      if (other.x === null || other.y === null) return;
      if (distanceMeters(device as Point, other as Point, metersPerUnit, verticalScale) <= hop) {
        links[i].push(j);
      }
    });
  });
  return links;
}

interface CoverageResult {
  covered: boolean[];
  coveredCount: number;
  /** Distance to the coordinator for a direct device, or to its nearest coordinator for a hopped one. */
  metres: number[];
}

/**
 * What a set of coordinators reaches: every device within reach of one of them, plus (on a mesh)
 * everything reachable from those through the repeater graph.
 */
function coverageFrom(
  positions: Point[],
  devices: DeviceDetection[],
  links: number[][],
  radius: number,
  metersPerUnit: number,
  verticalScale: number,
  walls: WallSegment[] = [],
  wallKey: string = 'concrete_brick'
): CoverageResult {
  const covered: boolean[] = devices.map(() => false);
  const metres: number[] = devices.map(() => Infinity);
  const queue: number[] = [];

  devices.forEach((device, index) => {
    let nearest = Infinity;
    let direct = false;
    for (const position of positions) {
      const dist = distanceMeters(position, device as Point, metersPerUnit, verticalScale);
      if (dist < nearest) nearest = dist;
      const loss = walls.length > 0 ? wallsBetween(position, device as Point, walls, wallKey).lossDb : 0;
      const allowed = walls.length > 0 ? reachAfterWalls(radius, loss) : radius;
      if (dist <= allowed) direct = true;
    }
    metres[index] = nearest;
    if (direct) {
      covered[index] = true;
      queue.push(index);
    }
  });

  while (queue.length > 0) {
    const i = queue.pop() as number;
    for (const j of links[i] || []) {
      if (!covered[j]) {
        covered[j] = true;
        queue.push(j);
      }
    }
  }

  return { covered, coveredCount: covered.filter(Boolean).length, metres };
}

/**
 * How far the walls are from a point in every direction, as the largest of the nearest hits.
 *
 * A bathroom, a kitchen or a service shaft is a small closed room: whichever way you look from
 * inside it, a wall is close. On a plan with no room names printed this is what tells those spaces
 * apart from a bedroom or a living room, and it is read from the wall lines the drawing carries.
 * Returns Infinity when the point is not boxed in (a ray runs out of the sheet without a wall).
 */
function smallRoomSpanMetres(
  point: Point,
  walls: WallSegment[],
  metresPerUnit: number,
  verticalScale: number,
  capMetres = 8
): number {
  if (walls.length === 0) return Infinity;
  const rays = 16;
  const hits: number[] = [];
  let escapes = 0;
  for (let i = 0; i < rays; i++) {
    const angle = (i * 2 * Math.PI) / rays;
    const dirX = Math.cos(angle);
    const dirY = Math.sin(angle);
    let nearest = Infinity;
    for (const wall of walls) {
      // Work in metres on both axes so the ray is a real direction on the floor.
      const ax = (wall.a[0] - point.x) * metresPerUnit;
      const ay = (wall.a[1] - point.y) * metresPerUnit * verticalScale;
      const bx = (wall.b[0] - point.x) * metresPerUnit;
      const by = (wall.b[1] - point.y) * metresPerUnit * verticalScale;
      const ex = bx - ax;
      const ey = by - ay;
      const denominator = dirX * ey - dirY * ex;
      if (Math.abs(denominator) < 1e-9) continue;
      const t = (ax * ey - ay * ex) / denominator;
      const u = (ax * dirY - ay * dirX) / denominator;
      if (t <= 0.05 || t > capMetres) continue;
      if (u < 0 || u > 1) continue;
      if (t < nearest) nearest = t;
    }
    if (Number.isFinite(nearest)) hits.push(nearest);
    else {
      // A ray that runs out of the sheet is a doorway or an open side: it counts as open space,
      // not as a wall. Rooms close with doors, so a few escapes are normal and the span still
      // reads as a small cell; many escapes mean the point is in the open.
      escapes += 1;
      hits.push(capMetres);
    }
  }
  if (escapes > 6) return Infinity;
  hits.sort((a, b) => a - b);
  return hits[Math.floor(hits.length * 0.75)];
}

function candidatePositions(devices: DeviceDetection[], radiusMeters: number, metersPerUnit: number): Point[] {
  const xs = devices.map(d => d.x as number);
  const ys = devices.map(d => d.y as number);
  const padding = Math.min(200, (radiusMeters / Math.max(metersPerUnit, 0.0001)) * 0.5);

  const minX = Math.max(0, Math.min(...xs) - padding);
  const maxX = Math.min(1000, Math.max(...xs) + padding);
  const minY = Math.max(0, Math.min(...ys) - padding);
  const maxY = Math.min(1000, Math.max(...ys) + padding);

  const STEPS = 14;
  const points: Point[] = [];
  for (let i = 0; i <= STEPS; i++) {
    for (let j = 0; j <= STEPS; j++) {
      points.push({
        x: Math.round(minX + ((maxX - minX) * i) / STEPS),
        y: Math.round(minY + ((maxY - minY) * j) / STEPS),
      });
    }
  }
  return points;
}

export function buildPlacementRecommendation(
  detections: DeviceDetection[],
  config: ZigbeeProjectConfig,
  hubs: ZigbeeHub[],
  protocol: SmartProtocol,
  drawings: DrawingFile[] = []
): PlacementRecommendation {
  // A sheet uploaded twice is one sheet: nothing below may count its devices twice.
  detections = withoutDuplicateSheets(detections, drawings);
  const drawingName = (drawingId: string) =>
    drawings.find(drawing => drawing.id === drawingId)?.name;
  const wallsFor = (drawingId: string): WallSegment[] =>
    drawings.find(drawing => drawing.id === drawingId)?.wallSegments ?? [];
  const labelsFor = (drawingId: string): { text: string; x: number; y: number }[] =>
    drawings.find(drawing => drawing.id === drawingId)?.roomLabels ?? [];
  const where = (position: { drawingId: string; pageNumber: number }) => {
    const name = drawingName(position.drawingId);
    return name ? `"${name}" page ${position.pageNumber}` : `page ${position.pageNumber}`;
  };
  const usesMesh = protocolUsesMesh(protocol);
  const wallKey = config.wallType || 'concrete_brick';
  const wallFactor = (WALL_FACTORS[wallKey] || WALL_FACTORS.concrete_brick)[usesMesh ? 'mesh' : 'wifi'];
  const inWallFactor = IN_WALL_FACTOR[usesMesh ? 'mesh' : 'wifi'];
  const radius = Math.max(1, (config.indoorRadiusMeters || 12) * wallFactor * inWallFactor);
  const metersPerUnit = Math.max(0.001, (config.drawingScaleWidthMeters || 25) / 1000);
  const verticalScaleByPage = verticalScaleByDrawing(drawings);
  const verticalScaleFor = (drawingId: string) => verticalScaleByPage[drawingId] ?? 1;
  const protocolDef = SMART_PROTOCOLS[protocolForRadius(protocol)];
  const devicesPerHub = protocolDef.recommendedNodesPerHub || 64;

  // A gateway drawn on the plan is the coordinator. Only hand-placed hubs are added here.
  const coordinatorSet = collectCoordinatorHubs(detections, hubs);
  const coordinators = coordinatorSet.effectiveHubs;

  const placed = detections.filter(d => d.x !== null && d.y !== null);
  const groups = groupByPage(detections);

  const actions: string[] = [];
  const assumptions: string[] = [
    `Reach: ${config.indoorRadiusMeters || 12} m indoor radius × ${wallFactor} for ${WALL_LABELS[wallKey] || wallKey} × ${inWallFactor} for in-wall mounting = ${radius.toFixed(1)} m.`,
    `In-wall: the ${usesMesh ? 'gateway' : 'access point'} is taken to sit in a wall box, so its reach is cut a further ${Math.round((1 - inWallFactor) * 100)}% before it leaves the room it is in.`,
    `Scale: the drawing width is set to ${(config.drawingScaleWidthMeters || 25).toFixed(1)} m, so distances are read from the plan's own scale.`,
    usesMesh
      ? 'Mesh: a device can also reach the gateway through a chain of mains-powered switches, each hop within 90% of the reach. The check walks that chain, so a device counts only when a path to the gateway exists.'
      : 'Wi-Fi: switches do not repeat for each other, so only the distance to the access point counts.',
    drawings.some(drawing => (drawing.wallSegments?.length ?? 0) > 0)
      ? `Walls: read from the drawing's own lines, and each crossing costs ${WALL_LOSS_DB[wallKey] ?? 7} dB for ${WALL_LABELS[wallKey] || wallKey}, which shortens the reach to that device. Thickness is not in the file, so a wall is one loss, not one per centimetre.`
      : 'Walls could not be read from this drawing (no linework), so the wall type is one blanket factor: treat the outer band of the radius as "one wall decides it".',
  ];

  if (placed.length === 0) {
    return {
      protocol,
      protocolLabel: SMART_PROTOCOLS[protocol].name,
      hubTypeName: SMART_PROTOCOLS[protocol].hubTypeName,
      usesMeshRouting: usesMesh,
      wallFactor,
      effectiveRadiusMeters: Math.round(radius * 10) / 10,
      hubsPlaced: coordinatorSet.coordinatorCount,
      detectedGatewayCount: coordinatorSet.detectedGatewayCount,
      hubsNeeded: 0,
      devicesPerHub,
      currentCoveragePercent: 0,
      recommendedCoveragePercent: 0,
      bestPosition: null,
      bestPageHasGatewayFromPlan: false,
      extraPositions: [],
      outOfRange: [],
      marginal: [],
      actions: [
        'No placed devices yet. Analyze a drawing first, then come back: the advice is calculated from device positions on the plan.',
      ],
      assumptions,
    };
  }

  // --- current state: what the placed gateways cover right now
  let currentCovered = 0;
  const currentCoveredByGroup = new Map<string, number>();
  const outOfRange: PlacementDeviceIssue[] = [];
  const marginal: PlacementDeviceIssue[] = [];

  groups.forEach(group => {
    const groupHubs = coordinators.filter(
      hub => hub.drawingId === group.drawingId && (hub.pageNumber || 1) === group.pageNumber
    );
    const verticalScale = verticalScaleFor(group.drawingId);
    const links = meshLinks(group.devices, radius, metersPerUnit, verticalScale, usesMesh);
    const walls = wallsFor(group.drawingId);
    const pageCoverage = coverageFrom(
      groupHubs,
      group.devices,
      links,
      radius,
      metersPerUnit,
      verticalScale,
      walls,
      wallKey
    );

    group.devices.forEach((device, index) => {
      let nearestHub = Infinity;
      groupHubs.forEach(hub => {
        const dist = distanceMeters(device as Point, hub as Point, metersPerUnit, verticalScale);
        if (dist < nearestHub) nearestHub = dist;
      });

      const direct = Number.isFinite(nearestHub) ? nearestHub : Infinity;
      // No gateway on this page means nothing is coordinated, so a nearby mains switch
      // cannot pull the device into range.
      const isCovered = groupHubs.length > 0 && pageCoverage.covered[index];
      const effective = isCovered ? pageCoverage.metres[index] : direct;

      if (isCovered) {
        currentCovered++;
        currentCoveredByGroup.set(group.key, (currentCoveredByGroup.get(group.key) || 0) + 1);
        if (effective > radius * 0.6) {
          marginal.push({
            id: device.id,
            label: labelFor(device),
            room: device.room || 'Unknown Room',
            pageNumber: group.pageNumber,
            drawingName: drawingName(group.drawingId),
            distanceMeters: Math.round(effective * 10) / 10,
            why: `${effective.toFixed(1)} m of a ${radius.toFixed(1)} m reach — the outer band, where one ${WALL_LABELS[wallKey] || wallKey} wall drops it.`,
          });
        }
      } else {
        outOfRange.push({
          id: device.id,
          label: labelFor(device),
          room: device.room || 'Unknown Room',
          pageNumber: group.pageNumber,
          drawingName: drawingName(group.drawingId),
          distanceMeters: Number.isFinite(effective) ? Math.round(effective * 10) / 10 : null,
          why:
            groupHubs.length === 0
              ? 'No gateway or access point placed on this page yet.'
              : !Number.isFinite(effective)
                ? 'No placed gateway and no reachable mains router.'
                : `${effective.toFixed(1)} m away against a ${radius.toFixed(1)} m reach.`,
        });
      }
    });
  });

  const currentCoveragePercent = placed.length > 0 ? Math.round((currentCovered / placed.length) * 100) : 0;

  // --- best single position per page, then extra positions for capacity
  const pageResults: PlacementPosition[] = [];
  const extraPositions: PlacementPosition[] = [];
  const hubsNeeded = Math.max(1, Math.ceil(placed.length / devicesPerHub));

  groups.forEach(group => {
    const verticalScale = verticalScaleFor(group.drawingId);
    const links = meshLinks(group.devices, radius, metersPerUnit, verticalScale, usesMesh);
    const walls = wallsFor(group.drawingId);

    const candidates = candidatePositions(group.devices, radius, metersPerUnit);
    let best: {
      point: Point;
      coveredCount: number;
      worstMeters: number;
      averageMeters: number;
      totalLossDb: number;
      circulation?: number;
      clearance?: number;
      directCount?: number;
      hoppedCount?: number;
      hoppedFurthest?: number;
    } | null = null;

    // Keep the search on the plan itself: a point outside the devices' own footprint is outside the
    // flat (or on the title block), and nobody mounts a gateway there.
    const deviceXs = group.devices.map(device => device.x as number);
    const deviceYs = group.devices.map(device => device.y as number);
    const padX = Math.max(20, (Math.max(...deviceXs) - Math.min(...deviceXs)) * 0.05);
    const padY = Math.max(20, (Math.max(...deviceYs) - Math.min(...deviceYs)) * 0.05);
    const inFootprint = (point: Point) =>
      point.x >= Math.min(...deviceXs) - padX &&
      point.x <= Math.max(...deviceXs) + padX &&
      point.y >= Math.min(...deviceYs) - padY &&
      point.y <= Math.max(...deviceYs) + padY;

    // Only names printed near the devices are room names; the rest of the text layer is the title
    // block and the legend ("CREEK TOWN", "AS INDICATED").
    const labels = labelsFor(group.drawingId).filter(label =>
      group.devices.some(device => {
        const dx = (device.x as number) - label.x;
        const dy = (device.y as number) - label.y;
        return Math.hypot(dx, dy) < 120;
      })
    );
    for (const point of candidates) {
      if (!inFootprint(point)) continue;
      if (!insideEnvelope(point, walls)) continue;
      // Never mount a coordinator in a bathroom, a kitchen or a store when there is anywhere else
      // to put it: the fallback below only runs when every candidate is excluded.
      const room = roomAt(point, labels);
      if (room && WET_ROOM.test(room.text)) continue;
      const clearance = walls.length > 0 ? clearanceMetres(point, walls, metersPerUnit) : Infinity;
      // Under a metre of free space means a WC, a store or a duct: nobody mounts a coordinator there.
      if (clearance < 1.0) continue;
      // A small closed room is a bathroom, a kitchen or a shaft, whether or not the sheet prints a
      // name on it: every direction out of the point meets a wall within a few metres.
      if (smallRoomSpanMetres(point, walls, metersPerUnit, verticalScale) < 3.2) continue;
      const result = coverageFrom([point], group.devices, links, radius, metersPerUnit, verticalScale, walls, wallKey);
      let worstMeters = 0;
      let sumMeters = 0;
      let totalLossDb = 0;
      let directCount = 0;
      let hoppedCount = 0;
      let hoppedFurthest = 0;
      group.devices.forEach((device, index) => {
        const effective = result.metres[index];
        sumMeters += Number.isFinite(effective) ? effective : radius * 2;
        // A device inside a small closed room sits behind a door: the signal pays for the doorway
        // on top of the walls it crosses, so a bathroom switch is not treated like one in a corridor.
        const inSmallRoom =
          walls.length > 0 && smallRoomSpanMetres(device as Point, walls, metersPerUnit, verticalScale) < 3.2;
        const loss =
          (walls.length > 0 ? wallsBetween(point, device as Point, walls, wallKey).lossDb : 0) +
          (inSmallRoom ? DOOR_LOSS_DB : 0);
        const allowed = walls.length > 0 ? reachAfterWalls(radius, loss) : radius;
        const direct = effective <= allowed;
        if (result.covered[index]) {
          if (direct) {
            directCount += 1;
            if (effective > worstMeters) worstMeters = effective;
          } else {
            hoppedCount += 1;
            if (effective > hoppedFurthest) hoppedFurthest = effective;
          }
        }
        if (walls.length > 0) totalLossDb += loss;
      });
      const averageMeters = sumMeters / Math.max(1, group.devices.length);

      // Best means: covers the most devices; among equals, the point whose furthest covered device
      // is nearest (the most margin before one wall decides it); then the nearest on average.
      // Order of preference: cover the most devices; then keep the most margin to the furthest
      // one; then cross the fewest walls in total (a coordinator in the middle of the flat crosses
      // fewer than one tucked in a corner); then be nearest on average.
      const sameCoverage = best !== null && result.coveredCount === best.coveredCount;
      const circulation = room !== null && CIRCULATION_ROOM.test(room.text) ? 1 : 0;
      // Same number of devices covered: prefer the point that reaches more of them without a
      // repeater. A coordinator that leans on 20 hops is not a good position even when the mesh
      // technically connects.
      const better =
        !best ||
        result.coveredCount > best.coveredCount ||
        (result.coveredCount === best.coveredCount && directCount > (best.directCount ?? 0)) ||
        (sameCoverage && directCount === (best.directCount ?? 0) && worstMeters < best.worstMeters - 0.01) ||
        (sameCoverage &&
          directCount === (best.directCount ?? 0) &&
          Math.abs(worstMeters - best.worstMeters) <= 0.01 &&
          totalLossDb < best.totalLossDb) ||
        (sameCoverage &&
          Math.abs(worstMeters - best.worstMeters) <= 0.01 &&
          totalLossDb === best.totalLossDb &&
          circulation > (best.circulation ?? 0)) ||
        (sameCoverage &&
          Math.abs(worstMeters - best.worstMeters) <= 0.01 &&
          totalLossDb === best.totalLossDb &&
          circulation === (best.circulation ?? 0) &&
          clearance > (best.clearance ?? 0) + 0.05) ||
        (sameCoverage &&
          Math.abs(worstMeters - best.worstMeters) <= 0.01 &&
          totalLossDb === best.totalLossDb &&
          circulation === (best.circulation ?? 0) &&
          Math.abs(clearance - (best.clearance ?? 0)) <= 0.05 &&
          averageMeters < best.averageMeters);
      if (better) {
        best = {
          point,
          coveredCount: result.coveredCount,
          worstMeters,
          averageMeters,
          totalLossDb,
          circulation,
          clearance,
          directCount,
          hoppedCount,
          hoppedFurthest,
        };
      }
    }

    if (!best) {
      // The outline may not be closed (a broken wall line), so fall back to every candidate rather
      // than shipping no advice at all.
      for (const point of candidates) {
        const result = coverageFrom([point], group.devices, links, radius, metersPerUnit, verticalScale, walls, wallKey);
        if (!best || result.coveredCount > best.coveredCount) {
          best = { point, coveredCount: result.coveredCount, worstMeters: 0, averageMeters: 0, totalLossDb: 0 };
        }
      }
    }
    if (!best) return;

    const wallsCrossed =
      walls.length > 0
        ? group.devices.reduce(
            (sum, device) => sum + wallsBetween(best!.point, device as Point, walls, wallKey).count,
            0
          )
        : 0;

    // If the best point sits inside a small closed cell (a bathroom, a store, a shaft), move it out
    // to the nearest larger space that touches it instead of leaving the gateway in there: a
    // coordinator belongs in a corridor or a room, not behind a bathroom door.
    let chosenPoint = best.point;
    if (walls.length > 0 && smallRoomSpanMetres(chosenPoint, walls, metersPerUnit, verticalScale) < 3.2) {
      const stepUnits = Math.max(4, Math.round(0.5 / Math.max(metersPerUnit, 0.0001)));
      let pushed: Point | null = null;
      for (let step = 1; step <= 14 && !pushed; step += 1) {
        for (let i = 0; i < 16; i += 1) {
          const angle = (i * Math.PI) / 8;
          const candidate: Point = {
            x: chosenPoint.x + Math.cos(angle) * step * stepUnits,
            y: chosenPoint.y + Math.sin(angle) * step * stepUnits,
          };
          if (!inFootprint(candidate)) continue;
          if (!insideEnvelope(candidate, walls)) continue;
          if (smallRoomSpanMetres(candidate, walls, metersPerUnit, verticalScale) < 4) continue;
          pushed = candidate;
          break;
        }
      }
      if (pushed) chosenPoint = pushed;
    }
    const movedOutOfSmallRoom =
      chosenPoint.x !== best.point.x || chosenPoint.y !== best.point.y;
    const pushedCoverage = movedOutOfSmallRoom
      ? coverageFrom([chosenPoint], group.devices, links, radius, metersPerUnit, verticalScale, walls, wallKey)
      : null;
    const pushedCovered = pushedCoverage ? pushedCoverage.coveredCount : best.coveredCount;

    const position: PlacementPosition = {
      drawingId: group.drawingId,
      drawingName: drawingName(group.drawingId),
      pageNumber: group.pageNumber,
      x: chosenPoint.x,
      y: chosenPoint.y,
      devicesCovered: pushedCovered,
      totalDevices: group.devices.length,
      worstCaseMeters: Math.round(best.worstMeters * 10) / 10,
      marginMeters: Math.round((radius - best.worstMeters) * 10) / 10,
      directDevices: best.directCount ?? best.coveredCount,
      hoppedDevices: best.hoppedCount ?? 0,
      hoppedFurthestMeters: (best.hoppedCount ?? 0) > 0 ? Math.round((best.hoppedFurthest ?? 0) * 10) / 10 : null,
      reason:
        (movedOutOfSmallRoom
          ? `The best spot was inside a small closed room (a bathroom, a store or a shaft), so the point was moved out to the nearest larger space: it now covers ${pushedCovered} of ${group.devices.length}. `
          : '') +
        `${best.directCount ?? best.coveredCount} of ${group.devices.length} device(s) reach the coordinator directly inside the ${radius.toFixed(1)} m in-wall reach` +
        ((best.directCount ?? 0) > 0
          ? `; the furthest of them is ${best.worstMeters.toFixed(1)} m away, leaving ${Math.max(0, radius - best.worstMeters).toFixed(1)} m of margin.`
          : '.') +
        ((best.hoppedCount ?? 0) > 0
          ? ` ${best.hoppedCount} more only reach it through a mains-powered switch acting as a repeater (the furthest of those is ${(best.hoppedFurthest ?? 0).toFixed(1)} m away in a straight line), so treat those as likely, not proven.`
          : '') +
        (walls.length > 0
          ? ` The signals to them cross ${wallsCrossed} wall line(s) in total, ${WALL_LOSS_DB[wallKey] ?? 7} dB each.`
          : ' Walls could not be read from this drawing, so the wall type is applied as one blanket factor.') +
        (walls.length > 0
          ? ` It has ${clearanceMetres(best!.point, walls, metersPerUnit).toFixed(1)} m of free space to the nearest wall.`
          : '') +
        (() => {
          // Only say which room it is when the drawing really names one there: a sheet whose text
          // layer is the legend produces lines like "it sits in AS INDICATED", which is worse than
          // saying nothing.
          const room = roomAt(best!.point, labelsFor(group.drawingId));
          if (!room) return '';
          const looksLikeRoom = room.text.trim().length >= 4 && !NOT_A_ROOM_NAME.test(room.text) && /^[A-Za-z\s\-']+$/.test(room.text.trim());
          if (!looksLikeRoom) return '';
          return WET_ROOM.test(room.text)
            ? ` It falls in ${room.text}, which is a wet room: move it to the nearest riser or corridor if the site allows.`
            : ` It sits in ${room.text}.`;
        })(),
    };

    pageResults.push(position);

    // Devices the first position cannot reach (or more devices than one hub can carry): keep
    // adding positions for the leftovers, up to four points per page, so the advice is the set of
    // points the project actually needs rather than one point plus "add another one somewhere".
    const pointsForPage = () => [
      best!.point,
      ...extraPositions
        .filter(position => position.drawingId === group.drawingId && position.pageNumber === group.pageNumber)
        .map(position => ({ x: position.x, y: position.y })),
    ];
    let covered = coverageFrom([best.point], group.devices, links, radius, metersPerUnit, verticalScale, walls, wallKey);
    let leftovers = group.devices.filter((_, index) => !covered.covered[index]);

    while (leftovers.length > 0 && pointsForPage().length < 4) {
      const takenPoints = pointsForPage();
      const secondCandidates = candidatePositions(leftovers, radius, metersPerUnit);
      let second: { point: Point; coveredCount: number } | null = null;
      for (const point of secondCandidates) {
        // Same rule as the first point: on the plan, inside the outline, and not on top of a point
        // that is already placed.
        if (!inFootprint(point)) continue;
        if (!insideEnvelope(point, walls)) continue;
        if (takenPoints.some(taken => distanceMeters(point, taken as Point, metersPerUnit, verticalScale) < radius * 0.6)) {
          continue;
        }
        const result = coverageFrom([point], leftovers, links, radius, metersPerUnit, verticalScale, walls, wallKey);
        if (!second || result.coveredCount > second.coveredCount) {
          second = { point, coveredCount: result.coveredCount };
        }
      }
      if (!second || second.coveredCount === 0) break;

      extraPositions.push({
        drawingId: group.drawingId,
        drawingName: drawingName(group.drawingId),
        pageNumber: group.pageNumber,
        x: second.point.x,
        y: second.point.y,
        devicesCovered: second.coveredCount,
        totalDevices: group.devices.length,
        reason:
          `Extra point: it covers ${second.coveredCount} device(s) that the first one leaves outside its ` +
          `${radius.toFixed(1)} m in-wall reach.`,
      });

      covered = coverageFrom(pointsForPage(), group.devices, links, radius, metersPerUnit, verticalScale, walls, wallKey);
      leftovers = group.devices.filter((_, index) => !covered.covered[index]);
    }
  });

  pageResults.sort((a, b) => b.devicesCovered - a.devicesCovered);
  const bestPos: PlacementPosition | null = pageResults.length > 0 ? pageResults[0] : null;
  // One coordinator per floor, not one per sheet. A second sheet of a floor that already has its
  // point is not a second gateway: the floor's gateway serves the floor. Counting per sheet is what
  // turned three uploads into "3 gateways needed".
  const floorOf = (position: PlacementPosition) => {
    const drawing = drawings.find(candidate => candidate.id === position.drawingId);
    return drawing?.floorId || position.drawingId;
  };
  const floorsWithPoint = new Set<string>();
  if (bestPos) floorsWithPoint.add(floorOf(bestPos));
  pageResults.slice(1).forEach(position => {
    const floor = floorOf(position);
    if (floorsWithPoint.has(floor)) return;
    floorsWithPoint.add(floor);
    extraPositions.push(position);
  });
  const recommendedCoverage = bestPos
    ? Math.round((bestPos.devicesCovered / Math.max(1, bestPos.totalDevices)) * 100)
    : 0;
  const bestPageHasGatewayFromPlan =
    bestPos !== null &&
    coordinators.some(
      hub =>
        hub.id.startsWith('hub-from-plan-') &&
        hub.drawingId === bestPos.drawingId &&
        (hub.pageNumber || 1) === bestPos.pageNumber
    );

  // --- concrete actions, page by page (the biggest page first)
  const describePage = (position: PlacementPosition) => {
    const groupHubs = coordinators.filter(
      hub => hub.drawingId === position.drawingId && (hub.pageNumber || 1) === position.pageNumber
    );
    const gatewayFromPlan = groupHubs.find(hub => hub.id.startsWith('hub-from-plan-'));
    const coveredNow = currentCoveredByGroup.get(`${position.drawingId}#${position.pageNumber}`) || 0;
    const currentOnPage = Math.round((coveredNow / Math.max(1, position.totalDevices)) * 100);
    const bestOnPage = Math.round((position.devicesCovered / Math.max(1, position.totalDevices)) * 100);

    if (groupHubs.length === 0) {
      actions.push(
        `${where(position)} has no coordinator: place the ${protocolDef.hubTypeName} at X=${position.x}, Y=${position.y} and it covers ${position.devicesCovered} of ${position.totalDevices} device(s) there (${bestOnPage}%).`
      );
      return;
    }

    if (gatewayFromPlan) {
      // The plan already shows its gateway: report it, never ask for one that is already drawn.
      actions.push(
        currentOnPage >= 100
          ? `A gateway was found on ${where(position)} at X=${gatewayFromPlan.x}, Y=${gatewayFromPlan.y} and is used as the coordinator: it covers all ${position.totalDevices} devices there. Nothing to add.`
          : `A gateway was found on ${where(position)} at X=${gatewayFromPlan.x}, Y=${gatewayFromPlan.y} and is used as the coordinator: it covers ${coveredNow} of ${position.totalDevices} devices. The best position on that page would cover ${position.devicesCovered} at X=${position.x}, Y=${position.y} — move it on the plan if you can, otherwise add one more hub.`
      );
      return;
    }

    const manual = groupHubs[0];
    const improvement = bestOnPage - currentOnPage;
    actions.push(
      improvement >= 5
        ? `Move "${manual.name}" from X=${manual.x}, Y=${manual.y} to X=${position.x}, Y=${position.y}: coverage on ${where(position)} goes from ${currentOnPage}% to ${bestOnPage}%.`
        : `The coordinator on ${where(position)} is already close to the best position (${currentOnPage}% now, ${bestOnPage}% at X=${position.x}, Y=${position.y}). No move needed.`
    );
  };

  pageResults.slice(0, 3).forEach(describePage);

  if (outOfRange.length > 0) {
    const rooms = Array.from(new Set(outOfRange.map(item => item.room))).slice(0, 4).join(', ');
    actions.push(
      `${outOfRange.length} device(s) reach nothing today${rooms ? ` (${rooms})` : ''}. ${
        hubsNeeded > coordinatorSet.coordinatorCount
          ? `This project needs ${hubsNeeded} ${protocolDef.shortName} hub(s) for ${placed.length} devices and ${
              coordinatorSet.coordinatorCount === 0
                ? 'none is on the plan yet'
                : `only ${coordinatorSet.coordinatorCount} is in use`
            }.`
          : 'Move the hub to the recommended position first; if they still fail, add one more hub near them.'
      }`
    );
  }

  if (marginal.length > 0) {
    actions.push(
      `${marginal.length} device(s) sit in the outer band (${Math.round(radius * 0.6)}-${Math.round(radius)} m). ${
        usesMesh
          ? 'Put a mains-powered switch between the hub and them: on a mesh it becomes a repeater and pulls them back inside the radius.'
          : 'Wi-Fi has no repeater here, so move the access point toward them or add a second AP.'
      }`
    );
  }

  if (coordinatorSet.coordinatorCount > hubsNeeded) {
    actions.push(
      `${coordinatorSet.coordinatorCount} coordinator(s) in use (${coordinatorSet.detectedGatewayCount} read from the drawings) but ${hubsNeeded} needed for ${placed.length} devices at ${devicesPerHub} per hub. Check the extras are there for a reason (separate floors, outbuildings) or drop them.`
    );
  }

  // A position that only just reaches its furthest device is the one that fails on site, so say
  // so instead of calling it covered.
  if (
    bestPos &&
    typeof bestPos.marginMeters === 'number' &&
    (bestPos.directDevices ?? 0) > 0 &&
    bestPos.marginMeters < radius * 0.15
  ) {
    actions.push(
      `The suggested point is tight: its furthest device is ${bestPos.worstCaseMeters} m away against a ${radius.toFixed(
        1
      )} m in-wall reach, so only ${bestPos.marginMeters} m is left. ${
        usesMesh
          ? 'A mains switch between them (a repeater) or one more hub on the far side makes it hold.'
          : 'Add a second access point on the far side, or move this one toward the furthest devices.'
      }`
    );
  }

  if (outOfRange.length === 0 && marginal.length === 0) {
    actions.push('Every placed device is inside the reach with margin. Nothing to move.');
  }

  return {
    protocol,
    protocolLabel: SMART_PROTOCOLS[protocol].name,
    hubTypeName: SMART_PROTOCOLS[protocol].hubTypeName,
    usesMeshRouting: usesMesh,
    wallFactor,
    effectiveRadiusMeters: Math.round(radius * 10) / 10,
    hubsPlaced: coordinatorSet.coordinatorCount,
    detectedGatewayCount: coordinatorSet.detectedGatewayCount,
    // What the app actually puts on the plan: the best position plus every extra position that
    // adds coverage, one per page that needs its own coordinator. Counting only capacity here is
    // what made this screen say "1 needed" while the bill of materials listed three gateways.
    hubsNeeded: Math.max(hubsNeeded, 1 + extraPositions.length),
    devicesPerHub,
    currentCoveragePercent,
    recommendedCoveragePercent: recommendedCoverage,
    bestPosition: bestPos,
    bestPageHasGatewayFromPlan,
    extraPositions,
    outOfRange,
    marginal,
    actions,
    assumptions,
  };
}
