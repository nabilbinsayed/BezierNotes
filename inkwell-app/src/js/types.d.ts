/* Ambient TypeScript declarations for InkWell frontend JS typechecking. */

interface InkPoint {
  x: number;
  y: number;
  p?: number;
  w?: number;
  t?: number;
  sk?: string;
}

type StrokeBbox = [number, number, number, number];

interface ShapeDescriptor {
  kind: string;
  fill?: number[] | null;
  opacity?: number;
  dash?: number[] | null;
  cornerRadius?: number;
  arrowStart?: boolean;
  arrowEnd?: boolean;
}

interface StrokeRecord {
  id?: string | number;
  kind?: string;
  rgb?: number[];
  base_width?: number;
  baseWidth?: number;
  points?: InkPoint[];
  _pts?: InkPoint[];
  deleted?: boolean;
  sheet?: number;
  layer?: number;
  bbox?: StrokeBbox | number[] | null;
  shape?: ShapeDescriptor | null;
  markup_type?: string;
  quad_points?: number[][];
  _cachedPath2D?: Path2D | null;
  _cachedScale?: number;
  _hitPts?: InkPoint[];
  opacity?: number;
  [key: string]: any;
}

interface PageInfo {
  page_index: number;
  width_pt: number;
  height_pt: number;
  template?: string;
  canvas?: boolean;
  rotation?: number;
  [key: string]: any;
}

interface ImageObject {
  id: string;
  sheet: number;
  x: number;
  y: number;
  width: number;
  height: number;
  dataUrl?: string;
  _el?: HTMLImageElement | null;
  deleted?: boolean;
  [key: string]: any;
}

interface TextObject {
  id: string;
  sheet: number;
  x: number;
  y: number;
  text: string;
  fontSize?: number;
  color?: string;
  bold?: boolean;
  italic?: boolean;
  width?: number;
  height?: number;
  deleted?: boolean;
  [key: string]: any;
}

interface LayerInfo {
  name: string;
  visible: boolean;
  locked: boolean;
}

interface BookmarkItem {
  id: string;
  page: number;
  label: string;
  createdAt?: number;
}

interface OutlineItem {
  title: string;
  page_index: number;
  children?: OutlineItem[];
}

interface SearchMatch {
  page_index?: number;
  sheet?: number;
  rect?: number[];
  rects?: number[][];
  text?: string;
  snippet?: string;
  [key: string]: any;
}

interface InkModule {
  OneEuro: any;
  OneEuro2D: any;
  Streamline: any;
  Stroke: any;
  smoothingProfile: (level?: number, zoomScale?: number) => any;
  fairStrokeTail: (pts: InkPoint[], windowCount?: number, strength?: number, baseWidth?: number) => void;
  subdivideTailChord: (pts: InkPoint[], baseWidth?: number) => number;
  appendSubdividedRange: (rawPts: InkPoint[], startIdx: number, endIdx: number, dest: InkPoint[], baseWidth?: number, subdivideCurves?: boolean, includeStart?: boolean) => void;
  appendBSplineRange: (rawPts: InkPoint[], startIdx: number, endIdx: number, dest: InkPoint[], baseWidth?: number, smoothBlend?: number, includeStart?: boolean) => void;
  polishStrokePoints: (pts: InkPoint[], opts?: any) => InkPoint[];
  drawSegment: (ctx: CanvasRenderingContext2D, p0: InkPoint, p1: InkPoint, rgb?: number[]) => void;
  drawDot: (ctx: CanvasRenderingContext2D, p: InkPoint, rgb?: number[]) => void;
  drawStroke: (ctx: CanvasRenderingContext2D, stroke: StrokeRecord, opts?: number | { darkPaper?: boolean, preInvertForCssFilter?: boolean } | null) => void;
  openPolylineToCubics: (pts: InkPoint[]) => any[];
  cubicAt: (c: any, t: number) => InkPoint;
  chaikinSubdivide: (pts: InkPoint[], iters?: number) => InkPoint[];
  quadraticAt: (p0: InkPoint, p1: InkPoint, p2: InkPoint, t: number) => InkPoint;
  getPath2D: (stroke: StrokeRecord) => Path2D | null;
  getChiselPath2D: (stroke: StrokeRecord) => Path2D | null;
  computeStrokeBbox: (pts: InkPoint[], baseWidth?: number) => number[] | null;
  traceRibbonContour: (target: CanvasRenderingContext2D | Path2D | any, pts: InkPoint[], baseWidth?: number, isHighlighter?: boolean) => void;
  isAxisAlignedRect: (pts: InkPoint[]) => number[] | null;
  smoothStrokePoints: (pts: InkPoint[], opts?: any) => InkPoint[];
  recognizeFreehandShape: (pts: InkPoint[], baseWidth?: number) => any;
  shapeLinePoints: (start: InkPoint, end: InkPoint, baseWidth?: number) => InkPoint[];
  buildStrokeRecord: (pts: InkPoint[], rgb: number[], baseWidth: number, sheet: number, kind?: string) => StrokeRecord;
  shapeOf: (s: StrokeRecord) => any;
  shapeOutline: (sh: any) => any[];
  shapeArrowHeads: (sh: any) => any[];
  shapeBbox: (sh: any) => number[] | null;
  drawShape: (ctx: CanvasRenderingContext2D, s: StrokeRecord) => void;
  hitPoints: (s: StrokeRecord) => InkPoint[];
  shapeContains: (s: StrokeRecord, px: number, py: number) => boolean;
  [key: string]: any;
}

interface ViewportManagerInstance {
  zoom: number;
  panX: number;
  panY: number;
  rightZoom: number;
  rightPanX: number;
  rightPanY: number;
  splitMode: boolean;
  splitRatio: number;
  activePane: string;
  layoutMode: string;
  pageLayouts: any[];
  rightPageLayouts: any[] | null;
  stageRect: { left: number; top: number; width: number; height: number } | null;
  onChange?: () => void;
  updateStageRect(): void;
  updateDocumentLayout(pageInfos: PageInfo[]): void;
  setRightDocumentLayout(pageInfos: PageInfo[]): void;
  clearRightDocumentLayout(): void;
  syncLayoutForPane(pane: string, pageInfos: PageInfo[]): void;
  getPaneBounds(pane?: string): { x: number; y: number; width: number; height: number };
  captureSplitWorldCenters(): { left: number; right: number };
  setSplitRatio(ratio: number, anchors?: { left: number; right: number } | null): number;
  getPageLayout(sheet: number, pane?: string): any;
  getVisiblePages(pane?: string, margin?: number): number[];
  getActivePageInView(pane?: string): number;
  screenToWorld(sx: number, sy: number, pane?: string): number[];
  worldToScreen(wx: number, wy: number, pane?: string): number[];
  worldToPage(wx: number, wy: number, pane?: string): any;
  pageToWorld(sheet: number, px: number, py: number, pane?: string): number[];
  [key: string]: any;
}

interface ViewportManagerConstructor {
  new (onChange?: () => void): ViewportManagerInstance;
}

interface TauriCore {
  invoke?: (cmd: string, args?: Record<string, any>) => Promise<any>;
  Channel?: new () => { onmessage: ((msg: any) => void) | null };
}

interface TauriGlobal {
  core?: TauriCore;
  invoke?: (cmd: string, args?: Record<string, any>) => Promise<any>;
  event?: {
    listen: (event: string, handler: (event: any) => void) => Promise<() => void>;
  };
}

interface Window {
  Ink: InkModule;
  ViewportManager: ViewportManagerConstructor;
  __TAURI__?: TauriGlobal;
  __TAURI_INTERNALS__?: { invoke?: (cmd: string, args?: Record<string, any>) => Promise<any> };
  __inkwell_stub?: Record<string, (...args: any[]) => any>;
  __bezierQaLogs?: any[];
  __bezierReplay?: (capture: any, opts?: any) => Promise<any>;
  __bezierLatency?: any;
  __inkwellForms?: any;
  __inkwellPageLinksListenerAttached?: boolean;
  __inkwellAfterMerge?: (res: any) => void;
  // Compatibility globals exposed for Playwright smoke tests & QA bridge
  state: any;
  commands: any;
  toolManager: any;
  documentOps: any;
  compositor: any;
  overlays: any;
  lassoTool: any;
  penTool: any;
  // Note: Window.toolbar & Window.navigation already exist in DOM lib; allow runtime object assignment
  annotationsPanel: any;
  signatureStudio: any;
  presentation: any;
  drawers: any;
  emit: (event: string, data?: any) => void;
  getViewport: () => ViewportManagerInstance | null;
  undo: () => any;
  redo: () => any;
  showToast: (msg: string, type?: string) => void;
  forceCloseWindow: () => Promise<any>;
  parsePageRangeSpec: (spec: string, total: number) => number[];
  checkForExternalChanges: () => Promise<any>;
  reloadExternalPdf: () => Promise<any>;
  showExternalChangeBanner: () => void;
  hideExternalChangeBanner: () => void;
  exportPdfWithDialog: (opts?: any) => Promise<any>;
  exportWithSelectedOptions: () => Promise<any>;
  scheduleRedrawTiles: () => void;
  scheduleRedrawAll: () => void;
  redrawAll: () => void;
  emitZoomChanged: (vp: any) => void;
  cycleReadingMode: () => void;
  setReadingMode: (mode: string) => void;
  cancelPendingTouchStroke: () => void;
  resolvePressure: (e: any) => number;
  resetPressureDynamics: () => void;
  getLiveNativeTool: () => string;
  isNativeStylusDown: () => boolean;
  isNativeStylusActive: () => boolean;
  onSettingsModalOpened?: () => void;
  updatePaneHighlights?: () => void;
  applyTextSelectionMarkup?: (kind: string) => void;
}

interface Navigator {
  userAgentData?: { platform?: string };
}
