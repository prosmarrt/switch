import { DeviceDetection, Project, DrawingFile, SwitchWay } from '../types';

export interface CodeCounterSettings {
  inkThreshold: number; // default 140
  minRadius: number;    // default 4
  maxRadius: number;    // default 14
  ringCoverage: number; // default 0.6 (60%)
}

export type SwitchCounterCrop = {
  id: string;
  dataUrl: string;
  label: string;
  strokeCount: number;
  way: SwitchWay;
};

export interface CodeCounterResult {
  detections: DeviceDetection[];
  crops: SwitchCounterCrop[];
  /** Number of ring candidates the scan considered before duplicate suppression. */
  candidateCount: number;
  /** Ring coverage of each accepted symbol (0..1); lower means a shakier read. */
  acceptedScores: number[];
}

export function runDeterministicSwitchCounter(
  project: Project,
  drawing: DrawingFile,
  pageNumber: number,
  img: HTMLImageElement,
  settings: CodeCounterSettings = { inkThreshold: 140, minRadius: 4, maxRadius: 14, ringCoverage: 0.6 }
): CodeCounterResult {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) return { detections: [], crops: [], candidateCount: 0, acceptedScores: [] };

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { detections: [], crops: [], candidateCount: 0, acceptedScores: [] };

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);

  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;

  const isInk = (x: number, y: number): boolean => {
    if (x < 0 || x >= w || y < 0 || y >= h) return false;
    const idx = (y * w + x) * 4;
    const gray = (data[idx] * 299 + data[idx + 1] * 587 + data[idx + 2] * 114) / 1000;
    return gray < settings.inkThreshold;
  };

  const isInsideLegendBlock = (cx: number, cy: number): boolean => {
    const xPct = (cx / w) * 100;
    const yPct = (cy / h) * 100;
    return xPct > 72 && yPct > 68;
  };

  const rawCandidates: { cx: number; cy: number; r: number; way: SwitchWay; score: number }[] = [];
  const step = Math.max(2, Math.floor(settings.minRadius / 2));
  const margin = settings.maxRadius + 4;

  for (let cy = margin; cy < h - margin; cy += step) {
    for (let cx = margin; cx < w - margin; cx += step) {
      if (isInsideLegendBlock(cx, cy)) continue;

      let bestR = 0;
      let bestWay: SwitchWay = 'oneWay';
      let bestScore = 0;

      for (let r = settings.minRadius; r <= settings.maxRadius; r++) {
        let inkCount = 0;
        const numSamples = 24;
        for (let i = 0; i < numSamples; i++) {
          const theta = (i * 2 * Math.PI) / numSamples;
          const sx = Math.round(cx + r * Math.cos(theta));
          const sy = Math.round(cy + r * Math.sin(theta));
          if (isInk(sx, sy)) inkCount++;
        }

        const ratio = inkCount / numSamples;
        if (ratio >= settings.ringCoverage) {
          let centreInk = 0;
          let centreTotal = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              centreTotal++;
              if (isInk(cx + dx, cy + dy)) centreInk++;
            }
          }
          const centreInkRatio = centreInk / centreTotal;
          const way: SwitchWay = centreInkRatio > 0.5 ? 'twoWay' : 'oneWay';

          let patchInk = 0;
          let patchTotal = 0;
          const patchSize = Math.max(4, r * 2);
          for (let py = cy - patchSize; py <= cy + patchSize; py += 2) {
            for (let px = cx - patchSize; px <= cx + patchSize; px += 2) {
              patchTotal++;
              if (isInk(px, py)) patchInk++;
            }
          }
          const patchDensity = patchInk / patchTotal;
          if (patchDensity <= 0.6) {
            const score = ratio;
            if (score > bestScore) {
              bestScore = score;
              bestR = r;
              bestWay = way;
            }
          }
        }
      }

      if (bestR > 0) {
        rawCandidates.push({ cx, cy, r: bestR, way: bestWay, score: bestScore });
      }
    }
  }

  rawCandidates.sort((a, b) => b.score - a.score);
  const accepted: { cx: number; cy: number; r: number; way: SwitchWay; score: number }[] = [];

  for (const cand of rawCandidates) {
    let suppressed = false;
    for (const acc of accepted) {
      const dist = Math.hypot(cand.cx - acc.cx, cand.cy - acc.cy);
      if (dist <= Math.max(cand.r, acc.r) * 1.5) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      accepted.push(cand);
    }
  }

  // A dimmer is the same circle with a second ring inside it (the project legend draws it as a
  // circle inside a circle). A double dimmer is two of those side by side.
  const innerRing = (cx: number, cy: number, r: number): boolean => {
    // A ring, not a filled dot: many CAD plans draw a plain switch as a circle with a solid
    // centre, and a dimmer as a circle inside a circle with an empty middle. Reading the solid
    // centre as a dimmer turns every switch on the page into a dimmer, so the centre must be
    // clear for the inner ring to count.
    const ringAt = (radius: number, samples: number): number => {
      let ink = 0;
      for (let i = 0; i < samples; i++) {
        const theta = (i * 2 * Math.PI) / samples;
        const sx = Math.round(cx + radius * Math.cos(theta));
        const sy = Math.round(cy + radius * Math.sin(theta));
        if (isInk(sx, sy)) ink++;
      }
      return ink / samples;
    };
    const innerCoverage = ringAt(Math.max(2, r * 0.45), 16);
    const centreCoverage = ringAt(Math.max(1, r * 0.18), 8);
    return innerCoverage >= 0.7 && centreCoverage <= 0.35;
  };

  const dimmerFlags = accepted.map(item => innerRing(item.cx, item.cy, item.r));
  const pairedAsDouble = new Set<number>(); // the second circle of a pair
  const primaryOfDouble = new Set<number>(); // the first circle of a pair
  accepted.forEach((item, index) => {
    if (!dimmerFlags[index] || pairedAsDouble.has(index)) return;
    const partner = accepted.findIndex((other, otherIndex) => {
      if (otherIndex === index || !dimmerFlags[otherIndex] || pairedAsDouble.has(otherIndex)) return false;
      const distance = Math.hypot(other.cx - item.cx, other.cy - item.cy);
      return distance <= item.r * 3.2 && Math.abs(other.r - item.r) <= 2;
    });
    if (partner !== -1) {
      pairedAsDouble.add(partner);
      primaryOfDouble.add(index);
    }
  });

  const detections: DeviceDetection[] = [];
  const crops: SwitchCounterCrop[] = [];
  const now = Date.now();
  const activeProtocol = project.defaultProtocol || 'zigbee';
  const activeHardware = project.defaultSwitchHardwareType || 'touch_push';

  accepted.forEach((item, idx) => {
    // The second half of a double dimmer is folded into the first one, not counted again.
    if (pairedAsDouble.has(idx)) return;
    const { cx, cy, r, way, score } = item;
    const isDimmer = dimmerFlags[idx];
    const isDoubleDimmer = isDimmer && primaryOfDouble.has(idx);

    const ringRadius = r * 1.9;
    const ringSamples = 72;
    const ringInks: boolean[] = [];
    for (let i = 0; i < ringSamples; i++) {
      const theta = (i * 2 * Math.PI) / ringSamples;
      const rx = Math.round(cx + ringRadius * Math.cos(theta));
      const ry = Math.round(cy + ringRadius * Math.sin(theta));
      ringInks.push(isInk(rx, ry));
    }

    let runs: { length: number }[] = [];
    let inRun = false;
    let currentRunLen = 0;
    for (let i = 0; i < ringSamples; i++) {
      if (ringInks[i]) {
        if (!inRun) {
          inRun = true;
          currentRunLen = 1;
        } else {
          currentRunLen++;
        }
      } else {
        if (inRun) {
          runs.push({ length: currentRunLen });
          inRun = false;
          currentRunLen = 0;
        }
      }
    }
    if (inRun) {
      runs.push({ length: currentRunLen });
    }

    if (runs.length >= 2 && ringInks[0] && ringInks[ringSamples - 1]) {
      runs[0].length += runs[runs.length - 1].length;
      runs.pop();
    }

    let strokeCount = 1;
    if (runs.length > 0) {
      runs.sort((a, b) => b.length - a.length);
      const combRuns = runs.length - 1;
      strokeCount = Math.max(1, Math.min(4, combRuns > 0 ? combRuns : 1));
    }

    const gangCount = strokeCount;
    const xPercent = (cx / w) * 100;
    const yPercent = (cy / h) * 100;

    const xCanvas = Math.max(1, Math.min(999, Math.round(xPercent * 10)));
    const yCanvas = Math.max(1, Math.min(999, Math.round(yPercent * 10)));

    const label = isDimmer
      ? `${isDoubleDimmer ? 'Double' : ''}Dimmer Switch (Local counter)`
      : `${gangCount}-Gang ${way === 'twoWay' ? '2-Way' : '1-Way'} Switch (Local counter)`;
    // A weak ring means the symbol was only partly closed on the drawing, so the read is shakier.
    const lowConfidence = score < 0.8;
    const note = isDimmer
      ? `Local counter (offline, approximate): circle inside a circle at radius ${r}px, read as a ` +
        `${isDoubleDimmer ? 'double ' : ''}dimmer from the project legend. Check it against the drawing.`
      : `Local counter (offline, approximate): ${way === 'twoWay' ? 'filled' : 'hollow'} circle, ` +
        `radius ${r}px, ${strokeCount} stem stroke(s), ring coverage ${Math.round(score * 100)}%. ` +
        `Check this symbol against the drawing before quoting.`;

    const detectionId = `det-code-${now}-${idx}`;

    const cropSize = Math.max(32, Math.round(r * 5));
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = cropSize;
    cropCanvas.height = cropSize;
    const cropCtx = cropCanvas.getContext('2d');
    let cropDataUrl = '';
    if (cropCtx) {
      cropCtx.fillStyle = '#ffffff';
      cropCtx.fillRect(0, 0, cropSize, cropSize);
      cropCtx.drawImage(
        canvas,
        Math.max(0, cx - cropSize / 2),
        Math.max(0, cy - cropSize / 2),
        cropSize,
        cropSize,
        0,
        0,
        cropSize,
        cropSize
      );
      cropDataUrl = cropCanvas.toDataURL('image/png');
    }

    detections.push({
      id: detectionId,
      projectId: project.id,
      drawingId: drawing.id,
      pageNumber,
      floorId: drawing.floorId,
      category: isDimmer ? (isDoubleDimmer ? 'double_dimmer' : 'dimmer') : 'light_switch',
      gangCount: isDimmer ? null : gangCount,
      strokeCount: isDimmer ? null : strokeCount,
      way: isDimmer ? null : way,
      subType: label,
      room: 'Unknown Room',
      x: xCanvas,
      y: xCanvas !== null ? yCanvas : null,
      needsReview: lowConfidence,
      status: 'unreviewed',
      source: 'local',
      approximate: true,
      protocol: activeProtocol,
      switchHardwareType: activeHardware,
      isZigbeeRouter: true,
      notes: note,
    });

    crops.push({
      id: detectionId,
      dataUrl: cropDataUrl,
      label,
      strokeCount: isDimmer ? 0 : strokeCount,
      way: isDimmer ? 'oneWay' : way,
    });
  });

  return {
    detections,
    crops,
    candidateCount: rawCandidates.length,
    acceptedScores: accepted.map(item => item.score),
  };
}
