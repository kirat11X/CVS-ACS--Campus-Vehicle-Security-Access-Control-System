import React, { useEffect, useState, useRef } from "react";
import {
  AvailableVideo,
  FolderScanResult,
  RunnerProgress,
  VideoQueueItem,
} from "../types/trainer";
import {
  addFolderToQueue,
  addVideoToQueue,
  cancelRun,
  deleteVideoFromQueue,
  fetchAvailableVideos,
  fetchProgress,
  fetchQueue,
  reorderQueue,
  runNextVideo,
  scanFolder,
  uploadVideo,
} from "../api/trainerClient";
import {
  Play,
  Square,
  Plus,
  Trash2,
  ArrowUp,
  ArrowDown,
  Video,
  Layers,
  Cpu,
  CheckCircle2,
  Clock,
  AlertCircle,
  RefreshCw,
  UploadCloud,
  FileVideo,
  FolderOpen,
  Folder,
  Search,
  ListPlus,
  Zap,
} from "lucide-react";

interface Props {
  onVideoSelectedForReview: (videoId: number) => void;
}

export const Step1VideoQueue: React.FC<Props> = ({ onVideoSelectedForReview }) => {
  const [queue, setQueue] = useState<VideoQueueItem[]>([]);
  const [availableVideos, setAvailableVideos] = useState<AvailableVideo[]>([]);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<RunnerProgress | null>(null);

  // Ingestion mode: 'upload' | 'library' | 'path'
  const [inputMode, setInputMode] = useState<"upload" | "library" | "path">("upload");

  // Form states
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState("");
  const [customPath, setCustomPath] = useState("");
  const [folderScanResult, setFolderScanResult] = useState<FolderScanResult | null>(null);
  const [scanningFolder, setScanningFolder] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [isRecursive, setIsRecursive] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadData = async () => {
    try {
      setLoading(true);
      const [q, vids] = await Promise.all([
        fetchQueue(),
        fetchAvailableVideos(),
      ]);
      setQueue(q);
      setAvailableVideos(vids);

      const runningVid = q.find((v) => v.status === "PROCESSING");
      if (runningVid) {
        const p = await fetchProgress().catch(() => null);
        if (p && p.status === "PROCESSING") {
          setRunning(true);
        } else {
          setRunning(false);
        }
      } else {
        setRunning(false);
      }
    } catch (err) {
      console.error("Failed to load queue data", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  // Poll progress when running
  useEffect(() => {
    let interval: any = null;
    if (running) {
      interval = setInterval(async () => {
        try {
          const p = await fetchProgress();
          setProgress(p);

          if (p.status === "READY_FOR_REVIEW" && p.video_id) {
            setRunning(false);
            const updated = await fetchQueue();
            setQueue(updated);
            const targetVid = updated.find((v) => v.id === p.video_id);
            if (targetVid && targetVid.status === "READY_FOR_REVIEW") {
              onVideoSelectedForReview(p.video_id);
            }
          } else if (p.status === "FAILED" || p.status === "IDLE") {
            setRunning(false);
            const updated = await fetchQueue();
            setQueue(updated);
          }
        } catch (e) {
          console.error("Progress poll error", e);
        }
      }, 1000);
    }
    return () => clearInterval(interval);
  }, [running, onVideoSelectedForReview]);

  // Upload and immediately run model
  const handleUploadAndRun = async (autoRun: boolean = true) => {
    if (!uploadFile) return;

    try {
      setUploading(true);
      setUploadError(null);
      const uploaded = await uploadVideo(uploadFile, "GATE_1");
      setUploadFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      await loadData();

      if (autoRun) {
        setRunning(true);
        await runNextVideo(uploaded.id);
      }
    } catch (err: any) {
      setUploadError(err.message || "Failed to upload video");
      setRunning(false);
    } finally {
      setUploading(false);
    }
  };

  const handleScanFolder = async () => {
    const target = customPath.trim();
    if (!target) return;
    try {
      setScanningFolder(true);
      setScanError(null);
      const res = await scanFolder(target, isRecursive);
      setFolderScanResult(res);
    } catch (err: any) {
      setScanError(err.message || "Could not scan folder");
      setFolderScanResult(null);
    } finally {
      setScanningFolder(false);
    }
  };

  const handleAddAndRunFolder = async (autoRun: boolean = true) => {
    const target = customPath.trim();
    if (!target) return;
    try {
      setLoading(true);
      const res = await addFolderToQueue({
        folder_path: target,
        gate_id: "GATE_1",
        recursive: isRecursive,
      });
      setCustomPath("");
      setFolderScanResult(null);
      await loadData();

      if (autoRun && res.items.length > 0) {
        setRunning(true);
        await runNextVideo(res.items[0].id);
      }
    } catch (err: any) {
      alert(`Error adding folder to queue: ${err.message}`);
    } finally {
      setLoading(false);
    }
  };

  const handleAddAndRunFromLibraryOrPath = async (autoRun: boolean = true) => {
    const finalPath = selectedPath || customPath.trim();
    if (!finalPath) return;

    try {
      const added = await addVideoToQueue({
        video_path: finalPath,
        gate_id: "GATE_1",
      });
      setSelectedPath("");
      setCustomPath("");
      await loadData();

      if (autoRun) {
        setRunning(true);
        await runNextVideo(added.id);
      }
    } catch (err: any) {
      alert(`Error adding video: ${err.message}`);
    }
  };

  const handleRunNext = async (specificId?: number) => {
    try {
      setRunning(true);
      await runNextVideo(specificId);
    } catch (err: any) {
      setRunning(false);
      alert(`Could not start video: ${err.message}`);
    }
  };

  const handleCancel = async () => {
    if (confirm("Cancel current video processing?")) {
      try {
        await cancelRun();
        setRunning(false);
        await loadData();
      } catch (err: any) {
        alert(`Error cancelling: ${err.message}`);
      }
    }
  };

  const handleDelete = async (id: number) => {
    if (confirm("Remove this video from queue?")) {
      try {
        await deleteVideoFromQueue(id);
        await loadData();
      } catch (err: any) {
        alert(`Error deleting: ${err.message}`);
      }
    }
  };

  const handleMove = async (index: number, direction: "up" | "down") => {
    const targetIdx = direction === "up" ? index - 1 : index + 1;
    if (targetIdx < 0 || targetIdx >= queue.length) return;

    const newQueue = [...queue];
    const [moved] = newQueue.splice(index, 1);
    newQueue.splice(targetIdx, 0, moved);

    setQueue(newQueue);
    await reorderQueue(newQueue.map((v) => v.id));
  };

  const nextQueuedVideo = queue.find((v) => v.status === "QUEUED") || queue.find((v) => v.status === "FAILED");
  const pct =
    progress && progress.total_frames > 0
      ? Math.min(100, Math.round((progress.frames_processed / progress.total_frames) * 100))
      : 0;

  return (
    <div className="space-y-6">
      {/* Top Banner & Run Next Video CTA */}
      <div className="bg-gray-900 border border-gray-800 rounded-xl p-6 shadow-xl flex flex-col md:flex-row items-center justify-between gap-6">
        <div>
          <div className="flex items-center gap-3">
            <span className="p-2.5 bg-blue-600/20 text-blue-400 rounded-lg">
              <Layers className="w-6 h-6" />
            </span>
            <div>
              <h2 className="text-xl font-bold text-white">Sequential Video Processing Pipeline</h2>
              <p className="text-sm text-gray-400">
                Upload your video $\rightarrow$ model extracts vehicle & plate proposals $\rightarrow$ pause for review & editing $\rightarrow$ sync & train.
              </p>
            </div>
          </div>

          {nextQueuedVideo && (
            <div className="mt-4 flex flex-wrap items-center gap-4 text-xs text-gray-300">
              <span className="flex items-center gap-1.5 font-medium">
                <Video className="w-4 h-4 text-blue-400" />
                Next Up: <code className="text-blue-300 bg-gray-800 px-2 py-0.5 rounded font-mono">{nextQueuedVideo.video_filename}</code>
              </span>
              <span className="flex items-center gap-1.5">
                <Cpu className="w-4 h-4 text-emerald-400" />
                Detector: <span className="text-gray-400">{nextQueuedVideo.active_detector_weight?.split("/").pop()}</span>
              </span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-3 w-full md:w-auto">
          {running ? (
            <button
              onClick={handleCancel}
              className="flex-1 md:flex-none flex items-center justify-center gap-2 px-6 py-3.5 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-lg shadow-lg shadow-red-900/30 transition-all cursor-pointer"
            >
              <Square className="w-5 h-5 fill-current" />
              Cancel Processing
            </button>
          ) : (
            <button
              onClick={() => handleRunNext(nextQueuedVideo?.id)}
              disabled={!nextQueuedVideo}
              className={`flex-1 md:flex-none flex items-center justify-center gap-2 px-8 py-3.5 font-bold rounded-lg shadow-lg transition-all ${
                nextQueuedVideo
                  ? "bg-blue-600 hover:bg-blue-500 text-white shadow-blue-900/40 cursor-pointer"
                  : "bg-gray-800 text-gray-500 cursor-not-allowed"
              }`}
            >
              <Play className="w-5 h-5 fill-current" />
              {nextQueuedVideo
                ? nextQueuedVideo.status === "FAILED"
                  ? `Retry Video (${nextQueuedVideo.video_filename})`
                  : `Run Next Video (${nextQueuedVideo.video_filename})`
                : "Queue Empty"}
            </button>
          )}
        </div>
      </div>

      {/* Live Processing Card */}
      {running && progress && (
        <div className="bg-blue-950/40 border border-blue-500/40 rounded-xl p-6 shadow-2xl animate-fade-in">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <span className="relative flex h-3 w-3">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-3 w-3 bg-blue-500"></span>
              </span>
              <span className="font-semibold text-blue-200">
                Processing Video #{progress.video_id}...
              </span>
            </div>
            <div className="text-sm font-mono text-blue-300">
              {progress.total_frames > 0 && progress.total_frames !== progress.frames_processed
                ? `${progress.frames_processed} / ${progress.total_frames} frames (${pct}%)`
                : `${progress.frames_processed} frames scanned`}
            </div>
          </div>

          {/* Progress Bar */}
          <div className="w-full bg-gray-950 rounded-full h-3.5 overflow-hidden border border-gray-800 p-0.5">
            {progress.total_frames > 0 && progress.total_frames !== progress.frames_processed ? (
              <div
                className="bg-gradient-to-r from-blue-600 via-indigo-500 to-emerald-400 h-full rounded-full transition-all duration-300"
                style={{ width: `${pct}%` }}
              ></div>
            ) : (
              <div className="bg-gradient-to-r from-blue-600 to-emerald-400 h-full rounded-full w-full animate-pulse"></div>
            )}
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-4 pt-4 border-t border-blue-900/40 text-center">
            <div>
              <div className="text-xs text-blue-400 uppercase tracking-wider">Tracks Captured</div>
              <div className="text-2xl font-bold text-white mt-0.5">{progress.tracks_found}</div>
            </div>
            <div>
              <div className="text-xs text-blue-400 uppercase tracking-wider">Inference Speed</div>
              <div className="text-2xl font-bold text-white mt-0.5">{progress.fps} FPS</div>
            </div>
            <div>
              <div className="text-xs text-blue-400 uppercase tracking-wider">Estimated Remaining</div>
              <div className="text-2xl font-bold text-white mt-0.5">{progress.eta_seconds}s</div>
            </div>
            <div>
              <div className="text-xs text-blue-400 uppercase tracking-wider">Stage Status</div>
              <div className="text-sm font-semibold text-emerald-400 mt-1.5 flex items-center justify-center gap-1">
                <CheckCircle2 className="w-4 h-4" /> UVH-26 Gatekeeper + OCR Active
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Main Grid: Upload Video & Sequential Queue */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Video Ingestion Box (5 columns) */}
        <div className="lg:col-span-5 bg-gray-900 border border-gray-800 rounded-xl p-5 shadow-lg h-fit space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-white text-base flex items-center gap-2">
              <UploadCloud className="w-5 h-5 text-blue-400" /> Upload Video
            </h3>
            <span className="text-xs text-gray-500 font-mono">Sequential Runner</span>
          </div>

          {/* Mode Switcher */}
          <div className="grid grid-cols-3 gap-1 bg-gray-950 p-1 rounded-lg border border-gray-800 text-xs">
            <button
              type="button"
              onClick={() => setInputMode("upload")}
              className={`py-1.5 rounded font-semibold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                inputMode === "upload"
                  ? "bg-blue-600 text-white shadow"
                  : "text-gray-400 hover:text-white"
              }`}
            >
              <UploadCloud className="w-3.5 h-3.5" /> Upload File
            </button>
            <button
              type="button"
              onClick={() => setInputMode("library")}
              className={`py-1.5 rounded font-semibold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                inputMode === "library"
                  ? "bg-blue-600 text-white shadow"
                  : "text-gray-400 hover:text-white"
              }`}
            >
              <FolderOpen className="w-3.5 h-3.5" /> Campus Library
            </button>
            <button
              type="button"
              onClick={() => setInputMode("path")}
              className={`py-1.5 rounded font-semibold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                inputMode === "path"
                  ? "bg-blue-600 text-white shadow"
                  : "text-gray-400 hover:text-white"
              }`}
            >
              <Folder className="w-3.5 h-3.5" /> Folder / Path
            </button>
          </div>

          {/* Mode 1: Direct File Upload */}
          {inputMode === "upload" && (
            <div className="space-y-3">
              <input
                ref={fileInputRef}
                type="file"
                accept="video/mp4,video/avi,video/mov,video/mkv,video/mp2t,.ts,video/*"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) setUploadFile(f);
                }}
                className="hidden"
                id="video-upload-input"
              />

              <label
                htmlFor="video-upload-input"
                className="border-2 border-dashed border-gray-700 hover:border-blue-500 rounded-xl p-8 flex flex-col items-center justify-center text-center cursor-pointer bg-gray-950/60 hover:bg-gray-950 transition-all group"
              >
                <div className="p-3.5 bg-blue-500/10 text-blue-400 group-hover:scale-110 rounded-full transition-all mb-3">
                  <UploadCloud className="w-8 h-8" />
                </div>
                {uploadFile ? (
                  <div>
                    <div className="font-bold text-white text-sm break-all">{uploadFile.name}</div>
                    <div className="text-xs text-emerald-400 mt-1 font-mono">
                      {(uploadFile.size / (1024 * 1024)).toFixed(1)} MB • Ready to Run
                    </div>
                  </div>
                ) : (
                  <div>
                    <div className="font-semibold text-white text-sm">Choose Video File or Drag Here</div>
                    <div className="text-xs text-gray-500 mt-1">Dashcam .TS, MP4, AVI, MOV, MKV</div>
                  </div>
                )}
              </label>

              {uploadError && (
                <div className="text-xs text-red-400 bg-red-950/30 border border-red-900/50 p-2.5 rounded-lg flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 flex-shrink-0" />
                  <span>{uploadError}</span>
                </div>
              )}

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => handleUploadAndRun(true)}
                  disabled={!uploadFile || uploading || running}
                  className="flex-1 py-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 disabled:opacity-40 text-white font-bold rounded-lg text-sm transition-all cursor-pointer flex items-center justify-center gap-2 shadow-lg shadow-blue-900/40"
                >
                  <Zap className="w-4 h-4 fill-current" />
                  {uploading ? "Uploading & Starting..." : "Upload & Run Model Now"}
                </button>
                <button
                  type="button"
                  onClick={() => handleUploadAndRun(false)}
                  disabled={!uploadFile || uploading}
                  className="px-4 py-3 bg-gray-800 hover:bg-gray-750 disabled:opacity-30 text-gray-300 font-semibold rounded-lg text-xs transition-all cursor-pointer"
                  title="Upload and place in queue without starting immediately"
                >
                  Queue Only
                </button>
              </div>
            </div>
          )}

          {/* Mode 2: Campus Library */}
          {inputMode === "library" && (
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5">
                  Choose from TRAINING_VIDEOS/
                </label>
                <select
                  value={selectedPath}
                  onChange={(e) => setSelectedPath(e.target.value)}
                  className="w-full bg-gray-950 border border-gray-700 rounded-lg px-3 py-2.5 text-sm text-gray-200 focus:outline-none focus:border-blue-500"
                >
                  <option value="">-- Choose available gate video --</option>
                  {availableVideos.map((v) => (
                    <option key={v.filename} value={v.relative_path}>
                      {v.filename} ({v.size_mb} MB)
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => handleAddAndRunFromLibraryOrPath(true)}
                  disabled={!selectedPath || running}
                  className="flex-1 py-3 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white font-bold rounded-lg text-sm transition-all cursor-pointer flex items-center justify-center gap-2"
                >
                  <Zap className="w-4 h-4 fill-current" /> Add & Run Model
                </button>
                <button
                  type="button"
                  onClick={() => handleAddAndRunFromLibraryOrPath(false)}
                  disabled={!selectedPath}
                  className="px-4 py-3 bg-gray-800 hover:bg-gray-750 disabled:opacity-30 text-gray-300 font-semibold rounded-lg text-xs transition-all cursor-pointer"
                >
                  Queue Only
                </button>
              </div>
            </div>
          )}

          {/* Mode 3: Local Folder or File Path */}
          {inputMode === "path" && (
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5 flex items-center justify-between">
                  <span>Folder or Video File Path</span>
                  <span className="text-[10px] text-blue-400 lowercase font-normal">.ts, .mp4, .mkv, .avi</span>
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={customPath}
                    onChange={(e) => {
                      setCustomPath(e.target.value);
                      setFolderScanResult(null);
                      setScanError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleScanFolder();
                      }
                    }}
                    placeholder="/path/to/dashcam_folder/ or video.ts"
                    className="flex-1 bg-gray-950 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 focus:outline-none focus:border-blue-500 font-mono"
                  />
                  <button
                    type="button"
                    onClick={handleScanFolder}
                    disabled={!customPath.trim() || scanningFolder}
                    className="px-3 py-2 bg-gray-800 hover:bg-gray-700 disabled:opacity-40 text-gray-200 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer border border-gray-700 transition-all"
                    title="Scan folder for video files"
                  >
                    <Search className="w-3.5 h-3.5 text-blue-400" />
                    {scanningFolder ? "Scanning..." : "Scan"}
                  </button>
                </div>
              </div>

              {scanError && (
                <div className="text-xs text-red-400 bg-red-950/30 border border-red-900/50 p-2 rounded-lg font-mono">
                  {scanError}
                </div>
              )}

              {/* Folder Scan Preview Box */}
              {folderScanResult && (
                <div className="bg-blue-950/30 border border-blue-500/30 rounded-lg p-3 space-y-2.5 animate-fade-in">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-blue-200 flex items-center gap-1.5">
                      <Folder className="w-4 h-4 text-blue-400" />
                      Found {folderScanResult.total_videos} Videos
                    </span>
                    <label className="flex items-center gap-1.5 text-gray-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isRecursive}
                        onChange={(e) => setIsRecursive(e.target.checked)}
                        className="rounded bg-gray-800 border-gray-700 text-blue-600 focus:ring-0"
                      />
                      <span>Recursive</span>
                    </label>
                  </div>

                  <div className="max-h-28 overflow-y-auto space-y-1 bg-gray-950/60 p-2 rounded border border-gray-800/80 font-mono text-[11px] text-gray-300">
                    {folderScanResult.videos.slice(0, 5).map((f) => (
                      <div key={f.relative_path} className="flex justify-between items-center text-gray-400">
                        <span className="truncate max-w-[200px] text-white">{f.filename}</span>
                        <span className="text-[10px] text-gray-500 ml-2">{f.size_mb} MB</span>
                      </div>
                    ))}
                    {folderScanResult.total_videos > 5 && (
                      <div className="text-[10px] text-blue-400 pt-0.5">
                        + {folderScanResult.total_videos - 5} more videos in folder
                      </div>
                    )}
                  </div>

                  <div className="flex gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => handleAddAndRunFolder(true)}
                      disabled={running || folderScanResult.total_videos === 0}
                      className="flex-1 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white font-bold rounded-lg text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 shadow"
                    >
                      <Zap className="w-3.5 h-3.5 fill-current" />
                      Queue All ({folderScanResult.total_videos}) & Run #1
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddAndRunFolder(false)}
                      disabled={folderScanResult.total_videos === 0}
                      className="px-3 py-2.5 bg-gray-800 hover:bg-gray-750 disabled:opacity-30 text-gray-300 font-semibold rounded-lg text-xs transition-all cursor-pointer flex items-center gap-1"
                    >
                      <ListPlus className="w-3.5 h-3.5" /> Queue All Only
                    </button>
                  </div>
                </div>
              )}

              {/* Fallback buttons if user didn't scan or has a single file */}
              {!folderScanResult && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      if (!customPath.match(/\.(ts|mp4|avi|mov|mkv|webm)$/i)) {
                        await handleAddAndRunFolder(true);
                      } else {
                        await handleAddAndRunFromLibraryOrPath(true);
                      }
                    }}
                    disabled={!customPath.trim() || running}
                    className="flex-1 py-3 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white font-bold rounded-lg text-sm transition-all cursor-pointer flex items-center justify-center gap-2"
                  >
                    <Zap className="w-4 h-4 fill-current" /> Add & Run Model
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!customPath.match(/\.(ts|mp4|avi|mov|mkv|webm)$/i)) {
                        await handleAddAndRunFolder(false);
                      } else {
                        await handleAddAndRunFromLibraryOrPath(false);
                      }
                    }}
                    disabled={!customPath.trim()}
                    className="px-4 py-3 bg-gray-800 hover:bg-gray-750 disabled:opacity-30 text-gray-300 font-semibold rounded-lg text-xs transition-all cursor-pointer"
                  >
                    Queue Only
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right: Sequential Queue List (7 columns) */}
        <div className="lg:col-span-7 bg-gray-900 border border-gray-800 rounded-xl p-5 shadow-lg">
          <div className="flex items-center justify-between mb-4">
            <h3 className="font-bold text-white text-base flex items-center gap-2">
              <Video className="w-4 h-4 text-emerald-400" /> Sequential Queue ({queue.length} Videos)
            </h3>
            <button
              onClick={loadData}
              className="text-xs text-gray-400 hover:text-white flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
          </div>

          {queue.length === 0 ? (
            <div className="text-center py-20 text-gray-500 text-sm">
              <Video className="w-10 h-10 text-gray-700 mx-auto mb-2" />
              Queue is empty. Drop a video file on the left to start!
            </div>
          ) : (
            <div className="divide-y divide-gray-800 max-h-[500px] overflow-y-auto">
              {queue.map((item, idx) => {
                const isReady = item.status === "READY_FOR_REVIEW";
                const isProcessing = item.status === "PROCESSING";
                const isSynced = item.status === "SYNCED";

                return (
                  <div
                    key={item.id}
                    className="py-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3 group hover:bg-gray-800/40 px-2 rounded-lg transition-all"
                  >
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-xs text-gray-500 w-6">#{item.sequence_order}</span>
                      <div>
                        <div className="font-medium text-white text-sm flex items-center gap-2">
                          {item.video_filename}
                        </div>
                        <div className="text-xs text-gray-400 mt-0.5 flex items-center gap-3">
                          <span>Detections: <strong>{item.detections_count}</strong></span>
                          <span>Frames: <strong>{item.processed_frames}</strong>/{item.total_frames || "?"}</span>
                        </div>
                        {item.status === "FAILED" && item.error_message && (
                          <div className="text-[11px] text-red-400 mt-1 max-w-md font-mono" title={item.error_message}>
                            Error: {item.error_message}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 self-end md:self-center">
                      {isReady && (
                        <button
                          onClick={() => onVideoSelectedForReview(item.id)}
                          className="px-3 py-1 bg-amber-500/20 text-amber-300 border border-amber-500/30 rounded text-xs font-semibold hover:bg-amber-500/30 transition-all cursor-pointer flex items-center gap-1.5"
                        >
                          <Clock className="w-3.5 h-3.5" /> Review Results
                        </button>
                      )}
                      {isProcessing && (
                        <span className="px-3 py-1 bg-blue-500/20 text-blue-300 border border-blue-500/30 rounded text-xs font-semibold animate-pulse">
                          Processing
                        </span>
                      )}
                      {isSynced && (
                        <button
                          onClick={() => onVideoSelectedForReview(item.id)}
                          className="px-2.5 py-1 bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 rounded text-xs font-semibold flex items-center gap-1 hover:bg-emerald-500/30 cursor-pointer"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" /> Synced
                        </button>
                      )}
                      {item.status === "QUEUED" && (
                        <span className="px-2.5 py-1 bg-gray-800 text-gray-400 rounded text-xs font-medium">
                          Queued
                        </span>
                      )}
                      {item.status === "FAILED" && (
                        <div className="flex items-center gap-1.5">
                          <span
                            className="px-2.5 py-1 bg-red-500/20 text-red-400 border border-red-500/30 rounded text-xs font-medium flex items-center gap-1"
                            title={item.error_message || "Video processing failed"}
                          >
                            <AlertCircle className="w-3.5 h-3.5" /> Failed
                          </span>
                          <button
                            onClick={() => handleRunNext(item.id)}
                            disabled={running}
                            className="px-2.5 py-1 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded text-xs font-semibold flex items-center gap-1 transition-all cursor-pointer shadow"
                            title="Retry Video Processing"
                          >
                            <Play className="w-3 h-3 fill-current" /> Retry
                          </button>
                        </div>
                      )}

                      <button
                        onClick={() => handleMove(idx, "up")}
                        disabled={idx === 0}
                        className="p-1 hover:bg-gray-700 rounded text-gray-400 hover:text-white disabled:opacity-20 cursor-pointer"
                        title="Move Up"
                      >
                        <ArrowUp className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleMove(idx, "down")}
                        disabled={idx === queue.length - 1}
                        className="p-1 hover:bg-gray-700 rounded text-gray-400 hover:text-white disabled:opacity-20 cursor-pointer"
                        title="Move Down"
                      >
                        <ArrowDown className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleDelete(item.id)}
                        className="p-1 hover:bg-red-900/50 rounded text-gray-500 hover:text-red-400 cursor-pointer ml-1"
                        title="Delete from Queue"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
