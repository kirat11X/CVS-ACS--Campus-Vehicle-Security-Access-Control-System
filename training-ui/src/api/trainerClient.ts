import {
  AvailableVideo,
  DatasetStats,
  FolderQueueResult,
  FolderScanResult,
  JobStatus,
  JobTarget,
  JobType,
  RunnerProgress,
  SyncResult,
  TrainerDetectionItem,
  TrainingJobItem,
  VideoQueueItem,
  VideoReviewSummary,
} from "../types/trainer";

const API_BASE = "/trainer";

export async function fetchQueue(): Promise<VideoQueueItem[]> {
  const res = await fetch(`${API_BASE}/queue`);
  if (!res.ok) throw new Error("Failed to load video queue");
  return res.json();
}

export async function fetchGates(): Promise<Array<{ id: string; name: string; location: string }>> {
  const res = await fetch(`${API_BASE}/gates`);
  if (!res.ok) throw new Error("Failed to load gate locations");
  const data = await res.json();
  return data.gates || [];
}

export async function uploadVideo(file: File, gateId: string = "GATE_1"): Promise<VideoQueueItem> {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("gate_id", gateId);

  const res = await fetch(`${API_BASE}/upload`, {
    method: "POST",
    body: formData,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to upload video file");
  }
  return res.json();
}

export async function addVideoToQueue(payload: {
  video_path: string;
  gate_id?: string;
  sequence_order?: number;
}): Promise<VideoQueueItem> {
  const res = await fetch(`${API_BASE}/queue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to add video to queue");
  }
  return res.json();
}

export async function scanFolder(folderPath: string, recursive: boolean = false): Promise<FolderScanResult> {
  const url = new URL(`${API_BASE}/queue/scan-folder`, window.location.origin);
  url.searchParams.set("folder_path", folderPath);
  url.searchParams.set("recursive", recursive.toString());
  const res = await fetch(url.toString());
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to scan folder");
  }
  return res.json();
}

export async function addFolderToQueue(payload: {
  folder_path: string;
  gate_id?: string;
  recursive?: boolean;
}): Promise<FolderQueueResult> {
  const res = await fetch(`${API_BASE}/queue/add-folder`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to add folder to queue");
  }
  return res.json();
}

export async function deleteVideoFromQueue(videoId: number): Promise<void> {
  const res = await fetch(`${API_BASE}/queue/${videoId}`, { method: "DELETE" });
  if (!res.ok) throw new Error("Failed to delete video from queue");
}

export async function reorderQueue(video_ids: number[]): Promise<void> {
  const res = await fetch(`${API_BASE}/queue/reorder`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ video_ids }),
  });
  if (!res.ok) throw new Error("Failed to reorder queue");
}

export async function runNextVideo(videoId?: number, frameStride: number = 12): Promise<{ status: string; video_id: number; video_filename: string }> {
  const url = new URL(`${API_BASE}/run/next`, window.location.origin);
  if (videoId) url.searchParams.set("video_id", videoId.toString());
  url.searchParams.set("frame_stride", frameStride.toString());

  const res = await fetch(url.toString(), { method: "POST" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to start video runner");
  }
  return res.json();
}

export async function cancelRun(): Promise<void> {
  const res = await fetch(`${API_BASE}/run/cancel`, { method: "POST" });
  if (!res.ok) throw new Error("Failed to cancel video runner");
}

export async function fetchProgress(): Promise<RunnerProgress> {
  const res = await fetch(`${API_BASE}/run/progress`);
  if (!res.ok) throw new Error("Failed to fetch runner progress");
  return res.json();
}

export async function fetchAvailableVideos(): Promise<AvailableVideo[]> {
  const res = await fetch(`${API_BASE}/available-videos`);
  if (!res.ok) throw new Error("Failed to fetch available videos");
  const data = await res.json();
  return data.videos || [];
}

export async function fetchVideoDetections(
  videoId: number,
  params?: { status?: string; vehicle_class?: string; sort_by?: string }
): Promise<VideoReviewSummary> {
  const url = new URL(`${API_BASE}/videos/${videoId}/detections`, window.location.origin);
  if (params?.status) url.searchParams.set("status_filter", params.status);
  if (params?.vehicle_class) url.searchParams.set("vehicle_class_filter", params.vehicle_class);
  if (params?.sort_by) url.searchParams.set("sort_by", params.sort_by);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error("Failed to load detections for video");
  return res.json();
}

export async function addCustomFrame(videoId: number, frameIndex: number): Promise<TrainerDetectionItem> {
  const res = await fetch(`${API_BASE}/videos/${videoId}/add-frame?frame_index=${frameIndex}`, {
    method: "POST",
  });
  if (!res.ok) throw new Error("Failed to add frame from video");
  return res.json();
}

export async function updateDetection(
  detectionId: number,
  payload: {
    status?: string;
    gt_vehicle_class?: string;
    gt_vehicle_bbox?: [number, number, number, number];
    gt_plate_bbox?: [number, number, number, number];
    gt_plate_text?: string;
    plate_quality?: string;
  }
): Promise<TrainerDetectionItem> {
  const res = await fetch(`${API_BASE}/detections/${detectionId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error("Failed to update detection");
  return res.json();
}

export async function recropDetection(
  detectionId: number,
  payload: {
    vehicle_bbox?: [number, number, number, number];
    plate_bbox?: [number, number, number, number];
  }
): Promise<TrainerDetectionItem> {
  const res = await fetch(`${API_BASE}/detections/${detectionId}/recrop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error("Failed to re-crop detection");
  return res.json();
}

export async function syncVideo(videoId: number): Promise<SyncResult> {
  const res = await fetch(`${API_BASE}/videos/${videoId}/sync`, { method: "POST" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to sync video to dataset");
  }
  return res.json();
}

export async function fetchDatasetStats(): Promise<DatasetStats> {
  const res = await fetch(`${API_BASE}/dataset/stats`);
  if (!res.ok) throw new Error("Failed to load dataset stats");
  return res.json();
}

export async function startTraining(payload: {
  target: JobTarget;
  task_type: JobType;
  epochs?: number;
  batch_size?: number;
  imgsz?: number;
  base_weights_path?: string;
}): Promise<TrainingJobItem> {
  const res = await fetch(`${API_BASE}/training/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to start training");
  }
  return res.json();
}

export async function fetchTrainingJobs(): Promise<TrainingJobItem[]> {
  const res = await fetch(`${API_BASE}/training/jobs`);
  if (!res.ok) throw new Error("Failed to load training jobs");
  return res.json();
}

export async function fetchJobDetails(jobId: number): Promise<TrainingJobItem> {
  const res = await fetch(`${API_BASE}/training/jobs/${jobId}`);
  if (!res.ok) throw new Error("Failed to load job details");
  return res.json();
}

export async function fetchJobLogs(jobId: number, lines: number = 100): Promise<{ job_id: number; logs: string }> {
  const res = await fetch(`${API_BASE}/training/jobs/${jobId}/logs?lines=${lines}`);
  if (!res.ok) throw new Error("Failed to fetch logs");
  return res.json();
}

export async function cancelTrainingJob(jobId: number): Promise<void> {
  const res = await fetch(`${API_BASE}/training/jobs/${jobId}/cancel`, { method: "POST" });
  if (!res.ok) throw new Error("Failed to cancel job");
}

export async function promoteWeights(jobId: number): Promise<{
  job_id: number;
  promoted_weights: string;
  videos_updated: number;
  telemetry: {
    total_samples: number;
    vehicle_class_accuracy_pct: number;
    plate_exact_match_pct: number;
    false_positive_rate_pct: number;
  };
}> {
  const res = await fetch(`${API_BASE}/training/jobs/${jobId}/promote`, { method: "POST" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to promote weights");
  }
  return res.json();
}
