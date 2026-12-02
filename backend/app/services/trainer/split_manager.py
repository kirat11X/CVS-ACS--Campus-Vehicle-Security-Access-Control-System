"""
Group-based leak-free train/val split manager.
=============================================
Ensures that frames belonging to the same vehicle track (or near-duplicate
perceptual hash cluster) are placed strictly into the same split (train or val).
Never allows identical or near-identical vehicle snapshots to leak across splits.
"""

from __future__ import annotations

import hashlib
from typing import Dict, List, Optional, Set, Tuple

import numpy as np


def compute_group_split(
    group_key: str,
    val_fraction: float = 0.2,
    seed: int = 42,
) -> str:
    """
    Deterministically maps a group_key (e.g. 'video_1:track_3') to 'train' or 'val'.
    Uses a 48-bit prefix of SHA-256 for uniform and stable pseudo-random assignment.
    """
    digest = hashlib.sha256(f"{seed}:{group_key}".encode("utf-8")).hexdigest()
    u = int(digest[:12], 16) / float(16**12)
    return "val" if u < val_fraction else "train"


def hamming_distance(h1: int, h2: int) -> int:
    """Computes the Hamming bit distance between two 64-bit integer hashes."""
    return (h1 ^ h2).bit_count()


class SplitManager:
    """
    Manages leak-free train/val dataset splits for trainer detections.
    """

    def __init__(self, val_fraction: float = 0.2, seed: int = 42, max_leak_bits: int = 6):
        self.val_fraction = val_fraction
        self.seed = seed
        self.max_leak_bits = max_leak_bits

    def assign_splits(
        self,
        items: List[Dict],  # dict with 'id', 'video_id', 'track_id', 'frame_dhash'
    ) -> Dict[int, str]:
        """
        Assigns 'train' or 'val' to each item id while enforcing:
        1. All items sharing (video_id, track_id) share the same split.
        2. Perceptual hash near-duplicates (Hamming dist <= max_leak_bits) are merged
           into the same cluster before split assignment.
        Returns:
            Dict[item_id -> 'train' | 'val']
        """
        if not items:
            return {}

        # 1. Build initial track groups: (video_id, track_id) -> list of item ids
        track_to_ids: Dict[str, List[int]] = {}
        id_to_hash: Dict[int, Optional[int]] = {}

        for it in items:
            item_id = it["id"]
            v_id = it.get("video_id", 0)
            t_id = it.get("track_id", f"track_{item_id}")
            group_id = f"v{v_id}_t{t_id}"
            track_to_ids.setdefault(group_id, []).append(item_id)

            raw_hash = it.get("frame_dhash")
            if raw_hash:
                try:
                    if isinstance(raw_hash, str):
                        id_to_hash[item_id] = int(raw_hash, 16) if raw_hash.startswith("0x") else int(raw_hash)
                    else:
                        id_to_hash[item_id] = int(raw_hash)
                except Exception:
                    id_to_hash[item_id] = None
            else:
                id_to_hash[item_id] = None

        # 2. Check for near-duplicate links between different tracks (Union-Find)
        parent: Dict[str, str] = {g: g for g in track_to_ids}

        def find(g: str) -> str:
            if parent[g] != g:
                parent[g] = find(parent[g])
            return parent[g]

        def union(g1: str, g2: str):
            r1, r2 = find(g1), find(g2)
            if r1 != r2:
                parent[r2] = r1

        # Compare hashes across different tracks to prevent near-duplicate leakage
        track_list = list(track_to_ids.keys())
        for i in range(len(track_list)):
            g_a = track_list[i]
            hashes_a = [id_to_hash[iid] for iid in track_to_ids[g_a] if id_to_hash.get(iid) is not None]
            if not hashes_a:
                continue

            for j in range(i + 1, len(track_list)):
                g_b = track_list[j]
                if find(g_a) == find(g_b):
                    continue
                hashes_b = [id_to_hash[iid] for iid in track_to_ids[g_b] if id_to_hash.get(iid) is not None]
                if not hashes_b:
                    continue

                # Check if any pair has Hamming dist <= max_leak_bits
                is_near_dup = False
                for ha in hashes_a:
                    for hb in hashes_b:
                        if ha is not None and hb is not None and hamming_distance(ha, hb) <= self.max_leak_bits:
                            is_near_dup = True
                            break
                    if is_near_dup:
                        break

                if is_near_dup:
                    union(g_a, g_b)

        # 3. Assign splits per cluster root
        cluster_splits: Dict[str, str] = {}
        for g in track_to_ids:
            root = find(g)
            if root not in cluster_splits:
                cluster_splits[root] = compute_group_split(
                    root,
                    val_fraction=self.val_fraction,
                    seed=self.seed,
                )

        # 4. Map back to item ids
        results: Dict[int, str] = {}
        for g, item_ids in track_to_ids.items():
            root = find(g)
            split = cluster_splits[root]
            for iid in item_ids:
                results[iid] = split

        return results
