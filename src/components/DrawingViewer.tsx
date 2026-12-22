import React, { useRef, useState, useEffect, useMemo } from 'react';
import { usePaperDrawing } from '../utils/paperDrawing';
import { 
  ZoomIn, 
  ZoomOut, 
  Maximize2, 
  RotateCcw, 
  Plus, 
  Radio, 
  Check, 
  Trash2, 
  Undo2, 
  AlertTriangle, 
  ChevronLeft, 
  ChevronRight, 
  Eye, 
  EyeOff, 
  Crosshair, 
  Upload, 
  Flame, 
  Radar,
  Layers, 
  Activity, 
  Sliders, 
  FileText,
  Zap,
  Sparkles,
  Building2
} from 'lucide-react';
import { Project, DeviceDetection, DeviceCategory, ZigbeeHub, DrawingFile, SwitchWay, isSensor } from '../types';
import { calculateZigbeeMeshStatus, gatewayDetectionsAsHubs } from '../utils/calculator';
import { buildPlacementRecommendation } from '../utils/placementAdvisor';
import { withoutDuplicateSheets } from '../utils/sheetIdentity';
import { parsePdfFile, parseDxfFile, validateDwgFile } from '../services/drawingParser';
import { vectorSymbolsToDetections } from '../utils/vectorPdf';
import { ProSmartLogo } from './ProSmartLogo';
import { formatDetectionSource } from '../utils/detectionMapper';
import { ConfirmModal } from './ConfirmModal';
import { buildRoomMap, prettyRoomName } from '../utils/roomMap';

interface DrawingViewerProps {
  project: Project;
  selectedDeviceId: string | null;
  onSelectDevice: (deviceId: string | null) => void;
  onUpdateDevice: (device: DeviceDetection) => void;
  onAddDevice: (device: Omit<DeviceDetection, 'id'>) => void;
  onDeleteDevice: (deviceId: string) => void;
  onAddHub: (hub: Omit<ZigbeeHub, 'id'>) => void;
  /** Drag a gateway to a new position: coverage follows the position. */
  onMoveHub: (hubId: string, x: number, y: number) => void;
  onDeleteHub: (hubId: string) => void;
  onUpdateProjectConfig: (config: Project['zigbeeConfig']) => void;
  onChangePage: (pageNumber: number) => void;
  onAddDrawing: (drawing: DrawingFile, extractedDetections?: Partial<DeviceDetection>[]) => void;
  onAddDetections: (detections: DeviceDetection[]) => void;
  onRemoveDrawing: (drawingId: string) => void;
  onSelectDrawing: (drawingId: string) => void;
  activeDrawingId: string;
  onOpenSwitchCounter: () => void;
  onNewProject?: () => void;
  onShowToast?: (message: string, type: 'error' | 'success' | 'info') => void;
  onAddFloor?: () => void;
  onSelectFloor?: (floorId: string) => void;
  activeFloorId?: string;
}

export const DrawingViewer: React.FC<DrawingViewerProps> = ({
  project,
  selectedDeviceId,
  onSelectDevice,
  onUpdateDevice,
  onAddDevice,
  onDeleteDevice,
  onAddHub,
  onMoveHub,
  onDeleteHub,
  onUpdateProjectConfig,
  onChangePage,
  onAddDrawing,
  onRemoveDrawing,
  onSelectDrawing,
  activeDrawingId,
  onOpenSwitchCounter,
  onNewProject,
  onShowToast,
  onAddDetections,
  onAddFloor,
  onSelectFloor,
  activeFloorId,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  
  // Placement modes
  const [placementMode, setPlacementMode] = useState<'none' | 'add_device' | 'add_hub'>('none');
  const [newDeviceCategory, setNewDeviceCategory] = useState<DeviceCategory>('light_switch');
  const [newDeviceGang, setNewDeviceGang] = useState<number>(2);
  const [newDeviceWay, setNewDeviceWay] = useState<SwitchWay>('oneWay');
  const [showHeatwaveSettings, setShowHeatwaveSettings] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [drawingPendingDelete, setDrawingPendingDelete] = useState<DrawingFile | null>(null);
  const [draggingUnplacedId, setDraggingUnplacedId] = useState<string | null>(null);
  const [placingUnplacedId, setPlacingUnplacedId] = useState<string | null>(null);
  // The gateway on the plan behaves like a module: click it, and its own Remove button appears.
  const [selectedHubId, setSelectedHubId] = useState<string | null>(null);

  // Active drawing resolution
  const activeDrawing = project.drawings.find(d => d.id === activeDrawingId) || project.drawings[0];
  const activePage = activeDrawing?.activePage || 1;

  // Filter detections and hubs for active drawing and page
  const pageDetections = project.detections.filter(
    d => (!d.drawingId || d.drawingId === activeDrawing?.id) && (d.pageNumber === activePage || !d.pageNumber)
  );
  const placedDetections = pageDetections.filter(
    (d): d is DeviceDetection & { x: number; y: number } => d.x !== null && d.y !== null
  );
  const unplacedDetections = pageDetections.filter(d => d.x === null || d.y === null);
  const unreadAreas = activeDrawing?.unreadAreas || [];
  const isAnalysisIncomplete = activeDrawing?.analysisComplete === false || unreadAreas.length > 0;

  // Gateways read from the drawing are coordinators too, so the wave map is drawn from them
  // even when nothing was placed by hand in the planner.
  const pageHubs = [...project.zigbeeConfig.hubs, ...gatewayDetectionsAsHubs(placedDetections)].filter(
    h => (!h.drawingId || h.drawingId === activeDrawing?.id) && (h.pageNumber === activePage || !h.pageNumber)
  );

  const zigbeeStatus = calculateZigbeeMeshStatus(placedDetections, project.zigbeeConfig, project.drawings);
  // A sheet is stored as 0..1000 across its width and 0..1000 down its height, and the overlay
  // stretches 1000x1000 onto the sheet, so the same number of units is a different number of pixels
  // up and down. A reach of R metres is R/metersPerUnit units sideways but (R/metersPerUnit) x
  // (width/height) units vertically. Drawn as a plain circle it came out as a wide ellipse that
  // overstated the reach sideways, which is what covered his plan in shapes that did not match the
  // drawing. Every ring is an ellipse with this vertical factor so it is a true circle in metres.
  const sheetVerticalScale = activeDrawing
    ? activeDrawing.coordinateAspect
      ? 1 / activeDrawing.coordinateAspect
      : activeDrawing.imageWidth && activeDrawing.imageHeight
      ? activeDrawing.imageWidth / activeDrawing.imageHeight
      : 1
    : 1;

  // A plan has to read as ink on paper: a dark sheet is flipped to white paper with dark
  // linework for display only (see utils/paperDrawing). The stored drawing is never touched.
  const paperDataUrl = usePaperDrawing(activeDrawing?.dataUrl);
  // A plan opens showing the whole sheet, never a corner of it.
  const fitToScreen = () => {
    const container = containerRef.current;
    const sheet = container?.querySelector('[data-drawing-canvas]') as HTMLElement | null;
    if (!container || !sheet || !sheet.offsetWidth || !sheet.offsetHeight) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    // The viewer toolbar floats over the top of the canvas and the page can be taller than the
    // window, so the room the sheet actually has is measured from the real viewport, not from the
    // container's own height.
    const rect = container.getBoundingClientRect();
    const topInset = 78; // the floating toolbar
    const bottomInset = 78; // the "Switches on Plan" footer bar
    const availableWidth = rect.width - 32;
    const availableHeight = Math.min(rect.height, window.innerHeight - rect.top) - topInset - bottomInset;
    if (availableWidth <= 0 || availableHeight <= 0) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const fit = Math.min(1, availableWidth / sheet.offsetWidth, availableHeight / sheet.offsetHeight);
    setZoom(Math.max(0.15, Math.round(fit * 100) / 100));
    // Nudge the sheet down so its top edge clears the toolbar.
    setPan({ x: 0, y: Math.round((topInset - bottomInset) / 2) });
  };

  useEffect(() => {
    const timer = setTimeout(fitToScreen, 60);
    return () => clearTimeout(timer);
    // Re-fit when a different sheet is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDrawing?.id, activePage]);
  // The real hops: every link runs from the node a device reads from to the device itself.
  const meshLinks = zigbeeStatus.meshLinks.filter(
    link =>
      (!activeDrawing || link.drawingId === activeDrawing.id) && link.pageNumber === activePage
  );
  // The mesh verdict for each device (parent, hop, signal), by id, for the pins and the inspector.
  const evaluatedById = new Map(
    zigbeeStatus.evaluatedDetections.map(device => [device.id, device] as const)
  );

  // The gateway the coverage model would put on this sheet. It is drawn as a dashed "suggested"
  // marker with its own signal cloud, so a plan that has nothing placed yet still shows where the
  // gateway goes and what it would cover. Before this, a fresh project showed the switch marks and
  // nothing else, and the gateway only appeared after a button nobody had pressed.
  const placement = buildPlacementRecommendation(
    placedDetections,
    project.zigbeeConfig,
    project.zigbeeConfig.hubs || [],
    project.defaultProtocol || 'zigbee',
    project.drawings
  );
  const suggestedHubs: ZigbeeHub[] = [
    ...(placement.bestPosition ? [placement.bestPosition] : []),
    ...placement.extraPositions,
  ]
    .filter(position => position.drawingId === activeDrawing?.id && position.pageNumber === activePage)
    // A sheet that already carries a gateway does not need a suggested one: as soon as the user
    // places (or drags) one, the dashed advice has to go, otherwise it sits at the old spot and
    // reads as a second, different point.
    .filter(() => pageHubs.length === 0)
    .map((position, index) => ({
      id: `hub-suggested-${position.drawingId}-${position.pageNumber}-${index}`,
      name: `GW ${pageHubs.length + index + 1} (suggested)`,
      drawingId: position.drawingId,
      pageNumber: position.pageNumber,
      floorId: activeDrawing?.floorId,
      x: position.x,
      y: position.y,
      model: 'Suggested by the coverage model',
      maxChildNodes: placement.devicesPerHub,
      ipOrLocationNotes: 'Suggested position: press Place here to make it real',
    }));
  const selectedDevice = project.detections.find(d => d.id === selectedDeviceId);

  // Live switch counts for HUD ribbon
  const oneGangs = pageDetections.filter(d => d.category === 'light_switch' && d.gangCount === 1).length;
  const twoGangs = pageDetections.filter(d => d.category === 'light_switch' && d.gangCount === 2).length;
  const threeGangs = pageDetections.filter(d => d.category === 'light_switch' && d.gangCount === 3).length;
  const fourGangs = pageDetections.filter(d => d.category === 'light_switch' && d.gangCount === 4).length;
  const totalSwitches = oneGangs + twoGangs + threeGangs + fourGangs;
  const totalGangs = oneGangs * 1 + twoGangs * 2 + threeGangs * 3 + fourGangs * 4;

  // Mouse wheel zoom
  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const zoomFactor = e.deltaY < 0 ? 1.15 : 0.85;
    setZoom(prev => Math.min(Math.max(prev * zoomFactor, 0.4), 6));
  };

  // Pan controls
  const handleMouseDown = (e: React.MouseEvent) => {
    if (placementMode !== 'none') return;
    if (e.button === 0 || e.button === 1) {
      setIsDragging(true);
      setDragStart({ x: e.clientX - pan.x, y: e.clientY - pan.y });
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (isDragging) {
      setPan({ x: e.clientX - dragStart.x, y: e.clientY - dragStart.y });
    }
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  const handleResetZoom = () => {
    fitToScreen();
  };

  // Direct upload handler from viewer
  const handleDirectUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setIsUploading(true);

    try {
      const file = files[0];
      const extension = file.name.split('.').pop()?.toLowerCase();
      const baseDrawingId = `dwg-${Date.now()}`;

      if (extension === 'pdf') {
        const pdfResult = await parsePdfFile(file);
        const vectorPages = pdfResult.pages.filter(p => (p.vectorSymbols?.length ?? 0) > 0);
        const sheetPage = vectorPages[0] || pdfResult.pages[0];
        const symbolCount = vectorPages.reduce((a, p) => a + (p.vectorSymbols?.length ?? 0), 0);
        const hasVector = symbolCount > 0 && pdfResult.pages[0]?.linework?.imageOnly !== true;
        const newDrawing: DrawingFile = {
          id: baseDrawingId,
          name: file.name,
          fileType: 'pdf',
          fileSize: file.size,
          pageCount: pdfResult.pageCount,
          activePage: sheetPage?.pageNumber ?? 1,
          status: hasVector ? 'analyzed' : 'uploaded',
          dataUrl: sheetPage?.dataUrl,
          imageWidth: sheetPage?.width,
          imageHeight: sheetPage?.height,
          uploadedAt: Date.now(),
          ...(hasVector
            ? {
                analysisPath: 'vector' as const,
                analysisNote: `Read from the PDF linework: ${symbolCount} circle-with-ticks symbol(s), no API call. ${pdfResult.notes || ''}`.trim(),
              }
            : {}),
        };
        onAddDrawing(newDrawing);
        onSelectDrawing(newDrawing.id);
        if (hasVector) {
          const vectorDetections = vectorPages.flatMap(page =>
            vectorSymbolsToDetections(page.vectorSymbols ?? [], {
              projectId: project.id,
              drawingId: baseDrawingId,
              pageNumber: page.pageNumber,
            })
          ) as DeviceDetection[];
          if (vectorDetections.length > 0) {
            onAddDetections(vectorDetections);
            onShowToast?.(
              `Read ${vectorDetections.length} switch symbol(s) from the PDF linework, no API used.`,
              'success'
            );
          }
        }
      } else if (extension === 'dxf') {
        const dxfResult = await parseDxfFile(file);
        const newDrawing: DrawingFile = {
          id: baseDrawingId,
          name: file.name,
          fileType: 'dxf',
          fileSize: file.size,
          pageCount: 1,
          activePage: 1,
          status: 'analyzed',
          dataUrl: dxfResult.pages[0]?.dataUrl,
          imageWidth: dxfResult.pages[0]?.width,
          imageHeight: dxfResult.pages[0]?.height,
          coordinateAspect: dxfResult.coordinateAspect,
          wallSegments: dxfResult.wallSegments,
          roomLabels: dxfResult.roomLabels,
          layers: dxfResult.layers,
          activeLayers: dxfResult.layers,
          uploadedAt: Date.now(),
          analysisPath: 'dxf',
          analysisNote:
            dxfResult.notes ||
            `Read offline from the DXF geometry: ${dxfResult.layers?.length ?? 0} layer(s), no API call.`,
        };
        onAddDrawing(newDrawing, dxfResult.extractedDetections);
        onSelectDrawing(newDrawing.id);
        // The symbols the DXF reader found have to reach the project, not just the drawing card:
        // without this the viewer shows the plan and the counter still reads zero.
        // The drawing's own room names decide which room each symbol sits in, so the review table
        // and the room breakdown say "Bedroom 1" instead of "Unknown Room".
        const importRoomMap = buildRoomMap(dxfResult.wallSegments, dxfResult.roomLabels);
        const fullDetections: DeviceDetection[] = (dxfResult.extractedDetections || []).map((d, idx) => ({
          id: `det-dxf-${Date.now()}-${idx}`,
          projectId: project.id,
          drawingId: baseDrawingId,
          pageNumber: 1,
          category: d.category || 'light_switch',
          gangCount: d.category === 'light_switch' ? (d.gangCount ?? null) : null,
          way: d.way ?? null,
          subType: d.subType || 'Smart Switch',
          room:
            d.room && d.room !== 'Unknown Room'
              ? d.room
              : (() => {
                  const named = importRoomMap?.roomAt(d.x ?? 500, d.y ?? 500);
                  return named ? prettyRoomName(named) : 'Unknown Room';
                })(),
          x: d.x ?? 500,
          y: d.y ?? 500,
          status: 'approved',
          source: 'cad_vector',
          approximate: false,
          // A battery sensor reports through the mesh; it cannot repeat it.
          isZigbeeRouter: !isSensor(d.category || 'light_switch'),
          notes: d.notes,
        }));
        if (fullDetections.length > 0) {
          onAddDetections(fullDetections);
          const switches = fullDetections.filter(d => d.category === 'light_switch');
          const gangs = switches.reduce((a, d) => a + (d.gangCount ?? 0), 0);
          onShowToast?.(
            switches.length > 0
              ? `Read ${switches.length} switch symbol(s) and ${gangs} gang(s) from the DXF linework, no API used.`
              : `Read ${fullDetections.length} device symbol(s) from the DXF geometry, no API used.`,
            'success'
          );
        }
      } else if (extension === 'dwg') {
        const dwgDiag = await validateDwgFile(file);
        onShowToast?.(`AutoCAD DWG Upload: ${dwgDiag.recommendation}`, 'info');
      } else if (['png', 'jpg', 'jpeg', 'webp'].includes(extension || '')) {
        const reader = new FileReader();
        const dataUrl = await new Promise<string>((resolve, reject) => {
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        const newDrawing: DrawingFile = {
          id: baseDrawingId,
          name: file.name,
          fileType: (extension === 'png' ? 'png' : 'jpg') as any,
          fileSize: file.size,
          pageCount: 1,
          activePage: 1,
          status: 'uploaded',
          dataUrl,
          uploadedAt: Date.now(),
        };
        onAddDrawing(newDrawing);
        onSelectDrawing(newDrawing.id);
      } else {
        onShowToast?.('Please upload a PDF, DXF, DWG, or PNG/JPG floor plan image.', 'error');
      }
    } catch (err: any) {
      console.error(err);
      onShowToast?.(`Failed to load file: ${err.message}`, 'error');
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  // The drawing's own room names and walls, turned into a lookup so a hand-placed device takes
  // the name of the room it sits in - and keeps following it when it is dragged.
  const roomMap = useMemo(
    () => buildRoomMap(activeDrawing?.wallSegments, activeDrawing?.roomLabels),
    [activeDrawing?.id, activeDrawing?.wallSegments, activeDrawing?.roomLabels]
  );

  const getPinVisual = (device: DeviceDetection) => {
    let badgeBg = 'bg-sky-500';
    let label = '1G';
    let strokeLabel: string | null = null;

    if (device.category === 'light_switch') {
      const baseGang =
        device.gangCount === 1
          ? '1G'
          : device.gangCount === 2
          ? '2G'
          : device.gangCount === 3
          ? '3G'
          : device.gangCount === 4
          ? '4G'
          : '?G';
      const waySuffix =
        device.way === 'twoWay' ? '-2W' : device.way === 'oneWay' ? '-1W' : '';

      const effectiveStrokes =
        typeof device.strokeCount === 'number' && Number.isFinite(device.strokeCount)
          ? device.strokeCount
          : device.gangCount;
      strokeLabel =
        effectiveStrokes !== null && effectiveStrokes !== undefined
          ? `${effectiveStrokes} ${effectiveStrokes === 1 ? 'stroke' : 'strokes'}`
          : '? strokes';

      if (device.gangCount === 1) badgeBg = 'bg-sky-500';
      else if (device.gangCount === 2) badgeBg = 'bg-blue-600';
      else if (device.gangCount === 3) badgeBg = 'bg-indigo-600';
      else if (device.gangCount === 4) badgeBg = 'bg-purple-600';
      else badgeBg = 'bg-amber-600';

      label = `${baseGang}${waySuffix}`;
    } else if (device.category === 'shutter_switch') {
      badgeBg = 'bg-emerald-600';
      label = 'SH';
    } else if (device.category === 'ac_control') {
      badgeBg = 'bg-amber-600';
      label = 'AC';
    } else if (device.category === 'gateway') {
      badgeBg = 'bg-purple-600';
      label = 'GW';
    } else if (device.category === 'repeater') {
      badgeBg = 'bg-teal-600';
      label = 'RPT';
    } else if (device.category === 'presence_sensor') {
      badgeBg = 'bg-cyan-600';
      label = 'PRS';
    } else if (device.category === 'motion_sensor') {
      badgeBg = 'bg-cyan-700';
      label = 'PIR';
    } else if (device.category === 'water_sensor') {
      badgeBg = 'bg-blue-500';
      label = 'WTR';
    } else if (device.category === 'gas_sensor') {
      badgeBg = 'bg-orange-600';
      label = 'GAS';
    } else {
      badgeBg = 'bg-rose-600';
      label = '?';
    }
    return { badgeBg, label, strokeLabel };
  };

  // How many devices this gateway reaches on its own, from where it sits. This is the number that
  // moves when the gateway is dragged: the mesh number stays high because the mains switches relay
  // for each other, so it cannot answer "how good is this spot".
  const directCoverageForHub = (hub: ZigbeeHub): { covered: number; total: number } => {
    const metresPerUnit = Math.max(0.001, (project.zigbeeConfig.drawingScaleWidthMeters || 25) / 1000);
    const drawing = project.drawings.find(d => d.id === hub.drawingId);
    const aspect =
      drawing?.coordinateAspect ||
      (drawing?.imageWidth && drawing?.imageHeight ? drawing.imageHeight / drawing.imageWidth : 1);
    const reach = zigbeeStatus.effectiveRadiusMeters;
    // Only the devices on this sheet, counted once: the number can never be larger than the sheet's
    // own total, and a repeated upload of the same sheet is not a second set of devices.
    // pageDetections is already one drawing and one page, so it is not de-duplicated again here:
    // doing that dropped this sheet's own devices when the same file had been uploaded twice, and
    // the counter then read "15/17" on a sheet of 29.
    const seen = new Set<string>();
    const onPage = pageDetections.filter(d => {
      if (d.x === null || d.y === null) return false;
      const key = `${d.x}:${d.y}:${d.category}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    let covered = 0;
    for (const device of onPage) {
      const dx = ((device.x as number) - hub.x) * metresPerUnit;
      const dy = ((device.y as number) - hub.y) * metresPerUnit * aspect;
      if (Math.hypot(dx, dy) <= reach) covered += 1;
    }
    return { covered: Math.min(covered, onPage.length), total: onPage.length };
  };

  /**
   * Dragging a mark on the plan. A press that moves moves the mark and every number that follows
   * from it, live: the heat cloud, the mesh links, the coverage. A press that does not move is a
   * selection. Pointer events, not HTML5 drag and drop, so it works under a finger on a tablet as
   * well as a mouse, and the pan handler underneath is kept out of the gesture.
   */
  const beginMarkDrag = (
    event: React.PointerEvent,
    options: { onMove: (x: number, y: number) => void; onTap: () => void }
  ) => {
    event.stopPropagation();
    const marker = event.currentTarget as HTMLElement;
    const canvas = (marker.closest('[data-drawing-canvas]') || marker.parentElement) as HTMLElement | null;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    let dragged = false;
    const toPage = (clientX: number, clientY: number) => ({
      x: Math.max(1, Math.min(999, Math.round(((clientX - rect.left) / rect.width) * 1000))),
      y: Math.max(1, Math.min(999, Math.round(((clientY - rect.top) / rect.height) * 1000))),
    });
    const move = (pointerEvent: PointerEvent) => {
      if (!dragged && Math.hypot(pointerEvent.clientX - startX, pointerEvent.clientY - startY) < 4) return;
      dragged = true;
      const page = toPage(pointerEvent.clientX, pointerEvent.clientY);
      options.onMove(page.x, page.y);
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      if (!dragged) options.onTap();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };

  // Handle clicking on canvas to place device, hub, or an unplaced marker
  const handleCanvasClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const normX = Math.max(1, Math.min(999, Math.round(((e.clientX - rect.left) / rect.width) * 1000)));
    const normY = Math.max(1, Math.min(999, Math.round(((e.clientY - rect.top) / rect.height) * 1000)));

    if (placingUnplacedId) {
      const target = pageDetections.find(d => d.id === placingUnplacedId);
      if (target) {
        onUpdateDevice({
          ...target,
          x: normX,
          y: normY,
          status: 'modified',
        });
        onSelectDevice(target.id);
      }
      setPlacingUnplacedId(null);
      return;
    }

    if (placementMode === 'none') {
      if ((e.target as HTMLElement).tagName === 'DIV' && !(e.target as HTMLElement).dataset.pin) {
        onSelectDevice(null);
        setSelectedHubId(null);
      }
      return;
    }

    if (placementMode === 'add_device') {
      const subTypeMap: Record<DeviceCategory, string> = {
        light_switch: `${newDeviceGang}-Gang Smart Light Switch`,
        shutter_switch: 'Motorized Roller Shutter Switch',
        ac_control: 'Smart AC Thermostat',
        gateway: 'Smart Gateway / Hub',
        repeater: 'Mains Range Extender / Repeater',
        dimmer: 'Dimmer Switch',
        double_dimmer: 'Double Dimmer Switch',
        presence_sensor: 'Presence Sensor (mmWave)',
        motion_sensor: 'Motion Sensor (PIR)',
        water_sensor: 'Water Leak Sensor',
        gas_sensor: 'Gas Sensor',
        light_socket: 'Light Socket (load point)',
        floor_light_socket: 'Floor Light Socket (load point)',
        unclassified: 'Unclassified Control Point',
      };

      // The room it is dropped in is the room it belongs to, read from the drawing's own room
      // names and walls, so the review table and the room breakdown agree with the plan.
      const placedRoom = roomMap?.roomAt(normX, normY);
      const newDev: Omit<DeviceDetection, 'id'> = {
        projectId: project.id,
        drawingId: activeDrawing?.id || 'manual',
        pageNumber: activePage,
        floorId: activeDrawing?.floorId,
        category: newDeviceCategory,
        gangCount: newDeviceCategory === 'light_switch' ? newDeviceGang : null,
        way: newDeviceCategory === 'light_switch' ? newDeviceWay : null,
        subType: subTypeMap[newDeviceCategory],
        room: placedRoom ? prettyRoomName(placedRoom) : 'Unknown Room',
        x: Math.max(0, Math.min(normX, 1000)),
        y: Math.max(0, Math.min(normY, 1000)),
        status: 'approved',
        source: 'manual',
        // A sensor is battery powered: it reports through the mesh, it cannot repeat it.
        isZigbeeRouter: !isSensor(newDeviceCategory),
        notes: 'Added by hand on floor plan',
      };

      onAddDevice(newDev);
      setPlacementMode('none');
    } else if (placementMode === 'add_hub') {
      const newHub: Omit<ZigbeeHub, 'id'> = {
        name: `Zigbee Gateway ${project.zigbeeConfig.hubs.length + 1}`,
        drawingId: activeDrawing?.id || 'manual',
        pageNumber: activePage,
        x: Math.max(0, Math.min(normX, 1000)),
        y: Math.max(0, Math.min(normY, 1000)),
        model: 'ProSmart Zigbee 3.0 Ethernet Gateway',
        maxChildNodes: 128,
        connection: 'wired',
        ipOrLocationNotes: 'Placed via Drawing Inspector',
      };

      onAddHub(newHub);
      setPlacementMode('none');
    }
  };

  return (
    <div className="relative flex flex-col flex-1 h-full overflow-hidden bg-slate-950 select-none">
      {/* Top 2-Line Floating Control Bar */}
      <div className="absolute top-4 left-4 z-20 flex flex-col gap-1.5 p-2 bg-slate-900/95 backdrop-blur border border-slate-700/80 rounded-2xl shadow-2xl max-w-[calc(100vw-32px)]">
        {/* LINE 1: Floors, Drawings & Primary Actions. On a phone this bar scrolls sideways
            instead of wrapping into a block that covers half the plan. */}
        <div className="flex items-center gap-2 flex-nowrap overflow-x-auto sm:flex-wrap sm:overflow-visible">
          {/* ProSmart Logo Badge */}
          <div className="flex items-center gap-1.5 pr-2 border-r border-slate-800 shrink-0">
            <ProSmartLogo size="xs" />
            <span className="text-xs font-black tracking-tight text-white hidden sm:inline">PROSMART</span>
          </div>

          {/* Floor Selector Dropdown & Quick Add Floor */}
          {project.floors && project.floors.length > 0 && (
            <div className="flex items-center gap-1 shrink-0">
              <span className="text-[11px] font-semibold text-slate-400 flex items-center gap-1">
                <Building2 className="w-3.5 h-3.5 text-sky-400" />
              </span>
              <select
                value={activeFloorId || project.activeFloorId || project.floors[0]?.id}
                onChange={e => onSelectFloor && onSelectFloor(e.target.value)}
                className="px-2 py-1 text-xs bg-slate-800 border border-slate-700 rounded-lg text-sky-300 font-semibold max-w-[140px] truncate"
                title="Current Floor / Story Level"
              >
                {project.floors.map(f => (
                  <option key={f.id} value={f.id}>
                    {f.name} (L{f.level})
                  </option>
                ))}
              </select>
            </div>
          )}

          {onAddFloor && (
            <button
              onClick={onAddFloor}
              className="flex items-center gap-1 px-2 py-1 text-xs font-semibold text-sky-400 bg-sky-950/40 hover:bg-sky-900/60 border border-sky-800/60 rounded-lg transition-colors whitespace-nowrap shrink-0"
              title="Add Floor to Building"
            >
              <Plus className="w-3 h-3" />
              <span>Add Floor</span>
            </button>
          )}

          <div className="w-px h-4 bg-slate-800 my-auto hidden sm:block" />

          {/* PRIMARY ACTION: COUNT LIGHT SWITCHES */}
          <button
            onClick={onOpenSwitchCounter}
            className="flex items-center gap-1.5 px-3 py-1 text-xs font-bold text-white bg-gradient-to-r from-sky-500 via-blue-600 to-indigo-600 hover:from-sky-400 hover:to-indigo-500 rounded-lg shadow-md shadow-sky-950 transition-all border border-sky-300/40 whitespace-nowrap shrink-0 animate-pulse hover:animate-none"
            title="Scan blueprint and automatically count light switches by gang count"
          >
            <Zap className="w-3.5 h-3.5 text-amber-300" />
            <span>Count Light Switches</span>
          </button>

          {/* Drawing Switcher if multiple drawings */}
          {project.drawings.length > 1 && (
            <select
              value={activeDrawing?.id}
              onChange={e => onSelectDrawing(e.target.value)}
              className="px-2 py-1 text-xs bg-slate-800 border border-slate-700 rounded-lg text-slate-200 max-w-[140px] truncate"
              title="Switch Active Drawing"
            >
              {project.drawings.map(d => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          )}

          {/* Upload Another PDF / Drawing Button */}
          <input
            ref={fileInputRef}
            type="file"
            accept="*/*"
            className="hidden"
            onChange={handleDirectUpload}
          />
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={isUploading}
            className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-sky-300 bg-sky-950/50 hover:bg-sky-900/70 border border-sky-800/80 rounded-lg transition-colors whitespace-nowrap shrink-0"
            title="Upload another PDF, DXF, DWG, or Image drawing"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>{isUploading ? 'Uploading...' : 'Upload Drawing / PDF'}</span>
          </button>

          {/* Delete Active Drawing / Image Button */}
          {activeDrawing && (
            <button
              type="button"
              onClick={() => setDrawingPendingDelete(activeDrawing)}
              className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-rose-300 hover:text-white bg-rose-950/40 hover:bg-rose-900/60 border border-rose-800/60 rounded-lg transition-colors whitespace-nowrap shrink-0"
              title="Delete this uploaded image/drawing"
            >
              <Trash2 className="w-3.5 h-3.5 text-rose-400" />
              <span className="hidden sm:inline">Delete Drawing</span>
            </button>
          )}

          {/* Multi-page Navigation */}
          {activeDrawing && activeDrawing.pageCount > 1 && (
            <div className="flex items-center gap-1 text-xs text-slate-300 pl-1 border-l border-slate-800 shrink-0">
              <button
                disabled={activePage <= 1}
                onClick={() => onChangePage(activePage - 1)}
                className="p-1 hover:bg-slate-800 disabled:opacity-40 rounded"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="font-mono tabular-nums px-1 text-[11px]">
                {activePage} / {activeDrawing.pageCount}
              </span>
              <button
                disabled={activePage >= activeDrawing.pageCount}
                onClick={() => onChangePage(activePage + 1)}
                className="p-1 hover:bg-slate-800 disabled:opacity-40 rounded"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* LINE 2: Inspection & Canvas Tools */}
        <div className="flex items-center gap-2 pt-1.5 border-t border-slate-800/90 flex-nowrap overflow-x-auto sm:flex-wrap sm:overflow-visible">
          {/* Zoom & Fit Cluster */}
          <div className="flex items-center gap-0.5 bg-slate-950/80 p-0.5 rounded-lg border border-slate-800">
            <button
              onClick={() => setZoom(z => Math.min(z * 1.2, 6))}
              className="p-1 text-slate-300 hover:text-white hover:bg-slate-800 rounded transition-colors"
              title="Zoom In"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <span className="text-[10px] font-mono text-slate-400 px-1 tabular-nums">
              {Math.round(zoom * 100)}%
            </span>
            <button
              onClick={() => setZoom(z => Math.max(z / 1.2, 0.4))}
              className="p-1 text-slate-300 hover:text-white hover:bg-slate-800 rounded transition-colors"
              title="Zoom Out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={handleResetZoom}
              className="p-1 text-slate-300 hover:text-white hover:bg-slate-800 rounded transition-colors"
              title="Fit to Screen"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="w-px h-4 bg-slate-800 my-auto" />

          {/* Add Device Mode */}
          <button
            onClick={() => setPlacementMode(m => (m === 'add_device' ? 'none' : 'add_device'))}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg transition-all ${
              placementMode === 'add_device'
                ? 'bg-sky-500 text-white shadow-md shadow-sky-900'
                : 'text-slate-300 hover:text-white hover:bg-slate-800'
            }`}
            title="Add Device on Drawing"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Device
          </button>

          {/* Add Zigbee Hub Mode */}
          <button
            onClick={() => setPlacementMode(m => (m === 'add_hub' ? 'none' : 'add_hub'))}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg transition-all ${
              placementMode === 'add_hub'
                ? 'bg-purple-600 text-white shadow-md shadow-purple-900'
                : 'text-slate-300 hover:text-white hover:bg-slate-800'
            }`}
            title="Place Zigbee Coordinator"
          >
            <Radio className="w-3.5 h-3.5" />
            Place Hub
          </button>

          {/* Coverage rings: off until he asks for them, so a plan opens readable */}
          <button
            onClick={() => {
              const next = !project.zigbeeConfig.showWaveOverlay;
              // One tap for the whole coverage view: the reach rings and the mesh links that say who
              // reads from whom. The RF panel keeps them as two separate switches for fine control.
              onUpdateProjectConfig({
                ...project.zigbeeConfig,
                showWaveOverlay: next,
                showMeshLinks: next,
              });
            }}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg transition-all ${
              project.zigbeeConfig.showWaveOverlay
                ? 'bg-sky-500/20 text-sky-200 border border-sky-500/50 shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
            }`}
            title="Show or hide the Zigbee reach rings on the plan"
          >
            <Radar className="w-3.5 h-3.5 text-sky-400" />
            Coverage: {project.zigbeeConfig.showWaveOverlay ? 'ON' : 'OFF'}
          </button>

          {/* Zigbee Mesh HEATWAVE Toggle & Settings */}
          <div className="relative">
            <button
              onClick={() =>
                onUpdateProjectConfig({
                  ...project.zigbeeConfig,
                  showHeatwave: !project.zigbeeConfig.showHeatwave,
                })
              }
              className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg transition-all ${
                project.zigbeeConfig.showHeatwave
                  ? 'bg-gradient-to-r from-amber-500/20 to-purple-500/20 text-amber-300 border border-amber-500/50 shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
              }`}
              title="Toggle Zigbee RF Mesh Heatwave Simulation"
            >
              <Flame className="w-3.5 h-3.5 text-amber-400 animate-pulse" />
              Heatwave: {project.zigbeeConfig.showHeatwave ? 'ON' : 'OFF'}
            </button>

            {project.zigbeeConfig.showHeatwave && (
              <button
                onClick={() => setShowHeatwaveSettings(!showHeatwaveSettings)}
                className="p-1 text-amber-400 hover:text-amber-200 rounded ml-0.5"
                title="Heatwave Intensity & Pulse Settings"
              >
                <Sliders className="w-3 h-3" />
              </button>
            )}

            {/* Heatwave Settings Dropdown */}
            {showHeatwaveSettings && (
              <div className="absolute left-0 mt-2 w-64 p-3 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl z-50 text-xs space-y-3">
                <div className="flex items-center justify-between pb-1.5 border-b border-slate-800">
                  <span className="font-bold text-amber-300 flex items-center gap-1">
                    <Flame className="w-3.5 h-3.5" /> RF Heatwave Tuning
                  </span>
                  <button onClick={() => setShowHeatwaveSettings(false)} className="text-slate-400 hover:text-white">
                    ✕
                  </button>
                </div>

                <div>
                  <div className="flex justify-between text-[11px] text-slate-300 mb-1">
                    <span>Intensity / Bloom</span>
                    <span className="font-mono text-amber-400">
                      {Math.round(project.zigbeeConfig.heatwaveIntensity * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min="0.2"
                    max="1.0"
                    step="0.05"
                    value={Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)}
                    onChange={e =>
                      onUpdateProjectConfig({
                        ...project.zigbeeConfig,
                        heatwaveIntensity: parseFloat(e.target.value),
                      })
                    }
                    className="w-full accent-amber-500 bg-slate-800 rounded cursor-pointer"
                  />
                </div>

                <label className="flex items-center justify-between text-[11px] text-slate-300 cursor-pointer">
                  <span>Animated Heatwave Pulse</span>
                  <input
                    type="checkbox"
                    checked={project.zigbeeConfig.heatwaveAnimated}
                    onChange={e =>
                      onUpdateProjectConfig({
                        ...project.zigbeeConfig,
                        heatwaveAnimated: e.target.checked,
                      })
                    }
                    className="w-3.5 h-3.5 accent-amber-500 rounded"
                  />
                </label>

                <div className="p-2 rounded bg-slate-950 border border-slate-800 text-[10px] space-y-1">
                  <span className="text-slate-400 block font-semibold">RF Signal Heat Gradient</span>
                  <div className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-400" />
                    <span className="text-slate-300">&gt; -60 dBm (Core / Router)</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-amber-400" />
                    <span className="text-slate-300">-70 dBm (Good Mesh Zone)</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-rose-500" />
                    <span className="text-slate-300">&lt; -85 dBm (Attenuated Edge)</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Mode Sub-Bar when adding device */}
      {placementMode === 'add_device' && (
        <div className="absolute top-[96px] left-4 z-20 flex items-center gap-2 p-2 bg-slate-900 border border-sky-500/50 rounded-xl shadow-2xl">
          <span className="text-xs font-semibold text-sky-400 flex items-center gap-1">
            <Crosshair className="w-3.5 h-3.5" />
            Click on drawing to place:
          </span>
          <select
            value={newDeviceCategory}
            onChange={e => setNewDeviceCategory(e.target.value as DeviceCategory)}
            className="px-2 py-1 text-xs bg-slate-800 border border-slate-700 rounded-md text-slate-200"
          >
            <option value="light_switch">Lighting Switch</option>
            <option value="shutter_switch">Shutter Switch</option>
            <option value="ac_control">AC Controller / Thermostat</option>
            <option value="presence_sensor">Presence Sensor</option>
            <option value="motion_sensor">Motion Sensor (PIR)</option>
            <option value="water_sensor">Water / Leak Sensor</option>
            <option value="gas_sensor">Gas Sensor</option>
            <option value="gateway">Smart Gateway / Hub</option>
            <option value="repeater">Repeater / Range Extender</option>
            <option value="unclassified">Unclassified</option>
          </select>

          {newDeviceCategory === 'light_switch' && (
            <>
              <div className="flex items-center gap-1">
                {[1, 2, 3, 4].map(g => (
                  <button
                    key={g}
                    onClick={() => setNewDeviceGang(g)}
                    className={`px-2 py-0.5 text-xs font-mono font-semibold rounded ${
                      newDeviceGang === g ? 'bg-sky-500 text-white' : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {g}G
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1 pl-1 border-l border-slate-700">
                {(['oneWay', 'twoWay'] as SwitchWay[]).map(w => (
                  <button
                    key={w}
                    onClick={() => setNewDeviceWay(w)}
                    className={`px-2 py-0.5 text-xs font-mono font-semibold rounded ${
                      newDeviceWay === w ? 'bg-indigo-500 text-white' : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {w === 'oneWay' ? '1W' : '2W'}
                  </button>
                ))}
              </div>
            </>
          )}

          <button
            onClick={() => setPlacementMode('none')}
            className="ml-2 text-xs text-slate-400 hover:text-white px-2 py-0.5"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Canvas + Unplaced List Beside Plan Container */}
      <div className="relative flex-1 w-full min-h-0 overflow-hidden flex flex-row">
        <div className="relative flex-1 min-w-0 h-full overflow-hidden flex flex-col">
        {/* Main Canvas Viewport */}
        <div
          ref={containerRef}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          className={`relative flex-1 w-full h-full overflow-hidden flex items-center justify-center ${
            placementMode !== 'none' || placingUnplacedId
              ? 'cursor-crosshair'
              : isDragging
              ? 'cursor-grabbing'
              : 'cursor-grab'
          }`}
        >
          <div
            data-drawing-canvas="true"
            onClick={handleCanvasClick}
            onDragOver={e => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
            }}
            onDrop={e => {
              e.preventDefault();
              const droppedId = e.dataTransfer.getData('text/plain') || draggingUnplacedId;
              if (!droppedId) return;
              const target = pageDetections.find(d => d.id === droppedId);
              if (!target) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const normX = Math.max(1, Math.min(999, Math.round(((e.clientX - rect.left) / rect.width) * 1000)));
              const normY = Math.max(1, Math.min(999, Math.round(((e.clientY - rect.top) / rect.height) * 1000)));
              onUpdateDevice({
                ...target,
                x: normX,
                y: normY,
                status: 'modified',
              });
              onSelectDevice(target.id);
              setDraggingUnplacedId(null);
              setPlacingUnplacedId(null);
            }}
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: 'center center',
              transition: isDragging ? 'none' : 'transform 0.05s ease-out',
            }}
            className={`relative inline-block border bg-white shadow-2xl rounded-sm ${
              draggingUnplacedId || placingUnplacedId ? 'border-amber-400/70 ring-2 ring-amber-400/30' : 'border-slate-800'
            }`}
          >
          {/* Base Drawing Image */}
          {activeDrawing?.dataUrl ? (
            <img
              src={paperDataUrl || activeDrawing.dataUrl}
              alt={activeDrawing.name}
              className="max-w-none pointer-events-none block"
              style={{ width: '1200px', height: 'auto' }}
              draggable={false}
            />
          ) : (
            <div className="w-[1200px] h-[800px] flex flex-col items-center justify-center bg-slate-900 text-slate-500 p-8">
              <Upload className="w-12 h-12 text-slate-700 mb-3" />
              <p className="text-sm font-bold text-slate-300">No Drawing Loaded</p>
              <p className="text-xs text-slate-500 mt-1 max-w-sm text-center">
                Start a new project or upload a PDF, DXF, or image floor plan to begin.
              </p>
              <div className="mt-4 flex items-center gap-2.5">
                {onNewProject && (
                  <button
                    type="button"
                    onClick={onNewProject}
                    className="px-4 py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-300 text-xs font-semibold rounded-lg shadow-sm flex items-center gap-1.5 transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    New Project
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="px-4 py-2 bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold rounded-lg shadow-sm flex items-center gap-1.5 transition-colors"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Upload Drawing Now
                </button>
              </div>
            </div>
          )}

          {/* Zigbee Mesh RF Heatwave / Heatmap & Wave Overlay */}
          {(project.zigbeeConfig.showWaveOverlay ||
            project.zigbeeConfig.showHeatwave ||
            project.zigbeeConfig.showMeshLinks) && (
            <svg
              className="absolute inset-0 w-full h-full pointer-events-none"
              viewBox="0 0 1000 1000"
              preserveAspectRatio="none"
            >
              <defs>
                {/* Authentic 3-Tier Radio Heatwave Gradients */}
                <radialGradient id="hubHeatwaveGrad" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#10b981" stopOpacity={0.7 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="25%" stopColor="#06b6d4" stopOpacity={0.55 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="55%" stopColor="#f59e0b" stopOpacity={0.35 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="85%" stopColor="#ef4444" stopOpacity={0.15 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="100%" stopColor="#ef4444" stopOpacity="0" />
                </radialGradient>

                {/* Signal strength as three nested clouds: strong inside half the reach, good to
                    80% of it, weak to the edge. The reach itself is already the in-wall figure, so
                    the cloud is what a gateway screwed into a wall box actually delivers, not a
                    ceiling-mounted one. */}
                <radialGradient id="rfStrongGrad" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#22c55e" stopOpacity={0.75 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="70%" stopColor="#22c55e" stopOpacity={0.6 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="100%" stopColor="#22c55e" stopOpacity="0" />
                </radialGradient>
                <radialGradient id="rfGoodGrad" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#eab308" stopOpacity={0.7 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="70%" stopColor="#eab308" stopOpacity={0.5 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="100%" stopColor="#eab308" stopOpacity="0" />
                </radialGradient>
                <radialGradient id="rfWeakGrad" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#f97316" stopOpacity={0.6 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="70%" stopColor="#f97316" stopOpacity={0.38 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="100%" stopColor="#f97316" stopOpacity="0" />
                </radialGradient>

                <radialGradient id="routerHeatwaveGrad" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#06b6d4" stopOpacity={0.6 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="35%" stopColor="#38bdf8" stopOpacity={0.4 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="70%" stopColor="#f59e0b" stopOpacity={0.25 * Math.max(0.6, project.zigbeeConfig.heatwaveIntensity)} />
                  <stop offset="100%" stopColor="#f59e0b" stopOpacity="0" />
                </radialGradient>

                {/* SVG Animations for Undulating RF Wave Pulses */}
                {project.zigbeeConfig.heatwaveAnimated && (
                  <style>
                    {`
                      @keyframes rfPulse {
                        0% { r: ${zigbeeStatus.normalizedRadius * 0.25}; opacity: 0.8; }
                        50% { r: ${zigbeeStatus.normalizedRadius * 0.75}; opacity: 0.45; }
                        100% { r: ${zigbeeStatus.normalizedRadius}; opacity: 0; }
                      }
                      .rf-animated-ring {
                        animation: rfPulse 2.8s cubic-bezier(0.2, 0.8, 0.4, 1) infinite;
                        transform-origin: center;
                      }
                    `}
                  </style>
                )}
              </defs>

              {/* 1. RF HEATWAVE CONTINUOUS COVERAGE BLOOM */}
              {project.zigbeeConfig.showHeatwave && (
                <g>
                  {/* Gateways Heatwave Bloom */}
                  {pageHubs.map(hub => {
                    const r = zigbeeStatus.normalizedRadius;
                    return (
                      <g key={`heatwave-hub-${hub.id}`}>
                        <ellipse cx={hub.x} cy={hub.y} rx={r} ry={r * sheetVerticalScale} fill="url(#rfWeakGrad)" />
                        <ellipse cx={hub.x} cy={hub.y} rx={r * 0.8} ry={r * 0.8 * sheetVerticalScale} fill="url(#rfGoodGrad)" />
                        <ellipse cx={hub.x} cy={hub.y} rx={r * 0.5} ry={r * 0.5 * sheetVerticalScale} fill="url(#rfStrongGrad)" />
                      </g>
                    );
                  })}

                  {/* The cloud of the position the model suggests, so a fresh sheet shows it */}
                  {suggestedHubs.map(hub => {
                    const r = zigbeeStatus.normalizedRadius;
                    return (
                      <g key={`heatwave-suggested-${hub.id}`} opacity={0.75}>
                        <ellipse cx={hub.x} cy={hub.y} rx={r} ry={r * sheetVerticalScale} fill="url(#rfWeakGrad)" strokeDasharray="4 3" />
                        <ellipse cx={hub.x} cy={hub.y} rx={r * 0.8} ry={r * 0.8 * sheetVerticalScale} fill="url(#rfGoodGrad)" />
                        <ellipse cx={hub.x} cy={hub.y} rx={r * 0.5} ry={r * 0.5 * sheetVerticalScale} fill="url(#rfStrongGrad)" />
                      </g>
                    );
                  })}

                  {/* Routers (Mains-powered switches) Heatwave Bloom */}
                  {placedDetections
                    .filter(d => d.isZigbeeRouter)
                    .map(router => {
                      const r = zigbeeStatus.normalizedRadius * 0.85;
                      return (
                        <ellipse
                          key={`heatwave-router-${router.id}`}
                          cx={router.x}
                          cy={router.y}
                          rx={r}
                          ry={r * sheetVerticalScale}
                          fill="url(#routerHeatwaveGrad)"
                        />
                      );
                    })}
                </g>
              )}

              {/* 2. CONCENTRIC RF WAVE RINGS & PULSE */}
              {project.zigbeeConfig.showWaveOverlay && (
                <>
                  {/* The gateway's reach: one ring, no fill, with the distance written on it. */}
                  {pageHubs.map(hub => {
                    const r = zigbeeStatus.normalizedRadius;
                    return (
                      <g key={`hub-wave-${hub.id}`}>
                        <ellipse
                          cx={hub.x}
                          cy={hub.y}
                          rx={r}
                          ry={r * sheetVerticalScale}
                          stroke="#38bdf8"
                          strokeWidth="1.4"
                          strokeDasharray="7 6"
                          fill="none"
                          opacity="0.6"
                        />
                        <text
                          x={hub.x}
                          y={Math.max(10, hub.y - r * sheetVerticalScale - 3)}
                          fill="#7dd3fc"
                          fontSize="11"
                          textAnchor="middle"
                          opacity="0.9"
                        >
                          {zigbeeStatus.effectiveRadiusMeters} m
                        </text>
                      </g>
                    );
                  })}

                  {/* Every mains-powered switch and repeater repeats the mesh, so each carries the
                      same reach. One light ring each, no fill: at 29 devices this has to read as
                      texture, not as 29 overlapping shapes. */}
                  {placedDetections
                    .filter(d => d.isZigbeeRouter)
                    .map(router => {
                      const r = zigbeeStatus.normalizedRadius * 0.75;
                      return (
                        <ellipse
                          key={`router-wave-${router.id}`}
                          cx={router.x}
                          cy={router.y}
                          rx={r}
                          ry={r * sheetVerticalScale}
                          stroke="#7dd3fc"
                          strokeWidth="0.9"
                          strokeDasharray="2 7"
                          fill="none"
                          opacity="0.42"
                        />
                      );
                    })}
                </>
              )}

              {/* 3. MESH ROUTING LINK LINES: each device to the node it actually reads from */}
              {project.zigbeeConfig.showMeshLinks &&
                meshLinks.map(link => (
                  <line
                    key={`link-${link.childId}`}
                    x1={link.x1}
                    y1={link.y1}
                    x2={link.x2}
                    y2={link.y2}
                    stroke={link.dead || link.estimated ? '#f59e0b' : '#0ea5e9'}
                    strokeWidth={link.hop > 1 ? '1.1' : '1.6'}
                    strokeDasharray={link.dead || link.estimated ? '4 4' : 'none'}
                    opacity={link.dead || link.estimated ? 0.5 : 0.45}
                  />
                ))}
            </svg>
          )}

          {/* What the overlays mean. Both are model estimates from the drawing scale, not surveys. */}
          <div className="absolute top-2 right-2 z-30 flex flex-col items-end gap-1.5 pointer-events-none">
            {project.zigbeeConfig.showWaveOverlay &&
              (pageHubs.length > 0 || placedDetections.some(d => d.isZigbeeRouter)) && (
                <div className="rounded-lg bg-slate-900/85 border border-sky-700/60 px-2.5 py-2 text-[10px] text-slate-200 space-y-1">
                  <div className="font-semibold text-sky-300">Coverage rings</div>
                  <div className="flex items-center gap-1.5">
                    <span className="w-4 border-t border-dashed border-sky-400" /> gateway reach{' '}
                    {zigbeeStatus.effectiveRadiusMeters} m
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="w-4 border-t border-dotted border-sky-300/70" /> each switch or repeater{' '}
                    {Math.round(zigbeeStatus.effectiveRadiusMeters * 0.75 * 10) / 10} m
                  </div>
                  <div className="text-slate-400">
                    indoor reach after wall loss ({project.zigbeeConfig.wallType.replace(/_/g, ' ')}), not a survey
                  </div>
                </div>
              )}

            {project.zigbeeConfig.showHeatwave && pageHubs.length > 0 && (
              <div className="rounded-lg bg-slate-900/85 border border-slate-700 px-2.5 py-2 text-[10px] text-slate-200 space-y-1">
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" /> strong (inside half the reach)
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-yellow-500" /> good (to 80%)
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-orange-500" /> weak (to the edge)
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-rose-600" /> dead zone: no gateway in reach
                </div>
                <div className="text-slate-400 pt-0.5">gateway mounted in a wall box, not on the ceiling</div>
              </div>
            )}
          </div>

          {/* Placed Zigbee Hub Markers */}
          {pageHubs.map(hub => (
            <div
              key={hub.id}
              data-pin="true"
              onClick={e => {
                e.stopPropagation();
                setSelectedHubId(hub.id);
              }}
              style={{
                left: `${hub.x / 10}%`,
                top: `${hub.y / 10}%`,
                transform: 'translate(-50%, -50%)',
                touchAction: 'none',
              }}
              className="absolute z-20 group cursor-grab active:cursor-grabbing"
              onMouseDown={event => event.stopPropagation()}
              onPointerDown={event => {
                // A press is a selection, a press that moves is a drag. preventDefault is deliberately
                // not called: Safari on macOS then never sends the click, which is why Remove looked
                // dead on a Mac. Selection is decided on pointerup instead, by whether the point moved.
                event.stopPropagation();
                const marker = event.currentTarget as HTMLElement;
                const canvas = (marker.closest('[data-drawing-canvas]') || marker.parentElement) as HTMLElement | null;
                if (!canvas) return;
                const startX = event.clientX;
                const startY = event.clientY;
                let dragged = false;
                const move = (pointerEvent: PointerEvent) => {
                  if (!dragged && Math.hypot(pointerEvent.clientX - startX, pointerEvent.clientY - startY) < 4) return;
                  dragged = true;
                  const rect = canvas.getBoundingClientRect();
                  const normX = Math.max(1, Math.min(999, Math.round(((pointerEvent.clientX - rect.left) / rect.width) * 1000)));
                  const normY = Math.max(1, Math.min(999, Math.round(((pointerEvent.clientY - rect.top) / rect.height) * 1000)));
                  onMoveHub(hub.id, normX, normY);
                };
                const stop = () => {
                  window.removeEventListener('pointermove', move);
                  window.removeEventListener('pointerup', stop);
                  window.removeEventListener('pointercancel', stop);
                  if (!dragged) setSelectedHubId(hub.id);
                };
                window.addEventListener('pointermove', move);
                window.addEventListener('pointerup', stop);
                window.addEventListener('pointercancel', stop);
              }}
              title={`Drag to move this gateway; the coverage follows it. Uplink: ${
                (hub.connection || 'wired') === 'wired' ? 'wired (Ethernet / PoE)' : 'wireless (its own Wi-Fi uplink)'
              }`}
            >
              <div
                className={`relative flex items-center justify-center w-8 h-8 rounded-lg bg-purple-600 border-2 shadow-lg text-white font-bold text-[10px] hover:scale-125 transition-transform ${
                  selectedHubId === hub.id ? 'border-amber-300 ring-2 ring-amber-300' : 'border-white'
                }`}
              >
                <Radio className="w-4 h-4 animate-pulse" />
                {(hub.connection || 'wired') === 'wireless' && (
                  <span
                    className="absolute -top-1.5 -right-1.5 px-1 rounded bg-amber-400 text-[7px] font-black text-slate-900 border border-white"
                    title="Wireless uplink"
                  >
                    WL
                  </span>
                )}
              </div>

              {(() => {
                const { covered, total } = directCoverageForHub(hub);
                const dead = total - covered;
                return (
                  <div
                    className={`absolute left-1/2 -translate-x-1/2 top-full mt-0.5 whitespace-nowrap rounded px-1.5 py-0.5 text-[9px] font-bold border ${
                      dead === 0
                        ? 'bg-emerald-600/90 border-emerald-300 text-white'
                        : 'bg-rose-600/90 border-rose-300 text-white'
                    }`}
                  >
                    {covered}/{total} placed{dead > 0 ? ` · ${dead} not covered` : ' · all covered'}
                  </div>
                );
              })()}

              {/* Selected: the same Remove action a module has, in the same place under the marker */}
              {selectedHubId === hub.id && (
                <div className="absolute left-1/2 -translate-x-1/2 top-full mt-7 whitespace-nowrap flex items-center gap-1 rounded-lg bg-slate-900 border border-purple-500/60 px-1.5 py-1 shadow-xl">
                  <span className="text-[10px] text-purple-200 font-bold px-1">{hub.name}</span>
                  <span className="text-[9px] text-slate-400 px-1">drag it to move it</span>
                  <button
                    onClick={event => {
                      event.stopPropagation();
                      // A gateway that is a symbol on the drawing is a device, not a placed hub:
                      // filtering the hub list by its id would find nothing and Remove would look
                      // dead. It deletes the symbol instead.
                      if (hub.id.startsWith('hub-from-plan-')) {
                        onDeleteDevice(hub.id.replace('hub-from-plan-', ''));
                      } else {
                        onDeleteHub(hub.id);
                      }
                      setSelectedHubId(null);
                    }}
                    className="px-2 py-1 bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 font-medium rounded text-[10px] flex items-center gap-1"
                  >
                    <Trash2 className="w-3 h-3" /> Remove
                  </button>
                </div>
              )}

              {/* Tooltip */}
              <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 hidden group-hover:flex flex-col items-center bg-slate-900 border border-purple-500/60 text-slate-100 text-xs px-2.5 py-1.5 rounded-lg shadow-2xl whitespace-nowrap pointer-events-auto">
                <span className="font-bold text-purple-300">{hub.name}</span>
                <span className="text-[10px] text-slate-400">{hub.model}</span>
                <span className="text-[10px] text-slate-400 font-semibold">drag to move · click to select</span>
              </div>
            </div>
          ))}

          {/* Suggested Gateway Marker: dashed, so it reads as advice and not as something installed */}
          {suggestedHubs.map(hub => {
            const { covered, total } = directCoverageForHub(hub);
            const dead = total - covered;
            return (
              <div
                key={hub.id}
                data-pin="true"
                style={{
                  left: `${hub.x / 10}%`,
                  top: `${hub.y / 10}%`,
                  transform: 'translate(-50%, -50%)',
                }}
                className="absolute z-20 group cursor-pointer"
                title="Suggested gateway position: press Place here to make it real"
              >
                <div className="relative flex items-center justify-center w-8 h-8 rounded-lg bg-slate-900/90 border-2 border-dashed border-purple-400 text-purple-200 shadow-lg">
                  <Radio className="w-4 h-4" />
                </div>
                <div
                  className={`absolute left-1/2 -translate-x-1/2 top-full mt-0.5 whitespace-nowrap rounded px-1.5 py-0.5 text-[9px] font-bold border ${
                    dead === 0
                      ? 'bg-emerald-600/90 border-emerald-300 text-white'
                      : 'bg-rose-600/90 border-rose-300 text-white'
                  }`}
                >
                  {covered}/{total} placed{dead > 0 ? ` · ${dead} not covered` : ' · all covered'}
                </div>
                <button
                  onClick={event => {
                    event.stopPropagation();
                    onAddHub({
                      name: `Gateway ${project.zigbeeConfig.hubs.length + 1}`,
                      drawingId: hub.drawingId,
                      pageNumber: hub.pageNumber,
                      x: hub.x,
                      y: hub.y,
                      model: hub.model,
                      maxChildNodes: hub.maxChildNodes,
                      connection: 'wired',
                      ipOrLocationNotes: 'Placed from the suggested position on the plan',
                    });
                  }}
                  className="absolute left-1/2 -translate-x-1/2 top-full mt-4 whitespace-nowrap rounded bg-sky-600 hover:bg-sky-500 text-white text-[9px] font-bold px-1.5 py-0.5 shadow"
                >
                  Place here
                </button>
              </div>
            );
          })}

          {/* Placed Device Pins */}
          {placedDetections.map(device => {
            const isSelected = selectedDeviceId === device.id;
            const meshInfo = evaluatedById.get(device.id);
            const isDeadZone = (meshInfo?.zigbeeSignalLevel ?? device.zigbeeSignalLevel) === 'unreachable';
            const { badgeBg, label, strokeLabel } = getPinVisual(device);

            return (
              <div
                key={device.id}
                data-pin="true"
                onPointerDown={event =>
                  beginMarkDrag(event, {
                    onMove: (x, y) => {
                      if (x === device.x && y === device.y) return;
                      // Dragging a device into another room moves its room with it.
                      const movedRoom = roomMap?.roomAt(x, y);
                      onUpdateDevice({
                        ...device,
                        x,
                        y,
                        room: movedRoom ? prettyRoomName(movedRoom) : device.room,
                        status: 'modified',
                      });
                    },
                    onTap: () => onSelectDevice(device.id),
                  })
                }
                onMouseDown={event => event.stopPropagation()}
                onClick={event => event.stopPropagation()}
                style={{
                  left: `${device.x / 10}%`,
                  top: `${device.y / 10}%`,
                  transform: 'translate(-50%, -50%)',
                  touchAction: 'none',
                }}
                title={[
                  device.notes || `${device.subType}${strokeLabel ? ` (${strokeLabel})` : ''}`,
                  meshInfo?.meshLabel
                    ? `${meshInfo.meshLabel} reads from ${meshInfo.meshParent?.label ?? 'nothing, out of reach'}`
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                className="absolute z-10 group cursor-pointer"
              >
                <div
                  className={`flex items-center justify-center gap-1 min-w-[28px] h-6 px-1.5 rounded-full border-2 text-white font-mono font-bold text-[8px] leading-none whitespace-nowrap shadow-lg transition-transform ${badgeBg} ${
                    isSelected
                      ? 'border-white scale-140 ring-4 ring-sky-400/50'
                      : device.needsReview
                      ? 'border-amber-300 ring-2 ring-amber-400/70 hover:scale-125'
                      : 'border-slate-900/80 hover:scale-125'
                  } ${isDeadZone ? 'ring-2 ring-rose-500 animate-pulse' : ''}`}
                >
                  <span>{label}</span>
                  {strokeLabel && (
                    <span className="text-[7px] font-semibold text-white/90 border-l border-white/30 pl-1">
                      {strokeLabel}
                    </span>
                  )}
                </div>

                {isDeadZone && project.zigbeeConfig.highlightDeadZones && (
                  <span className="absolute -top-3 -right-2 w-2.5 h-2.5 bg-rose-500 rounded-full border border-white" />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Selected Device Quick-Edit Inspector Popover */}
      {selectedDevice && (
        <div className="absolute bottom-5 right-5 z-30 w-80 p-4 bg-slate-900/95 backdrop-blur border border-slate-700 rounded-2xl shadow-2xl">
          <div className="flex items-center justify-between pb-2 mb-3 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold uppercase tracking-wider text-sky-400">
                Device Inspector
              </span>
              {selectedDevice.needsReview && (
                <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[10px] font-semibold">
                  Check this one
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-mono text-slate-400">
                {formatDetectionSource(selectedDevice.source)}
              </span>
              <button
                onClick={() => onSelectDevice(null)}
                className="text-slate-400 hover:text-white text-xs px-1"
              >
                ✕
              </button>
            </div>
          </div>

          <div className="space-y-3 text-xs">
            <div>
              <label className="text-[11px] font-medium text-slate-400 block mb-1">Category</label>
              <select
                value={selectedDevice.category}
                onChange={e => {
                  const cat = e.target.value as DeviceCategory;
                  onUpdateDevice({
                    ...selectedDevice,
                    category: cat,
                    gangCount: cat === 'light_switch' ? (selectedDevice.gangCount || 1) : null,
                    way: cat === 'light_switch' ? (selectedDevice.way ?? 'oneWay') : null,
                    isZigbeeRouter: cat === 'repeater' ? true : selectedDevice.isZigbeeRouter,
                    status: 'modified',
                  });
                }}
                className="w-full px-2.5 py-1.5 bg-slate-800 border border-slate-700 rounded-lg text-slate-200"
              >
                <option value="light_switch">Lighting Switch</option>
                <option value="shutter_switch">Motorized Shutter Switch</option>
                <option value="ac_control">AC Control / Thermostat</option>
                <option value="gateway">Smart Gateway / Hub</option>
                <option value="repeater">Repeater / Range Extender</option>
                <option value="unclassified">Unclassified / Flagged</option>
              </select>
            </div>

            {/* What this device reads from: the same parent the RF panel and the PDF print. */}
            {(() => {
              const info = evaluatedById.get(selectedDevice.id);
              if (!info || !info.meshLabel) return null;
              return (
                <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 space-y-0.5">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-sky-400">
                    Mesh link
                  </span>
                  <p className="text-[11px] text-slate-200 font-mono">
                    {info.meshLabel} → {info.meshParent?.label ?? 'nothing (out of reach)'}
                  </p>
                  <p className="text-[10px] text-slate-500 font-mono">
                    {info.meshParent
                      ? `${info.meshHopCount ?? 0} hop(s)` +
                        (info.meshParent.distanceMeters !== undefined
                          ? ` · ${info.meshParent.distanceMeters} m`
                          : '') +
                        (info.meshParent.estimated ? ' · estimated' : '')
                      : 'no gateway on this sheet'}
                  </p>
                </div>
              );
            })()}

            {selectedDevice.category === 'light_switch' && (
              <>
                <div>
                  <label className="text-[11px] font-medium text-slate-400 block mb-1">
                    Gang Count (Physical Unit × Gangs)
                  </label>
                  <div className="grid grid-cols-4 gap-1.5">
                    {[1, 2, 3, 4].map(g => (
                      <button
                        key={g}
                        onClick={() =>
                          onUpdateDevice({
                            ...selectedDevice,
                            gangCount: g,
                            subType: `${g}-Gang Smart Light Switch`,
                            needsReview: false,
                            status: 'modified',
                          })
                        }
                        className={`py-1 text-xs font-mono font-bold rounded-md transition-colors ${
                          selectedDevice.gangCount === g
                            ? 'bg-sky-500 text-white'
                            : 'bg-slate-800 text-slate-400 hover:text-white'
                        }`}
                      >
                        {g}-Gang
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="text-[11px] font-medium text-slate-400 block mb-1">
                    Switch Way (Hollow = 1-Way / Filled = 2-Way)
                  </label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {([
                      { id: 'oneWay' as SwitchWay, label: '1-Way (oneWay)' },
                      { id: 'twoWay' as SwitchWay, label: '2-Way (twoWay)' },
                    ]).map(option => (
                      <button
                        key={option.id}
                        onClick={() =>
                          onUpdateDevice({
                            ...selectedDevice,
                            way: option.id,
                            status: 'modified',
                          })
                        }
                        className={`py-1 text-xs font-mono font-bold rounded-md transition-colors ${
                          selectedDevice.way === option.id
                            ? 'bg-indigo-500 text-white'
                            : 'bg-slate-800 text-slate-400 hover:text-white'
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-slate-800/70 border border-slate-700/60 text-[11px]">
                  <span className="text-slate-400">Stem Strokes</span>
                  <span className="font-mono font-bold text-sky-300">
                    {selectedDevice.strokeCount !== null && selectedDevice.strokeCount !== undefined
                      ? `${selectedDevice.strokeCount} ${selectedDevice.strokeCount === 1 ? 'stroke' : 'strokes'}`
                      : 'Unclear'}
                  </span>
                </div>
              </>
            )}

            <div>
              <label className="text-[11px] font-medium text-slate-400 block mb-1">Assigned Room</label>
              <input
                type="text"
                value={selectedDevice.room}
                onChange={e =>
                  onUpdateDevice({
                    ...selectedDevice,
                    room: e.target.value,
                    status: 'modified',
                  })
                }
                className="w-full px-2.5 py-1.5 bg-slate-800 border border-slate-700 rounded-lg text-slate-200 font-medium"
              />
            </div>

            <div>
              <label className="text-[11px] font-medium text-slate-400 block mb-1">Model / Label</label>
              <input
                type="text"
                value={selectedDevice.subType}
                onChange={e =>
                  onUpdateDevice({
                    ...selectedDevice,
                    subType: e.target.value,
                    status: 'modified',
                  })
                }
                className="w-full px-2.5 py-1.5 bg-slate-800 border border-slate-700 rounded-lg text-slate-200"
              />
            </div>

            {selectedDevice.notes && (
              <div className="p-2 rounded-lg bg-slate-800/60 border border-slate-700/50 text-[11px] text-slate-300 leading-relaxed">
                <span className="font-semibold text-sky-400 block mb-0.5">Symbol Inspection Note</span>
                {selectedDevice.notes}
              </div>
            )}

            <div className="p-2 rounded-lg bg-slate-800/80 border border-slate-700/60 flex items-center justify-between">
              <div>
                <span className="text-[11px] text-slate-400 block">
                  {selectedDevice.x === null || selectedDevice.y === null ? 'Position on Plan' : 'Zigbee RF Status'}
                </span>
                {selectedDevice.x === null || selectedDevice.y === null ? (
                  <span className="font-semibold text-xs text-amber-300">
                    Unplaced — drag marker onto plan
                  </span>
                ) : (
                  <span
                    className={`font-semibold text-xs ${
                      selectedDevice.zigbeeSignalLevel === 'unreachable'
                        ? 'text-rose-400'
                        : 'text-emerald-400'
                    }`}
                  >
                    {selectedDevice.zigbeeSignalLevel === 'unreachable'
                      ? 'Dead Zone (Out of Range)'
                      : 'Mesh Connected'}
                  </span>
                )}
              </div>
              <span className="text-[11px] font-mono text-slate-400">
                {selectedDevice.x === null || selectedDevice.y === null
                  ? 'Unplaced'
                  : selectedDevice.distanceToHubOrRouterMeters !== undefined
                  ? `${selectedDevice.distanceToHubOrRouterMeters}m reach`
                  : 'No hub'}
              </span>
            </div>

            <div className="flex items-center gap-2 pt-2 border-t border-slate-800">
              <button
                onClick={() => {
                  onUpdateDevice({ ...selectedDevice, status: 'approved', needsReview: false });
                  onSelectDevice(null);
                }}
                className="flex-1 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-medium rounded-lg text-xs flex items-center justify-center gap-1"
              >
                <Check className="w-3.5 h-3.5" /> Approve
              </button>
              <button
                onClick={() =>
                  onUpdateDevice({
                    ...selectedDevice,
                    status: selectedDevice.status === 'flagged' ? 'unreviewed' : 'flagged',
                    needsReview: selectedDevice.status !== 'flagged',
                  })
                }
                className={`px-2.5 py-1.5 font-medium rounded-lg text-xs flex items-center justify-center gap-1 ${
                  selectedDevice.status === 'flagged'
                    ? 'bg-amber-500/30 text-amber-200'
                    : 'bg-slate-800 hover:bg-amber-500/20 text-amber-300'
                }`}
                title="Flag for review"
              >
                <AlertTriangle className="w-3.5 h-3.5" /> Flag
              </button>
              <button
                onClick={() => {
                  onDeleteDevice(selectedDevice.id);
                  onSelectDevice(null);
                }}
                className="px-2.5 py-1.5 bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 font-medium rounded-lg text-xs flex items-center justify-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" /> Remove
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Live Switch Counter HUD Ribbon (Pinned Bottom-Left) */}
      <div className="absolute bottom-5 left-5 z-20 flex flex-wrap items-center gap-2.5 p-2 px-3 bg-slate-900/95 backdrop-blur border border-slate-700/80 rounded-xl shadow-2xl text-xs">
        <span className="font-bold text-slate-200 flex items-center gap-1.5">
          <Zap className={`w-3.5 h-3.5 ${isAnalysisIncomplete ? 'text-rose-400' : 'text-sky-400'}`} />
          {isAnalysisIncomplete ? 'Partial Switch Count (Incomplete):' : 'Switches on Plan:'}
        </span>

        <div className="flex items-center gap-1 font-mono text-[11px]">
          <span className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 font-bold" title="1-Gang Light Switches">
            1G: {oneGangs}
          </span>
          <span className="px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/30 font-bold" title="2-Gang Light Switches">
            2G: {twoGangs}
          </span>
          <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 font-bold" title="3-Gang Light Switches">
            3G: {threeGangs}
          </span>
          <span className="px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30 font-bold" title="4-Gang Light Switches">
            4G: {fourGangs}
          </span>
        </div>

        <div className="w-px h-4 bg-slate-700" />

        <span className="font-bold text-white font-mono text-xs">
          {totalSwitches} Units <span className="text-sky-400 font-normal">({totalGangs} Gangs)</span>
        </span>

        {isAnalysisIncomplete && (
          <span className="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40 text-[10px] font-bold">
            Incomplete · Unread: {unreadAreas.join(', ') || 'quadrant(s)'}
          </span>
        )}

        <button
          onClick={onOpenSwitchCounter}
          className="ml-1 px-2.5 py-1 bg-sky-600 hover:bg-sky-500 text-white font-bold rounded-lg text-[11px] transition-colors flex items-center gap-1 shadow-sm"
          title="Scan and Count Switches with AI and CAD vector recognition"
        >
          <Sparkles className="w-3 h-3 text-amber-300" /> Scan / Count
        </button>
      </div>
      </div>

        {/* Side Panel Beside the Plan: Incomplete Analysis / Unread Areas & Unplaced List */}
        {(unplacedDetections.length > 0 || isAnalysisIncomplete) && (
          <aside className="w-64 sm:w-72 shrink-0 z-20 border-l border-amber-500/30 bg-slate-900/95 backdrop-blur flex flex-col min-h-0">
            {isAnalysisIncomplete && (
              <div className="p-3 border-b border-rose-500/40 bg-rose-950/50 space-y-1.5 shrink-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40 text-[11px] font-bold">
                    Incomplete Analysis
                  </span>
                  <span className="text-[10px] font-semibold text-rose-300/90">
                    Partial Count
                  </span>
                </div>
                <p className="text-[11px] text-rose-200/90 leading-snug">
                  Not every quadrant returned symbols after retries, so the current total is partial and not final.
                </p>
                {unreadAreas.length > 0 && (
                  <div className="pt-1">
                    <span className="block text-[10px] font-bold uppercase tracking-wider text-rose-300 mb-1">
                      Unread Areas
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {unreadAreas.map(area => (
                        <span
                          key={area}
                          className="px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-[10px] font-mono text-rose-200"
                        >
                          {area}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {unplacedDetections.length > 0 && (
              <>
                <div className="px-3.5 py-2.5 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
                  <span className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[11px] font-bold">
                    Unplaced ({unplacedDetections.length})
                  </span>
                  <span className="text-[11px] text-slate-400 text-right leading-tight">
                    {placingUnplacedId ? 'Click on sheet to place' : 'Drag onto sheet'}
                  </span>
                </div>

                <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
                  {unplacedDetections.map(device => {
                    const { badgeBg, label, strokeLabel } = getPinVisual(device);
                    const isActive = placingUnplacedId === device.id || selectedDeviceId === device.id;
                    return (
                      <div
                        key={device.id}
                        draggable
                        onDragStart={e => {
                          e.dataTransfer.setData('text/plain', device.id);
                          e.dataTransfer.effectAllowed = 'move';
                          setDraggingUnplacedId(device.id);
                          setPlacingUnplacedId(device.id);
                        }}
                        onDragEnd={() => setDraggingUnplacedId(null)}
                        onClick={() => {
                          setPlacingUnplacedId(prev => (prev === device.id ? null : device.id));
                          onSelectDevice(device.id);
                        }}
                        title="Drag onto the floor plan, or click then click the sheet to place"
                        className={`flex items-start gap-2.5 p-2 rounded-xl border text-xs cursor-grab active:cursor-grabbing transition-all select-none ${
                          isActive
                            ? 'bg-amber-500/20 border-amber-400 text-white shadow-sm'
                            : 'bg-slate-800/90 border-slate-700 hover:border-sky-400/70 text-slate-200'
                        }`}
                      >
                        <span
                          className={`mt-0.5 flex items-center justify-center gap-1 min-w-[28px] h-5 px-1.5 rounded-full border border-slate-900 text-white font-mono font-bold text-[8px] leading-none whitespace-nowrap shrink-0 ${badgeBg}`}
                        >
                          <span>{label}</span>
                          {strokeLabel && (
                            <span className="text-[7px] text-white/90 border-l border-white/30 pl-1">
                              {strokeLabel}
                            </span>
                          )}
                        </span>
                        <div className="min-w-0 flex-1 leading-tight">
                          <span className="block text-[11px] font-semibold truncate">{device.subType}</span>
                          <span className="block text-[10px] text-slate-400 truncate mt-0.5">{device.room}</span>
                          {device.notes && (
                            <span className="block text-[10px] text-slate-400/90 line-clamp-2 mt-1">
                              {device.notes}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </aside>
        )}
      </div>

      {(() => {
        const pendingDetectionCount = drawingPendingDelete
          ? project.detections.filter(d => d.drawingId === drawingPendingDelete.id).length
          : 0;
        return (
          <ConfirmModal
            isOpen={Boolean(drawingPendingDelete)}
            title="Delete Drawing"
            message={
              drawingPendingDelete
                ? `Delete drawing ${drawingPendingDelete.name} and its ${pendingDetectionCount} detections?`
                : ''
            }
            confirmLabel="Delete"
            cancelLabel="Cancel"
            variant="danger"
            onCancel={() => setDrawingPendingDelete(null)}
            onConfirm={() => {
              if (drawingPendingDelete) {
                onRemoveDrawing(drawingPendingDelete.id);
                setDrawingPendingDelete(null);
              }
            }}
          />
        );
      })()}
    </div>
  );
};
