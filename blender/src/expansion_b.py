"""Ассеты зимнего перевала, метро и небесного порта (вторая волна)."""
import math
from kit import *


def alpine_chalet():
    reset(61)
    stone = mat('ch_stone', '#7b756c', 0.95)
    wood = mat('ch_wood', '#9a6b3e', 0.9)
    wood_d = mat('ch_wood_dark', '#5e4027', 0.92)
    trim = mat('ch_trim', '#efe6d4', 0.82)
    roofm = mat('ch_roof', '#443a33', 0.88)
    snow = mat('ch_snow', '#eef5fb', 0.92)
    glass = mat('ch_glass', '#ffd98c', 0.28, 0, emit='#ffcf78', emit_strength=1.3)
    glass_d = mat('ch_glass_dark', '#243747', 0.2, 0.15)
    shut = mat('ch_shutters', '#b0442f', 0.78)
    flower = mat('ch_flowers', '#d64a4a', 0.8)
    leaf = mat('ch_leaf', '#3f7a48', 0.85)
    door = mat('ch_door', '#5b3a25', 0.82)
    brick = mat('ch_brick', '#8c5a45', 0.92)
    W, D = 9.0, 8.0
    plinth = 1.0
    lower_h, upper_h = 2.8, 2.6
    z1 = plinth + lower_h
    z2 = z1 + upper_h
    box((W + 0.2, D + 0.2, plinth), (0, 0, plinth / 2), stone, bevel=0.08)
    box((W, D, lower_h), (0, 0, plinth + lower_h / 2), trim, bevel=0.06)
    box((W - 0.1, D - 0.1, upper_h), (0, 0, z1 + upper_h / 2), wood, bevel=0.06)
    # балки фахверка на верхнем этаже
    for x in (-3.6, -1.2, 1.2, 3.6):
        box((0.18, 0.14, upper_h), (x, -D / 2 - 0.02, z1 + upper_h / 2), wood_d, bevel=0.03)
    for z in (z1 + 0.3, z2 - 0.2):
        box((W, 0.14, 0.18), (0, -D / 2 - 0.02, z), wood_d, bevel=0.03)
    for sx in (-1, 1):
        box((0.16, D, 0.18), (sx * (W / 2 - 0.05), 0, z2 - 0.15), wood_d, bevel=0.03)
    # фронтоны и крыша (конёк вдоль Y)
    prism_gable(W - 0.1, D - 0.1, 3.2, (0, 0, z2), wood)
    ang = math.atan2(3.2, W / 2 + 0.55)
    slope = math.hypot(W / 2 + 0.55, 3.2) + 0.35
    for sx in (-1, 1):
        cx = sx * (W / 4 + 0.26)
        cz = z2 + 1.6 + 0.18
        box((slope, D + 0.9, 0.22), (cx, 0, cz), roofm, bevel=0.05, rot=(0, sx * ang, 0))
        # снежный покров на скате
        box((slope * 0.96, D + 0.96, 0.2), (cx - sx * 0.06, 0, cz + 0.2), snow, bevel=0.08, rot=(0, sx * ang, 0))
    cyl(0.16, D + 1.0, (0, 0, z2 + 3.2 + 0.28), wood_d, verts=8, rot=(math.pi / 2, 0, 0))
    cyl(0.18, D + 0.8, (0, 0, z2 + 3.38), snow, verts=8, rot=(math.pi / 2, 0, 0))
    # труба
    box((0.7, 0.7, 2.3), (2.4, 1.4, z2 + 1.9), brick, bevel=0.06)
    box((0.86, 0.86, 0.2), (2.4, 1.4, z2 + 3.15), snow, bevel=0.05)
    # балкон по фасаду (Blender −Y = glTF +Z)
    by = -D / 2 - 0.55
    bz = z1 + 0.55
    box((W - 0.8, 1.25, 0.2), (0, by, bz), wood_d, bevel=0.05)
    box((W - 0.6, 0.1, 0.1), (0, by - 0.58, bz + 1.0), wood, bevel=0.03)
    for i in range(13):
        x = -W / 2 + 0.75 + i * (W - 1.5) / 12
        box((0.09, 0.09, 1.0), (x, by - 0.58, bz + 0.5), wood, bevel=0.02)
    for i in range(5):
        x = -W / 2 + 1.3 + i * (W - 2.6) / 4
        box((0.95, 0.3, 0.22), (x, by - 0.66, bz + 1.08), wood_d, bevel=0.05)
        for k in range(3):
            ico(0.16, (x - 0.28 + k * 0.28, by - 0.68, bz + 1.24), leaf, subdiv=1)
            ico(0.1, (x - 0.22 + k * 0.22, by - 0.76, bz + 1.35), flower, subdiv=1)
    for sx in (-3.7, 3.7):
        cyl(0.11, 1.25, (sx, by, bz - 0.62), wood, verts=8)
        box((0.22, 0.22, 0.26), (sx, by, bz + 0.1), wood_d, bevel=0.04)
    # окна и ставни
    def win(x, y, z, w=1.0, h=1.3, side='front', bright=True, shutter=True):
        m = glass if bright else glass_d
        if side == 'front':
            box((w + 0.24, 0.12, h + 0.24), (x, y - 0.04, z), trim, bevel=0.03)
            box((w, 0.06, h), (x, y - 0.12, z), m)
            box((0.07, 0.07, h), (x, y - 0.16, z), wood_d)
            box((w, 0.07, 0.07), (x, y - 0.16, z), wood_d)
            if shutter:
                for sx in (-1, 1):
                    box((w * 0.4, 0.07, h + 0.12), (x + sx * (w * 0.76), y - 0.1, z), shut, bevel=0.02)
        elif side == 'back':
            box((w + 0.24, 0.12, h + 0.24), (x, y + 0.04, z), trim, bevel=0.03)
            box((w, 0.06, h), (x, y + 0.12, z), m)
        else:
            s = 1 if side == 'right' else -1
            box((0.12, w + 0.24, h + 0.24), (x + s * 0.04, y, z), trim, bevel=0.03)
            box((0.06, w, h), (x + s * 0.12, y, z), m)
            if shutter:
                for sy in (-1, 1):
                    box((0.07, w * 0.4, h + 0.12), (x + s * 0.1, y + sy * (w * 0.76), z), shut, bevel=0.02)
    for x in (-3.0, 0.0, 3.0):
        win(x, -D / 2, plinth + lower_h * 0.56, 1.05, 1.35, 'front', x != 0.0, True)
    for x in (-2.6, 0.0, 2.6):
        win(x, -D / 2, z1 + upper_h * 0.58, 0.95, 1.15, 'front', x != 0.0, True)
    for y in (-1.8, 1.6):
        win(W / 2, y, plinth + lower_h * 0.56, 1.0, 1.3, 'right', True, True)
        win(W / 2, y, z1 + upper_h * 0.58, 0.9, 1.1, 'right', y > 0, True)
        win(-W / 2, y, plinth + lower_h * 0.56, 1.0, 1.3, 'left', y < 0, True)
        win(-W / 2, y, z1 + upper_h * 0.58, 0.9, 1.1, 'left', y < 0, True)
    for x in (-2.4, 2.2):
        win(x, D / 2, plinth + lower_h * 0.56, 0.95, 1.25, 'back', x > 0, False)
    # вход
    box((1.45, 0.16, 2.25), (0, -D / 2 - 0.16, 1.15), trim, bevel=0.04)
    box((1.15, 0.1, 1.98), (0, -D / 2 - 0.26, 1.1), door, bevel=0.04)
    box((1.25, 0.12, 0.08), (0, -D / 2 - 0.32, 1.35), trim)
    cyl(0.07, 0.14, (0.38, -D / 2 - 0.33, 1.05), mat('ch_brass', '#c9a34a', 0.4, 0.7), verts=8, rot=(math.pi / 2, 0, 0))
    box((2.0, 0.9, 0.16), (0, -D / 2 - 0.62, 2.5), wood_d, bevel=0.05, rot=(0.16, 0, 0))
    return join_export('alpine_chalet')


def alpine_snow_pine():
    reset(62)
    bark = mat('asp_bark', '#4a3826', 0.95)
    g1 = mat('asp_g1', '#1d4530', 0.92)
    g2 = mat('asp_g2', '#285739', 0.9)
    g3 = mat('asp_g3', '#356b45', 0.9)
    snow = mat('asp_snow', '#eef5fb', 0.92)
    snow_d = mat('asp_snow_shade', '#d5e2ec', 0.92)
    cone(0.3, 0.14, 2.1, (0, 0, 1.05), bark, verts=9)
    tiers = [(2.0, 1.3, 1.55, g1), (2.75, 1.04, 1.4, g2), (3.45, 0.78, 1.2, g3), (4.05, 0.5, 0.95, g2)]
    for i, (z, r, h, m) in enumerate(tiers):
        cone(r, 0.02, h, (0, 0, z), m, verts=10, rot=(0, 0, i * 0.3))
        cone(r * 0.78, 0.02, h * 0.46, (0, 0, z + h * 0.28), snow, verts=10, rot=(0, 0, i * 0.3 + 0.15))
        if i < 3:
            cone(r * 0.5, 0.02, 0.2, (0, 0, z + h * 0.5), snow_d, verts=10)
    return join_export('alpine_snow_pine')


def metro_train_car():
    reset(63)
    body = mat('mt_body', '#303c48', 0.5, 0.45)
    dark = mat('mt_dark', '#1b222a', 0.58, 0.4)
    roofm = mat('mt_roof', '#5b6672', 0.6, 0.35)
    glass = mat('mt_glass', '#9fe8ff', 0.2, 0, emit='#5fc8ee', emit_strength=1.25)
    warm = mat('mt_warm', '#ffe2a8', 0.3, 0, emit='#ffd890', emit_strength=1.1)
    stripe = mat('mt_stripe', '#21c7ff', 0.4, 0, emit='#21c7ff', emit_strength=1.5)
    white = mat('mt_white', '#f0f5fa', 0.4, 0, emit='#fff4d8', emit_strength=2.2)
    red = mat('mt_red', '#ff3b30', 0.4, 0, emit='#ff2a20', emit_strength=1.8)
    steel = mat('mt_steel', '#7c8792', 0.42, 0.65)
    # вагон центрирован по высоте: z от −1.35 до +1.35, длина по Y 7.2
    box((2.5, 7.2, 2.55), (0, 0, 0.05), body, bevel=0.28)
    box((2.36, 7.05, 0.42), (0, 0, -1.12), dark, bevel=0.1)
    box((2.3, 6.9, 0.16), (0, 0, 1.33), roofm, bevel=0.06)
    for x in (-1.27, 1.27):
        box((0.08, 6.7, 0.16), (x, 0, -0.36), stripe, bevel=0.03)
        box((0.075, 6.55, 0.1), (x, 0, 0.86), white, bevel=0.02)
    # окна и двери по бокам
    for sx in (-1, 1):
        for y in (-2.55, -1.7, -0.85, 0.0, 0.85, 1.7, 2.55):
            box((0.07, 0.66, 0.72), (sx * 1.265, y, 0.35), glass, bevel=0.04)
        for y in (-2.1, 2.1):
            box((0.085, 1.05, 1.95), (sx * 1.27, y, 0.0), dark, bevel=0.04)
            box((0.075, 0.38, 0.75), (sx * 1.3, y - 0.22, 0.38), glass, bevel=0.03)
            box((0.075, 0.38, 0.75), (sx * 1.3, y + 0.22, 0.38), glass, bevel=0.03)
    # перед (+Z = Blender −Y) и хвост
    box((2.15, 0.12, 0.85), (0, -3.62, 0.38), glass, bevel=0.06)
    box((2.3, 0.14, 0.34), (0, -3.62, 0.96), dark, bevel=0.05)
    box((1.65, 0.06, 0.26), (0, -3.7, 0.96), warm, bevel=0.03)
    for sx in (-0.82, 0.82):
        box((0.36, 0.08, 0.24), (sx, -3.69, -0.72), white, bevel=0.04)
    box((2.15, 0.1, 0.55), (0, 3.62, 0.25), glass, bevel=0.04)
    for sx in (-0.82, 0.82):
        box((0.32, 0.08, 0.2), (sx, 3.68, -0.72), red, bevel=0.04)
    # крышевое оборудование и токоприёмник
    for y in (-2.0, 0.0, 2.0):
        box((1.55, 1.3, 0.28), (0, y, 1.52), roofm, bevel=0.07)
        box((1.2, 0.08, 0.16), (0, y - 0.66, 1.52), dark)
    box((0.16, 0.16, 0.14), (0, -1.2, 1.44), dark, bevel=0.03)
    box((0.12, 0.12, 1.25), (0, 0.0, 2.15), steel, bevel=0.03, rot=(0.5, 0, 0))
    box((0.12, 0.12, 1.25), (0, 0.55, 2.15), steel, bevel=0.03, rot=(-0.5, 0, 0))
    box((1.3, 0.14, 0.1), (0, 0.28, 2.76), steel, bevel=0.03)
    for y in (-2.45, 2.45):
        for sx in (-0.95, 0.95):
            box((0.32, 1.05, 0.5), (sx, y, -1.32), dark, bevel=0.06)
            for wy in (-0.32, 0.32):
                cyl(0.3, 0.32, (sx * 1.06, y + wy, -1.35), steel, verts=10, rot=(0, math.pi / 2, 0))
    return join_export('metro_train_car')


def skyport_airliner():
    reset(64)
    white = mat('sa_white', '#e2eaf1', 0.42, 0.35)
    blue = mat('sa_blue', '#2a6da8', 0.45, 0.3)
    sky = mat('sa_sky', '#58b8e8', 0.4, 0.25)
    dark = mat('sa_dark', '#28313b', 0.55, 0.35)
    glass = mat('sa_glass', '#75c7ee', 0.16, 0.2, emit='#3a9bcc', emit_strength=0.8)
    tire = mat('sa_tire', '#15181c', 0.95)
    steel = mat('sa_steel', '#8a949e', 0.42, 0.65)
    lamp = mat('sa_lamp', '#fff2c8', 0.3, 0, emit='#ffe2a0', emit_strength=2.2)
    # фюзеляж вдоль Y: нос −Y (glTF +Z), хвост +Y
    cone(0.62, 0.62, 10.0, (0, 0.0, 0.15), white, verts=16, rot=(math.pi / 2, 0, 0))
    cone(0.62, 0.08, 2.0, (0, -6.0, 0.15), white, verts=16, rot=(-math.pi / 2, 0, 0))
    cone(0.62, 0.14, 3.4, (0, 6.7, 0.32), white, verts=16, rot=(-math.pi / 2, 0, 0))
    # ливрея: синяя полоса по борту
    for sx in (-1, 1):
        box((0.05, 9.8, 0.28), (sx * 0.61, 0.1, -0.08), blue, bevel=0.02)
        box((0.05, 6.6, 0.12), (sx * 0.615, 0.2, -0.36), sky, bevel=0.02)
    # кабина и иллюминаторы
    box((0.9, 0.06, 0.34), (0, -5.45, 0.5), glass, bevel=0.05, rot=(0.45, 0, 0))
    for sx in (-0.585, 0.585):
        for i in range(11):
            y = -4.2 + i * 0.78
            box((0.045, 0.42, 0.24), (sx, y, 0.43), glass, bevel=0.02)
    # крылья со стреловидностью
    for sx in (-1, 1):
        box((5.9, 2.25, 0.16), (sx * 3.05, 0.75, -0.18), white, bevel=0.08, rot=(0, 0, sx * 0.23))
        box((0.18, 1.4, 0.7), (sx * 5.85, 1.42, -0.38), blue, bevel=0.05, rot=(0, 0, sx * 0.23))
        cyl(0.36, 1.9, (sx * 2.75, 0.75, -0.62), dark, verts=12, rot=(math.pi / 2, 0, 0), bevel=0.04)
        cyl(0.29, 0.12, (sx * 2.75, -0.22, -0.62), steel, verts=12, rot=(math.pi / 2, 0, 0))
        box((0.36, 0.08, 0.36), (sx * 2.75, -0.32, -0.62), sky, bevel=0.06)
    # хвостовое оперение
    for sx in (-1, 1):
        box((2.3, 1.15, 0.14), (sx * 1.35, 6.35, 0.5), white, bevel=0.06, rot=(0, 0, sx * 0.2))
        box((0.1, 1.15, 1.9), (sx * 1.35, 6.5, 0.65), blue, bevel=0.04)
    box((0.18, 2.0, 2.0), (0, 6.45, 1.5), blue, bevel=0.1, rot=(-0.28, 0, 0))
    box((0.2, 0.8, 0.5), (0, 6.25, 1.55), sky, bevel=0.05, rot=(-0.28, 0, 0))
    # шасси (низ на z≈−0.95)
    for x, y, zc, hh in [(0, -4.5, -0.5, 0.7), (-1.35, 0.9, -0.58, 0.72), (1.35, 0.9, -0.58, 0.72)]:
        cyl(0.07, hh, (x, y, zc), steel, verts=6)
        if x == 0:
            for wx in (-0.16, 0.16):
                cyl(0.24, 0.16, (wx, y, -0.82), tire, verts=10, rot=(0, math.pi / 2, 0))
            box((0.12, 0.12, 0.2), (0, y, -0.82), lamp, bevel=0.03)
        else:
            for wy in (-0.22, 0.22):
                cyl(0.3, 0.2, (x, y + wy, -0.72), tire, verts=12, rot=(0, math.pi / 2, 0))
    # проблесковые маячки
    for sx in (-1, 1):
        box((0.12, 0.3, 0.12), (sx * 0.62, 0.8, -0.05), mat('sa_nav', '#ff5a4a' if sx < 0 else '#5aff9a', 0.4, 0, emit='#ff4a3a' if sx < 0 else '#4aff8a', emit_strength=1.6), bevel=0.03)
    return join_export('skyport_airliner')


def skyport_tower():
    reset(65)
    conc = mat('st_conc', '#7b8794', 0.88)
    conc_d = mat('st_conc_dark', '#5d6974', 0.86)
    dark = mat('st_dark', '#3a4652', 0.55, 0.35)
    glass = mat('st_glass', '#9fdcff', 0.2, 0.2, emit='#2f7fa8', emit_strength=1.2)
    steel = mat('st_steel', '#6d7782', 0.45, 0.6)
    white = mat('st_white', '#f0f4f8', 0.4, 0, emit='#fff4d8', emit_strength=1.8)
    # основание и ствол до 20 м
    cone(3.4, 2.55, 20.0, (0, 0, 10.0), conc, verts=14, bevel=0.1)
    cone(3.7, 3.3, 0.8, (0, 0, 0.4), conc_d, verts=14, bevel=0.08)
    for z in (5.0, 10.0, 15.0):
        cyl(3.12 - 0.04 * z, 0.3, (0, 0, z), conc_d, verts=14)
    # окна-щёлки и дверь внизу
    box((1.2, 0.25, 2.2), (0, -3.25, 1.2), dark, bevel=0.05)
    box((1.5, 0.18, 0.2), (0, -3.35, 2.45), glass)
    for z in (7.5, 12.5, 17.0):
        for a in (0.5, 2.6, 4.7):
            cyl(0.24, 0.18, (math.cos(a) * 2.9, math.sin(a) * 2.9, z), glass, verts=8, rot=(math.pi / 2, 0, a))
    # диспетчерская кабина (20–23.2)
    cyl(3.45, 0.45, (0, 0, 20.1), conc_d, verts=14)
    cone(4.15, 3.5, 2.8, (0, 0, 21.65), glass, verts=14)
    for i in range(14):
        a = i * math.pi * 2 / 14
        box((0.16, 0.22, 2.85), (math.cos(a) * 3.86, math.sin(a) * 3.86, 21.65), dark, bevel=0.03, rot=(0, 0, a))
    for z in (20.35, 23.05):
        cyl(4.15 - (z - 20.25) * 0.19, 0.3, (0, 0, z), conc, verts=14, bevel=0.05)
    cone(3.9, 0.6, 0.9, (0, 0, 23.65), dark, verts=14)
    cyl(0.12, 1.0, (0, 0, 24.2), steel, verts=8)
    # антенны и прожекторы
    for sx in (-2.5, 2.5):
        box((0.3, 0.3, 0.3), (sx, -3.7, 20.4), white, bevel=0.06)
    cyl(0.07, 2.2, (1.8, 1.2, 24.6), steel, verts=6)
    return join_export('skyport_tower')
