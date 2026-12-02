"""Concave-hull (alpha-shape) footprint from VIIRS detections, shared by calibration, evaluation, and the app.

Detections are pixel centers ~375 m apart, so treating them as isolated points leaves gaps that the
satellite cannot resolve. As in VIIRS-based fire tracking (alpha shapes / concave hulls around active-fire
detections), the footprint region is the union of Delaunay triangles with circumradius <= ALPHA_KM.
ALPHA_KM is set from pixel size (connects detections up to ~1 km apart), not tuned.

A point inside the region is burned area (score 0). Outside, its score is the envelope shape's distance to
the region, i.e. to the region's boundary edges (sampled every EDGE_STEP_KM) or to an isolated detection.
lib/envelope.ts implements the same rule.
"""

from __future__ import annotations

import numpy as np
from scipy.spatial import Delaunay, QhullError

ALPHA_KM = 0.5
EDGE_STEP_KM = 0.1


def alpha_triangles(xy: np.ndarray, alpha: float = ALPHA_KM) -> tuple[Delaunay | None, np.ndarray]:
    """Delaunay triangulation and a mask of triangles with circumradius <= alpha (km)."""
    if len(xy) < 3:
        return None, np.zeros(0, bool)
    try:
        tri = Delaunay(xy)
    except QhullError:  # collinear / degenerate
        return None, np.zeros(0, bool)
    a, b, c = (xy[tri.simplices[:, i]] for i in range(3))
    la, lb, lc = np.linalg.norm(b - c, axis=1), np.linalg.norm(c - a, axis=1), np.linalg.norm(a - b, axis=1)
    area2 = np.abs((b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (b[:, 1] - a[:, 1]) * (c[:, 0] - a[:, 0]))
    with np.errstate(divide="ignore", invalid="ignore"):
        R = la * lb * lc / (2 * area2)  # circumradius = abc / (4 * area)
    return tri, np.isfinite(R) & (R <= alpha)


def _boundary(xy: np.ndarray, tri: Delaunay, keep: np.ndarray, step: float) -> tuple[np.ndarray, np.ndarray]:
    """(boundary-edge endpoint indices, interior samples along boundary edges every `step`)."""
    edges = {}
    for s in tri.simplices[keep]:
        for i, j in ((s[0], s[1]), (s[1], s[2]), (s[2], s[0])):
            e = (min(i, j), max(i, j))
            edges[e] = edges.get(e, 0) + 1
    ends, samples = set(), []
    for (i, j), n in edges.items():
        if n == 1:  # boundary edge
            ends.update((i, j))
            m = max(int(np.ceil(np.linalg.norm(xy[j] - xy[i]) / step)), 1)
            t = (np.arange(1, m) / m)[:, None]
            if len(t):
                samples.append(xy[i] + t * (xy[j] - xy[i]))
    return np.array(sorted(ends), int), (np.vstack(samples) if samples else np.zeros((0, 2)))


def region_score_points(xy: np.ndarray, alpha: float = ALPHA_KM, step: float = EDGE_STEP_KM):
    """(score points, triangulation, kept mask): boundary edges of the alpha region sampled every `step`,
    plus every detection (isolated ones are their own region)."""
    tri, keep = alpha_triangles(xy, alpha)
    if tri is None or not keep.any():
        return xy, tri, keep
    _, samples = _boundary(xy, tri, keep, step)
    return np.vstack([xy, samples]), tri, keep


def region_boundary_points(xy: np.ndarray, alpha: float = ALPHA_KM, step: float = EDGE_STEP_KM):
    """(boundary points, triangulation, kept mask): the region's edge sampled every `step` plus isolated
    detections (not in any kept triangle), i.e. everything on the footprint's outline."""
    tri, keep = alpha_triangles(xy, alpha)
    if tri is None or not keep.any():
        return xy, tri, keep
    ends, samples = _boundary(xy, tri, keep, step)
    in_tri = np.zeros(len(xy), bool)
    in_tri[np.unique(tri.simplices[keep])] = True
    return np.vstack([xy[ends], samples, xy[~in_tri]]), tri, keep


def inside_region(p: np.ndarray, tri: Delaunay | None, keep: np.ndarray) -> np.ndarray:
    """Mask of points p inside a kept (alpha) triangle."""
    if tri is None or not keep.any() or len(p) == 0:
        return np.zeros(len(p), bool)
    s = tri.find_simplex(p)
    return (s >= 0) & keep[np.maximum(s, 0)]


def region_area(xy: np.ndarray, alpha: float = ALPHA_KM) -> float:
    """Area (km2) of the alpha region (for reporting)."""
    tri, keep = alpha_triangles(xy, alpha)
    if tri is None or not keep.any():
        return 0.0
    a, b, c = (xy[tri.simplices[keep][:, i]] for i in range(3))
    return float(0.5 * np.abs((b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (b[:, 1] - a[:, 1]) * (c[:, 0] - a[:, 0])).sum())
