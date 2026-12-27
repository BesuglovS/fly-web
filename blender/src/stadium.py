"""Стадионные ассеты пилота: стартовая ферма, мачта прожекторов, корпус табло."""
import math
from kit import *


def stadium_gantry():
    reset(41)
    steel = mat('gantry_steel', '#2e3743', 0.42, 0.7)
    dark = mat('gantry_dark', '#1c222b', 0.5, 0.55)
    accent = mat('gantry_accent', '#e0a92e', 0.5, 0.3)
    light = mat('gantry_light', '#ffe8b0', 0.3, 0.0, emit='#ffe2a0', emit_strength=2.0)
    W, H = 10.4, 6.4
    # Опоры-фермы
    for sx in (-1, 1):
        px = sx * W / 2
        box((0.85, 0.85, 0.18), (px, 0, 0.09), dark, bevel=0.04)
        for ox in (-0.17, 0.17):
            for oy in (-0.17, 0.17):
                box((0.075, 0.075, H), (px + ox, oy, H / 2), steel, bevel=0.015)
        n = 6
        for i in range(n + 1):
            z = i * H / n
            for oy in (-0.17, 0.17):
                box((0.36, 0.055, 0.055), (px, oy, z), dark)
            for ox in (-0.17, 0.17):
                box((0.055, 0.36, 0.055), (px + ox, 0, z), dark)
        for i in range(n):
            z0, z1 = i * H / n, (i + 1) * H / n
            zc = (z0 + z1) / 2
            slope = math.atan2(z1 - z0, 0.34)
            ln = math.hypot(0.34, z1 - z0)
            for oy in (-0.17, 0.17):
                sign = 1 if i % 2 == 0 else -1
                box((ln, 0.045, 0.045), (px, oy, zc), accent if i in (1, 4) else dark,
                    rot=(0, sign * slope, 0))
        box((0.72, 0.72, 0.12), (px, 0, 4.9), accent, bevel=0.025)
        box((0.5, 0.5, 0.1), (px, 0, 5.15), light)
    # Верхняя ферма
    for oy in (-0.2, 0.2):
        for oz in (-0.22, 0.22):
            box((W + 0.5, 0.075, 0.075), (0, oy, H + oz), steel, bevel=0.015)
    n = 8
    for i in range(n + 1):
        x = -W / 2 + i * W / n
        for oy in (-0.2, 0.2):
            box((0.06, 0.055, 0.48), (x, oy, H), dark)
        for oz in (-0.22, 0.22):
            box((0.06, 0.44, 0.055), (x, 0, H + oz), dark)
    for i in range(n):
        x0, x1 = -W / 2 + i * W / n, -W / 2 + (i + 1) * W / n
        xc = (x0 + x1) / 2
        ln = math.hypot(x1 - x0, 0.44)
        ang = math.atan2(0.44, x1 - x0) * (1 if i % 2 == 0 else -1)
        for oy in (-0.2, 0.2):
            box((ln, 0.05, 0.05), (xc, oy, H), accent if i % 3 == 1 else dark, rot=(0, 0, ang))
        for oz in (-0.22, 0.22):
            box((ln, 0.05, 0.05), (xc, 0, H + oz), dark, rot=(0, ang, 0))
    # Угловые косынки и прожекторы подсветки
    for sx in (-1, 1):
        box((0.85, 0.12, 0.85), (sx * (W / 2 - 0.35), -0.26, H - 0.3), accent, bevel=0.04,
            rot=(0, sx * 0.78, 0))
        for ox in (-0.25, 0.0, 0.25):
            box((0.16, 0.18, 0.24), (sx * (W / 2 - 1.1) + ox, -0.34, H - 0.02), dark, bevel=0.03)
            box((0.11, 0.04, 0.16), (sx * (W / 2 - 1.1) + ox, -0.45, H - 0.04), light)
    # Шахматные флажки на стойках
    for sx in (-1, 1):
        box((0.045, 0.045, 1.1), (sx * (W / 2 - 0.8), 0.3, H + 0.52), dark)
        box((0.62, 0.04, 0.42), (sx * (W / 2 - 0.8) + sx * 0.33, 0.3, H + 0.74), mat('flag_check', '#f2c94c', 0.8))
        box((0.22, 0.045, 0.42), (sx * (W / 2 - 0.8) + sx * 0.55, 0.3, H + 0.74), dark)
    return join_export('stadium_gantry')


def stadium_floodlight():
    reset(42)
    steel = mat('tower_steel', '#39424e', 0.45, 0.65)
    dark = mat('tower_dark', '#20262e', 0.5, 0.5)
    conc = mat('tower_base', '#858a90', 0.92)
    accent = mat('tower_accent', '#e0a92e', 0.5, 0.3)
    lens = mat('tower_lens', '#fff4cf', 0.25, 0.0, emit='#fff0c0', emit_strength=4.0)
    H = 17.0
    box((1.25, 1.25, 0.45), (0, 0, 0.225), conc, bevel=0.06)
    box((0.95, 0.95, 0.25), (0, 0, 0.55), dark, bevel=0.04)
    # Четыре наклонные опоры и раскосы
    for sx in (-1, 1):
        for sy in (-1, 1):
            lean = 0.16
            box((0.085, 0.085, H), (sx * (0.34 - lean / 2), sy * (0.34 - lean / 2), H / 2 + 0.3), steel,
                bevel=0.018, rot=(-sy * lean, sx * lean, 0))
    n = 8
    for i in range(n + 1):
        z = 0.9 + i * (H - 1.3) / n
        half = 0.34 - 0.16 * (z / H)
        for s in (-1, 1):
            box((2 * half, 0.05, 0.05), (0, s * half, z), dark)
            box((0.05, 2 * half, 0.05), (s * half, 0, z), dark)
    for i in range(n):
        z0, z1 = 0.9 + i * (H - 1.3) / n, 0.9 + (i + 1) * (H - 1.3) / n
        zc = (z0 + z1) / 2
        hw = 0.26
        ln = math.hypot(2 * hw, z1 - z0)
        ang = math.atan2(2 * hw, z1 - z0) * (1 if i % 2 == 0 else -1)
        for s in (-1, 1):
            box((ln, 0.04, 0.04), (0, s * hw, zc), accent if i in (2, 5) else steel, rot=(0, ang, 0))
            box((0.04, ln, 0.04), (s * hw, 0, zc), accent if i in (2, 5) else steel, rot=(ang, 0, 0))
    box((0.9, 0.9, 0.2), (0, 0, H + 0.02), dark, bevel=0.04)
    # Кронштейн и рама прожекторов (лицом в glTF +Z = Blender -Y)
    box((4.9, 0.8, 0.3), (0, 0, H + 0.45), dark, bevel=0.05)
    box((5.0, 0.16, 2.25), (0, 0.34, H + 1.45), steel, bevel=0.045)
    for sx in (-1, 1):
        box((0.14, 0.95, 0.18), (sx * 2.05, 0.05, H + 0.62), steel, bevel=0.03)
    for i, x in enumerate((-1.72, -0.58, 0.58, 1.72)):
        box((0.96, 0.36, 1.55), (x, -0.10, H + 1.45), dark, bevel=0.055)
        box((0.74, 0.05, 1.22), (x, -0.30, H + 1.42), lens, bevel=0.025)
        box((0.86, 0.34, 0.08), (x, -0.36, H + 2.25), accent, bevel=0.025, rot=(-0.22, 0, 0))
        box((0.08, 0.08, 0.45), (x, 0.08, H + 0.72), steel)
    return join_export('stadium_floodlight')


def stadium_scoreboard():
    reset(43)
    steel = mat('score_steel', '#28313c', 0.42, 0.65)
    dark = mat('score_dark', '#171d25', 0.52, 0.45)
    trim = mat('score_trim', '#d6a23c', 0.45, 0.4)
    cyan = mat('score_cyan', '#4fd6ff', 0.3, 0.0, emit='#35c8ff', emit_strength=2.6)
    white = mat('score_white', '#f0ede2', 0.5, 0.0, emit='#fff6dc', emit_strength=1.4)
    W, H, D = 18.2, 10.7, 0.85
    # Задняя панель и рама вокруг экрана (экран рисует приложение в плоскости z=+0.42)
    box((W - 0.2, 0.32, H - 0.2), (0, 0.4, 0), dark, bevel=0.04)
    box((W, 0.82, 0.72), (0, -0.1, H / 2 - 0.36), steel, bevel=0.05)
    box((W, 0.82, 0.72), (0, -0.1, -H / 2 + 0.36), steel, bevel=0.05)
    box((0.72, 0.82, H), (W / 2 - 0.36, -0.1, 0), steel, bevel=0.05)
    box((0.72, 0.82, H), (-W / 2 + 0.36, -0.1, 0), steel, bevel=0.05)
    box((W + 0.24, 0.3, 0.16), (0, -0.36, H / 2 - 0.08), trim, bevel=0.035)
    box((W + 0.24, 0.3, 0.16), (0, -0.36, -H / 2 + 0.08), trim, bevel=0.035)
    for sx in (-1, 1):
        box((0.16, 0.3, H + 0.1), (sx * (W / 2 - 0.06), -0.36, 0), trim, bevel=0.035)
        box((0.55, 0.7, 1.3), (sx * (W / 2 - 0.8), 0.55, -H / 2 - 0.4), dark, bevel=0.05)
    # Светящиеся акценты и «козырьки» по бокам
    for x in (-W / 2 + 0.95, W / 2 - 0.95):
        for z in (-3.2, -1.1, 1.1, 3.2):
            box((0.12, 0.06, 1.35), (x, -0.54, z), cyan, bevel=0.025)
    box((W - 1.8, 0.18, 0.16), (0, -0.5, H / 2 + 0.12), cyan, bevel=0.03)
    # Верхняя ферма с прожекторами и антенной
    for x in (-6.2, -2.1, 2.1, 6.2):
        box((0.09, 0.09, 1.5), (x, 0.5, H / 2 + 0.9), steel)
        box((0.08, 0.38, 0.08), (x, 0.15, H / 2 + 1.58), steel)
        box((0.58, 0.22, 0.34), (x, -0.05, H / 2 + 1.52), dark, bevel=0.04)
        box((0.44, 0.04, 0.22), (x, -0.17, H / 2 + 1.51), white)
    box((W - 1.4, 0.1, 0.1), (0, 0.5, H / 2 + 1.45), trim, bevel=0.03)
    cyl(0.06, 2.4, (W / 2 - 3.4, 0.55, H / 2 + 1.3), steel, verts=8)
    box((0.75, 0.06, 0.06), (W / 2 - 3.4, 0.55, H / 2 + 2.1), trim)
    box((0.5, 0.06, 0.06), (W / 2 - 3.4, 0.55, H / 2 + 1.85), trim)
    # Задние рёбра жёсткости
    for x in (-6.0, -2.0, 2.0, 6.0):
        box((0.22, 0.3, H - 1.2), (x, 0.82, 0), dark, bevel=0.04)
    box((W - 1.5, 0.16, 0.22), (0, 0.86, H / 2 - 1.4), steel, bevel=0.03)
    box((W - 1.5, 0.16, 0.22), (0, 0.86, -H / 2 + 1.4), steel, bevel=0.03)
    return join_export('stadium_scoreboard')
