"""
Sequential Video Runner for Gate ANPR Training Workbench.
=========================================================
Runs strictly ONE video at a time from `trainer_video_queue`.
Memory-safe streaming with bounded RAM/VRAM footprint.
Applies:
- Stage 0: Vehicle Gatekeeper (UVH-26 / YOLO11) to filter empty frames & non-vehicles
- Stage 1: Zoomed License Plate Detection inside vehicle crops
- Stage 2: Dual-Pass Indian License Plate OCR
- Per-Track Best-Frame Selection (sharpest image + highest OCR confidence)
- Perceptual dHash calculation
- Statutory Indian plate format validation
- Auto-Pause Gate: Video N marks READY_FOR_REVIEW upon completion; Video N+1 stays QUEUED.
"""

from __future__ import annotations

import asyncio
import gc
import json
import logging
import math
import os
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import cv2
import numpy as np
from sqlalchemy.orm import Session

from backend.app.config import BASE_DIR, MEDIA_ROOT
from backend.app.db import SessionLocal
from backend.app.models.trainer import (
    PlateQuality,
    TrainerDetection,
    TrainerDetectionStatus,
    TrainerVideoQueue,
    TrainerVideoStatus,
)
from backend.app.services.anpr.ocr_engine import get_default_ocr_session, run_dual_pass_ocr
from backend.app.services.anpr.vehicle_gatekeeper import VehicleDetection, VehicleGatekeeper

# Safely import anpr_hitl hashing and plate format checking
HITL_SRC = Path(BASE_DIR) / "research_track" / "hitl_anpr" / "src"
if str(HITL_SRC) not in sys.path:
    sys.path.insert(0, str(HITL_SRC))

try:
    from anpr_hitl.hashing import dhash as hitl_dhash
    from anpr_hitl.indian_plates import classify_plate, suggest_repairs
except ImportError:
    hitl_dhash = None
    classify_plate = None
    suggest_repairs = None

logger = logging.getLogger("campus_security.trainer.sequential_runner")

WEIGHTS_DIR = (Path(BASE_DIR) / "weights").resolve()
TRAINER_CROPS_ROOT = MEDIA_ROOT / "trainer_crops"


def fallback_dhash(img: np.ndarray) -> int:
    """Computes standard 64-bit difference hash from BGR image."""
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
    resized = cv2.resize(gray, (9, 8), interpolation=cv2.INTER_AREA)
    diff = resized[:, 1:] > resized[:, :-1]
    return int(sum(1 << i for i, v in enumerate(diff.flatten()) if v))


def compute_frame_dhash(img: np.ndarray) -> str:
    """Computes perceptual dHash string for an image."""
    try:
        if hitl_dhash is not None:
            return hex(hitl_dhash(img))
        return hex(fallback_dhash(img))
    except Exception:
        return hex(fallback_dhash(img))


def letterbox_image(image: np.ndarray, target_size: int = 640) -> Tuple[np.ndarray, float, int, int]:
    """Uniform resize with letterbox padding to (target_size, target_size)."""
    h, w = image.shape[:2]
    scale = min(target_size / float(w), target_size / float(h))
    nw, nh = int(round(w * scale)), int(round(h * scale))
    resized = cv2.resize(image, (nw, nh), interpolation=cv2.INTER_LINEAR)

    canvas = np.full((target_size, target_size, 3), 114, dtype=np.uint8)
    dx = (target_size - nw) // 2
    dy = (target_size - nh) // 2
    canvas[dy : dy + nh, dx : dx + nw] = resized
    return canvas, scale, dx, dy


def compute_laplacian_sharpness(img: np.ndarray) -> float:
    """Calculates image sharpness variance using the Laplacian operator."""
    if img is None or img.size == 0:
        return 0.0
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def iou(boxA: List[float], boxB: List[float]) -> float:
    """Computes IoU between two [x1, y1, x2, y2] bounding boxes."""
    xA = max(boxA[0], boxB[0])
    yA = max(boxA[1], boxB[1])
    xB = min(boxA[2], boxB[2])
    yB = min(boxA[3], boxB[3])

    interArea = max(0.0, xB - xA) * max(0.0, yB - yA)
    boxAArea = max(1e-5, (boxA[2] - boxA[0]) * (boxA[3] - boxA[1]))
    boxBArea = max(1e-5, (boxB[2] - boxB[0]) * (boxB[3] - boxB[1]))

    return interArea / float(boxAArea + boxBArea - interArea)


def sanitize_float(val: Any, default: float = 0.0) -> float:
    """Ensures a float is finite and in [0.0, 1.0], avoiding NaN or Inf."""
    try:
        f = float(val)
        if math.isnan(f) or math.isinf(f):
            return default
        return max(0.0, min(1.0, f))
    except Exception:
        return default


@dataclass
class CandidateCapture:
    frame_idx: int
    timestamp_ms: float
    frame_bgr: np.ndarray
    vehicle_bbox_norm: List[float]
    vehicle_crop_bgr: np.ndarray
    vehicle_class: str
    vehicle_conf: float
    plate_bbox_norm: Optional[List[float]]
    plate_crop_bgr: Optional[np.ndarray]
    plate_det_conf: float
    plate_text: str
    plate_ocr_conf: float
    sharpness: float
    overall_score: float


@dataclass
class ActiveTrack:
    track_id: str
    vehicle_class: str
    last_bbox: List[float]  # [x1, y1, x2, y2]
    last_seen_frame: int
    best_candidate: Optional[CandidateCapture] = None


class SequentialVideoRunner:
    """
    Sequential video processing engine for Gate ANPR training.
    Strictly runs one video at a time with auto-pause gate.
    """

    def __init__(self):
        self._is_processing = False
        self._current_video_id: Optional[int] = None
        self._cancel_requested = False
        self._progress: Dict[str, Any] = {
            "video_id": None,
            "status": "IDLE",
            "frames_processed": 0,
            "total_frames": 0,
            "tracks_found": 0,
            "fps": 0.0,
            "eta_seconds": 0.0,
        }
        self._gatekeeper: Optional[VehicleGatekeeper] = None
        self._det_session: Optional[Any] = None
        self._ocr_session: Optional[Any] = None

    @property
    def is_processing(self) -> bool:
        return self._is_processing

    @property
    def current_progress(self) -> Dict[str, Any]:
        return dict(self._progress)

    def request_cancel(self):
        self._cancel_requested = True
        self.reset_idle()

    def reset_idle(self):
        """Resets runner progress state back to IDLE."""
        self._is_processing = False
        self._current_video_id = None
        self._progress = {
            "video_id": None,
            "status": "IDLE",
            "frames_processed": 0,
            "total_frames": 0,
            "tracks_found": 0,
            "fps": 0.0,
            "eta_seconds": 0.0,
        }

    def _init_models(
        self,
        detector_weight_path: Optional[str] = None,
        ocr_weight_path: Optional[str] = None,
    ):
        """Initializes gatekeeper, plate detector, and OCR sessions safely."""
        # 1. Gatekeeper (UVH-26 or fallback)
        if self._gatekeeper is None:
            self._gatekeeper = VehicleGatekeeper()

        # 2. Plate detector
        target_det = None
        if detector_weight_path:
            p = Path(detector_weight_path)
            if not p.is_absolute():
                p = BASE_DIR / p
            if p.exists():
                target_det = p

        if target_det is None:
            # Look up standard candidates in weights
            candidates = [
                WEIGHTS_DIR / "yolo11n_plate_detector_finetuned.onnx",
                WEIGHTS_DIR / "yolo11n_plate_detector_fleet_best.onnx",
                WEIGHTS_DIR / "yolo11n_plate_detector_best.onnx",
            ]
            for c in candidates:
                if c.exists():
                    target_det = c
                    break

        if target_det and target_det.suffix == ".onnx":
            try:
                import onnxruntime as ort
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = 2
                opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                providers = ["CUDAExecutionProvider", "CPUExecutionProvider"] if "CUDAExecutionProvider" in ort.get_available_providers() else ["CPUExecutionProvider"]
                self._det_session = ort.InferenceSession(str(target_det), opts, providers=providers)
            except Exception as e:
                logger.warning("Could not load plate detector ONNX session: %s", e)
                self._det_session = None

        # 3. Plate OCR
        self._ocr_session = get_default_ocr_session()

    def process_video(
        self,
        video_id: int,
        frame_stride: int = 12,
        progress_callback: Optional[Callable[[Dict[str, Any]], None]] = None,
    ) -> Dict[str, Any]:
        """
        Executes sequential video processing for a queued video.
        Blocks until the video finishes, then leaves it in READY_FOR_REVIEW.
        """
        if self._is_processing:
            raise RuntimeError(f"Runner is already processing video {self._current_video_id}. Only one video can run at a time.")

        db: Session = SessionLocal()
        try:
            video: Optional[TrainerVideoQueue] = (
                db.query(TrainerVideoQueue)
                .filter(TrainerVideoQueue.id == video_id)
                .first()
            )
            if not video:
                raise ValueError(f"Video {video_id} not found in trainer queue.")

            # Resolve absolute video path
            vid_path = Path(video.video_path)
            if not vid_path.is_absolute():
                vid_path = BASE_DIR / vid_path

            if not vid_path.exists():
                video.status = TrainerVideoStatus.FAILED.value
                video.error_message = f"Video file not found at {vid_path}"
                db.commit()
                raise FileNotFoundError(f"Video file not found at {vid_path}")

            # Clean up any dangling PROCESSING states from interrupted runs
            db.query(TrainerVideoQueue).filter(
                TrainerVideoQueue.status == TrainerVideoStatus.PROCESSING.value,
                TrainerVideoQueue.id != video_id,
            ).update({"status": TrainerVideoStatus.QUEUED.value})
            db.commit()

            # Mark PROCESSING
            self._is_processing = True
            self._current_video_id = video_id
            self._cancel_requested = False

            video.status = TrainerVideoStatus.PROCESSING.value
            video.started_at = datetime.now(timezone.utc)
            video.error_message = None
            db.commit()

            # Initialize vision models
            self._init_models(video.active_detector_weight, video.active_ocr_weight)

            cap = cv2.VideoCapture(str(vid_path))
            if not cap.isOpened():
                raise RuntimeError(f"OpenCV could not open video: {vid_path}")

            total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            fps_source = cap.get(cv2.CAP_PROP_FPS) or 25.0
            video.total_frames = total_frames
            db.commit()

            self._progress = {
                "video_id": video_id,
                "status": "PROCESSING",
                "frames_processed": 0,
                "total_frames": total_frames,
                "tracks_found": 0,
                "fps": 0.0,
                "eta_seconds": 0.0,
            }

            active_tracks: Dict[str, ActiveTrack] = {}
            closed_tracks: List[ActiveTrack] = []
            next_track_idx = 1

            frame_idx = 0
            processed_count = 0
            start_wall_time = time.time()
            last_progress_time = start_wall_time

            # Ensure crops directory for this video
            video_crops_dir = TRAINER_CROPS_ROOT / f"video_{video_id}"
            frames_dir = video_crops_dir / "frames"
            veh_dir = video_crops_dir / "vehicles"
            plate_dir = video_crops_dir / "plates"
            for p in [frames_dir, veh_dir, plate_dir]:
                p.mkdir(parents=True, exist_ok=True)

            while True:
                if self._cancel_requested:
                    video.status = TrainerVideoStatus.FAILED.value
                    video.error_message = "Processing cancelled by user request."
                    db.commit()
                    break

                ret, frame_bgr = cap.read()
                if not ret or frame_bgr is None:
                    break

                frame_idx += 1
                if frame_idx % frame_stride != 0:
                    continue

                processed_count += 1
                img_h, img_w = frame_bgr.shape[:2]
                ts_ms = (frame_idx / fps_source) * 1000.0

                # -------------------------------------------------------------
                # Stage 0: Vehicle Gatekeeper (IISc AIM UVH-26)
                # -------------------------------------------------------------
                vehicle_dets: List[VehicleDetection] = []
                if self._gatekeeper is not None:
                    try:
                        vehicle_dets = self._gatekeeper.detect_vehicles(frame_bgr)
                    except Exception as e:
                        logger.warning("Gatekeeper error on frame %d: %s", frame_idx, e)

                # Skip frame if zero vehicles detected (empty campus space / background)
                if not vehicle_dets:
                    # Check track expiry for active tracks
                    for tid, trk in list(active_tracks.items()):
                        if frame_idx - trk.last_seen_frame > (frame_stride * 8):
                            closed_tracks.append(trk)
                            del active_tracks[tid]
                    continue

                # -------------------------------------------------------------
                # Track association (IoU on vehicle bboxes)
                # -------------------------------------------------------------
                matched_tracks = set()
                for v_det in vehicle_dets:
                    vx1, vy1, vx2, vy2 = v_det.bbox
                    norm_vbox = [
                        sanitize_float(vx1 / img_w),
                        sanitize_float(vy1 / img_h),
                        sanitize_float(vx2 / img_w),
                        sanitize_float(vy2 / img_h),
                    ]

                    # Match with existing active tracks
                    best_tid = None
                    best_iou = 0.25
                    for tid, trk in active_tracks.items():
                        if tid in matched_tracks:
                            continue
                        current_iou = iou([vx1, vy1, vx2, vy2], trk.last_bbox)
                        if current_iou > best_iou:
                            best_iou = current_iou
                            best_tid = tid

                    if best_tid is not None:
                        trk = active_tracks[best_tid]
                        trk.last_bbox = [vx1, vy1, vx2, vy2]
                        trk.last_seen_frame = frame_idx
                        matched_tracks.add(best_tid)
                    else:
                        tid_str = f"T{next_track_idx}"
                        next_track_idx += 1
                        trk = ActiveTrack(
                            track_id=tid_str,
                            vehicle_class=v_det.vehicle_class,
                            last_bbox=[vx1, vy1, vx2, vy2],
                            last_seen_frame=frame_idx,
                        )
                        active_tracks[tid_str] = trk
                        matched_tracks.add(tid_str)

                    # Extract zoomed vehicle crop
                    v_crop, crop_box = VehicleGatekeeper.crop_vehicle(frame_bgr, v_det.bbox, pad_pct=0.05)
                    if v_crop.size == 0 or v_crop.shape[0] < 20 or v_crop.shape[1] < 20:
                        continue

                    # ---------------------------------------------------------
                    # Stage 1: Zoomed License Plate Detection
                    # ---------------------------------------------------------
                    plate_bbox_norm: Optional[List[float]] = None
                    plate_crop_bgr: Optional[np.ndarray] = None
                    plate_det_conf = 0.0

                    if self._det_session is not None:
                        vh, vw = v_crop.shape[:2]
                        canvas, scale, dx, dy = letterbox_image(v_crop, 640)
                        canvas_rgb = cv2.cvtColor(canvas, cv2.COLOR_BGR2RGB)
                        inp = canvas_rgb.transpose(2, 0, 1)[np.newaxis, :, :, :].astype(np.float32) / 255.0

                        try:
                            det_out = self._det_session.run(None, {self._det_session.get_inputs()[0].name: inp})[0][0]
                            # Best plate candidate (tuned to 0.30 to balance high precision from hard negatives)
                            best_plate_score = 0.30
                            best_plate_coords = None
                            for col in range(det_out.shape[1]):
                                score = float(det_out[4, col])
                                if score >= best_plate_score:
                                    cx_pad, cy_pad, bw_pad, bh_pad = det_out[0:4, col]
                                    cx_orig = (cx_pad - dx) / scale
                                    cy_orig = (cy_pad - dy) / scale
                                    bw_orig = bw_pad / scale
                                    bh_orig = bh_pad / scale

                                    # Aspect ratio and size sanity checks
                                    aspect = bw_orig / max(1.0, bh_orig)
                                    if 0.9 <= aspect <= 6.5 and bw_orig > 16 and bh_orig > 8:
                                        best_plate_score = score
                                        best_plate_coords = (cx_orig, cy_orig, bw_orig, bh_orig)

                            if best_plate_coords is not None:
                                cx_orig, cy_orig, bw_orig, bh_orig = best_plate_coords
                                # Local vehicle coordinates
                                lx1 = max(0, int(cx_orig - bw_orig / 2))
                                ly1 = max(0, int(cy_orig - bh_orig / 2))
                                lx2 = min(vw, int(cx_orig + bw_orig / 2))
                                ly2 = min(vh, int(cy_orig + bh_orig / 2))

                                if lx2 > lx1 and ly2 > ly1:
                                    plate_crop_bgr = v_crop[ly1:ly2, lx1:lx2].copy()
                                    plate_det_conf = sanitize_float(best_plate_score)

                                    # Full frame coordinates
                                    px1, py1 = crop_box[0], crop_box[1]
                                    fx1 = px1 + lx1
                                    fy1 = py1 + ly1
                                    fx2 = px1 + lx2
                                    fy2 = py1 + ly2
                                    plate_bbox_norm = [
                                        sanitize_float(fx1 / img_w),
                                        sanitize_float(fy1 / img_h),
                                        sanitize_float(fx2 / img_w),
                                        sanitize_float(fy2 / img_h),
                                    ]
                        except Exception as e:
                            logger.warning("Plate detector error on frame %d: %s", frame_idx, e)

                    # ---------------------------------------------------------
                    # Stage 2: Dual-Pass OCR
                    # ---------------------------------------------------------
                    plate_text = ""
                    plate_ocr_conf = 0.0
                    sharpness = 0.0

                    if plate_crop_bgr is not None and plate_crop_bgr.size > 0:
                        try:
                            plate_text, ocr_c, _ = run_dual_pass_ocr(
                                plate_crop_bgr,
                                ocr_session=self._ocr_session,
                            )
                            plate_ocr_conf = sanitize_float(ocr_c)
                            sharpness = compute_laplacian_sharpness(plate_crop_bgr)
                        except Exception as e:
                            logger.warning("OCR error on frame %d: %s", frame_idx, e)
                    else:
                        sharpness = compute_laplacian_sharpness(v_crop)

                    # Calculate overall score for candidate selection
                    # (Weight OCR readability and plate detection confidence)
                    overall_score = (
                        (plate_ocr_conf * 3.0)
                        + (plate_det_conf * 1.5)
                        + min(1.0, sharpness / 500.0)
                    )

                    candidate = CandidateCapture(
                        frame_idx=frame_idx,
                        timestamp_ms=ts_ms,
                        frame_bgr=frame_bgr.copy(),
                        vehicle_bbox_norm=norm_vbox,
                        vehicle_crop_bgr=v_crop.copy(),
                        vehicle_class=v_det.vehicle_class,
                        vehicle_conf=sanitize_float(v_det.confidence),
                        plate_bbox_norm=plate_bbox_norm,
                        plate_crop_bgr=plate_crop_bgr,
                        plate_det_conf=plate_det_conf,
                        plate_text=plate_text,
                        plate_ocr_conf=plate_ocr_conf,
                        sharpness=sharpness,
                        overall_score=overall_score,
                    )

                    if trk.best_candidate is None or overall_score > trk.best_candidate.overall_score:
                        trk.best_candidate = candidate

                # Periodically update progress
                now = time.time()
                if now - last_progress_time >= 1.0:
                    elapsed = max(0.001, now - start_wall_time)
                    cur_fps = processed_count / elapsed
                    if total_frames > 0:
                        remaining_frames = max(0, total_frames - frame_idx)
                        eta = (remaining_frames / max(1, frame_stride)) / max(0.1, cur_fps)
                    else:
                        eta = 0.0

                    self._progress = {
                        "video_id": video_id,
                        "status": "PROCESSING",
                        "frames_processed": frame_idx,
                        "total_frames": total_frames if total_frames > 0 else frame_idx,
                        "tracks_found": len(active_tracks) + len(closed_tracks),
                        "fps": round(cur_fps, 1),
                        "eta_seconds": round(eta, 1),
                    }
                    video.processed_frames = frame_idx
                    if total_frames <= 0:
                        video.total_frames = frame_idx
                    db.commit()

                    if progress_callback:
                        progress_callback(self._progress)
                    last_progress_time = now

                    # Memory hygiene
                    gc.collect()

            cap.release()

            # For unindexed streams (.ts dashcam files), finalize total frame count
            if total_frames <= 0:
                total_frames = frame_idx
                video.total_frames = frame_idx
                db.commit()

            # Merge all tracks
            all_tracks = list(active_tracks.values()) + closed_tracks

            # Write out best candidate per track to disk and PostgreSQL
            saved_detections = 0
            for trk in all_tracks:
                cand = trk.best_candidate
                if cand is None:
                    continue

                # 1. Save frame image to disk
                frame_file = frames_dir / f"frame_{cand.frame_idx}.jpg"
                cv2.imwrite(str(frame_file), cand.frame_bgr)
                rel_frame_path = str(frame_file.relative_to(BASE_DIR))

                # 2. Save vehicle crop to disk
                veh_file = veh_dir / f"veh_{trk.track_id}_{cand.frame_idx}.jpg"
                cv2.imwrite(str(veh_file), cand.vehicle_crop_bgr)
                rel_veh_path = str(veh_file.relative_to(BASE_DIR))

                # 3. Save plate crop to disk if available
                rel_plate_path = None
                if cand.plate_crop_bgr is not None and cand.plate_crop_bgr.size > 0:
                    plate_file = plate_dir / f"plate_{trk.track_id}_{cand.frame_idx}.jpg"
                    cv2.imwrite(str(plate_file), cand.plate_crop_bgr)
                    rel_plate_path = str(plate_file.relative_to(BASE_DIR))

                # 4. Compute perceptual dHash
                frame_dhash = compute_frame_dhash(cand.frame_bgr)

                # 5. Check Indian plate validity
                is_indian_valid = False
                if classify_plate is not None and cand.plate_text:
                    try:
                        res = classify_plate(cand.plate_text)
                        is_indian_valid = bool(res.valid)
                    except Exception:
                        is_indian_valid = False

                # 6. Determine initial plate quality
                if not cand.plate_text or cand.plate_text == "NIL" or rel_plate_path is None:
                    quality = PlateQuality.NO_PLATE.value
                elif cand.plate_ocr_conf < 0.45 or cand.sharpness < 60.0:
                    quality = PlateQuality.BLURRY.value
                else:
                    quality = PlateQuality.READABLE.value

                detection = TrainerDetection(
                    video_id=video_id,
                    track_id=trk.track_id,
                    frame_index=cand.frame_idx,
                    timestamp_ms=cand.timestamp_ms,
                    frame_dhash=frame_dhash,
                    frame_image_path=rel_frame_path,
                    vehicle_crop_path=rel_veh_path,
                    plate_crop_path=rel_plate_path,
                    pred_vehicle_class=cand.vehicle_class,
                    pred_vehicle_conf=cand.vehicle_conf,
                    pred_vehicle_bbox=cand.vehicle_bbox_norm,
                    pred_plate_bbox=cand.plate_bbox_norm,
                    pred_plate_det_conf=cand.plate_det_conf,
                    pred_plate_text=cand.plate_text,
                    pred_plate_ocr_conf=cand.plate_ocr_conf,
                    status=TrainerDetectionStatus.PENDING.value,
                    gt_vehicle_class=cand.vehicle_class,
                    gt_vehicle_bbox=cand.vehicle_bbox_norm,
                    gt_plate_bbox=cand.plate_bbox_norm,
                    gt_plate_text=cand.plate_text,
                    plate_quality=quality,
                    is_indian_plate_format=is_indian_valid,
                    synced_to_dataset=False,
                )
                db.add(detection)
                saved_detections += 1

            # Auto-Pause Gate: Mark video READY_FOR_REVIEW and pause!
            # Video N+1 stays QUEUED.
            video.status = TrainerVideoStatus.READY_FOR_REVIEW.value
            video.processed_frames = total_frames
            video.detections_count = saved_detections
            video.completed_at = datetime.now(timezone.utc)
            db.commit()

            self._progress = {
                "video_id": video_id,
                "status": "READY_FOR_REVIEW",
                "frames_processed": total_frames,
                "total_frames": total_frames,
                "tracks_found": saved_detections,
                "fps": 0.0,
                "eta_seconds": 0.0,
            }

            if progress_callback:
                progress_callback(self._progress)

            logger.info("Video %d complete: %d detections created. Paused for review.", video_id, saved_detections)

            return {
                "video_id": video_id,
                "status": "READY_FOR_REVIEW",
                "total_frames": total_frames,
                "detections_count": saved_detections,
            }

        except Exception as e:
            logger.exception("Sequential video runner failed on video %d: %s", video_id, e)
            video = db.query(TrainerVideoQueue).filter(TrainerVideoQueue.id == video_id).first()
            if video:
                video.status = TrainerVideoStatus.FAILED.value
                video.error_message = str(e)
                db.commit()
            raise
        finally:
            self._is_processing = False
            self._current_video_id = None
            db.close()
            gc.collect()


# Global singleton runner
video_runner = SequentialVideoRunner()
