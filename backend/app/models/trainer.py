from __future__ import annotations

import enum
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import relationship

from backend.app.models.base import Base, TimestampMixin, utc_now


class TrainerVideoStatus(str, enum.Enum):
    QUEUED = "QUEUED"
    PROCESSING = "PROCESSING"
    READY_FOR_REVIEW = "READY_FOR_REVIEW"
    SYNCED = "SYNCED"
    FAILED = "FAILED"


class TrainerDetectionStatus(str, enum.Enum):
    PENDING = "PENDING"
    APPROVED = "APPROVED"
    EDITED = "EDITED"
    FALSE_POSITIVE = "FALSE_POSITIVE"
    DELETED = "DELETED"


class PlateQuality(str, enum.Enum):
    READABLE = "READABLE"
    NON_READABLE = "NON_READABLE"
    BLURRY = "BLURRY"
    NO_PLATE = "NO_PLATE"
    PARTIAL = "PARTIAL"


class TrainerJobTarget(str, enum.Enum):
    LOCAL_GPU = "LOCAL_GPU"
    AWS_EC2 = "AWS_EC2"


class TrainerJobType(str, enum.Enum):
    DETECTOR_YOLO = "DETECTOR_YOLO"
    OCR_CCT = "OCR_CCT"
    BOTH = "BOTH"


class TrainerJobStatus(str, enum.Enum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"
    CANCELLED = "CANCELLED"


class TrainerVideoQueue(Base, TimestampMixin):
    """
    Isolated video queue for sequential gate ANPR training.
    Strictly isolated from live campus observation and security tables.
    """
    __tablename__ = "trainer_video_queue"

    id = Column(Integer, primary_key=True, index=True, autoincrement=True)
    sequence_order = Column(Integer, nullable=False, default=1, index=True)
    gate_id = Column(String(50), nullable=False, default="GATE_1")
    video_path = Column(String(1024), nullable=False)
    video_filename = Column(String(255), nullable=False)
    status = Column(
        String(50),
        nullable=False,
        default=TrainerVideoStatus.QUEUED.value,
        index=True,
    )
    active_detector_weight = Column(String(512), nullable=True)
    active_ocr_weight = Column(String(512), nullable=True)
    total_frames = Column(Integer, nullable=False, default=0)
    processed_frames = Column(Integer, nullable=False, default=0)
    detections_count = Column(Integer, nullable=False, default=0)
    started_at = Column(DateTime(timezone=True), nullable=True)
    completed_at = Column(DateTime(timezone=True), nullable=True)
    error_message = Column(Text, nullable=True)

    detections = relationship(
        "TrainerDetection",
        back_populates="video",
        cascade="all, delete-orphan",
        order_by="TrainerDetection.frame_index",
    )


class TrainerDetection(Base, TimestampMixin):
    """
    Individual vehicle snapshot and plate proposal mined from a video run.
    Contains model proposals (immutable) and human-verified ground truth.
    """
    __tablename__ = "trainer_detections"

    id = Column(Integer, primary_key=True, index=True, autoincrement=True)
    video_id = Column(
        Integer,
        ForeignKey("trainer_video_queue.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    track_id = Column(String(100), nullable=False, index=True)
    frame_index = Column(Integer, nullable=False)
    timestamp_ms = Column(Float, nullable=False, default=0.0)
    frame_dhash = Column(String(64), nullable=True, index=True)

    # File paths on disk (relative or absolute)
    frame_image_path = Column(String(1024), nullable=False)
    vehicle_crop_path = Column(String(1024), nullable=True)
    plate_crop_path = Column(String(1024), nullable=True)

    # Model predictions (immutable telemetry)
    pred_vehicle_class = Column(String(50), nullable=True)
    pred_vehicle_conf = Column(Float, nullable=True)
    pred_vehicle_bbox = Column(JSONB, nullable=True)  # [x1, y1, x2, y2] normalized (0..1)
    pred_plate_bbox = Column(JSONB, nullable=True)     # [x1, y1, x2, y2] normalized (0..1)
    pred_plate_det_conf = Column(Float, nullable=True)
    pred_plate_text = Column(String(64), nullable=True)
    pred_plate_ocr_conf = Column(Float, nullable=True)

    # Human-edited ground truth
    status = Column(
        String(50),
        nullable=False,
        default=TrainerDetectionStatus.PENDING.value,
        index=True,
    )
    gt_vehicle_class = Column(String(50), nullable=True)
    gt_vehicle_bbox = Column(JSONB, nullable=True)      # [x1, y1, x2, y2] normalized (0..1)
    gt_plate_bbox = Column(JSONB, nullable=True)        # [x1, y1, x2, y2] normalized (0..1)
    gt_plate_text = Column(String(64), nullable=True)
    plate_quality = Column(
        String(50),
        nullable=False,
        default=PlateQuality.READABLE.value,
    )
    is_indian_plate_format = Column(Boolean, nullable=False, default=False)
    synced_to_dataset = Column(Boolean, nullable=False, default=False, index=True)

    video = relationship("TrainerVideoQueue", back_populates="detections")


class TrainerJob(Base, TimestampMixin):
    """
    Model training runs (Local GPU or AWS EC2 Spot), metrics telemetry, and promotions.
    """
    __tablename__ = "trainer_jobs"

    id = Column(Integer, primary_key=True, index=True, autoincrement=True)
    target = Column(
        String(50),
        nullable=False,
        default=TrainerJobTarget.LOCAL_GPU.value,
    )
    task_type = Column(
        String(50),
        nullable=False,
        default=TrainerJobType.DETECTOR_YOLO.value,
    )
    base_weights_path = Column(String(512), nullable=True)
    output_weights_path = Column(String(512), nullable=True)
    dataset_snapshot_dir = Column(String(1024), nullable=True)
    samples_used = Column(Integer, nullable=False, default=0)
    status = Column(
        String(50),
        nullable=False,
        default=TrainerJobStatus.QUEUED.value,
        index=True,
    )
    metrics_json = Column(JSONB, nullable=True)
    is_promoted = Column(Boolean, nullable=False, default=False)
    log_file_path = Column(String(1024), nullable=True)
    started_at = Column(DateTime(timezone=True), nullable=True)
    completed_at = Column(DateTime(timezone=True), nullable=True)
