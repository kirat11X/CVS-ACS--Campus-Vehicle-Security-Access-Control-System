# Standalone Gate ANPR Training Workbench

A dedicated, isolated desktop training workbench for Punjab Engineering College (PEC) campus perimeter gate vision models (vehicle gatekeeper, license plate detector, and license plate OCR).

---

## 1. Overview & Architecture

The Gate ANPR Training Workbench runs as a **sequential video-by-video active-learning loop**:
```
+--------------------------------------------------------------------------------------------------+
|                                    SEQUENTIAL ACTIVE-LEARNING LOOP                                |
+--------------------------------------------------------------------------------------------------+
|  [Step 1: Video Queue]  -->  Process Video N through Gate Vision Pipeline                       |
|                                |                                                                 |
|                                v  (Auto-pause when Video N finishes; Video N+1 stays QUEUED)     |
|  [Step 2: Review Gallery] ->  Fast Human-in-the-Loop Annotation & Bounding Box Re-cropping        |
|                                |                                                                 |
|                                v                                                                 |
|  [Step 3: SQL & Disk Sync]->  Atomic Sync: PostgreSQL + Disk (YOLO labels, hard negatives, OCR)  |
|                                |                                                                 |
|                                v                                                                 |
|  [Step 4: Train & Promote]->  Incremental Fine-Tuning (Local RTX 4050 or AWS EC2 Spot)           |
|                                |                                                                 |
|                                +--> Promote Weights -> Loop back to Step 1 for Video N+1         |
+--------------------------------------------------------------------------------------------------+
```

### Strict System Invariants
1. **Isolated Database Schema:** Strictly writes to dedicated tables (`trainer_video_queue`, `trainer_detections`, `trainer_jobs`). Zero writes to live production tables (`observation_events`, `entry_exit_logs`, `observation_resolutions`, `delivery_orders`, `security_alerts`) and zero live alerts/webhooks.
2. **Auto-Pause Gate:** Video $N$ transitions to `READY_FOR_REVIEW` when processing completes; Video $N+1$ does **not** auto-start until explicitly triggered.
3. **Single Source of Truth:** Edits to bounding boxes immediately re-crop physical photos on disk. Approvals write YOLO `.txt` labels and OCR manifests. False alarms are written as empty `.txt` hard negatives.
4. **Leak-Free Train/Val Splitting:** Splits are deterministically grouped by vehicle track and perceptual hash (`frame_dhash`). Near-identical frames of the same vehicle never leak between training and validation sets.

---

## 2. Methodology: Why, How, and Why Not

### 2.1 Why Sequential Video-by-Video Active Learning? Why NOT Batch Processing?
* **The "Why":** Training computer vision models on 98 raw gate videos (thousands of frames) from scratch is prohibitive if done through traditional manual annotation. By processing one video at a time, the model performs the heavy lifting (vehicle detection, plate localization, OCR). The human annotator acts as an efficient supervisor who only adjusts tight bounding boxes or corrects misread characters.
* **The "Why Not":** Why not batch annotate all 98 videos simultaneously before any training?
  - **Annotator Burnout:** Reviewing thousands of random frames without progressive feedback causes fatigue and annotation drift.
  - **Missed Incremental Learning:** If Video 1 fine-tunes the model on white private plates, Videos 2–98 immediately benefit from those upgraded weights, progressively reducing human corrections with each subsequent video.
* **The "How":** The sequential loop ensures:
  $$\text{Video } N \xrightarrow{\text{Run}} \text{Auto-Pause} \xrightarrow{\text{Guard Review}} \text{Sync Dataset} \xrightarrow{\text{Train}} \text{Promote Weights} \xrightarrow{\text{Next}} \text{Video } N+1$$

### 2.2 Why Auto-Pause? Why NOT Continuous Streaming?
* **The "Why":** High-quality machine learning requires verified ground truth. If Video $N+1$ began processing before Video $N$ was audited, unverified model predictions would either be discarded or pollute the training pool.
* **The "How":** Upon parsing the final frame of Video $N$, the backend runner marks the video status as `READY_FOR_REVIEW` and halts the worker thread. Video $N+1$ remains strictly `QUEUED` until the user commits Video $N$.

### 2.3 Why Hard Negatives (Empty YOLO `.txt` Labels)?
* **The "Why":** Campus perimeter cameras are stationary optical sensors. They point at fixed physical scenes (barrier arms, guard booth brickwork, road speed bumps, leaf foliage, and streetlights). Standard detectors frequently hallucinate license plates on rectangular radiator grilles, bumper shadows, or guard post signage.
* **The "Why Not":** Why not just train on positive crops? A detector trained solely on positive crops learns what a plate looks like, but not what the *specific campus background* looks like. In production, this causes continuous false-positive alarm triggers on empty gate lanes.
* **The "How":** When a guard marks an invalid detection as a False Positive (`X` shortcut), the workbench writes an **empty `.txt` label file** for that frame. In YOLO training, an empty label file explicitly trains the loss function that the background features contain zero plates, suppressing static gate false alarms.

### 2.4 Why Leak-Free Splitting via Perceptual dHash and Track ID?
* **The "Why":** When a vehicle approaches a gate camera, it generates 20 to 50 consecutive video frames over 3 to 5 seconds. These frames are visually almost identical.
* **The "Why Not":** Why not standard random `train_test_split(test_size=0.2)`?
  If random splitting is applied, Frame 14 lands in `train` and Frame 15 lands in `val`. The model merely memorizes the specific vehicle's paint, dirt patterns, and lighting, yielding an artificially inflated validation mAP of $>99\%$. In production, when a completely unseen vehicle arrives, the model's performance collapses.
* **The "How":** CVS-ACS groups detections deterministically by:
  1. **Vehicle Track ID:** All bounding boxes belonging to the same moving object trajectory remain grouped together.
  2. **Perceptual Difference Hash (`dHash`):** Computes a 64-bit gradient hash across consecutive frames ($H = \text{sign}(\nabla I)$). Frames with Hamming distance $< 6$ are grouped into the same cluster.
  3. **Deterministic Assignment:** Clusters are assigned to `train` (80%) or `val` (20%) using consistent hashing (`MD5(track_id) % 10`), guaranteeing zero frame or vehicle leakage across splits.

---

## 3. Database Schema & Architecture

The Training Workbench operates on dedicated, isolated PostgreSQL tables created via Alembic migration `2b59908c92d7_add_trainer_workbench_tables.py`:

```
+------------------------------------+       +------------------------------------+
|        trainer_video_queue         |       |         trainer_detections         |
+------------------------------------+       +------------------------------------+
| id: Integer (PK)                   |◄──────| id: Integer (PK)                   |
| filename: String(255)              |   1:N | video_id: Integer (FK)             |
| gate_id: String(32)                |       | frame_idx: Integer                 |
| status: Enum(QUEUED, RUNNING, ...) |       | track_id: Integer                  |
| total_frames: Integer              |       | vehicle_class: Enum (CAR, 2W, ...) |
| processed_frames: Integer          |       | vehicle_bbox: JSONB                |
| active_detector_weights: String    |       | plate_bbox: JSONB                  |
| active_ocr_weights: String         |       | ocr_text: String(32)               |
| error_message: Text                |       | ocr_confidence: Float              |
+------------------------------------+       | is_approved: Boolean               |
                                             | is_false_positive: Boolean         |
                                             | frame_dhash: String(64)            |
                                             +------------------------------------+
```

---

## 4. REST API Contract (`/trainer/*`)

| Endpoint | Method | Role | Description |
| :--- | :---: | :---: | :--- |
| `/trainer/videos` | `GET` | `GUARD` / `ADMIN` | List all videos in the active-learning queue with statuses. |
| `/trainer/videos/enqueue` | `POST` | `ADMIN` | Add local video paths or uploaded files to the processing queue. |
| `/trainer/videos/{id}/run` | `POST` | `ADMIN` | Trigger sequential background processing for video $N$. |
| `/trainer/videos/{id}/pause`| `POST` | `ADMIN` | Pause currently executing video stream. |
| `/trainer/videos/{id}/results`| `GET` | `GUARD` / `ADMIN` | Retrieve all detected vehicles, bounding boxes, crops, and OCR predictions. |
| `/trainer/detections/{id}` | `PATCH` | `GUARD` / `ADMIN` | Update vehicle class, plate text, approved status, or false-positive flag. |
| `/trainer/detections/{id}/recrop` | `POST` | `GUARD` / `ADMIN` | Submit modified coordinates; re-crops images on disk and updates hashes. |
| `/trainer/videos/{id}/commit`| `POST` | `ADMIN` | Atomic sync: writes YOLO labels, hard negatives, and OCR manifests. |
| `/trainer/train` | `POST` | `ADMIN` | Launch local RTX 4050 or AWS EC2 Spot training run. |
| `/trainer/jobs/{job_id}/promote` | `POST` | `ADMIN` | Promote trained model weights to active status for subsequent videos. |

---

## 5. Quick Launch

Launch both the backend and frontend workbench with a single command:

```bash
./scripts/start_training_workbench.sh
```

| Service | Port | Description |
| :--- | :--- | :--- |
| **Training UI** | `http://localhost:5174` | Standalone React 19 + Vite 6 + Tailwind 3 App |
| **FastAPI Backend** | `http://127.0.0.1:8000` | Core server mounting `/trainer/*` router |
| **API Docs (Swagger)**| `http://127.0.0.1:8000/docs` | Interactive Swagger UI under "Trainer Workbench" |
| **PostgreSQL 16.15** | `127.0.0.1:5433` | Docker container `campus_postgres` |

---

## 6. Four-Step Workflow Guide

### Step 1: Video Queue & Sequential Runner
- Select videos from the campus library (`TRAINING_VIDEOS/1.mp4`, `2.mp4`, etc.) or specify custom local paths.
- Assign the gate location (`GATE_1`, `GATE_2`, or `GATE_3`).
- View the active detector (`yolo11n_plate_detector_finetuned.onnx`) and OCR model (`indian_plate_crnn_best.onnx`).
- Click **"Run Next Video"**:
  - The runner streams frames sequentially with bounded memory.
  - Stage 0 filters out empty gate frames and pedestrians.
  - Stage 1 detects license plates inside vehicle crops.
  - Stage 2 performs dual-pass OCR.
  - Tracks passing vehicles and selects the sharpest frame per track.
  - Automatically transitions to **Step 2** upon completion.

### Step 2: Post-Video Results Gallery & Fast Editor
- **Summary Strip:** View total captured vehicles, accuracy estimations (Vehicle Class Accuracy %, Plate Exact Match %, Character Error Rate %, False Positive Rate %).
- **Split Workspace:**
  - **Left (Filmstrip):** Quick navigation through captured vehicle snapshots.
  - **Right (Active Editor):** Full-frame canvas with interactive vehicle (blue) and plate (green) bounding boxes.
  - **Live Re-Cropping:** Adjusting bounding boxes re-crops the photos on disk and busts browser cache immediately.
- **Keyboard Shortcuts:**
  | Key | Action |
  | :--- | :--- |
  | `Enter` or `A` | **Approve** (marks class & plate text correct, advances to next item) |
  | `1`–`6` | **Vehicle Class** (`1`: Two-Wheeler, `2`: Auto/3W, `3`: Car, `4`: Bus, `5`: Truck, `6`: Other) |
  | `P` | **Focus Plate Input** (uppercase input with Indian plate validation pill) |
  | `X` | **Mark False Positive** (routes frame to YOLO hard-negative empty label) |
  | `Delete` | **Delete Snapshot** (purges record from SQL and disk) |
  | `←` / `→` | **Navigate** Previous / Next vehicle |
- Click **"Commit Video & Sync to Dataset"** when finished.

### Step 3: Dataset & SQL Sync Verification
- Inspect the commit breakdown:
  - Total detections synced to PostgreSQL.
  - YOLO training and validation label files generated.
  - Hard-negative empty `.txt` files added.
  - High-confidence plate crops written to `media/trainer_dataset/ocr/images/`.
  - Updated `train.csv` and `val.csv` OCR manifests.
  - Cumulative vehicle class distribution across all videos in the training pool.
- Click **"Proceed to Train Model"**.

### Step 4: Model Training & Promotion Loop
- **Target Selection:**
  - **Local RTX 4050:** Memory-safe incremental fine-tuning (6 GB VRAM safe: batch size 8 for YOLO, 32 for OCR, AMP enabled, automatic CUDA memory cleanup).
  - **AWS EC2 Spot:** Automated spot orchestration using `research_track/hitl_anpr/aws/launch_train.sh` and IMDSv2 interruption handler.
- **Task Selection:** YOLO Plate Detector, CCT Plate OCR, or Both.
- Monitor training in real time via the **Live Terminal Log Stream**.
- Once training completes:
  - Inspect mAP50, Precision, Recall, OCR Exact Accuracy, and CER metrics.
  - Click **"Promote Weights & Run Next Video"**:
    - Updates active weights for subsequent videos.
    - Records before-vs-after accuracy telemetry.
    - Automatically loops back to Step 1 for Video $N+1$!

---

## 7. Verification & Testing

Run the automated backend test suite:
```bash
PYTHONPATH=. .venv/bin/pytest backend/tests/test_trainer_workbench.py -v
```

Verify the frontend production build:
```bash
cd training-ui
npm run build
```
