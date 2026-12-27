"""Природа и общие пропсы пилота."""
import math
from kit import *


def tree_pine():
    reset(11)
    bark = mat('bark', '#5a4026', 0.95)
    g1 = mat('needles_dark', '#1f4d2b', 0.92)
    g2 = mat('needles_mid', '#2c6636', 0.9)
    g3 = mat('needles_light', '#3a7a42', 0.9)
    cone(0.30, 0.14, 2.1, (0, 0, 1.05), bark, verts=9)
    for i, (z, r, h, m) in enumerate([(2.0, 1.22, 1.5, g1), (2.72, 0.98, 1.35, g2),
                                      (3.42, 0.74, 1.15, g3), (4.02, 0.48, 0.95, g2)]):
        cone(r, 0.02, h, (0, 0, z), m, verts=9, rot=(0, 0, i * 0.37))
    # нижние лапы-выступы для силуэта
    for i in range(4):
        a = i * math.pi / 2 + 0.4
        cone(0.24, 0.01, 0.9, (math.cos(a) * 0.72, math.sin(a) * 0.72, 1.72), g1, verts=5,
             rot=(math.sin(a) * 0.95, -math.cos(a) * 0.95, 0))
    return join_export('tree_pine')


def tree_birch():
    reset(12)
    trunk = mat('birch_bark', '#d8d3c2', 0.9)
    dark = mat('birch_mark', '#3a3631', 0.9)
    g1 = mat('birch_leaf_a', '#3f7f3a', 0.9)
    g2 = mat('birch_leaf_b', '#5a9a45', 0.9)
    g3 = mat('birch_leaf_c', '#2f6a32', 0.9)
    cone(0.20, 0.10, 2.7, (0, 0, 1.35), trunk, verts=9)
    for z, r in [(0.55, 0.205), (1.0, 0.19), (1.45, 0.175), (1.9, 0.16), (2.35, 0.145)]:
        cyl(r, 0.10, (0, 0, z), dark, verts=9)
    # ветви
    for a, z, ln in [(0.3, 2.3, 1.2), (2.4, 2.5, 1.05), (4.5, 2.2, 1.15)]:
        cone(0.07, 0.025, ln, (math.cos(a) * 0.35, math.sin(a) * 0.35, z), trunk, verts=6,
             rot=(math.sin(a) * 0.85, -math.cos(a) * 0.85, 0))
    for loc, sc, m in [((0.0, 0.0, 3.45), (1.15, 1.05, 1.15), g1),
                       ((-0.62, 0.26, 3.0), (0.82, 0.78, 0.82), g2),
                       ((0.68, -0.2, 3.08), (0.86, 0.8, 0.86), g3),
                       ((0.12, 0.58, 2.86), (0.78, 0.72, 0.76), g2),
                       ((-0.16, -0.5, 3.78), (0.7, 0.68, 0.7), g2)]:
        ico(1.0, loc, m, subdiv=1, scale=sc, jitter=0.16)
    return join_export('tree_birch')


def rock_boulder():
    reset(13)
    stone = mat('boulder', '#7c8084', 0.95)
    moss = mat('boulder_moss', '#5c7145', 0.95)
    ico(1.0, (0, 0, 0.58), stone, subdiv=2, scale=(1.05, 0.9, 0.66), jitter=0.28)
    ico(0.48, (0.72, 0.25, 0.28), stone, subdiv=1, scale=(1.0, 0.85, 0.7), jitter=0.22)
    ico(0.55, (-0.35, 0.25, 0.92), moss, subdiv=1, scale=(1.0, 0.75, 0.22), jitter=0.1)
    return join_export('rock_boulder')


def log_prop():
    reset(14)
    bark = mat('log_bark', '#5f4329', 0.95)
    end = mat('log_end', '#c59a63', 0.85)
    cyl(0.42, 3.2, (0, 0, 0.42), bark, verts=11, rot=(0, math.pi / 2, 0))
    for x in (-1.605, 1.605):
        cyl(0.355, 0.025, (x, 0, 0.42), end, verts=11, rot=(0, math.pi / 2, 0))
        torus(0.36, 0.018, (x + (0.03 if x < 0 else -0.03), 0, 0.42), end,
              rot=(0, math.pi / 2, 0), major_seg=11, minor_seg=4)
    for x, a, ln in [(-0.6, 0.6, 0.75), (0.55, 3.3, 0.65)]:
        cone(0.10, 0.03, ln, (x, math.sin(a) * 0.45, 0.42 + math.cos(a) * 0.45), bark,
             verts=6, rot=(-math.sin(a) * 0.8, 0, -0.5))
    return join_export('log', cast_shadow=True)


def stump():
    reset(15)
    bark = mat('stump_bark', '#58402a', 0.95)
    end = mat('stump_end', '#c7a06b', 0.85)
    cone(0.55, 0.42, 0.7, (0, 0, 0.35), bark, verts=11)
    cyl(0.36, 0.02, (0, 0, 0.705), end, verts=11)
    for i in range(4):
        a = i * math.pi / 2 + 0.35
        cone(0.16, 0.03, 0.65, (math.cos(a) * 0.62, math.sin(a) * 0.62, 0.16), bark, verts=6,
             rot=(math.sin(a) * 1.15, -math.cos(a) * 1.15, 0))
    return join_export('stump')


def crate():
    reset(16)
    wood = mat('crate_wood', '#a97a42', 0.85)
    dark = mat('crate_plank', '#7a562c', 0.9)
    metal = mat('crate_metal', '#6d737a', 0.45, 0.8)
    box((1.0, 1.0, 1.0), (0, 0, 0.5), wood, bevel=0.035)
    for z in (0.18, 0.5, 0.82):
        box((1.03, 0.03, 0.10), (0, -0.505, z), dark, bevel=0.012)
        box((1.03, 0.03, 0.10), (0, 0.505, z), dark, bevel=0.012)
    for x in (-0.37, 0.37):
        box((0.10, 0.03, 1.02), (x, -0.505, 0.5), dark, bevel=0.012)
    box((0.10, 1.02, 0.12), (0, 0, 1.02), dark, bevel=0.015)
    for sx in (-1, 1):
        for sy in (-1, 1):
            for z in (0.05, 0.95):
                box((0.10, 0.10, 0.10), (sx * 0.47, sy * 0.47, z), metal, bevel=0.015)
    return join_export('crate')


def barrel():
    reset(17)
    body = mat('barrel_body', '#b23a2c', 0.55, 0.35)
    band = mat('barrel_band', '#3a3d42', 0.4, 0.8)
    label = mat('barrel_label', '#e8d9a8', 0.8)
    cyl(0.29, 0.9, (0, 0, 0.45), body, verts=14, bevel=0.018)
    for z in (0.12, 0.45, 0.78):
        cyl(0.308, 0.055, (0, 0, z), band, verts=14)
    cyl(0.30, 0.04, (0, 0, 0.9), band, verts=14)
    box((0.26, 0.02, 0.2), (0, -0.295, 0.48), label, bevel=0.01)
    return join_export('barrel')


def bench():
    reset(18)
    wood = mat('bench_wood', '#9b6a37', 0.8)
    iron = mat('bench_iron', '#2d333b', 0.45, 0.75)
    for y in (-0.24, -0.12, 0.0, 0.12, 0.24):
        box((1.85, 0.10, 0.055), (0, y, 0.46), wood, bevel=0.018)
    for z in (0.66, 0.82, 0.98):
        box((1.85, 0.055, 0.11), (0, 0.31, z), wood, bevel=0.018)
    for x in (-0.78, 0.78):
        box((0.075, 0.5, 0.06), (x, 0.02, 0.40), iron, bevel=0.012)
        box((0.065, 0.075, 0.44), (x, -0.2, 0.2), iron, bevel=0.012)
        box((0.065, 0.075, 0.44), (x, 0.22, 0.2), iron, bevel=0.012)
        box((0.06, 0.08, 0.62), (x, 0.32, 0.68), iron, bevel=0.012, rot=(-0.12, 0, 0))
        box((0.07, 0.46, 0.055), (x, 0.06, 0.64), iron, bevel=0.012)
    return join_export('bench')


def barrier():
    reset(19)
    conc = mat('barrier_concrete', '#9a9c9e', 0.92)
    stripe = mat('barrier_stripe', '#e8b53a', 0.7)
    dark = mat('barrier_stripe_dark', '#343a42', 0.8)
    box((2.0, 0.62, 0.28), (0, 0, 0.14), conc, bevel=0.055)
    box((1.9, 0.38, 0.55), (0, 0, 0.52), conc, bevel=0.05)
    box((1.9, 0.24, 0.28), (0, 0, 0.92), conc, bevel=0.045)
    for x in (-0.65, 0.0, 0.65):
        box((0.44, 0.015, 0.24), (x, -0.27, 0.46), stripe, bevel=0.01)
        box((0.20, 0.015, 0.24), (x + 0.18, -0.27, 0.46), dark, bevel=0.01)
    return join_export('barrier')


def street_lamp():
    reset(20)
    iron = mat('lamp_iron', '#252b34', 0.5, 0.65)
    gold = mat('lamp_gold', '#c79a3a', 0.45, 0.55)
    lens = mat('lamp_lens', '#fff1c4', 0.25, 0.0, emit='#ffe2a0', emit_strength=3.5)
    cyl(0.24, 0.34, (0, 0, 0.17), iron, verts=10, bevel=0.03)
    cyl(0.16, 0.14, (0, 0, 0.40), gold, verts=10)
    cone(0.095, 0.065, 5.95, (0, 0, 3.42), iron, verts=10)
    box((1.45, 0.09, 0.09), (-0.66, 0, 6.34), iron, bevel=0.025)
    box((1.0, 0.07, 0.07), (-0.45, 0, 6.05), iron, bevel=0.02, rot=(0, -0.42, 0))
    box((0.72, 0.34, 0.16), (-1.38, 0, 6.22), iron, bevel=0.05)
    box((0.56, 0.26, 0.035), (-1.38, 0, 6.12), lens, bevel=0.014)
    box((1.82, 0.24, 0.06), (-0.55, 0, 0.62), gold, bevel=0.014)
    return join_export('street_lamp')


def kiosk():
    reset(21)
    iron = mat('kiosk_iron', '#2e3742', 0.5, 0.55)
    glass = mat('kiosk_glass', '#6fa3b8', 0.12, 0.0)
    trim = mat('kiosk_trim', '#d6a23c', 0.55, 0.25)
    wood = mat('kiosk_wood', '#a4743f', 0.8)
    roof = mat('kiosk_roof', '#38424c', 0.65, 0.3)
    light = mat('kiosk_light', '#fff2cf', 0.25, 0, emit='#ffe8b0', emit_strength=2.4)
    box((3.5, 1.6, 0.12), (0, 0, 0.06), iron, bevel=0.03)
    for x in (-1.58, 1.58):
        for y in (-0.62, 0.62):
            box((0.11, 0.11, 2.5), (x, y, 1.35), iron, bevel=0.025)
    box((3.9, 2.0, 0.14), (0, 0, 2.7), roof, bevel=0.055)
    box((3.7, 1.8, 0.05), (0, 0, 2.61), light)
    box((3.05, 0.045, 1.95), (0, 0.64, 1.38), glass)
    for x in (-1.52, 1.52):
        box((0.045, 1.15, 1.95), (x, 0, 1.38), glass)
    for x in (-1.0, -0.33, 0.34, 1.0):
        box((0.055, 0.06, 1.95), (x, 0.66, 1.38), trim)
    box((2.5, 0.1, 0.5), (0, -0.86, 2.68), trim, bevel=0.03)
    box((2.2, 0.04, 0.3), (0, -0.92, 2.68), iron)
    for z in (0.48, 0.56):
        box((2.3, 0.46, 0.055), (0.1, 0.28, z), wood, bevel=0.018)
    for x in (-0.95, 1.15):
        box((0.08, 0.5, 0.48), (x, 0.28, 0.28), iron, bevel=0.02)
    box((0.55, 0.06, 0.7), (-1.2, -0.87, 1.35), trim, bevel=0.025)
    box((0.43, 0.025, 0.56), (-1.2, -0.905, 1.35), glass)
    return join_export('kiosk')
