"""Навесные GLB-обвесы для дрона игрока (материалы перекрашиваются под модель)."""
import math
from kit import *


def _mats():
    return {
        'shell': mat('shell', '#2c3138', 0.4, 0.34),
        'top': mat('shellTop', '#3c434c', 0.28, 0.3),
        'dark': mat('shellDark', '#20262d', 0.5, 0.3),
        'accent': mat('accent', '#3b9dff', 0.34, 0.35),
        'carbon': mat('carbonPlain', '#2b323a', 0.55, 0.3),
    }


def drone_skin_mini():
    reset(141)
    m = _mats()
    # корпус 0.46 x 0.84, верх +Z (Blender) = Y в three, перед = Blender −Y
    box((0.42, 0.72, 0.055), (0, 0, 0.125), m['top'], bevel=0.055)
    ico(1.0, (0, 0.02, 0.135), m['top'], subdiv=1, scale=(0.22, 0.31, 0.065))
    box((0.12, 0.26, 0.03), (0, 0.06, 0.196), m['accent'], bevel=0.03)
    for sx in (-1, 1):
        box((0.035, 0.56, 0.075), (sx * 0.228, 0, 0.055), m['accent'] if sx > 0 else m['shell'], bevel=0.025)
        box((0.05, 0.18, 0.05), (sx * 0.21, -0.32, 0.075), m['dark'], bevel=0.02)
        box((0.035, 0.2, 0.06), (sx * 0.16, 0.34, 0.06), m['dark'], bevel=0.02)
    box((0.28, 0.2, 0.045), (0, 0.21, 0.012), m['dark'], bevel=0.03)
    box((0.18, 0.055, 0.07), (0, -0.395, 0.02), m['shell'], bevel=0.025)
    box((0.26, 0.035, 0.03), (0, 0.41, 0.05), m['accent'], bevel=0.015)
    return join_export('drone_skin_mini')


def drone_skin_base():
    reset(142)
    m = _mats()
    # несущая рама 0.42 x 0.92, капот 0.34 x 0.50
    box((0.345, 0.47, 0.115), (0, 0.05, 0.195), m['top'], bevel=0.075)
    ico(1.0, (0, 0.05, 0.245), m['top'], subdiv=1, scale=(0.155, 0.21, 0.06))
    box((0.15, 0.24, 0.028), (0, 0.1, 0.305), m['accent'], bevel=0.03)
    box((0.26, 0.16, 0.045), (0, 0.28, 0.20), m['dark'], bevel=0.035)
    for sx in (-1, 1):
        box((0.032, 0.74, 0.065), (sx * 0.218, 0.0, 0.045), m['accent'] if sx > 0 else m['carbon'], bevel=0.025)
        box((0.06, 0.22, 0.05), (sx * 0.18, -0.31, 0.085), m['dark'], bevel=0.025)
    # передний блок камеры и площадка батареи
    box((0.19, 0.19, 0.13), (0, -0.36, 0.13), m['shell'], bevel=0.05)
    box((0.11, 0.045, 0.08), (0, -0.465, 0.13), m['dark'], bevel=0.035)
    box((0.24, 0.33, 0.035), (0, 0.02, -0.03), m['dark'], bevel=0.03)
    box((0.2, 0.03, 0.018), (0, 0.02, -0.055), m['accent'])
    for sx in (-1, 1):
        box((0.02, 0.38, 0.018), (sx * 0.14, 0.05, 0.135), m['carbon'])
    return join_export('drone_skin_base')


def drone_skin_racing():
    reset(143)
    m = _mats()
    # низкий гоночный корпус 0.36 x 0.88, капот 0.24 x 0.36
    box((0.30, 0.60, 0.055), (0, -0.04, 0.075), m['shell'], bevel=0.05)
    box((0.23, 0.36, 0.085), (0, 0.02, 0.115), m['top'], bevel=0.06)
    box((0.17, 0.22, 0.035), (0, -0.02, 0.172), m['accent'], bevel=0.035)
    ico(1.0, (0, 0.06, 0.17), m['top'], subdiv=1, scale=(0.09, 0.14, 0.045))
    # носовая «морда» и боковые плавники
    box((0.24, 0.16, 0.075), (0, -0.38, 0.075), m['shell'], bevel=0.04)
    box((0.15, 0.05, 0.035), (0, -0.445, 0.085), m['accent'], bevel=0.02)
    for sx in (-1, 1):
        box((0.035, 0.46, 0.05), (sx * 0.195, 0.0, 0.05), m['carbon'], bevel=0.02)
        box((0.05, 0.18, 0.095), (sx * 0.16, 0.26, 0.09), m['accent'] if sx < 0 else m['shell'], bevel=0.025, rot=(0, 0, sx * 0.25))
        box((0.04, 0.14, 0.05), (sx * 0.15, -0.28, 0.09), m['dark'], bevel=0.02)
    box((0.22, 0.22, 0.035), (0, 0.15, 0.005), m['dark'], bevel=0.03)
    cyl(0.012, 0.26, (0.11, 0.31, 0.1), m['dark'], verts=6)
    return join_export('drone_skin_racing')


def drone_skin_hexa():
    reset(144)
    m = _mats()
    # диск r=0.34, верхняя тарелка r=0.25
    cyl(0.355, 0.035, (0, 0, 0.135), m['accent'], verts=20, bevel=0.015)
    cyl(0.32, 0.03, (0, 0, 0.175), m['shell'], verts=20)
    ico(1.0, (0, 0, 0.195), m['top'], subdiv=2, scale=(0.22, 0.22, 0.085))
    cyl(0.085, 0.045, (0, 0.12, 0.27), m['accent'], verts=12, bevel=0.015)
    cyl(0.06, 0.04, (0, -0.09, 0.27), m['accent'], verts=12, bevel=0.015)
    box((0.26, 0.28, 0.045), (0, 0.02, 0.145), m['dark'], bevel=0.04)
    for a in range(0, 360, 60):
        rad = math.radians(a)
        x, y = math.sin(rad) * 0.30, -math.cos(rad) * 0.30
        box((0.11, 0.06, 0.07), (x, y, 0.14), m['shell'] if a % 120 == 0 else m['carbon'], bevel=0.03, rot=(0, 0, -rad))
    for sx in (-1, 1):
        box((0.05, 0.2, 0.09), (sx * 0.23, 0.0, 0.12), m['dark'], bevel=0.03)
    box((0.08, 0.3, 0.055), (0, -0.3, 0.14), m['dark'], bevel=0.03)
    return join_export('drone_skin_hexa')
