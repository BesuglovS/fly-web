"""Третья волна (3B): дома, модуль трибуны и скальные шпили."""
import math
from kit import *


def _house(name, w, d, groundH, upperH, upperFloors, roofH, pal, shop=False, seed=1):
    reset(seed)
    stone = mat('h_stone', pal['stone'], 0.94)
    plinth = mat('h_plinth', '#4d4943', 0.95)
    upper = mat('h_upper', pal['upper'], 0.9)
    trim = mat('h_trim', pal['trim'], 0.85)
    roofm = mat('h_roof', pal['roof'], 0.9)
    timber = mat('h_timber', '#33261c', 0.94)
    glass = mat('h_glass', '#1b2a37', 0.18, 0.12)
    lit = mat('h_lit', '#ffcf7a', 0.3, 0, emit='#ffc36a', emit_strength=1.15)
    door = mat('h_door', '#3a271b', 0.88)
    brick = mat('h_brick', '#6b4c3e', 0.92)
    awning = mat('h_awning', pal.get('awning', '#6e2f2a'), 0.86)
    base = 0.45
    wall_top = base + groundH + upperH * upperFloors
    box((w + 0.18, d + 0.18, base), (0, 0, base / 2), plinth, bevel=0.05)
    box((w, d, groundH), (0, 0, base + groundH / 2), stone, bevel=0.05)
    if upperFloors > 0:
        box((w - 0.08, d - 0.08, upperH * upperFloors), (0, 0, base + groundH + upperH * upperFloors / 2), upper, bevel=0.05)
        for f in range(1, upperFloors):
            box((w + 0.14, d + 0.14, 0.14), (0, 0, base + groundH + f * upperH), trim, bevel=0.03)
    box((w + 0.28, d + 0.28, 0.18), (0, 0, wall_top + 0.02), trim, bevel=0.04)
    prism_gable(w, d, roofH, (0, 0, wall_top + 0.12), upper if upperFloors else stone)
    ang = math.atan2(roofH, w / 2)
    slope = math.hypot(w / 2, roofH) + 0.36
    for sx in (-1, 1):
        box((slope, d + 0.8, 0.2), (sx * w / 4, 0, wall_top + 0.14 + roofH / 2), roofm, bevel=0.05, rot=(0, sx * ang, 0))
    cyl(0.13, d + 0.85, (0, 0, wall_top + 0.16 + roofH), timber, verts=8, rot=(math.pi / 2, 0, 0))
    # окна: рамка + стекло/тёплый свет
    def win(cx, cy, cz, axis, ww=0.95, wh=1.25, is_lit=None, out=None):
        if is_lit is None: is_lit = rnd() < 0.6
        m = lit if is_lit else glass
        if axis in ('front', 'back'):
            s = -1 if axis == 'front' else 1
            box((ww + 0.2, 0.1, wh + 0.2), (cx, cy + s * 0.03, cz), trim, bevel=0.02)
            box((ww, 0.06, wh), (cx, cy + s * 0.085, cz), m)
        else:
            s = -1 if axis == 'left' else 1
            box((0.1, ww + 0.2, wh + 0.2), (cy + s * 0.03, cx, cz), trim, bevel=0.02)
            box((0.06, ww, wh), (cy + s * 0.085, cx, cz), m)
    # верхние этажи
    cols_x = max(2, int(w // 2.45))
    cols_y = max(2, int(d // 2.55))
    for f in range(upperFloors):
        cz = base + groundH + f * upperH + upperH * 0.54
        for i in range(cols_x):
            cx = -w / 2 + (i + 0.5) * (w / cols_x)
            win(cx, -d / 2, cz, 'front', 0.95, 1.25)
            win(cx, d / 2, cz, 'back', 0.9, 1.2)
        for i in range(cols_y):
            cy = -d / 2 + (i + 0.5) * (d / cols_y)
            win(cy, -w / 2, cz, 'left', 0.9, 1.2)
            win(cy, w / 2, cz, 'right', 0.9, 1.2)
        # фахверк по фасаду
        yf = -d / 2 - 0.045
        for x in (-w * 0.42, 0.0, w * 0.42):
            box((0.17, 0.12, upperH), (x, yf, base + groundH + f * upperH + upperH / 2), timber, bevel=0.03)
        for z in (base + groundH + f * upperH + 0.25, base + groundH + (f + 1) * upperH - 0.15):
            box((w - 0.3, 0.12, 0.16), (0, yf, z), timber, bevel=0.03)
        for sx in (-1, 1):
            box((0.14, d - 0.2, 0.16), (sx * (w / 2 - 0.08), 0, base + groundH + (f + 1) * upperH - 0.15), timber, bevel=0.03)
        for sx in (-w * 0.28, w * 0.28):
            box((0.14, 0.11, upperH * 0.9), (sx, yf - 0.01, base + groundH + f * upperH + upperH / 2), timber, bevel=0.03, rot=(0, sx > 0 and 0.55 or -0.55, 0))
    # первый этаж
    cz0 = base + groundH * 0.55
    if shop:
        for sx in (-1, 1):
            box((w * 0.34, 0.1, 2.1), (sx * w * 0.24, -d / 2 - 0.04, 1.85), trim, bevel=0.03)
            box((w * 0.3, 0.07, 1.85), (sx * w * 0.24, -d / 2 - 0.1, 1.85), lit)
            for k in (-0.12, 0.0, 0.12):
                box((0.07, 0.08, 1.85), (sx * w * 0.24 + k * w, -d / 2 - 0.14, 1.85), timber)
        box((w * 0.86, 0.14, 0.2), (0, -d / 2 - 0.52, 3.08), awning, bevel=0.04, rot=(0.2, 0, 0))
        for k in range(5):
            box((w * 0.86 / 10, 0.16, 0.2), (-w * 0.34 + k * w * 0.17, -d / 2 - 0.55, 3.08), trim, rot=(0.2, 0, 0))
        box((1.05, 0.14, 2.25), (0, -d / 2 - 0.08, 1.2), timber, bevel=0.04)
        box((0.82, 0.1, 2.0), (0, -d / 2 - 0.17, 1.15), door, bevel=0.03)
    else:
        for x in (-w * 0.26, w * 0.26):
            win(x, -d / 2, cz0, 'front', 1.0, 1.3)
        box((1.25, 0.15, 2.2), (0, -d / 2 - 0.07, 1.3), timber, bevel=0.04)
        box((0.98, 0.1, 1.95), (0, -d / 2 - 0.17, 1.25), door, bevel=0.03)
        box((1.8, 0.85, 0.14), (0, -d / 2 - 0.42, 2.65), roofm, bevel=0.04, rot=(0.16, 0, 0))
    for x in (-w * 0.25, w * 0.25):
        win(x, d / 2, cz0, 'back', 0.9, 1.2)
    for sy in (-d * 0.2, d * 0.2):
        win(sy, -w / 2, cz0, 'left', 0.9, 1.2)
        win(sy, w / 2, cz0, 'right', 0.9, 1.2)
    # труба и балкон
    cx_ch, cy_ch = w * 0.24, d * 0.2
    box((0.68, 0.68, 2.0), (cx_ch, cy_ch, wall_top + roofH * 0.72 + 0.3), brick, bevel=0.05)
    box((0.82, 0.82, 0.16), (cx_ch, cy_ch, wall_top + roofH * 0.72 + 1.35), trim, bevel=0.03)
    if upperFloors > 0:
        by = d / 2 + 0.62
        bz = base + groundH + 0.38
        box((w * 0.7, 1.25, 0.16), (0, by, bz), timber, bevel=0.05)
        box((w * 0.7, 0.08, 0.08), (0, by + 0.58, bz + 0.92), trim, bevel=0.02)
        for i in range(8):
            box((0.08, 0.08, 0.9), (-w * 0.33 + i * w * 0.66 / 7, by + 0.58, bz + 0.5), trim, bevel=0.02)
    return join_export(name)


def house_fachwerk_a():
    return _house('house_fachwerk_a', 8.0, 8.0, 2.8, 2.7, 1, 3.0,
                  dict(stone='#7a746a', upper='#c9bca6', trim='#e6dcc8', roof='#3a342e'), False, 91)


def house_fachwerk_b():
    return _house('house_fachwerk_b', 9.0, 8.0, 2.7, 2.9, 1, 3.2,
                  dict(stone='#6f6a62', upper='#d1c3aa', trim='#efe4cf', roof='#46362d', awning='#7a2f2a'), False, 92)


def house_stone():
    return _house('house_stone', 8.0, 9.0, 3.0, 3.0, 3, 2.8,
                  dict(stone='#6b6258', upper='#8a7d6c', trim='#c7b9a5', roof='#352f2a', awning='#7a2f2a'), True, 93)


def stadium_stand_module():
    reset(94)
    conc = mat('ss_conc', '#8b929c', 0.9)
    conc_d = mat('ss_conc_dark', '#6f7780', 0.92)
    seatA = mat('ss_seat_a', '#2f6fb5', 0.85)
    seatB = mat('ss_seat_b', '#24517f', 0.85)
    rail = mat('ss_rail', '#2a333d', 0.5, 0.5)
    step = mat('ss_step', '#d7a23c', 0.75)
    T, dep, rise, baseY, L = 5, 2.4, 1.1, 0.6, 12.0
    # передняя стенка
    box((L, 0.95, 0.35), (0, 0, 0.475), conc_d, bevel=0.05)
    for i in range(T):
        box((L, rise, dep), (0, i * dep + dep / 2, baseY + i * rise + rise / 2), conc, bevel=0.05)
        # сиденья: 16 мест на ряд
        for k in range(16):
            x = -L / 2 + 0.55 + k * (L - 1.1) / 15
            box((0.56, 0.12, dep * 0.66), (x, baseY + (i + 1) * rise + 0.06, i * dep + dep * 0.48), seatA if i % 2 else seatB)
            box((0.56, 0.46, 0.1), (x, baseY + (i + 1) * rise + 0.30, i * dep + dep * 0.82), seatA if i % 2 else seatB)
        # жёлтая кромка ступени
        box((L - 0.2, 0.06, 0.16), (0, baseY + i * rise + rise - 0.03, i * dep + 0.1), step)
    # задняя стена
    backH = T * rise + 1.4
    box((L, backH, 0.5), (0, T * dep + 0.25, baseY + backH / 2), conc_d, bevel=0.06)
    # ограждения по бокам модуля и вдоль задней стены
    for sx in (-1, 1):
        x = sx * (L / 2 - 0.12)
        for i in range(T + 1):
            z = i * dep + 0.12
            top = baseY + (i + 1) * rise + 0.95
            box((0.1, 1.0, 0.1), (x, top - 0.5, z), rail)
        for i in range(T):
            z = i * dep + dep / 2
            top = baseY + (i + 1) * rise + 1.25
            box((0.09, 0.09, dep + 0.25), (x, top + 0.1, z), rail)
        box((0.1, 0.1, 6.9), (x, baseY + backH * 0.5 + 0.55, T * dep + 0.25), rail)
    box((L, 0.1, 0.1), (0, baseY + backH + 0.55, T * dep + 0.25), rail)
    # проход по центру: светлая полоса на ступенях
    for i in range(T):
        box((1.2, rise + 0.015, 0.28), (0, baseY + i * rise + rise / 2 + 0.01, i * dep + dep - 0.1), conc_d)
    return join_export('stadium_stand_module')


def _spire(name, blobs, color, seed):
    reset(seed)
    rock = mat('rk_rock', color, 0.95)
    for (x, y, z, sx, sy, sz, jit) in blobs:
        ico(1.0, (x, y, z), rock, subdiv=2, scale=(sx, sy, sz), smooth=False, jitter=jit)
    return join_export(name)


def rock_spire_a():
    return _spire('rock_spire_a', [
        (0.0, 0.0, 2.0, 1.0, 0.9, 2.2, 0.3), (0.15, -0.08, 4.6, 0.68, 0.62, 1.7, 0.3),
        (-0.1, 0.06, 6.5, 0.36, 0.34, 0.95, 0.25)], '#766a5a', 95)


def rock_spire_b():
    return _spire('rock_spire_b', [
        (0.0, 0.1, 1.9, 1.05, 0.95, 2.1, 0.32), (-0.5, -0.15, 4.2, 0.62, 0.56, 1.5, 0.3),
        (0.45, 0.2, 3.6, 0.55, 0.5, 1.25, 0.3), (0.2, -0.1, 6.0, 0.34, 0.32, 0.85, 0.25)], '#716656', 96)


def rock_spire_c():
    return _spire('rock_spire_c', [
        (0.0, 0.0, 1.6, 1.3, 1.15, 1.8, 0.34), (0.55, 0.3, 3.4, 0.72, 0.68, 1.25, 0.3),
        (-0.4, -0.25, 3.8, 0.62, 0.58, 1.15, 0.3), (0.1, 0.0, 5.1, 0.38, 0.36, 0.85, 0.25)], '#7d705e', 97)
