"""Третья волна (3C): канатная дорога, колонны метро, ёмкости завода, терминал и ангары."""
import math
from kit import *


def alpine_cable_tower():
    reset(101)
    steel = mat('ct_steel', '#4b5560', 0.55, 0.5)
    dark = mat('ct_dark', '#2b323b', 0.6, 0.4)
    conc = mat('ct_conc', '#85898e', 0.92)
    red = mat('ct_red', '#ff3b30', 0.4, 0, emit='#ff2a20', emit_strength=2.0)
    yellow = mat('ct_yellow', '#d9a62e', 0.55, 0.25)
    H = 19.0
    box((3.2, 3.2, 0.9), (0, 0, 0.45), conc, bevel=0.12)
    for sx in (-1, 1):
        for sy in (-1, 1):
            box((0.3, 0.3, H), (sx * 1.0, sy * 1.0, 0.9 + H / 2), steel, bevel=0.05)
    for i in range(6):
        z = 2.4 + i * 2.9
        for sy in (-1, 1):
            box((2.2, 0.16, 0.16), (0, sy, z), steel, bevel=0.03)
            ang = 0.78 if i % 2 else -0.78
            box((2.2, 0.14, 0.14), (0, sy * 0.94, z + 1.45), yellow if i in (2, 4) else dark, bevel=0.03, rot=(0, ang, 0))
        for sx in (-1, 1):
            box((0.16, 2.2, 0.16), (sx, 0, z), steel, bevel=0.03)
            ang = 0.78 if i % 2 else -0.78
            box((0.14, 2.2, 0.14), (sx * 0.94, 0, z + 1.45), yellow if i in (2, 4) else dark, bevel=0.03, rot=(ang, 0, 0))
    box((2.8, 2.8, 0.35), (0, 0, H + 1.1), dark, bevel=0.06)
    # поперечина с блоками под трос
    box((7.6, 0.7, 0.6), (0, 0, H + 1.1), steel, bevel=0.08)
    for sx in (-1, 1):
        box((0.35, 0.35, 2.0), (sx * 3.0, 0, H + 1.9), steel, bevel=0.05)
        box((1.3, 0.8, 0.3), (sx * 3.6, 0, H + 2.5), yellow, bevel=0.06)
        for off in (-0.35, 0.35):
            cyl(0.34, 0.26, (sx * 3.6 + off, 0, H + 2.72), dark, verts=12, rot=(0, math.pi / 2, 0))
    box((0.5, 0.5, 1.2), (0, 0, H + 2.9), dark, bevel=0.06)
    ico(0.26, (0, 0, H + 3.65), red, subdiv=1)
    return join_export('alpine_cable_tower')


def alpine_cable_station():
    reset(102)
    stone = mat('cs_stone', '#77736b', 0.94)
    wood = mat('cs_wood', '#8a5d36', 0.9)
    woodd = mat('cs_wood_dark', '#553a24', 0.92)
    trim = mat('cs_trim', '#efe6d4', 0.84)
    roof = mat('cs_roof', '#3e3530', 0.9)
    snow = mat('cs_snow', '#eef5fb', 0.92)
    glass = mat('cs_glass', '#ffd98c', 0.3, 0, emit='#ffcf78', emit_strength=1.2)
    dark = mat('cs_dark', '#14181d', 0.95)
    metal = mat('cs_metal', '#4d5660', 0.5, 0.5)
    W, D = 9.0, 11.0
    box((W + .2, D + .2, 1.0), (0, 0, .5), stone, bevel=0.08)
    box((W, D, 4.2), (0, 0, 3.1), wood, bevel=0.1)
    # тёмный проём под канатную дорогу (фасад +Z = Blender −Y)
    box((5.6, 0.2, 4.4), (0, -D / 2 - .1, 2.9), dark, bevel=0.06)
    for sx in (-2.95, 2.95):
        box((0.45, 0.5, 5.0), (sx, -D / 2 - .15, 3.0), trim, bevel=0.06)
    box((6.4, 0.55, 0.5), (0, -D / 2 - .18, 5.25), trim, bevel=0.06)
    for x in (-1.6, 0.0, 1.6):
        box((0.22, 0.3, 4.2), (x, -D / 2 - .25, 2.9), metal, bevel=0.04)
    # двускатная крыша (конёк вдоль Z)
    prism_gable(W, D, 3.0, (0, 0, 5.2), wood)
    ang = math.atan2(3.0, W / 2 + .45)
    slope = math.hypot(W / 2 + .45, 3.0) + .35
    for sx in (-1, 1):
        cx = sx * (W / 4 + .22)
        cz = 5.2 + 1.5 + .16
        box((slope, D + .8, 0.2), (cx, 0, cz), roof, bevel=0.05, rot=(0, sx * ang, 0))
        box((slope * .96, D + .86, 0.2), (cx - sx * .06, 0, cz + .2), snow, bevel=0.08, rot=(0, sx * ang, 0))
    cyl(0.16, D + .9, (0, 0, 8.45), woodd, verts=8, rot=(math.pi / 2, 0, 0))
    # окна по бокам и сзади
    for sx in (-1, 1):
        for y in (-2.6, 0.2, 2.8):
            box((0.12, 1.1, 1.35), (sx * (W / 2 + .02), y, 2.6), trim, bevel=0.03)
            box((0.08, 0.86, 1.08), (sx * (W / 2 + .1), y, 2.6), glass)
    for x in (-2.4, 2.4):
        box((1.1, 0.12, 1.35), (x, D / 2 + .02, 2.6), trim, bevel=0.03)
        box((0.86, 0.08, 1.08), (x, D / 2 + .1, 2.6), glass)
    # боковые опоры / балкон и труба
    for sx in (-1, 1):
        box((0.45, 0.45, 4.4), (sx * 5.6, -D / 2 - 1.4, 2.2), woodd, bevel=0.07)
        box((0.45, 0.45, 4.4), (sx * 5.6, D / 2 + 1.0, 2.2), woodd, bevel=0.07)
        box((0.3, D + 3.0, 0.3), (sx * 5.6, -0.2, 4.45), roof, bevel=0.06)
    box((0.7, 0.7, 1.8), (2.7, 1.6, 8.2), stone, bevel=0.06)
    box((0.86, 0.86, 0.18), (2.7, 1.6, 9.15), snow, bevel=0.04)
    return join_export('alpine_cable_station')


def alpine_cable_cabin():
    reset(103)
    white = mat('cc_white', '#dbe5ec', 0.6, 0.2)
    red = mat('cc_red', '#c23a2f', 0.6, 0.15)
    dark = mat('cc_dark', '#2a3139', 0.6, 0.35)
    glass = mat('cc_glass', '#8fd0ee', 0.18, 0.2, emit='#2f7fa8', emit_strength=0.7)
    steel = mat('cc_steel', '#7d8791', 0.42, 0.65)
    lamp = mat('cc_lamp', '#fff0bd', 0.3, 0, emit='#ffe2a0', emit_strength=1.8)
    # центр кабины — origin, верх подвеса на z=+1.45
    box((2.0, 2.0, 2.4), (0, 0, 0), white, bevel=0.2)
    box((2.08, 2.08, 0.35), (0, 0, -1.0), red, bevel=0.08)
    box((2.1, 2.1, 0.22), (0, 0, 1.22), dark, bevel=0.08)
    for sx in (-1, 1):
        box((0.06, 1.5, 0.95), (sx * 1.015, 0, 0.28), glass, bevel=0.04)
        box((0.07, 1.7, 0.12), (sx * 1.02, 0, -0.3), red, bevel=0.03)
    for sy in (-1, 1):
        box((1.5, 0.06, 0.95), (0, sy * 1.015, 0.28), glass, bevel=0.04)
    box((0.7, 0.08, 1.85), (0, -1.03, -0.1), dark, bevel=0.03)
    box((0.2, 0.06, 0.16), (0.32, -1.08, 0.1), lamp, bevel=0.03)
    # подвес
    box((0.22, 0.22, 1.1), (0, 0, 1.75), steel, bevel=0.05)
    cyl(0.24, 0.3, (0, 0, 2.34), dark, verts=10, rot=(0, math.pi / 2, 0))
    box((0.9, 0.16, 0.16), (0, 0, 2.34), steel, bevel=0.04)
    return join_export('alpine_cable_cabin')


def metro_column():
    reset(104)
    conc = mat('mc_conc', '#6b7885', 0.78, 0.15)
    dark = mat('mc_dark', '#3a444e', 0.6, 0.35)
    steel = mat('mc_steel', '#8994a0', 0.45, 0.55)
    neon = mat('mc_neon', '#21c7ff', 0.35, 0, emit='#21c7ff', emit_strength=1.6)
    box((1.4, 1.4, 0.45), (0, 0, 0.225), dark, bevel=0.06)
    box((1.05, 1.05, 1.0), (0, 0, 0.95), conc, bevel=0.08)
    for z in (1.55, 8.5, 16.5, 24.5, 32.5):
        cyl(0.62, 0.28, (0, 0, z), steel, verts=8)
    cone(0.6, 0.46, 34.0, (0, 0, 18.0), conc, verts=8, bevel=0.05)
    box((1.25, 1.25, 0.55), (0, 0, 34.6), dark, bevel=0.08)
    box((1.5, 1.5, 0.35), (0, 0, 34.95), steel, bevel=0.07)
    for a in (0, math.pi / 2, math.pi, 3 * math.pi / 2):
        x, y = math.cos(a) * 0.57, math.sin(a) * 0.57
        box((0.1, 0.16, 5.0), (x, y, 12.5), neon, bevel=0.03)
    for sx in (-0.7, 0.7):
        box((0.22, 0.22, 2.2), (sx, -0.55, 1.5), steel, bevel=0.05)
    return join_export('metro_column')


def foundry_tank():
    reset(105)
    shell = mat('ft_shell', '#5b666f', 0.5, 0.55)
    dark = mat('ft_dark', '#343a42', 0.6, 0.4)
    trim = mat('ft_trim', '#d9a23a', 0.55, 0.3)
    hot = mat('ft_hot', '#ff8a3c', 0.4, 0, emit='#ff6a1a', emit_strength=1.4)
    # корпус 13 м: низ шире, верх уже
    cone(3.8, 3.2, 13.0, (0, 0, 6.5), shell, verts=16, bevel=0.08)
    cone(3.35, 0.4, 1.8, (0, 0, 13.9), shell, verts=16)
    cyl(0.35, 1.0, (0, 0, 15.2), dark, verts=8)
    for z, rad in ((1.2, 3.75), (6.5, 3.5), (11.8, 3.27)):
        torus(rad, 0.18, (0, 0, z), dark, rot=(math.pi / 2, 0, 0), major_seg=20, minor_seg=5)
    # технологические люки, трубы, лестница
    for sx in (-1.6, 1.6):
        cyl(0.28, 12.0, (sx, 3.15, 7.0), dark, verts=10)
        box((0.6, 0.6, 0.5), (sx, 3.15, 13.1), dark, bevel=0.06)
    for i in range(6):
        z = 1.2 + i * 2.1
        for sx in (-0.95, 0.95):
            box((0.1, 0.1, 0.7), (sx, -3.5, z), trim if i == 0 else shell, bevel=0.02)
        box((2.0, 0.08, 0.1), (0, -3.5, z + 0.35), shell, bevel=0.02)
    for x in (-0.9, 0.9):
        box((0.09, 0.09, 13.2), (x, -3.42, 6.6), dark, bevel=0.02)
    for a in (0.6, 2.2, 3.9, 5.3):
        box((0.8, 0.18, 0.65), (math.cos(a) * 3.42, math.sin(a) * 3.42, 8.4), hot, bevel=0.06, rot=(0, 0, a + math.pi / 2))
    return join_export('foundry_tank')


def skyport_terminal():
    reset(106)
    conc = mat('st_conc2', '#7b8794', 0.88)
    conc_d = mat('st_conc2d', '#5d6974', 0.86)
    dark = mat('st_dark2', '#3a4652', 0.55, 0.35)
    steel = mat('st_steel2', '#8b96a2', 0.45, 0.55)
    glass = mat('st_glass2', '#9fdcff', 0.2, 0.2, emit='#2f7fa8', emit_strength=0.9)
    white = mat('st_white2', '#e8eef4', 0.45, 0.2)
    lamp = mat('st_lamp2', '#fff0bd', 0.3, 0, emit='#ffe2a0', emit_strength=2.0)
    # основное здание 46 x 12 x 14 (X, Z, Y)
    box((44.0, 12.0, 11.0), (0, 0, 5.5), conc, bevel=0.2)
    box((45.0, 13.0, 0.6), (0, 0, 11.3), dark, bevel=0.1)
    # волнообразная крыша из трёх сегментов
    for i, x in enumerate((-15.0, 0.0, 15.0)):
        box((16.0, 14.6, 0.45), (x, 0, 12.1 + (i % 2) * 0.15), steel, bevel=0.1, rot=(0, (0.05 if i != 1 else -0.06), 0))
    # стеклянный фасад +Z (Blender −Y)
    for i in range(5):
        x = -17.0 + i * 8.5
        box((7.4, 0.18, 6.2), (x, -6.08, 5.7), dark, bevel=0.06)
        box((6.9, 0.1, 5.7), (x, -6.18, 5.7), glass)
        box((0.14, 0.16, 6.2), (x, -6.24, 5.7), conc)
        box((7.4, 0.16, 0.14), (x, -6.24, 8.8), conc)
    # козырёк входа и боковые стеклянные ленты
    box((18.0, 3.2, 0.35), (0, -7.6, 3.6), dark, bevel=0.08, rot=(0.12, 0, 0))
    for x in (-7.0, -3.5, 0.0, 3.5, 7.0):
        box((0.16, 0.16, 3.5), (x, -8.8, 1.75), steel, bevel=0.04)
    for sx in (-1, 1):
        for zz in (-3.5, 0.0, 3.5):
            box((0.14, 5.2, 3.0), (sx * 22.05, zz, 7.0), glass, bevel=0.04)
            box((0.2, 5.5, 0.18), (sx * 22.08, zz, 8.6), conc)
    # диспетчерские надстройки, вентиляция, антенны
    box((10.0, 5.0, 2.4), (12.0, 2.0, 13.0), conc_d, bevel=0.1)
    box((10.4, 5.4, 0.3), (12.0, 2.0, 14.25), dark, bevel=0.06)
    box((9.0, 0.08, 1.2), (12.0, -0.52, 13.2), glass)
    for x in (-15.0, -8.0, 4.0, 18.0):
        box((3.2, 2.2, 0.9), (x, 2.5, 11.95), conc_d, bevel=0.08)
    for x in (-18.0, 18.0):
        cyl(0.08, 3.0, (x, 4.5, 13.2), steel, verts=6)
    for x in (-5.0, 5.0, 13.0):
        box((0.35, 0.28, 3.2), (x, -7.05, 2.0), steel, bevel=0.05)
        box((2.4, 0.3, 0.32), (x, -8.35, 3.55), steel, bevel=0.05)
    return join_export('skyport_terminal')


def skyport_hangar():
    reset(107)
    dark = mat('sh_dark', '#3a4652', 0.55, 0.35)
    wall = mat('sh_wall', '#4a5866', 0.6, 0.3)
    roofm = mat('sh_roof', '#5d6974', 0.6, 0.3)
    trim = mat('sh_trim', '#d9a23a', 0.55, 0.3)
    door = mat('sh_door', '#26313c', 0.6, 0.35)
    glass = mat('sh_glass', '#9fdcff', 0.2, 0.2, emit='#2f7fa8', emit_strength=0.8)
    white = mat('sh_white', '#f0f5fa', 0.4, 0, emit='#fff4d8', emit_strength=1.8)
    W, D, H = 24.0, 17.0, 11.0
    box((W + .3, D + .3, .4), (0, 0, .2), dark, bevel=0.08)
    box((W, D, 10.0), (0, 0, 5.0), wall, bevel=0.2)
    # двускатная крыша с фронтоном над воротами
    prism_gable(W + .4, D + .4, 2.2, (0, 0, 10.0), roofm)
    # ворота +Z (Blender −Y)
    box((17.0, 0.25, 8.2), (0, -D / 2 - .08, 4.3), trim, bevel=0.08)
    box((16.2, 0.14, 7.4), (0, -D / 2 - .2, 4.2), door, bevel=0.05)
    for i in range(12):
        x = -7.4 + i * 1.35
        box((0.16, 0.16, 7.2), (x, -D / 2 - .28, 4.2), wall)
    for z in (1.0, 3.4, 5.8, 8.0):
        box((16.0, 0.14, 0.18), (0, -D / 2 - .28, z), dark)
    for sx in (-1, 1):
        box((1.8, 0.2, 5.0), (sx * 10.8, -D / 2 - .1, 4.0), glass, bevel=0.04)
    # боковые окна, вентиляция, маячки
    for sx in (-1, 1):
        for y in (-4.5, 0.0, 4.5):
            box((0.12, 3.6, 1.2), (sx * 12.06, y, 7.2), glass, bevel=0.03)
    for x in (-8.0, 0.0, 8.0):
        box((2.2, 1.8, 0.7), (x, 2.2, 12.2), dark, bevel=0.08)
    for sx in (-1, 1):
        box((0.18, 0.18, 1.2), (sx * 10.5, 0, 12.7), dark)
        ico(0.2, (sx * 10.5, 0, 13.4), white, subdiv=1)
    return join_export('skyport_hangar')
