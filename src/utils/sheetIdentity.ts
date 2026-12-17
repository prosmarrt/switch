import { DeviceDetection, DrawingFile } from '../types';

/**
 * The identity of a sheet, so the same file uploaded twice is counted once.
 *
 * The same plan is often uploaded again after a correction, or dragged onto the floor a second
 * time by mistake. Two uploads of one file have the same name, the same byte size and the same
 * pixel size, while two different sheets of one floor differ in at least the byte size. Counting
 * both uploads doubles every device and every gateway on the project, which is the failure this
 * guards against.
 */
export function sheetKey(
  drawing: Pick<DrawingFile, 'name' | 'fileSize' | 'imageWidth' | 'imageHeight'>
): string {
  return `${drawing.name}|${drawing.fileSize}|${drawing.imageWidth ?? 0}x${drawing.imageHeight ?? 0}`;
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

/** The devices of the project with every repeated upload of a sheet removed. */
export function withoutDuplicateSheets(
  detections: DeviceDetection[],
  drawings: DrawingFile[] = []
): DeviceDetection[] {
  if (drawings.length === 0) return detections;
  const duplicates = duplicateDrawingIds(drawings);
  if (duplicates.size === 0) return detections;
  return detections.filter(detection => !detection.drawingId || !duplicates.has(detection.drawingId));
}
