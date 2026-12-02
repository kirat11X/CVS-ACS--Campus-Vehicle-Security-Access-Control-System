"""
FastAPI Router for Gate ANPR Training Workbench.
================================================
Namespace: /trainer/*
Strictly isolated from live campus production tables and webhooks.
Provides:
- Sequential Video Queue & Runner with Auto-Pause Gate
- Live Progress and Logs via SSE
- Post-Video Review & Edit API with atomic photo re-cropping
- Transactional PostgreSQL + Disk sync
- Training Orchestrator (Local GPU RTX 4050 & AWS EC2 Spot)
- Model Promotion & Accuracy Telemetry
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import FileResponse, Response, StreamingResponse
from sqlalchemy.orm import Session

from backend.app.config import BASE_DIR, MEDIA_ROOT
from backend.app.db import SessionLocal
from backend.app.models.enums import GateStatus
from backend.app.models.gate import Gate
from backend.app.models.trainer import (
    PlateQuality,
    TrainerDetection,
    TrainerDetectionStatus,
    TrainerJob,
    TrainerJobStatus,
    TrainerJobTarget,
    TrainerJobType,
    TrainerVideoQueue,
    TrainerVideoStatus,
)
from backend.app.schemas.trainer import (
    DatasetStatsResponse,
    DetectionRecropRequest,
    DetectionResponse,
    DetectionUpdate,
    FolderQueueRequest,
    FolderQueueResponse,
    FolderScanResponse,
    StartTrainingRequest,
    SyncResponse,
    TrainingJobResponse,
    VideoQueueCreate,
    VideoQueueReorder,
    VideoQueueResponse,
    VideoReviewSummaryResponse,
)
from backend.app.services.trainer.sequential_runner import video_runner
from backend.app.services.trainer.sync_engine import (
    OCR_TRAIN_CSV,
    OCR_VAL_CSV,
    YOLO_DATA_YAML,
    YOLO_DIR,
    SyncEngine,
    ensure_trainer_directories,
)
from backend.app.services.trainer.training_orchestrator import training_orchestrator

logger = logging.getLogger("campus_security.trainer.router")

router = APIRouter(prefix="/trainer", tags=["Trainer Workbench"])


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def make_media_url(rel_path: Optional[str]) -> Optional[str]:
    """Generates an API media URL for a relative file path."""
    if not rel_path:
        return None
    clean = rel_path.strip().replace("\\", "/")
    return f"/trainer/media/{clean}"


def detection_to_response(det: TrainerDetection) -> DetectionResponse:
    """Enriches TrainerDetection with media URLs."""
    ts_v = int(det.updated_at.timestamp()) if det.updated_at else int(time.time())
    return DetectionResponse(
        id=det.id,
        video_id=det.video_id,
        track_id=det.track_id,
        frame_index=det.frame_index,
        timestamp_ms=det.timestamp_ms,
        frame_dhash=det.frame_dhash,
        frame_image_path=det.frame_image_path,
        vehicle_crop_path=det.vehicle_crop_path,
        plate_crop_path=det.plate_crop_path,
        pred_vehicle_class=det.pred_vehicle_class,
        pred_vehicle_conf=det.pred_vehicle_conf,
        pred_vehicle_bbox=det.pred_vehicle_bbox,
        pred_plate_bbox=det.pred_plate_bbox,
        pred_plate_det_conf=det.pred_plate_det_conf,
        pred_plate_text=det.pred_plate_text,
        pred_plate_ocr_conf=det.pred_plate_ocr_conf,
        status=det.status,
        gt_vehicle_class=det.gt_vehicle_class,
        gt_vehicle_bbox=det.gt_vehicle_bbox,
        gt_plate_bbox=det.gt_plate_bbox,
        gt_plate_text=det.gt_plate_text,
        plate_quality=det.plate_quality,
        is_indian_plate_format=det.is_indian_plate_format,
        synced_to_dataset=det.synced_to_dataset,
        created_at=det.created_at,
        updated_at=det.updated_at,
        frame_image_url=f"{make_media_url(det.frame_image_path)}?v={ts_v}",
        vehicle_crop_url=f"{make_media_url(det.vehicle_crop_path)}?v={ts_v}" if det.vehicle_crop_path else None,
        plate_crop_url=f"{make_media_url(det.plate_crop_path)}?v={ts_v}" if det.plate_crop_path else None,
    )


# =============================================================================
# 0. Media / Photo Serving Endpoint
# =============================================================================

@router.get("/media/{file_path:path}")
def serve_trainer_media(file_path: str):
    """
    Serves frame images, vehicle crops, plate crops, and dataset artifacts.
    Enforces security: restricts to repository root subpaths.
    """
    clean_path = Path(file_path).as_posix().lstrip("/")
    abs_path = (BASE_DIR / clean_path).resolve()

    # Safety: ensure path stays inside BASE_DIR
    if not str(abs_path).startswith(str(BASE_DIR)):
        raise HTTPException(status_code=403, detail="Access denied.")

    if not abs_path.exists() or not abs_path.is_file():
        raise HTTPException(status_code=404, detail="Media file not found.")

    media_type = "image/jpeg"
    if abs_path.suffix.lower() == ".png":
        media_type = "image/png"
    elif abs_path.suffix.lower() == ".txt" or abs_path.suffix.lower() == ".csv":
        media_type = "text/plain"
    elif abs_path.suffix.lower() == ".yaml" or abs_path.suffix.lower() == ".yml":
        media_type = "text/yaml"

    return FileResponse(abs_path, media_type=media_type, headers={"Cache-Control": "no-cache"})


@router.get("/gates")
def list_trainer_gates(db: Session = Depends(get_db)):
    """Returns campus gates with locations for easy selection."""
    gates = db.query(Gate).filter(Gate.status == GateStatus.ACTIVE).all()
    results = [
        {"id": g.id, "name": g.name, "location": g.location or g.name}
        for g in gates
    ]
    # Ensure prominent main gates are listed at top
    known_defaults = [
        {"id": "GATE_1", "name": "Main North Gate", "location": "North Perimeter Main Entrance"},
        {"id": "GATE_2", "name": "South Gate", "location": "Sector South Perimeter"},
        {"id": "GATE_3", "name": "Hostel East Gate", "location": "Hostel Sector Perimeter"},
    ]
    existing_ids = {r["id"] for r in results}
    for kd in known_defaults:
        if kd["id"] not in existing_ids:
            results.insert(0, kd)
    return {"gates": results}


@router.post("/upload", response_model=VideoQueueResponse, status_code=status.HTTP_201_CREATED)
async def upload_training_video(
    file: UploadFile = File(...),
    gate_id: str = Form("GATE_1"),
    db: Session = Depends(get_db),
):
    """
    Uploads a video directly from the user's computer and adds it to the sequential training queue.
    """
    import cv2
    import time

    upload_dir = MEDIA_ROOT / "trainer_uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

    filename = Path(file.filename or "uploaded_gate_video.mp4").name
    dest_path = upload_dir / filename
    if dest_path.exists():
        stem = dest_path.stem
        ext = dest_path.suffix
        dest_path = upload_dir / f"{stem}_{int(time.time())}{ext}"

    # Stream save file chunks safely
    with open(dest_path, "wb") as f_out:
        while chunk := await file.read(1024 * 1024):
            f_out.write(chunk)

    # Determine sequence order
    last = (
        db.query(TrainerVideoQueue)
        .order_by(TrainerVideoQueue.sequence_order.desc())
        .first()
    )
    seq_order = (last.sequence_order + 1) if last else 1

    rel_path = str(dest_path.relative_to(BASE_DIR)) if dest_path.is_relative_to(BASE_DIR) else str(dest_path)

    total_frames = 0
    try:
        cap = cv2.VideoCapture(str(dest_path))
        if cap.isOpened():
            total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            cap.release()
    except Exception:
        pass

    item = TrainerVideoQueue(
        sequence_order=seq_order,
        gate_id=gate_id,
        video_path=rel_path,
        video_filename=dest_path.name,
        status=TrainerVideoStatus.QUEUED.value,
        total_frames=total_frames,
        active_detector_weight="weights/yolo11n_plate_detector_finetuned.onnx",
        active_ocr_weight="weights/indian_plate_crnn_best.onnx",
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    return item


@router.get("/available-videos")
def list_available_videos():
    """
    Lists sample gate videos from TRAINING_VIDEOS/ for easy queueing.
    """
    vids_dir = BASE_DIR / "TRAINING_VIDEOS"
    results = []
    if vids_dir.exists():
        for f in sorted(vids_dir.glob("*.mp4")):
            size_mb = round(f.stat().st_size / (1024 * 1024), 1)
            results.append({
                "filename": f.name,
                "relative_path": str(f.relative_to(BASE_DIR)),
                "size_mb": size_mb,
            })
    return {"videos": results}


# =============================================================================
# 1. Video Queue & Sequential Runner Endpoints
# =============================================================================

@router.get("/queue", response_model=List[VideoQueueResponse])
def get_video_queue(db: Session = Depends(get_db)):
    """Returns all queued videos sorted by sequence_order."""
    return (
        db.query(TrainerVideoQueue)
        .order_by(TrainerVideoQueue.sequence_order.asc(), TrainerVideoQueue.id.asc())
        .all()
    )


@router.post("/queue", response_model=VideoQueueResponse, status_code=status.HTTP_201_CREATED)
def add_video_to_queue(payload: VideoQueueCreate, db: Session = Depends(get_db)):
    """Adds a video to the sequential queue."""
    vid_path = Path(payload.video_path)
    abs_path = vid_path if vid_path.is_absolute() else BASE_DIR / vid_path
    if not abs_path.exists():
        raise HTTPException(status_code=400, detail=f"Video file does not exist: {payload.video_path}")

    # Determine sequence order if not specified
    seq_order = payload.sequence_order
    if seq_order is None:
        last = (
            db.query(TrainerVideoQueue)
            .order_by(TrainerVideoQueue.sequence_order.desc())
            .first()
        )
        seq_order = (last.sequence_order + 1) if last else 1

    # Default active weights from repository if not provided
    det_w = payload.active_detector_weight or "weights/yolo11n_plate_detector_finetuned.onnx"
    ocr_w = payload.active_ocr_weight or "weights/indian_plate_crnn_best.onnx"

    rel_video_path = str(abs_path.relative_to(BASE_DIR)) if abs_path.is_relative_to(BASE_DIR) else str(abs_path)

    item = TrainerVideoQueue(
        sequence_order=seq_order,
        gate_id=payload.gate_id,
        video_path=rel_video_path,
        video_filename=abs_path.name,
        status=TrainerVideoStatus.QUEUED.value,
        active_detector_weight=det_w,
        active_ocr_weight=ocr_w,
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    return item


SUPPORTED_VIDEO_EXTS = {".ts", ".mp4", ".avi", ".mov", ".mkv", ".webm"}


def _natural_sort_key(p: Path):
    import re
    return [int(c) if c.isdigit() else c.lower() for c in re.split(r"(\d+)", p.name)]


def _find_video_files(dir_path: Path, recursive: bool = False) -> List[Path]:
    files: List[Path] = []
    if recursive:
        for p in dir_path.rglob("*"):
            if p.is_file() and p.suffix.lower() in SUPPORTED_VIDEO_EXTS:
                files.append(p)
    else:
        for p in dir_path.iterdir():
            if p.is_file() and p.suffix.lower() in SUPPORTED_VIDEO_EXTS:
                files.append(p)
    files.sort(key=_natural_sort_key)
    return files


@router.get("/queue/scan-folder", response_model=FolderScanResponse)
def scan_video_folder(
    folder_path: str = Query(..., description="Absolute or relative path to folder"),
    recursive: bool = Query(False, description="Scan subfolders recursively"),
):
    """
    Scans a directory for supported video files (.ts, .mp4, .mkv, .avi, etc.)
    sorted naturally for sequential training.
    """
    p = Path(folder_path)
    abs_path = p if p.is_absolute() else BASE_DIR / p
    if not abs_path.exists():
        raise HTTPException(status_code=404, detail=f"Folder not found: {folder_path}")
    if not abs_path.is_dir():
        raise HTTPException(status_code=400, detail=f"Path is a file, not a directory: {folder_path}")

    video_files = _find_video_files(abs_path, recursive=recursive)
    results = []
    for f in video_files:
        try:
            sz = round(f.stat().st_size / (1024 * 1024), 2)
        except Exception:
            sz = 0.0
        rel = str(f.relative_to(BASE_DIR)) if f.is_relative_to(BASE_DIR) else str(f)
        results.append({
            "filename": f.name,
            "relative_path": rel,
            "size_mb": sz,
        })

    return {
        "folder_path": str(abs_path),
        "total_videos": len(results),
        "videos": results,
    }


@router.post("/queue/add-folder", response_model=FolderQueueResponse)
def add_folder_to_queue(payload: FolderQueueRequest, db: Session = Depends(get_db)):
    """
    Scans a directory and adds all contained video files sequentially to the training queue.
    """
    p = Path(payload.folder_path)
    abs_path = p if p.is_absolute() else BASE_DIR / p
    if not abs_path.exists():
        raise HTTPException(status_code=404, detail=f"Folder not found: {payload.folder_path}")
    if not abs_path.is_dir():
        raise HTTPException(status_code=400, detail=f"Path is not a directory: {payload.folder_path}")

    video_files = _find_video_files(abs_path, recursive=payload.recursive)
    if not video_files:
        raise HTTPException(status_code=400, detail=f"No video files (.ts, .mp4, .mkv, etc.) found in {payload.folder_path}")

    # Determine starting sequence order
    last = (
        db.query(TrainerVideoQueue)
        .order_by(TrainerVideoQueue.sequence_order.desc())
        .first()
    )
    current_order = (last.sequence_order + 1) if last else 1

    det_w = payload.active_detector_weight or "weights/yolo11n_plate_detector_finetuned.onnx"
    ocr_w = payload.active_ocr_weight or "weights/indian_plate_crnn_best.onnx"

    created_items = []
    for f in video_files:
        rel_video_path = str(f.relative_to(BASE_DIR)) if f.is_relative_to(BASE_DIR) else str(f)
        item = TrainerVideoQueue(
            sequence_order=current_order,
            gate_id=payload.gate_id,
            video_path=rel_video_path,
            video_filename=f.name,
            status=TrainerVideoStatus.QUEUED.value,
            active_detector_weight=det_w,
            active_ocr_weight=ocr_w,
        )
        db.add(item)
        current_order += 1
        created_items.append(item)

    db.commit()
    for item in created_items:
        db.refresh(item)

    return {
        "status": "ok",
        "folder_path": str(abs_path),
        "videos_added": len(created_items),
        "items": created_items,
    }


@router.post("/queue/reorder")
def reorder_video_queue(payload: VideoQueueReorder, db: Session = Depends(get_db)):
    """Updates sequence order for a list of video IDs."""
    for idx, vid_id in enumerate(payload.video_ids, start=1):
        v = db.query(TrainerVideoQueue).filter(TrainerVideoQueue.id == vid_id).first()
        if v:
            v.sequence_order = idx
    db.commit()
    return {"status": "ok", "message": "Queue reordered successfully."}


@router.delete("/queue/{video_id}")
def delete_video_from_queue(video_id: int, db: Session = Depends(get_db)):
    """Deletes a video and its detection records from the training queue."""
    v = db.query(TrainerVideoQueue).filter(TrainerVideoQueue.id == video_id).first()
    if not v:
        raise HTTPException(status_code=404, detail="Video not found in queue.")
    db.delete(v)
    db.commit()
    return {"status": "ok", "deleted_video_id": video_id}


@router.post("/run/next")
def run_next_video(video_id: Optional[int] = None, frame_stride: int = 12, db: Session = Depends(get_db)):
    """
    Triggers execution of the next QUEUED video (or specific video_id).
    Strictly runs one video at a time.
    """
    if video_runner.is_processing:
        raise HTTPException(
            status_code=409,
            detail=f"Runner is currently busy with video. Complete or cancel it first.",
        )

    target_video = None
    if video_id is not None:
        target_video = db.query(TrainerVideoQueue).filter(TrainerVideoQueue.id == video_id).first()
    else:
        target_video = (
            db.query(TrainerVideoQueue)
            .filter(TrainerVideoQueue.status == TrainerVideoStatus.QUEUED.value)
            .order_by(TrainerVideoQueue.sequence_order.asc())
            .first()
        )

    if not target_video:
        raise HTTPException(status_code=404, detail="No queued video available to run.")

    vid_id_to_run = target_video.id

    # Launch processing in background thread
    t = threading.Thread(
        target=video_runner.process_video,
        args=(vid_id_to_run, frame_stride),
        daemon=True,
    )
    t.start()

    return {
        "status": "STARTED",
        "video_id": vid_id_to_run,
        "video_filename": target_video.video_filename,
    }


@router.get("/run/progress")
def get_run_progress():
    """Returns current runner progress."""
    return video_runner.current_progress


@router.get("/run/events")
async def stream_run_events(request: Request):
    """
    Server-Sent Events (SSE) endpoint streaming runner progress updates in real-time.
    """
    async def event_generator():
        last_sent = None
        while True:
            if await request.is_disconnected():
                break

            progress = video_runner.current_progress
            if progress != last_sent:
                data = json.dumps(progress)
                yield f"data: {data}\n\n"
                last_sent = dict(progress)

            await asyncio.sleep(0.5)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/run/cancel")
def cancel_running_video(db: Session = Depends(get_db)):
    """Cancels active video processing and resets any stuck video states."""
    video_runner.request_cancel()
    db.query(TrainerVideoQueue).filter(
        TrainerVideoQueue.status == TrainerVideoStatus.PROCESSING.value
    ).update({"status": TrainerVideoStatus.QUEUED.value})
    db.commit()
    return {"status": "CANCELLED", "message": "Video processing cancelled."}


# =============================================================================
# 2. Detections & Post-Video Review Endpoints
# =============================================================================

@router.post("/videos/{video_id}/add-frame", response_model=DetectionResponse)
def add_custom_frame_to_video(
    video_id: int,
    frame_index: int = Query(0, description="Frame index to capture from video"),
    db: Session = Depends(get_db),
):
    """
    Captures an arbitrary frame from the video so the user can manually annotate
    missed vehicles or plates.
    """
    import cv2
    import time

    video = db.query(TrainerVideoQueue).filter(TrainerVideoQueue.id == video_id).first()
    if not video:
        raise HTTPException(status_code=404, detail="Video not found.")

    # Acknowledge review and clear runner state back to IDLE
    if video_runner.current_progress.get("video_id") == video_id:
        video_runner.reset_idle()

    vid_path = Path(video.video_path)
    if not vid_path.is_absolute():
        vid_path = BASE_DIR / vid_path

    if not vid_path.exists():
        raise HTTPException(status_code=404, detail=f"Video file missing: {vid_path}")

    cap = cv2.VideoCapture(str(vid_path))
    cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, frame_index))
    ret, frame = cap.read()
    cap.release()

    if not ret or frame is None:
        raise HTTPException(status_code=400, detail=f"Could not read frame {frame_index} from video.")

    video_crops_dir = MEDIA_ROOT / "trainer_crops" / f"video_{video_id}"
    frames_dir = video_crops_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    frame_file = frames_dir / f"frame_custom_{frame_index}_{int(time.time())}.jpg"
    cv2.imwrite(str(frame_file), frame)
    rel_frame_path = str(frame_file.relative_to(BASE_DIR))

    from backend.app.services.trainer.sequential_runner import compute_frame_dhash
    frame_dhash = compute_frame_dhash(frame)

    det = TrainerDetection(
        video_id=video_id,
        track_id=f"MANUAL_{frame_index}",
        frame_index=frame_index,
        timestamp_ms=0.0,
        frame_dhash=frame_dhash,
        frame_image_path=rel_frame_path,
        pred_vehicle_class="car",
        gt_vehicle_class="car",
        status=TrainerDetectionStatus.PENDING.value,
        plate_quality=PlateQuality.NO_PLATE.value,
        is_indian_plate_format=False,
        synced_to_dataset=False,
    )
    db.add(det)
    video.detections_count = (video.detections_count or 0) + 1
    db.commit()
    db.refresh(det)
    return detection_to_response(det)


@router.get("/videos/{video_id}/detections", response_model=VideoReviewSummaryResponse)
def get_video_detections(
    video_id: int,
    status_filter: Optional[str] = None,
    vehicle_class_filter: Optional[str] = None,
    sort_by: str = "order",  # order, conf_asc, conf_desc
    db: Session = Depends(get_db),
):
    """
    Returns all detection proposals for a finished video with summary telemetry.
    """
    video = db.query(TrainerVideoQueue).filter(TrainerVideoQueue.id == video_id).first()
    if not video:
        raise HTTPException(status_code=404, detail="Video not found.")

    # Acknowledge review and clear runner state back to IDLE
    if video_runner.current_progress.get("video_id") == video_id:
        video_runner.reset_idle()

    query = db.query(TrainerDetection).filter(TrainerDetection.video_id == video_id)

    if status_filter:
        query = query.filter(TrainerDetection.status == status_filter.upper())
    if vehicle_class_filter:
        query = query.filter(
            (TrainerDetection.gt_vehicle_class == vehicle_class_filter)
            | (TrainerDetection.pred_vehicle_class == vehicle_class_filter)
        )

    all_dets = query.all()

    # Calculate summary metrics
    total = len(all_dets)
    pending = sum(1 for d in all_dets if d.status == TrainerDetectionStatus.PENDING.value)
    approved = sum(1 for d in all_dets if d.status == TrainerDetectionStatus.APPROVED.value)
    edited = sum(1 for d in all_dets if d.status == TrainerDetectionStatus.EDITED.value)
    fps = sum(1 for d in all_dets if d.status == TrainerDetectionStatus.FALSE_POSITIVE.value)
    deleted = sum(1 for d in all_dets if d.status == TrainerDetectionStatus.DELETED.value)

    # Telemetry estimates
    class_correct = 0
    plate_matches = 0
    non_fp_count = max(1, total - fps - deleted)

    for d in all_dets:
        if d.status in (TrainerDetectionStatus.FALSE_POSITIVE.value, TrainerDetectionStatus.DELETED.value):
            continue
        if (d.pred_vehicle_class or "").lower() == (d.gt_vehicle_class or "").lower():
            class_correct += 1
        p_p = (d.pred_plate_text or "").replace(" ", "").upper()
        p_g = (d.gt_plate_text or "").replace(" ", "").upper()
        if p_p and p_g and p_p == p_g:
            plate_matches += 1

    est_class_acc = round((class_correct / non_fp_count) * 100.0, 1)
    est_plate_acc = round((plate_matches / non_fp_count) * 100.0, 1)
    est_fp_rate = round((fps / max(1, total)) * 100.0, 1)

    # Sort items
    if sort_by == "conf_asc":
        all_dets.sort(key=lambda d: d.pred_plate_ocr_conf or 0.0)
    elif sort_by == "conf_desc":
        all_dets.sort(key=lambda d: d.pred_plate_ocr_conf or 0.0, reverse=True)
    else:
        all_dets.sort(key=lambda d: d.frame_index)

    det_responses = [detection_to_response(d) for d in all_dets]

    return VideoReviewSummaryResponse(
        video_id=video_id,
        video_filename=video.video_filename,
        status=video.status,
        total_detections=total,
        pending_count=pending,
        approved_count=approved,
        edited_count=edited,
        false_positive_count=fps,
        deleted_count=deleted,
        estimated_class_acc_pct=est_class_acc,
        estimated_plate_match_pct=est_plate_acc,
        estimated_fp_rate_pct=est_fp_rate,
        detections=det_responses,
    )


@router.patch("/detections/{detection_id}", response_model=DetectionResponse)
def update_detection(
    detection_id: int,
    payload: DetectionUpdate,
    db: Session = Depends(get_db),
):
    """
    Updates ground truth fields (class, plate text, bounding boxes, status)
    from human edits in the frontend.
    """
    det = db.query(TrainerDetection).filter(TrainerDetection.id == detection_id).first()
    if not det:
        raise HTTPException(status_code=404, detail="Detection not found.")

    if payload.status is not None:
        det.status = payload.status.upper()
    if payload.gt_vehicle_class is not None:
        det.gt_vehicle_class = payload.gt_vehicle_class
        if det.status == TrainerDetectionStatus.PENDING.value:
            det.status = TrainerDetectionStatus.EDITED.value
    if payload.gt_vehicle_bbox is not None:
        det.gt_vehicle_bbox = payload.gt_vehicle_bbox
    if payload.gt_plate_bbox is not None:
        det.gt_plate_bbox = payload.gt_plate_bbox
    if payload.gt_plate_text is not None:
        det.gt_plate_text = payload.gt_plate_text.strip().upper()
        if det.status == TrainerDetectionStatus.PENDING.value:
            det.status = TrainerDetectionStatus.EDITED.value
    if payload.plate_quality is not None:
        det.plate_quality = payload.plate_quality.upper()
        if det.plate_quality in ("NON_READABLE", "NO_PLATE") and payload.gt_plate_text is None:
            det.gt_plate_text = ""

    det.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(det)

    return detection_to_response(det)


@router.post("/detections/{detection_id}/recrop", response_model=DetectionResponse)
def recrop_detection(
    detection_id: int,
    payload: DetectionRecropRequest,
    db: Session = Depends(get_db),
):
    """
    Re-crops vehicle and plate photos on disk based on updated bounding boxes
    and busts browser image cache.
    """
    det = db.query(TrainerDetection).filter(TrainerDetection.id == detection_id).first()
    if not det:
        raise HTTPException(status_code=404, detail="Detection not found.")

    sync_engine = SyncEngine(db)
    updated_det = sync_engine.recrop_detection(
        det,
        new_vehicle_bbox=payload.vehicle_bbox,
        new_plate_bbox=payload.plate_bbox,
    )
    return detection_to_response(updated_det)


@router.post("/videos/{video_id}/sync", response_model=SyncResponse)
def sync_video(video_id: int, db: Session = Depends(get_db)):
    """
    Atomically syncs all approved/edited detections and hard-negatives
    for a video into the YOLO and OCR datasets on disk with leak-free splitting.
    """
    sync_engine = SyncEngine(db)
    try:
        result = sync_engine.sync_video_to_dataset(video_id)
        return SyncResponse(**result)
    except Exception as e:
        logger.exception("Failed to sync video %d to dataset: %s", video_id, e)
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# 3. Dataset Verification View
# =============================================================================

@router.get("/dataset/stats", response_model=DatasetStatsResponse)
def get_dataset_stats(db: Session = Depends(get_db)):
    """
    Returns verified aggregate statistics across all synced videos and disk datasets.
    """
    ensure_trainer_directories()

    synced_dets: List[TrainerDetection] = (
        db.query(TrainerDetection)
        .filter(TrainerDetection.synced_to_dataset.is_(True))
        .all()
    )

    approved = sum(1 for d in synced_dets if d.status == TrainerDetectionStatus.APPROVED.value)
    edited = sum(1 for d in synced_dets if d.status == TrainerDetectionStatus.EDITED.value)
    fps = sum(1 for d in synced_dets if d.status == TrainerDetectionStatus.FALSE_POSITIVE.value)

    class_dist: Dict[str, int] = {}
    for d in synced_dets:
        if d.status != TrainerDetectionStatus.FALSE_POSITIVE.value:
            cls = d.gt_vehicle_class or d.pred_vehicle_class or "car"
            class_dist[cls] = class_dist.get(cls, 0) + 1

    # Count disk files
    yolo_train = len(list((YOLO_DIR / "labels" / "train").glob("*.txt")))
    yolo_val = len(list((YOLO_DIR / "labels" / "val").glob("*.txt")))

    ocr_train = 0
    if OCR_TRAIN_CSV.exists():
        with open(OCR_TRAIN_CSV, "r", encoding="utf-8") as f:
            ocr_train = max(0, sum(1 for _ in f) - 1)

    ocr_val = 0
    if OCR_VAL_CSV.exists():
        with open(OCR_VAL_CSV, "r", encoding="utf-8") as f:
            ocr_val = max(0, sum(1 for _ in f) - 1)

    synced_vids = (
        db.query(TrainerVideoQueue)
        .filter(TrainerVideoQueue.status == TrainerVideoStatus.SYNCED.value)
        .all()
    )
    vids_info = [
        {"id": v.id, "filename": v.video_filename, "gate_id": v.gate_id, "detections": v.detections_count}
        for v in synced_vids
    ]

    return DatasetStatsResponse(
        total_synced_detections=len(synced_dets),
        approved_samples=approved,
        edited_samples=edited,
        hard_negatives=fps,
        yolo_train_count=yolo_train,
        yolo_val_count=yolo_val,
        ocr_train_count=ocr_train,
        ocr_val_count=ocr_val,
        class_distribution=class_dist,
        synced_videos=vids_info,
    )


# =============================================================================
# 4. Training Orchestrator & Model Promotion
# =============================================================================

@router.post("/training/start", response_model=TrainingJobResponse)
def start_training(payload: StartTrainingRequest, db: Session = Depends(get_db)):
    """Starts a model training job (LOCAL_GPU or AWS_EC2)."""
    try:
        job = training_orchestrator.start_training_job(
            db=db,
            target=payload.target,
            task_type=payload.task_type,
            epochs=payload.epochs,
            batch_size=payload.batch_size,
            imgsz=payload.imgsz,
            base_weights_path=payload.base_weights_path,
        )
        return job
    except Exception as e:
        logger.exception("Failed to start training job: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/training/jobs", response_model=List[TrainingJobResponse])
def get_training_jobs(db: Session = Depends(get_db)):
    """Lists all training jobs."""
    return (
        db.query(TrainerJob)
        .order_by(TrainerJob.id.desc())
        .all()
    )


@router.get("/training/jobs/{job_id}", response_model=TrainingJobResponse)
def get_training_job(job_id: int, db: Session = Depends(get_db)):
    """Returns details for a specific training job."""
    job = db.query(TrainerJob).filter(TrainerJob.id == job_id).first()
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    return job


@router.get("/training/jobs/{job_id}/logs")
def get_job_logs(job_id: int, lines: int = 100):
    """Returns log tail for a job."""
    return {"job_id": job_id, "logs": training_orchestrator.get_job_log_tail(job_id, lines)}


@router.get("/training/jobs/{job_id}/log-stream")
async def stream_job_logs(job_id: int, request: Request):
    """
    SSE stream of live training log output.
    """
    log_file = (Path(BASE_DIR) / "logs" / "trainer_jobs" / f"job_{job_id}.log").resolve()

    async def log_generator():
        last_pos = 0
        while True:
            if await request.is_disconnected():
                break

            if log_file.exists():
                with open(log_file, "r", encoding="utf-8", errors="replace") as f:
                    f.seek(last_pos)
                    lines = f.readlines()
                    last_pos = f.tell()
                    for line in lines:
                        yield f"data: {json.dumps({'line': line.rstrip()})}\n\n"

            await asyncio.sleep(1.0)

    return StreamingResponse(
        log_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/training/jobs/{job_id}/cancel")
def cancel_training_job(job_id: int, db: Session = Depends(get_db)):
    """Cancels an active training job."""
    ok = training_orchestrator.cancel_job(db, job_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Job not found.")
    return {"status": "CANCELLED", "job_id": job_id}


@router.post("/training/jobs/{job_id}/promote")
def promote_job_weights(job_id: int, db: Session = Depends(get_db)):
    """
    Promotes output weights of a job to active weights for subsequent videos in the loop.
    Returns telemetry comparison.
    """
    try:
        result = training_orchestrator.promote_weights(db, job_id)
        return result
    except Exception as e:
        logger.exception("Failed to promote weights for job %d: %s", job_id, e)
        raise HTTPException(status_code=400, detail=str(e))
