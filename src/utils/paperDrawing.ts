import { useEffect, useState } from 'react';

/**
 * A plan has to read as ink on paper.
 *
 * Sheets rasterised from a dark export (and every drawing made before the light canvas existed)
 * are pale linework on a navy page. On screen that looks like a black, empty page, which is
 * exactly how a plan that is fine on paper reads as missing in the app. So a dark sheet is
 * flipped once, for display only: the paper becomes white and the linework dark. The stored
 * drawing is never modified, and a sheet that is already ink on paper is returned untouched.
 */
export async function toPaperDataUrl(url: string): Promise<string | null> {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0);
        const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const data = frame.data;
        // Average luminance says whether this sheet is paper or a dark render. Sampling every 37th
        // pixel is plenty for a page that is mostly background.
        let sum = 0;
        let samples = 0;
        for (let i = 0; i < data.length; i += 4 * 37) {
          sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          samples++;
        }
        if (sum / Math.max(1, samples) >= 110) return resolve(null);
        for (let i = 0; i < data.length; i += 4) {
          const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          const ink = 255 - lum;
          // Anything that is not paper becomes ink: a dark page turns white, pale lines turn dark.
          const value = ink > 220 ? 255 : Math.round(ink * 0.5);
          data[i] = value;
          data[i + 1] = value;
          data[i + 2] = value;
        }
        ctx.putImageData(frame, 0, 0);
        resolve(canvas.toDataURL('image/png'));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/** The sheet to show for a stored drawing: the light version when the stored one is dark. */
export function usePaperDrawing(dataUrl: string | null | undefined): string | null {
  const [paperDataUrl, setPaperDataUrl] = useState<string | null>(null);
  useEffect(() => {
    setPaperDataUrl(null);
    if (!dataUrl) return;
    let cancelled = false;
    toPaperDataUrl(dataUrl).then(flipped => {
      if (!cancelled) setPaperDataUrl(flipped);
    });
    return () => {
      cancelled = true;
    };
  }, [dataUrl]);
  return paperDataUrl;
}
