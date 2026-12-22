// Categories follow the project's own symbol legend:
//   light_switch  - open circle with 1-3 ticks (single/double/triple gang, one-way)
//   dimmer        - circle inside a circle
//   double_dimmer - two circles side by side
//   light_socket / floor_light_socket - a triangle (inside a square for the floor type). These are
//   LOAD POINTS, not switches: they never add a gang and are not a device to supply.
export type DeviceCategory =
  | 'light_switch'
  | 'dimmer'
  | 'double_dimmer'
  | 'shutter_switch'
  | 'ac_control'
  | 'gateway'
  | 'repeater'
  | 'presence_sensor'
  | 'motion_sensor'
  | 'water_sensor'
  | 'gas_sensor'
  | 'light_socket'
  | 'floor_light_socket'
  | 'unclassified';

/**
 * Sensors are battery devices that report, they do not switch anything: they have no gang, they
 * never join the lighting totals, and they do not carry the mesh. They are counted on their own
 * line so a switch count can never be read as a sensor count.
 */
export function isSensor(category: DeviceCategory): boolean {
  return (
    category === 'presence_sensor' ||
    category === 'motion_sensor' ||
    category === 'water_sensor' ||
    category === 'gas_sensor'
  );
}

/** Load points are counted for the plan, never as a smart device or a gang. */
export function isLoadPoint(category: DeviceCategory): boolean {
  return category === 'light_socket' || category === 'floor_light_socket';
}

/** Every category that is a physical smart device to supply and install. */
export function isSmartDevice(category: DeviceCategory): boolean {
  return !isLoadPoint(category);
}

export type ReviewStatus = 'unreviewed' | 'approved' | 'modified' | 'flagged';

// Where a detection came from.
// 'cad_vector'  = read from the DXF geometry itself (offline, no API)
// 'ai_vision'   = Gemini read the drawing image (needs the API)
// 'local'       = deterministic in-browser counter (offline, approximate)
export type DetectionSource = 'ai' | 'manual' | 'ai_vision' | 'cad_vector' | 'local';

// Which engine produced a drawing's detections.
export type AnalysisPath = 'dxf' | 'gemini' | 'local' | 'vector';

export type SmartProtocol = 'wifi' | 'zigbee' | 'matter' | 'thread';

export type SwitchHardwareType = 'mini_switch' | 'touch_push' | 'knx_panel';

export type SwitchWay = 'oneWay' | 'twoWay';

export interface SmartProtocolDefinition {
  id: SmartProtocol;
  name: string;
  shortName: string;
  tagline: string;
  description: string;
  frequency: string;
  requiresHub: boolean;
  hubTypeName: string;
  recommendedNodesPerHub: number;
  badgeBg: string;
  badgeBorder: string;
  badgeText: string;
}

export interface SwitchHardwareDefinition {
  id: SwitchHardwareType;
  name: string;
  shortName: string;
  tagline: string;
  description: string;
  formFactor: string;
  installation: string;
  aesthetic: string;
  wiring: string;
  gangOptions: string;
  badgeBg: string;
  badgeBorder: string;
  badgeText: string;
}

export interface DeviceDetection {
  id: string;
  projectId: string;
  drawingId: string;
  pageNumber: number;
  category: DeviceCategory;
  gangCount: number | null; // 1, 2, 3, 4, or null when unclear / non-lighting
  strokeCount?: number | null; // Parallel strokes counted on switch stem(s)
  way?: SwitchWay | null; // 'oneWay' (hollow circle) | 'twoWay' (filled circle) | null
  subType: string; // e.g. "2-Gang Light Switch", "Motorized Roller Shutter", "Smart AC Thermostat"
  room: string; // e.g. "Living Room", "Master Bedroom", "Kitchen", "Unknown Room"
  x: number | null; // 0..1000 normalized coordinate, or null when unplaced
  y: number | null; // 0..1000 normalized coordinate, or null when unplaced
  needsReview?: boolean;
  status: ReviewStatus;
  source: DetectionSource;
  notes?: string;
  floorId?: string; // Assigned floor / story level
  approximate?: boolean; // True when the numbers come from the offline counter, not from Gemini

  // Protocol & Hardware Architecture
  protocol?: SmartProtocol; // 'wifi' | 'zigbee' | 'matter' | 'thread'
  switchHardwareType?: SwitchHardwareType; // 'mini_switch' | 'touch_push' | 'knx_panel'
  
  // Mesh parameters
  isZigbeeRouter: boolean; // Mains-powered AC devices act as mesh routers
  zigbeeSignalLevel?: 'strong' | 'good' | 'marginal' | 'unreachable';
  distanceToHubOrRouterMeters?: number;
  meshHopCount?: number;
  /** What this device actually reads from: the gateway, a named switch, or a repeater. */
  meshParent?: MeshParentLink;
  /** Short name of the device inside the mesh tree, e.g. "SW 3" or "RPT 1". */
  meshLabel?: string;
}

export type MeshParentKind = 'hub' | 'switch' | 'repeater';

/**
 * One link of the mesh tree. Every device has exactly one parent, and its hop count is the
 * parent's hop plus one, so the number in the report is a chain, not a distance band.
 */
export interface MeshParentLink {
  kind: MeshParentKind;
  id: string;
  label: string;
  /** Metres from the device to its parent, when both sit on the same sheet. */
  distanceMeters?: number;
  /** True when the parent is a suggested position, or a coordinator on another sheet of the floor. */
  estimated?: boolean;
}

/** A drawn link from a parent to the device that reads from it. */
export interface MeshLink {
  parentId: string;
  parentLabel: string;
  parentKind: MeshParentKind;
  childId: string;
  childLabel: string;
  hop: number;
  drawingId: string;
  pageNumber: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  dead: boolean;
  estimated: boolean;
}

export interface ZigbeeHub {
  id: string;
  name: string;
  drawingId: string;
  pageNumber: number;
  floorId?: string; // Assigned floor
  x: number; // 0..1000 normalized coordinate
  y: number; // 0..1000 normalized coordinate
  model: string;
  maxChildNodes: number;
  /**
   * How the coordinator reaches the network: a cable, or its own wireless uplink. It changes the
   * part he installs, so it is printed on the BOM and the report, not kept in the planner only.
   */
  connection?: 'wired' | 'wireless';
  ipOrLocationNotes?: string;
}

export type WallAttenuationType = 'concrete_brick' | 'drywall_gypsum' | 'open_plan';

export interface ZigbeeProjectConfig {
  hubs: ZigbeeHub[];
  indoorRadiusMeters: number; // e.g. 12m indoor reach
  wallType: WallAttenuationType;
  showWaveOverlay: boolean;
  showMeshLinks: boolean;
  highlightDeadZones: boolean;
  showHeatwave: boolean; // Continuous RF mesh heatwave / signal power gradient
  heatwaveIntensity: number; // 0.2 to 1.0 opacity & bloom
  heatwaveAnimated: boolean; // Animated pulsing RF waves
  drawingScaleWidthMeters: number; // Real-world width of floor plan (e.g. 24 meters)
}

export interface Floor {
  id: string;
  name: string; // e.g. "Ground Floor", "1st Floor", "2nd Floor", "Basement", "Roof Penthouse"
  level: number; // e.g. -1, 0, 1, 2, 3
  drawingIds: string[];
  notes?: string;
}

export interface DrawingBuildingInfo {
  wallThicknessNote: string;
  dimensions: string[];
}

export interface DrawingFile {
  id: string;
  name: string;
  fileType: 'pdf' | 'dxf' | 'dwg' | 'png' | 'jpg' | 'jpeg' | 'image';
  fileSize: number;
  pageCount: number;
  activePage: number;
  status: 'uploaded' | 'analyzing' | 'analyzed' | 'error';
  errorMessage?: string;
  dataUrl?: string; // Data URL or base64
  imageWidth?: number; // Pixel width of dataUrl, used to keep RF distances to scale
  imageHeight?: number; // Pixel height of dataUrl
  /**
   * Height / width of the coordinate space the detection x/y values live in. For a raster page
   * that is the pixel aspect; for DXF it is the aspect of the drawing extents, which is what the
   * normalised coordinates were derived from. Used so RF distances keep their real proportions.
   */
  coordinateAspect?: number;
  layers?: string[];
  activeLayers?: string[];
  /**
   * The drawing's walls, as long lines in the same 0..1000 space as the detections. A signal that
   * crosses one loses power, so the placement advice counts the walls between a gateway and every
   * switch. Empty when the file gives no linework (a scan or a photo).
   */
  wallSegments?: { a: [number, number]; b: [number, number] }[];
  /**
   * Room names printed on the drawing, with where they sit. Used to keep a gateway out of a
   * bathroom, kitchen or other wet room when a corridor next door covers the same devices.
   */
  roomLabels?: { text: string; x: number; y: number }[];
  uploadedAt: number;
  floorId?: string; // Assigned floor
  building?: DrawingBuildingInfo;
  unreadable?: string[];
  drawingNotes?: string;
  analysisComplete?: boolean;
  unreadAreas?: string[];
  analysisPath?: AnalysisPath; // Which engine produced this drawing's detections
  analysisNote?: string; // Human-readable one-liner about the analysis that ran
  localCheckCount?: number; // Local counter cross-check count when Gemini did the counting
  analysisWarnings?: string[];
}

export interface ReportSettings {
  includeDrawings: boolean;
  includeZigbeeWaveMap: boolean;
  includeAppendix: boolean;
  engineerName: string;
  notes: string;
}

/** What kind of property the plan is for. The same set as the WiFi planner. */
export type UnitType = 'villa' | 'apartment' | 'townhouse' | 'office' | 'penthouse' | 'custom';

export interface Project {
  id: string;
  name: string;
  clientName: string;
  location: string;
  /** Property category, same set and wording as the WiFi planner. */
  unitType?: UnitType;
  /** Client contact details, printed on the report. Free text, never validated. */
  contactEmail?: string;
  contactPhone?: string;
  /** Who prepared the plan. Falls back to the report's engineer name when empty. */
  preparedBy?: string;
  date: string;
  notes: string;
  floors?: Floor[];
  activeFloorId?: string;
  defaultProtocol?: SmartProtocol; // 'wifi' | 'zigbee' | 'matter' | 'thread'
  defaultSwitchHardwareType?: SwitchHardwareType; // 'mini_switch' | 'touch_push' | 'knx_panel'
  /** This project's own legend image (data URL). When empty, the office legend that ships with the app is sent. */
  legendImageDataUrl?: string;
  drawings: DrawingFile[];
  detections: DeviceDetection[];
  zigbeeConfig: ZigbeeProjectConfig;
  reportSettings: ReportSettings;
  createdAt: number;
  updatedAt: number;
}

export interface DeviceCountSummary {
  lighting: {
    oneGang: { units: number; gangs: number };
    twoGang: { units: number; gangs: number };
    threeGang: { units: number; gangs: number };
    fourGang: { units: number; gangs: number };
    otherGang: { units: number; gangs: number };
    oneWay: { units: number; gangs: number };
    twoWay: { units: number; gangs: number };
    totalUnits: number;
    totalGangs: number;
  };
  shutters: {
    totalUnits: number;
    breakdownByType: Record<string, number>;
  };
  acControls: {
    totalUnits: number;
    breakdownByType: Record<string, number>;
  };
  gateways: {
    totalUnits: number;
  };
  repeaters: {
    totalUnits: number;
  };
  dimmers: {
    totalUnits: number;
    doubleUnits: number;
  };
  lightPoints: {
    socketUnits: number;
    floorSocketUnits: number;
  };
  /** Presence, motion, water and gas sensors: counted apart from switches, never as gangs. */
  sensors: {
    presence: number;
    motion: number;
    water: number;
    gas: number;
    totalUnits: number;
    breakdownByType: Record<string, number>;
  };
  unclassified: {
    totalUnits: number;
  };
  totals: {
    totalPhysicalDevices: number;
    totalApproved: number;
    totalUnreviewed: number;
    totalFlagged: number;
    /** Devices read from the drawing itself (DXF blocks, vector linework, model or local pass). */
    fromDrawing: number;
    /** Devices put on the plan by hand. Kept apart so a measured count is never mixed with one. */
    byHand: number;
  };
}

export interface RoomBreakdownRow {
  room: string;
  oneGang: number;
  twoGang: number;
  threeGang: number;
  fourGang: number;
  otherGang: number;
  shutters: number;
  acControls: number;
  gateways: number;
  repeaters: number;
  dimmers: number;
  lightPoints: number;
  sensors: number;
  unclassified: number;
  totalDevices: number;
  totalLightingGangs: number;
}

export interface FloorBreakdownRow {
  floorId: string;
  floorName: string;
  level: number;
  drawingCount: number;
  /** The drawings assigned to this floor, by name: the report names them instead of counting them. */
  drawingNames: string[];
  oneGang: number;
  twoGang: number;
  threeGang: number;
  fourGang: number;
  otherGang: number;
  totalLightSwitches: number;
  totalLightingGangs: number;
  shutters: number;
  acControls: number;
  gateways: number;
  repeaters: number;
  dimmers: number;
  lightPoints: number;
  sensors: number;
  unclassified: number;
  totalDevices: number;
  zigbeeHubs: number;
}
