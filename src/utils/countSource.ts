import { AnalysisPath, DrawingFile } from '../types';

/**
 * Where the numbers came from.
 *
 * Not every drawing is read the same way, and the difference decides whether a count is a
 * measurement or an estimate:
 *
 *   dxf     AutoCAD DXF keeps its blocks as INSERT entities with names, so the count is read
 *           directly from the file. Exact.
 *   vector  A PDF plotted from CAD is flattened linework: no block names, no inserts. The symbols
 *           have to be recognised by shape, so the count is an estimate. Measured on a real
 *           AutoCAD sheet, no threshold held the same count twice.
 *   gemini  A photo or screenshot read by the model. An estimate.
 *   local   The browser's own rough pass over a photo. An estimate, and the roughest of them.
 *
 * A count is only ever presented as confirmed when every drawing behind it is a DXF.
 */
export interface CountSourceNote {
  /** True only when the numbers behind it were read from block inserts. */
  exact: boolean;
  /** Egyptian Arabic, for the user. */
  ar: string;
  /** Plain English, for the PDF where Arabic glyphs are unavailable. */
  en: string;
  /** Short chip text. */
  chipAr: string;
  chipEn: string;
  /** Per-path breakdown, one line each, in the order dxf, vector, gemini, local. */
  detail: { path: AnalysisPath; count: number; ar: string; en: string }[];
}

const PATH_AR: Record<AnalysisPath, string> = {
  dxf: 'DXF — بلوكات بأسماء، الرقم مؤكد',
  vector: 'PDF متجه — خطوط مسطّحة، الرقم تقديري',
  gemini: 'صورة — تحليل بالذكاء الاصطناعي، الرقم تقديري',
  local: 'صورة — عدّ محلي تقريبي',
};

const PATH_EN: Record<AnalysisPath, string> = {
  dxf: 'DXF block inserts — CONFIRMED',
  vector: 'Flattened vector PDF — APPROXIMATE',
  gemini: 'Image read by the model — APPROXIMATE',
  local: 'Local image estimate — APPROXIMATE',
};

export function describeCountSource(drawings: DrawingFile[]): CountSourceNote {
  const counts = new Map<AnalysisPath, number>();
  for (const d of drawings) {
    const path = d.analysisPath;
    if (!path) continue;
    counts.set(path, (counts.get(path) || 0) + 1);
  }
  const analysed = drawings.filter(d => d.analysisPath);
  const paths = [...counts.keys()];
  const detail = (['dxf', 'vector', 'gemini', 'local'] as AnalysisPath[])
    .filter(p => counts.has(p))
    .map(p => ({ path: p, count: counts.get(p) || 0, ar: PATH_AR[p], en: PATH_EN[p] }));

  if (analysed.length === 0) {
    return {
      exact: false,
      ar: 'مفيش رسمة اتحللت لسه، فمفيش أرقام.',
      en: 'No drawing analysed yet.',
      chipAr: 'مفيش تحليل',
      chipEn: 'Not analysed',
      detail,
    };
  }

  const allDxf = paths.length === 1 && paths[0] === 'dxf';
  if (allDxf) {
    return {
      exact: true,
      ar: 'الأرقام دي مؤكدة: اتقرأت من بلوكات الـDXF مباشرة (اسم البلوك وعدده)، مش من تعرّف على شكل.',
      en: 'These figures are confirmed: read from DXF block inserts, not from shape recognition.',
      chipAr: 'مؤكد · من الـDXF',
      chipEn: 'Confirmed · DXF',
      detail,
    };
  }

  const parts = detail.map(d => `${d.count} × ${d.ar}`).join(' · ');
  return {
    exact: false,
    ar:
      'الأرقام دي تقديرية، مش مؤكدة: ' +
      (counts.has('vector')
        ? 'ملف الـPDF المتجه بيطلع خطوط مسطّحة من غير أسماء بلوكات، فالتعرّف على الرمز بيبقى تقديري. '
        : '') +
      (counts.has('gemini') || counts.has('local')
        ? 'والرسمات اللي جاية كصورة بتتحلل بالذكاء الاصطناعي أو بعدّ محلي، والاتنين تقديريين. '
        : '') +
      'الرقم المؤكد بييجي من DXF.',
    en:
      'These figures are estimates, not confirmed: ' +
      (counts.has('vector') ? 'a plotted PDF is flattened linework with no block names. ' : '') +
      (counts.has('gemini') || counts.has('local') ? 'Image drawings are read by the model or a local pass. ' : '') +
      'A confirmed count comes from a DXF.',
    chipAr: 'تقديري',
    chipEn: 'Approximate',
    detail,
  };
}
