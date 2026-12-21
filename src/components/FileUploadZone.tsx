import React, { useEffect, useMemo, useState, useRef } from 'react';
import { 
  Upload, 
  FileText, 
  FileCode, 
  AlertCircle, 
  CheckCircle2, 
  Trash2, 
  Sparkles, 
  ArrowRight,
  Eye,
  Loader2,
  FileCheck,
  Info,
  Plus,
  Clock,
  ShieldOff,
  ScanLine
} from 'lucide-react';
import { AnalysisPath, Project, DrawingFile, DeviceDetection, DrawingBuildingInfo } from '../types';
import { parsePdfFile, parseDxfFile, validateDwgFile } from '../services/drawingParser';
import { vectorSymbolsToDetections } from '../utils/vectorPdf';

/** Reads the pixel size of a data URL so RF distances can be kept to scale. */
function measureImage(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise(resolve => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => resolve({ width: 0, height: 0 });
    image.src = dataUrl;
  });
}
import { analyzeDrawing, analyzeDrawingLocally, AnalysisOutcome } from '../utils/detectionMapper';
import { geminiQueue, GeminiJobSnapshot, MIN_GAP_PRESETS } from '../services/geminiQueue';
import { ConfirmModal } from './ConfirmModal';

interface FileUploadZoneProps {
  project: Project;
  onAddDrawing: (drawing: DrawingFile, extractedDetections?: Partial<DeviceDetection>[]) => void;
  onRemoveDrawing: (drawingId: string) => void;
  onUpdateDrawingStatus: (
    drawingId: string,
    status: DrawingFile['status'],
    error?: string,
    metadata?: {
      building?: DrawingBuildingInfo;
      unreadable?: string[];
      drawingNotes?: string;
      complete?: boolean;
      unreadAreas?: string[];
      analysisPath?: AnalysisPath;
      analysisNote?: string;
      localCheckCount?: number;
      analysisWarnings?: string[];
    }
  ) => void;
  onAddDetections: (detections: DeviceDetection[]) => void;
  onReplaceDrawingDetections?: (drawingId: string, pageNumber: number, detections: DeviceDetection[]) => void;
  onShowToast?: (message: string, type: 'error' | 'success' | 'info') => void;
  onSwitchToViewer: () => void;
  onNewProject?: () => void;
}

function pathBadge(path: AnalysisPath | undefined): { label: string; className: string } {
  switch (path) {
    case 'dxf':
      return {
        label: 'DXF vector · offline',
        className: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
      };
    case 'gemini':
      return {
        label: 'Gemini',
        className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
      };
    case 'vector':
      return {
        label: 'PDF vector · offline',
        className: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
      };
    case 'local':
      return {
        label: 'Local · approximate',
        className: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
      };
    default:
      return {
        label: 'Not analyzed',
        className: 'bg-slate-800 text-slate-400 border-slate-700',
      };
  }
}

function describeOutcome(drawing: DrawingFile, result: AnalysisOutcome): string {
  const count = result.detections.length;
  const review = result.detections.filter(d => d.needsReview).length;
  const reviewNote = review > 0 ? `, ${review} marked "Check this one"` : '';

  if (result.path === 'gemini') {
    const requests = result.apiRequests
      ? ` ${result.apiRequests} API request(s) for this page.`
      : '';
    return count === 0
      ? `Gemini found no control symbols on ${drawing.name}.${requests}`
      : `Gemini read ${count} device(s) from ${drawing.name}${reviewNote}.${requests}`;
  }

  const why = result.geminiError ? ` Gemini was skipped: ${result.geminiError}` : '';
  return count === 0
    ? `Local counter found nothing on ${drawing.name}. Approximate, nothing sent to Gemini.${why}`
    : `Local counter found ${count} symbol(s) on ${drawing.name}${reviewNote}. Approximate, nothing sent to Gemini.${why}`;
}

export const FileUploadZone: React.FC<FileUploadZoneProps> = ({
  project,
  onAddDrawing,
  onRemoveDrawing,
  onUpdateDrawingStatus,
  onAddDetections,
  onReplaceDrawingDetections,
  onShowToast,
  onSwitchToViewer,
  onNewProject,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [analyzingDrawingId, setAnalyzingDrawingId] = useState<string | null>(null);
  const [processingStatus, setProcessingStatus] = useState<string>('');
  const [dwgNotice, setDwgNotice] = useState<string | null>(null);
  const [bitmapPdfNotice, setBitmapPdfNotice] = useState<string | null>(null);
  const [drawingPendingDelete, setDrawingPendingDelete] = useState<DrawingFile | null>(null);
  const [queueJobs, setQueueJobs] = useState<GeminiJobSnapshot[]>([]);
  const [minGapMs, setMinGapMs] = useState<number>(geminiQueue.getMinGapMs());

  // Live view of the Gemini queue: which drawing is being analyzed and how many are waiting.
  useEffect(() => geminiQueue.subscribe(setQueueJobs), []);

  const jobsByDrawing = useMemo(() => {
    const map = new Map<string, GeminiJobSnapshot>();
    queueJobs.forEach(job => map.set(job.drawingId, job));
    return map;
  }, [queueJobs]);

  const activeJob = queueJobs.find(job => job.status === 'running' || job.status === 'retrying');
  const waitingCount = queueJobs.filter(job => job.status === 'queued').length;
  const queueBusy = queueJobs.some(
    job => job.status === 'queued' || job.status === 'running' || job.status === 'retrying'
  );
  const isBusy = isProcessing || queueBusy;

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setIsProcessing(true);
    setDwgNotice(null);
    setBitmapPdfNotice(null);

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const extension = file.name.split('.').pop()?.toLowerCase();
      const baseDrawingId = `dwg-${Date.now()}-${i}`;

      setProcessingStatus(`Parsing ${file.name}...`);

      try {
        if (extension === 'pdf') {
          const pdfResult = await parsePdfFile(file);
          const firstPage = pdfResult.pages[0];
          // Every page is parsed, so read the linework of all of them: in a seven-page set the
          // switching sheet is not page one, and the upload should not need the page picked by hand.
          const vectorPages = pdfResult.pages.filter(p => (p.vectorSymbols?.length ?? 0) > 0);
          const vectorPageNumbers = vectorPages.map(p => p.pageNumber);
          const symbolCount = vectorPages.reduce((a, p) => a + (p.vectorSymbols?.length ?? 0), 0);
          const sheetPage = vectorPages[0];
          // A picture wrapped in a PDF is not a CAD export: no linework to read, and the page has
          // to go through the image path instead of claiming an exact offline vector read.
          const bitmapPdf = firstPage?.linework?.imageOnly === true;
          const hasVector = !bitmapPdf && symbolCount > 0;
          if (bitmapPdf) {
            setBitmapPdfNotice(
              'الملف ده PDF، بس اللي جواه صورة (سكان أو سكرين شوت)، مش خطوط CAD متجهة: ' +
                'مفيش أي خطوط يقدر البرنامج يقراها. الرسمة دي هتتحلل كصورة، والرقم هيبقى تقديري ' +
                'مش مؤكد. لو عايز الرقم المؤكد، هات نفس الرسمة PDF متجه من AutoCAD (Plot to PDF) ' +
                'أو ملف DXF.'
            );
          }
          const newDrawing: DrawingFile = {
            id: baseDrawingId,
            name: file.name,
            fileType: 'pdf',
            fileSize: file.size,
            pageCount: pdfResult.pageCount,
            activePage: sheetPage?.pageNumber ?? 1,
            status: hasVector ? 'analyzed' : 'uploaded',
            dataUrl: sheetPage?.dataUrl ?? pdfResult.pages[0]?.dataUrl,
            imageWidth: sheetPage?.width ?? pdfResult.pages[0]?.width,
            imageHeight: sheetPage?.height ?? pdfResult.pages[0]?.height,
            uploadedAt: Date.now(),
            ...(hasVector
              ? {
                  analysisPath: 'vector' as const,
                  analysisNote:
                    `Read from the PDF linework: ${symbolCount} circle-with-ticks symbol(s) on page(s) ` +
                    `${vectorPageNumbers.join(', ')}, no API call. ${pdfResult.notes || ''}`.trim(),
                }
              : {}),
          };
          onAddDrawing(newDrawing);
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

          const fullDetections: DeviceDetection[] = (dxfResult.extractedDetections || []).map((d, idx) => ({
            id: `det-dxf-${Date.now()}-${idx}`,
            projectId: project.id,
            drawingId: baseDrawingId,
            pageNumber: 1,
            category: d.category || 'light_switch',
            gangCount: d.category === 'light_switch' ? (d.gangCount ?? null) : null,
            way: d.way ?? null,
            subType: d.subType || 'Smart Switch',
            room: d.room || 'Unknown Room',
            x: d.x ?? 500,
            y: d.y ?? 500,
            status: 'approved',
            source: 'cad_vector',
            approximate: false,
            isZigbeeRouter: true,
            notes: d.notes,
          }));

          onAddDrawing(newDrawing, dxfResult.extractedDetections);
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
          if (dwgDiag.isDwg) {
            setDwgNotice(
              `Uploaded "${file.name}" is a verified ${dwgDiag.versionHeader} file. ${dwgDiag.recommendation}`
            );
            const newDrawing: DrawingFile = {
              id: baseDrawingId,
              name: file.name,
              fileType: 'dwg',
              fileSize: file.size,
              pageCount: 1,
              activePage: 1,
              status: 'error',
              errorMessage: `AutoCAD DWG binary requires conversion: Please save as DXF or plot to PDF.`,
              uploadedAt: Date.now(),
            };
            onAddDrawing(newDrawing);
          } else {
            throw new Error('Unsupported or corrupted DWG binary header.');
          }
        } else if (['png', 'jpg', 'jpeg', 'webp'].includes(extension || '')) {
          const reader = new FileReader();
          const dataUrl = await new Promise<string>((resolve, reject) => {
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
          const size = await measureImage(dataUrl);
          const newDrawing: DrawingFile = {
            id: baseDrawingId,
            name: file.name,
            fileType: (extension === 'png' ? 'png' : 'jpg') as any,
            fileSize: file.size,
            pageCount: 1,
            activePage: 1,
            status: 'uploaded',
            dataUrl,
            imageWidth: size.width || undefined,
            imageHeight: size.height || undefined,
            uploadedAt: Date.now(),
          };
          onAddDrawing(newDrawing);
        } else {
          throw new Error(`Unsupported file type: .${extension}. Supported: PDF, DXF, DWG, PNG, JPG.`);
        }
      } catch (err: any) {
        console.error('File processing error:', err);
        const errorMessage = err.message || 'Failed to read file.';
        const errorDrawing: DrawingFile = {
          id: baseDrawingId,
          name: file.name,
          fileType: (extension as any) || 'pdf',
          fileSize: file.size,
          pageCount: 0,
          activePage: 1,
          status: 'error',
          errorMessage,
          uploadedAt: Date.now(),
        };
        onAddDrawing(errorDrawing);
        onShowToast?.(errorMessage, 'error');
      }
    }

    setIsProcessing(false);
    setProcessingStatus('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  /**
   * One entry point for both analysis paths.
   * 'gemini' goes through the queue (one request at a time, retried across a busy minute).
   * 'local' never touches the network and is always labelled approximate.
   */
  const runAnalysis = async (drawing: DrawingFile, path: 'gemini' | 'local' = 'gemini') => {
    if (!drawing.dataUrl) {
      onShowToast?.('Drawing image data is missing. Please re-upload the drawing.', 'error');
      return;
    }
    if (path === 'gemini' && geminiQueue.hasJobFor(drawing.id)) {
      onShowToast?.(`${drawing.name} is already in the analysis queue.`, 'info');
      return;
    }

    const activePage = drawing.activePage || 1;
    onUpdateDrawingStatus(drawing.id, 'analyzing', undefined);
    setAnalyzingDrawingId(drawing.id);
    setIsProcessing(true);
    setProcessingStatus(
      path === 'local' ? `Reading ${drawing.name} offline (approximate)...` : `Reading ${drawing.name} with Gemini...`
    );

    try {
      const result =
        path === 'local'
          ? await analyzeDrawingLocally(project, drawing, activePage)
          : await analyzeDrawing(project, drawing, activePage, { force: 'gemini' });

      if (onReplaceDrawingDetections) {
        onReplaceDrawingDetections(drawing.id, activePage, result.detections);
      } else {
        onAddDetections(result.detections);
      }

      const note = describeOutcome(drawing, result);

      onUpdateDrawingStatus(drawing.id, 'analyzed', undefined, {
        building: result.building,
        unreadable: result.unreadable,
        drawingNotes: result.drawingNotes,
        complete: result.complete,
        unreadAreas: result.unreadAreas,
        analysisPath: result.path,
        analysisNote: note,
        localCheckCount: result.localCheckCount,
        analysisWarnings: result.localSummary?.warnings,
      });

      onShowToast?.(note, result.path === 'local' ? 'info' : result.detections.length > 0 ? 'success' : 'info');
    } catch (err: any) {
      const errMsg = err?.message || 'Drawing analysis failed.';
      console.error('Analysis error:', err);
      onUpdateDrawingStatus(drawing.id, 'error', errMsg);
      onShowToast?.(errMsg, 'error');
    } finally {
      setAnalyzingDrawingId(null);
      setIsProcessing(false);
      setProcessingStatus('');
    }
  };

  // "Analyze all" only queues drawings that have no result yet, so it never spends quota on
  // a drawing that was already read.
  const pendingForGemini = project.drawings.filter(
    drawing =>
      drawing.dataUrl &&
      drawing.fileType !== 'dxf' &&
      drawing.status !== 'analyzing' &&
      drawing.status !== 'analyzed'
  );

  const handleAnalyzeAll = () => {
    if (pendingForGemini.length === 0) {
      onShowToast?.('There are no image or PDF drawings waiting for analysis.', 'info');
      return;
    }
    // The queue holds them: one request at a time with a gap, so nothing fires together.
    pendingForGemini.forEach(drawing => {
      void runAnalysis(drawing);
    });
    onShowToast?.(
      `${pendingForGemini.length} drawing(s) queued. They run one at a time so Gemini is not hammered.`,
      'info'
    );
  };

  return (
    <div className="flex-1 overflow-y-auto p-6 bg-slate-950 text-slate-100 space-y-6">
      {/* Title */}
      <div className="pb-5 border-b border-slate-800">
        <h1 className="text-xl font-bold tracking-tight text-white flex items-center gap-2">
          Drawing File Management & Analysis
        </h1>
        <p className="text-xs text-slate-400 mt-0.5">
          Upload multi-page architectural PDFs, AutoCAD DXF files, or DWG drawings for smart-home symbol recognition.
          A PDF exported from CAD is read offline from its own linework, and a DXF from its geometry. A photo or a scan has no
          linework, so it goes to Gemini, which finds the symbols and returns where they are; the app draws them on the drawing
          and counts the marks. Nothing is counted in the browser. Gemini requests are paced to stay inside the free tier.
        </p>
      </div>

      {/* Gemini queue state: one request at a time, with a gap between them */}
      {queueBusy && (
        <div className="p-4 rounded-xl bg-sky-500/10 border border-sky-500/30 flex items-start gap-3">
          <Loader2 className="w-5 h-5 text-sky-400 shrink-0 mt-0.5 animate-spin" />
          <div className="text-xs space-y-1">
            <span className="font-bold text-sky-300 block">
              {activeJob
                ? activeJob.status === 'retrying'
                  ? `Rate limited by Gemini, retrying ${activeJob.label} in ${Math.max(
                      0,
                      Math.ceil((activeJob.retryInMs ?? 0) / 1000)
                    )}s (attempt ${activeJob.attempt}/${activeJob.maxAttempts})`
                  : `Analyzing: ${activeJob.label}`
                : 'Waiting to start the next drawing'}
            </span>
            <p className="text-slate-300 leading-relaxed">
              {waitingCount > 0
                ? `${waitingCount} drawing(s) waiting in queue. `
                : 'No other drawing is waiting. '}
              One Gemini request runs at a time, {Math.round(minGapMs / 1000)}s apart
              ({Math.max(1, Math.round(60000 / Math.max(minGapMs, 1)))} per minute).
              If Gemini stays busy through its retries, nothing is counted: retry when the quota clears. The offline counter is not offered on this card because it is still too slow on a full page.
            </p>
          </div>
        </div>
      )}

      {/* DWG Advisory Notice if triggered */}
      {dwgNotice && (
        <div className="p-4 rounded-xl bg-purple-500/10 border border-purple-500/30 flex items-start gap-3">
          <Info className="w-5 h-5 text-purple-400 shrink-0 mt-0.5" />
          <div className="text-xs space-y-1">
            <span className="font-bold text-purple-300 block">AutoCAD DWG Format Verified</span>
            <p className="text-slate-300 leading-relaxed">{dwgNotice}</p>
          </div>
        </div>
      )}

      {/* A PDF that only wraps a picture: say so plainly instead of pretending it is linework */}
      {bitmapPdfNotice && (
        <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-start gap-3">
          <Info className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
          <div className="text-xs space-y-1">
            <span className="font-bold text-amber-300 block">
              PDF فيه صورة، مش خطوط متجهة · PDF holds a picture, not vector linework
            </span>
            <p className="text-slate-300 leading-relaxed" dir="rtl">
              {bitmapPdfNotice}
            </p>
          </div>
        </div>
      )}

      {/* Upload Drag & Drop Box */}
      <div
        onDragOver={e => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={e => {
          e.preventDefault();
          setIsDragging(false);
          handleFiles(e.dataTransfer.files);
        }}
        onClick={() => fileInputRef.current?.click()}
        className={`p-10 border-2 border-dashed rounded-2xl flex flex-col items-center justify-center text-center cursor-pointer transition-all ${
          isDragging
            ? 'border-sky-400 bg-sky-500/10'
            : 'border-slate-800 bg-slate-900/60 hover:bg-slate-900 hover:border-slate-700'
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".pdf,.dxf,.dwg,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp,image/vnd.dxf,application/dxf,application/x-dxf,application/acad,application/octet-stream"
          className="hidden"
          onChange={e => handleFiles(e.target.files)}
        />

        <div className="flex items-center justify-center w-12 h-12 rounded-xl bg-sky-500/10 border border-sky-500/30 text-sky-400 mb-3">
          <Upload className="w-6 h-6" />
        </div>

        <span className="text-sm font-bold text-white mb-1">
          Click to upload drawings or drag and drop
        </span>
        <span className="text-xs text-slate-400 max-w-md">
          Supports multi-page <strong className="text-slate-300">PDF</strong>, vector{' '}
          <strong className="text-slate-300">DXF</strong> (AutoCAD),{' '}
          <strong className="text-slate-300">DWG</strong>, and{' '}
          <strong className="text-slate-300">PNG / JPG</strong> drawing images.
        </span>
        <span className="text-[11px] text-slate-500 max-w-md mt-1">
          A DXF is read offline from its own blocks, so a switch keeps its gang and its one-way /
          two-way type. On a phone the file picker can hide a .dxf: if it does, tap “Browse” or
          “All files”.
        </span>

        {isProcessing && (
          <div className="flex items-center gap-2 mt-4 px-3 py-1.5 rounded-lg bg-slate-800 text-sky-400 text-xs font-semibold">
            <Loader2 className="w-4 h-4 animate-spin" />
            {processingStatus || 'Analyzing...'}
          </div>
        )}
      </div>

      {/* Uploaded Files Table */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-white uppercase tracking-wider">
            Project Drawings ({project.drawings.length})
          </h2>
          <div className="flex items-center gap-3">
            <label
              className="flex items-center gap-1.5 text-[11px] text-slate-400"
              title="Minimum gap between two Gemini requests. The free tier allows 5 per minute, so 12 s is the safe default."
            >
              <Clock className="w-3.5 h-3.5 text-sky-400" />
              <span className="hidden sm:inline">Gemini gap</span>
              <select
                value={minGapMs}
                onChange={e => {
                  const value = Number(e.target.value);
                  geminiQueue.setMinGapMs(value);
                  setMinGapMs(value);
                }}
                className="px-2 py-1 bg-slate-800 border border-slate-700 rounded-lg text-slate-200 text-[11px] font-mono"
              >
                {MIN_GAP_PRESETS.map(preset => (
                  <option key={preset.ms} value={preset.ms}>
                    {preset.label}
                  </option>
                ))}
                {!MIN_GAP_PRESETS.some(preset => preset.ms === minGapMs) && (
                  <option value={minGapMs}>{`${Math.round(minGapMs / 1000)} s apart`}</option>
                )}
              </select>
            </label>
            {pendingForGemini.length > 0 && (
              <button
                type="button"
                onClick={handleAnalyzeAll}
                disabled={isBusy}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-sky-600 hover:bg-sky-500 text-white disabled:opacity-50"
                title="Queue every image and PDF drawing for Gemini analysis, one at a time"
              >
                <Sparkles className="w-3.5 h-3.5" />
                Analyze all ({pendingForGemini.length})
              </button>
            )}
            <span className="text-xs text-slate-500 font-mono">
              {project.detections.length} devices mapped across all drawings
            </span>
          </div>
        </div>

        {project.drawings.length === 0 ? (
          <div className="p-8 text-center border border-slate-800 rounded-xl bg-slate-900/40 text-slate-400 text-xs space-y-3">
            <p>No drawings uploaded for this project yet. Upload a floor plan above or start a new project.</p>
            {onNewProject && (
              <button
                type="button"
                onClick={onNewProject}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-300 font-semibold rounded-lg transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                New Project
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3">
            {project.drawings.map(drawing => {
              const isAnalyzingThis = analyzingDrawingId === drawing.id || drawing.status === 'analyzing';
              const drawingJob = jobsByDrawing.get(drawing.id);
              const queueActive =
                drawingJob &&
                (drawingJob.status === 'queued' ||
                  drawingJob.status === 'running' ||
                  drawingJob.status === 'retrying');

              return (
                <div
                  key={drawing.id}
                  className="p-4 rounded-xl bg-slate-900 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="flex items-start gap-3">
                    <div className="flex items-center justify-center w-10 h-10 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 shrink-0">
                      {drawing.fileType === 'pdf' ? (
                        <FileText className="w-5 h-5 text-red-400" />
                      ) : (
                        <FileCode className="w-5 h-5 text-sky-400" />
                      )}
                    </div>
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-xs text-white">{drawing.name}</span>
                        <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                          {drawing.fileType}
                        </span>
                        <span
                          className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${pathBadge(drawing.analysisPath).className}`}
                        >
                          {pathBadge(drawing.analysisPath).label}
                        </span>
                      </div>
                      <span className="text-[11px] text-slate-400 block font-mono">
                        {Math.round(drawing.fileSize / 1024)} KB · {drawing.pageCount} page(s)
                        {drawing.layers ? ` · ${drawing.layers.length} CAD layers` : ''}
                      </span>
                      {drawing.errorMessage && (
                        <span className="text-[11px] text-rose-400 flex items-center gap-1 mt-1">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          {drawing.errorMessage}
                        </span>
                      )}
                      {drawing.drawingNotes && (
                        <div className="text-[11px] text-sky-200 bg-sky-950/40 border border-sky-500/30 rounded-lg px-2.5 py-1.5 mt-1">
                          <span className="text-sky-300 font-semibold">Sheet & Plan Notes:</span>{' '}
                          {drawing.drawingNotes}
                        </div>
                      )}
                      {drawing.building && (
                        <div className="text-[11px] text-slate-300 bg-slate-950/70 border border-slate-800 rounded-lg px-2.5 py-1.5 mt-1 space-y-0.5">
                          <div>
                            <span className="text-slate-400 font-semibold">Wall note:</span>{' '}
                            {drawing.building.wallThicknessNote}
                          </div>
                          {drawing.building.dimensions.length > 0 && (
                            <div>
                              <span className="text-slate-400 font-semibold">Dimensions:</span>{' '}
                              {drawing.building.dimensions.join(', ')}
                            </div>
                          )}
                        </div>
                      )}
                      {drawing.analysisNote && (
                        <div
                          className={`text-[11px] rounded-lg px-2.5 py-1.5 mt-1 border ${
                            drawing.analysisPath === 'local'
                              ? 'text-amber-200 bg-amber-950/30 border-amber-500/30'
                              : drawing.analysisPath === 'dxf'
                              ? 'text-sky-200 bg-sky-950/30 border-sky-500/30'
                              : 'text-emerald-200 bg-emerald-950/30 border-emerald-500/30'
                          }`}
                        >
                          {drawing.analysisNote}
                        </div>
                      )}
                      {drawing.analysisWarnings && drawing.analysisWarnings.length > 0 && (
                        <ul className="text-[11px] text-amber-300/90 list-disc pl-4 mt-1 space-y-0.5">
                          {drawing.analysisWarnings.slice(0, 3).map((warning, index) => (
                            <li key={index}>{warning}</li>
                          ))}
                        </ul>
                      )}
                      {(() => {
                        const job = drawingJob;
                        if (!job || job.status === 'done' || job.status === 'failed') return null;
                        return (
                          <span className="inline-flex items-center gap-1 text-[11px] text-sky-300 bg-sky-500/10 border border-sky-500/30 rounded px-2 py-0.5 mt-1">
                            <Clock className="w-3 h-3" />
                            {job.status === 'running'
                              ? 'Analyzing with Gemini now'
                              : job.status === 'retrying'
                              ? `Rate limited, retrying in ${Math.max(0, Math.ceil((job.retryInMs ?? 0) / 1000))}s (${job.attempt}/${job.maxAttempts})`
                              : `Waiting in queue${job.aheadCount > 0 ? ` · ${job.aheadCount} ahead` : ''}`}
                          </span>
                        );
                      })()}
                      {drawing.unreadable && drawing.unreadable.length > 0 && (
                        <div className="text-[11px] text-amber-300 bg-amber-950/30 border border-amber-500/30 rounded-lg px-2.5 py-1 mt-1">
                          <span className="font-semibold">Unreadable items:</span>{' '}
                          {drawing.unreadable.join('; ')}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
                    {/* Gemini analysis: queued, throttled, and retried on a quota error */}
                    {drawing.dataUrl && drawing.fileType !== 'dxf' && drawing.analysisPath !== 'vector' && (
                      <button
                        onClick={() => runAnalysis(drawing)}
                        disabled={isBusy}
                        className={`flex items-center gap-1.5 px-3 py-1.5 text-white text-xs font-semibold rounded-lg shadow-sm transition-all disabled:opacity-50 ${
                          drawing.status === 'analyzed'
                            ? 'bg-slate-800 hover:bg-slate-700 border border-slate-700'
                            : 'bg-sky-600 hover:bg-sky-500'
                        }`}
                        title="Read the sheet with Gemini. Queued, one request at a time."
                      >
                        {queueActive ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            {drawingJob!.status === 'running'
                              ? 'Analyzing...'
                              : drawingJob!.status === 'retrying'
                              ? 'Retrying...'
                              : 'Queued'}
                          </>
                        ) : isAnalyzingThis ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            Analyzing...
                          </>
                        ) : (
                          <>
                            <Sparkles className="w-3.5 h-3.5" />
                            {drawing.status === 'error'
                              ? 'Retry Gemini'
                              : drawing.status === 'analyzed'
                              ? 'Re-analyze'
                              : 'Gemini analysis'}
                          </>
                        )}
                      </button>
                    )}

                    {/* The offline counter is not offered here: on a 1600 px page the pixel sweep
                        still runs for over a minute in the browser, which reads as a hang. It is
                        reachable from the viewer's Scan / Count, and it needs speeding up before
                        it can be offered as a fallback on this card. */}

                    {/* DXF: nothing to run, the geometry was already read */}
                    {drawing.fileType === 'dxf' && (
                      <span className="flex items-center gap-1 text-[11px] text-sky-300 font-medium px-2 py-1 rounded bg-sky-500/10 border border-sky-500/30">
                        <ShieldOff className="w-3.5 h-3.5" />
                        No API used
                      </span>
                    )}

                    {drawing.status === 'analyzed' && drawing.fileType !== 'dxf' && (
                      <span
                        className={`flex items-center gap-1 text-xs font-medium px-2.5 py-1 rounded border ${
                          drawing.analysisPath === 'local'
                            ? 'text-amber-300 bg-amber-500/10 border-amber-500/30'
                            : 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30'
                        }`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {drawing.analysisPath === 'local' ? 'Approximate' : 'Analyzed'}
                      </span>
                    )}

                    {/* Open in Viewer Button */}
                    <button
                      onClick={onSwitchToViewer}
                      className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
                      title="Open in Drawing Viewer"
                    >
                      <Eye className="w-4 h-4" />
                    </button>

                    {/* Remove Button */}
                    <button
                      type="button"
                      onClick={() => setDrawingPendingDelete(drawing)}
                      className="p-1.5 text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 rounded-lg transition-colors"
                      title="Remove Drawing"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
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
