import { useEffect, useRef, useState } from "react";
import { validateFile } from "./fileValidation";

// In-page camera capture for CIN Recto/Verso only. Replaces the native
// <input capture="environment"> handoff, which was observed on a real
// Android phone to sometimes discard/reload the whole tab (losing all form
// state) around the native-camera open/close transition — see CLAUDE.md.
// getUserMedia keeps the whole capture flow inside this page, so there is no
// app backgrounding/foregrounding transition for the OS to interrupt.
//
// KNOWN LIMITATION: getUserMedia requires a secure context (HTTPS, or true
// "localhost") — testing from a phone against a dev server reached via a LAN
// IP (http://192.168.x.x:5173) is NOT a secure context, so the camera API
// will be entirely unavailable there. Use an HTTPS dev tunnel/cert, or test
// against the deployed HTTPS build, to exercise this on a real device.
//
// Besides the camera, this component also offers "Importer une image
// existante" (gallery/file import) as a secondary option. An imported photo
// is never accepted as-is: it always goes through an in-page crop/rotate
// editor first (drag to pan, slider to zoom, ±90° rotate buttons), so the
// final File — same as a camera capture — only ever contains the CIN,
// cropped to the card's aspect ratio. Manual <canvas> implementation
// (no new dependency), reusing the same fixed-frame/movable-image approach
// used for the live camera crop (see computeCropRect below).

type CameraCaptureProps = {
  label: string;
  arabic: string;
  value: File | null;
  onChange: (file: File | null, error: string | null) => void;
  required?: boolean;
};

const CIN_ASPECT = "aspect-[85.6/54]"; // ID-1 card ratio (85.6mm x 54mm)
const CIN_RATIO = 85.6 / 54;

// Fixed output resolution for imported/cropped photos, independent of the
// visitor's screen size, so OCR quality doesn't depend on the device the
// crop was done on. Sits comfortably inside ocr.ts's 900-2200px sweet spot.
const IMPORT_OUTPUT_WIDTH = 1400;
const IMPORT_OUTPUT_HEIGHT = Math.round(IMPORT_OUTPUT_WIDTH / CIN_RATIO);

const MIN_ZOOM = 1;
const MAX_ZOOM = 3;

// --- Scan quality feedback (brightness + blur) ---------------------------
// Advisory only: never blocks the Capturer button, and the post-capture gate
// below always offers "Continuer quand même". Thresholds are first-pass
// estimates and will likely need retuning after testing on real devices
// against real CIN photos (see CLAUDE.md TODO list).

type QualityStatus = "dark" | "blurry" | "ok";

// Analysis runs on a heavily downsampled sample (never the full-res video
// frame or capture canvas), so a tick costs a few thousand pixel ops —
// negligible even on low-end phones.
const ANALYSIS_MAX_EDGE = 160;
const LIVE_QUALITY_INTERVAL_MS = 400;
const DARK_BRIGHTNESS_THRESHOLD = 60; // mean luminance, 0-255 scale
const BLUR_VARIANCE_THRESHOLD = 40; // discrete Laplacian variance — needs real-device tuning

const QUALITY_MESSAGES: Record<QualityStatus, string> = {
  dark: "الصورة مظلمة",
  blurry: "الصورة غير واضحة، حاول مرة أخرى",
  ok: "الصورة جيدة، يمكنك التصوير الآن",
};

function computeAnalysisSize(sw: number, sh: number): { w: number; h: number } {
  const longest = Math.max(sw, sh);
  const scale = longest > ANALYSIS_MAX_EDGE ? ANALYSIS_MAX_EDGE / longest : 1;
  return { w: Math.max(1, Math.round(sw * scale)), h: Math.max(1, Math.round(sh * scale)) };
}

// Draws a region of a video/canvas source into a shared, reused scratch
// canvas at a small downsampled size, and reads back the pixels. Reusing the
// scratch canvas (caller passes the same one every tick) avoids allocating a
// new canvas per analysis pass.
function drawForAnalysis(
  scratch: HTMLCanvasElement,
  source: CanvasImageSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
): ImageData | null {
  if (sw <= 0 || sh <= 0) return null;
  const { w, h } = computeAnalysisSize(sw, sh);
  scratch.width = w;
  scratch.height = h;
  const ctx = scratch.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

// Brightness = mean luminance. Blur = variance of a discrete Laplacian
// (cheap sharpness proxy: sharp/in-focus images have high-variance edges,
// blurry ones are close to flat). Both computed in a single pass over the
// downsampled grayscale sample.
function assessImageQuality(imageData: ImageData): QualityStatus {
  const { width, height, data } = imageData;
  const gray = new Float32Array(width * height);
  let sum = 0;
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const l = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    gray[p] = l;
    sum += l;
  }
  const brightness = sum / gray.length;
  if (brightness < DARK_BRIGHTNESS_THRESHOLD) return "dark";

  if (width < 3 || height < 3) return "ok";
  let lapSum = 0;
  let lapSumSq = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const lap =
        4 * gray[idx] - gray[idx - 1] - gray[idx + 1] - gray[idx - width] - gray[idx + width];
      lapSum += lap;
      lapSumSq += lap * lap;
      count++;
    }
  }
  const mean = lapSum / count;
  const variance = lapSumSq / count - mean * mean;
  if (variance < BLUR_VARIANCE_THRESHOLD) return "blurry";
  return "ok";
}

const cinChecklist = [
  "البطاقة كاملة داخل الإطار",
  "الزوايا الأربع واضحة",
  "النص واضح ومقروء",
  "الصورة غير مشوشة",
  "بدون انعكاس قوي للضوء",
];

type ImportSource = {
  file: File;
  image: HTMLImageElement;
  url: string;
};

type Pan = { x: number; y: number };

// A captured/imported photo that failed the post-capture quality gate,
// awaiting the user's choice (Reprendre / Continuer quand même) before
// onChange is ever called.
type PendingCapture = {
  file: File;
  issue: "dark" | "blurry";
  url: string;
  source: "camera" | "import";
};

// "torch" (camera flash-as-flashlight) is a real, widely-implemented
// capability (Chrome/Edge on Android in particular) but isn't part of the
// standard lib.dom.d.ts MediaTrackCapabilities/MediaTrackConstraintSet
// types, so it needs a small local extension rather than `any`.
type TorchCapabilities = MediaTrackCapabilities & { torch?: boolean };
type TorchConstraintSet = MediaTrackConstraintSet & { torch?: boolean };

// Same story for "focusMode" (continuous/manual/single-shot autofocus
// control) — a real capability on a subset of browsers/devices (mainly
// Chrome/Edge on Android) but also missing from lib.dom.d.ts.
type FocusCapabilities = MediaTrackCapabilities & { focusMode?: string[] };
type FocusConstraintSet = MediaTrackConstraintSet & { focusMode?: string };

// A 90°/270° rotation swaps which of the image's natural dimensions lines up
// with the viewport's width/height — exact for right-angle rotations (no
// approximation needed, unlike arbitrary-angle rotation).
function isSideways(rotation: number): boolean {
  return rotation % 180 !== 0;
}

// The scale at which the (possibly rotated) image's bounding box just covers
// the viewport — same idea as CSS object-fit:cover, but computed against the
// post-rotation bounding box instead of the image's own natural box.
function getCoverScale(iw: number, ih: number, vw: number, vh: number, rotation: number): number {
  const sideways = isSideways(rotation);
  const effW = sideways ? ih : iw;
  const effH = sideways ? iw : ih;
  if (effW === 0 || effH === 0) return 1;
  return Math.max(vw / effW, vh / effH);
}

// Keeps the pan offset within the range that still leaves the (rotated,
// scaled) image fully covering the viewport — i.e. no blank canvas edges in
// the exported crop.
function clampPan(
  pan: Pan,
  iw: number,
  ih: number,
  vw: number,
  vh: number,
  rotation: number,
  zoom: number,
): Pan {
  const scale = getCoverScale(iw, ih, vw, vh, rotation) * zoom;
  const sideways = isSideways(rotation);
  const screenW = (sideways ? ih : iw) * scale;
  const screenH = (sideways ? iw : ih) * scale;
  const maxX = Math.max(0, (screenW - vw) / 2);
  const maxY = Math.max(0, (screenH - vh) / 2);
  return {
    x: Math.min(Math.max(pan.x, -maxX), maxX),
    y: Math.min(Math.max(pan.y, -maxY), maxY),
  };
}

export function CameraCapture({ label, arabic, value, onChange, required }: CameraCaptureProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const editorViewportRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startY: number; startPan: Pan } | null>(null);
  const analysisCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [focusSupported, setFocusSupported] = useState(false);
  const [liveQuality, setLiveQuality] = useState<QualityStatus | null>(null);
  const [pendingCapture, setPendingCapture] = useState<PendingCapture | null>(null);

  const getAnalysisCanvas = (): HTMLCanvasElement => {
    if (!analysisCanvasRef.current) analysisCanvasRef.current = document.createElement("canvas");
    return analysisCanvasRef.current;
  };

  const [importSource, setImportSource] = useState<ImportSource | null>(null);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number } | null>(null);
  const [rotation, setRotation] = useState(0);
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [pan, setPan] = useState<Pan>({ x: 0, y: 0 });

  useEffect(() => {
    if (!value || !value.type.startsWith("image/")) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(value);
    setPreviewUrl(url);
    console.debug("[Wafacash Camera] preview set", label);
    return () => URL.revokeObjectURL(url);
  }, [value, label]);

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setCameraOpen(false);
    setTorchSupported(false);
    setTorchOn(false);
    setFocusSupported(false);
  };

  // Stop the camera on unmount so a left-open stream doesn't keep the
  // phone's camera light on or drain the battery in the background.
  useEffect(() => stopCamera, []);

  useEffect(() => {
    if (cameraOpen && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
    }
  }, [cameraOpen]);

  // Live scan-quality guidance: throttled (not per-frame) so it stays cheap
  // on low-end phones, sampling only the guide-frame region (same region
  // `capture()` below actually crops to) downsampled to ANALYSIS_MAX_EDGE.
  // Purely advisory — never disables the Capturer button.
  useEffect(() => {
    if (!cameraOpen) {
      setLiveQuality(null);
      return;
    }
    const tick = () => {
      const video = videoRef.current;
      if (!video || video.videoWidth === 0) return;
      const crop = frameRef.current ? computeCropRect(video, frameRef.current) : null;
      const sx = crop?.sx ?? 0;
      const sy = crop?.sy ?? 0;
      const sw = crop?.sw ?? video.videoWidth;
      const sh = crop?.sh ?? video.videoHeight;
      const imageData = drawForAnalysis(getAnalysisCanvas(), video, sx, sy, sw, sh);
      if (imageData) setLiveQuality(assessImageQuality(imageData));
    };
    tick();
    const id = window.setInterval(tick, LIVE_QUALITY_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [cameraOpen]);

  // Releases a pending capture's object URL if the component unmounts while
  // the Reprendre/Continuer quand même gate is still showing.
  useEffect(() => {
    return () => {
      if (pendingCapture) URL.revokeObjectURL(pendingCapture.url);
    };
  }, [pendingCapture]);

  // Releases the imported photo's object URL whenever it's replaced or the
  // editor closes (importSource becomes null) — cleanup runs with the
  // *previous* value, the standard React pattern for per-value teardown.
  useEffect(() => {
    return () => {
      if (importSource) URL.revokeObjectURL(importSource.url);
    };
  }, [importSource]);

  // Measures the editor viewport once it's mounted (and on resize while
  // open) — needed to convert the image's natural pixel size into on-screen
  // CSS pixels for the cover/zoom/pan math above.
  useEffect(() => {
    if (!importSource) {
      setViewportSize(null);
      return;
    }
    const measure = () => {
      const rect = editorViewportRef.current?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        setViewportSize({ w: rect.width, h: rect.height });
      }
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [importSource]);

  // Re-clamp whenever rotation/zoom change (a rotation can shrink the
  // covering scale, which can put a previously-valid pan out of range).
  useEffect(() => {
    if (!importSource || !viewportSize) return;
    setPan((p) =>
      clampPan(
        p,
        importSource.image.naturalWidth,
        importSource.image.naturalHeight,
        viewportSize.w,
        viewportSize.h,
        rotation,
        zoom,
      ),
    );
  }, [rotation, zoom, viewportSize, importSource]);

  const openCamera = async () => {
    setCameraError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError(
        "الكاميرا غير متوفرة على هذا الجهاز/المتصفح. يرجى استخدام استيراد الملف أدناه.",
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
      streamRef.current = stream;
      setCameraOpen(true);
      console.debug("[Wafacash Camera] opened", label);

      // Torch is only exposed on a subset of browsers/devices (mainly
      // Chrome/Edge on Android with a rear camera that has a physical LED).
      // getCapabilities/torch aren't guaranteed to exist at all, so this is
      // feature-detected defensively and never blocks the camera itself.
      const track = stream.getVideoTracks()[0];
      let supportsTorch = false;
      try {
        const capabilities = track?.getCapabilities?.() as TorchCapabilities | undefined;
        supportsTorch = capabilities?.torch === true;
      } catch (err) {
        console.debug("[Wafacash Camera] torch capability check failed", label, err);
      }
      setTorchSupported(supportsTorch);
      setTorchOn(false);

      // Same feature-detection approach as torch above: only a subset of
      // browsers/devices expose focusMode at all, and applyConstraints can
      // still reject even when the capability is reported — none of this
      // should ever block the camera from opening/working normally.
      let supportsFocus = false;
      try {
        const capabilities = track?.getCapabilities?.() as FocusCapabilities | undefined;
        const focusModes = capabilities?.focusMode;
        supportsFocus = Array.isArray(focusModes) && focusModes.includes("continuous");
        if (supportsFocus) {
          try {
            await track.applyConstraints({
              advanced: [{ focusMode: "continuous" } as FocusConstraintSet],
            });
          } catch (err) {
            console.debug("[Wafacash Camera] initial continuous focus failed", label, err);
          }
        }
      } catch (err) {
        console.debug("[Wafacash Camera] focus capability check failed", label, err);
      }
      setFocusSupported(supportsFocus);
    } catch (err) {
      console.debug("[Wafacash Camera] getUserMedia failed", label, err);
      setCameraError(
        "تعذر الوصول إلى الكاميرا (تم رفض الإذن أو غير متوفر). يرجى استخدام استيراد الملف أدناه.",
      );
    }
  };

  const cancelCamera = () => {
    stopCamera();
  };

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as TorchConstraintSet] });
      setTorchOn(next);
    } catch (err) {
      // Some devices report torch:true in capabilities but still reject
      // applyConstraints — leave the toggle available (harmless retry) and
      // just don't flip the on/off state or crash the camera flow.
      console.debug("[Wafacash Camera] torch toggle failed", label, err);
    }
  };

  // There's no standard "focus once now" trigger in the Web API — re-applying
  // the same "continuous" constraint is what nudges some implementations
  // (mainly Chrome/Edge on Android) into re-evaluating focus immediately
  // instead of waiting for the next natural scene change. Best-effort only:
  // if it's unsupported or rejected, the camera just keeps working as before.
  const refocus = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      const capabilities = track.getCapabilities?.() as FocusCapabilities | undefined;
      const focusModes = capabilities?.focusMode;
      if (Array.isArray(focusModes) && focusModes.includes("continuous")) {
        await track.applyConstraints({
          advanced: [{ focusMode: "continuous" } as FocusConstraintSet],
        });
      }
    } catch (err) {
      console.debug("[Wafacash Camera] refocus failed", label, err);
    }
  };

  // Crops the capture to the guide-frame rectangle instead of the whole
  // video frame, so OCR (which only runs on Step 2, see ocr.ts) isn't
  // confused by background/table/hands outside the CIN card.
  //
  // video.videoWidth/videoHeight is the camera's native source resolution;
  // video.getBoundingClientRect() is the *displayed* box, which the video
  // fills via CSS object-cover (crops to cover, preserving aspect ratio).
  // A naive linear scale (videoWidth / displayedWidth) ignores that
  // object-cover crop and picks the wrong region whenever the native and
  // displayed aspect ratios differ, so we first solve for how much of the
  // scaled native video is hidden off-box (offsetX/offsetY) and only then
  // map the on-screen frame rectangle back into native source pixels.
  const computeCropRect = (video: HTMLVideoElement, frame: HTMLDivElement) => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const videoRect = video.getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    if (videoRect.width === 0 || videoRect.height === 0) return null;

    const coverScale = Math.max(videoRect.width / vw, videoRect.height / vh);
    const offsetX = (vw * coverScale - videoRect.width) / 2;
    const offsetY = (vh * coverScale - videoRect.height) / 2;

    const fx = frameRect.left - videoRect.left;
    const fy = frameRect.top - videoRect.top;

    let sx = (fx + offsetX) / coverScale;
    let sy = (fy + offsetY) / coverScale;
    let sw = frameRect.width / coverScale;
    let sh = frameRect.height / coverScale;

    // Clamp to the native frame bounds in case of sub-pixel overflow.
    sx = Math.min(Math.max(sx, 0), vw);
    sy = Math.min(Math.max(sy, 0), vh);
    sw = Math.min(sw, vw - sx);
    sh = Math.min(sh, vh - sy);
    if (sw <= 0 || sh <= 0) return null;

    return { sx, sy, sw, sh };
  };

  const capture = () => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return;

    const crop = frameRef.current ? computeCropRect(video, frameRef.current) : null;
    const sx = crop?.sx ?? 0;
    const sy = crop?.sy ?? 0;
    const sw = crop?.sw ?? video.videoWidth;
    const sh = crop?.sh ?? video.videoHeight;

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(sw);
    canvas.height = Math.round(sh);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      onChange(null, "حدث خطأ أثناء التقاط الصورة.");
      return;
    }
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

    canvas.toBlob(
      (blob) => {
        stopCamera();
        if (!blob) {
          onChange(null, "حدث خطأ أثناء التقاط الصورة.");
          return;
        }
        const safeName = label.toLowerCase().replace(/[^a-z0-9]+/g, "-");
        const file = new File([blob], `${safeName}-${Date.now()}.jpg`, { type: "image/jpeg" });
        const msg = validateFile(file);
        if (msg) {
          onChange(null, msg);
          return;
        }

        // Post-capture safety net: re-check the final cropped image (motion
        // blur right at the shutter, a shadow that fell across the card,
        // etc. can slip past the throttled live check above). Advisory
        // only — the user can always accept it anyway.
        const imageData = drawForAnalysis(
          getAnalysisCanvas(),
          canvas,
          0,
          0,
          canvas.width,
          canvas.height,
        );
        const quality = imageData ? assessImageQuality(imageData) : "ok";
        if (quality !== "ok") {
          const url = URL.createObjectURL(file);
          setPendingCapture({ file, issue: quality, url, source: "camera" });
          return;
        }

        console.debug("[Wafacash Camera] captured", label, file.size);
        onChange(file, null);
      },
      "image/jpeg",
      0.92,
    );
  };

  const retake = () => {
    onChange(null, null);
    openCamera();
  };

  const rejectPendingCapture = () => {
    const pending = pendingCapture;
    setPendingCapture(null);
    if (pending) URL.revokeObjectURL(pending.url);
    if (pending?.source === "camera") openCamera();
  };

  const acceptPendingCapture = () => {
    const pending = pendingCapture;
    if (!pending) return;
    setPendingCapture(null);
    onChange(pending.file, null);
    URL.revokeObjectURL(pending.url);
  };

  const handleImportFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    e.target.value = ""; // allow re-selecting the same file later
    if (!file) return;

    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      setRotation(0);
      setZoom(MIN_ZOOM);
      setPan({ x: 0, y: 0 });
      setImportSource({ file, image: img, url });
      console.debug("[Wafacash Camera] import selected", label, file.name);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      onChange(null, "تعذر تحميل الصورة المحددة.");
    };
    img.src = url;
  };

  const cancelImport = () => {
    setImportSource(null);
  };

  const rotateLeft = () => setRotation((r) => (r + 270) % 360);
  const rotateRight = () => setRotation((r) => (r + 90) % 360);

  const onEditorPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startY: e.clientY, startPan: pan };
  };

  const onEditorPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || !importSource || !viewportSize) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    setPan(
      clampPan(
        { x: drag.startPan.x + dx, y: drag.startPan.y + dy },
        importSource.image.naturalWidth,
        importSource.image.naturalHeight,
        viewportSize.w,
        viewportSize.h,
        rotation,
        zoom,
      ),
    );
  };

  const onEditorPointerUp = () => {
    dragRef.current = null;
  };

  const confirmImport = () => {
    const source = importSource;
    const viewport = editorViewportRef.current;
    if (!source || !viewport) return;
    const rect = viewport.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      onChange(null, "حدث خطأ أثناء القص.");
      return;
    }

    const { image } = source;
    const iw = image.naturalWidth;
    const ih = image.naturalHeight;
    const scale = getCoverScale(iw, ih, rect.width, rect.height, rotation) * zoom;
    const outputScale = IMPORT_OUTPUT_WIDTH / rect.width;

    const canvas = document.createElement("canvas");
    canvas.width = IMPORT_OUTPUT_WIDTH;
    canvas.height = IMPORT_OUTPUT_HEIGHT;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      onChange(null, "حدث خطأ أثناء القص.");
      return;
    }

    // Replays the same composition as the on-screen CSS transform (pan,
    // then rotate around the viewport's own center), scaled up from CSS
    // px to the fixed output resolution.
    ctx.save();
    ctx.translate(canvas.width / 2 + pan.x * outputScale, canvas.height / 2 + pan.y * outputScale);
    ctx.rotate((rotation * Math.PI) / 180);
    const drawW = iw * scale * outputScale;
    const drawH = ih * scale * outputScale;
    ctx.drawImage(image, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();

    // Computed on the finished crop canvas before encoding, since imports
    // have no live preview loop to catch quality issues earlier.
    const imageData = drawForAnalysis(
      getAnalysisCanvas(),
      canvas,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    const quality = imageData ? assessImageQuality(imageData) : "ok";

    canvas.toBlob(
      (blob) => {
        if (!blob) {
          onChange(null, "حدث خطأ أثناء القص.");
          setImportSource(null);
          return;
        }
        const safeName = label.toLowerCase().replace(/[^a-z0-9]+/g, "-");
        const file = new File([blob], `${safeName}-import-cropped-${Date.now()}.jpg`, {
          type: "image/jpeg",
        });
        const msg = validateFile(file);
        if (msg) {
          onChange(null, msg);
          setImportSource(null);
          return;
        }
        if (quality !== "ok") {
          const url = URL.createObjectURL(file);
          setPendingCapture({ file, issue: quality, url, source: "import" });
          setImportSource(null);
          return;
        }
        console.debug("[Wafacash Camera] import cropped", label, file.size);
        onChange(file, null);
        setImportSource(null);
      },
      "image/jpeg",
      0.92,
    );
  };

  const cornerCls = "absolute h-5 w-5 border-[#2F9E32]";
  const btnCls =
    "rounded-lg border-2 border-dashed border-[#2F9E32] bg-[#B7F000]/10 px-4 py-2 text-sm font-medium text-[#00562B] transition hover:bg-[#B7F000]/25";
  const secondaryBtnCls =
    "rounded-lg border border-[#C8D0C4] px-3 py-1.5 text-xs font-medium text-[#003C18] transition hover:bg-[#C8D0C4]/30";

  const editing = !!importSource;
  const iw = importSource?.image.naturalWidth ?? 0;
  const ih = importSource?.image.naturalHeight ?? 0;
  const editorScale = viewportSize
    ? getCoverScale(iw, ih, viewportSize.w, viewportSize.h, rotation) * zoom
    : 1;
  const editorDrawW = iw * editorScale;
  const editorDrawH = ih * editorScale;

  return (
    <div className="space-y-2">
      <label className="flex flex-col gap-0.5 text-sm font-medium text-[#003C18]">
        <span>
          {label} {required && <span className="text-[#2F9E32]">*</span>}
        </span>
        <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">
          {arabic}
        </span>
      </label>

      <div
        className={`relative mx-auto w-full max-w-xs overflow-hidden rounded-xl bg-black/5 ring-1 ring-[#C8D0C4] ${CIN_ASPECT}`}
      >
        {pendingCapture ? (
          <img
            src={pendingCapture.url}
            alt={`صورة ملتقطة — ${label}`}
            className="h-full w-full object-cover"
          />
        ) : cameraOpen ? (
          <video ref={videoRef} autoPlay playsInline muted className="h-full w-full object-cover" />
        ) : editing ? (
          <div
            ref={editorViewportRef}
            className="relative h-full w-full touch-none"
            onPointerDown={onEditorPointerDown}
            onPointerMove={onEditorPointerMove}
            onPointerUp={onEditorPointerUp}
            onPointerCancel={onEditorPointerUp}
          >
            {importSource && viewportSize && (
              <img
                src={importSource.url}
                alt="صورة مستوردة للقص"
                draggable={false}
                className="absolute"
                style={{
                  left: "50%",
                  top: "50%",
                  width: `${editorDrawW}px`,
                  height: `${editorDrawH}px`,
                  // Tailwind Preflight resets img to `max-width: 100%` —
                  // without overriding it here, the browser clamps the
                  // rendered width to the viewport's width once zoom makes
                  // editorDrawW exceed it, while height stays uncapped: a
                  // non-uniform squish that gets worse the more you zoom in.
                  // The explicit height above already beats Preflight's
                  // `height: auto` (inline styles win on the same property
                  // regardless of selector specificity), but max-width is a
                  // separate property and needs its own override.
                  maxWidth: "none",
                  maxHeight: "none",
                  marginLeft: `${-editorDrawW / 2}px`,
                  marginTop: `${-editorDrawH / 2}px`,
                  transform: `translate(${pan.x}px, ${pan.y}px) rotate(${rotation}deg)`,
                }}
              />
            )}
          </div>
        ) : previewUrl ? (
          <img src={previewUrl} alt={`معاينة — ${label}`} className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full items-center justify-center p-3 text-center">
            <p className="text-xs text-[#00562B]/70">ضع البطاقة الوطنية كاملة داخل هذا الإطار</p>
          </div>
        )}

        {cameraOpen && (
          // Guide frame: inset from the video box so the capture can be
          // cropped to exactly this rectangle (see computeCropRect above).
          <div ref={frameRef} className="pointer-events-none absolute inset-[6%]">
            <div className={`${cornerCls} left-0 top-0 rounded-tl-md border-l-4 border-t-4`} />
            <div className={`${cornerCls} right-0 top-0 rounded-tr-md border-r-4 border-t-4`} />
            <div className={`${cornerCls} bottom-0 left-0 rounded-bl-md border-b-4 border-l-4`} />
            <div className={`${cornerCls} bottom-0 right-0 rounded-br-md border-b-4 border-r-4`} />
          </div>
        )}
        {editing && (
          // In the import editor the whole viewport (not an inset region)
          // is the crop, so the guide corners sit flush with the edges.
          <div className="pointer-events-none absolute inset-0">
            <div className={`${cornerCls} left-0 top-0 rounded-tl-md border-l-4 border-t-4`} />
            <div className={`${cornerCls} right-0 top-0 rounded-tr-md border-r-4 border-t-4`} />
            <div className={`${cornerCls} bottom-0 left-0 rounded-bl-md border-b-4 border-l-4`} />
            <div className={`${cornerCls} bottom-0 right-0 rounded-br-md border-b-4 border-r-4`} />
          </div>
        )}
      </div>

      {cameraOpen && liveQuality && (
        <p
          className={`text-xs font-medium ${
            liveQuality === "ok" ? "text-[#2F9E32]" : "text-amber-600"
          }`}
        >
          {QUALITY_MESSAGES[liveQuality]}
        </p>
      )}
      {cameraOpen && (
        <p className="text-xs text-[#00562B]/70">
          ضع البطاقة الوطنية بدقة داخل الإطار. سيتم تحليل هذه المنطقة فقط.
        </p>
      )}
      {!cameraOpen && !editing && !pendingCapture && (
        <p className="text-xs text-[#00562B]/70">
          إذا قمت باستيراد صورة موجودة، قم بتعديلها حتى تكون البطاقة داخل الإطار بوضوح.
        </p>
      )}

      {pendingCapture ? (
        <div className="space-y-2">
          <p className="text-xs font-medium text-amber-700">
            {pendingCapture.issue === "dark"
              ? "تبدو هذه الصورة مظلمة. هل تريد إعادة التصوير للحصول على جودة أفضل؟"
              : "تبدو هذه الصورة غير واضحة. هل تريد إعادة التصوير للحصول على جودة أفضل؟"}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={rejectPendingCapture} className={secondaryBtnCls}>
              إعادة التصوير
            </button>
            <button type="button" onClick={acceptPendingCapture} className={btnCls}>
              المتابعة رغم ذلك
            </button>
          </div>
        </div>
      ) : editing ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-xs text-[#003C18]/70" htmlFor={`${label}-zoom`}>
              تكبير
            </label>
            <input
              id={`${label}-zoom`}
              type="range"
              min={MIN_ZOOM}
              max={MAX_ZOOM}
              step={0.05}
              value={zoom}
              onChange={(e) => setZoom(Number(e.target.value))}
              className="w-32"
            />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={rotateLeft} className={secondaryBtnCls}>
              تدوير لليسار
            </button>
            <button type="button" onClick={rotateRight} className={secondaryBtnCls}>
              تدوير لليمين
            </button>
            <button type="button" onClick={cancelImport} className={secondaryBtnCls}>
              إلغاء
            </button>
            <button type="button" onClick={confirmImport} className={btnCls}>
              تأكيد
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          {cameraOpen ? (
            <>
              <button type="button" onClick={capture} className={btnCls}>
                التقاط الصورة
              </button>
              {torchSupported && (
                <button type="button" onClick={toggleTorch} className={secondaryBtnCls}>
                  {torchOn ? "إيقاف الفلاش" : "تشغيل الفلاش"}
                </button>
              )}
              {focusSupported && (
                <button type="button" onClick={refocus} className={secondaryBtnCls}>
                  إعادة التركيز
                </button>
              )}
              <button type="button" onClick={cancelCamera} className={secondaryBtnCls}>
                إلغاء
              </button>
            </>
          ) : value ? (
            <button type="button" onClick={retake} className={secondaryBtnCls}>
              إعادة التصوير
            </button>
          ) : (
            <button type="button" onClick={openCamera} className={btnCls}>
              فتح الكاميرا
            </button>
          )}
          {!cameraOpen && (
            <>
              <span className="truncate text-xs text-[#003C18]/70">
                {value ? value.name : "لم يتم التقاط أي صورة"}
              </span>
              <button
                type="button"
                onClick={() => importInputRef.current?.click()}
                className="text-xs font-medium text-[#00562B] underline transition hover:text-[#2F9E32]"
              >
                استيراد صورة موجودة
              </button>
            </>
          )}
        </div>
      )}

      <input
        ref={importInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleImportFileSelected}
      />

      {cameraError && <p className="text-xs text-red-600">{cameraError}</p>}

      <ul className="space-y-0.5 text-xs text-[#00562B]/80">
        {cinChecklist.map((item) => (
          <li key={item}>✓ {item}</li>
        ))}
      </ul>
    </div>
  );
}
