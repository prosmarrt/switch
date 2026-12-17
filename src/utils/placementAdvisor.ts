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
  /** Distance to the furthest device it still covers, in metres. Null when nothing is covered. */
  worstCaseMeters?: number | null;
  /** How much reach is left at that furthest device: the number that decides if it holds. */
  marginMeters?: number | null;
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
  verticalScale: number
): CoverageResult {
  const covered: boolean[] = devices.map(() => false);
  const metres: number[] = devices.map(() => Infinity);
  const queue: number[] = [];

  devices.forEach((device, index) => {
    let best = Infinity;
    for (const position of positions) {
      const dist = distanceMeters(position, device as Point, metersPerUnit, verticalScale);
      if (dist < best) best = dist;
    }
    metres[index] = best;
    if (best <= radius) {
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
  const drawingName = (drawingId: string) =>
    drawings.find(drawing => drawing.id === drawingId)?.name;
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
    'Walls are not read from the plan. The wall type is one blanket factor, so treat the outer band of the radius as "one wall decides it".',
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
    const pageCoverage = coverageFrom(groupHubs, group.devices, links, radius, metersPerUnit, verticalScale);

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

    const candidates = candidatePositions(group.devices, radius, metersPerUnit);
    let best: { point: Point; coveredCount: number; worstMeters: number; averageMeters: number } | null = null;

    for (const point of candidates) {
      const result = coverageFrom([point], group.devices, links, radius, metersPerUnit, verticalScale);
      let worstMeters = 0;
      let sumMeters = 0;
      group.devices.forEach((device, index) => {
        const effective = result.metres[index];
        sumMeters += Number.isFinite(effective) ? effective : radius * 2;
        if (result.covered[index] && effective > worstMeters) worstMeters = effective;
      });
      const averageMeters = sumMeters / Math.max(1, group.devices.length);

      // Best means: covers the most devices; among equals, the point whose furthest covered device
      // is nearest (the most margin before one wall decides it); then the nearest on average.
      const better =
        !best ||
        result.coveredCount > best.coveredCount ||
        (result.coveredCount === best.coveredCount && worstMeters < best.worstMeters - 0.01) ||
        (result.coveredCount === best.coveredCount &&
          Math.abs(worstMeters - best.worstMeters) <= 0.01 &&
          averageMeters < best.averageMeters);
      if (better) best = { point, coveredCount: result.coveredCount, worstMeters, averageMeters };
    }

    if (!best) return;

    const position: PlacementPosition = {
      drawingId: group.drawingId,
      drawingName: drawingName(group.drawingId),
      pageNumber: group.pageNumber,
      x: best.point.x,
      y: best.point.y,
      devicesCovered: best.coveredCount,
      totalDevices: group.devices.length,
      worstCaseMeters: Math.round(best.worstMeters * 10) / 10,
      marginMeters: Math.round((radius - best.worstMeters) * 10) / 10,
      reason:
        `${best.coveredCount} of ${group.devices.length} device(s) fall inside the ${radius.toFixed(1)} m in-wall reach. ` +
        `The furthest one it still covers is ${best.worstMeters.toFixed(1)} m away, so ${Math.max(0, radius - best.worstMeters).toFixed(1)} m of margin is left before a wall decides it.`,
    };

    pageResults.push(position);

    // More devices than one hub can carry: add a second position for the leftovers.
    const remaining = group.devices.length - best.coveredCount;
    if (remaining > 0 && group.devices.length > devicesPerHub) {
      const covered = coverageFrom(
        [best.point],
        group.devices,
        links,
        radius,
        metersPerUnit,
        verticalScale
      );
      const leftovers = group.devices.filter((_, index) => !covered.covered[index]);
      if (leftovers.length > 0) {
        const secondCandidates = candidatePositions(leftovers, radius, metersPerUnit);
        let second: { point: Point; coveredCount: number } | null = null;
        for (const point of secondCandidates) {
          if (distanceMeters(point, best.point, metersPerUnit, verticalScale) < radius * 0.8) continue;
          const result = coverageFrom(
            [point],
            leftovers,
            links,
            radius,
            metersPerUnit,
            verticalScale
          );
          if (!second || result.coveredCount > second.coveredCount) {
            second = { point, coveredCount: result.coveredCount };
          }
        }
        if (second) {
          extraPositions.push({
            drawingId: group.drawingId,
            drawingName: drawingName(group.drawingId),
            pageNumber: group.pageNumber,
            x: second.point.x,
            y: second.point.y,
            devicesCovered: second.coveredCount,
            totalDevices: group.devices.length,
            reason:
              `Second point: it covers ${second.coveredCount} device(s) that the first one leaves outside its ` +
              `${radius.toFixed(1)} m in-wall reach.`,
          });
        }
      }
    }
  });

  pageResults.sort((a, b) => b.devicesCovered - a.devicesCovered);
  const bestPos: PlacementPosition | null = pageResults.length > 0 ? pageResults[0] : null;
  pageResults.slice(1).forEach(position => extraPositions.push(position));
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
  if (bestPos && typeof bestPos.marginMeters === 'number' && bestPos.marginMeters < radius * 0.15) {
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
    hubsNeeded,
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
