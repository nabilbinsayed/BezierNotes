//! Page rasterisation for the tile compositor, with a persistent PDFium document
//! worker, full-page bitmap LRU cache, and priority-scheduled lookahead prefetch.

use std::collections::{HashSet, VecDeque};
use std::sync::{Condvar, Mutex, OnceLock};
use std::sync::mpsc;

use super::*;

#[derive(Clone, PartialEq, Eq)]
struct DocCacheKey {
    bytes_ptr: usize,
    bytes_len: usize,
    password: Option<String>,
    ink_locked: bool,
    replace_imported: bool,
    has_own_sidecar: bool,
}

/// Zero-copy `Read + Seek` adapter around `Arc<Vec<u8>>` for PDFium's
/// `load_pdf_from_reader`. Eliminates cloning 10–200 MB PDFs inside the render
/// worker while keeping the underlying buffer alive for PDFium's `FPDF_FILEACCESS`.
struct SharedArcReader {
    buf: Arc<Vec<u8>>,
    pos: usize,
}

impl SharedArcReader {
    fn new(buf: Arc<Vec<u8>>) -> Self {
        Self { buf, pos: 0 }
    }
}

impl std::io::Read for SharedArcReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.buf.len() {
            return Ok(0);
        }
        let avail = &self.buf[self.pos..];
        let n = avail.len().min(out.len());
        out[..n].copy_from_slice(&avail[..n]);
        self.pos += n;
        Ok(n)
    }
}

impl std::io::Seek for SharedArcReader {
    fn seek(&mut self, style: std::io::SeekFrom) -> std::io::Result<u64> {
        let len = self.buf.len() as i64;
        let next = match style {
            std::io::SeekFrom::Start(off) => off as i64,
            std::io::SeekFrom::End(delta) => len.saturating_add(delta),
            std::io::SeekFrom::Current(delta) => (self.pos as i64).saturating_add(delta),
        };
        if next < 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid seek to a negative position",
            ));
        }
        self.pos = (next as usize).min(self.buf.len());
        Ok(self.pos as u64)
    }
}

struct CachedPdfiumDoc<'a> {
    key: DocCacheKey,
    /// Keeps the original `Arc<Vec<u8>>` alive while cached so `bytes_ptr` can
    /// never be reused by a different allocation (eliminates ABA pointer reuse).
    _bytes_guard: Arc<Vec<u8>>,
    doc: PdfDocument<'a>,
    stripped_pages: HashSet<u32>,
}

enum RenderJobKind {
    FullPage {
        page: u32,
        scale: f64,
    },
    SubRect {
        page: u32,
        rect: [f64; 4],
        scale: f64,
        out_w: u32,
        out_h: u32,
    },
}

enum RenderJobResult {
    FullPage {
        rgba: Arc<Vec<u8>>,
        bitmap_w: u32,
        bitmap_h: u32,
        actual_w: f64,
        actual_h: f64,
        target_w: i32,
        target_h: i32,
    },
    SubRect {
        rgba: Vec<u8>,
        actual_w: f64,
        actual_h: f64,
    },
    Skipped,
}

struct RenderJob {
    pdfium_lock: Arc<Mutex<Option<Pdfium>>>,
    arc_bytes: Arc<Vec<u8>>,
    password: Option<String>,
    ink_locked: bool,
    replace_imported: bool,
    has_own_sidecar: bool,
    active_tile_renders: Arc<std::sync::atomic::AtomicUsize>,
    session_epoch: Arc<std::sync::atomic::AtomicU64>,
    epoch: u64,
    is_low_priority: bool,
    kind: RenderJobKind,
    reply: mpsc::SyncSender<Result<RenderJobResult, String>>,
}

struct RenderQueues {
    visible: VecDeque<RenderJob>,
    prefetch: VecDeque<RenderJob>,
    evict_ptrs: Vec<usize>,
}

type SharedRenderQueues = Arc<(Mutex<RenderQueues>, Condvar)>;
type PageBitmapData = crate::state::CachedPageHit;

struct SubRectRequest {
    page: u32,
    rect: [f64; 4],
    scale: f64,
    out_w: u32,
    out_h: u32,
    epoch: u64,
    is_low_priority: bool,
}

struct RenderWorker {
    queues: SharedRenderQueues,
}

impl RenderWorker {
    fn global() -> &'static Self {
        static WORKER: OnceLock<RenderWorker> = OnceLock::new();
        WORKER.get_or_init(|| {
            let queues: SharedRenderQueues = Arc::new((
                Mutex::new(RenderQueues {
                    visible: VecDeque::new(),
                    prefetch: VecDeque::new(),
                    evict_ptrs: Vec::new(),
                }),
                Condvar::new(),
            ));
            let worker_queues = queues.clone();
            std::thread::Builder::new()
                .name("inkwell-pdfium-render".into())
                .spawn(move || run_render_worker(worker_queues))
                .expect("failed to spawn PDFium render worker thread");
            Self { queues }
        })
    }

    fn submit(&self, job: RenderJob) {
        let (lock, cvar) = &*self.queues;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        // Drop any stale queued jobs from older viewport epochs immediately so
        // fast flick-scrolling across 20 pages never stalls behind dead pages.
        if !job.is_low_priority && job.epoch > 0 {
            let new_epoch = job.epoch;
            let mut kept_visible = VecDeque::with_capacity(guard.visible.len() + 1);
            while let Some(old) = guard.visible.pop_front() {
                if Arc::ptr_eq(&old.session_epoch, &job.session_epoch)
                    && old.epoch > 0
                    && old.epoch < new_epoch
                {
                    let _ = old.reply.send(Ok(RenderJobResult::Skipped));
                } else {
                    kept_visible.push_back(old);
                }
            }
            guard.visible = kept_visible;

            let mut kept_prefetch = VecDeque::with_capacity(guard.prefetch.len());
            while let Some(old) = guard.prefetch.pop_front() {
                if Arc::ptr_eq(&old.session_epoch, &job.session_epoch)
                    && old.epoch > 0
                    && old.epoch < new_epoch
                {
                    let _ = old.reply.send(Ok(RenderJobResult::Skipped));
                } else {
                    kept_prefetch.push_back(old);
                }
            }
            guard.prefetch = kept_prefetch;
        }
        if job.is_low_priority {
            guard.prefetch.push_back(job);
        } else {
            guard.visible.push_back(job);
        }
        cvar.notify_one();
    }

    fn evict(&self, bytes_ptr: usize) {
        let (lock, cvar) = &*self.queues;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.evict_ptrs.push(bytes_ptr);
        cvar.notify_one();
    }
}

/// Ask the global PDFium render worker to drop any cached `PdfDocument` handle
/// backing a closed session's `pdf_bytes` buffer so its memory is freed.
pub(crate) fn evict_cached_doc(bytes_ptr: usize) {
    RenderWorker::global().evict(bytes_ptr);
}

fn job_is_stale_or_preempted(job: &RenderJob) -> bool {
    if job.epoch > 0
        && job.epoch < job.session_epoch.load(std::sync::atomic::Ordering::Acquire)
    {
        return true;
    }
    if job.is_low_priority
        && job
            .active_tile_renders
            .load(std::sync::atomic::Ordering::Acquire)
            > 0
    {
        return true;
    }
    false
}

fn drain_evictions(queues: &(Mutex<RenderQueues>, Condvar), cached_docs: &mut Vec<CachedPdfiumDoc<'_>>) {
    let (lock, _) = queues;
    let ptrs: Vec<usize> = {
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut guard.evict_ptrs)
    };
    if !ptrs.is_empty() {
        cached_docs.retain(|c| !ptrs.contains(&c.key.bytes_ptr));
    }
}

fn pop_next_job(queues: &(Mutex<RenderQueues>, Condvar), cached_docs: Option<&mut Vec<CachedPdfiumDoc<'_>>>) -> RenderJob {
    let (lock, cvar) = queues;
    let mut cached_docs = cached_docs;
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        if let Some(docs) = cached_docs.as_deref_mut() {
            if !guard.evict_ptrs.is_empty() {
                let ptrs = std::mem::take(&mut guard.evict_ptrs);
                docs.retain(|c| !ptrs.contains(&c.key.bytes_ptr));
            }
        }
        // LIFO for visible jobs: newest visible page / instant preview renders first.
        if let Some(j) = guard.visible.pop_back() {
            return j;
        }
        // FIFO for prefetch jobs: nearest lookahead pages (+1, +2, +3...) render in order.
        if let Some(j) = guard.prefetch.pop_front() {
            return j;
        }
        guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
    }
}

fn run_render_worker(queues: SharedRenderQueues) {
    // Wait until the first render job arrives while AppState::pdfium is ready,
    // then initialize our thread-local Pdfium handle once so `cached_docs` can
    // borrow `&pdfium` across all subsequent jobs without lifetime conflicts.
    let (pdfium, first_job) = loop {
        let job = pop_next_job(&queues, None);
        if job_is_stale_or_preempted(&job) {
            let _ = job.reply.send(Ok(RenderJobResult::Skipped));
            continue;
        }
        let has_pdfium = match job.pdfium_lock.lock() {
            Ok(g) => g.is_some(),
            Err(e) => {
                let _ = job.reply.send(Err(format!("Lock error: {e}")));
                continue;
            }
        };
        if !has_pdfium {
            let _ = job.reply.send(Err(
                "PDFium is not available (pdfium.dll was not found at startup). \
                 PDF tiles cannot be rendered."
                    .to_string(),
            ));
            continue;
        }
        match inkwell_pdf::init_pdfium() {
            Ok(p) => break (p, job),
            Err(e) => {
                let _ = job.reply.send(Err(format!("PDFium init error: {e:?}")));
            }
        }
    };

    let mut cached_docs: Vec<CachedPdfiumDoc<'_>> = Vec::with_capacity(2);
    let mut pending = Some(first_job);

    loop {
        let job = match pending.take() {
            Some(j) => j,
            None => pop_next_job(&queues, Some(&mut cached_docs)),
        };
        drain_evictions(&queues, &mut cached_docs);

        // Drop stale off-screen jobs and yield low-priority lookahead before
        // touching PDFium so the current page starts rendering immediately.
        if job_is_stale_or_preempted(&job) {
            let _ = job.reply.send(Ok(RenderJobResult::Skipped));
            continue;
        }

        // Acquire the process-wide PDFium serialization lock so this thread
        // never races with text extraction, page ops, save, or export.
        let pdfium_guard = lock_or_recover(&job.pdfium_lock, "pdfium");
        if pdfium_guard.is_none() {
            let _ = job.reply.send(Err(
                "PDFium is not available (pdfium.dll was not found at startup). \
                 PDF tiles cannot be rendered."
                    .to_string(),
            ));
            continue;
        }

        let key = DocCacheKey {
            bytes_ptr: job.arc_bytes.as_ptr() as usize,
            bytes_len: job.arc_bytes.len(),
            password: job.password.clone(),
            ink_locked: job.ink_locked,
            replace_imported: job.replace_imported,
            has_own_sidecar: job.has_own_sidecar,
        };

        // Guard every PDFium call with catch_unwind so an unexpected panic on a
        // corrupt PDF never kills the process-wide render worker or deadlocks waiters.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // Look up or load the persistent PdfDocument (2-slot LRU keeps split-view
            // documents both open simultaneously without re-parsing fonts/XObjects).
            let doc_idx = if let Some(pos) = cached_docs.iter().position(|c| c.key == key) {
                if pos + 1 < cached_docs.len() {
                    let entry = cached_docs.remove(pos);
                    cached_docs.push(entry);
                }
                cached_docs.len() - 1
            } else {
                let reader = SharedArcReader::new(job.arc_bytes.clone());
                match pdfium.load_pdf_from_reader(reader, key.password.as_deref()) {
                    Ok(doc) => {
                        if cached_docs.len() >= 2 {
                            cached_docs.remove(0);
                        }
                        cached_docs.push(CachedPdfiumDoc {
                            key,
                            _bytes_guard: job.arc_bytes.clone(),
                            doc,
                            stripped_pages: HashSet::new(),
                        });
                        cached_docs.len() - 1
                    }
                    Err(e) => return Err(format!("PDFium load error: {e:?}")),
                }
            };

            let cached = &mut cached_docs[doc_idx];
            execute_render_job(cached, job.kind, job.ink_locked, job.replace_imported, job.has_own_sidecar)
        }));
        drop(pdfium_guard);
        let reply = match result {
            Ok(r) => r,
            Err(_) => {
                // Drop cached docs after a panic so a corrupted handle isn't reused.
                cached_docs.clear();
                Err("PDFium panicked while rendering page; worker recovered.".to_string())
            }
        };
        let _ = job.reply.send(reply);
    }
}

fn execute_render_job(
    cached: &mut CachedPdfiumDoc<'_>,
    kind: RenderJobKind,
    ink_locked: bool,
    replace_imported: bool,
    has_own_sidecar: bool,
) -> Result<RenderJobResult, String> {
    match kind {
        RenderJobKind::FullPage { page, scale } => {
            let mut page_obj = cached
                .doc
                .pages_mut()
                .get(page as i32)
                .map_err(|e| format!("PDFium page error: {e:?}"))?;
            if cached.stripped_pages.insert(page) {
                strip_own_annotations(&mut page_obj, ink_locked, replace_imported, has_own_sidecar);
            }

            let actual_w = page_obj.width().value as f64;
            let actual_h = page_obj.height().value as f64;
            let target_w = ((actual_w * scale).round().max(1.0) as i32).min(4096);
            let target_h = ((actual_h * scale).round().max(1.0) as i32).min(4096);

            let expected_len = (target_w as usize)
                .checked_mul(target_h as usize)
                .and_then(|px| px.checked_mul(4))
                .ok_or_else(|| format!("Page dimensions overflow: {target_w}x{target_h}"))?;

            // Zero-copy direct render into our RGBA Vec<u8> pre-cleared to white:
            // eliminates PDFium's C++ bitmap allocation + `as_raw_bytes()` memcpy.
            let mut rgba = vec![255u8; expected_len];
            let mut bitmap = PdfBitmap::from_bytes(
                target_w as Pixels,
                target_h as Pixels,
                PdfBitmapFormat::BGRA,
                &mut rgba,
            )
            .map_err(|e| format!("PDFium bitmap allocation failed: {e:?}"))?;

            let config = PdfRenderConfig::new()
                .set_fixed_size(target_w as Pixels, target_h as Pixels)
                .clear_before_rendering(false)
                .render_annotations(true);

            page_obj
                .render_into_bitmap_with_config(&mut bitmap, &config)
                .map_err(|e| format!("PDFium failed to render page {page}: {e:?}"))?;
            drop(bitmap);

            normalize_page_rgba_in_place(&mut rgba);
            Ok(RenderJobResult::FullPage {
                rgba: Arc::new(rgba),
                bitmap_w: target_w as u32,
                bitmap_h: target_h as u32,
                actual_w,
                actual_h,
                target_w,
                target_h,
            })
        }
        RenderJobKind::SubRect {
            page,
            rect,
            scale,
            out_w,
            out_h,
        } => {
            let expected_len = (out_w as usize)
                .checked_mul(out_h as usize)
                .and_then(|px| px.checked_mul(4))
                .ok_or_else(|| format!("Tile dimensions overflow: {out_w}x{out_h}"))?;
            let mut rgba_data = vec![255u8; expected_len];

            let mut page_obj = cached
                .doc
                .pages_mut()
                .get(page as i32)
                .map_err(|e| format!("PDFium page error: {e:?}"))?;
            if cached.stripped_pages.insert(page) {
                strip_own_annotations(&mut page_obj, ink_locked, replace_imported, has_own_sidecar);
            }

            let actual_w = page_obj.width().value as f64;
            let actual_h = page_obj.height().value as f64;

            let full_w = (actual_w * scale).round().max(1.0) as Pixels;
            let full_h = (actual_h * scale).round().max(1.0) as Pixels;
            let x0 = (rect[0] * scale).round().max(0.0) as Pixels;
            let y0 = (rect[1] * scale).round().max(0.0) as Pixels;

            let mut bitmap = PdfBitmap::from_bytes(
                out_w as Pixels,
                out_h as Pixels,
                PdfBitmapFormat::BGRA,
                &mut rgba_data,
            )
            .map_err(|e| format!("PDFium bitmap allocation failed: {e:?}"))?;

            let config = PdfRenderConfig::new()
                .set_fixed_size(full_w, full_h)
                .set_origin(-x0, -y0)
                .clear_before_rendering(false)
                .render_annotations(true);

            page_obj
                .render_into_bitmap_with_config(&mut bitmap, &config)
                .map_err(|e| format!("PDFium failed to render high-zoom tile on page {page}: {e:?}"))?;
            drop(bitmap);

            normalize_page_rgba_in_place(&mut rgba_data);
            Ok(RenderJobResult::SubRect {
                rgba: rgba_data,
                actual_w,
                actual_h,
            })
        }
    }
}

/// Normalize a PDFium page buffer to opaque RGBA by compositing any residual
/// alpha over the white page background. Runs once per rendered page, never per
/// tile, so tile crops stay pure memcpy operations.
///
/// Fast-paths 4 opaque pixels (16 bytes) at a time with a bitwise AND on the
/// four alpha bytes — PDFium clears to `PdfColor::WHITE`, so >99.9% of pixels
/// skip per-channel blending completely.
fn normalize_page_rgba_in_place(bytes: &mut [u8]) {
    #[inline(always)]
    fn blend_pixel(px: &mut [u8; 4]) {
        let a = px[3];
        if a == 255 {
            return;
        }
        if a == 0 {
            *px = [255, 255, 255, 255];
            return;
        }
        let a16 = a as u16;
        let inv = 255 - a16;
        px[0] = ((px[0] as u16 * a16 + 255 * inv) / 255) as u8;
        px[1] = ((px[1] as u16 * a16 + 255 * inv) / 255) as u8;
        px[2] = ((px[2] as u16 * a16 + 255 * inv) / 255) as u8;
        px[3] = 255;
    }

    let (chunks16, tail) = bytes.as_chunks_mut::<16>();
    for blk in chunks16 {
        if (blk[3] & blk[7] & blk[11] & blk[15]) == 255 {
            continue;
        }
        for px in blk.as_chunks_mut::<4>().0 {
            blend_pixel(px);
        }
    }
    for px in tail.as_chunks_mut::<4>().0 {
        blend_pixel(px);
    }
}

/// Used by `merge_pdf_sources_ordered` to strip old BezierNotes Layer 2
/// annotations from a sidecar-bearing source PDF whose `writable_base` could
/// not be trimmed (e.g. third-party re-save on top of BezierNotes).
pub(crate) fn strip_own_annotations_for_merge(page_obj: &mut PdfPage<'_>) {
    strip_own_annotations(page_obj, false, false, true);
}

/// Filter out InkWell-authored annotations in-memory so they are not baked into
/// the background bitmap tile (avoiding ghosting and preserving interactive
/// erasing/selection). Third-party annotations are preserved. When locked,
/// InkWell annotations stay rendered so unreadable/newer ink remains visible.
fn strip_own_annotations(
    page_obj: &mut PdfPage<'_>,
    ink_locked: bool,
    replace_imported_ink: bool,
    has_own_sidecar: bool,
) {
    if ink_locked || (!has_own_sidecar && !replace_imported_ink) {
        return;
    }
    /// Legacy authors (`/T`) the writer used before real author names were
    /// stamped. New saves also carry a `bn_*` `/NM` namespace so BezierNotes
    /// always strips its own Layer 2 annotations even with custom `/T` authors,
    /// ONLY when the matching sidecar was actually loaded (`has_own_sidecar`).
    const OWN_ANNOTATION_AUTHORS: [&str; 2] = ["Inkwell", "BezierNotes"];
    let annot_count = page_obj.annotations().len();
    for i in (0..annot_count).rev() {
        let should_strip = if let Ok(annot) = page_obj.annotations().get(i) {
            let own_author = has_own_sidecar
                && annot.creator().as_deref().is_some_and(|c| OWN_ANNOTATION_AUTHORS.contains(&c));
            let own_nm = has_own_sidecar
                && annot.name().as_deref().is_some_and(inkwell_core::pdf::is_own_nm);
            let imported_editable = replace_imported_ink
                && matches!(
                    annot.annotation_type(),
                    PdfPageAnnotationType::Ink
                        | PdfPageAnnotationType::FreeText
                        | PdfPageAnnotationType::Highlight
                        | PdfPageAnnotationType::Underline
                        | PdfPageAnnotationType::Strikeout
                        | PdfPageAnnotationType::Square
                        | PdfPageAnnotationType::Circle
                        | PdfPageAnnotationType::Line
                        | PdfPageAnnotationType::Polygon
                        | PdfPageAnnotationType::Polyline
                );
            own_author || own_nm || imported_editable
        } else {
            false
        };
        if should_strip {
            let annots = page_obj.annotations_mut();
            if let Ok(annot) = annots.get(i) {
                let _ = annots.delete_annotation(annot);
            }
        }
    }
}

fn encode_rgb_as_fast_png(rgb: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use image::ImageEncoder;

    let px_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| format!("PNG dimensions overflow: {width}x{height}"))?;
    let mut out = Vec::with_capacity((px_count / 8).max(4096));
    PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Sub)
        .write_image(rgb, width, height, image::ExtendedColorType::Rgb8)
        .map_err(|e| format!("PNG tile encode failed: {e}"))?;
    Ok(out)
}

/// Encode an opaque RGBA tile/page buffer as a fast lossless RGB PNG
/// (`CompressionType::Fast`, `FilterType::Sub`). Runs outside the PDFium lock
/// (~3-4 ms for a 1044x1368 page) and shrinks IPC transfers from 6-18 MB raw
/// RGBA down to ~150-500 KB, allowing WebKitGTK to decode off the main thread.
fn encode_rgba_as_fast_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let px_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| format!("PNG dimensions overflow: {width}x{height}"))?;
    let rgb_len = px_count
        .checked_mul(3)
        .ok_or_else(|| format!("PNG RGB size overflow: {width}x{height}"))?;
    let mut rgb = vec![0u8; rgb_len];
    for (src, dst) in rgba.as_chunks::<4>().0.iter().zip(rgb.as_chunks_mut::<3>().0.iter_mut()) {
        dst[0] = src[0];
        dst[1] = src[1];
        dst[2] = src[2];
    }
    encode_rgb_as_fast_png(&rgb, width, height)
}

/// In-place RGBA->RGB compaction + fast PNG encode for owned buffers, avoiding
/// a 28-38 MiB peak-RAM duplication on 3072px full-page renders.
fn encode_owned_rgba_as_fast_png(mut rgba: Vec<u8>, width: u32, height: u32) -> Result<Vec<u8>, String> {
    let px_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| format!("PNG dimensions overflow: {width}x{height}"))?;
    let rgb_len = px_count
        .checked_mul(3)
        .ok_or_else(|| format!("PNG RGB size overflow: {width}x{height}"))?;
    let rgba_len = px_count
        .checked_mul(4)
        .ok_or_else(|| format!("PNG RGBA size overflow: {width}x{height}"))?;
    if rgba.len() < rgba_len {
        return Err(format!("RGBA buffer too small: {} < {rgba_len}", rgba.len()));
    }
    for i in 0..px_count {
        let s = i * 4;
        let d = i * 3;
        rgba[d] = rgba[s];
        rgba[d + 1] = rgba[s + 1];
        rgba[d + 2] = rgba[s + 2];
    }
    rgba.truncate(rgb_len);
    encode_rgb_as_fast_png(&rgba, width, height)
}

type RenderedFullPage = (Arc<Vec<u8>>, u32, u32, i32, i32);

/// Render a full-page PDFium bitmap at `scale` without caching raw RGBA in
/// `page_bitmap_cache`. Used by the atomic full-page PNG path so 6–38 MiB raw
/// RGBA buffers are encoded to compact ~150–450 KiB PNGs and dropped immediately.
fn render_full_page_uncached(
    state: &AppState,
    sess: &DocSession,
    page: u32,
    scale: f64,
    epoch: u64,
    is_low_priority: bool,
) -> Result<Option<RenderedFullPage>, String> {
    if epoch > 0 && epoch < sess.render_epoch.load(std::sync::atomic::Ordering::Acquire) {
        return Ok(None);
    }
    let arc_bytes = sess
        .pdf_bytes
        .lock()
        .map_err(|e| format!("Lock error: {e}"))?
        .clone()
        .ok_or("No PDF loaded")?;
    if is_low_priority
        && sess
            .active_tile_renders
            .load(std::sync::atomic::Ordering::Acquire)
            > 0
    {
        return Ok(None);
    }
    let ink_locked = sess.ink_locked.lock().map_err(|e| format!("Lock error: {e}"))?.is_some();
    let replace_imported = sess.replace_imported_ink.load(std::sync::atomic::Ordering::Acquire);
    let has_own_sidecar = sess.has_own_sidecar.load(std::sync::atomic::Ordering::Acquire);
    let password = sess.pdf_password.lock().ok().and_then(|g| g.clone());

    let started = Instant::now();
    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
    RenderWorker::global().submit(RenderJob {
        pdfium_lock: state.pdfium.clone(),
        arc_bytes,
        password,
        ink_locked,
        replace_imported,
        has_own_sidecar,
        active_tile_renders: sess.active_tile_renders.clone(),
        session_epoch: sess.render_epoch.clone(),
        epoch,
        is_low_priority,
        kind: RenderJobKind::FullPage { page, scale },
        reply: reply_tx,
    });

    let res = reply_rx
        .recv()
        .map_err(|e| format!("PDFium render worker disconnected: {e}"))??;

    let (rgba, bw, bh, actual_w, actual_h, actual_tw, actual_th) = match res {
        RenderJobResult::FullPage {
            rgba,
            bitmap_w,
            bitmap_h,
            actual_w,
            actual_h,
            target_w,
            target_h,
        } => (rgba, bitmap_w, bitmap_h, actual_w, actual_h, target_w, target_h),
        RenderJobResult::Skipped => return Ok(None),
        RenderJobResult::SubRect { .. } => {
            return Err("Unexpected subrect result for full-page render".to_string());
        }
    };

    if let Ok(mut dim_guard) = sess.page_dimensions.lock() {
        dim_guard.insert(page, (actual_w, actual_h));
    }
    if std::env::var_os("INKWELL_PROFILE_TILES").is_some() {
        eprintln!(
            "[inkwell/tile] page {page} rendered {bw}x{bh} at scale {scale:.3} in {} ms (low={is_low_priority}, epoch={epoch})",
            started.elapsed().as_millis()
        );
    }
    Ok(Some((rgba, bw, bh, actual_tw, actual_th)))
}

/// Render (or fetch from the LRU cache) a full-page PDFium bitmap at `scale`.
/// Used for sub-tile cropping when the full scaled page fits within 4096px.
/// Returns `Ok(None)` when skipped due to a newer epoch or visible preemption.
fn page_bitmap_for_scale_opts(
    state: &AppState,
    sess: &DocSession,
    page: u32,
    scale: f64,
    epoch: u64,
    is_low_priority: bool,
) -> Result<Option<PageBitmapData>, String> {
    if epoch > 0 && epoch < sess.render_epoch.load(std::sync::atomic::Ordering::Acquire) {
        return Ok(None);
    }

    let (page_w, page_h) = {
        let dim_guard = sess.page_dimensions.lock().map_err(|e| format!("Lock error: {e}"))?;
        dim_guard.get(&page).copied().unwrap_or((595.0, 842.0))
    };

    let target_w = ((page_w * scale).round().max(1.0) as i32).min(4096);
    let target_h = ((page_h * scale).round().max(1.0) as i32).min(4096);

    let cached = {
        let mut cache_guard = sess.page_bitmap_cache.lock().map_err(|e| format!("Lock error: {e}"))?;
        cache_guard.get(page, target_w, target_h)
    };
    if let Some(cached_data) = cached {
        return Ok(Some(cached_data));
    }

    let Some((rgba, bw, bh, actual_tw, actual_th)) =
        render_full_page_uncached(state, sess, page, scale, epoch, is_low_priority)?
    else {
        return Ok(None);
    };

    let encoded_png = Arc::new(std::sync::OnceLock::new());
    let mut cache_guard = sess.page_bitmap_cache.lock().map_err(|e| format!("Lock error: {e}"))?;
    cache_guard.put(CachedPageBitmap {
        page,
        target_w: actual_tw,
        target_h: actual_th,
        rgba_bytes: Some(rgba.clone()),
        bitmap_w: bw,
        bitmap_h: bh,
        encoded_png: encoded_png.clone(),
        tracked_bytes: 0,
    });

    Ok(Some((rgba, bw, bh, encoded_png)))
}

#[cfg(test)]
fn page_bitmap_for_scale(
    state: &AppState,
    sess: &DocSession,
    page: u32,
    scale: f64,
) -> Result<(Arc<Vec<u8>>, u32, u32), String> {
    page_bitmap_for_scale_opts(state, sess, page, scale, 0, false)?
        .map(|(rgba, bw, bh, _)| (rgba, bw, bh))
        .ok_or_else(|| "Unexpected skipped render".to_string())
}

/// Render a high-zoom sub-rectangle tile directly when the full-page bitmap at
/// `scale` would exceed the 4096px full-page cache limit, keeping high zoom
/// sharp and alignment exact without multi-hundred-MB full-page allocations.
fn render_subrect_at_scale(
    state: &AppState,
    sess: &DocSession,
    req: SubRectRequest,
) -> Result<Option<Vec<u8>>, String> {
    if req.epoch > 0 && req.epoch < sess.render_epoch.load(std::sync::atomic::Ordering::Acquire) {
        return Ok(None);
    }
    let arc_bytes = sess
        .pdf_bytes
        .lock()
        .map_err(|e| format!("Lock error: {e}"))?
        .clone()
        .ok_or("No PDF loaded")?;
    let ink_locked = sess.ink_locked.lock().map_err(|e| format!("Lock error: {e}"))?.is_some();
    let replace_imported = sess.replace_imported_ink.load(std::sync::atomic::Ordering::Acquire);
    let has_own_sidecar = sess.has_own_sidecar.load(std::sync::atomic::Ordering::Acquire);
    let password = sess.pdf_password.lock().ok().and_then(|g| g.clone());
    let page = req.page;

    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
    RenderWorker::global().submit(RenderJob {
        pdfium_lock: state.pdfium.clone(),
        arc_bytes,
        password,
        ink_locked,
        replace_imported,
        has_own_sidecar,
        active_tile_renders: sess.active_tile_renders.clone(),
        session_epoch: sess.render_epoch.clone(),
        epoch: req.epoch,
        is_low_priority: req.is_low_priority,
        kind: RenderJobKind::SubRect {
            page: req.page,
            rect: req.rect,
            scale: req.scale,
            out_w: req.out_w,
            out_h: req.out_h,
        },
        reply: reply_tx,
    });

    let res = reply_rx
        .recv()
        .map_err(|e| format!("PDFium render worker disconnected: {e}"))??;

    match res {
        RenderJobResult::SubRect {
            rgba,
            actual_w,
            actual_h,
        } => {
            if let Ok(mut dim_guard) = sess.page_dimensions.lock() {
                dim_guard.insert(page, (actual_w, actual_h));
            }
            Ok(Some(rgba))
        }
        RenderJobResult::Skipped => Ok(None),
        RenderJobResult::FullPage { .. } => {
            Err("Unexpected full-page result for subrect render".to_string())
        }
    }
}

enum TileRgbaOutput {
    FullPageArc {
        rgba: Arc<Vec<u8>>,
        png_cache: Arc<std::sync::OnceLock<Arc<Vec<u8>>>>,
    },
    Owned(Vec<u8>),
}

impl TileRgbaOutput {
    fn encode_fast_png(&self, width: u32, height: u32) -> Result<Vec<u8>, String> {
        match self {
            TileRgbaOutput::FullPageArc { rgba, png_cache } => {
                if let Some(cached) = png_cache.get() {
                    return Ok((**cached).clone());
                }
                let encoded = encode_rgba_as_fast_png(rgba.as_slice(), width, height)?;
                let _ = png_cache.set(Arc::new(encoded.clone()));
                Ok(encoded)
            }
            TileRgbaOutput::Owned(v) => encode_rgba_as_fast_png(v.as_slice(), width, height),
        }
    }

    #[cfg(test)]
    fn into_vec(self) -> Vec<u8> {
        match self {
            TileRgbaOutput::FullPageArc { rgba, .. } => (*rgba).clone(),
            TileRgbaOutput::Owned(v) => v,
        }
    }
}

fn render_tile_rgba_opts(
    state: &AppState,
    sess: &DocSession,
    page: u32,
    rect: [f64; 4],
    px: u32,
    epoch: u64,
    is_low_priority: bool,
) -> Result<Option<(TileRgbaOutput, u32, u32)>, String> {
    if epoch > 0 && epoch < sess.render_epoch.load(std::sync::atomic::Ordering::Acquire) {
        return Ok(None);
    }

    let rw = (rect[2] - rect[0]).max(1.0);
    let rh = (rect[3] - rect[1]).max(1.0);
    // Standardize scale against the 512pt grid tile size when rw/rh <= 512,
    // so boundary-clipped tiles (< 512pt wide/tall) hit the same cached full-page bitmap.
    let base_span = if rw <= 512.0 && rh <= 512.0 { 512.0 } else { rw.max(rh) };
    let scale = (px as f64) / base_span;
    let out_w = (rw * scale).round().max(1.0) as u32;
    let out_h = (rh * scale).round().max(1.0) as u32;

    let (page_w, page_h) = {
        let dim_guard = sess.page_dimensions.lock().map_err(|e| format!("Lock error: {e}"))?;
        dim_guard.get(&page).copied().unwrap_or((595.0, 842.0))
    };

    // Track visible tile renders so low-priority lookahead/prefetch jobs yield
    // immediately instead of holding the PDFium worker for an off-screen page.
    let _guard = if !is_low_priority {
        sess.active_tile_renders
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Some(ActiveTileRenderGuard(&sess.active_tile_renders))
    } else {
        None
    };

    if (page_w * scale).round() > 4096.0 || (page_h * scale).round() > 4096.0 {
        return Ok(render_subrect_at_scale(
            state,
            sess,
            SubRectRequest {
                page,
                rect,
                scale,
                out_w,
                out_h,
                epoch,
                is_low_priority,
            },
        )?
        .map(|v| (TileRgbaOutput::Owned(v), out_w, out_h)));
    }

    let Some((rgba_bytes, bitmap_w, bitmap_h, png_cache)) =
        page_bitmap_for_scale_opts(state, sess, page, scale, epoch, is_low_priority)?
    else {
        return Ok(None);
    };

    // Check against actual page dimensions in case `page_dimensions` was unpopulated.
    let actual_w = {
        let dim_guard = sess.page_dimensions.lock().map_err(|e| format!("Lock error: {e}"))?;
        dim_guard.get(&page).copied().unwrap_or((page_w, page_h))
    };
    if (actual_w.0 * scale).round() > 4096.0 || (actual_w.1 * scale).round() > 4096.0 {
        return Ok(render_subrect_at_scale(
            state,
            sess,
            SubRectRequest {
                page,
                rect,
                scale,
                out_w,
                out_h,
                epoch,
                is_low_priority,
            },
        )?
        .map(|v| (TileRgbaOutput::Owned(v), out_w, out_h)));
    }

    let x0 = (rect[0] * scale).round().max(0.0) as u32;
    let y0 = (rect[1] * scale).round().max(0.0) as u32;
    let expected_len = (out_w as usize) * (out_h as usize) * 4;

    // Zero-copy fast path for full-page atomic tiles: borrow Arc directly into
    // cached PNG lookup / encoding without cloning 6-18 MB of RGBA.
    if x0 == 0 && y0 == 0 && out_w == bitmap_w && out_h == bitmap_h && rgba_bytes.len() == expected_len {
        return Ok(Some((
            TileRgbaOutput::FullPageArc {
                rgba: rgba_bytes,
                png_cache,
            },
            out_w,
            out_h,
        )));
    }

    let mut rgba_data = vec![255u8; expected_len];
    if x0 < bitmap_w && y0 < bitmap_h {
        let copy_cols = out_w.min(bitmap_w.saturating_sub(x0));
        let copy_rows = out_h.min(bitmap_h.saturating_sub(y0));
        let row_bytes = (copy_cols * 4) as usize;

        for row in 0..copy_rows {
            let src_start = (((y0 + row) * bitmap_w + x0) * 4) as usize;
            let src_end = src_start + row_bytes;
            let dst_start = ((row * out_w) * 4) as usize;
            let dst_end = dst_start + row_bytes;
            if src_end <= rgba_bytes.len() {
                rgba_data[dst_start..dst_end].copy_from_slice(&rgba_bytes[src_start..src_end]);
            }
        }
    }

    if rgba_data.len() != expected_len {
        return Err(format!(
            "PDFium returned an invalid tile buffer for page {page}: expected {expected_len} RGBA bytes ({out_w}x{out_h}), got {}",
            rgba_data.len()
        ));
    }

    Ok(Some((TileRgbaOutput::Owned(rgba_data), out_w, out_h)))
}

#[cfg(test)]
fn render_tile_blocking(
    state: &AppState,
    sess: &DocSession,
    page: u32,
    rect: [f64; 4],
    px: u32,
) -> Result<Vec<u8>, String> {
    render_tile_rgba_opts(state, sess, page, rect, px, 0, false)?
        .map(|(out, _, _)| out.into_vec())
        .ok_or_else(|| "Unexpected skipped render".to_string())
}

#[tauri::command]
pub async fn render_tile(
    page: u32,
    rect: [f64; 4],
    px: u32,
    doc_id: Option<String>,
    priority: Option<String>,
    epoch: Option<u64>,
    app: tauri::AppHandle,
) -> Result<tauri::ipc::Response, String> {
    // 3072 allows single-shot atomic full-page renders up to 3072px on widescreen HiDPI.
    let px = px.clamp(16, 3072);
    if !(rect[0].is_finite() && rect[1].is_finite() && rect[2].is_finite() && rect[3].is_finite())
        || rect[2] <= rect[0]
        || rect[3] <= rect[1]
    {
        return Err(format!("Invalid tile rectangle: {rect:?}"));
    }

    let is_low_priority = priority.as_deref() == Some("low");
    let req_epoch = epoch.unwrap_or(0);

    if std::env::var_os("INKWELL_PROFILE_TILES").is_some() {
        eprintln!(
            "[inkwell/tile] request page {page} rect {rect:?} px {px} low={is_low_priority} epoch={req_epoch}"
        );
    }

    let encoded = tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        if !is_low_priority && req_epoch > 0 {
            sess.render_epoch
                .fetch_max(req_epoch, std::sync::atomic::Ordering::AcqRel);
        }
        if req_epoch > 0 && req_epoch < sess.render_epoch.load(std::sync::atomic::Ordering::Acquire) {
            return Ok(Vec::new());
        }

        // Fast low-RAM path for atomic full-page renders (`rect == [0, 0, pageW, pageH]`):
        // Checks compact PNG cache first, and on miss encodes to PNG and drops the
        // 6–38 MiB raw RGBA buffer immediately instead of hoarding raw RGBA in Rust.
        let rw = (rect[2] - rect[0]).max(1.0);
        let rh = (rect[3] - rect[1]).max(1.0);
        let base_span = if rw <= 512.0 && rh <= 512.0 { 512.0 } else { rw.max(rh) };
        let scale = (px as f64) / base_span;
        let out_w = (rw * scale).round().max(1.0) as u32;
        let out_h = (rh * scale).round().max(1.0) as u32;
        let known_dims = {
            let dim_guard = sess.page_dimensions.lock().map_err(|e| format!("Lock error: {e}"))?;
            dim_guard.get(&page).copied()
        };
        let (page_w, page_h) = known_dims.unwrap_or((rw, rh));
        let is_full_page = rect[0].abs() < 0.5
            && rect[1].abs() < 0.5
            && (known_dims.map_or(rw > 512.0 || rh > 512.0, |(pw, ph)| {
                (rw - pw).abs() < 1.0 && (rh - ph).abs() < 1.0
            }))
            && (page_w * scale).round() <= 4096.0
            && (page_h * scale).round() <= 4096.0;

        if is_full_page {
            let target_w = ((page_w * scale).round().max(1.0) as i32).min(4096);
            let target_h = ((page_h * scale).round().max(1.0) as i32).min(4096);
            if let Some(png) = sess
                .page_bitmap_cache
                .lock()
                .map_err(|e| format!("Lock error: {e}"))?
                .get_encoded_png(page, target_w, target_h)
            {
                return Ok((*png).clone());
            }

            let _guard = if !is_low_priority {
                sess.active_tile_renders
                    .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                Some(ActiveTileRenderGuard(&sess.active_tile_renders))
            } else {
                None
            };

            let Some((rgba, bw, bh, actual_tw, actual_th)) =
                render_full_page_uncached(&state, &sess, page, scale, req_epoch, is_low_priority)?
            else {
                return Ok(Vec::new());
            };
            if req_epoch > 0 && req_epoch < sess.render_epoch.load(std::sync::atomic::Ordering::Acquire) {
                return Ok(Vec::new());
            }
            if bw == out_w && bh == out_h {
                let png = match Arc::try_unwrap(rgba) {
                    Ok(owned) => encode_owned_rgba_as_fast_png(owned, bw, bh)?,
                    Err(shared) => encode_rgba_as_fast_png(shared.as_slice(), bw, bh)?,
                };
                let png_arc = Arc::new(png.clone());
                if let Ok(mut cache_guard) = sess.page_bitmap_cache.lock() {
                    cache_guard.put_png_only(page, actual_tw, actual_th, bw, bh, png_arc);
                }
                return Ok(png);
            }
            // Rare mismatch in predicted page dimensions: fall through to crop path.
            let encoded_png = Arc::new(std::sync::OnceLock::new());
            if let Ok(mut cache_guard) = sess.page_bitmap_cache.lock() {
                cache_guard.put(CachedPageBitmap {
                    page,
                    target_w: actual_tw,
                    target_h: actual_th,
                    rgba_bytes: Some(rgba),
                    bitmap_w: bw,
                    bitmap_h: bh,
                    encoded_png,
                    tracked_bytes: 0,
                });
            }
        }

        let Some((rgba_out, out_w, out_h)) =
            render_tile_rgba_opts(&state, &sess, page, rect, px, req_epoch, is_low_priority)?
        else {
            return Ok(Vec::new());
        };
        // Re-check epoch before spending CPU on PNG encoding if user already scrolled past.
        if req_epoch > 0 && req_epoch < sess.render_epoch.load(std::sync::atomic::Ordering::Acquire) {
            return Ok(Vec::new());
        }
        rgba_out.encode_fast_png(out_w, out_h)
    })
    .await
    .map_err(|e| format!("Tile worker task failed: {e}"))??;

    // Empty body signals that a stale/low-priority request was cancelled; the
    // frontend treats empty responses as skipped with no error.
    Ok(tauri::ipc::Response::new(encoded))
}

/// Warm the full-page bitmap cache for an off-screen page without paying the
/// cost of transferring its pixels to the webview. The frontend calls this for
/// distant high-zoom lookahead pages so scrolling lands on a ready bitmap.
#[tauri::command]
pub async fn prefetch_page(
    page: u32,
    px: u32,
    doc_id: Option<String>,
    scale: Option<f64>,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    let px = px.clamp(64, 3072);
    let resolved_scale = scale
        .filter(|s| s.is_finite() && *s > 0.05 && *s <= 8.0)
        .unwrap_or((px as f64) / 512.0);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let started = Instant::now();
        let rendered =
            page_bitmap_for_scale_opts(state.inner(), &sess, page, resolved_scale, 0, true)?.is_some();
        if rendered && std::env::var_os("INKWELL_PROFILE_TILES").is_some() {
            eprintln!(
                "[inkwell/tile] prefetched page {page} at scale {resolved_scale:.3} in {} ms",
                started.elapsed().as_millis()
            );
        }
        Ok(rendered)
    })
    .await
    .map_err(|e| format!("Prefetch task failed: {e}"))?
}

#[cfg(test)]
mod tile_pipeline_tests {
    use super::*;

    #[test]
    fn opaque_pixels_pass_through_unchanged() {
        let mut px = vec![12u8, 34, 56, 255, 200, 100, 50, 255];
        normalize_page_rgba_in_place(&mut px);
        assert_eq!(px, vec![12u8, 34, 56, 255, 200, 100, 50, 255]);
    }

    #[test]
    fn fully_transparent_pixels_become_white() {
        let mut px = vec![0u8, 0, 0, 0, 255, 255, 255, 0];
        normalize_page_rgba_in_place(&mut px);
        assert_eq!(px, vec![255u8; 8]);
    }

    #[test]
    fn partial_alpha_is_composited_over_white() {
        let mut px = vec![0u8, 0, 0, 128];
        normalize_page_rgba_in_place(&mut px);
        // 128/255 of black over white ≈ 127
        assert_eq!(px[3], 255);
        assert!((px[0] as i32 - 127).abs() <= 1, "got {}", px[0]);
        assert!((px[1] as i32 - 127).abs() <= 1, "got {}", px[1]);
        assert!((px[2] as i32 - 127).abs() <= 1, "got {}", px[2]);
    }

    #[test]
    fn trailing_bytes_without_a_full_pixel_are_ignored() {
        let mut px = vec![10u8, 20, 30, 255, 7];
        normalize_page_rgba_in_place(&mut px);
        assert_eq!(px, vec![10u8, 20, 30, 255, 7]);
    }

    #[test]
    fn a_saved_shape_is_not_baked_into_the_page_background() {
        let _guard = pdfium_test_guard();
        let fixture = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/lecture.pdf"
        ))
        .expect("fixture");

        let mut f = PdfFile::open(fixture.clone()).unwrap();
        let mut doc = Document::for_pdf(1);
        let mut shape = inkwell_core::shape::fixtures().into_iter().next().expect("shape fixture");
        shape.sheet = 0;
        doc.upsert_shape(0, shape);
        f.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP).unwrap();
        let annotated = f.finish();

        let state = AppState::default();
        let sess = state.active_session();
        *state.pdfium.lock().unwrap() = Some(inkwell_pdf::init_pdfium().expect("PDFium must be available"));
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(fixture));
        let (clean_px, w1, h1) = page_bitmap_for_scale(&state, &sess, 0, 1.0).expect("clean page render");

        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(annotated));
        sess.has_own_sidecar.store(true, std::sync::atomic::Ordering::Release);
        sess.clear_page_caches();
        let (annot_px, w2, h2) = page_bitmap_for_scale(&state, &sess, 0, 1.0).expect("annotated page render");

        assert_eq!((w1, h1), (w2, h2));
        assert_eq!(
            *clean_px,
            *annot_px,
            "saved shape must be filtered from background bitmap so it does not ghost"
        );
    }

    #[test]
    fn high_zoom_tile_past_4096_renders_exact_subrect_in_rgba() {
        use pdfium_render::prelude::*;

        let _guard = pdfium_test_guard();
        let pdfium = inkwell_pdf::init_pdfium().expect("PDFium must be available");
        let mut doc = pdfium.create_new_pdf().expect("create pdf");
        let mut page = doc
            .pages_mut()
            .create_page_at_index(
                PdfPagePaperSize::Custom(PdfPoints::new(1400.0), PdfPoints::new(1400.0)),
                0,
            )
            .expect("create page");
        // Rect near top-left in screen coords (y in PDF points is from bottom: 1400 - 800..1400 - 650 = 600..750)
        let path = PdfPagePathObject::new_rect(
            &doc,
            PdfRect::new(
                PdfPoints::new(650.0),
                PdfPoints::new(600.0),
                PdfPoints::new(750.0),
                PdfPoints::new(750.0),
            ),
            None,
            None,
            Some(PdfColor::new(220, 20, 60, 255)),
        )
        .expect("rect");
        page.objects_mut().add_path_object(path).expect("add rect");
        let bytes = doc.save_to_bytes().expect("save");
        drop(page);
        drop(doc);

        let state = AppState::default();
        let sess = state.active_session();
        *state.pdfium.lock().unwrap() = Some(pdfium);
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(bytes));
        sess.page_dimensions.lock().unwrap().insert(0, (1400.0, 1400.0));

        // 250x250 pt subrect at px=2048 => base_span=512, scale=4.0, full page=5600x5600 (>4096), tile=1000x1000.
        let rgba = render_tile_blocking(&state, &sess, 0, [600.0, 600.0, 850.0, 850.0], 2048)
            .expect("high-zoom tile must render");
        assert_eq!(rgba.len(), 1000 * 1000 * 4);

        // Background corner inside tile (10, 10) must be opaque white.
        let bg = (10 * 1000 + 10) * 4;
        assert_eq!(&rgba[bg..bg + 4], &[255, 255, 255, 255]);

        // Inside drawn rect: PDF x=650..750, screen y=(1400-750)..(1400-600)=650..800 => tile-local (50..150, 50..200) * 4 = 200..600 px
        let fg = (300 * 1000 + 300) * 4;
        assert_eq!(
            &rgba[fg..fg + 4],
            &[220, 20, 60, 255],
            "subrect must align at >4096px full-page scale and keep RGBA channel order"
        );
    }

    #[test]
    fn fast_png_roundtrips_pixels_losslessly() {
        let mut rgba = vec![255u8; 4 * 4 * 4];
        rgba[0..4].copy_from_slice(&[220, 20, 60, 255]);
        rgba[12..16].copy_from_slice(&[10, 80, 180, 255]);
        let png_bytes = encode_rgba_as_fast_png(&rgba, 4, 4).expect("encode png");
        assert_eq!(&png_bytes[0..4], &[0x89, b'P', b'N', b'G']);
        let decoded = image::load_from_memory_with_format(&png_bytes, image::ImageFormat::Png)
            .expect("decode png")
            .to_rgba8();
        assert_eq!(decoded.as_raw().as_slice(), rgba.as_slice());
    }

    #[test]
    fn full_page_png_cache_populates_once_and_reuses() {
        let rgba = Arc::new(vec![240u8; 8 * 8 * 4]);
        let png_cache = Arc::new(std::sync::OnceLock::new());
        let out = TileRgbaOutput::FullPageArc {
            rgba,
            png_cache: png_cache.clone(),
        };
        assert!(png_cache.get().is_none());
        let first = out.encode_fast_png(8, 8).expect("first encode");
        assert!(png_cache.get().is_some(), "first call must populate encoded_png cache");
        let second = out.encode_fast_png(8, 8).expect("second cached encode");
        assert_eq!(first, second);
    }

    #[test]
    fn stale_epoch_render_is_skipped_immediately() {
        let state = AppState::default();
        let sess = state.active_session();
        sess.render_epoch.store(10, std::sync::atomic::Ordering::Release);
        // Should short-circuit before touching PDFium or pdf_bytes.
        let res = render_tile_rgba_opts(&state, &sess, 0, [0.0, 0.0, 595.0, 842.0], 512, 5, false)
            .expect("stale epoch returns Ok(None)");
        assert!(res.is_none());
    }

    #[test]
    fn strip_own_annotations_strips_universal_stamps_with_custom_author_via_nm() {
        let _guard = pdfium_test_guard();
        let pdfium = match inkwell_pdf::init_pdfium() {
            Ok(p) => p,
            Err(_) => return,
        };
        let base = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/lecture.pdf"
        ))
        .expect("fixture");
        let mut doc = Document::for_pdf(1);
        let mut s = inkwell_core::Stroke::new(
            0xCAFE_BABE,
            inkwell_core::ToolKind::Pen,
            [0.9, 0.1, 0.1],
            inkwell_core::Brush::default(),
        );
        s.samples.push(inkwell_core::Sample::new(60.0, 60.0, 0.8, 0.0));
        s.samples.push(inkwell_core::Sample::new(220.0, 140.0, 0.8, 12.0));
        doc.push_stroke(0, s);

        let mut pf = PdfFile::open(base).unwrap();
        pf.set_author(Some("Nabil".into()));
        pf.set_timestamp(Some(1_735_689_600));
        pf.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP).unwrap();
        let saved = pf.finish();

        let loaded = pdfium.load_pdf_from_byte_slice(&saved, None).expect("load");
        let mut page = loaded.pages().get(0).expect("page 0");
        assert!(!page.annotations().is_empty(), "native ink must exist before strip");
        strip_own_annotations(&mut page, false, false, true);
        assert_eq!(
            page.annotations().len(),
            0,
            "strip_own_annotations must strip bn_ink_ annotations even with custom /T author"
        );
    }

    #[test]
    fn strip_own_annotations_keeps_orphan_own_annots_when_sidecar_absent() {
        let _guard = pdfium_test_guard();
        let pdfium = match inkwell_pdf::init_pdfium() {
            Ok(p) => p,
            Err(_) => return,
        };
        let base = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/lecture.pdf"
        ))
        .expect("fixture");
        let mut doc = Document::for_pdf(1);
        let mut s = inkwell_core::Stroke::new(
            0xDEAD_BEEF,
            inkwell_core::ToolKind::Pen,
            [0.1, 0.2, 0.9],
            inkwell_core::Brush::default(),
        );
        s.samples.push(inkwell_core::Sample::new(60.0, 60.0, 0.8, 0.0));
        s.samples.push(inkwell_core::Sample::new(220.0, 140.0, 0.8, 12.0));
        doc.push_stroke(0, s);

        let mut pf = PdfFile::open(base).unwrap();
        pf.set_author(Some("Nabil".into()));
        pf.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP).unwrap();
        let saved = pf.finish();

        let loaded = pdfium.load_pdf_from_byte_slice(&saved, None).expect("load");
        let mut page = loaded.pages().get(0).expect("page 0");
        let before = page.annotations().len();
        assert!(before > 0);
        // When has_own_sidecar == false (e.g. merged PDF without sidecar),
        // BezierNotes must keep orphan own annotations so pages never render blank.
        strip_own_annotations(&mut page, false, false, false);
        assert_eq!(
            page.annotations().len(),
            before,
            "orphan bn_ink_ annotations must NOT be stripped when sidecar is absent"
        );
    }
}
