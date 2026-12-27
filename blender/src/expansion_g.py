"""Третья волна (3D): упрощённые модели дронов для соперников и сетевых бортов."""
import math
from kit import *


def _rival(name, body_c, accent_c, arms, prop_r, gimbal=True, led_c=None, seed=1):
    reset(seed)
    shell = mat('dr_shell', body_c, 0.45, 0.35)
    dark = mat('dr_dark', '#15191e', 0.55, 0.35)
    accent = mat('dr_accent', accent_c, 0.4, 0.25)
    # только 3 материала на модель: меньше draw calls и компиляции шейдеров
    glass = accent
    prop = dark
    metal = shell
    led = accent
    red = accent
    white = accent
    # корпус: нос — glTF +Z = Blender −Y
    box((0.42, 0.62, 0.16), (0, 0, 0.03), shell, bevel=0.07)
    box((0.32, 0.42, 0.09), (0, 0.02, 0.14), dark, bevel=0.06)
    box((0.24, 0.28, 0.06), (0, 0.06, 0.205), accent, bevel=0.04)
    box((0.36, 0.5, 0.025), (0, 0, -0.065), dark, bevel=0.03)
    if gimbal:
        box((0.18, 0.16, 0.16), (0, -0.31, -0.05), dark, bevel=0.06)
        cyl(0.065, 0.12, (0, -0.42, -0.06), glass, verts=12, rot=(math.pi / 2, 0, 0))
        cyl(0.05, 0.14, (0, -0.43, -0.06), metal, verts=10, rot=(math.pi / 2, 0, 0))
    # лучи и моторы
    arm_len = 0.58 if arms == 4 else 0.64
    for i in range(arms):
        a = (i + 0.5) * (math.pi * 2 / arms)
        mx, my = math.sin(a) * arm_len, -math.cos(a) * arm_len
        ang = math.atan2(my, mx)
        box((arm_len, 0.075, 0.045), (mx / 2, my / 2, 0.05), dark, bevel=0.025, rot=(0, 0, ang))
        box((arm_len * 0.55, 0.085, 0.055), (mx * 0.38, my * 0.38, 0.05), accent if i % 2 == 0 else dark, bevel=0.02, rot=(0, 0, ang))
        cyl(0.06, 0.11, (mx, my, 0.1), metal, verts=10)
        cyl(0.045, 0.14, (mx, my, 0.16), dark, verts=8)
        cyl(prop_r, 0.016, (mx, my, 0.2), prop, verts=16)
        cyl(prop_r * 0.34, 0.02, (mx, my, 0.21), accent, verts=10)
        # светодиоды на передних/задних лучах
        is_front = my < 0
        box((0.09, 0.06, 0.04), (mx * 0.78, my * 0.78, 0.09), red if is_front else white, bevel=0.015)
        box((0.06, 0.06, 0.03), (mx, my, 0.04), led if i % 2 == 0 else dark, bevel=0.015)
    # посадочные ножки
    for sx in (-1, 1):
        box((0.035, 0.34, 0.035), (sx * 0.16, 0, -0.105), dark, bevel=0.015)
        box((0.05, 0.44, 0.035), (sx * 0.16, 0, -0.15), metal, bevel=0.015)
    # антенна
    cyl(0.012, 0.22, (0.13, 0.24, 0.16), dark, verts=6)
    cyl(0.022, 0.06, (0.13, 0.24, 0.29), accent, verts=6)
    return join_export(name)


def drone_rival_mini():
    return _rival('drone_rival_mini', '#2c3138', '#4a9eff', 4, 0.31, True, '#4a9eff', 111)


def drone_rival_base():
    return _rival('drone_rival_base', '#252d38', '#39d353', 4, 0.34, True, '#39d353', 112)


def drone_rival_racing():
    return _rival('drone_rival_racing', '#1a1e26', '#00d4ff', 4, 0.27, False, '#00d4ff', 113)


def drone_rival_hexa():
    return _rival('drone_rival_hexa', '#394855', '#c9a24a', 6, 0.29, True, '#c9a24a', 114)
