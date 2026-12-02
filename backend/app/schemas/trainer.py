from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field


class VideoQueueCreate(BaseModel):
    video_path: str
    gate_id: str = "GATE_1"
    sequence_order: Optional[int] = None
    active_detector_weight: Optional[str] = None
    active_ocr_weight: Optional[str] = None


class FolderQueueRequest(BaseModel):
    folder_path: str
    gate_id: str = "GATE_1"
    recursive: bool = False
    active_detector_weight: Optional[str] = None
    active_ocr_weight: Optional[str] = None


class FolderScannedFile(BaseModel):
    filename: str
    relative_path: str
    size_mb: float


class FolderScanResponse(BaseModel):
    folder_path: str
    total_videos: int
    videos: List[FolderScannedFile]


class FolderQueueResponse(BaseModel):
    status: str
    folder_path: str
    videos_added: int
    items: List[VideoQueueResponse]


class VideoQueueReorder(BaseModel):
    video_ids: List[int]


class VideoQueueResponse(BaseModel):
    id: int
    sequence_order: int
    gate_id: str
    video_path: str
    video_filename: str
    status: str
    active_detector_weight: Optional[str] = None
    active_ocr_weight: Optional[str] = None
    total_frames: int
    processed_frames: int
    detections_count: int
    started_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None
    error_message: Optional[str] = None
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class DetectionUpdate(BaseModel):
    status: Optional[str] = None
    gt_vehicle_class: Optional[str] = None
    gt_vehicle_bbox: Optional[List[float]] = None
    gt_plate_bbox: Optional[List[float]] = None
    gt_plate_text: Optional[str] = None
    plate_quality: Optional[str] = None


class DetectionRecropRequest(BaseModel):
    vehicle_bbox: Optional[List[float]] = None
    plate_bbox: Optional[List[float]] = None


class DetectionResponse(BaseModel):
    id: int
    video_id: int
    track_id: str
    frame_index: int
    timestamp_ms: float
    frame_dhash: Optional[str] = None

    frame_image_path: str
    vehicle_crop_path: Optional[str] = None
    plate_crop_path: Optional[str] = None

    pred_vehicle_class: Optional[str] = None
    pred_vehicle_conf: Optional[float] = None
    pred_vehicle_bbox: Optional[List[float]] = None
    pred_plate_bbox: Optional[List[float]] = None
    pred_plate_det_conf: Optional[float] = None
    pred_plate_text: Optional[str] = None
    pred_plate_ocr_conf: Optional[float] = None

    status: str
    gt_vehicle_class: Optional[str] = None
    gt_vehicle_bbox: Optional[List[float]] = None
    gt_plate_bbox: Optional[List[float]] = None
    gt_plate_text: Optional[str] = None
    plate_quality: str
    is_indian_plate_format: bool
    synced_to_dataset: bool

    created_at: datetime
    updated_at: datetime

    # URL helpers for frontend
    frame_image_url: Optional[str] = None
    vehicle_crop_url: Optional[str] = None
    plate_crop_url: Optional[str] = None

    class Config:
        from_attributes = True


class VideoReviewSummaryResponse(BaseModel):
    video_id: int
    video_filename: str
    status: str
    total_detections: int
    pending_count: int
    approved_count: int
    edited_count: int
    false_positive_count: int
    deleted_count: int
    estimated_class_acc_pct: float
    estimated_plate_match_pct: float
    estimated_fp_rate_pct: float
    detections: List[DetectionResponse]


class SyncResponse(BaseModel):
    video_id: int
    status: str
    synced_count: int
    approved_count: int
    edited_count: int
    false_positive_count: int
    deleted_count: int
    yolo_train_added: int
    yolo_val_added: int
    ocr_train_added: int
    ocr_val_added: int
    class_distribution: Dict[str, int]
    yolo_dataset_yaml: str
    ocr_train_csv: str
    ocr_val_csv: str


class DatasetStatsResponse(BaseModel):
    total_synced_detections: int
    approved_samples: int
    edited_samples: int
    hard_negatives: int
    yolo_train_count: int
    yolo_val_count: int
    ocr_train_count: int
    ocr_val_count: int
    class_distribution: Dict[str, int]
    synced_videos: List[Dict[str, Any]]


class StartTrainingRequest(BaseModel):
    target: str = "LOCAL_GPU"  # LOCAL_GPU or AWS_EC2
    task_type: str = "DETECTOR_YOLO"  # DETECTOR_YOLO, OCR_CCT, BOTH
    epochs: int = 15
    batch_size: int = 8
    imgsz: int = 640
    base_weights_path: Optional[str] = None


class TrainingJobResponse(BaseModel):
    id: int
    target: str
    task_type: str
    base_weights_path: Optional[str] = None
    output_weights_path: Optional[str] = None
    dataset_snapshot_dir: Optional[str] = None
    samples_used: int
    status: str
    metrics_json: Optional[Dict[str, Any]] = None
    is_promoted: bool
    log_file_path: Optional[str] = None
    started_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True
