"""Третья волна: рама ворот, стартовые арки и компактная застройка."""
import math
from kit import *
import city as C


def race_gate():
    reset(81)
    m = mat('gate_paint', '#d89a2b', 0.42, 0.35)
    t, r = 0.28, 3.0
    span = r * 2 + t * 2
    d = 0.32
    for sx in (-1, 1):
        box((t, d, span), (sx * (r + t / 2), 0, 0), m, bevel=0.035)
        box((0.10, d + 0.06, span - 0.5), (sx * (r + t + 0.03), 0, 0), m, bevel=0.02)
    for sz in (-1, 1):
        box((span, d, t), (0, 0, sz * (r + t / 2)), m, bevel=0.035)
        box((span - 0.5, d + 0.06, 0.10), (0, 0, sz * (r + t + 0.03)), m, bevel=0.02)
    # усиливающие косынки и накладки в углах
    for sx in (-1, 1):
        for sz in (-1, 1):
            box((0.62, d + 0.025, 0.62), (sx * 2.78, 0, sz * 2.78), m, bevel=0.025, rot=(0, sx * sz * math.pi / 4, 0))
            box((0.44, d + 0.05, 0.16), (sx * 2.55, 0, sz * 3.05), m, bevel=0.02)
            box((0.16, d + 0.05, 0.44), (sx * 3.05, 0, sz * 2.55), m, bevel=0.02)
    # нижние опорные пятки и стяжки
    for sx in (-1, 1):
        box((0.65, 0.55, 0.12), (sx * (r + t / 2), 0, -(r + t + 0.06)), m, bevel=0.03)
        box((0.10, d + 0.04, 0.55), (sx * (r + t / 2), 0, -(r + 0.55)), m, bevel=0.02)
    # рёбра жёсткости по центру перекладин
    for sz in (-1, 1):
        for x in (-1.6, 0, 1.6):
            box((0.16, d + 0.055, 0.24), (x, 0, sz * (r + t / 2)), m, bevel=0.02)
    return join_export('race_gate')


def start_arch_loop():
    reset(82)
    steel = mat('sa_loop_steel', '#37414d', 0.45, 0.55)
    accent = mat('sa_loop_accent', '#e0a92e', 0.5, 0.3)
    dark = mat('sa_loop_dark', '#202730', 0.5, 0.45)
    light = mat('sa_loop_light', '#ffe8b0', 0.3, 0, emit='#ffe2a0', emit_strength=2.4)
    flash = mat('sa_loop_flag', '#e8b53a', 0.75)
    AH, AW = 5.5, 7.6
    for sx in (-1, 1):
        x = sx * AW / 2
        box((0.78, 0.78, 0.2), (x, 0, 0.1), dark, bevel=0.05)
        box((0.42, 0.42, AH), (x, 0, AH / 2), steel, bevel=0.05)
        for z in (1.2, 2.8, 4.3):
            box((0.52, 0.52, 0.14), (x, 0, z), accent, bevel=0.035)
        box((0.14, 0.14, 2.0), (x - sx * 0.36, 0, 4.3), dark, bevel=0.03, rot=(0, sx * 0.55, 0))
        box((0.2, 0.5, 2.4), (x - sx * 0.28, -0.18, 2.4), accent, bevel=0.035)
        box((0.09, 0.08, 2.0), (x - sx * 0.28, -0.44, 2.4), light, bevel=0.02)
        box((0.42, 0.06, 0.18), (x - sx * 0.28, -0.45, 3.5), dark)
    # верхняя ферма
    for z in (AH - 0.22, AH + 0.22):
        box((AW + 0.7, 0.14, 0.1), (0, 0.17, z), steel, bevel=0.025)
        box((AW + 0.7, 0.14, 0.1), (0, -0.17, z), steel, bevel=0.025)
    box((AW + 0.9, 0.62, 0.16), (0, 0, AH + 0.34), accent, bevel=0.04)
    for i in range(9):
        x = -AW / 2 + i * AW / 8
        box((0.09, 0.08, 0.46), (x, 0, AH), dark)
        box((0.09, 0.48, 0.08), (x, 0, AH - 0.22) if i % 2 else (x, 0, AH + 0.22), dark)
    for i in range(8):
        x = -AW / 2 + (i + 0.5) * AW / 8
        ang = (0.62 / 0.95) * (1 if i % 2 else -1)
        box((1.15, 0.065, 0.065), (x, 0.17, AH), accent if i % 3 == 1 else dark, bevel=0.02, rot=(0, 0, math.atan(0.42 / 1.0) * (1 if i % 2 else -1)))
    for sx in (-1, 1):
        box((0.65, 0.56, 0.65), (sx * (AW / 2 - 0.28), 0, AH), accent, bevel=0.06, rot=(0, sx * math.pi / 4, 0))
        box((0.34, 0.34, 0.22), (sx * (AW / 2 - 1.4), -0.42, AH + 0.02), dark, bevel=0.04)
        box((0.26, 0.06, 0.14), (sx * (AW / 2 - 1.4), -0.59, AH), light, bevel=0.02)
        box((0.05, 0.05, 1.25), (sx * (AW / 2 - 0.5), 0.32, AH + 0.48), dark)
        box((0.62, 0.05, 0.42), (sx * (AW / 2 - 0.5) + sx * 0.33, 0.32, AH + 0.72), flash, bevel=0.02)
        box((0.22, 0.06, 0.42), (sx * (AW / 2 - 0.5) + sx * 0.55, 0.32, AH + 0.72), accent, bevel=0.02)
    return join_export('start_arch_loop')


def _sport_arch(name, base_y, theme):
    reset(83 if theme == 'metal' else 84)
    H = base_y + 5.4
    W = 15.2
    beam_y = base_y + 4.4
    if theme == 'metal':
        post = mat('sa_metal', '#3a4653', 0.45, 0.55)
        trim = mat('sa_metal_trim', '#2678b8', 0.42, 0.35)
        glow = mat('sa_metal_glow', '#63d4ff', 0.35, 0, emit='#2fa7d8', emit_strength=2.2)
        dark = mat('sa_metal_dark', '#1c232b', 0.55, 0.4)
        white = mat('sa_metal_white', '#e8f2fa', 0.4, 0.25)
        for sx in (-1, 1):
            x = sx * W / 2
            box((1.1, 1.1, 0.3), (x, 0, 0.15), dark, bevel=0.07)
            box((0.55, 0.55, H), (x, 0, H / 2), post, bevel=0.06)
            for z in (2.0, 4.6, 4.4 + base_y - 1.3, base_y + 2.0):
                if z < H - 0.4:
                    box((0.72, 0.72, 0.2), (x, 0, z), trim, bevel=0.045)
            box((0.14, 0.12, H * 0.55), (x - sx * 0.43, -0.2, H * 0.55), glow, bevel=0.03)
            box((0.2, 0.5, 2.6), (x - sx * 0.3, -0.18, base_y + 1.9), trim, bevel=0.04)
            box((0.14, 0.14, 2.8), (x - sx * 0.36, 0, base_y + 2.4), dark, bevel=0.04, rot=(0, sx * 0.42, 0))
        box((W + 0.9, 0.95, 0.75), (0, 0, beam_y), post, bevel=0.08)
        box((W + 1.3, 1.05, 0.16), (0, 0, beam_y + 0.44), trim, bevel=0.04)
        box((W + 1.3, 1.05, 0.16), (0, 0, beam_y - 0.44), trim, bevel=0.04)
        for i in range(11):
            x = -W / 2 + i * W / 10
            box((0.18, 0.78, 0.78), (x, 0, beam_y), dark, bevel=0.04)
            box((0.26, 0.62, 0.22), (x, -0.5, beam_y), glow, bevel=0.04)
        # боковые пилоны над балкой
        for sx in (-1, 1):
            box((1.5, 0.9, 1.3), (sx * (W / 2 - 1.0), 0, beam_y + 0.95), trim, bevel=0.08)
            box((1.2, 0.1, 0.65), (sx * (W / 2 - 1.0), -0.48, beam_y + 0.95), glow, bevel=0.04)
            box((0.16, 0.16, 0.7), (sx * (W / 2 - 1.0), 0, beam_y + 1.9), dark, bevel=0.04)
            box((0.6, 0.6, 0.2), (sx * (W / 2 - 1.0), 0, beam_y + 2.3), white, bevel=0.05)
            box((2.2, 0.25, 0.25), (sx * (W / 2 - 2.2), -0.3, beam_y + 1.25), trim, bevel=0.05, rot=(0, sx * 0.5, 0))
    else:
        post = mat('sa_wood', '#5a4632', 0.92)
        trim = mat('sa_wood_trim', '#3a2d20', 0.92)
        accent = mat('sa_wood_accent', '#8a6a43', 0.88)
        glow = mat('sa_wood_lantern', '#ffb45a', 0.35, 0, emit='#ff9a3c', emit_strength=2.2)
        metal = mat('sa_wood_metal', '#2d3033', 0.5, 0.5)
        for sx in (-1, 1):
            x = sx * W / 2
            box((1.1, 1.1, 0.35), (x, 0, 0.175), trim, bevel=0.06)
            box((0.65, 0.65, H), (x, 0, H / 2), post, bevel=0.07)
            for z in (1.8, base_y + 1.2, base_y + 3.6):
                if z < H - 0.5:
                    box((0.82, 0.82, 0.2), (x, 0, z), metal, bevel=0.04)
            box((0.2, 0.2, 3.0), (x - sx * 0.5, 0, base_y + 2.0), trim, bevel=0.05, rot=(0, sx * 0.62, 0))
            box((0.22, 0.7, 2.8), (x - sx * 0.32, -0.22, base_y + 1.8), accent, bevel=0.05)
            box((0.42, 0.42, 0.55), (x - sx * 0.95, -0.55, base_y + 2.0), metal, bevel=0.06)
            box((0.28, 0.06, 0.4), (x - sx * 0.95, -0.78, base_y + 2.0), glow, bevel=0.03)
        box((W + 1.4, 1.1, 0.8), (0, 0, beam_y), post, bevel=0.09)
        box((W + 1.7, 1.25, 0.2), (0, 0, beam_y + 0.5), trim, bevel=0.05)
        box((W + 1.7, 1.25, 0.2), (0, 0, beam_y - 0.5), trim, bevel=0.05)
        for i in range(9):
            x = -W / 2 + 1.0 + i * (W - 2.0) / 8
            box((0.24, 0.86, 0.9), (x, 0, beam_y), trim, bevel=0.05)
        for sx in (-1, 1):
            for k in (-0.8, 0.8):
                box((0.34, 0.34, 0.6), (sx * (W / 2 - 0.8) + k, -0.52, beam_y - 0.9), metal, bevel=0.06)
                box((0.22, 0.06, 0.42), (sx * (W / 2 - 0.8) + k, -0.72, beam_y - 0.9), glow, bevel=0.03)
            box((0.14, 0.14, 1.6), (sx * (W / 2 - 0.8), 0.36, beam_y + 1.4), trim, bevel=0.04)
            box((1.4, 0.12, 0.5), (sx * (W / 2 - 0.8), 0.36, beam_y + 2.15), accent, bevel=0.05)
    return join_export(name)


def start_arch_sport_city17():
    return _sport_arch('start_arch_sport_city17', 7.0, 'metal')


def start_arch_sport_ravenholm():
    return _sport_arch('start_arch_sport_ravenholm', 6.0, 'wood')


def gable_town(name, w, d, floors, wall_c, trim_c, roof_c, seed):
    reset(seed)
    wall = mat('cg_wall', wall_c, 0.92)
    plinth = mat('cg_plinth', '#3d3934', 0.95)
    trim = mat('cg_trim', trim_c, 0.86)
    roof = mat('cg_roof', roof_c, 0.9)
    timber = mat('cg_timber', '#2b241e', 0.94)
    glass = mat('cg_glass', '#1a2a3a', 0.18, 0.1)
    lit = mat('cg_lit', '#ffcf7a', 0.3, 0, emit='#ffc36a', emit_strength=0.9)
    brick = mat('cg_brick', '#6c5044', 0.92)
    base = 0.6
    wall_h = floors * 3.2
    roof_h = 3.2
    box((w + 0.16, d + 0.16, base), (0, 0, base / 2), plinth, bevel=0.05)
    box((w, d, wall_h), (0, 0, base + wall_h / 2), wall, bevel=0.05)
    for f in range(1, floors):
        box((w + 0.22, d + 0.22, 0.13), (0, 0, base + f * 3.2), trim, bevel=0.025)
    box((w + 0.34, d + 0.34, 0.2), (0, 0, base + wall_h + 0.02), trim, bevel=0.04)
    prism_gable(w, d, roof_h, (0, 0, base + wall_h + 0.1), wall)
    ang = math.atan2(roof_h, w / 2)
    slope = math.hypot(w / 2, roof_h) + 0.36
    for sx in (-1, 1):
        box((slope, d + 0.8, 0.2), (sx * w / 4, 0, base + wall_h + 0.12 + roof_h / 2), roof, bevel=0.05, rot=(0, sx * ang, 0))
    cyl(0.13, d + 0.85, (0, 0, base + wall_h + 0.14 + roof_h), timber, verts=8, rot=(math.pi / 2, 0, 0))
    # фахверк и окна
    cols_x = max(2, int(w // 2.3))
    cols_y = max(2, int(d // 2.3))
    ww, wh = 1.05, 1.4
    for f in range(floors):
        cz = base + f * 3.2 + 1.72
        for i in range(cols_x):
            cx = -w / 2 + (i + 0.5) * (w / cols_x)
            for side in ('front', 'back'):
                y = -(d / 2 + 0.02) if side == 'front' else (d / 2 + 0.02)
                box((ww + 0.22, 0.12, wh + 0.22), (cx, y, cz), trim, bevel=0.025)
                box((ww, 0.06, wh), (cx, y + (-0.075 if side == 'front' else 0.075), cz),
                    lit if rnd() < 0.28 else glass)
        for i in range(cols_y):
            cy = -d / 2 + (i + 0.5) * (d / cols_y)
            for sx in (-1, 1):
                x = sx * (w / 2 + 0.02)
                box((0.12, ww + 0.22, wh + 0.22), (x, cy, cz), trim, bevel=0.025)
                box((0.06, ww, wh), (x + sx * 0.075, cy, cz), lit if rnd() < 0.28 else glass)
    for sx in (-1, 1):
        box((0.18, d + 0.06, wall_h), (sx * (w / 2 - 0.02), 0, base + wall_h / 2), timber, bevel=0.04)
    box((w + 0.06, 0.16, wall_h), (0, -d / 2 - 0.02, base + wall_h / 2), timber, bevel=0.04)
    box((1.2, 0.2, 2.3), (0, -d / 2 - 0.08, 1.35), timber, bevel=0.04)
    box((0.95, 0.1, 2.05), (0, -d / 2 - 0.2, 1.3), mat('cg_door', '#4a3222', 0.85), bevel=0.03)
    box((0.7, 0.7, 1.9), (w * 0.25, 0.9, base + wall_h + roof_h * 0.75 + 0.2), brick, bevel=0.05)
    return join_export(name)


def compact_city_gable_a():
    return gable_town('compact_city_gable_a', 8.0, 8.0, 3, '#5a5148', '#8a7c6b', '#2e2b28', 85)


def compact_city_gable_b():
    return gable_town('compact_city_gable_b', 9.0, 8.0, 4, '#62564b', '#958675', '#33302c', 86)


def compact_airport_hub():
    C.building('compact_airport_hub', 9.0, 9.0, 7,
               dict(wall='#6f8496', plinth='#3f4a54', trim='#c9d5de', roof='#2c343c', frame='#1f2a33', accent='#3b9dff'),
               'glass', 0.2, 72)


def compact_night_tower():
    C.building('compact_night_tower', 8.0, 8.0, 10,
               dict(wall='#3e4752', plinth='#242b33', trim='#7d8b98', roof='#1d232a', frame='#10161c', accent='#ff9a3c'),
               'glass', 0.26, 73)


def compact_industrial_hall():
    C.building('compact_industrial_hall', 10.0, 9.0, 4,
               dict(wall='#5c5148', plinth='#3a352f', trim='#8b7b6b', roof='#2a2724', frame='#231f1c', accent='#ff8a3c'),
               'classic', 0.15, 74)


def compact_night_office():
    C.building('compact_night_office', 9.0, 8.0, 6,
               dict(wall='#4e5a66', plinth='#2c333b', trim='#a6b2bd', roof='#252c33', frame='#1a222a', accent='#00d4ff'),
               'classic', 0.2, 75)
