'use client';
// OMRScanTool.jsx
//
// Mobile-first scan flow for exam day: pick a quiz that was already
// prepared on a computer (OMRPrepareTool, at /omr/prepare), then either
// pick the student whose sheet is about to be photographed before
// scanning (the default flow — a saved result is always tied to a known
// student row, matching how lib/omr-db.js's omr_scan_results.student_id
// is modeled), or, in "rapid" mode, skip that pick and let each capture
// match itself to a student afterward via the ID bubbles the sheet already
// encodes (matchStudentByDecodedId), for scanning a whole stack of sheets
// back-to-back without stopping to tap a name each time.
//
// All OMR image-processing logic lives in ../lib/omr-core.js.

import { useState, useRef, useCallback, useEffect } from 'react';
import Swal from 'sweetalert2';
import {
  TOP_BOTTOM_PAGE_W, TOP_BOTTOM_PAGE_H, HALF_LANDSCAPE_PAGE_W, HALF_LANDSCAPE_PAGE_H,
  findFiducialsWithOrientation, findFiducials, toGray, assessImageQuality, assessCornerGeometry, readBubbles, drawGradedOverlay, choiceLetters,
  buildLayout, markerCenters, markerSizeRatio, MIN_SCAN_ALIGNMENT, releaseCanvas,
} from '../lib/omr-core';
import { supabase } from '../lib/supabaseClient';
import { getQuizWithAnswerKey, listMyQuizzes, saveScanResult, listScanResultsForQuiz, deleteScanResult, uploadScanPhoto, getScanPhotoUrl } from '../lib/omr-db';
import { getConfigValues } from '../lib/config-db';
import { useAuth } from '../lib/AuthContext';
import { formatStudentName } from '../lib/student-name';
import { formatGradeRoom, formatThaiDateTime } from '../lib/format';
import { groupByTerm, subjectWithClass, termLabel } from '../lib/subject-term';
import TermSection from './TermSection';
import { excludeInactiveStudents } from '../lib/exam-db';

// Every quiz remembers the paper format it was printed with (omr_quizzes.paper_layout,
// .cols — see omr-db.js/getQuizWithAnswerKey), so scanning warps/reads against the
// exact page dimensions and column count that sheet actually used, rather than
// assuming one global format. 'topBottom' quizzes predate the 'halfLandscape'
// format (the only one OMRPrepareTool offers now) and still need to keep scanning
// correctly, hence branching on the saved value instead of hardcoding it here.
// layoutVersion (omr_quizzes.layout_version) likewise pins where the
// markers and bubbles were printed — see omr-core's OMR_LAYOUT_VERSIONS.
function pageOptsForQuiz(quiz) {
  const layoutVersion = quiz.layoutVersion || 1;
  if (quiz.paperLayout === 'halfLandscape') {
    return { pageW: HALF_LANDSCAPE_PAGE_W, pageH: HALF_LANDSCAPE_PAGE_H, layoutStyle: 'halfLandscape', cols: quiz.cols || undefined, layoutVersion };
  }
  return { pageW: TOP_BOTTOM_PAGE_W, pageH: TOP_BOTTOM_PAGE_H, layoutStyle: 'topBottom', cols: undefined, layoutVersion };
}

// Aspect (height/width) of the quad formed by the 4 marker centres, which
// is what the live preview actually measures — not the page's own aspect,
// since markers sit inset from the edge (more so from layout version 2).
function markerQuadAspect(quiz) {
  const { pageW, pageH, layoutStyle, cols, layoutVersion } = pageOptsForQuiz(quiz);
  const { margin } = buildLayout(quiz.numQuestions, quiz.numChoices, quiz.idDigits, pageW, pageH, layoutStyle, cols, layoutVersion);
  const [tl, tr, bl] = markerCenters(pageW, pageH, margin);
  return (bl.y - tl.y) / (tr.x - tl.x);
}

// Expected marker size relative to the marker spacing, for findFiducials.
function quizMarkerSizeRatio(quiz) {
  const { pageW, pageH, layoutStyle, cols, layoutVersion } = pageOptsForQuiz(quiz);
  const { margin } = buildLayout(quiz.numQuestions, quiz.numChoices, quiz.idDigits, pageW, pageH, layoutStyle, cols, layoutVersion);
  return markerSizeRatio(pageW, pageH, margin);
}

// Live corner-detection overlay (camera preview, before capture) — a cheap
// per-tick pass with findFiducials() alone, never the expensive
// findFiducialsWithOrientation() the real scan uses (that tries all 4
// rotations and fully decodes each one just to score it — far too slow to
// run several times a second). This is only ever a visual "getting warmer"
// aid plus an auto-capture trigger; the actual capture still goes through
// the same full/accurate runScan() pipeline as a manual "ถ่ายภาพ" tap, so a
// live-preview false positive or miss here can never produce a wrongly
// graded result — at worst it fails to auto-fire and the teacher taps the
// button themselves.
const LIVE_DETECT_INTERVAL_MS = 350;
const LIVE_DETECT_MAX_DIM = 480; // downscale target (longest side) for the analysis frame
const LIVE_DETECT_STABLE_TICKS = 3; // consecutive all-4-found ticks required before auto-capturing
const LIVE_DETECT_ASPECT_TOLERANCE = 0.35; // matches findFiducialsWithOrientation's own check

// Downscale target for the one-off blur/glare check run on an actual capture
// (as opposed to every live-preview tick) — a bit larger than the live-detect
// frame since this only runs once per capture, not several times a second.
const QUALITY_CHECK_MAX_DIM = 640;

// Longest side a photo is scaled down to before scanning (camera captures
// and uploads alike). Plenty for reading bubbles — the sheet itself is
// warped onto an ~600x850 page — while keeping each scan's scratch
// canvases a few MB instead of tens: phones cap total canvas memory, and a
// full 12MP upload or 1080p frame per scan used to exhaust it after a
// stretch of scanning (scans then failed until the page was reloaded).
const SCAN_MAX_DIM = 1600;

// Admin-toggleable scanning features (public.config, set at Settings →
// ตั้งค่าระบบ). Each defaults to enabled — a missing/unset config row means
// "never explicitly turned off" — matching how DEFAULT_FEATURE_FLAGS below
// is used before the config fetch resolves, so there's no on/off flicker
// while it loads.
const FEATURE_FLAG_CONFIG_KEYS = {
  liveDetect: 'omr_live_detect_enabled',
  qualityWarning: 'omr_quality_warning_enabled',
  liveQualityHint: 'omr_live_quality_hint_enabled',
  subpixelRefine: 'omr_subpixel_refine_enabled',
  tiltGuide: 'omr_tilt_guide_enabled',
};
const DEFAULT_FEATURE_FLAGS = { liveDetect: true, qualityWarning: true, liveQualityHint: true, subpixelRefine: true, tiltGuide: true };

// Phone tilt from the device-orientation sensor (tiltGuide flag). Photos
// taken with the phone held at an angle to the sheet come out
// perspective-skewed, which is what the corner/rotation checks otherwise
// only catch after the fact — the sensor lets the live preview say so
// before the shutter fires. It only knows the PHONE's tilt, not the
// paper's, so it assumes the sheet lies flat on a desk; the image-based
// checks stay the real safety net.
const TILT_MAX_DEG = 15;
const TILT_LEVEL_RANGE_DEG = 30; // tilt at which the level bubble reaches the ring's edge

// Angle between the phone's screen normal and vertical: 0 when lying flat
// (camera pointing straight down), 90 when held upright.
function tiltFromOrientation({ beta, gamma }) {
  const r = Math.PI / 180;
  const c = Math.cos(beta * r) * Math.cos(gamma * r);
  return Math.acos(Math.max(-1, Math.min(1, Math.abs(c)))) / r;
}

// Best-effort blur/glare check on a just-captured photo, downscaled first so
// this stays cheap. Never throws — a captured photo that somehow can't be
// downscaled/read here should still go through the real scan untouched;
// this check is advisory only, never a gate on scanning.
function computeCaptureQuality(srcCanvas) {
  try {
    const scale = Math.min(1, QUALITY_CHECK_MAX_DIM / Math.max(srcCanvas.width, srcCanvas.height));
    const w = Math.max(1, Math.round(srcCanvas.width * scale));
    const h = Math.max(1, Math.round(srcCanvas.height * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(srcCanvas, 0, 0, w, h);
    const gray = toGray(ctx.getImageData(0, 0, w, h));
    releaseCanvas(c);
    return assessImageQuality(gray, w, h);
  } catch {
    return null;
  }
}

// "Rapid" scan mode skips picking a student up front and instead matches
// the decoded ID (from the bubbled student-ID grid, already read by every
// scan regardless of mode) against the class roster by student_code — the
// same right-aligned/zero-padded digit convention OMRPrepareTool uses when
// pre-bubbling a batch sheet's ID grid. Returns null on an ambiguous
// decode ('?' in any digit) or no matching student, so callers can fall
// back to the manual picker.
function matchStudentByDecodedId(students, decodedId, idDigits) {
  if (!decodedId || decodedId.includes('?')) return null;
  return students.find(s => {
    const code = (s.student_code || '').replace(/\D/g, '');
    return code.padStart(idDigits, '0').slice(-idDigits) === decodedId;
  }) || null;
}

const card = 'bg-white border border-gray-200 rounded-xl p-4 sm:p-5 mb-4';
const btn = 'bg-gradient-to-r from-indigo-600 to-blue-500 text-white px-4 py-3 rounded-lg font-bold text-sm hover:opacity-90 transition disabled:opacity-50 disabled:cursor-not-allowed';
const btnSecondary = 'bg-gray-100 text-gray-900 px-4 py-3 rounded-lg font-bold text-sm hover:bg-gray-200 transition disabled:opacity-50 disabled:cursor-not-allowed';
const btnTiny = 'bg-gray-100 text-gray-900 px-2 py-1 rounded-md text-[11px] font-semibold hover:bg-gray-200';
const pill = 'inline-block px-2 py-0.5 rounded-full text-xs font-bold';
const pillOk = pill + ' bg-green-50 text-green-700';
const pillBad = pill + ' bg-red-50 text-red-600';
const pillWarn = pill + ' bg-amber-50 text-amber-700';
const QUALITY_WARNING_LABELS = {
  blur: 'ภาพอาจเบลอเล็กน้อย — ถ้าคะแนนดูผิดปกติ ลองถ่ายใหม่ให้ถือกล้องนิ่งขึ้น',
  glare: 'ภาพอาจสว่างเกินไป (แสงแฟลช/สะท้อน) — ถ้าคะแนนดูผิดปกติ ลองถ่ายใหม่ในที่แสงสม่ำเสมอขึ้น',
  skew: 'กระดาษอาจเอียงหรือไม่แบนราบมากไป — ถ้าคะแนนดูผิดปกติ ลองถ่ายใหม่ให้กระดาษแบนราบและกล้องตั้งฉากกับกระดาษมากขึ้น',
  corner: 'จุดมุมกระดาษ 1 มุมเสียหาย/ถูกเย็บ/ยับ ระบบคำนวณตำแหน่งมุมนั้นแทนให้ — กรุณาตรวจคะแนนและรหัสนักเรียนอีกครั้ง',
};
const imgwrap = 'border border-gray-200 rounded-lg overflow-hidden max-w-full [&_img]:block [&_img]:w-full';
const stat = 'text-center p-3 rounded-lg bg-gray-50';
const statN = 'text-xl font-extrabold';
const statL = 'text-[11px] text-gray-500';
const chip = 'px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors';
const chipActive = 'bg-indigo-600 border-indigo-600 text-white';
const chipInactive = 'bg-white border-gray-300 text-gray-600 hover:border-indigo-300';

// Bubble level drawn on the viewfinder: the dot floats toward the raised
// side like a real spirit level, so the teacher centres it by lowering that
// side. The inner ring marks TILT_MAX_DEG — inside it, auto-capture may fire.
function TiltLevel({ tilt }) {
  let x = -tilt.gamma / TILT_LEVEL_RANGE_DEG;
  let y = -tilt.beta / TILT_LEVEL_RANGE_DEG;
  const len = Math.hypot(x, y);
  if (len > 1) { x /= len; y /= len; }
  const ok = tilt.tilt <= TILT_MAX_DEG;
  const innerPct = (TILT_MAX_DEG / TILT_LEVEL_RANGE_DEG) * 100;
  return (
    <div className="absolute bottom-2 right-2 flex flex-col items-center gap-0.5 pointer-events-none">
      <div className="relative h-14 w-14 rounded-full border-2 border-white/80 bg-black/40">
        <div
          className={'absolute rounded-full border ' + (ok ? 'border-green-300' : 'border-white/50')}
          style={{ width: innerPct + '%', height: innerPct + '%', left: (100 - innerPct) / 2 + '%', top: (100 - innerPct) / 2 + '%' }}
        />
        <div
          className={'absolute h-3 w-3 rounded-full -translate-x-1/2 -translate-y-1/2 ' + (ok ? 'bg-green-400' : 'bg-amber-400')}
          style={{ left: 50 + x * 42 + '%', top: 50 + y * 42 + '%' }}
        />
      </div>
      <div className={'text-[10px] font-bold px-1.5 rounded ' + (ok ? 'bg-green-600 text-white' : 'bg-black/60 text-white')}>
        {Math.round(tilt.tilt)}°
      </div>
    </div>
  );
}

export default function OMRScanTool() {
  const { session, saveScanPhotos, setSaveScanPhotos } = useAuth();
  const [quizzes, setQuizzes] = useState([]);
  const [loadingQuizzes, setLoadingQuizzes] = useState(true);
  const [quizFilter, setQuizFilter] = useState('');
  const [gradeFilter, setGradeFilter] = useState(''); // '' = every grade level
  const [selectedQuiz, setSelectedQuiz] = useState(null); // full quiz + answerKey + subject grade/room
  const [quizLoadError, setQuizLoadError] = useState(null);

  const [students, setStudents] = useState([]);
  const [studentId, setStudentId] = useState('');
  // Rapid mode skips picking a student up front and matches the decoded ID
  // (via matchStudentByDecodedId) after each capture instead — lets a
  // teacher scan a whole stack of sheets back-to-back. forcePicker lets
  // them still fall back to the manual list for one paper (a mis-decode,
  // an ambiguous digit) without leaving rapid mode for the rest of the
  // stack.
  const [rapidMode, setRapidMode] = useState(true);
  const [forcePicker, setForcePicker] = useState(false);

  const [roster, setRoster] = useState([]);
  const [loadingRoster, setLoadingRoster] = useState(false);

  const [scanImage, setScanImage] = useState(null);
  const [gradedImageUrl, setGradedImageUrl] = useState(null);
  const gradedCanvasRef = useRef(null);
  // Clean copy of the straightened sheet + its layout, kept (small — page
  // size, not photo size) so the graded overlay can be redrawn when the
  // teacher corrects an answer by hand.
  const gradedSourceRef = useRef(null);
  const [scanResult, setScanResult] = useState(null);
  const [scanStage, setScanStage] = useState('idle');
  const fileInputRef = useRef(null);
  const videoRef = useRef(null);
  const cameraStreamRef = useRef(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState(null);

  // Live fiducial-detection overlay state — see the LIVE_DETECT_* constants
  // above for why this stays a cheap, separate pass from the real scan.
  const liveDetectTimerRef = useRef(null);
  const liveDetectCanvasRef = useRef(null); // reused offscreen canvas for the downscaled analysis frame
  const liveDetectBusyRef = useRef(false); // guards against a slow tick overlapping the next interval
  const alignedStreakRef = useRef(0);
  const overlayCanvasRef = useRef(null); // the visible <canvas> drawn on top of the video
  const [liveAligned, setLiveAligned] = useState(false); // all 4 corners found & aspect-plausible this tick
  const [liveRotated, setLiveRotated] = useState(false); // corners found but the page is tilted too far in-frame this tick
  const [liveThreeCorners, setLiveThreeCorners] = useState(false); // exactly 3 of 4 markers visible this tick
  const [liveQualityHint, setLiveQualityHint] = useState(null); // 'blur' | 'glare' | null, this tick
  // aligned AND clear enough to actually auto-capture on — see readyToCapture
  // in runLiveDetectTick. Kept separate from liveAligned so the "กำลังถ่าย..."
  // pill only claims a capture is imminent when one actually is; liveAligned
  // alone (positionally aligned but still blurry/glared) would otherwise show
  // that message while auto-capture keeps waiting underneath it.
  const [liveReadyToCapture, setLiveReadyToCapture] = useState(false);
  // Latest sensor reading lives in a ref (events fire far faster than the
  // live tick) and is copied into liveTilt once per tick for rendering.
  const orientationRef = useRef(null); // { beta, gamma } | null
  const [liveTilt, setLiveTilt] = useState(null); // { tilt, beta, gamma } | null
  // 'unknown' until the first camera open asks; 'denied' shows the
  // re-ask banner under the viewfinder.
  const [tiltPermission, setTiltPermission] = useState('unknown');

  // Admin master switches for the scanning features below (Settings →
  // ตั้งค่าระบบ) — default to all-on until the real config loads, so a slow
  // fetch never has features flicker off then back on.
  const [featureFlags, setFeatureFlags] = useState(DEFAULT_FEATURE_FLAGS);
  useEffect(() => {
    (async () => {
      try {
        const cfg = await getConfigValues(supabase, Object.values(FEATURE_FLAG_CONFIG_KEYS));
        setFeatureFlags({
          liveDetect: cfg[FEATURE_FLAG_CONFIG_KEYS.liveDetect] !== 'false',
          qualityWarning: cfg[FEATURE_FLAG_CONFIG_KEYS.qualityWarning] !== 'false',
          liveQualityHint: cfg[FEATURE_FLAG_CONFIG_KEYS.liveQualityHint] !== 'false',
          subpixelRefine: cfg[FEATURE_FLAG_CONFIG_KEYS.subpixelRefine] !== 'false',
          tiltGuide: cfg[FEATURE_FLAG_CONFIG_KEYS.tiltGuide] !== 'false',
        });
      } catch {
        // best-effort — keep the all-on defaults if config can't be read
      }
    })();
  }, []);

  const [savingResult, setSavingResult] = useState(false);
  const [saveResultError, setSaveResultError] = useState(null);
  const [savedResultId, setSavedResultId] = useState(null);

  // Tapping an already-scanned student normally shows their existing
  // result (score, per-question breakdown, saved photo) instead of the
  // capture screen — showRescan is the escape hatch back to capturing a
  // fresh photo (e.g. a misread sheet), scoped to just this student pick
  // so it doesn't leak into the next one (reset inside resetScan).
  const [showRescan, setShowRescan] = useState(false);
  const [existingPhotoUrl, setExistingPhotoUrl] = useState(null);

  useEffect(() => {
    (async () => {
      try {
        setQuizzes(await listMyQuizzes(supabase));
      } catch (err) {
        setQuizLoadError(err.message || 'โหลดรายการชุดข้อสอบไม่สำเร็จ');
      } finally {
        setLoadingQuizzes(false);
      }
    })();
  }, []);

  const refreshRoster = useCallback(async (quizId) => {
    if (!quizId) { setRoster([]); return; }
    setLoadingRoster(true);
    try {
      setRoster(await listScanResultsForQuiz(supabase, quizId) || []);
    } catch {
      setRoster([]);
    } finally {
      setLoadingRoster(false);
    }
  }, []);

  async function handleSelectQuiz(row) {
    setQuizLoadError(null);
    try {
      const quiz = await getQuizWithAnswerKey(supabase, row.id);
      setSelectedQuiz({ ...quiz, gradeLevel: row.subjects?.grade_level, room: row.subjects?.room, subjectName: row.subjects?.subject_name });
      const { data, error } = await supabase
        .from('students')
        .select('id, student_code, student_name, prefix')
        .eq('grade_level', row.subjects?.grade_level)
        .eq('room', row.subjects?.room)
        .order('student_code', { ascending: true });
      setStudents(error ? [] : await excludeInactiveStudents(supabase, data || []));
      refreshRoster(quiz.id);
    } catch (err) {
      setQuizLoadError(err.message || 'โหลดชุดข้อสอบไม่สำเร็จ');
    }
  }

  function handleChangeQuiz() {
    setSelectedQuiz(null);
    setStudents([]);
    setStudentId('');
    setForcePicker(false);
    setRoster([]);
    resetScan();
  }

  function releaseGradedSource() {
    if (gradedSourceRef.current) releaseCanvas(gradedSourceRef.current.warped);
    gradedSourceRef.current = null;
  }

  function resetScan() {
    setScanImage(null);
    setGradedImageUrl(null);
    gradedCanvasRef.current = null;
    releaseGradedSource();
    setScanResult(null);
    setScanStage('idle');
    setSavedResultId(null);
    setSaveResultError(null);
    setShowRescan(false);
  }

  function pickStudent(id) {
    setStudentId(id);
    setForcePicker(false);
    resetScan();
  }

  function handleNextStudent() {
    setStudentId('');
    setForcePicker(false);
    resetScan();
    // Skip straight to the camera instead of making the teacher tap
    // "ถ่ายภาพกระดาษคำตอบ" again for every student in a batch — this still
    // runs inside the button's click handler, so the browser still counts
    // it as a user gesture and won't block the getUserMedia permission
    // prompt.
    openCamera();
  }

  function runScan(imgSrc) {
    setScanStage('processing');
    const { pageW, pageH, layoutStyle, cols, layoutVersion } = pageOptsForQuiz(selectedQuiz);
    const img = new Image();
    // Without this, a corrupt/truncated capture (a flaky camera write, a
    // bad upload) left scanStage stuck on "processing" forever — img.onload
    // simply never fires, and nothing else ever calls setScanStage('done').
    img.onerror = () => {
      setScanResult({ error: 'เปิดรูปภาพไม่สำเร็จ — ไฟล์อาจเสียหาย ลองถ่าย/เลือกรูปใหม่อีกครั้ง' });
      setScanStage('done');
    };
    img.onload = () => {
      setTimeout(() => {
        // The same "stuck on processing forever" failure mode applies to
        // any unexpected throw in here (a malformed image passing onload
        // but failing to decode inside canvas/omr-core, etc.) — catch it
        // and surface an error instead of a silently frozen screen.
        // Every full-size scratch canvas this scan makes is released in
        // the finally below, on every path — see SCAN_MAX_DIM/releaseCanvas.
        let srcCanvas = null;
        let best = null;
        try {
          const scale = Math.min(1, SCAN_MAX_DIM / Math.max(img.width, img.height));
          srcCanvas = document.createElement('canvas');
          srcCanvas.width = Math.round(img.width * scale);
          srcCanvas.height = Math.round(img.height * scale);
          srcCanvas.getContext('2d').drawImage(img, 0, 0, srcCanvas.width, srcCanvas.height);

          // Cheap blur/glare check on the captured photo — advisory only,
          // never blocks scanning: a miscalibrated heuristic must never
          // stop a real exam-day scan from going through. Used below to
          // enrich the "corners not found" error with a likely cause, and
          // to flag a successful-but-suspect result for the teacher to
          // double check. Skipped entirely when the admin has turned this
          // feature off (rather than computed-but-ignored), matching how
          // liveDetect/subpixelRefine below skip their own work too.
          const quality = featureFlags.qualityWarning ? computeCaptureQuality(srcCanvas) : null;

          // Live camera captures can come out rotated relative to how the
          // photo visually looked (a getUserMedia quirk on some devices) —
          // findFiducialsWithOrientation tries all 4 quarter-turns and picks
          // whichever one actually decodes cleanly, so a rotated capture is
          // corrected transparently instead of producing a skewed,
          // wrongly-graded read.
          const readOpts = {
            numQuestions: selectedQuiz.numQuestions, numChoices: selectedQuiz.numChoices,
            idDigits: selectedQuiz.idDigits, layoutStyle, cols, layoutVersion,
            subpixelRefine: featureFlags.subpixelRefine,
          };
          best = findFiducialsWithOrientation(srcCanvas, pageW, pageH, readOpts);

          if (!best) {
            let hint = '';
            if (quality?.blurry) hint = ' ภาพอาจเบลอ ลองถือกล้องให้นิ่งขึ้นหรือรอโฟกัสก่อนถ่าย';
            else if (quality?.overexposed) hint = ' ภาพอาจสว่างเกินไป (แสงแฟลช/สะท้อน) ลองถ่ายในที่แสงสม่ำเสมอขึ้น';
            setScanResult({ error: 'หาจุดมุมกระดาษ (สี่เหลี่ยมดำ) ไม่พอ — ต้องเห็นชัดอย่างน้อย 3 มุม ลองถ่ายให้เห็นมุมกระดาษชัดเจนขึ้น (ถ้ามุมยับ ให้รีดกระดาษให้เรียบก่อน)' + hint });
            setScanStage('done');
            return;
          }

          // Corner-geometry check: a curled/non-flat page or a steep camera
          // angle shows up as a corner quadrilateral whose interior angles
          // drift from 90° — see assessCornerGeometry's own comment for why
          // this only detects and warns rather than trying to correct it.
          const geometry = featureFlags.qualityWarning ? assessCornerGeometry(best.corners) : null;

          // Unlike skew above, a heavily rotated photo is a hard reject, not
          // just a warning — see assessCornerGeometry's own comment on why:
          // findFiducials picks each corner from a fixed quadrant of the
          // CAMERA FRAME, so a big rotation risks mislabeling which detected
          // point is really the page's TL/TR/BL/BR, which then warps the
          // bubble grid into nonsense rather than just rotating it. Letting
          // that through would silently save a wrong score instead of
          // asking for a straighter retake.
          if (geometry?.rotated) {
            setScanResult({ error: 'กระดาษเอียงในภาพมากเกินไป — ลองถือกล้อง/วางกระดาษให้ตรงมากขึ้น (ไม่เฉียง) แล้วถ่ายใหม่อีกครั้ง' });
            setScanStage('done');
            return;
          }

          // Last line of defence: if the printed bubble rings don't line up
          // on the straightened image, the corners were wrong (a damaged
          // marker plus a steep angle, clutter mistaken for a marker...) and
          // any score would be garbage — ask for a retake instead of
          // letting a wrong score get saved.
          if (!(best.alignment >= MIN_SCAN_ALIGNMENT)) {
            setScanResult({ error: 'ระบบจัดตำแหน่งวงคำตอบบนกระดาษไม่ตรง — อาจเพราะจุดมุมกระดาษเสียหายหรือถ่ายเอียงมากเกินไป ลองรีดกระดาษให้เรียบ ถือกล้องให้ขนานกับกระดาษ แล้วถ่ายใหม่อีกครั้ง' });
            setScanStage('done');
            return;
          }

          const qualityWarnings = [
            best.estimatedCorner !== null && best.estimatedCorner !== undefined && 'corner',
            quality?.blurry && 'blur',
            quality?.overexposed && 'glare',
            geometry?.skewed && 'skew',
          ].filter(Boolean);

          const warped = best.warped;
          // best.layoutVersion: the geometry the sheet was actually printed
          // with, which for an older printing can differ from the quiz's.
          const { responses, studentId: decodedId, layout } = readBubbles(warped, { ...readOpts, layoutVersion: best.layoutVersion, pageW, pageH });

          let correct = 0, blank = 0, ambiguous = 0, earnedPoints = 0, totalPoints = 0;
          const graded = responses.map(r => {
            const entry = selectedQuiz.answerKey[r.question];
            const keyChoices = entry?.choices || [];
            const points = entry?.points ?? 1;
            totalPoints += points;
            // Must also exclude r.ambiguous (an unclear bubble the reader
            // couldn't confidently resolve to one choice) — otherwise a
            // question the reader flagged "ambiguous" could still score as
            // correct here if r.choice happened to match a key choice,
            // while every other place that grades the same responses
            // (ScannedResultDetail below, getItemAnalysisForQuiz in
            // omr-db.js) already treats ambiguous as wrong. That mismatch
            // meant the score shown right after scanning could silently
            // differ from the score shown on revisiting the same result.
            const isCorrect = !r.blank && !r.ambiguous && keyChoices.includes(r.choice);
            if (isCorrect) { correct++; earnedPoints += points; }
            if (r.blank) blank++;
            if (r.ambiguous) ambiguous++;
            return { ...r, correct: isCorrect, keyChoices, points };
          });

          // Build the reviewable graded overlay now (while the warped canvas
          // and layout are on hand) so it's ready to preview and, if the
          // teacher has opted in, upload on save — see resetScan/handleSaveScanResult.
          const gradedCanvas = drawGradedOverlay(warped, { layout, graded });
          gradedCanvasRef.current = gradedCanvas;
          releaseGradedSource();
          const warpedCopy = document.createElement('canvas');
          warpedCopy.width = warped.width; warpedCopy.height = warped.height;
          warpedCopy.getContext('2d').drawImage(warped, 0, 0);
          gradedSourceRef.current = { warped: warpedCopy, layout };
          setGradedImageUrl(gradedCanvas.toDataURL('image/png'));

          setScanResult({
            decodedId, graded, correct, total: selectedQuiz.numQuestions, blank, ambiguous,
            earnedPoints, totalPoints,
            score: totalPoints ? Math.round((earnedPoints / totalPoints) * 1000) / 10 : 0,
            qualityWarnings,
          });
          setScanStage('done');
        } catch {
          setScanResult({ error: 'ประมวลผลรูปภาพไม่สำเร็จ ลองถ่าย/เลือกรูปใหม่อีกครั้ง' });
          setScanStage('done');
        } finally {
          if (best) {
            if (best.canvas !== srcCanvas) releaseCanvas(best.canvas);
            releaseCanvas(best.warped);
          }
          releaseCanvas(srcCanvas);
        }
      }, 200);
    };
    img.src = imgSrc;
  }

  function handleFileUpload(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => {
      setScanResult({ error: 'อ่านไฟล์รูปภาพไม่สำเร็จ ลองเลือกไฟล์ใหม่อีกครั้ง' });
      setScanStage('done');
    };
    reader.onload = (ev) => {
      setScanImage(ev.target.result);
      setGradedImageUrl(null);
      gradedCanvasRef.current = null;
      setScanResult(null);
      setSavedResultId(null);
      setSaveResultError(null);
      runScan(ev.target.result);
    };
    reader.readAsDataURL(file);
  }

  // Draws one green (aligned) or amber (partial) "L" bracket per detected
  // corner, plus a connecting outline once all 4 are found — a lightweight
  // viewfinder-style indicator, not a precision guide.
  function drawCornerBracket(ctx, x, y, dx, dy, size, lineWidth) {
    ctx.beginPath();
    ctx.moveTo(x + dx * size, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + dy * size);
    ctx.stroke();
  }

  function drawLiveOverlay(corners, w, h, aligned) {
    const canvas = overlayCanvasRef.current;
    if (!canvas) return;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    const color = aligned ? '#22c55e' : '#facc15';
    const bracketSize = Math.max(16, Math.min(w, h) * 0.09);
    const lineWidth = Math.max(2, Math.min(w, h) * 0.012);
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = color;
    ctx.shadowBlur = aligned ? 10 : 0;
    // corners order matches findFiducials' own quadrant order: tl, tr, bl, br
    const dirs = [[1, 1], [-1, 1], [1, -1], [-1, -1]];
    corners.forEach((c, i) => {
      if (!c) return;
      const [dx, dy] = dirs[i];
      drawCornerBracket(ctx, c.x, c.y, dx, dy, bracketSize, lineWidth);
    });
    if (aligned) {
      const [tl, tr, bl, br] = corners;
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.moveTo(tl.x, tl.y);
      ctx.lineTo(tr.x, tr.y);
      ctx.lineTo(br.x, br.y);
      ctx.lineTo(bl.x, bl.y);
      ctx.closePath();
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  function clearLiveOverlay() {
    const canvas = overlayCanvasRef.current;
    if (canvas) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
  }

  // One tick of the live-preview corner check — see the LIVE_DETECT_*
  // constants above for why this stays deliberately cheap (downscaled
  // frame, findFiducials alone, no orientation search). "Aligned" also
  // requires the detected quad's aspect ratio to plausibly match the
  // quiz's actual page shape (same check findFiducialsWithOrientation does
  // for real), so 4 stray dark blobs that happen to sit near the 4 corners
  // don't read as "ready" and auto-fire a capture.
  function runLiveDetectTick() {
    const video = videoRef.current;
    if (!video || !video.videoWidth || liveDetectBusyRef.current) return;
    liveDetectBusyRef.current = true;
    try {
      const scale = Math.min(1, LIVE_DETECT_MAX_DIM / Math.max(video.videoWidth, video.videoHeight));
      const w = Math.max(1, Math.round(video.videoWidth * scale));
      const h = Math.max(1, Math.round(video.videoHeight * scale));
      const canvas = liveDetectCanvasRef.current || (liveDetectCanvasRef.current = document.createElement('canvas'));
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, w, h);
      const imgData = ctx.getImageData(0, 0, w, h);
      const gray = toGray(imgData);
      const { corners } = findFiducials(gray, w, h, {
        subpixelRefine: featureFlags.subpixelRefine,
        expectedMarkerRatio: selectedQuiz ? quizMarkerSizeRatio(selectedQuiz) : undefined,
      });
      const allFound = corners.every(c => c !== null);

      // Reuses the same downscaled gray buffer already built above for
      // corner detection — negligible extra cost, so this can run every
      // tick rather than throttled further. Shown only while not yet
      // aligned (the aligned pill already covers that state), as a hint
      // toward WHY alignment might be failing before the real, full-res
      // scan ever runs. Also kept (not just shown) below to gate
      // auto-capture — see readyToCapture.
      let quality = null;
      if (featureFlags.liveQualityHint) {
        quality = assessImageQuality(gray, w, h);
        setLiveQualityHint(quality.blurry ? 'blur' : quality.overexposed ? 'glare' : null);
      } else {
        setLiveQualityHint(null);
      }
      // Rotation uses the same assessCornerGeometry the full-res post-capture
      // check does (see its own comment for why a big in-plane rotation is a
      // hard reject there, not just a warning) — reusing it here means the
      // live preview refuses to auto-capture on a frame that would only get
      // rejected right after capture anyway, instead of firing the shutter
      // and making the teacher discover that the hard way.
      const rotated = allFound && assessCornerGeometry(corners).rotated;
      let aligned = false;
      if (allFound && !rotated && selectedQuiz) {
        const [tl, tr, bl] = corners;
        const topW = Math.hypot(tr.x - tl.x, tr.y - tl.y);
        const leftH = Math.hypot(bl.x - tl.x, bl.y - tl.y);
        if (topW > 0 && leftH > 0) {
          const detectedRatio = leftH / topW;
          aligned = Math.abs(Math.log(detectedRatio / markerQuadAspect(selectedQuiz))) <= LIVE_DETECT_ASPECT_TOLERANCE;
        }
      }
      if (allFound) drawLiveOverlay(corners, w, h, aligned);
      else clearLiveOverlay();
      setLiveAligned(aligned);
      setLiveRotated(rotated);
      // Exactly one marker missing: the real scan can still reconstruct it
      // (findFiducialsWithOrientation), but auto-capture stays off since
      // the live pass can't verify the frame — the teacher taps ถ่ายภาพ.
      setLiveThreeCorners(corners.filter(Boolean).length === 3);
      // Auto-capture requires a clear frame too, not just aligned corners —
      // corner *position* can look stable on this small downscaled preview
      // even while the phone camera is still mid-autofocus/settling, so
      // gating on alignment alone can fire the shutter on a soft frame:
      // blur smears a crisp fiducial square's edges into a shape the
      // stricter full-resolution check (plausibleShape/fillDensity in
      // findBlobCandidates) then rejects — exactly the "corners found live,
      // then 'not found' right after capture" mismatch a teacher would see.
      // Only gated when the admin has the live quality hint on; with it
      // off, this falls back to the original alignment-only trigger.
      const o = orientationRef.current;
      const tiltDeg = o ? tiltFromOrientation(o) : null;
      setLiveTilt(o ? { tilt: tiltDeg, beta: o.beta, gamma: o.gamma } : null);
      const phoneTilted = tiltDeg !== null && tiltDeg > TILT_MAX_DEG;
      const readyToCapture = aligned && !phoneTilted && (!quality || (!quality.blurry && !quality.overexposed));
      setLiveReadyToCapture(readyToCapture);
      if (readyToCapture) {
        alignedStreakRef.current += 1;
        if (alignedStreakRef.current >= LIVE_DETECT_STABLE_TICKS) {
          stopLiveDetect();
          capturePhoto();
          return;
        }
      } else {
        alignedStreakRef.current = 0;
      }
    } catch {
      // best-effort — a failed tick just skips this round, the next interval retries
    } finally {
      liveDetectBusyRef.current = false;
    }
  }

  function startLiveDetect() {
    stopLiveDetect();
    liveDetectTimerRef.current = setInterval(runLiveDetectTick, LIVE_DETECT_INTERVAL_MS);
  }

  function stopLiveDetect() {
    if (liveDetectTimerRef.current) {
      clearInterval(liveDetectTimerRef.current);
      liveDetectTimerRef.current = null;
    }
    alignedStreakRef.current = 0;
    liveDetectBusyRef.current = false;
    setLiveAligned(false);
    setLiveReadyToCapture(false);
    setLiveRotated(false);
    setLiveThreeCorners(false);
    setLiveQualityHint(null);
    setLiveTilt(null);
    clearLiveOverlay();
  }

  // Stable identity so removeEventListener actually detaches it.
  const handleOrientation = useCallback((e) => {
    // Desktop browsers fire one event with null angles when there's no sensor.
    if (e.beta == null || e.gamma == null) return;
    orientationRef.current = { beta: e.beta, gamma: e.gamma };
  }, []);

  // Attach the camera stream once the <video> exists, and keep nudging
  // play(): on iOS a stream set before the element is rendered, or a play()
  // rejected while a permission prompt is up, leaves a black viewfinder with
  // the camera light on. If no frame ever arrives, say so instead of leaving
  // the teacher staring at black.
  useEffect(() => {
    if (!cameraOpen) return undefined;
    const video = videoRef.current;
    const stream = cameraStreamRef.current;
    if (!video || !stream) return undefined;
    video.srcObject = stream;
    const tryPlay = () => { video.play().catch(() => {}); };
    tryPlay();
    video.addEventListener('loadedmetadata', tryPlay);
    video.addEventListener('canplay', tryPlay);
    const retry = setInterval(() => { if (video.paused) tryPlay(); }, 700);
    const check = setTimeout(() => {
      if (!video.videoWidth) {
        setCameraError('กล้องเปิดแล้วแต่ภาพไม่ขึ้น — กด "ยกเลิก" แล้วเปิดกล้องใหม่ หรือใช้ปุ่มอัปโหลดรูปถ่ายแทน');
      }
    }, 4000);
    return () => {
      clearInterval(retry);
      clearTimeout(check);
      video.removeEventListener('loadedmetadata', tryPlay);
      video.removeEventListener('canplay', tryPlay);
    };
  }, [cameraOpen]);

  function stopTiltSensor() {
    window.removeEventListener('deviceorientation', handleOrientation);
    orientationRef.current = null;
  }

  // Must run inside a tap handler: iOS only shows its motion-permission
  // prompt from a user gesture. Asked again on every camera open, so a
  // teacher who tapped "ไม่อนุญาต" gets another chance next time — and if
  // iOS has cached the denial and stays silent, the banner under the
  // viewfinder explains how to reset it.
  async function startTiltSensor() {
    stopTiltSensor();
    if (!featureFlags.tiltGuide || typeof window === 'undefined' || typeof window.DeviceOrientationEvent === 'undefined') return;
    const requestPermission = window.DeviceOrientationEvent.requestPermission;
    if (typeof requestPermission === 'function') {
      let result = 'denied';
      try {
        result = await requestPermission.call(window.DeviceOrientationEvent);
      } catch {
        // thrown outside a user gesture or on a browser quirk — treat as not granted
      }
      setTiltPermission(result === 'granted' ? 'granted' : 'denied');
      if (result !== 'granted') return;
    } else {
      setTiltPermission('granted');
    }
    window.addEventListener('deviceorientation', handleOrientation);
  }

  async function openCamera() {
    setCameraError(null);
    const tiltReady = startTiltSensor();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraError('เบราว์เซอร์นี้ไม่รองรับการเปิดกล้อง (ต้องเปิดผ่าน HTTPS) — ลองอัปโหลดรูปแทน');
      return;
    }
    try {
      // No explicit width/height ideal here (previously 1920x1080, a fixed
      // landscape request): forcing a landscape stream while the phone is
      // physically held in portrait to frame a portrait-shaped answer
      // sheet is exactly what triggers the rotated-buffer quirk that
      // findFiducialsWithOrientation exists to correct for — better not to
      // provoke it in the first place. Letting the browser pick its own
      // default resolution keeps it aligned with the device's actual
      // current orientation.
      // Not awaited: on iPhone the motion-permission prompt would otherwise
      // hold the camera back until it is answered, and the camera could
      // then start with no video frames (green camera light on, black
      // viewfinder). The tilt sensor is only a bonus.
      tiltReady.catch(() => {});
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      cameraStreamRef.current = stream;
      setCameraOpen(true);
      // The stream is attached to the <video> by the effect on cameraOpen
      // below, once React has actually rendered it.
      if (featureFlags.liveDetect) startLiveDetect();
    } catch {
      stopTiltSensor();
      setCameraError('เปิดกล้องไม่สำเร็จ — ตรวจสอบว่าอนุญาตให้เว็บนี้ใช้กล้อง หรือลองอัปโหลดรูปแทน');
    }
  }

  function closeCamera() {
    stopLiveDetect();
    stopTiltSensor();
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach(t => t.stop());
      cameraStreamRef.current = null;
    }
    setCameraOpen(false);
  }

  function capturePhoto() {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    // Scaled down and JPEG rather than full-size PNG — see SCAN_MAX_DIM.
    const scale = Math.min(1, SCAN_MAX_DIM / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    releaseCanvas(canvas);
    setScanImage(dataUrl);
    setGradedImageUrl(null);
    gradedCanvasRef.current = null;
    setScanResult(null);
    setSavedResultId(null);
    setSaveResultError(null);
    closeCamera();
    runScan(dataUrl);
  }

  useEffect(() => {
    return () => {
      if (liveDetectTimerRef.current) clearInterval(liveDetectTimerRef.current);
      if (cameraStreamRef.current) cameraStreamRef.current.getTracks().forEach(t => t.stop());
      window.removeEventListener('deviceorientation', handleOrientation);
    };
  }, [handleOrientation]);

  // Teacher overrides one question's reading (choice = index, or null for
  // "no answer"). Everything derived from the readings — counts, score, the
  // graded overlay that may be saved with the result — is recomputed here,
  // the same rule runScan uses.
  function handleSetAnswer(question, choice) {
    if (!scanResult || scanResult.error) return;
    const graded = scanResult.graded.map(g => {
      if (g.question !== question) return g;
      const isCorrect = choice !== null && g.keyChoices.includes(choice);
      return { ...g, choice, blank: choice === null, ambiguous: false, correct: isCorrect, edited: true };
    });
    let correct = 0, blank = 0, ambiguous = 0, earnedPoints = 0, totalPoints = 0;
    graded.forEach(g => {
      totalPoints += g.points;
      if (g.correct) { correct++; earnedPoints += g.points; }
      if (g.blank) blank++;
      if (g.ambiguous) ambiguous++;
    });
    setScanResult({
      ...scanResult, graded, correct, blank, ambiguous, earnedPoints, totalPoints,
      score: totalPoints ? Math.round((earnedPoints / totalPoints) * 1000) / 10 : 0,
    });
    const src = gradedSourceRef.current;
    if (src) {
      const canvas = drawGradedOverlay(src.warped, { layout: src.layout, graded });
      gradedCanvasRef.current = canvas;
      setGradedImageUrl(canvas.toDataURL('image/png'));
    }
  }

  async function handleSaveScanResult() {
    // In rapid mode studentId is only set once a student is confirmed (via
    // the manual picker or, implicitly, by matchedStudent below) — until
    // then this falls back to whatever the current render matched from the
    // decoded ID.
    const targetStudentId = studentId || matchedStudent?.id;
    if (!selectedQuiz || !targetStudentId || !scanResult || scanResult.error) return;
    setSavingResult(true);
    setSaveResultError(null);
    try {
      let photoPath = null;
      if (saveScanPhotos && gradedCanvasRef.current) {
        const blob = await new Promise(resolve => gradedCanvasRef.current.toBlob(resolve, 'image/png'));
        if (blob) {
          ({ path: photoPath } = await uploadScanPhoto(supabase, {
            userId: session.user.id, quizId: selectedQuiz.id, blob,
          }));
        }
      }

      const responses = scanResult.graded.map(g => ({
        question: g.question, choice: g.choice, ambiguous: g.ambiguous, blank: g.blank,
      }));
      const { resultId } = await saveScanResult(supabase, {
        quizId: selectedQuiz.id, studentId: targetStudentId, responses, totalCorrect: scanResult.correct, score: scanResult.score,
        scannedBy: session.user.id, photoPath,
      });
      setSavedResultId(resultId);
      refreshRoster(selectedQuiz.id);
    } catch (err) {
      setSaveResultError(err.message || 'บันทึกผลสแกนไม่สำเร็จ');
    } finally {
      setSavingResult(false);
    }
  }

  async function handleDeleteResult(id, photoPath) {
    try {
      await deleteScanResult(supabase, id, photoPath);
      refreshRoster(selectedQuiz.id);
    } catch (err) {
      Swal.fire({ icon: 'error', title: 'ลบผลสแกนไม่สำเร็จ', text: err.message || 'กรุณาลองใหม่อีกครั้ง' });
    }
  }

  async function handleViewPhoto(photoPath) {
    try {
      const url = await getScanPhotoUrl(supabase, photoPath);
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      // best-effort — a missing/expired photo just won't open
    }
  }

  const scannedStudentIds = new Set(roster.map(r => r.students?.id).filter(Boolean));
  const selectedStudent = students.find(s => s.id === studentId) || null;
  // Only attempt a match once a scan has actually decoded something — and
  // only in rapid mode, since the normal flow already has a known student.
  const matchedStudent = (rapidMode && !studentId && scanResult && !scanResult.error && selectedQuiz)
    ? matchStudentByDecodedId(students, scanResult.decodedId, selectedQuiz.idDigits)
    : null;
  const effectiveStudent = selectedStudent || matchedStudent;
  // Most recent saved result for the picked student, if any — roster is
  // already ordered newest-first (listScanResultsForQuiz), and a student
  // can have more than one row (rescans intentionally add a new result
  // rather than overwrite), so this is "what to show by default", not
  // "the only result that exists".
  const existingResult = selectedStudent ? (roster.find(r => r.students?.id === selectedStudent.id) || null) : null;

  useEffect(() => {
    let cancelled = false;
    setExistingPhotoUrl(null);
    if (!existingResult?.photo_path) return;
    getScanPhotoUrl(supabase, existingResult.photo_path)
      .then(url => { if (!cancelled) setExistingPhotoUrl(url); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [existingResult?.id, existingResult?.photo_path]);

  // A cleanly-decoded ID that isn't in this quiz's room usually means the
  // sheet belongs to another class/quiz (e.g. scanning ม.2/2's sheets
  // against a ม.1 quiz) — look the code up school-wide so the warning can
  // say whose sheet it is. Keyed by decodedId so a stale lookup never
  // shows against a newer scan.
  const [otherRoomLookup, setOtherRoomLookup] = useState(null);
  const unmatchedCleanId = (rapidMode && !studentId && scanResult && !scanResult.error && selectedQuiz
    && !matchedStudent && scanResult.decodedId && !scanResult.decodedId.includes('?'))
    ? scanResult.decodedId : null;
  useEffect(() => {
    if (!unmatchedCleanId) return;
    let cancelled = false;
    const codes = [...new Set([unmatchedCleanId, unmatchedCleanId.replace(/^0+/, '')])].filter(Boolean);
    supabase.from('students').select('student_code, student_name, prefix, grade_level, room').in('student_code', codes).limit(1)
      .then(({ data }) => { if (!cancelled) setOtherRoomLookup({ decodedId: unmatchedCleanId, student: data?.[0] || null }); });
    return () => { cancelled = true; };
  }, [unmatchedCleanId]);
  const otherRoomStudent = otherRoomLookup && otherRoomLookup.decodedId === unmatchedCleanId ? otherRoomLookup.student : null;

  const gradeLevels = [...new Set(quizzes.map(q => q.subjects?.grade_level).filter(Boolean))];
  const filteredQuizzes = quizzes.filter(q => {
    if (gradeFilter && q.subjects?.grade_level !== gradeFilter) return false;
    if (!quizFilter.trim()) return true;
    // Matching on the bare number (no zero-padding) so typing "7" finds
    // "รหัส 007" — same code printed top-right on that ชุดข้อสอบ's paper.
    const setCodeText = Number.isFinite(q.set_code) ? `${q.set_code} ${String(q.set_code).padStart(3, '0')}` : '';
    const hay = `${q.title} ${q.subjects?.subject_name || ''} ${q.subjects?.subject_code || ''} ${termLabel(q.subjects)} ${setCodeText}`.toLowerCase();
    return hay.includes(quizFilter.trim().toLowerCase());
  });

  // --- Screen 1: pick a prepared quiz ---
  if (!selectedQuiz) {
    return (
      <div className="max-w-5xl">
        <h1 className="text-2xl font-bold text-gray-900 mb-1">สแกนตรวจ</h1>
        <div className="text-sm text-gray-500 mb-4">เลือกชุดข้อสอบที่เตรียมไว้แล้วเพื่อเริ่มสแกน</div>

        <button
          type="button"
          onClick={() => setSaveScanPhotos(!saveScanPhotos)}
          className={card + ' w-full flex items-center justify-between gap-3 text-left cursor-pointer select-none'}
        >
          <span className="flex items-center gap-3 min-w-0">
            <span className="h-10 w-10 rounded-xl bg-gradient-to-br from-purple-600 to-fuchsia-500 text-white flex items-center justify-center shrink-0">
              <PhotoIcon className="h-5 w-5" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-gray-900">เก็บรูปกระดาษคำตอบไว้ดูย้อนหลัง</span>
              <span className="block text-xs text-gray-500 mt-0.5">บันทึกรูปที่ตรวจแล้ว (พร้อมทำเครื่องหมายถูก/ผิด) ไว้เปิดดูภายหลัง</span>
            </span>
          </span>
          <span
            role="switch" aria-checked={saveScanPhotos}
            className={"relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors " + (saveScanPhotos ? 'bg-indigo-600' : 'bg-gray-300')}
          >
            <span className={"inline-block h-4 w-4 transform rounded-full bg-white transition-transform " + (saveScanPhotos ? 'translate-x-6' : 'translate-x-1')} />
          </span>
        </button>

        <button
          type="button"
          onClick={() => setRapidMode(!rapidMode)}
          className={card + ' w-full flex items-center justify-between gap-3 text-left cursor-pointer select-none'}
        >
          <span className="flex items-center gap-3 min-w-0">
            <span className="h-10 w-10 rounded-xl bg-gradient-to-br from-amber-500 to-orange-500 text-white flex items-center justify-center shrink-0">
              <ZapIcon className="h-5 w-5" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-gray-900">ตรวจแบบรัว (ไม่ต้องเลือกชื่อก่อน)</span>
              <span className="block text-xs text-gray-500 mt-0.5">อ่านชื่อนักเรียนจากรหัสประจำตัวที่ฝนไว้ในกระดาษคำตอบเองหลังถ่ายภาพ เหมาะกับการถ่ายทีละหลายแผ่นต่อเนื่อง</span>
            </span>
          </span>
          <span
            role="switch" aria-checked={rapidMode}
            className={"relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors " + (rapidMode ? 'bg-indigo-600' : 'bg-gray-300')}
          >
            <span className={"inline-block h-4 w-4 transform rounded-full bg-white transition-transform " + (rapidMode ? 'translate-x-6' : 'translate-x-1')} />
          </span>
        </button>

        <input
          type="text" placeholder="ค้นหาชุดข้อสอบ / วิชา / รหัสชุดข้อสอบ..." value={quizFilter}
          onChange={e => setQuizFilter(e.target.value)}
          className="w-full px-3 py-3 border border-gray-300 rounded-lg text-sm mb-3 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
        />

        {gradeLevels.length > 1 && (
          <div className="flex gap-1.5 flex-wrap mb-4">
            <button
              type="button" onClick={() => setGradeFilter('')}
              className={chip + ' ' + (gradeFilter === '' ? chipActive : chipInactive)}
            >
              ทั้งหมด
            </button>
            {gradeLevels.map(g => (
              <button
                key={g} type="button" onClick={() => setGradeFilter(g)}
                className={chip + ' ' + (gradeFilter === g ? chipActive : chipInactive)}
              >
                {g}
              </button>
            ))}
          </div>
        )}

        {loadingQuizzes && <div className="text-sm text-gray-500">กำลังโหลด...</div>}
        {quizLoadError && <div className="text-sm text-red-600 mb-3">{quizLoadError}</div>}
        {!loadingQuizzes && filteredQuizzes.length === 0 && (
          <div className="text-sm text-gray-500">
            ยังไม่มีชุดข้อสอบที่เตรียมไว้ — ไปที่หน้า <a href="/omr/prepare" className="text-indigo-600 font-semibold">เตรียมข้อสอบ</a> ก่อน
          </div>
        )}
        <div className="space-y-3">
          {groupByTerm(filteredQuizzes, q => q.subjects).map((termGroup, termIndex) => (
          <TermSection
            key={termGroup.key} label={termGroup.label} count={`${termGroup.items.length} ชุด`}
            defaultOpen={termIndex === 0} forceOpen={!!quizFilter.trim() || !!gradeFilter}
          >
          <div className="space-y-2 mt-2">
          {termGroup.items.map((q, i) => (
            <button
              key={q.id}
              onClick={() => handleSelectQuiz(q)}
              className="w-full flex items-center gap-3 text-left bg-white border border-gray-200 rounded-xl p-4 hover:border-indigo-300 hover:shadow-sm transition"
            >
              <div className="h-11 w-11 rounded-xl bg-gradient-to-br from-emerald-600 to-teal-500 text-white flex items-center justify-center shrink-0">
                <SheetIcon className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-gray-900 truncate flex items-center gap-1.5 flex-wrap">
                  {i + 1}. {q.title}
                  {Number.isFinite(q.set_code) && (
                    <span className={pill + ' bg-slate-100 text-slate-700 font-mono'}>รหัส {String(q.set_code).padStart(3, '0')}</span>
                  )}
                </div>
                <div className="text-sm text-gray-500 mt-0.5 truncate">
                  {subjectWithClass(q.subjects)} · {q.num_questions} ข้อ
                </div>
              </div>
              <ChevronRightIcon className="h-4 w-4 text-gray-300 shrink-0" />
            </button>
          ))}
          </div>
          </TermSection>
          ))}
        </div>
      </div>
    );
  }

  // --- Screen 2: pick a student ---
  // Skipped entirely in rapid mode unless the teacher explicitly asked for
  // it (forcePicker) — e.g. after a decode that didn't match anyone.
  if (!studentId && (!rapidMode || forcePicker)) {
    return (
      <div className="max-w-5xl">
        <QuizHeader quiz={selectedQuiz} onChangeQuiz={handleChangeQuiz} scannedCount={roster.length} totalCount={students.length} />
        {rapidMode && (
          <button type="button" className="text-xs font-semibold text-indigo-600 mt-3" onClick={() => setForcePicker(false)}>
            ← กลับไปตรวจแบบรัว
          </button>
        )}
        <h2 className="text-base font-semibold mb-3 mt-4">เลือกนักเรียนเจ้าของกระดาษคำตอบ</h2>
        {students.length === 0 ? (
          <div className="text-sm text-gray-500">ไม่พบนักเรียนของวิชานี้ (ชั้น {formatGradeRoom(selectedQuiz.gradeLevel, selectedQuiz.room)})</div>
        ) : (
          <div className="space-y-1.5">
            {students.map(st => {
              const scanned = scannedStudentIds.has(st.id);
              return (
                <button
                  key={st.id}
                  onClick={() => pickStudent(st.id)}
                  className={
                    "w-full flex items-center justify-between text-left bg-white border rounded-lg px-4 py-3 transition " +
                    (scanned ? 'border-green-200 bg-green-50/50' : 'border-gray-200 hover:border-indigo-300')
                  }
                >
                  <span className="text-sm font-medium text-gray-900">{st.student_code} {formatStudentName(st)}</span>
                  {scanned && <span className={pillOk}>สแกนแล้ว</span>}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // --- Screen 3: capture + grade + save ---
  return (
    <div className="max-w-5xl">
      <QuizHeader quiz={selectedQuiz} onChangeQuiz={handleChangeQuiz} scannedCount={roster.length} totalCount={students.length} />

      <div className={card + ' mt-4'}>
        {/* Hidden once the camera is actually streaming — this is student-
            picker/context chrome, not part of taking the photo, so it only
            competes for attention with the live viewfinder while capturing. */}
        {!cameraOpen && (
          <>
            <div className="flex items-center justify-between mb-3">
              <div className="text-sm text-gray-500">นักเรียน</div>
              <button
                className="text-xs font-semibold text-indigo-600"
                onClick={() => { setStudentId(''); if (rapidMode) setForcePicker(true); }}
              >
                {rapidMode ? 'เลือกนักเรียนเอง' : 'เปลี่ยนนักเรียน'}
              </button>
            </div>
            {rapidMode && !studentId ? (
              matchedStudent ? (
                <div className="font-semibold text-gray-900 mb-4">{matchedStudent.student_code} {formatStudentName(matchedStudent)}</div>
              ) : scanResult && !scanResult.error ? (
                <div className={pillBad + ' px-3 py-2 text-sm block mb-4'}>
                  ไม่พบนักเรียนที่มีรหัสตรงกับ &ldquo;{scanResult.decodedId}&rdquo; ในห้องนี้ — เลือกนักเรียนเอง
                  {otherRoomStudent && (
                    <div className="mt-1 font-normal">
                      รหัสนี้เป็นของ {formatStudentName(otherRoomStudent)} ชั้น {formatGradeRoom(otherRoomStudent.grade_level, otherRoomStudent.room)} — กระดาษแผ่นนี้น่าจะเป็นของชุดข้อสอบอื่น กรุณาตรวจสอบว่าเลือกชุดข้อสอบถูกต้อง (กด &ldquo;เปลี่ยนชุดข้อสอบ&rdquo; ด้านบน)
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-sm text-gray-400 mb-4 flex items-center gap-1.5">
                  <ZapIcon className="h-4 w-4" /> โหมดตรวจรัว — ถ่ายภาพเพื่ออ่านชื่อนักเรียนจากรหัสอัตโนมัติ
                </div>
              )
            ) : (
              <div className="font-semibold text-gray-900 mb-4">{selectedStudent?.student_code} {formatStudentName(selectedStudent)}</div>
            )}
          </>
        )}

        {!scanImage && existingResult && !showRescan ? (
          <ScannedResultDetail
            result={existingResult}
            quiz={selectedQuiz}
            photoUrl={existingPhotoUrl}
            onRescan={() => setShowRescan(true)}
            onDelete={() => handleDeleteResult(existingResult.id, existingResult.photo_path)}
          />
        ) : (
          <>
            {!scanImage && !cameraOpen && (
              <div className="flex flex-col gap-2">
                <button className={btn + ' py-4 text-base inline-flex items-center justify-center gap-2'} onClick={openCamera}>
                  <CameraIcon className="h-5 w-5" /> {existingResult ? 'สแกนซ้ำ' : 'ถ่ายภาพกระดาษคำตอบ'}
                </button>
                <button className={btnSecondary + ' inline-flex items-center justify-center gap-2'} onClick={() => fileInputRef.current.click()}>
                  <UploadIcon className="h-4 w-4" /> อัปโหลดรูปถ่าย
                </button>
                {existingResult && (
                  <button type="button" className="text-xs font-semibold text-gray-500 mt-1" onClick={() => setShowRescan(false)}>
                    ← กลับไปดูผลเดิม
                  </button>
                )}
                <input type="file" accept="image/*" ref={fileInputRef} className="hidden" onChange={handleFileUpload} />
              </div>
            )}
            {cameraError && <div className="text-xs text-red-600 mt-2">{cameraError}</div>}

            {cameraOpen && (
          <div className="mt-2">
            <div className="relative rounded-lg overflow-hidden border border-gray-200 bg-black">
              <video ref={videoRef} autoPlay playsInline muted className="w-full block" />
              {featureFlags.liveDetect && (
                <>
                  <canvas ref={overlayCanvasRef} className="absolute inset-0 w-full h-full pointer-events-none" />
                  <div className={
                    'absolute top-2 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full text-xs font-bold shadow ' +
                    (liveReadyToCapture ? 'bg-green-600 text-white' : 'bg-black/60 text-white')
                  }>
                    {liveReadyToCapture
                      ? 'จัดกรอบพอดี — กำลังถ่าย...'
                      : liveTilt && liveTilt.tilt > TILT_MAX_DEG ? `มือถือเอียง ${Math.round(liveTilt.tilt)}° — ถือให้ขนานกับกระดาษ`
                      : liveQualityHint === 'blur' ? 'ภาพเบลอ — ถือกล้องให้นิ่งขึ้น'
                      : liveQualityHint === 'glare' ? 'แสงจ้าเกินไป — ลองหลบแสงสะท้อน'
                      : liveRotated ? 'กระดาษเอียงในภาพ — หมุนกล้อง/กระดาษให้ตรงมากขึ้น'
                      : liveThreeCorners ? 'เห็นจุดมุม 3 จาก 4 — ถ้ามุมกระดาษยับ/ถูกเย็บ กด "ถ่ายภาพ" ได้เลย'
                      : 'จัดกระดาษให้เห็นมุมทั้ง 4 ชัดเจน'}
                  </div>
                  {featureFlags.tiltGuide && liveTilt && <TiltLevel tilt={liveTilt} />}
                </>
              )}
            </div>
            {featureFlags.tiltGuide && tiltPermission === 'denied' && (
              <div className="mt-2 rounded-lg bg-amber-50 border border-amber-200 p-2.5 text-xs text-amber-800">
                <div className="font-semibold">ยังไม่ได้อนุญาตให้ใช้เซ็นเซอร์วัดการเอียง</div>
                <div className="mt-0.5">
                  สแกนได้ตามปกติ แต่จะไม่มีตัววัดระดับช่วยถือมือถือให้ตรง — กด &ldquo;ขออนุญาตอีกครั้ง&rdquo; แล้วเลือก &ldquo;อนุญาต&rdquo;
                  ถ้ากดแล้วไม่มีหน้าต่างถามขึ้นมา ให้ปิดแท็บนี้แล้วเปิดเว็บใหม่ (ถ้ายังไม่ถาม ให้ปิดแอป Safari แล้วเปิดใหม่)
                </div>
                <button type="button" className="mt-1.5 bg-white border border-amber-300 text-amber-800 px-2.5 py-1 rounded-md font-semibold hover:bg-amber-100" onClick={() => { startTiltSensor(); }}>
                  ขออนุญาตอีกครั้ง
                </button>
              </div>
            )}
            <div className="flex gap-2 mt-2.5">
              <button className={btn + ' flex-1 inline-flex items-center justify-center gap-2'} onClick={capturePhoto}>
                <CameraIcon className="h-5 w-5" /> ถ่ายภาพ
              </button>
              <button className={btnSecondary} onClick={closeCamera}>ยกเลิก</button>
            </div>
            {/* Only shown without liveDetect — with it on, the overlay pill
                on the video already gives the same guidance in real time,
                so this would just be a duplicate line of text underneath. */}
            {!featureFlags.liveDetect && (
              <div className="text-[11px] text-gray-500 mt-1.5">
                จัดกระดาษให้เห็นจุดดำทึบทั้ง 4 มุมชัดเจนในเฟรม แล้วกดถ่ายภาพ
              </div>
            )}
          </div>
        )}

        {scanImage && (
          <div className="mt-2">
            <div className={imgwrap + ' mb-3'} style={{ width: 220 }}>
              <img src={gradedImageUrl || scanImage} alt="ภาพกระดาษคำตอบ" />
            </div>

            {scanStage === 'processing' && <div className="text-sm text-gray-500">กำลังตรวจ...</div>}

            {scanResult && scanResult.error && (
              <div>
                <div className={pillBad + ' px-3 py-2 text-sm block mb-3'}>{scanResult.error}</div>
                <button className={btnSecondary + ' inline-flex items-center justify-center gap-2'} onClick={resetScan}>
                  <RefreshIcon className="h-4 w-4" /> ถ่ายใหม่
                </button>
              </div>
            )}

            {scanResult && !scanResult.error && (
              <div>
                <div className="grid grid-cols-4 gap-2 mb-3">
                  <div className={stat}><div className={statN}>{scanResult.earnedPoints}/{scanResult.totalPoints}</div><div className={statL}>คะแนน ({scanResult.score}%)</div></div>
                  <div className={stat}><div className={statN}>{scanResult.correct}/{scanResult.total}</div><div className={statL}>ข้อถูก</div></div>
                  <div className={stat}><div className={statN}>{scanResult.blank}</div><div className={statL}>ไม่ตอบ</div></div>
                  <div className={stat}><div className={statN}>{scanResult.ambiguous}</div><div className={statL}>ไม่ชัด</div></div>
                </div>
                <div className="text-xs text-gray-500 mb-3">
                  รหัสที่อ่านได้จากกระดาษ: <strong className="text-gray-700">{scanResult.decodedId}</strong>
                  {rapidMode && !studentId ? ' — ระบบจับคู่ชื่อให้อัตโนมัติจากรหัสนี้' : ' — ตรวจสอบว่าตรงกับนักเรียนที่เลือกไว้'}
                </div>
                {!savedResultId && (
                  <AnswerEditor
                    graded={scanResult.graded}
                    letters={choiceLetters(selectedQuiz.choiceScheme, selectedQuiz.numChoices)}
                    onPick={handleSetAnswer}
                  />
                )}
                {scanResult.qualityWarnings?.map(w => (
                  <div key={w} className={pillWarn + ' px-3 py-2 text-sm block mb-3'}>
                    ⚠ {QUALITY_WARNING_LABELS[w]}
                  </div>
                ))}
                {effectiveStudent && scannedStudentIds.has(effectiveStudent.id) && !savedResultId && (
                  <div className={pillWarn + ' px-3 py-2 text-sm block mb-3'}>
                    ⚠ {formatStudentName(effectiveStudent)} เคยถูกสแกนแล้ว — บันทึกซ้ำจะเพิ่มผลใหม่อีกรายการ
                  </div>
                )}

                {savedResultId ? (
                  <div className="flex items-center gap-3 flex-wrap">
                    <span className={pillOk}>บันทึกแล้ว</span>
                    <button className={btn + ' inline-flex items-center justify-center gap-2'} onClick={handleNextStudent}>
                      ถ่ายคนถัดไป <ArrowRightIcon className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <div className="flex gap-2 flex-wrap">
                    <button className={btn + ' inline-flex items-center justify-center gap-2'} onClick={handleSaveScanResult} disabled={savingResult || !effectiveStudent}>
                      {savingResult ? 'กำลังบันทึก...' : (<><SaveIcon className="h-4 w-4" /> บันทึกผล</>)}
                    </button>
                    <button className={btnSecondary + ' inline-flex items-center justify-center gap-2'} onClick={resetScan}>
                      <RefreshIcon className="h-4 w-4" /> ถ่ายใหม่
                    </button>
                  </div>
                )}
                {saveResultError && <div className="text-xs text-red-600 mt-2">{saveResultError}</div>}
              </div>
            )}
          </div>
        )}
          </>
        )}
      </div>

      <div className={card}>
        <div className="text-sm font-bold mb-2 flex items-center gap-1.5">
          <ClipboardListIcon className="h-4 w-4 text-gray-400" />
          สแกนแล้ว {roster.length}/{students.length} คน {loadingRoster && <span className="font-normal text-gray-500">(กำลังโหลด...)</span>}
        </div>
        {roster.length > 0 && (
          <div className="max-h-52 overflow-y-auto">
            {roster.map(r => (
              <div key={r.id} className="flex justify-between items-center text-xs py-1.5 border-b border-gray-100 last:border-b-0">
                <span>{r.students?.student_code} {formatStudentName(r.students)}</span>
                <span className="flex items-center gap-2">
                  <span>{r.total_correct}/{selectedQuiz.numQuestions} ({r.score}%)</span>
                  {r.photo_path && <button className={btnTiny} onClick={() => handleViewPhoto(r.photo_path)}>ดูรูป</button>}
                  <button className={btnTiny} onClick={() => handleDeleteResult(r.id, r.photo_path)}>ลบ</button>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Lets the teacher fix what the reader got wrong before saving — typically a
// bubble filled in pencil that glare washed out (read as blank/unclear), or
// a stray mark. Flagged questions (blank, unclear, already edited) are
// listed up front; "ดู/แก้ทุกข้อ" opens the whole sheet. A tap on the
// letter already chosen clears it.
function AnswerEditor({ graded, letters, onPick }) {
  const [showAll, setShowAll] = useState(false);
  const flagged = graded.filter(g => g.blank || g.ambiguous || g.edited);
  const rows = showAll ? graded : flagged;
  return (
    <div className="mb-3 rounded-lg border border-gray-200 p-3">
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="text-xs font-bold text-gray-700">
          {flagged.length ? `ตรวจข้อที่ระบบอ่านไม่ได้ (${flagged.length} ข้อ)` : 'ระบบอ่านได้ครบทุกข้อ'}
        </div>
        <button type="button" className={btnTiny} onClick={() => setShowAll(v => !v)}>
          {showAll ? 'ซ่อน' : 'ดู/แก้ทุกข้อ'}
        </button>
      </div>
      {flagged.length > 0 && !showAll && (
        <div className="text-[11px] text-gray-500 mb-2">เทียบกับภาพกระดาษด้านบน แล้วแตะตัวเลือกที่นักเรียนฝนจริง</div>
      )}
      <div className="max-h-72 overflow-y-auto">
        {rows.map(g => (
          <div key={g.question} className="flex items-center gap-2 py-1 border-b border-gray-100 last:border-b-0">
            <span className="w-10 text-xs font-semibold text-gray-600">ข้อ {g.question + 1}</span>
            <span className="flex gap-1 flex-wrap">
              {letters.map((label, ci) => {
                const on = g.choice === ci;
                return (
                  <button
                    key={ci}
                    type="button"
                    aria-pressed={on}
                    onClick={() => onPick(g.question, on ? null : ci)}
                    className={'min-w-9 px-2 py-1 rounded-md text-xs font-bold border ' + (on
                      ? (g.correct ? 'bg-green-600 text-white border-green-600' : 'bg-red-600 text-white border-red-600')
                      : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50')}
                  >{label}</button>
                );
              })}
            </span>
            <span className="text-[11px] text-gray-500">
              {g.ambiguous ? 'ไม่ชัด' : g.blank ? 'ไม่ตอบ' : g.edited ? 'แก้เอง' : ''}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// Shown in place of the capture buttons when the picked student already
// has a saved result — the score/photo/per-question breakdown a teacher
// actually wants when re-opening someone already marked "สแกนแล้ว", instead
// of being dropped straight back into "ถ่ายภาพกระดาษคำตอบ" as if nothing
// had been scanned yet. `result` is one row from listScanResultsForQuiz
// (aggregate total_correct/score + raw per-question `responses`, no stored
// earnedPoints/totalPoints), so the points-weighted total is recomputed
// here from `responses` against quiz.answerKey exactly like runScan does
// for a live scan.
function ScannedResultDetail({ result, quiz, photoUrl, onRescan, onDelete }) {
  const letters = choiceLetters(quiz.choiceScheme, quiz.numChoices);
  const byQuestion = new Map((result.responses || []).map(r => [r.question, r]));
  let earnedPoints = 0, totalPoints = 0, blank = 0, ambiguous = 0;
  const items = Array.from({ length: quiz.numQuestions }, (_, qi) => {
    const resp = byQuestion.get(qi);
    const entry = quiz.answerKey[qi];
    const correctChoices = entry?.choices || [];
    const points = entry?.points ?? 1;
    totalPoints += points;
    const isCorrect = !!resp && !resp.blank && !resp.ambiguous && correctChoices.includes(resp.choice);
    if (isCorrect) earnedPoints += points;
    if (!resp || resp.blank) blank++;
    if (resp?.ambiguous) ambiguous++;
    return {
      qi,
      isCorrect,
      chosenLabel: resp && !resp.blank && resp.choice != null ? (letters[resp.choice] ?? '?') : '-',
      correctLabel: correctChoices.map(c => letters[c] ?? '?').join('/'),
    };
  });

  return (
    <div>
      {photoUrl && (
        <div className={imgwrap + ' mb-3'} style={{ width: 220 }}>
          <img src={photoUrl} alt="ภาพกระดาษคำตอบที่สแกน" />
        </div>
      )}
      <div className="grid grid-cols-4 gap-2 mb-3">
        <div className={stat}><div className={statN}>{earnedPoints}/{totalPoints}</div><div className={statL}>คะแนน ({result.score}%)</div></div>
        <div className={stat}><div className={statN}>{result.total_correct}/{quiz.numQuestions}</div><div className={statL}>ข้อถูก</div></div>
        <div className={stat}><div className={statN}>{blank}</div><div className={statL}>ไม่ตอบ</div></div>
        <div className={stat}><div className={statN}>{ambiguous}</div><div className={statL}>ไม่ชัด</div></div>
      </div>
      <div className="text-xs text-gray-500 mb-2">สแกนเมื่อ {formatThaiDateTime(result.scanned_at)}</div>
      <div className="grid grid-cols-5 sm:grid-cols-8 gap-1.5 mb-4">
        {items.map(it => (
          <div
            key={it.qi}
            className={"rounded-lg border text-center py-1.5 " + (it.isCorrect ? 'border-green-200 bg-green-50' : 'border-red-200 bg-red-50')}
          >
            <div className="text-[10px] text-gray-500">ข้อ {it.qi + 1}</div>
            <div className={"text-sm font-bold " + (it.isCorrect ? 'text-green-700' : 'text-red-600')}>{it.chosenLabel}</div>
            {!it.isCorrect && <div className="text-[9px] text-gray-500">เฉลย {it.correctLabel}</div>}
          </div>
        ))}
      </div>
      <div className="flex gap-2 flex-wrap">
        <button className={btnSecondary + ' inline-flex items-center justify-center gap-2'} onClick={onRescan}>
          <RefreshIcon className="h-4 w-4" /> สแกนซ้ำ
        </button>
        <button className={btnSecondary + ' inline-flex items-center justify-center gap-2 text-red-600'} onClick={onDelete}>
          ลบผลนี้
        </button>
      </div>
    </div>
  );
}

function QuizHeader({ quiz, onChangeQuiz, scannedCount, totalCount }) {
  return (
    <div className="flex items-center justify-between gap-3 bg-white border border-gray-200 rounded-xl p-3">
      <div className="flex items-center gap-3 min-w-0">
        <div className="h-9 w-9 rounded-lg bg-gradient-to-br from-indigo-600 to-blue-500 text-white flex items-center justify-center shrink-0">
          <SheetIcon className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <div className="font-semibold text-gray-900 truncate">{quiz.title}</div>
          <div className="text-xs text-gray-500">{quiz.subjectName} (ชั้น {formatGradeRoom(quiz.gradeLevel, quiz.room)}) · สแกนแล้ว {scannedCount}/{totalCount}</div>
        </div>
      </div>
      <button className="text-xs font-semibold text-indigo-600 shrink-0" onClick={onChangeQuiz}>เปลี่ยนชุดข้อสอบ</button>
    </div>
  );
}

function SheetIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <path d="M9 8h6M9 12h6M9 16h3" />
    </svg>
  );
}

function PhotoIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 15-5-5L5 20" />
    </svg>
  );
}

function ZapIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z" />
    </svg>
  );
}

function ChevronRightIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

function CameraIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M4 7h3l1.5-2h7L17 7h3a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z" />
      <circle cx="12" cy="13" r="3.5" />
    </svg>
  );
}

function UploadIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M12 16V4M7 9l5-5 5 5" />
      <path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
    </svg>
  );
}

function SaveIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M5 4h11l3 3v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z" />
      <path d="M8 4v5h7V4M8 20v-6h8v6" />
    </svg>
  );
}

function ArrowRightIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}

function RefreshIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-15 6.7L3 16M3 21v-5h5" />
    </svg>
  );
}

function ClipboardListIcon(props) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="5" y="4" width="14" height="17" rx="2" />
      <path d="M9 3h6a1 1 0 0 1 1 1v1H8V4a1 1 0 0 1 1-1Z" />
      <path d="M9 12h6M9 16h4" />
    </svg>
  );
}
