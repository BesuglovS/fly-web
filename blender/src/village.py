"""Деревенские ассеты пилота."""
import math
from kit import *


def _vwin(cx, cy, cz, axis, w, h, trim, glass, shutters=None, depth=0.12, out=0.08):
    """Окно на стене избы: axis='front'|'back'|'left'|'right', cy/cx — координата стены."""
    ww, hh = w + 0.28, h + 0.28
    if axis in ('front', 'back'):
        yy = cy + (-out if axis == 'front' else out)
        box((ww, depth, hh), (cx, yy, cz), trim, bevel=0.025)
        box((w, 0.05, h), (cx, yy + (-0.07 if axis == 'front' else 0.07), cz), glass)
        if shutters is not None:
            for sx in (-1, 1):
                box((w * 0.42, 0.07, hh), (cx + sx * (ww / 2 + w * 0.2), yy + (-0.03 if axis == 'front' else 0.03), cz),
                    shutters, bevel=0.018)
    else:
        xx = cy + (-out if axis == 'left' else out)
        box((depth, ww, hh), (xx, cx, cz), trim, bevel=0.025)
        box((0.05, w, h), (xx + (-0.07 if axis == 'left' else 0.07), cx, cz), glass)
        if shutters is not None:
            for sy in (-1, 1):
                box((0.07, w * 0.42, hh), (xx + (-0.03 if axis == 'left' else 0.03), cx + sy * (ww / 2 + w * 0.2), cz),
                    shutters, bevel=0.018)


def izba(name, w, d, wall_h, roof_h, palette, seed=1, porch=True):
    reset(seed)
    logm = mat('logs', palette['logs'], 0.92)
    logdark = mat('logs_dark', palette['logs_dark'], 0.95)
    trim = mat('window_trim', palette['trim'], 0.8)
    shutter = mat('shutters', palette['shutters'], 0.75)
    roofm = mat('roof', palette['roof'], 0.88)
    stone = mat('foundation', '#76716a', 0.95)
    glass = mat('glass_warm', '#ffd88a', 0.25, 0.0, emit='#ffcf78', emit_strength=1.4)
    glass_cold = mat('glass_cold', '#263746', 0.2, 0.15)
    brick = mat('chimney_brick', '#8c5a45', 0.92)
    base_z = 0.36
    box((w + 0.3, d + 0.3, base_z), (0, 0, base_z / 2), stone, bevel=0.05)
    box((w - 0.36, d - 0.36, wall_h), (0, 0, base_z + wall_h / 2), logdark, bevel=0.04)
    # Венцы сруба: брёвна с выпуском на углах
    log_r = 0.155
    rows = max(5, int(wall_h / 0.32))
    for r in range(rows):
        z = base_z + 0.2 + r * (wall_h - 0.3) / max(1, rows - 1)
        for sy in (-1, 1):
            cyl(log_r, w + 0.42, (0, sy * (d / 2 - 0.1), z), logm if r % 2 else logdark,
                verts=8, rot=(0, math.pi / 2, 0))
        for sx in (-1, 1):
            cyl(log_r * 0.92, d + 0.42, (sx * (w / 2 - 0.1), 0, z + 0.12), logm if r % 2 else logdark,
                verts=8, rot=(math.pi / 2, 0, 0))
    # Фронтоны и кровля: конёк вдоль Y (glTF Z)
    ztop = base_z + wall_h
    prism_gable(w - 0.1, d - 0.1, roof_h, (0, 0, ztop), logm)
    angle = math.atan2(roof_h, w / 2 + 0.42)
    slope = math.hypot(w / 2 + 0.42, roof_h) + 0.25
    for sx in (-1, 1):
        box((slope, d + 0.7, 0.2), (sx * (w / 4 + 0.21), 0, ztop + roof_h / 2 + 0.15), roofm,
            bevel=0.045, rot=(0, sx * angle, 0))
    cyl(0.13, d + 0.8, (0, 0, ztop + roof_h + 0.22), logdark, verts=8, rot=(math.pi / 2, 0, 0))
    # Труба
    cx, cy = w * 0.26, d * 0.12
    box((0.6, 0.6, 1.9), (cx, cy, ztop + roof_h * 0.75 + 0.3), brick, bevel=0.04)
    box((0.74, 0.74, 0.16), (cx, cy, ztop + roof_h * 0.75 + 1.32), stone, bevel=0.03)
    # Окна и дверь по фасаду (Blender -Y — лицевая сторона)
    wy = -d / 2
    zc = base_z + wall_h * 0.57
    _vwin(-w * 0.28, wy, zc, 'front', 0.95, 1.15, trim, glass, shutter)
    _vwin(w * 0.28, wy, zc, 'front', 0.95, 1.15, trim, glass, shutter)
    _vwin(0, wy, zc, 'front', 0.85, 1.0, trim, glass_cold, shutter)
    _vwin(w / 2, 0.0, zc, 'right', 0.95, 1.1, trim, glass, shutter)
    _vwin(-w / 2, 0.0, zc, 'left', 0.95, 1.1, trim, glass_cold, shutter)
    _vwin(-w * 0.25, d / 2, zc, 'back', 0.85, 1.0, trim, glass, None)
    # Дверь с крыльцом
    dx = 0.0
    box((1.22, 0.16, 2.18), (dx, wy - 0.16, 1.45), trim, bevel=0.03)
    box((0.98, 0.08, 1.96), (dx, wy - 0.26, 1.42), mat('door_wood', palette['door'], 0.8), bevel=0.025)
    box((0.12, 0.07, 0.12), (dx + 0.3, wy - 0.33, 1.4), mat('door_handle', '#c9a34a', 0.4, 0.7), bevel=0.02)
    if porch:
        px, py = 0, wy - 0.85
        for sx in (-0.78, 0.78):
            cyl(0.085, 2.55, (px + sx, py - 0.1, 1.28), logm, verts=8)
        box((2.25, 1.55, 0.16), (px, py, 2.62), roofm, bevel=0.04, rot=(0.1, 0, 0))
        box((2.4, 0.75, 0.14), (px, wy - 0.45, 0.38), logm, bevel=0.035)
        box((2.3, 0.65, 0.13), (px, wy - 1.05, 0.2), logm, bevel=0.035)
    return join_export(name)


def village_izbas():
    izba('izba_a', 7.2, 6.2, 3.0, 2.1,
         dict(logs='#a77b4c', logs_dark='#7d5936', trim='#efe2c8', shutters='#3d7a9c',
              roof='#7a4335', door='#6b4a2f'), seed=31, porch=True)
    izba('izba_b', 6.2, 5.4, 2.75, 1.85,
         dict(logs='#b18a5a', logs_dark='#87633f', trim='#f1e6d2', shutters='#a9482f',
              roof='#5b4b40', door='#553b27'), seed=32, porch=True)


def village_church():
    reset(33)
    stone = mat('church_wall', '#d8d1c2', 0.92)
    stone_d = mat('church_plinth', '#8a8377', 0.95)
    trim = mat('church_trim', '#f0e9da', 0.85)
    roofm = mat('church_roof', '#5a463b', 0.86)
    copper = mat('church_spire', '#42615c', 0.65, 0.25)
    gold = mat('church_gold', '#d9b24a', 0.32, 0.65)
    glass = mat('church_glass', '#ffd486', 0.3, 0.0, emit='#ffd07a', emit_strength=1.7)
    glass_d = mat('church_glass_dark', '#22313f', 0.18, 0.15)
    wood = mat('church_door', '#5b3b27', 0.8)
    # Неф 10 x 16, стены 7 м
    box((10.3, 16.3, 0.5), (0, 0, 0.25), stone_d, bevel=0.06)
    box((10, 16, 7), (0, 0, 3.5), stone, bevel=0.06)
    box((10.5, 16.5, 0.25), (0, 0, 7.02), trim, bevel=0.05)
    prism_gable(10, 16, 5.2, (0, 0, 7.1), stone)
    angle = math.atan2(5.2, 5.8)
    slope = math.hypot(5.8, 5.2) + 0.3
    for sx in (-1, 1):
        box((slope, 17.6, 0.22), (sx * 2.9, 0, 7.1 + 2.6 + 0.16), roofm, bevel=0.05, rot=(0, sx * angle, 0))
    cyl(0.15, 17.9, (0, 0, 12.58), roofm, verts=8, rot=(math.pi / 2, 0, 0))
    # Контрфорсы и окна по бокам
    for sy in (-6.2, -2.2, 2.2, 6.2):
        for sx in (-1, 1):
            box((0.55, 0.8, 6.0), (sx * 5.12, sy, 3.05), trim, bevel=0.04)
    for sy in (-4.2, 0.0, 4.2):
        for sx in (-1, 1):
            x = sx * 5.02
            box((0.12, 1.35, 3.3), (x, sy, 4.0), trim, bevel=0.03)
            box((0.06, 1.0, 2.95), (x + sx * 0.06, sy, 4.0), glass if sy == 0 else glass_d)
            box((0.13, 0.85, 0.12), (x + sx * 0.05, sy, 5.56), trim)
    # Башня у «дальнего» торца: в glTF z=-10 (Blender y=+10)
    ty = 10.0
    box((5.5, 5.5, 0.55), (0, ty, 0.275), stone_d, bevel=0.06)
    box((5, 5, 15.5), (0, ty, 8.0), stone, bevel=0.06)
    for z in (5.2, 9.8, 14.3):
        box((5.35, 5.35, 0.28), (0, ty, z), trim, bevel=0.05)
    box((5.6, 5.6, 0.45), (0, ty, 16.0), trim, bevel=0.06)
    # Звонница: проёмы с жалюзи на 4 стороны
    for side in range(4):
        a = side * math.pi / 2
        ox, oy = math.sin(a), math.cos(a)
        for off in (-0.95, 0.95):
            cx = ox * 2.52 + (off * math.cos(a) if side % 2 == 0 else 0)
            cy = ty + oy * 2.52 + (off * math.sin(a) if side % 2 == 0 else 0)
            if side % 2 == 0:
                box((0.75, 0.10, 2.0), (cx, cy, 12.1), glass_d, bevel=0.03)
            else:
                box((0.10, 0.75, 2.0), (cx, cy, 12.1), glass_d, bevel=0.03)
    # Шпиль и крест
    cone(3.75, 0.06, 8.0, (0, ty, 20.25), copper, verts=4, rot=(0, 0, math.pi / 4), smooth=False)
    box((0.24, 0.24, 3.2), (0, ty, 25.2), gold, bevel=0.03)
    box((1.7, 0.24, 0.24), (0, ty, 25.45), gold, bevel=0.03)
    # Вход в башню (наружная сторона, Blender +Y)
    box((1.9, 0.2, 3.2), (0, ty + 2.56, 1.7), trim, bevel=0.05)
    box((1.45, 0.1, 2.75), (0, ty + 2.68, 1.55), wood, bevel=0.04)
    box((1.95, 0.9, 0.16), (0, ty + 2.95, 3.45), roofm, bevel=0.04, rot=(-0.18, 0, 0))
    box((2.6, 1.1, 0.18), (0, ty + 3.0, 0.09), stone_d, bevel=0.03)
    # Круглое окно-медальон над входом
    cyl(0.52, 0.12, (0, ty + 2.56, 7.4), trim, verts=16, rot=(math.pi / 2, 0, 0))
    cyl(0.36, 0.16, (0, ty + 2.58, 7.4), gold, verts=16, rot=(math.pi / 2, 0, 0))
    return join_export('village_church')


def village_well():
    reset(34)
    stone = mat('well_stone', '#8d8a82', 0.95)
    stone_d = mat('well_stone_dark', '#66635d', 0.95)
    wood = mat('well_wood', '#7b5a37', 0.9)
    roofm = mat('well_roof', '#6b4633', 0.88)
    water = mat('well_water', '#173243', 0.12, 0.1)
    metal = mat('well_metal', '#4d535a', 0.4, 0.7)
    cone(1.62, 1.5, 1.0, (0, 0, 0.5), stone, verts=16)
    cone(1.38, 1.30, 0.96, (0, 0, 0.54), stone_d, verts=16)
    cyl(1.28, 0.04, (0, 0, 0.95), water, verts=16)
    for sx in (-1, 1):
        box((0.2, 0.2, 2.5), (sx * 1.25, 0, 1.45), wood, bevel=0.035)
        box((0.4, 0.4, 0.16), (sx * 1.25, 0, 2.72), wood, bevel=0.03)
    box((3.1, 0.16, 0.16), (0, 0, 2.1), wood, bevel=0.03)
    cyl(0.09, 2.65, (0, 0, 2.15), wood, verts=8, rot=(0, math.pi / 2, 0))
    cyl(0.06, 0.6, (1.55, 0, 1.95), metal, verts=8)
    cyl(0.06, 0.55, (1.55, 0, 1.72), metal, verts=8, rot=(0, math.pi / 2, 0))
    cyl(0.18, 0.06, (1.82, 0, 1.72), metal, verts=8, rot=(0, math.pi / 2, 0))
    # Ворот и ведро
    cyl(0.035, 1.25, (0, 0, 1.65), metal, verts=6)
    cone(0.24, 0.20, 0.35, (0, 0, 0.92), wood, verts=10)
    torus(0.22, 0.025, (0, 0, 1.12), metal, major_seg=10, minor_seg=4)
    # Двускатный навес
    for sx in (-1, 1):
        box((1.85, 1.35, 0.12), (sx * 0.72, 0, 2.92), roofm, bevel=0.035, rot=(0, sx * 0.58, 0))
    cyl(0.08, 1.5, (0, 0, 3.46), wood, verts=8, rot=(math.pi / 2, 0, 0))
    return join_export('village_well')


def village_cart():
    reset(35)
    wood = mat('cart_wood', '#9a6d3d', 0.88)
    dark = mat('cart_dark', '#5e4126', 0.9)
    metal = mat('cart_metal', '#3b4046', 0.42, 0.75)
    straw = mat('cart_hay', '#d4b05a', 0.95)
    box((2.5, 1.35, 0.16), (0, 0, 0.82), wood, bevel=0.035)
    for sy in (-0.62, 0.62):
        box((2.5, 0.10, 0.42), (0, sy, 1.08), wood, bevel=0.03)
    for x in (-1.18, 1.18):
        box((0.12, 1.35, 0.42), (x, 0, 1.08), wood, bevel=0.03)
    box((2.3, 0.1, 0.07), (0, 0, 1.32), dark, bevel=0.02)
    for sx in (-0.95, 0.95):
        cyl(0.62, 0.14, (0, 0.78, 0.64), dark if sx > 0 else wood, verts=14, rot=(math.pi / 2, 0, 0), bevel=0.02)
        cyl(0.16, 0.18, (0, 0.78, 0.64), metal, verts=10, rot=(math.pi / 2, 0, 0))
        cyl(0.62, 0.14, (0, -0.78, 0.64), dark if sx > 0 else wood, verts=14, rot=(math.pi / 2, 0, 0), bevel=0.02)
        cyl(0.16, 0.18, (0, -0.78, 0.64), metal, verts=10, rot=(math.pi / 2, 0, 0))
    cyl(0.055, 2.2, (2.2, 0.42, 0.88), wood, verts=8, rot=(0, math.pi / 2 - 0.2, 0))
    cyl(0.055, 2.2, (2.2, -0.42, 0.88), wood, verts=8, rot=(0, math.pi / 2 - 0.2, 0))
    box((0.1, 1.2, 0.1), (3.2, 0, 0.68), wood, bevel=0.025)
    for loc, sc in [((0.15, 0, 1.45), (0.95, 0.62, 0.38)), ((-0.55, 0.1, 1.42), (0.62, 0.55, 0.34)),
                    ((0.55, -0.1, 1.48), (0.48, 0.5, 0.34))]:
        ico(1.0, loc, straw, subdiv=1, scale=sc, jitter=0.15)
    return join_export('village_cart')


def village_haystack():
    reset(36)
    hay = mat('hay', '#c9a553', 0.96)
    hay_d = mat('hay_dark', '#9e7a38', 0.96)
    wood = mat('hay_pole', '#5c4227', 0.9)
    rope = mat('hay_rope', '#6d5635', 0.9)
    cone(1.65, 0.24, 2.35, (0, 0, 1.18), hay, verts=13)
    cone(1.15, 0.06, 1.05, (0, 0, 2.62), hay, verts=12)
    for z, r in [(0.55, 1.42), (1.2, 1.12), (1.85, 0.76)]:
        torus(r, 0.035, (0, 0, z), rope, major_seg=16, minor_seg=4)
    for i in range(3):
        a = i * 2.1 + 0.4
        cone(0.32, 0.05, 0.8, (math.cos(a) * 1.3, math.sin(a) * 1.3, 0.35), hay_d, verts=7,
             rot=(math.sin(a) * 0.9, -math.cos(a) * 0.9, 0))
    cyl(0.055, 3.7, (0, 0, 1.85), wood, verts=7)
    return join_export('village_haystack')


def village_fence():
    """Секция 2.2 м: столб на x=-1.1, штакетник и две жерди до x=+1.1."""
    reset(37)
    wood = mat('fence_wood', '#9b7a4e', 0.92)
    wood_d = mat('fence_dark', '#755a37', 0.92)
    box((0.16, 0.16, 1.2), (-1.1, 0, 0.6), wood_d, bevel=0.03)
    for z in (0.42, 0.86):
        box((2.2, 0.09, 0.11), (0, 0, z), wood, bevel=0.02)
    for i in range(6):
        x = -0.92 + i * 0.37
        box((0.13, 0.055, 0.92), (x, -0.045, 0.68), wood if i % 2 else wood_d, bevel=0.02)
        cone(0.0, 0.11, 0.18, (x, -0.045, 1.21), wood if i % 2 else wood_d, verts=4, rot=(0, 0, math.pi / 4), smooth=False)
    return join_export('village_fence')
