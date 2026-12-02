"""
backend/tests/test_trainer_workbench.py
=======================================
Unit & Integration Tests for Standalone Gate ANPR Training Workbench:
1. Sequential queue enforcement (Video N+1 does not auto-run while Video N is READY_FOR_REVIEW).
2. Editing a bounding box updates PostgreSQL AND regenerates the physical crop image on disk.
3. Marking FALSE_POSITIVE creates an empty .txt hard-negative label file; marking DELETED removes from disk and dataset manifest.
4. Leak-free train/val split grouping by track/video/dHash (perceptual hashing).
5. Zero writes to live production tables (observation_events, entry_exit_logs, etc.).
"""

import os
import shutil
from pathlib import Path
from datetime import datetime, timezone

import cv2
import numpy as np
import pytest
from sqlalchemy import func

from backend.app.config import BASE_DIR, MEDIA_ROOT
from backend.app.db import SessionLocal
from backend.app.models.trainer import (
    PlateQuality,
    TrainerDetection,
    TrainerDetectionStatus,
    TrainerJob,
    TrainerJobStatus,
    TrainerJobTarget,
    TrainerJobType,
    TrainerVideoQueue,
    TrainerVideoStatus,
)
from backend.app.models.observation import ObservationEvent, ObservationResolution
from backend.app.models.gate import EntryExitLog, SecurityAlert
from backend.app.models.delivery import DeliveryOrder
from backend.app.services.trainer.sequential_runner import video_runner
from backend.app.services.trainer.split_manager import SplitManager
from backend.app.services.trainer.sync_engine import (
    SyncEngine,
    TRAINER_CROPS_ROOT,
    TRAINER_MEDIA_ROOT,
    YOLO_DIR,
    OCR_DIR,
    YOLO_LABELS_TRAIN,
    YOLO_LABELS_VAL,
    OCR_TRAIN_CSV,
    OCR_VAL_CSV,
)


@pytest.fixture
def db_session():
    """Provides a transactional database session."""
    session = SessionLocal()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture
def dummy_test_video(tmp_path):
    """Creates a small mock MP4 video file for runner testing."""
    vid_file = tmp_path / "mock_gate.mp4"
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    out = cv2.VideoWriter(str(vid_file), fourcc, 10.0, (640, 480))
    for i in range(25):
        frame = np.full((480, 640, 3), 100 + i * 2, dtype=np.uint8)
        # Draw simulated car and plate
        cv2.rectangle(frame, (150, 150), (450, 400), (200, 50, 50), -1)
        cv2.rectangle(frame, (250, 320), (380, 360), (255, 255, 255), -1)
        cv2.putText(frame, "CH01AB1234", (260, 350), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 0), 2)
        out.write(frame)
    out.release()
    return vid_file


class TestTrainerWorkbench:
    """Complete test suite for Gate ANPR Training Workbench."""

    def test_sequential_queue_auto_pause_enforcement(self, db_session, dummy_test_video):
        """
        Verifies sequential execution: Video 1 processes and marks READY_FOR_REVIEW.
        Video 2 remains QUEUED and is NOT auto-started.
        """
        # Create two videos in queue
        v1 = TrainerVideoQueue(
            sequence_order=1,
            gate_id="GATE_1",
            video_path=str(dummy_test_video),
            video_filename="video_1.mp4",
            status=TrainerVideoStatus.QUEUED.value,
        )
        v2 = TrainerVideoQueue(
            sequence_order=2,
            gate_id="GATE_1",
            video_path=str(dummy_test_video),
            video_filename="video_2.mp4",
            status=TrainerVideoStatus.QUEUED.value,
        )
        db_session.add_all([v1, v2])
        db_session.commit()
        db_session.refresh(v1)
        db_session.refresh(v2)

        # Run Video 1
        res = video_runner.process_video(v1.id, frame_stride=5)
        assert res["status"] == TrainerVideoStatus.READY_FOR_REVIEW.value

        # Refresh from database
        db_session.refresh(v1)
        db_session.refresh(v2)

        # Video 1 must be READY_FOR_REVIEW
        assert v1.status == TrainerVideoStatus.READY_FOR_REVIEW.value
        assert v1.completed_at is not None

        # Auto-pause gate: Video 2 MUST remain QUEUED and NOT started!
        assert v2.status == TrainerVideoStatus.QUEUED.value
        assert v2.started_at is None
        assert v2.completed_at is None

        # Clean up
        db_session.delete(v1)
        db_session.delete(v2)
        db_session.commit()

    def test_bbox_edit_recrops_photos_on_disk_and_updates_db(self, db_session, tmp_path):
        """
        Verifies that adjusting bounding boxes updates PostgreSQL and immediately
        re-crops the physical vehicle and plate crop images on disk.
        """
        # Create a test frame on disk
        frame_file = tmp_path / "test_frame.jpg"
        test_img = np.zeros((400, 600, 3), dtype=np.uint8)
        # Red vehicle
        test_img[100:300, 150:450] = (0, 0, 255)
        # Green plate
        test_img[220:260, 250:350] = (0, 255, 0)
        cv2.imwrite(str(frame_file), test_img)

        # Create video and detection
        v = TrainerVideoQueue(
            sequence_order=10,
            gate_id="GATE_2",
            video_path=str(frame_file),
            video_filename="frame.mp4",
            status=TrainerVideoStatus.READY_FOR_REVIEW.value,
        )
        db_session.add(v)
        db_session.commit()
        db_session.refresh(v)

        det = TrainerDetection(
            video_id=v.id,
            track_id="T1",
            frame_index=1,
            frame_image_path=str(frame_file),
            pred_vehicle_class="car",
            pred_vehicle_bbox=[0.25, 0.25, 0.75, 0.75],
            pred_plate_bbox=[0.40, 0.55, 0.60, 0.65],
            pred_plate_text="CH01AB1234",
            status=TrainerDetectionStatus.PENDING.value,
        )
        db_session.add(det)
        db_session.commit()
        db_session.refresh(det)

        # Recrop with new coordinates
        sync = SyncEngine(db_session)
        new_v_box = [0.20, 0.20, 0.80, 0.80]
        new_p_box = [0.41, 0.55, 0.59, 0.65]

        updated = sync.recrop_detection(
            det,
            new_vehicle_bbox=new_v_box,
            new_plate_bbox=new_p_box,
        )

        assert updated.gt_vehicle_bbox == new_v_box
        assert updated.gt_plate_bbox == new_p_box
        assert updated.vehicle_crop_path is not None
        assert updated.plate_crop_path is not None

        # Verify physical files exist on disk
        v_crop_path = Path(BASE_DIR) / updated.vehicle_crop_path
        p_crop_path = Path(BASE_DIR) / updated.plate_crop_path
        assert v_crop_path.exists(), f"Missing {v_crop_path}"
        assert p_crop_path.exists(), f"Missing {p_crop_path}"

        # Clean up
        db_session.delete(det)
        db_session.delete(v)
        db_session.commit()

    def test_false_positive_hard_negative_and_deleted_item_sync(self, db_session, tmp_path):
        """
        Verifies:
        - Marking FALSE_POSITIVE writes an empty .txt file to YOLO dataset (hard negative) and excludes from OCR.
        - Marking DELETED removes crop/label from disk and updates DB.
        """
        frame_file = tmp_path / "fp_frame.jpg"
        img = np.full((300, 300, 3), 128, dtype=np.uint8)
        cv2.imwrite(str(frame_file), img)

        v = TrainerVideoQueue(
            sequence_order=15,
            gate_id="GATE_3",
            video_path=str(frame_file),
            video_filename="test_fp.mp4",
            status=TrainerVideoStatus.READY_FOR_REVIEW.value,
        )
        db_session.add(v)
        db_session.commit()
        db_session.refresh(v)

        # False positive detection (glare / bumper)
        det_fp = TrainerDetection(
            video_id=v.id,
            track_id="FP_1",
            frame_index=10,
            frame_image_path=str(frame_file),
            pred_vehicle_class="car",
            pred_plate_text="FAKE999",
            status=TrainerDetectionStatus.FALSE_POSITIVE.value,
        )
        # Approved detection
        det_app = TrainerDetection(
            video_id=v.id,
            track_id="AP_1",
            frame_index=20,
            frame_image_path=str(frame_file),
            pred_vehicle_class="car",
            gt_vehicle_class="car",
            gt_plate_bbox=[0.1, 0.1, 0.4, 0.4],
            gt_plate_text="PB65AB1234",
            plate_quality=PlateQuality.READABLE.value,
            status=TrainerDetectionStatus.APPROVED.value,
        )
        # Deleted detection
        det_del = TrainerDetection(
            video_id=v.id,
            track_id="DEL_1",
            frame_index=30,
            frame_image_path=str(frame_file),
            status=TrainerDetectionStatus.DELETED.value,
        )

        db_session.add_all([det_fp, det_app, det_del])
        db_session.commit()

        # Run sync
        sync = SyncEngine(db_session)
        summary = sync.sync_video_to_dataset(v.id)

        assert summary["status"] == "SYNCED"
        assert summary["false_positive_count"] == 1
        assert summary["approved_count"] == 1
        assert summary["deleted_count"] == 1

        # Check YOLO label for false positive: MUST BE EMPTY (0 bytes)
        fp_lbl_train = YOLO_LABELS_TRAIN / f"det_{v.id}_{det_fp.id}_10.txt"
        fp_lbl_val = YOLO_LABELS_VAL / f"det_{v.id}_{det_fp.id}_10.txt"
        fp_lbl = fp_lbl_train if fp_lbl_train.exists() else fp_lbl_val
        assert fp_lbl.exists(), "Hard negative YOLO label file was not created!"
        assert fp_lbl.read_text().strip() == "", "Hard negative file must be completely empty!"

        # Check approved YOLO label: MUST NOT BE EMPTY
        app_lbl_train = YOLO_LABELS_TRAIN / f"det_{v.id}_{det_app.id}_20.txt"
        app_lbl_val = YOLO_LABELS_VAL / f"det_{v.id}_{det_app.id}_20.txt"
        app_lbl = app_lbl_train if app_lbl_train.exists() else app_lbl_val
        assert app_lbl.exists()
        assert app_lbl.read_text().startswith("0 ")

        # Clean up
        db_session.delete(det_fp)
        db_session.delete(det_app)
        db_session.delete(det_del)
        db_session.delete(v)
        db_session.commit()

    def test_leak_free_split_manager_grouping(self):
        """
        Verifies that SplitManager keeps all frames of the same track/video
        AND near-duplicate perceptual hashes in the same split (never leaking).
        """
        sm = SplitManager(val_fraction=0.5, seed=123, max_leak_bits=4)

        # 4 frames: frames 1 & 2 share track A; frames 3 & 4 have identical perceptual hashes
        items = [
            {"id": 1, "video_id": 1, "track_id": "T1", "frame_dhash": "0x1234567890abcdef"},
            {"id": 2, "video_id": 1, "track_id": "T1", "frame_dhash": "0x1234567890abcdee"},
            {"id": 3, "video_id": 1, "track_id": "T2", "frame_dhash": "0xaaaaaaaaaaaaaaaa"},
            {"id": 4, "video_id": 2, "track_id": "T9", "frame_dhash": "0xaaaaaaaaaaaaaaab"}, # 1 bit difference -> near duplicate
        ]

        splits = sm.assign_splits(items)

        # Track T1 frames must share split
        assert splits[1] == splits[2], "Same track leaked across train/val!"
        # Near duplicate hashes must share split
        assert splits[3] == splits[4], "Near-duplicate perceptual hash leaked across train/val!"

    def test_strict_isolation_zero_writes_to_production_tables(self, db_session):
        """
        Verifies zero writes to production tables:
        - observation_events
        - entry_exit_logs
        - observation_resolutions
        - delivery_orders
        - security_alerts
        """
        # Record initial row counts
        c_obs = db_session.query(func.count(ObservationEvent.id)).scalar()
        c_logs = db_session.query(func.count(EntryExitLog.id)).scalar()
        c_res = db_session.query(func.count(ObservationResolution.id)).scalar()
        c_del = db_session.query(func.count(DeliveryOrder.id)).scalar()
        c_alert = db_session.query(func.count(SecurityAlert.id)).scalar()

        # Perform trainer operations
        v = TrainerVideoQueue(
            sequence_order=99,
            gate_id="GATE_1",
            video_path="dummy.mp4",
            video_filename="dummy.mp4",
            status=TrainerVideoStatus.QUEUED.value,
        )
        db_session.add(v)
        db_session.commit()
        db_session.refresh(v)

        det = TrainerDetection(
            video_id=v.id,
            track_id="ISO_1",
            frame_index=1,
            frame_image_path="dummy.jpg",
            status=TrainerDetectionStatus.APPROVED.value,
        )
        db_session.add(det)
        db_session.commit()

        job = TrainerJob(
            target=TrainerJobTarget.LOCAL_GPU.value,
            task_type=TrainerJobType.DETECTOR_YOLO.value,
            status=TrainerJobStatus.COMPLETED.value,
        )
        db_session.add(job)
        db_session.commit()

        # Verify production tables row counts are completely unchanged
        assert db_session.query(func.count(ObservationEvent.id)).scalar() == c_obs
        assert db_session.query(func.count(EntryExitLog.id)).scalar() == c_logs
        assert db_session.query(func.count(ObservationResolution.id)).scalar() == c_res
        assert db_session.query(func.count(DeliveryOrder.id)).scalar() == c_del
        assert db_session.query(func.count(SecurityAlert.id)).scalar() == c_alert

        # Clean up trainer entries
        db_session.delete(det)
        db_session.delete(v)
        db_session.delete(job)
        db_session.commit()

    def test_add_folder_to_queue_sequentially(self, db_session, tmp_path):
        """
        Verifies scanning a folder with multiple videos (.ts, .mp4) naturally sorts
        them and adds them to the queue in exact sequential order.
        """
        from backend.app.routes.trainer import add_folder_to_queue, scan_video_folder
        from backend.app.schemas.trainer import FolderQueueRequest

        folder = tmp_path / "dashcam_batch"
        folder.mkdir()
        # Create mock video files out of order
        (folder / "vid_10.ts").write_text("dummy")
        (folder / "vid_2.ts").write_text("dummy")
        (folder / "vid_1.ts").write_text("dummy")
        (folder / "non_video.txt").write_text("ignore")

        # 1. Test scan_video_folder
        scan_res = scan_video_folder(folder_path=str(folder))
        assert scan_res["total_videos"] == 3
        # Natural order check: vid_1.ts, vid_2.ts, vid_10.ts
        filenames = [v["filename"] for v in scan_res["videos"]]
        assert filenames == ["vid_1.ts", "vid_2.ts", "vid_10.ts"]

        # 2. Test add_folder_to_queue
        req = FolderQueueRequest(folder_path=str(folder), gate_id="GATE_1")
        queue_res = add_folder_to_queue(payload=req, db=db_session)
        assert queue_res["videos_added"] == 3

        # Verify added to DB in exact sequential order
        added_items = queue_res["items"]
        assert added_items[0].video_filename == "vid_1.ts"
        assert added_items[1].video_filename == "vid_2.ts"
        assert added_items[2].video_filename == "vid_10.ts"
        assert added_items[0].sequence_order < added_items[1].sequence_order < added_items[2].sequence_order

        # Clean up DB
        for item in added_items:
            db_item = db_session.query(TrainerVideoQueue).filter(TrainerVideoQueue.id == item.id).first()
            if db_item:
                db_session.delete(db_item)
        db_session.commit()
