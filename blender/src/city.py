"""Р“РѕСЂРѕРґСЃРєРёРµ Р·РґР°РЅРёСЏ Рё СѓР»РёС‡РЅС‹Рµ РґРµС‚Р°Р»Рё РїРёР»РѕС‚Р°."""
import math
from kit import *


def _window(cx, cy, cz, d, w, h, side, frame, glass, lit, with_balcony=False, metal=None):
    out = 0.075
    if side == 'front':
        box((w + 0.24, 0.12, h + 0.24), (cx, -d / 2 - 0.02, cz), frame, bevel=0.0)
        box((w, 0.06, h), (cx, -d / 2 - 0.085, cz), glass)
        if with_balcony:
            box((w + 0.55, 0.72, 0.09), (cx, -d / 2 - 0.36, cz - h / 2 - 0.22), frame, bevel=0.025)
            box((w + 0.55, 0.055, 0.06), (cx, -d / 2 - 0.72, cz - h / 2 + 0.36), metal)
            for sx in (-1, 1):
                box((0.055, 0.72, 0.6), (cx + sx * (w + 0.27), -d / 2 - 0.36, cz - h / 2 + 0.06), metal, bevel=0.015)
    elif side == 'back':
        box((w + 0.24, 0.12, h + 0.24), (cx, d / 2 + 0.02, cz), frame, bevel=0.0)
        box((w, 0.06, h), (cx, d / 2 + 0.085, cz), glass)
    elif side == 'left':
        box((0.12, w + 0.24, h + 0.24), (-d / 2 - 0.02, cy, cz), frame, bevel=0.0)
        box((0.06, w, h), (-d / 2 - 0.085, cy, cz), glass)
    else:
        box((0.12, w + 0.24, h + 0.24), (d / 2 + 0.02, cy, cz), frame, bevel=0.0)
        box((0.06, w, h), (d / 2 + 0.085, cy, cz), glass)


def building(name, w, d, floors, palette, style='classic', lit_chance=0.17, seed=1):
    """Р—РґР°РЅРёРµ СЃ РЅР°С‡Р°Р»РѕРј РєРѕРѕСЂРґРёРЅР°С‚ РІ С†РµРЅС‚СЂРµ РїРѕРґРѕС€РІС‹; X вЂ” С€РёСЂРёРЅР°, Y вЂ” РіР»СѓР±РёРЅР° (glTF Z)."""
    reset(seed)
    wall = mat('wall', palette['wall'], 0.88)
    plinth = mat('plinth', palette['plinth'], 0.92)
    trim = mat('trim', palette['trim'], 0.8)
    roofm = mat('roof', palette['roof'], 0.85)
    metal = mat('metal', '#7e8791', 0.45, 0.55)
    dark = mat('window_frame', palette.get('frame', '#2a3038'), 0.55, 0.25)
    glass = mat('glass_dark', '#1b2a3a', 0.16, 0.15)
    glass_lit = mat('glass_lit', '#e9c98a', 0.3, 0.0, emit='#ffd27a', emit_strength=0.85)
    accent = mat('accent', palette.get('accent', '#b54b36'), 0.7)
    floor_h = 3.2
    plinth_h = 0.6
    body_h = floors * floor_h
    ztop = plinth_h + body_h

    box((w + 0.16, d + 0.16, plinth_h), (0, 0, plinth_h / 2), plinth, bevel=0.05)
    box((w, d, body_h), (0, 0, plinth_h + body_h / 2), wall, bevel=0.045)

    # РџРѕСЏСЃР° Рё РєР°СЂРЅРёР·
    for f in range(1, floors):
        z = plinth_h + f * floor_h
        box((w + 0.22, d + 0.22, 0.13), (0, 0, z), trim, bevel=0.025)
    box((w + 0.38, d + 0.38, 0.2), (0, 0, ztop + 0.02), trim, bevel=0.045)

    # РћРєРЅР° РїРѕ С‡РµС‚С‹СЂС‘Рј С„Р°СЃР°РґР°Рј
    cols_x = max(2, int(w // 2.35))
    cols_y = max(2, int(d // 2.35))
    ww, wh = 1.08, 1.42
    for f in range(floors):
        cz = plinth_h + f * floor_h + 1.72
        for i in range(cols_x):
            cx = -w / 2 + (i + 0.5) * (w / cols_x)
            for side in ('front', 'back'):
                lit = rnd() < (lit_chance + (0.12 if f == 0 else 0.0))
                balcony = (style == 'residential' and side == 'front' and f > 0 and i % 2 == 0)
                _window(cx, 0, cz, d, ww, wh, side, dark,
                        glass_lit if lit else glass, lit, balcony, metal)
        for i in range(cols_y):
            cy = -d / 2 + (i + 0.5) * (d / cols_y)
            for side in ('left', 'right'):
                lit = rnd() < lit_chance
                _window(0, cy, cz, w, ww, wh, side, dark,
                        glass_lit if lit else glass, lit, False, metal)

    # Р’С…РѕРґ Рё РєРѕР·С‹СЂС‘Рє/РІРёС‚СЂРёРЅР° РїРµСЂРІРѕРіРѕ СЌС‚Р°Р¶Р°
    if style == 'shop':
        box((w * 0.72, 0.13, 0.52), (0, -d / 2 - 0.2, plinth_h + floor_h - 0.35), accent, bevel=0.03)
        for i in range(5):
            ax = -w * 0.36 + i * (w * 0.72 / 5)
            box((w * 0.72 / 7, 0.03, 0.38), (ax + w * 0.72 / 10, -d / 2 - 0.28, plinth_h + floor_h - 0.35),
                mat('awning_light', '#f2ead8', 0.85))
        box((1.25, 0.14, 2.15), (0, -d / 2 - 0.08, 1.45), accent, bevel=0.03)
        box((1.0, 0.08, 1.85), (0, -d / 2 - 0.16, 1.4), dark)
        box((0.85, 0.05, 1.6), (0, -d / 2 - 0.21, 1.36), glass)
    elif style == 'glass':
        # СЃС‚РµРєР»СЏРЅРЅС‹Рµ Р»РµРЅС‚С‹ РЅР° СѓРіР»РѕРІС‹С… СЃРµРєС†РёСЏС…
        for f in range(1, floors):
            cz = plinth_h + f * floor_h + 1.5
            box((w * 0.34, 0.08, 2.0), (-w * 0.28, -d / 2 - 0.07, cz), glass)
            box((w * 0.34, 0.08, 2.0), (w * 0.28, -d / 2 - 0.07, cz), glass)
    else:
        box((1.3, 0.16, 2.35), (0, -d / 2 - 0.07, 1.34), trim, bevel=0.035)
        box((1.05, 0.08, 2.08), (0, -d / 2 - 0.16, 1.3), dark)
        box((0.9, 0.05, 1.92), (0, -d / 2 - 0.21, 1.28), glass)
        box((1.7, 0.75, 0.12), (0, -d / 2 - 0.34, 2.62), trim, bevel=0.025)

    # РљСЂС‹С€Р°, РїР°СЂР°РїРµС‚, С‚РµС…РЅРёРєР°
    box((w + 0.16, d + 0.16, 0.26), (0, 0, ztop + 0.13), roofm, bevel=0.035)
    ph = 0.42
    for sy in (-1, 1):
        box((w + 0.2, 0.22, ph), (0, sy * (d / 2 + 0.03), ztop + 0.26 + ph / 2), trim, bevel=0.03)
    for sx in (-1, 1):
        box((0.22, d + 0.2, ph), (sx * (w / 2 + 0.03), 0, ztop + 0.26 + ph / 2), trim, bevel=0.03)
    for i in range(2 + (1 if floors > 4 else 0)):
        ax = -w * 0.28 + i * w * 0.27 + (rnd() - 0.5) * 0.5
        ay = (rnd() - 0.5) * d * 0.25
        box((1.15, 0.8, 0.62), (ax, ay, ztop + 0.26 + 0.31), metal, bevel=0.04)
        box((0.85, 0.04, 0.4), (ax, ay - 0.41, ztop + 0.26 + 0.32), dark)
    if style in ('residential', 'classic'):
        tx, ty = w * 0.24, d * 0.16
        cyl(0.42, 1.25, (tx, ty, ztop + 0.26 + 0.63), metal, verts=10, bevel=0.02)
        cone(0.46, 0.05, 0.25, (tx, ty, ztop + 1.52), roofm, verts=10)
        for a, b in [(0.0, 0.0), (0.16, 0.12), (-0.16, -0.12)]:
            box((0.08, 0.08, 1.25), (tx + a, ty + b, ztop + 0.26 + 0.62), dark, bevel=0.015)
    if style == 'glass' or floors >= 7:
        box((0.1, 0.1, 2.6), (w * 0.3, -d * 0.28, ztop + 0.26 + 1.3), metal, bevel=0.015)
        box((1.1, 0.06, 0.06), (w * 0.3, -d * 0.28, ztop + 0.26 + 2.35), metal)
        if floors >= 8:
            pw = w * 0.45
            box((pw, d * 0.5, 1.4), (0, 0, ztop + 0.26 + 0.7), wall, bevel=0.04)
            box((pw + 0.2, d * 0.5 + 0.2, 0.18), (0, 0, ztop + 0.26 + 1.45), trim, bevel=0.03)
    return join_export(name)


def city_buildings():
    specs = [
        ('city_building_a', 8.0, 8.0, 3, dict(wall='#b58b72', plinth='#5b514a', trim='#d8c7ad', roof='#3c4046', frame='#3a2f29', accent='#8e3d2f'), 'classic', 1),
        ('city_building_b', 9.0, 8.0, 5, dict(wall='#9aa4ae', plinth='#4e555d', trim='#d5dbe0', roof='#353b42', frame='#2f343a', accent='#2f6fb0'), 'residential', 2),
        ('city_building_c', 8.0, 10.0, 7, dict(wall='#5d7182', plinth='#3b444d', trim='#c7d2da', roof='#2c343c', frame='#1f2a33', accent='#d49b3a'), 'glass', 3),
        ('city_building_d', 10.0, 9.0, 9, dict(wall='#7d8792', plinth='#3e454d', trim='#d7dde2', roof='#2d343b', frame='#202830', accent='#3b9dff'), 'glass', 4),
        ('city_building_e', 7.0, 7.0, 2, dict(wall='#d2bf9d', plinth='#6d5b4c', trim='#f0e4ce', roof='#5b4134', frame='#3d2e25', accent='#c2452f'), 'shop', 5),
        ('city_building_f', 9.0, 9.0, 4, dict(wall='#c9b28c', plinth='#5e5448', trim='#efe2c8', roof='#4a3a31', frame='#342a23', accent='#3f7a4b'), 'residential', 6),
    ]
    for s in specs:
        building(*s)
