"""Баржа канала Сити-17."""
import math
from kit import *


def city17_barge():
    reset(121)
    hull = mat('bg_hull', '#39434d', 0.75, 0.25)
    hull_d = mat('bg_hull_dark', '#222a31', 0.8, 0.2)
    deck = mat('bg_deck', '#5b6670', 0.85, 0.15)
    cabin = mat('bg_cabin', '#7f8993', 0.7, 0.25)
    glass = mat('bg_glass', '#9fdcff', 0.2, 0.2, emit='#2f7fa8', emit_strength=0.9)
    wood = mat('bg_crate', '#8a5a2b', 0.94)
    red = mat('bg_container', '#8f3a32', 0.7, 0.2)
    trim = mat('bg_trim', '#d9a23a', 0.55, 0.3)
    lamp = mat('bg_lamp', '#fff0bd', 0.3, 0, emit='#ffe2a0', emit_strength=2.0)
    # корпус 5 x 14, нос +Z (Blender −Y)
    box((5.0, 12.8, 1.4), (0, 0, 0.7), hull, bevel=0.14)
    cone(2.5, 0.5, 1.6, (0, -7.1, 0.7), hull, verts=4, rot=(0, 0, math.pi / 4), smooth=False)
    box((5.1, 12.9, 0.14), (0, 0, 1.42), deck, bevel=0.04)
    box((5.15, 0.2, 0.3), (0, -6.3, 1.3), hull_d, bevel=0.05)
    box((5.15, 0.2, 0.3), (0, 6.3, 1.3), hull_d, bevel=0.05)
    for sx in (-1, 1):
        for y in (-4.8, -2.4, 0.0, 2.4, 4.8):
            cyl(0.28, 0.5, (sx * 2.58, y, 0.62), hull_d, verts=10, rot=(0, math.pi / 2, 0))
    # рубка сзади (корма +Y = glTF −Z)
    box((3.7, 4.2, 2.5), (0, 3.6, 2.68), cabin, bevel=0.14)
    box((3.9, 4.4, 0.22), (0, 3.6, 4.02), hull_d, bevel=0.06)
    box((3.2, 0.08, 1.0), (0, 1.47, 3.15), glass, bevel=0.04)
    for sx in (-1, 1):
        box((0.08, 2.4, 0.9), (sx * 1.88, 3.6, 3.1), glass, bevel=0.04)
    box((0.8, 0.08, 1.9), (0, 5.72, 2.45), hull_d, bevel=0.04)
    cyl(0.1, 2.2, (0.9, 4.6, 5.1), hull_d, verts=6)
    cyl(0.16, 0.3, (-0.9, 4.6, 4.35), hull_d, verts=8)
    ico(0.18, (-0.9, 4.6, 4.62), lamp, subdiv=1)
    # груз: контейнер и ящики впереди
    box((4.0, 4.6, 2.2), (0, -2.6, 2.6), red, bevel=0.08)
    for y in (-4.3, -3.5, -2.7, -1.9, -1.1):
        for sx in (-1, 1):
            box((0.09, 0.5, 1.9), (sx * 2.02, y, 2.6), red if (int((y + 5) * 10) % 2) else hull_d, bevel=0.02)
    box((3.6, 0.2, 0.2), (0, -2.6, 3.78), trim, bevel=0.04)
    box((2.4, 2.2, 1.8), (-0.9, -6.1, 2.4), wood, bevel=0.08)
    box((1.5, 1.4, 1.2), (1.4, -6.2, 2.1), wood, bevel=0.06)
    # леерное ограждение по бортам
    for sx in (-1, 1):
        for y in (-5.2, -2.6, 0.0, 2.6, 5.2):
            box((0.06, 0.06, 0.8), (sx * 2.3, y, 1.85), hull_d)
        box((0.06, 11.8, 0.06), (sx * 2.3, 0, 2.24), hull_d)
        box((0.06, 11.8, 0.06), (sx * 2.3, 0, 1.85), hull_d)
    for sx in (-1, 1):
        box((0.24, 0.14, 0.2), (sx * 1.7, -6.38, 1.42), lamp, bevel=0.04)
    return join_export('city17_barge')
