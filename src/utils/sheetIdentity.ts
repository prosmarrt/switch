import { DeviceDetection, DrawingFile } from '../types';

/**
 * The identity of a sheet, so the same file uploaded twice is counted once.
 *
 * The same plan is often uploaded again after a correction, or dragged onto the floor a second
 * time by mistake. Two uploads of one file have the same byte size and the same pixel size, while
 * two different sheets of one floor differ in at least the byte size. Counting both uploads
 * doubles every device and every gateway on the project, which is the failure this guards
 * against.
 */
export function sheetKey(
  drawing: Pick<DrawingFile, 'fileSize' | 'pageCount' | 'imageWidth' | 'imageHeight'>
): string {
  // The name is deliberately left out: uploading one file twice gives the second copy a name like
  // "plan (2).png", and that is exactly the repeat this has to catch. The byte size and the pixel
  // size together identify the file.
  return `${drawing.fileSize}|${drawing.pageCount ?? 1}|${drawing.imageWidth ?? 0}x${drawing.imageHeight ?? 0}`;
}

/** Ids of drawings that are a repeat upload of a sheet already in the list. */
export function duplicateDrawingIds(drawings: DrawingFile[] = []): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const drawing of drawings) {
    const key = sheetKey(drawing);
    if (seen.has(key)) duplicates.add(drawing.id);
    else seen.add(key);
  }
  return duplicates;
}

/**
 * The devices of the project with every repeated upload of a sheet removed.
 *
 * When a sheet was uploaded more than once, the copy that carries the marks is the one kept: a
 * second upload of the same file starts with no devices, so keeping the first copy blindly would
 * throw away the work already done on the sheet.
 */
export function withoutDuplicateSheets(
  detections: DeviceDetection[],
  drawings: DrawingFile[] = []
): DeviceDetection[] {
  if (drawings.length === 0) return detections;
  const duplicates = duplicateDrawingIds(drawings);
  if (duplicates.size === 0) return detections;

  const marksByDrawing = new Map<string, number>();
  for (const detection of detections) {
    if (!detection.drawingId) continue;
    marksByDrawing.set(detection.drawingId, (marksByDrawing.get(detection.drawingId) || 0) + 1);
  }

  // The copy kept for each sheet: the one with the most marks, the earliest upload on a tie.
  const keptBySheet = new Map<string, string>();
  for (const drawing of drawings) {
    const key = sheetKey(drawing);
    const current = keptBySheet.get(key);
    if (!current) {
      keptBySheet.set(key, drawing.id);
      continue;
    }
    if ((marksByDrawing.get(drawing.id) || 0) > (marksByDrawing.get(current) || 0)) {
      keptBySheet.set(key, drawing.id);
    }
  }

  const keptIds = new Set(keptBySheet.values());
  return detections.filter(detection => !detection.drawingId || keptIds.has(detection.drawingId));
}
