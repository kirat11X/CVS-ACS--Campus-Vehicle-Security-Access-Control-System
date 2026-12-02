"""
Transactional SQL + Disk Photo & Label Sync Engine.
===================================================
Maintains a strict single source of truth between PostgreSQL (trainer tables)
and the training datasets on disk under media/trainer_dataset/ and media/trainer_crops/.

Key Responsibilities:
1. Bounding-Box Edits -> Re-crop Photos:
   Immediately re-crops vehicle and/or plate crops from original full gate frames.
2. Deleted Items -> Purge Disk & Update DB:
   Removes crops/labels and marks items cleanly.
3. False Positives -> Hard Negatives:
   Creates empty YOLO .txt files in the dataset to suppress campus false alarms.
4. Approved / Edited Items -> Sync YOLO & OCR Datasets:
   Generates standard YOLO txt labels and OCR manifest CSVs.
5. Leak-Free Train/Val Splitting:
   Uses SplitManager to prevent track/vehicle cross-split leakage.
"""

from __future__ import annotations

import csv
import logging
import os
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np
from sqlalchemy.orm import Session

from backend.app.config import BASE_DIR, MEDIA_ROOT
from backend.app.models.trainer import (
    PlateQuality,
    TrainerDetection,
    TrainerDetectionStatus,
    TrainerVideoQueue,
    TrainerVideoStatus,
)
from backend.app.services.trainer.split_manager import SplitManager

logger = logging.getLogger("campus_security.trainer.sync_engine")

TRAINER_MEDIA_ROOT = MEDIA_ROOT / "trainer_dataset"
TRAINER_CROPS_ROOT = MEDIA_ROOT / "trainer_crops"

# Directory structure for YOLO and OCR datasets
YOLO_DIR = TRAINER_MEDIA_ROOT / "yolo"
YOLO_IMAGES_TRAIN = YOLO_DIR / "images" / "train"
YOLO_IMAGES_VAL = YOLO_DIR / "images" / "val"
YOLO_LABELS_TRAIN = YOLO_DIR / "labels" / "train"
YOLO_LABELS_VAL = YOLO_DIR / "labels" / "val"
YOLO_DATA_YAML = YOLO_DIR / "data.yaml"

OCR_DIR = TRAINER_MEDIA_ROOT / "ocr"
OCR_IMAGES_DIR = OCR_DIR / "images"
OCR_TRAIN_CSV = OCR_DIR / "train.csv"
OCR_VAL_CSV = OCR_DIR / "val.csv"


def ensure_trainer_directories():
    """Creates all required trainer dataset and crop directories on disk."""
    for p in [
        YOLO_IMAGES_TRAIN,
        YOLO_IMAGES_VAL,
        YOLO_LABELS_TRAIN,
        YOLO_LABELS_VAL,
        OCR_IMAGES_DIR,
        TRAINER_CROPS_ROOT,
    ]:
        p.mkdir(parents=True, exist_ok=True)

    # Initialize data.yaml if not present
    if not YOLO_DATA_YAML.exists():
        update_yolo_data_yaml()


def update_yolo_data_yaml():
    """Writes standard YOLO data.yaml with single plate class."""
    content = (
        f"path: {YOLO_DIR.resolve()}\n"
        "train: images/train\n"
        "val: images/val\n\n"
        "names:\n"
        "  0: license_plate\n"
    )
    YOLO_DATA_YAML.write_text(content, encoding="utf-8")


def clamp(val: float, min_val: float = 0.0, max_val: float = 1.0) -> float:
    return max(min_val, min(max_val, val))


def bbox_norm_to_xyxy(bbox: List[float], img_w: int, img_h: int) -> Tuple[int, int, int, int]:
    """Converts normalized [x1, y1, x2, y2] to absolute pixel integers."""
    x1 = int(round(clamp(bbox[0]) * img_w))
    y1 = int(round(clamp(bbox[1]) * img_h))
    x2 = int(round(clamp(bbox[2]) * img_w))
    y2 = int(round(clamp(bbox[3]) * img_h))

    # Ensure non-zero width and height
    if x2 <= x1:
        x2 = min(img_w, x1 + 10)
    if y2 <= y1:
        y2 = min(img_h, y1 + 10)

    return max(0, x1), max(0, y1), min(img_w, x2), min(img_h, y2)


def bbox_norm_to_yolo_txt(bbox: List[float], class_id: int = 0) -> str:
    """
    Converts normalized [x1, y1, x2, y2] to YOLO normalized format:
    class_id x_center y_center width height
    """
    x1, y1, x2, y2 = [clamp(c) for c in bbox]
    w = max(0.001, x2 - x1)
    h = max(0.001, y2 - y1)
    xc = x1 + w / 2.0
    yc = y1 + h / 2.0
    return f"{class_id} {xc:.6f} {yc:.6f} {w:.6f} {h:.6f}"


class SyncEngine:
    """
    Engine to synchronize frontend annotations with database and disk datasets.
    """

    def __init__(self, db: Session):
        self.db = db
        ensure_trainer_directories()

    def recrop_detection(
        self,
        det: TrainerDetection,
        new_vehicle_bbox: Optional[List[float]] = None,
        new_plate_bbox: Optional[List[float]] = None,
    ) -> TrainerDetection:
        """
        Re-crops vehicle and plate photos from original frame on disk
        and updates detection ground truth and disk files.
        """
        frame_path = Path(det.frame_image_path)
        if not frame_path.is_absolute():
            frame_path = BASE_DIR / frame_path

        if not frame_path.exists():
            logger.warning("Frame image not found on disk: %s", frame_path)
            return det

        frame_bgr = cv2.imread(str(frame_path))
        if frame_bgr is None:
            logger.error("Failed to read frame image: %s", frame_path)
            return det

        h, w = frame_bgr.shape[:2]

        # 1. Update vehicle crop if vehicle bbox provided
        v_bbox = new_vehicle_bbox if new_vehicle_bbox is not None else det.gt_vehicle_bbox or det.pred_vehicle_bbox
        if v_bbox and len(v_bbox) == 4:
            det.gt_vehicle_bbox = [float(clamp(c)) for c in v_bbox]
            vx1, vy1, vx2, vy2 = bbox_norm_to_xyxy(det.gt_vehicle_bbox, w, h)
            v_crop = frame_bgr[vy1:vy2, vx1:vx2]

            if v_crop.size > 0:
                if not det.vehicle_crop_path:
                    v_dir = TRAINER_CROPS_ROOT / f"video_{det.video_id}" / "vehicles"
                    v_dir.mkdir(parents=True, exist_ok=True)
                    v_path = v_dir / f"veh_{det.id}_{det.frame_index}.jpg"
                    det.vehicle_crop_path = str(v_path.relative_to(BASE_DIR))
                else:
                    v_path = Path(det.vehicle_crop_path)
                    if not v_path.is_absolute():
                        v_path = BASE_DIR / v_path
                    v_path.parent.mkdir(parents=True, exist_ok=True)

                cv2.imwrite(str(v_path), v_crop)

        # 2. Update plate crop if plate bbox provided
        p_bbox = new_plate_bbox if new_plate_bbox is not None else det.gt_plate_bbox or det.pred_plate_bbox
        if p_bbox and len(p_bbox) == 4:
            det.gt_plate_bbox = [float(clamp(c)) for c in p_bbox]
            px1, py1, px2, py2 = bbox_norm_to_xyxy(det.gt_plate_bbox, w, h)
            p_crop = frame_bgr[py1:py2, px1:px2]

            if p_crop.size > 0:
                if not det.plate_crop_path:
                    p_dir = TRAINER_CROPS_ROOT / f"video_{det.video_id}" / "plates"
                    p_dir.mkdir(parents=True, exist_ok=True)
                    p_path = p_dir / f"plate_{det.id}_{det.frame_index}.jpg"
                    det.plate_crop_path = str(p_path.relative_to(BASE_DIR))
                else:
                    p_path = Path(det.plate_crop_path)
                    if not p_path.is_absolute():
                        p_path = BASE_DIR / p_path
                    p_path.parent.mkdir(parents=True, exist_ok=True)

                cv2.imwrite(str(p_path), p_crop)

                # If user adjusted or drew a new plate box, run OCR suggestion automatically
                if new_plate_bbox is not None and (not det.gt_plate_text or det.gt_plate_text == "NIL"):
                    try:
                        from backend.app.services.anpr.ocr_engine import run_dual_pass_ocr
                        ocr_text, ocr_c, _ = run_dual_pass_ocr(p_crop)
                        if ocr_text:
                            det.pred_plate_text = ocr_text
                            det.gt_plate_text = ocr_text
                            det.pred_plate_ocr_conf = float(ocr_c)
                            det.plate_quality = PlateQuality.READABLE.value
                            try:
                                from anpr_hitl.indian_plates import classify_plate
                                det.is_indian_plate_format = bool(classify_plate(ocr_text).valid)
                            except Exception:
                                pass
                    except Exception as e:
                        logger.warning("Auto OCR on recrop failed: %s", e)

        det.updated_at = datetime.now(timezone.utc)
        self.db.commit()
        self.db.refresh(det)
        return det

    def sync_video_to_dataset(self, video_id: int) -> Dict[str, Any]:
        """
        Synchronizes all reviewed/approved detections for a video into the
        active YOLO and OCR training datasets on disk with leak-free splitting.
        """
        video = self.db.query(TrainerVideoQueue).filter(TrainerVideoQueue.id == video_id).first()
        if not video:
            raise ValueError(f"Video {video_id} not found in queue.")

        detections: List[TrainerDetection] = (
            self.db.query(TrainerDetection)
            .filter(TrainerDetection.video_id == video_id)
            .all()
        )

        ensure_trainer_directories()

        # Gather items for leak-free split assignment
        split_items = []
        for d in detections:
            if d.status != TrainerDetectionStatus.DELETED.value:
                split_items.append({
                    "id": d.id,
                    "video_id": d.video_id,
                    "track_id": d.track_id,
                    "frame_dhash": d.frame_dhash,
                })

        split_manager = SplitManager(val_fraction=0.2, seed=42)
        split_map = split_manager.assign_splits(split_items)

        synced_count = 0
        approved_count = 0
        edited_count = 0
        false_positive_count = 0
        deleted_count = 0
        class_dist: Dict[str, int] = {}

        yolo_train_added = 0
        yolo_val_added = 0
        ocr_train_added = 0
        ocr_val_added = 0

        # Read existing OCR manifests to append or overwrite safely
        ocr_train_entries: List[Tuple[str, str]] = []
        ocr_val_entries: List[Tuple[str, str]] = []

        if OCR_TRAIN_CSV.exists():
            with open(OCR_TRAIN_CSV, "r", encoding="utf-8") as f:
                reader = csv.reader(f)
                header = next(reader, None)
                for row in reader:
                    if len(row) >= 2:
                        ocr_train_entries.append((row[0], row[1]))

        if OCR_VAL_CSV.exists():
            with open(OCR_VAL_CSV, "r", encoding="utf-8") as f:
                reader = csv.reader(f)
                header = next(reader, None)
                for row in reader:
                    if len(row) >= 2:
                        ocr_val_entries.append((row[0], row[1]))

        for d in detections:
            # 1. Handle DELETED items: remove from disk if previously copied
            if d.status == TrainerDetectionStatus.DELETED.value:
                deleted_count += 1
                base_name = f"det_{d.video_id}_{d.id}_{d.frame_index}"
                for s in ["train", "val"]:
                    for img_ext in [".jpg", ".png", ".jpeg"]:
                        ip = YOLO_DIR / "images" / s / f"{base_name}{img_ext}"
                        if ip.exists():
                            try:
                                ip.unlink()
                            except OSError:
                                pass
                    lp = YOLO_DIR / "labels" / s / f"{base_name}.txt"
                    if lp.exists():
                        try:
                            lp.unlink()
                        except OSError:
                            pass
                d.synced_to_dataset = False
                continue

            split = split_map.get(d.id, "train")
            dest_img_dir = YOLO_IMAGES_TRAIN if split == "train" else YOLO_IMAGES_VAL
            dest_lbl_dir = YOLO_LABELS_TRAIN if split == "train" else YOLO_LABELS_VAL

            frame_path = Path(d.frame_image_path)
            if not frame_path.is_absolute():
                frame_path = BASE_DIR / frame_path

            base_name = f"det_{d.video_id}_{d.id}_{d.frame_index}"
            target_img_path = dest_img_dir / f"{base_name}{frame_path.suffix or '.jpg'}"
            target_lbl_path = dest_lbl_dir / f"{base_name}.txt"

            # 2. Handle FALSE_POSITIVE items: copy frame and write EMPTY .txt (hard negative)
            if d.status == TrainerDetectionStatus.FALSE_POSITIVE.value:
                false_positive_count += 1
                if frame_path.exists():
                    shutil.copy2(frame_path, target_img_path)
                    target_lbl_path.write_text("", encoding="utf-8")  # Hard negative empty label
                    if split == "train":
                        yolo_train_added += 1
                    else:
                        yolo_val_added += 1
                d.synced_to_dataset = True
                synced_count += 1
                continue

            # 3. Handle APPROVED / EDITED items:
            if d.status in (TrainerDetectionStatus.APPROVED.value, TrainerDetectionStatus.EDITED.value):
                if d.status == TrainerDetectionStatus.APPROVED.value:
                    approved_count += 1
                else:
                    edited_count += 1

                veh_cls = d.gt_vehicle_class or d.pred_vehicle_class or "car"
                class_dist[veh_cls] = class_dist.get(veh_cls, 0) + 1

                # Copy vehicle crop (or full frame fallback) and write YOLO label
                source_img = None
                is_crop = False
                if d.vehicle_crop_path:
                    p_veh = Path(d.vehicle_crop_path)
                    if not p_veh.is_absolute():
                        p_veh = BASE_DIR / p_veh
                    if p_veh.exists():
                        source_img = p_veh
                        is_crop = True

                if source_img is None and frame_path.exists():
                    source_img = frame_path
                    is_crop = False

                if source_img and source_img.exists():
                    shutil.copy2(source_img, target_img_path)

                    plate_bbox = d.gt_plate_bbox or d.pred_plate_bbox
                    label_lines = []
                    if plate_bbox and len(plate_bbox) == 4 and d.plate_quality != PlateQuality.NON_READABLE.value and d.plate_quality != "NON_READABLE" and d.plate_quality != PlateQuality.NO_PLATE.value:
                        if is_crop:
                            # Map full-frame plate coordinates relative to vehicle crop
                            v_box = d.gt_vehicle_bbox or d.pred_vehicle_bbox or [0.0, 0.0, 1.0, 1.0]
                            vx1, vy1, vx2, vy2 = v_box
                            vw = max(1e-4, vx2 - vx1)
                            vh = max(1e-4, vy2 - vy1)
                            px1, py1, px2, py2 = plate_bbox
                            crop_box = [
                                max(0.0, min(1.0, (px1 - vx1) / vw)),
                                max(0.0, min(1.0, (py1 - vy1) / vh)),
                                max(0.0, min(1.0, (px2 - vx1) / vw)),
                                max(0.0, min(1.0, (py2 - vy1) / vh)),
                            ]
                            label_lines.append(bbox_norm_to_yolo_txt(crop_box, class_id=0))
                        else:
                            label_lines.append(bbox_norm_to_yolo_txt(plate_bbox, class_id=0))

                    target_lbl_path.write_text("\n".join(label_lines) + "\n", encoding="utf-8")
                    if split == "train":
                        yolo_train_added += 1
                    else:
                        yolo_val_added += 1

                # Copy verified readable plate crop to OCR dataset
                plate_text = (d.gt_plate_text or d.pred_plate_text or "").strip().upper()
                is_readable = d.plate_quality == PlateQuality.READABLE.value or d.plate_quality == "READABLE"
                if is_readable and plate_text and plate_text != "NIL" and d.plate_crop_path:
                    p_crop_path = Path(d.plate_crop_path)
                    if not p_crop_path.is_absolute():
                        p_crop_path = BASE_DIR / p_crop_path

                    if p_crop_path.exists():
                        ocr_dest_name = f"ocr_{d.video_id}_{d.id}_{plate_text}{p_crop_path.suffix or '.jpg'}"
                        ocr_dest_path = OCR_IMAGES_DIR / ocr_dest_name
                        shutil.copy2(p_crop_path, ocr_dest_path)

                        rel_ocr_path = str(ocr_dest_path.relative_to(BASE_DIR))
                        entry = (rel_ocr_path, plate_text)
                        if split == "train":
                            ocr_train_entries.append(entry)
                            ocr_train_added += 1
                        else:
                            ocr_val_entries.append(entry)
                            ocr_val_added += 1

                d.synced_to_dataset = True
                synced_count += 1

        # Write out deduplicated OCR manifests
        def write_ocr_csv(target_path: Path, entries: List[Tuple[str, str]]):
            seen = set()
            unique_entries = []
            for p, txt in entries:
                key = (p, txt)
                if key not in seen:
                    seen.add(key)
                    unique_entries.append((p, txt))

            with open(target_path, "w", newline="", encoding="utf-8") as f:
                writer = csv.writer(f)
                writer.writerow(["image_path", "plate_text"])
                for p, txt in unique_entries:
                    writer.writerow([p, txt])

        write_ocr_csv(OCR_TRAIN_CSV, ocr_train_entries)
        write_ocr_csv(OCR_VAL_CSV, ocr_val_entries)

        update_yolo_data_yaml()

        video.status = TrainerVideoStatus.SYNCED.value
        self.db.commit()

        return {
            "video_id": video_id,
            "status": "SYNCED",
            "synced_count": synced_count,
            "approved_count": approved_count,
            "edited_count": edited_count,
            "false_positive_count": false_positive_count,
            "deleted_count": deleted_count,
            "yolo_train_added": yolo_train_added,
            "yolo_val_added": yolo_val_added,
            "ocr_train_added": ocr_train_added,
            "ocr_val_added": ocr_val_added,
            "class_distribution": class_dist,
            "yolo_dataset_yaml": str(YOLO_DATA_YAML),
            "ocr_train_csv": str(OCR_TRAIN_CSV),
            "ocr_val_csv": str(OCR_VAL_CSV),
        }
