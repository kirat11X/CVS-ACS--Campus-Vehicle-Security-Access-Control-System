import React, { useEffect, useState, useRef } from "react";
import {
  JobTarget,
  JobType,
  TrainingJobItem,
} from "../types/trainer";
import {
  cancelTrainingJob,
  fetchJobDetails,
  fetchJobLogs,
  fetchTrainingJobs,
  promoteWeights,
  startTraining,
} from "../api/trainerClient";
import {
  Play,
  Square,
  Cpu,
  Cloud,
  Terminal,
  TrendingUp,
  Award,
  ArrowRight,
  RefreshCw,
  CheckCircle2,
  Clock,
  AlertCircle,
} from "lucide-react";

interface Props {
  onLoopToNextVideo: () => void;
}

export const Step4TrainingLoop: React.FC<Props> = ({ onLoopToNextVideo }) => {
  const [target, setTarget] = useState<JobTarget>("LOCAL_GPU");
  const [taskType, setTaskType] = useState<JobType>("DETECTOR_YOLO");
  const [epochs, setEpochs] = useState<number>(15);
  const [batchSize, setBatchSize] = useState<number>(8);
  const [imgsz, setImgsz] = useState<number>(640);

  const [activeJob, setActiveJob] = useState<TrainingJobItem | null>(null);
  const [jobs, setJobs] = useState<TrainingJobItem[]>([]);
  const [logs, setLogs] = useState<string>("");
  const [training, setTraining] = useState<boolean>(false);
  const [promoting, setPromoting] = useState<boolean>(false);
  const [promotionResult, setPromotionResult] = useState<any>(null);

  const logEndRef = useRef<HTMLDivElement>(null);

  const loadJobs = async () => {
    try {
      const all = await fetchTrainingJobs();
      setJobs(all);
      if (all.length > 0) {
        const running = all.find((j) => j.status === "RUNNING" || j.status === "QUEUED");
        if (running) {
          setActiveJob(running);
          setTraining(true);
        } else if (!activeJob) {
          setActiveJob(all[0]);
        }
      }
    } catch (e) {
      console.error("Failed to load training jobs", e);
    }
  };

  useEffect(() => {
    loadJobs();
  }, []);

  // Poll logs and job status when training is active
  useEffect(() => {
    let interval: any = null;
    if (activeJob && (activeJob.status === "RUNNING" || activeJob.status === "QUEUED")) {
      interval = setInterval(async () => {
        try {
          const [details, logData] = await Promise.all([
            fetchJobDetails(activeJob.id),
            fetchJobLogs(activeJob.id, 150),
          ]);
          setActiveJob(details);
          setLogs(logData.logs);

          if (details.status === "COMPLETED" || details.status === "FAILED" || details.status === "CANCELLED") {
            setTraining(false);
            await loadJobs();
          }
        } catch (e) {
          console.error("Log poll error", e);
        }
      }, 1500);
    }
    return () => clearInterval(interval);
  }, [activeJob]);

  // Auto-scroll logs
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [logs]);

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setTraining(true);
      setLogs("Initializing training job...\n");
      const job = await startTraining({
        target,
        task_type: taskType,
        epochs,
        batch_size: batchSize,
        imgsz,
      });
      setActiveJob(job);
      await loadJobs();
    } catch (err: any) {
      setTraining(false);
      alert(`Could not start training: ${err.message}`);
    }
  };

  const handleCancel = async () => {
    if (!activeJob) return;
    if (confirm("Cancel active training run?")) {
      try {
        await cancelTrainingJob(activeJob.id);
        setTraining(false);
        await loadJobs();
      } catch (err: any) {
        alert(`Cancel failed: ${err.message}`);
      }
    }
  };

  const handlePromote = async () => {
    if (!activeJob) return;
    try {
      setPromoting(true);
      const res = await promoteWeights(activeJob.id);
      setPromotionResult(res);
      await loadJobs();
    } catch (err: any) {
      alert(`Promotion error: ${err.message}`);
    } finally {
      setPromoting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="bg-gray-900 border border-gray-800 rounded-xl p-6 shadow-xl flex flex-col md:flex-row items-center justify-between gap-6">
        <div>
          <div className="flex items-center gap-3">
            <span className="p-2.5 bg-blue-600/20 text-blue-400 rounded-lg">
              <TrendingUp className="w-6 h-6" />
            </span>
            <div>
              <h2 className="text-xl font-bold text-white">Model Fine-Tuning & Active-Learning Loop</h2>
              <p className="text-sm text-gray-400">
                Incrementally train YOLO plate detector or CCT OCR with newly reviewed gate samples, promote weights, and auto-advance to next video.
              </p>
            </div>
          </div>
        </div>

        {activeJob && activeJob.status === "COMPLETED" && (
          <div>
            <button
              onClick={async () => {
                if (!activeJob.is_promoted) {
                  await handlePromote();
                }
                onLoopToNextVideo();
              }}
              className="flex items-center gap-2 px-8 py-3.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-lg shadow-lg shadow-emerald-900/40 transition-all cursor-pointer"
            >
              <Award className="w-5 h-5" />
              Promote Weights & Run Next Video <ArrowRight className="w-5 h-5" />
            </button>
          </div>
        )}
      </div>

      {/* Main Grid: Config (Left) + Terminal Logs & Metrics (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Training Job Configurator (4 columns) */}
        <div className="lg:col-span-4 space-y-6">
          <div className="bg-gray-900 border border-gray-800 rounded-xl p-5 shadow-lg">
            <h3 className="font-bold text-white text-base mb-4 flex items-center gap-2">
              <Cpu className="w-4 h-4 text-blue-400" /> Training Target & Task
            </h3>

            <form onSubmit={handleStart} className="space-y-4">
              {/* Target Mode */}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-2">
                  Compute Infrastructure
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setTarget("LOCAL_GPU")}
                    className={`p-3 rounded-lg border text-left cursor-pointer transition-all ${
                      target === "LOCAL_GPU"
                        ? "border-blue-500 bg-blue-600/20 text-white"
                        : "border-gray-800 bg-gray-950 text-gray-400 hover:bg-gray-800"
                    }`}
                  >
                    <div className="font-semibold text-xs flex items-center gap-1.5">
                      <Cpu className="w-3.5 h-3.5 text-blue-400" /> Local RTX 4050
                    </div>
                    <div className="text-[10px] text-gray-500 mt-1">6 GB VRAM safe</div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setTarget("AWS_EC2")}
                    className={`p-3 rounded-lg border text-left cursor-pointer transition-all ${
                      target === "AWS_EC2"
                        ? "border-blue-500 bg-blue-600/20 text-white"
                        : "border-gray-800 bg-gray-950 text-gray-400 hover:bg-gray-800"
                    }`}
                  >
                    <div className="font-semibold text-xs flex items-center gap-1.5">
                      <Cloud className="w-3.5 h-3.5 text-purple-400" /> AWS EC2 Spot
                    </div>
                    <div className="text-[10px] text-gray-500 mt-1">g4dn.xlarge Spot</div>
                  </button>
                </div>
              </div>

              {/* Task Type */}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5">
                  Model Task
                </label>
                <select
                  value={taskType}
                  onChange={(e) => setTaskType(e.target.value as JobType)}
                  className="w-full bg-gray-950 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 focus:outline-none focus:border-blue-500"
                >
                  <option value="DETECTOR_YOLO">YOLO Plate Detector (YOLO11n)</option>
                  <option value="OCR_CCT">Compact Conv Transformer OCR (CCT-S-v2)</option>
                  <option value="BOTH">Both (Detector + OCR)</option>
                </select>
              </div>

              {/* Hyperparameters */}
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-[10px] font-semibold uppercase text-gray-400 mb-1">Epochs</label>
                  <input
                    type="number"
                    min="1"
                    max="100"
                    value={epochs}
                    onChange={(e) => setEpochs(parseInt(e.target.value) || 15)}
                    className="w-full bg-gray-950 border border-gray-700 rounded-lg px-2 py-1.5 text-xs text-gray-200"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-semibold uppercase text-gray-400 mb-1">Batch Size</label>
                  <input
                    type="number"
                    min="1"
                    max="64"
                    value={batchSize}
                    onChange={(e) => setBatchSize(parseInt(e.target.value) || 8)}
                    className="w-full bg-gray-950 border border-gray-700 rounded-lg px-2 py-1.5 text-xs text-gray-200"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-semibold uppercase text-gray-400 mb-1">Img Size</label>
                  <input
                    type="number"
                    min="320"
                    max="1280"
                    step="32"
                    value={imgsz}
                    onChange={(e) => setImgsz(parseInt(e.target.value) || 640)}
                    className="w-full bg-gray-950 border border-gray-700 rounded-lg px-2 py-1.5 text-xs text-gray-200"
                  />
                </div>
              </div>

              {training ? (
                <button
                  type="button"
                  onClick={handleCancel}
                  className="w-full py-2.5 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-lg text-sm flex items-center justify-center gap-2 cursor-pointer transition-all"
                >
                  <Square className="w-4 h-4 fill-current" /> Cancel Training Run
                </button>
              ) : (
                <button
                  type="submit"
                  className="w-full py-3 bg-blue-600 hover:bg-blue-500 text-white font-bold rounded-lg text-sm flex items-center justify-center gap-2 cursor-pointer shadow-lg shadow-blue-900/40 transition-all"
                >
                  <Play className="w-4 h-4 fill-current" /> Start Training Run
                </button>
              )}
            </form>
          </div>

          {/* Past Jobs List */}
          <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 shadow-lg">
            <h4 className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-2 flex items-center justify-between">
              <span>Training History ({jobs.length})</span>
              <button onClick={loadJobs} className="text-blue-400 hover:underline cursor-pointer">
                Refresh
              </button>
            </h4>
            <div className="space-y-2 max-h-48 overflow-y-auto">
              {jobs.map((j) => (
                <div
                  key={j.id}
                  onClick={() => {
                    setActiveJob(j);
                    fetchJobLogs(j.id, 100).then((res) => setLogs(res.logs));
                  }}
                  className={`p-2.5 rounded-lg border text-xs cursor-pointer flex items-center justify-between transition-all ${
                    activeJob?.id === j.id
                      ? "border-blue-500 bg-blue-950/30 text-white"
                      : "border-gray-800 bg-gray-950 text-gray-400 hover:bg-gray-850"
                  }`}
                >
                  <div>
                    <span className="font-bold">Job #{j.id}</span> • {j.task_type}
                    <div className="text-[10px] text-gray-500">{j.target}</div>
                  </div>
                  <div>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        j.status === "COMPLETED"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : j.status === "RUNNING"
                          ? "bg-blue-500/20 text-blue-300 animate-pulse"
                          : j.status === "FAILED"
                          ? "bg-red-500/20 text-red-300"
                          : "bg-gray-800 text-gray-400"
                      }`}
                    >
                      {j.status}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Right: Live Terminal Viewer & Metrics Telemetry (8 columns) */}
        <div className="lg:col-span-8 space-y-6">
          {/* Metrics Telemetry Card */}
          {activeJob?.metrics_json && (
            <div className="bg-gray-900 border border-gray-800 rounded-xl p-5 shadow-lg">
              <h3 className="font-bold text-white text-sm mb-3 flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <Award className="w-4 h-4 text-emerald-400" /> Job #{activeJob.id} Evaluation Metrics
                </span>
                {activeJob.is_promoted && (
                  <span className="text-xs bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-2 py-0.5 rounded font-semibold flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" /> Active Champion Weights
                  </span>
                )}
              </h3>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                <div className="bg-gray-950 p-3 rounded-lg border border-gray-800">
                  <div className="text-[11px] text-gray-400 font-semibold uppercase">Plate mAP50</div>
                  <div className="text-2xl font-bold text-emerald-400 mt-1">
                    {activeJob.metrics_json.mAP50 ? (activeJob.metrics_json.mAP50 * 100).toFixed(1) + "%" : "N/A"}
                  </div>
                </div>
                <div className="bg-gray-950 p-3 rounded-lg border border-gray-800">
                  <div className="text-[11px] text-gray-400 font-semibold uppercase">Precision</div>
                  <div className="text-2xl font-bold text-blue-400 mt-1">
                    {activeJob.metrics_json.precision ? (activeJob.metrics_json.precision * 100).toFixed(1) + "%" : "N/A"}
                  </div>
                </div>
                <div className="bg-gray-950 p-3 rounded-lg border border-gray-800">
                  <div className="text-[11px] text-gray-400 font-semibold uppercase">OCR Exact Acc</div>
                  <div className="text-2xl font-bold text-purple-400 mt-1">
                    {activeJob.metrics_json.ocr_exact_acc ? activeJob.metrics_json.ocr_exact_acc.toFixed(1) + "%" : "N/A"}
                  </div>
                </div>
                <div className="bg-gray-950 p-3 rounded-lg border border-gray-800">
                  <div className="text-[11px] text-gray-400 font-semibold uppercase">Character Error Rate</div>
                  <div className="text-2xl font-bold text-amber-400 mt-1">
                    {activeJob.metrics_json.cer ? activeJob.metrics_json.cer.toFixed(1) + "%" : "N/A"}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Terminal Console View */}
          <div className="bg-black border border-gray-800 rounded-xl overflow-hidden shadow-2xl flex flex-col h-[400px]">
            <div className="px-4 py-2.5 bg-gray-950 border-b border-gray-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-emerald-400" />
                <span className="font-mono text-xs text-gray-300">
                  training.log {activeJob ? `(Job #${activeJob.id} - ${activeJob.status})` : ""}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse"></span>
                <span className="text-[10px] text-gray-400 font-mono">Live Stream</span>
              </div>
            </div>

            <div className="flex-1 p-4 overflow-y-auto font-mono text-xs text-emerald-400/90 leading-relaxed whitespace-pre-wrap select-text">
              {logs || "Waiting for training job output..."}
              <div ref={logEndRef} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
