"""Припаркованные машины Сити-17 (габариты совпадают с makeVehicle)."""
import math
from kit import *


def _car(name, kind, seed):
    reset(seed)
    body = mat('pv_body', '#3e4852', 0.5, 0.3)
    dark = mat('pv_dark', '#20262c', 0.6, 0.35)
    glass = mat('pv_glass', '#6fa6c4', 0.16, 0.2, emit='#1d3b4d', emit_strength=0.3)
    tire = mat('pv_tire', '#15181c', 0.95)
    rim = mat('pv_rim', '#8c96a0', 0.4, 0.65)
    head = mat('pv_head', '#fff0b8', 0.3, 0, emit='#ffe6a0', emit_strength=1.8)
    tail = mat('pv_tail', '#ff3328', 0.35, 0, emit='#ff2a20', emit_strength=1.6)
    chrome = mat('pv_chrome', '#aab4be', 0.35, 0.7)
    if kind == 'car':
        L, W, H = 4.1, 1.78, 1.38
        box((1.72, 3.8, 0.5), (0, 0, 0.72), body, bevel=0.12)
        box((1.46, 1.75, 0.55), (0, 0.2, 1.2), body, bevel=0.12)
        box((1.32, 0.06, 0.38), (0, -0.7, 1.23), glass, bevel=0.04)
        box((1.32, 0.06, 0.36), (0, 1.1, 1.22), glass, bevel=0.04)
        for sx in (-1, 1):
            box((0.05, 1.3, 0.32), (sx * 0.735, 0.2, 1.22), glass, bevel=0.03)
        for sx, sy in [(-0.78, -1.3), (0.78, -1.3), (-0.78, 1.3), (0.78, 1.3)]:
            cyl(0.34, 0.24, (sx, sy, 0.34), tire, verts=14, rot=(0, math.pi / 2, 0))
            cyl(0.18, 0.25, (sx, sy, 0.34), rim, verts=10, rot=(0, math.pi / 2, 0))
        for sx in (-0.55, 0.55):
            box((0.34, 0.08, 0.18), (sx, -2.06, 0.72), head, bevel=0.04)
            box((0.3, 0.08, 0.16), (sx, 2.06, 0.72), tail, bevel=0.04)
        box((1.55, 0.14, 0.2), (0, -2.04, 0.45), dark, bevel=0.05)
        box((1.55, 0.14, 0.2), (0, 2.04, 0.45), dark, bevel=0.05)
        box((0.5, 0.06, 0.16), (0, -2.1, 0.52), chrome, bevel=0.03)
    elif kind == 'van':
        L, W, H = 4.9, 2.0, 2.15
        box((1.92, 4.6, 1.55), (0, 0, 1.03), body, bevel=0.14)
        box((1.84, 2.1, 0.55), (0, -0.9, 1.95), body, bevel=0.14)
        box((1.56, 0.06, 0.46), (0, -2.32, 1.45), glass, bevel=0.04)
        box((1.56, 0.06, 0.4), (0, 2.32, 1.45), glass, bevel=0.04)
        for sx in (-1, 1):
            box((0.05, 1.2, 0.42), (sx * 0.965, -1.4, 1.48), glass, bevel=0.03)
            box((0.06, 0.12, 1.5), (sx * 0.97, 0.2, 1.05), dark)
        for sx, sy in [(-0.9, -1.55), (0.9, -1.55), (-0.9, 1.55), (0.9, 1.55)]:
            cyl(0.38, 0.26, (sx, sy, 0.38), tire, verts=14, rot=(0, math.pi / 2, 0))
            cyl(0.2, 0.27, (sx, sy, 0.38), rim, verts=10, rot=(0, math.pi / 2, 0))
        for sx in (-0.65, 0.65):
            box((0.34, 0.08, 0.2), (sx, -2.48, 0.78), head, bevel=0.04)
            box((0.32, 0.08, 0.2), (sx, 2.48, 0.8), tail, bevel=0.04)
        box((1.9, 0.16, 0.22), (0, -2.45, 0.5), dark, bevel=0.05)
        box((1.9, 0.16, 0.22), (0, 2.45, 0.5), dark, bevel=0.05)
    else:
        L, W, H = 6.2, 2.25, 2.95
        box((1.8, 5.6, 0.3), (0, 0, 0.48), dark, bevel=0.08)
        box((2.1, 1.95, 1.55), (0, -2.0, 1.38), body, bevel=0.14)
        box((2.16, 3.15, 2.15), (0, 1.0, 1.75), body, bevel=0.12)
        box((1.8, 0.06, 0.52), (0, -2.94, 1.66), glass, bevel=0.04)
        for sx in (-1, 1):
            box((0.05, 1.0, 0.42), (sx * 1.06, -2.0, 1.55), glass, bevel=0.03)
        for i in range(5):
            box((2.02, 0.1, 0.14), (0, -0.42 + i * 0.62, 2.86), dark, bevel=0.03)
        for sx, sy in [(-1.0, -2.05), (1.0, -2.05), (-1.0, 1.7), (1.0, 1.7)]:
            cyl(0.46, 0.3, (sx, sy, 0.46), tire, verts=14, rot=(0, math.pi / 2, 0))
            cyl(0.24, 0.31, (sx, sy, 0.46), rim, verts=10, rot=(0, math.pi / 2, 0))
        for sx in (-0.68, 0.68):
            box((0.36, 0.08, 0.22), (sx, -3.05, 0.84), head, bevel=0.04)
            box((0.32, 0.08, 0.2), (sx, 2.62, 0.92), tail, bevel=0.04)
        box((2.12, 0.16, 0.24), (0, -3.04, 0.54), dark, bevel=0.05)
        box((2.14, 0.16, 0.24), (0, 2.6, 0.52), dark, bevel=0.05)
    # общие зеркала и бамперы-акценты
    for sx in (-1, 1):
        if kind != 'boxTruck':
            box((0.16, 0.12, 0.1), (sx * (W / 2 - 0.05), -0.7 if kind == 'car' else -1.7, 1.05 if kind == 'car' else 1.35), dark, bevel=0.03)
    return join_export(name)


def parked_car():
    return _car('parked_car', 'car', 131)


def parked_van():
    return _car('parked_van', 'van', 132)


def parked_boxtruck():
    return _car('parked_boxtruck', 'boxTruck', 133)
