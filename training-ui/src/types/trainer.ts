export type VideoStatus = "QUEUED" | "PROCESSING" | "READY_FOR_REVIEW" | "SYNCED" | "FAILED";
export type DetectionStatus = "PENDING" | "APPROVED" | "EDITED" | "FALSE_POSITIVE" | "DELETED";
export type PlateQuality = "READABLE" | "NON_READABLE" | "BLURRY" | "NO_PLATE" | "PARTIAL";
export type JobTarget = "LOCAL_GPU" | "AWS_EC2";
export type JobType = "DETECTOR_YOLO" | "OCR_CCT" | "BOTH";
export type JobStatus = "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface VideoQueueItem {
  id: number;
  sequence_order: number;
  gate_id: string;
  video_path: string;
  video_filename: string;
  status: VideoStatus;
  active_detector_weight?: string | null;
  active_ocr_weight?: string | null;
  total_frames: number;
  processed_frames: number;
  detections_count: number;
  started_at?: string | null;
  completed_at?: string | null;
  error_message?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TrainerDetectionItem {
  id: number;
  video_id: number;
  track_id: string;
  frame_index: number;
  timestamp_ms: number;
  frame_dhash?: string | null;
  frame_image_path: string;
  vehicle_crop_path?: string | null;
  plate_crop_path?: string | null;

  pred_vehicle_class?: string | null;
  pred_vehicle_conf?: number | null;
  pred_vehicle_bbox?: [number, number, number, number] | null; // [x1, y1, x2, y2]
  pred_plate_bbox?: [number, number, number, number] | null;   // [x1, y1, x2, y2]
  pred_plate_det_conf?: number | null;
  pred_plate_text?: string | null;
  pred_plate_ocr_conf?: number | null;

  status: DetectionStatus;
  gt_vehicle_class?: string | null;
  gt_vehicle_bbox?: [number, number, number, number] | null;
  gt_plate_bbox?: [number, number, number, number] | null;
  gt_plate_text?: string | null;
  plate_quality: PlateQuality;
  is_indian_plate_format: boolean;
  synced_to_dataset: boolean;

  frame_image_url?: string | null;
  vehicle_crop_url?: string | null;
  plate_crop_url?: string | null;
  created_at: string;
  updated_at: string;
}

export interface VideoReviewSummary {
  video_id: number;
  video_filename: string;
  status: VideoStatus;
  total_detections: number;
  pending_count: number;
  approved_count: number;
  edited_count: number;
  false_positive_count: number;
  deleted_count: number;
  estimated_class_acc_pct: number;
  estimated_plate_match_pct: number;
  estimated_fp_rate_pct: number;
  detections: TrainerDetectionItem[];
}

export interface RunnerProgress {
  video_id?: number | null;
  status: string;
  frames_processed: number;
  total_frames: number;
  tracks_found: number;
  fps: number;
  eta_seconds: number;
}

export interface SyncResult {
  video_id: number;
  status: string;
  synced_count: number;
  approved_count: number;
  edited_count: number;
  false_positive_count: number;
  deleted_count: number;
  yolo_train_added: number;
  yolo_val_added: number;
  ocr_train_added: number;
  ocr_val_added: number;
  class_distribution: Record<string, number>;
  yolo_dataset_yaml: string;
  ocr_train_csv: string;
  ocr_val_csv: string;
}

export interface DatasetStats {
  total_synced_detections: number;
  approved_samples: number;
  edited_samples: number;
  hard_negatives: number;
  yolo_train_count: number;
  yolo_val_count: number;
  ocr_train_count: number;
  ocr_val_count: number;
  class_distribution: Record<string, number>;
  synced_videos: Array<{
    id: number;
    filename: string;
    gate_id: string;
    detections: number;
  }>;
}

export interface TrainingJobItem {
  id: number;
  target: JobTarget;
  task_type: JobType;
  base_weights_path?: string | null;
  output_weights_path?: string | null;
  dataset_snapshot_dir?: string | null;
  samples_used: number;
  status: JobStatus;
  metrics_json?: {
    mAP50?: number;
    precision?: number;
    recall?: number;
    ocr_exact_acc?: number;
    cer?: number;
    epochs_completed?: number;
  } | null;
  is_promoted: boolean;
  log_file_path?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AvailableVideo {
  filename: string;
  relative_path: string;
  size_mb: number;
}

export interface FolderScannedFile {
  filename: string;
  relative_path: string;
  size_mb: number;
}

export interface FolderScanResult {
  folder_path: string;
  total_videos: number;
  videos: FolderScannedFile[];
}

export interface FolderQueueResult {
  status: string;
  folder_path: string;
  videos_added: number;
  items: VideoQueueItem[];
}
