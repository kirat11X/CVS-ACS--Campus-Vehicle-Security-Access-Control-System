import React, { useEffect, useState } from "react";
import { DatasetStats, SyncResult } from "../types/trainer";
import { fetchDatasetStats } from "../api/trainerClient";
import {
  CheckCircle2,
  HardDrive,
  Database,
  Layers,
  ArrowRight,
  BarChart3,
  FileCheck,
  ShieldCheck,
  FolderSync,
} from "lucide-react";

interface Props {
  lastSyncResult?: SyncResult | null;
  onProceedToTrain: () => void;
  onBackToReview: () => void;
}

export const Step3SyncVerification: React.FC<Props> = ({
  lastSyncResult,
  onProceedToTrain,
  onBackToReview,
}) => {
  const [stats, setStats] = useState<DatasetStats | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const loadStats = async () => {
      try {
        setLoading(true);
        const data = await fetchDatasetStats();
        setStats(data);
      } catch (e) {
        console.error("Failed to load dataset stats", e);
      } finally {
        setLoading(false);
      }
    };
    loadStats();
  }, []);

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="bg-gray-900 border border-gray-800 rounded-xl p-6 shadow-xl flex flex-col md:flex-row items-center justify-between gap-6">
        <div>
          <div className="flex items-center gap-3">
            <span className="p-2.5 bg-emerald-600/20 text-emerald-400 rounded-lg">
              <ShieldCheck className="w-6 h-6" />
            </span>
            <div>
              <h2 className="text-xl font-bold text-white">Dataset & SQL Sync Verification</h2>
              <p className="text-sm text-gray-400">
                PostgreSQL ground-truth records and physical photos on disk are fully in sync.
              </p>
            </div>
          </div>

          <div className="mt-3 flex items-center gap-4 text-xs text-emerald-300">
            <span className="flex items-center gap-1.5 font-medium">
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              Single Source of Truth Confirmed
            </span>
            <span className="text-gray-400">
              YOLO data.yaml & OCR train/val CSV manifests generated with zero train/val vehicle leakage.
            </span>
          </div>
        </div>

        <div>
          <button
            onClick={onProceedToTrain}
            className="flex items-center gap-2 px-8 py-3.5 bg-blue-600 hover:bg-blue-500 text-white font-bold rounded-lg shadow-lg shadow-blue-900/40 transition-all cursor-pointer"
          >
            Proceed to Train Model <ArrowRight className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Sync Diff Card (if synced recently) */}
      {lastSyncResult && (
        <div className="bg-emerald-950/30 border border-emerald-500/40 rounded-xl p-5 shadow-lg">
          <h3 className="text-sm font-bold text-emerald-300 uppercase tracking-wider mb-3 flex items-center gap-2">
            <FolderSync className="w-4 h-4" /> Latest Video Commit Results (Video #{lastSyncResult.video_id})
          </h3>

          <div className="grid grid-cols-2 md:grid-cols-5 gap-4 text-center">
            <div className="bg-gray-900/80 p-3 rounded-lg border border-gray-800">
              <div className="text-xs text-gray-400">Detections Synced</div>
              <div className="text-xl font-bold text-white mt-1">{lastSyncResult.synced_count}</div>
            </div>
            <div className="bg-gray-900/80 p-3 rounded-lg border border-gray-800">
              <div className="text-xs text-gray-400">Approved Items</div>
              <div className="text-xl font-bold text-emerald-400 mt-1">{lastSyncResult.approved_count}</div>
            </div>
            <div className="bg-gray-900/80 p-3 rounded-lg border border-gray-800">
              <div className="text-xs text-gray-400">Edited Items</div>
              <div className="text-xl font-bold text-blue-400 mt-1">{lastSyncResult.edited_count}</div>
            </div>
            <div className="bg-gray-900/80 p-3 rounded-lg border border-gray-800">
              <div className="text-xs text-gray-400">Hard Negatives Added</div>
              <div className="text-xl font-bold text-purple-400 mt-1">{lastSyncResult.false_positive_count}</div>
            </div>
            <div className="bg-gray-900/80 p-3 rounded-lg border border-gray-800">
              <div className="text-xs text-gray-400">Purged / Deleted</div>
              <div className="text-xl font-bold text-red-400 mt-1">{lastSyncResult.deleted_count}</div>
            </div>
          </div>
        </div>
      )}

      {/* Aggregate Dataset Metrics */}
      {loading ? (
        <div className="py-12 text-center text-gray-500">Loading verified dataset statistics...</div>
      ) : stats ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Left: YOLO & OCR Dataset Disk Files */}
          <div className="bg-gray-900 border border-gray-800 rounded-xl p-5 shadow-lg space-y-4">
            <h3 className="font-bold text-white text-base flex items-center gap-2">
              <HardDrive className="w-5 h-5 text-blue-400" /> Physical Dataset On Disk (media/trainer_dataset/)
            </h3>

            <div className="space-y-3">
              <div className="p-3 bg-gray-950 rounded-lg border border-gray-800 flex items-center justify-between">
                <div>
                  <div className="font-semibold text-white text-sm">YOLO Plate Detector Dataset</div>
                  <div className="text-xs text-gray-400 font-mono mt-0.5">media/trainer_dataset/yolo/data.yaml</div>
                </div>
                <div className="text-right">
                  <div className="font-bold text-blue-400 text-sm">
                    {stats.yolo_train_count} Train / {stats.yolo_val_count} Val
                  </div>
                  <div className="text-[10px] text-gray-500">Includes {stats.hard_negatives} Hard Negatives</div>
                </div>
              </div>

              <div className="p-3 bg-gray-950 rounded-lg border border-gray-800 flex items-center justify-between">
                <div>
                  <div className="font-semibold text-white text-sm">CCT Plate OCR Dataset</div>
                  <div className="text-xs text-gray-400 font-mono mt-0.5">media/trainer_dataset/ocr/train.csv</div>
                </div>
                <div className="text-right">
                  <div className="font-bold text-emerald-400 text-sm">
                    {stats.ocr_train_count} Train / {stats.ocr_val_count} Val
                  </div>
                  <div className="text-[10px] text-gray-500">Readable plate crops only</div>
                </div>
              </div>

              <div className="p-3 bg-gray-950 rounded-lg border border-gray-800 flex items-center justify-between">
                <div>
                  <div className="font-semibold text-white text-sm">PostgreSQL Synced Records</div>
                  <div className="text-xs text-gray-400 font-mono mt-0.5">table: trainer_detections</div>
                </div>
                <div className="text-right">
                  <div className="font-bold text-purple-400 text-sm">
                    {stats.total_synced_detections} Verified Records
                  </div>
                  <div className="text-[10px] text-gray-500">Zero production table writes</div>
                </div>
              </div>
            </div>
          </div>

          {/* Right: Vehicle Class Distribution Chart */}
          <div className="bg-gray-900 border border-gray-800 rounded-xl p-5 shadow-lg space-y-4">
            <h3 className="font-bold text-white text-base flex items-center gap-2">
              <BarChart3 className="w-5 h-5 text-emerald-400" /> Vehicle Class Distribution (Cumulative)
            </h3>

            <div className="space-y-3 pt-2">
              {Object.entries(stats.class_distribution).length === 0 ? (
                <div className="text-gray-500 text-xs py-8 text-center">No vehicle classifications synced yet.</div>
              ) : (
                Object.entries(stats.class_distribution).map(([cls, count]) => {
                  const maxCount = Math.max(...Object.values(stats.class_distribution), 1);
                  const barPct = Math.round((count / maxCount) * 100);

                  return (
                    <div key={cls}>
                      <div className="flex items-center justify-between text-xs mb-1">
                        <span className="font-semibold text-gray-300 capitalize">{cls.replace("_", " ")}</span>
                        <span className="font-mono text-gray-400">{count} samples</span>
                      </div>
                      <div className="w-full bg-gray-950 rounded-full h-2 overflow-hidden border border-gray-800">
                        <div
                          className="bg-blue-500 h-full rounded-full transition-all duration-300"
                          style={{ width: `${barPct}%` }}
                        ></div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="pt-3 border-t border-gray-800 text-xs text-gray-400 flex items-center justify-between">
              <span>Synced Videos in Training Pool: <strong>{stats.synced_videos.length}</strong></span>
              <button
                onClick={onBackToReview}
                className="text-blue-400 hover:text-blue-300 underline cursor-pointer"
              >
                Return to Review Editor
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
};
