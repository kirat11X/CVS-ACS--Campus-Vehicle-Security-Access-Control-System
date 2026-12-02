import React, { useEffect, useState, useRef, useCallback } from "react";
import {
  DetectionStatus,
  PlateQuality,
  TrainerDetectionItem,
  VideoReviewSummary,
} from "../types/trainer";
import {
  addCustomFrame,
  fetchVideoDetections,
  recropDetection,
  syncVideo,
  updateDetection,
} from "../api/trainerClient";
import {
  Check,
  Crop,
  ChevronLeft,
  ChevronRight,
  Save,
  Filter,
  AlertTriangle,
  MousePointer,
  Square,
  Plus,
  Trash2,
  XCircle,
  Sparkles,
} from "lucide-react";

interface Props {
  videoId: number;
  onSyncComplete: (syncResult: any) => void;
  onBackToQueue: () => void;
}

const VEHICLE_CLASSES = [
  { key: "two_wheeler", label: "Two-Wheeler (1)" },
  { key: "auto_rickshaw", label: "Auto/3-Wheeler (2)" },
  { key: "car", label: "Car (3)" },
  { key: "bus", label: "Bus (4)" },
  { key: "truck", label: "Truck (5)" },
  { key: "other", label: "Other (6)" },
];

export const Step2GalleryEditor: React.FC<Props> = ({
  videoId,
  onSyncComplete,
  onBackToQueue,
}) => {
  const [summary, setSummary] = useState<VideoReviewSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);

  // Filters & selection
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [sortBy, setSortBy] = useState<string>("order");
  const [selectedIndex, setSelectedIndex] = useState<number>(0);

  // Active item edit state
  const [activeItem, setActiveItem] = useState<TrainerDetectionItem | null>(null);
  const [editedPlate, setEditedPlate] = useState<string>("");
  const [editedClass, setEditedClass] = useState<string>("");
  const [editedQuality, setEditedQuality] = useState<PlateQuality>("READABLE");

  // Bounding box editor state [x1, y1, x2, y2] normalized
  const [vehicleBbox, setVehicleBbox] = useState<[number, number, number, number] | null>(null);
  const [plateBbox, setPlateBbox] = useState<[number, number, number, number] | null>(null);
  const [recropping, setRecropping] = useState(false);

  // Drawing mode: 'plate' | 'vehicle' | 'view'
  const [drawMode, setDrawMode] = useState<"plate" | "vehicle" | "view">("plate");
  const [isDrawing, setIsDrawing] = useState(false);
  const [drawStart, setDrawStart] = useState<{ x: number; y: number } | null>(null);
  const [currentDragBox, setCurrentDragBox] = useState<[number, number, number, number] | null>(null);

  // Custom frame injection modal state
  const [showAddFrameModal, setShowAddFrameModal] = useState(false);
  const [customFrameIdx, setCustomFrameIdx] = useState<number>(100);
  const [addingFrame, setAddingFrame] = useState(false);

  const imageContainerRef = useRef<HTMLDivElement>(null);
  const plateInputRef = useRef<HTMLInputElement>(null);

  const loadDetections = useCallback(async (vid: number) => {
    try {
      setLoading(true);
      const data = await fetchVideoDetections(vid, {
        status: statusFilter || undefined,
        sort_by: sortBy,
      });
      setSummary(data);
      if (data.detections.length > 0) {
        const item = data.detections[0];
        setActiveItem(item);
        const initPlate =
          item.plate_quality === "NON_READABLE" || item.plate_quality === "NO_PLATE"
            ? ""
            : item.gt_plate_text ?? item.pred_plate_text ?? "";
        setEditedPlate(initPlate);
        setEditedClass(item.gt_vehicle_class || item.pred_vehicle_class || "car");
        setEditedQuality(item.plate_quality);
        setVehicleBbox(item.gt_vehicle_bbox || item.pred_vehicle_bbox || null);
        setPlateBbox(item.gt_plate_bbox || item.pred_plate_bbox || null);
        setSelectedIndex(0);

        // If no plate was detected, auto-switch to draw plate mode
        if (!item.gt_plate_bbox && !item.pred_plate_bbox) {
          setDrawMode("plate");
        }
      } else {
        setActiveItem(null);
      }
    } catch (err) {
      console.error("Failed to load detections", err);
    } finally {
      setLoading(false);
    }
  }, [statusFilter, sortBy]);

  useEffect(() => {
    loadDetections(videoId);
  }, [videoId, loadDetections]);

  const selectDetection = (idx: number) => {
    if (!summary || !summary.detections[idx]) return;
    const item = summary.detections[idx];
    setSelectedIndex(idx);
    setActiveItem(item);
    const initPlate =
      item.plate_quality === "NON_READABLE" || item.plate_quality === "NO_PLATE"
        ? ""
        : item.gt_plate_text ?? item.pred_plate_text ?? "";
    setEditedPlate(initPlate);
    setEditedClass(item.gt_vehicle_class || item.pred_vehicle_class || "car");
    setEditedQuality(item.plate_quality);
    setVehicleBbox(item.gt_vehicle_bbox || item.pred_vehicle_bbox || null);
    setPlateBbox(item.gt_plate_bbox || item.pred_plate_bbox || null);
    setCurrentDragBox(null);

    if (!item.gt_plate_bbox && !item.pred_plate_bbox) {
      setDrawMode("plate");
    }
  };

  // Auto-save detection changes
  const saveActiveItem = async (
    updates: {
      status?: DetectionStatus;
      gt_vehicle_class?: string;
      gt_plate_text?: string;
      plate_quality?: PlateQuality;
      gt_vehicle_bbox?: [number, number, number, number];
      gt_plate_bbox?: [number, number, number, number];
    },
    advance: boolean = false
  ) => {
    if (!activeItem) return;

    try {
      const updated = await updateDetection(activeItem.id, updates);

      if (summary) {
        const newDets = [...summary.detections];
        newDets[selectedIndex] = updated;
        setSummary({
          ...summary,
          detections: newDets,
          pending_count: newDets.filter((d) => d.status === "PENDING").length,
          approved_count: newDets.filter((d) => d.status === "APPROVED").length,
          edited_count: newDets.filter((d) => d.status === "EDITED").length,
          false_positive_count: newDets.filter((d) => d.status === "FALSE_POSITIVE").length,
          deleted_count: newDets.filter((d) => d.status === "DELETED").length,
        });
        setActiveItem(updated);
      }

      if (advance && summary && selectedIndex < summary.detections.length - 1) {
        selectDetection(selectedIndex + 1);
      }
    } catch (e) {
      console.error("Failed to update detection", e);
    }
  };

  // Interactive mouse drawing logic
  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (drawMode === "view" || !imageContainerRef.current) return;
    const rect = imageContainerRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));

    setIsDrawing(true);
    setDrawStart({ x, y });
    setCurrentDragBox([x, y, x, y]);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDrawing || !drawStart || !imageContainerRef.current) return;
    const rect = imageContainerRef.current.getBoundingClientRect();
    const currentX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const currentY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));

    const x1 = Math.min(drawStart.x, currentX);
    const y1 = Math.min(drawStart.y, currentY);
    const x2 = Math.max(drawStart.x, currentX);
    const y2 = Math.max(drawStart.y, currentY);

    setCurrentDragBox([x1, y1, x2, y2]);
  };

  const handleMouseUp = async () => {
    if (!isDrawing || !currentDragBox || !activeItem) {
      setIsDrawing(false);
      setDrawStart(null);
      return;
    }

    setIsDrawing(false);
    setDrawStart(null);

    const [x1, y1, x2, y2] = currentDragBox;
    // Minimum size check (must be at least 1% wide/high)
    if (x2 - x1 < 0.01 || y2 - y1 < 0.01) {
      setCurrentDragBox(null);
      return;
    }

    const box: [number, number, number, number] = [
      parseFloat(x1.toFixed(4)),
      parseFloat(y1.toFixed(4)),
      parseFloat(x2.toFixed(4)),
      parseFloat(y2.toFixed(4)),
    ];

    try {
      setRecropping(true);
      if (drawMode === "plate") {
        setPlateBbox(box);
        const updated = await recropDetection(activeItem.id, {
          plate_bbox: box,
        });
        setActiveItem(updated);
        setEditedPlate(updated.gt_plate_text || updated.pred_plate_text || "");
        setEditedQuality("READABLE");

        if (summary) {
          const newDets = [...summary.detections];
          newDets[selectedIndex] = updated;
          setSummary({ ...summary, detections: newDets });
        }

        // Focus plate text input so user can easily type/confirm
        setTimeout(() => plateInputRef.current?.focus(), 50);
      } else if (drawMode === "vehicle") {
        setVehicleBbox(box);
        const updated = await recropDetection(activeItem.id, {
          vehicle_bbox: box,
        });
        setActiveItem(updated);
        if (summary) {
          const newDets = [...summary.detections];
          newDets[selectedIndex] = updated;
          setSummary({ ...summary, detections: newDets });
        }
      }
    } catch (err: any) {
      alert(`Error applying drawn box: ${err.message}`);
    } finally {
      setRecropping(false);
      setCurrentDragBox(null);
    }
  };

  // Add missed frame
  const handleAddCustomFrame = async () => {
    try {
      setAddingFrame(true);
      const newDet = await addCustomFrame(videoId, customFrameIdx);
      setShowAddFrameModal(false);
      // Reload detections and select newly created item
      const data = await fetchVideoDetections(videoId);
      setSummary(data);
      const newIdx = data.detections.findIndex((d) => d.id === newDet.id);
      if (newIdx !== -1) {
        selectDetection(newIdx);
      }
    } catch (err: any) {
      alert(`Could not extract frame: ${err.message}`);
    } finally {
      setAddingFrame(false);
    }
  };

  // Keyboard navigation & shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const isInput = target.tagName === "INPUT" || target.tagName === "TEXTAREA";

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (selectedIndex > 0) selectDetection(selectedIndex - 1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (summary && selectedIndex < summary.detections.length - 1) {
          selectDetection(selectedIndex + 1);
        }
      } else if (!isInput) {
        if (e.key === "a" || e.key === "A" || e.key === "Enter") {
          e.preventDefault();
          saveActiveItem({ status: "APPROVED", gt_plate_text: editedPlate, gt_vehicle_class: editedClass }, true);
        } else if (e.key === "x" || e.key === "X") {
          e.preventDefault();
          saveActiveItem({ status: "FALSE_POSITIVE" }, true);
        } else if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          saveActiveItem({ status: "DELETED" }, true);
        } else if (e.key === "p" || e.key === "P") {
          e.preventDefault();
          plateInputRef.current?.focus();
        } else if (e.key === "d" || e.key === "D") {
          e.preventDefault();
          setDrawMode((prev) => (prev === "plate" ? "view" : "plate"));
        } else if (["1", "2", "3", "4", "5", "6"].includes(e.key)) {
          e.preventDefault();
          const clsMap: Record<string, string> = {
            "1": "two_wheeler",
            "2": "auto_rickshaw",
            "3": "car",
            "4": "bus",
            "5": "truck",
            "6": "other",
          };
          const newCls = clsMap[e.key];
          setEditedClass(newCls);
          saveActiveItem({ gt_vehicle_class: newCls, status: "EDITED" }, false);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedIndex, summary, activeItem, editedPlate, editedClass]);

  const handleCommitSync = async () => {
    if (!summary) return;
    try {
      setSyncing(true);
      const res = await syncVideo(videoId);
      onSyncComplete(res);
    } catch (e: any) {
      alert(`Sync failed: ${e.message}`);
    } finally {
      setSyncing(false);
    }
  };

  if (loading) {
    return (
      <div className="py-20 text-center text-gray-400">
        Loading post-video review workspace...
      </div>
    );
  }

  if (!summary || summary.detections.length === 0) {
    return (
      <div className="bg-gray-900 border border-gray-800 rounded-xl p-8 text-center space-y-4">
        <AlertTriangle className="w-12 h-12 text-amber-400 mx-auto" />
        <h3 className="text-lg font-bold text-white">No Vehicles Detected in this Video</h3>
        <p className="text-sm text-gray-400">
          The video had zero passing vehicles, or you can extract any frame manually to annotate missed vehicles.
        </p>
        <div className="flex items-center justify-center gap-3">
          <button
            onClick={() => setShowAddFrameModal(true)}
            className="px-6 py-2.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-sm font-semibold cursor-pointer flex items-center gap-2"
          >
            <Plus className="w-4 h-4" /> Add Missed Frame from Video
          </button>
          <button
            onClick={onBackToQueue}
            className="px-6 py-2.5 bg-gray-800 hover:bg-gray-700 text-gray-300 rounded-lg text-sm font-semibold cursor-pointer"
          >
            Back to Queue
          </button>
        </div>
      </div>
    );
  }

  const isMissedPlate = !plateBbox && (!activeItem?.plate_crop_url || activeItem?.plate_quality === "NO_PLATE");

  return (
    <div className="space-y-4">
      {/* Top Telemetry & Summary Strip */}
      <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 shadow-xl flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <button
            onClick={onBackToQueue}
            className="p-2 hover:bg-gray-800 rounded-lg text-gray-400 hover:text-white transition-all cursor-pointer"
            title="Back to Video Queue"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
          <div>
            <div className="flex items-center gap-2">
              <span className="font-bold text-white text-base">{summary.video_filename}</span>
              <span className="text-xs px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 font-mono">
                Post-Video Review
              </span>
            </div>
            <div className="text-xs text-gray-400 mt-0.5 flex items-center gap-4">
              <span>Total: <strong>{summary.total_detections}</strong></span>
              <span className="text-amber-400">Pending: <strong>{summary.pending_count}</strong></span>
              <span className="text-emerald-400">Approved: <strong>{summary.approved_count}</strong></span>
              <span className="text-blue-400">Edited: <strong>{summary.edited_count}</strong></span>
              <span className="text-purple-400">Hard Negatives (FP): <strong>{summary.false_positive_count}</strong></span>
            </div>
          </div>
        </div>

        {/* Live Estimated Video Accuracies */}
        <div className="flex items-center gap-5 border-l border-r border-gray-800 px-5 py-1">
          <div className="text-center">
            <div className="text-[10px] text-gray-400 uppercase font-semibold">Vehicle Class Acc</div>
            <div className="text-sm font-bold text-blue-400">{summary.estimated_class_acc_pct}%</div>
          </div>
          <div className="text-center">
            <div className="text-[10px] text-gray-400 uppercase font-semibold">Plate Exact Acc</div>
            <div className="text-sm font-bold text-emerald-400">{summary.estimated_plate_match_pct}%</div>
          </div>
          <div className="text-center">
            <div className="text-[10px] text-gray-400 uppercase font-semibold">FP Rate</div>
            <div className="text-sm font-bold text-purple-400">{summary.estimated_fp_rate_pct}%</div>
          </div>
        </div>

        {/* Commit & Sync Button + Add Frame Button */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowAddFrameModal(true)}
            className="flex items-center gap-1.5 px-3 py-2.5 bg-gray-800 hover:bg-gray-700 text-gray-300 font-semibold rounded-lg text-xs transition-all cursor-pointer"
            title="Extract an extra frame from video to annotate"
          >
            <Plus className="w-4 h-4 text-blue-400" /> Add Frame
          </button>
          <button
            onClick={handleCommitSync}
            disabled={syncing}
            className="flex items-center gap-2 px-6 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-lg shadow-lg shadow-emerald-900/30 transition-all cursor-pointer"
          >
            <Save className="w-4 h-4" />
            {syncing ? "Syncing..." : "Commit Video & Sync to Dataset"}
          </button>
        </div>
      </div>

      {/* Filter and Sort bar */}
      <div className="flex items-center justify-between text-xs text-gray-400 px-1">
        <div className="flex items-center gap-2">
          <Filter className="w-3.5 h-3.5 text-gray-500" />
          <span>Filter:</span>
          {["", "PENDING", "APPROVED", "EDITED", "FALSE_POSITIVE"].map((st) => (
            <button
              key={st}
              onClick={() => setStatusFilter(st)}
              className={`px-2.5 py-1 rounded cursor-pointer ${
                statusFilter === st
                  ? "bg-blue-600 text-white font-semibold"
                  : "bg-gray-800 text-gray-400 hover:text-white"
              }`}
            >
              {st || "ALL"}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <span>Sort:</span>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value)}
            className="bg-gray-900 border border-gray-800 text-gray-300 rounded px-2 py-1 text-xs"
          >
            <option value="order">Chronological</option>
            <option value="conf_asc">Lowest Confidence First</option>
            <option value="conf_desc">Highest Confidence First</option>
          </select>
        </div>
      </div>

      {/* Main Split Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 h-[calc(100vh-270px)] min-h-[580px]">
        {/* Left: Filmstrip Thumbnail List (4 columns) */}
        <div className="lg:col-span-4 bg-gray-900 border border-gray-800 rounded-xl overflow-y-auto p-3 space-y-2.5 shadow-lg">
          {summary.detections.map((det, idx) => {
            const isSelected = selectedIndex === idx;
            const statusColor =
              det.status === "APPROVED"
                ? "border-emerald-500/50 bg-emerald-950/20"
                : det.status === "EDITED"
                ? "border-blue-500/50 bg-blue-950/20"
                : det.status === "FALSE_POSITIVE"
                ? "border-purple-500/50 bg-purple-950/20"
                : det.status === "DELETED"
                ? "border-red-500/50 opacity-40 bg-red-950/20"
                : "border-gray-800 bg-gray-950/60";

            return (
              <div
                key={det.id}
                onClick={() => selectDetection(idx)}
                className={`p-2.5 rounded-lg border transition-all cursor-pointer flex items-center gap-3 ${statusColor} ${
                  isSelected ? "ring-2 ring-blue-500 shadow-lg" : "hover:border-gray-700"
                }`}
              >
                <div className="w-16 h-12 bg-gray-950 rounded border border-gray-800 overflow-hidden flex-shrink-0 relative">
                  {det.plate_crop_url ? (
                    <img
                      src={det.plate_crop_url}
                      alt="plate"
                      className="w-full h-full object-cover"
                    />
                  ) : det.vehicle_crop_url ? (
                    <img
                      src={det.vehicle_crop_url}
                      alt="vehicle"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="text-[10px] text-gray-500 flex items-center justify-center h-full text-center px-1">
                      No Plate
                    </div>
                  )}
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-bold text-white truncate">
                      {det.plate_quality === "NON_READABLE"
                        ? "NON-READABLE"
                        : det.gt_plate_text || det.pred_plate_text || "NO PLATE"}
                    </span>
                    <span
                      className={`text-[9px] font-bold px-1.5 py-0.2 rounded uppercase ${
                        det.status === "APPROVED"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : det.status === "EDITED"
                          ? "bg-blue-500/20 text-blue-300"
                          : det.status === "FALSE_POSITIVE"
                          ? "bg-purple-500/20 text-purple-300"
                          : det.status === "DELETED"
                          ? "bg-red-500/20 text-red-300"
                          : "bg-amber-500/20 text-amber-300"
                      }`}
                    >
                      {det.status}
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-[11px] text-gray-400 mt-1">
                    <span>
                      {det.gt_vehicle_class || det.pred_vehicle_class} • #{det.track_id}
                    </span>
                    <span className="font-mono text-gray-500">
                      {det.plate_quality === "NON_READABLE" ? (
                        <span className="text-rose-400 font-medium">Non-Readable</span>
                      ) : (
                        `OCR: ${Math.round((det.pred_plate_ocr_conf || 0) * 100)}%`
                      )}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Right: Active Inspection & Annotation Canvas (8 columns) */}
        {activeItem ? (
          <div className="lg:col-span-8 bg-gray-900 border border-gray-800 rounded-xl overflow-hidden shadow-lg flex flex-col">
            {/* Active Header & Tool Mode Toolbar */}
            <div className="p-3 bg-gray-950 border-b border-gray-800 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="text-xs text-gray-400 font-mono">
                  Item {selectedIndex + 1} of {summary.detections.length}
                </span>
                <span className="text-xs bg-gray-800 px-2 py-0.5 rounded text-gray-300 font-mono">
                  Track: {activeItem.track_id} | Frame #{activeItem.frame_index}
                </span>
              </div>

              {/* Drawing Mode Selector */}
              <div className="flex items-center gap-1.5 bg-gray-900 p-1 rounded-lg border border-gray-800 text-xs">
                <button
                  onClick={() => setDrawMode("plate")}
                  className={`px-2.5 py-1 rounded font-semibold cursor-pointer flex items-center gap-1.5 transition-all ${
                    drawMode === "plate"
                      ? "bg-emerald-600 text-white shadow"
                      : "text-emerald-400 hover:text-white"
                  }`}
                  title="Click & drag on image to draw a plate box"
                >
                  <Square className="w-3.5 h-3.5 fill-current" /> Draw Plate (D)
                </button>
                <button
                  onClick={() => setDrawMode("vehicle")}
                  className={`px-2.5 py-1 rounded font-semibold cursor-pointer flex items-center gap-1.5 transition-all ${
                    drawMode === "vehicle"
                      ? "bg-blue-600 text-white shadow"
                      : "text-blue-400 hover:text-white"
                  }`}
                  title="Click & drag on image to draw a vehicle box"
                >
                  <Square className="w-3.5 h-3.5 fill-current" /> Draw Vehicle
                </button>
                <button
                  onClick={() => setDrawMode("view")}
                  className={`px-2.5 py-1 rounded font-medium cursor-pointer flex items-center gap-1 transition-all ${
                    drawMode === "view"
                      ? "bg-gray-700 text-white"
                      : "text-gray-400 hover:text-white"
                  }`}
                  title="View mode"
                >
                  <MousePointer className="w-3.5 h-3.5" /> View
                </button>
              </div>

              {/* Navigation */}
              <div className="flex items-center gap-2">
                <button
                  onClick={() => selectedIndex > 0 && selectDetection(selectedIndex - 1)}
                  disabled={selectedIndex === 0}
                  className="px-2 py-1 bg-gray-800 hover:bg-gray-700 text-gray-300 rounded text-xs disabled:opacity-30 cursor-pointer flex items-center gap-1"
                >
                  <ChevronLeft className="w-3.5 h-3.5" /> Prev
                </button>
                <button
                  onClick={() => summary && selectedIndex < summary.detections.length - 1 && selectDetection(selectedIndex + 1)}
                  disabled={summary ? selectedIndex >= summary.detections.length - 1 : true}
                  className="px-2 py-1 bg-gray-800 hover:bg-gray-700 text-gray-300 rounded text-xs disabled:opacity-30 cursor-pointer flex items-center gap-1"
                >
                  Next <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              {/* Missed Plate Attention Alert */}
              {isMissedPlate && (
                <div className="bg-amber-950/40 border border-amber-500/50 p-3 rounded-lg flex items-center gap-2.5 text-xs text-amber-200 animate-pulse">
                  <AlertTriangle className="w-5 h-5 text-amber-400 flex-shrink-0" />
                  <div>
                    <strong>Number Plate Not Detected:</strong> Click and drag a rectangle over the license plate on the image below. The system will crop it and read its characters immediately!
                  </div>
                </div>
              )}

              {/* Full Frame Interactive Drawing Canvas */}
              <div
                ref={imageContainerRef}
                onMouseDown={handleMouseDown}
                onMouseMove={handleMouseMove}
                onMouseUp={handleMouseUp}
                className={`relative bg-black rounded-lg overflow-hidden border border-gray-800 aspect-video max-h-[340px] flex items-center justify-center select-none ${
                  drawMode !== "view" ? "cursor-crosshair" : "cursor-default"
                }`}
              >
                {activeItem.frame_image_url ? (
                  <div className="relative w-full h-full flex items-center justify-center">
                    <img
                      src={activeItem.frame_image_url}
                      alt="Full Gate Frame"
                      className="w-full h-full object-contain pointer-events-none"
                    />

                    {/* Blue Vehicle Box */}
                    {vehicleBbox && (
                      <div
                        className="absolute border-2 border-blue-500 bg-blue-500/10 pointer-events-none"
                        style={{
                          left: `${vehicleBbox[0] * 100}%`,
                          top: `${vehicleBbox[1] * 100}%`,
                          width: `${(vehicleBbox[2] - vehicleBbox[0]) * 100}%`,
                          height: `${(vehicleBbox[3] - vehicleBbox[1]) * 100}%`,
                        }}
                      >
                        <span className="absolute -top-5 left-0 bg-blue-600 text-white text-[10px] font-bold px-1.5 py-0.2 rounded">
                          Vehicle ({editedClass})
                        </span>
                      </div>
                    )}

                    {/* Green Plate Box */}
                    {plateBbox && (
                      <div
                        className="absolute border-2 border-emerald-400 bg-emerald-500/20 pointer-events-none"
                        style={{
                          left: `${plateBbox[0] * 100}%`,
                          top: `${plateBbox[1] * 100}%`,
                          width: `${(plateBbox[2] - plateBbox[0]) * 100}%`,
                          height: `${(plateBbox[3] - plateBbox[1]) * 100}%`,
                        }}
                      >
                        <span className="absolute -top-5 right-0 bg-emerald-600 text-white text-[10px] font-bold px-1.5 py-0.2 rounded font-mono">
                          Plate
                        </span>
                      </div>
                    )}

                    {/* Live Dragging Bounding Box */}
                    {currentDragBox && (
                      <div
                        className={`absolute border-2 border-dashed ${
                          drawMode === "plate" ? "border-emerald-400 bg-emerald-500/30" : "border-blue-400 bg-blue-500/30"
                        } pointer-events-none`}
                        style={{
                          left: `${currentDragBox[0] * 100}%`,
                          top: `${currentDragBox[1] * 100}%`,
                          width: `${(currentDragBox[2] - currentDragBox[0]) * 100}%`,
                          height: `${(currentDragBox[3] - currentDragBox[1]) * 100}%`,
                        }}
                      >
                        <span className="absolute -top-5 left-0 bg-black text-white text-[9px] font-mono px-1 rounded">
                          Drawing {drawMode}...
                        </span>
                      </div>
                    )}
                  </div>
                ) : (
                  <span className="text-gray-600 text-xs">No full frame available</span>
                )}

                {/* Overlay Hint */}
                {drawMode !== "view" && !isDrawing && (
                  <div className="absolute bottom-2 left-2 bg-gray-950/80 border border-gray-700 text-gray-300 text-[11px] px-2.5 py-1 rounded shadow pointer-events-none">
                    🎯 Click and drag to draw <strong>{drawMode === "plate" ? "Number Plate (Green)" : "Vehicle (Blue)"}</strong>
                  </div>
                )}
              </div>

              {/* Side-by-Side Zoomed Crops */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {/* Vehicle Crop */}
                <div className="bg-gray-950 p-2.5 rounded-lg border border-gray-800 text-center">
                  <div className="text-[10px] font-bold text-blue-400 uppercase mb-1 flex items-center justify-between">
                    <span>Vehicle Crop</span>
                    <button
                      onClick={() => setDrawMode("vehicle")}
                      className="text-[10px] text-blue-300 hover:underline cursor-pointer"
                    >
                      Redraw Box
                    </button>
                  </div>
                  <div className="h-28 bg-black rounded overflow-hidden flex items-center justify-center border border-gray-900">
                    {activeItem.vehicle_crop_url ? (
                      <img
                        src={activeItem.vehicle_crop_url}
                        alt="Vehicle Crop"
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <span className="text-xs text-gray-600">No vehicle crop</span>
                    )}
                  </div>
                </div>

                {/* High Contrast Plate Crop */}
                <div className="bg-gray-950 p-2.5 rounded-lg border border-gray-800 text-center">
                  <div className="text-[10px] font-bold text-emerald-400 uppercase mb-1 flex items-center justify-between">
                    <span>Zoomed Plate Crop</span>
                    <button
                      onClick={() => setDrawMode("plate")}
                      className="text-[10px] text-emerald-300 hover:underline cursor-pointer flex items-center gap-1"
                    >
                      <Crop className="w-3 h-3" /> Draw / Redraw Plate
                    </button>
                  </div>
                  <div className="h-28 bg-black rounded overflow-hidden flex items-center justify-center border border-gray-900 p-1">
                    {recropping ? (
                      <span className="text-xs text-blue-400 animate-pulse">Re-cropping crop from disk...</span>
                    ) : activeItem.plate_crop_url ? (
                      <img
                        src={activeItem.plate_crop_url}
                        alt="Plate Crop"
                        className="w-full h-full object-contain filter contrast-125"
                      />
                    ) : (
                      <div className="text-xs text-gray-500 flex flex-col items-center justify-center gap-1">
                        <span>No plate cropped yet</span>
                        <span className="text-[10px] text-emerald-400">Drag a box on the photo above</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Inline Rectification & Shortcuts Bar */}
              <div className="bg-gray-950 p-4 rounded-xl border border-gray-800 space-y-4">
                {/* License Plate Input */}
                <div className="flex flex-col md:flex-row items-center gap-4">
                  <div className="flex-1 w-full">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-bold text-gray-300 flex items-center gap-1.5">
                        <span className="p-1 bg-emerald-500/20 text-emerald-400 rounded">P</span> License Plate Text (Hot: P)
                      </label>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                          activeItem.is_indian_plate_format
                            ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                            : "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                        }`}
                      >
                        {activeItem.is_indian_plate_format ? "✓ Valid Indian Plate" : "⚠ Non-Standard / Check"}
                      </span>
                    </div>

                    <input
                      ref={plateInputRef}
                      type="text"
                      value={editedPlate}
                      onChange={(e) => {
                        const val = e.target.value.toUpperCase();
                        setEditedPlate(val);
                        if (val.trim() && (editedQuality === "NON_READABLE" || editedQuality === "NO_PLATE")) {
                          setEditedQuality("READABLE");
                          saveActiveItem({ gt_plate_text: val, plate_quality: "READABLE", status: "EDITED" }, false);
                        }
                      }}
                      onBlur={() => {
                        saveActiveItem({ gt_plate_text: editedPlate, status: "EDITED" }, false);
                      }}
                      placeholder={
                        editedQuality === "NON_READABLE"
                          ? "(Non-Readable Plate - Text Empty)"
                          : editedQuality === "NO_PLATE"
                          ? "(No Plate - Text Empty)"
                          : "e.g. DL1CAB1234, PB65AB1234"
                      }
                      className={`w-full font-mono text-lg font-bold tracking-wider px-3 py-2 bg-gray-900 border rounded-lg focus:outline-none transition-all ${
                        editedQuality === "NON_READABLE"
                          ? "border-rose-700/60 text-rose-300 placeholder-rose-700/50"
                          : "border-gray-700 text-emerald-400 focus:border-emerald-500"
                      }`}
                    />
                  </div>

                  {/* Quality Pills */}
                  <div className="flex-shrink-0">
                    <div className="text-xs font-bold text-gray-400 mb-1">Plate Quality</div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {(
                        [
                          { key: "READABLE", label: "Readable", activeBg: "bg-emerald-600" },
                          { key: "NON_READABLE", label: "Non-Readable", activeBg: "bg-rose-600" },
                          { key: "BLURRY", label: "Blurry", activeBg: "bg-amber-600" },
                          { key: "PARTIAL", label: "Partial", activeBg: "bg-indigo-600" },
                          { key: "NO_PLATE", label: "No Plate", activeBg: "bg-gray-600" },
                        ] as const
                      ).map(({ key, label, activeBg }) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => {
                            setEditedQuality(key);
                            if (key === "NON_READABLE" || key === "NO_PLATE") {
                              setEditedPlate("");
                              saveActiveItem({ plate_quality: key, gt_plate_text: "", status: "EDITED" }, false);
                            } else {
                              saveActiveItem({ plate_quality: key }, false);
                            }
                          }}
                          className={`px-2.5 py-1 text-xs font-medium rounded cursor-pointer transition-all ${
                            editedQuality === key
                              ? `${activeBg} text-white font-bold shadow-sm`
                              : "bg-gray-800 text-gray-400 hover:text-white hover:bg-gray-750"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Vehicle Class Selector (Hotkeys 1-6) */}
                <div>
                  <div className="text-xs font-bold text-gray-300 mb-1.5">
                    Vehicle Category (Press 1–6)
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-2">
                    {VEHICLE_CLASSES.map((vc) => (
                      <button
                        key={vc.key}
                        onClick={() => {
                          setEditedClass(vc.key);
                          saveActiveItem({ gt_vehicle_class: vc.key, status: "EDITED" }, false);
                        }}
                        className={`py-2 px-2 text-xs font-medium rounded-lg border text-center transition-all cursor-pointer ${
                          editedClass === vc.key
                            ? "border-blue-500 bg-blue-600/30 text-blue-200 font-bold"
                            : "border-gray-800 bg-gray-900 text-gray-400 hover:bg-gray-800 hover:text-white"
                        }`}
                      >
                        {vc.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Action Buttons */}
                <div className="pt-2 border-t border-gray-800 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => saveActiveItem({ status: "APPROVED", gt_plate_text: editedPlate, gt_vehicle_class: editedClass }, true)}
                      className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-lg text-xs flex items-center gap-1.5 shadow-lg shadow-emerald-900/30 cursor-pointer"
                    >
                      <Check className="w-4 h-4" /> Approve & Next (Enter / A)
                    </button>

                    <button
                      onClick={() => saveActiveItem({ status: "FALSE_POSITIVE" }, true)}
                      className="px-4 py-2.5 bg-purple-600/30 hover:bg-purple-600/50 text-purple-200 border border-purple-500/40 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <XCircle className="w-4 h-4" /> Hard Negative / FP (X)
                    </button>
                  </div>

                  <div>
                    <button
                      onClick={() => saveActiveItem({ status: "DELETED" }, true)}
                      className="px-3.5 py-2.5 hover:bg-red-900/40 text-gray-500 hover:text-red-400 rounded-lg text-xs font-medium flex items-center gap-1 cursor-pointer transition-all"
                    >
                      <Trash2 className="w-4 h-4" /> Delete Snapshot (Del)
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="lg:col-span-8 bg-gray-900 border border-gray-800 rounded-xl flex items-center justify-center text-gray-500 text-sm">
            Select an item from the filmstrip to inspect.
          </div>
        )}
      </div>

      {/* Modal: Add Missed Frame from Video */}
      {showAddFrameModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-gray-900 border border-gray-800 rounded-xl p-6 max-w-md w-full shadow-2xl space-y-4">
            <h3 className="font-bold text-white text-base flex items-center gap-2">
              <Plus className="w-4 h-4 text-blue-400" /> Extract Missed Frame from Video
            </h3>
            <p className="text-xs text-gray-400">
              Enter the frame number from the video clip to extract and manually annotate a vehicle or license plate that the model missed.
            </p>

            <div>
              <label className="block text-xs font-semibold text-gray-300 uppercase mb-1">
                Frame Index (e.g. 50, 120, 240)
              </label>
              <input
                type="number"
                min="0"
                value={customFrameIdx}
                onChange={(e) => setCustomFrameIdx(parseInt(e.target.value) || 0)}
                className="w-full bg-gray-950 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 font-mono"
              />
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setShowAddFrameModal(false)}
                className="px-4 py-2 bg-gray-800 text-gray-400 hover:text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleAddCustomFrame}
                disabled={addingFrame}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-bold cursor-pointer flex items-center gap-1.5 shadow"
              >
                <Plus className="w-3.5 h-3.5" />
                {addingFrame ? "Extracting..." : "Extract & Annotate"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
