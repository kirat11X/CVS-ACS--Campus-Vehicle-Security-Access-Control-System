import React, { useState } from "react";
import { Step1VideoQueue } from "./components/Step1VideoQueue";
import { Step2GalleryEditor } from "./components/Step2GalleryEditor";
import { Step3SyncVerification } from "./components/Step3SyncVerification";
import { Step4TrainingLoop } from "./components/Step4TrainingLoop";
import { SyncResult } from "./types/trainer";
import { runNextVideo } from "./api/trainerClient";
import {
  Video,
  Edit3,
  ShieldCheck,
  TrendingUp,
  Cpu,
  RefreshCw,
} from "lucide-react";

export const App: React.FC = () => {
  const [currentStep, setCurrentStep] = useState<number>(1);
  const [activeReviewVideoId, setActiveReviewVideoId] = useState<number | null>(null);
  const [lastSyncResult, setLastSyncResult] = useState<SyncResult | null>(null);

  const steps = [
    { number: 1, title: "Video Queue & Runner", icon: Video },
    { number: 2, title: "Post-Video Review & Edit", icon: Edit3 },
    { number: 3, title: "Dataset & SQL Sync", icon: ShieldCheck },
    { number: 4, title: "Train & Promote Loop", icon: TrendingUp },
  ];

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100 flex flex-col font-sans">
      {/* Top Navbar */}
      <header className="bg-gray-900 border-b border-gray-800 px-6 py-3.5 flex items-center justify-between sticky top-0 z-30 shadow-md">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-blue-600 rounded-lg text-white shadow-lg shadow-blue-900/30">
            <Cpu className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="font-bold text-white text-base tracking-tight">
                PEC Gate ANPR Training Workbench
              </h1>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/30">
                Standalone • Port 5174
              </span>
            </div>
            <p className="text-xs text-gray-400">
              Sequential Video-by-Video Active Learning • Zero Live Production Writes
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 text-xs text-gray-400">
          <span className="flex items-center gap-1.5 font-mono">
            <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse"></span>
            Trainer API :8000
          </span>
          <span className="text-gray-700">|</span>
          <span className="text-gray-400 font-mono">DB: 127.0.0.1:5433</span>
        </div>
      </header>

      {/* 4-Step Sequential Stepper */}
      <nav aria-label="Progress" className="bg-gray-900/70 border-b border-gray-800/80 px-6 py-3">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
          {steps.map((s, idx) => {
            const Icon = s.icon;
            const isActive = currentStep === s.number;
            const isPassed = currentStep > s.number;

            return (
              <React.Fragment key={s.number}>
                <button
                  onClick={() => setCurrentStep(s.number)}
                  className={`flex items-center gap-2.5 px-4 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    isActive
                      ? "bg-blue-600 text-white shadow-lg shadow-blue-900/40"
                      : isPassed
                      ? "bg-gray-800/80 text-gray-300 hover:bg-gray-800"
                      : "text-gray-500 hover:text-gray-300 hover:bg-gray-900"
                  }`}
                >
                  <span
                    className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold ${
                      isActive
                        ? "bg-white text-blue-600"
                        : isPassed
                        ? "bg-emerald-500 text-gray-950"
                        : "bg-gray-800 text-gray-400"
                    }`}
                  >
                    {isPassed ? "✓" : s.number}
                  </span>
                  <Icon className="w-4 h-4" />
                  <span>{s.title}</span>
                </button>

                {idx < steps.length - 1 && (
                  <div className="hidden md:block w-8 h-px bg-gray-800" />
                )}
              </React.Fragment>
            );
          })}
        </div>
      </nav>

      {/* Main Content Area */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-6">
        {currentStep === 1 && (
          <Step1VideoQueue
            onVideoSelectedForReview={(vidId) => {
              setActiveReviewVideoId(vidId);
              setCurrentStep(2);
            }}
          />
        )}

        {currentStep === 2 && (
          <Step2GalleryEditor
            videoId={activeReviewVideoId || 1}
            onSyncComplete={(result) => {
              setLastSyncResult(result);
              setCurrentStep(3);
            }}
            onBackToQueue={() => setCurrentStep(1)}
          />
        )}

        {currentStep === 3 && (
          <Step3SyncVerification
            lastSyncResult={lastSyncResult}
            onProceedToTrain={() => setCurrentStep(4)}
            onBackToReview={() => setCurrentStep(2)}
          />
        )}

        {currentStep === 4 && (
          <Step4TrainingLoop
            onLoopToNextVideo={async () => {
              try {
                await runNextVideo();
              } catch (e) {
                console.warn("Auto-start next video:", e);
              }
              setCurrentStep(1);
            }}
          />
        )}
      </main>

      {/* Footer */}
      <footer className="bg-gray-900/60 border-t border-gray-800/60 px-6 py-3 text-xs text-gray-500 flex items-center justify-between">
        <div>PEC Campus Vehicle Security System • Standalone Gate Training Workbench</div>
        <div className="flex items-center gap-4">
          <span>Shortcuts: <strong>Enter/A</strong> Approve • <strong>1–6</strong> Class • <strong>P</strong> Plate • <strong>X</strong> False Positive</span>
        </div>
      </footer>
    </div>
  );
};
