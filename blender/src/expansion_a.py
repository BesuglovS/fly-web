"""Ассеты карьера, порта и завода (вторая волна)."""
import math
from kit import *


def quarry_truck():
    reset(51)
    body_m = mat('qt_yellow', '#d7a02e', 0.55, 0.25)
    dark = mat('qt_dark', '#262c33', 0.6, 0.45)
    tire = mat('qt_tire', '#15181c', 0.95)
    glass = mat('qt_glass', '#7fc4e6', 0.15, 0.2)
    lamp = mat('qt_lamp', '#fff2c4', 0.3, 0, emit='#ffe2a0', emit_strength=2.5)
    red = mat('qt_red', '#d23a2f', 0.55)
    steel = mat('qt_steel', '#8a949e', 0.45, 0.7)
    # рама и колёса (перед — Blender −Y, т.е. glTF +Z)
    box((3.2, 8.8, 0.55), (0, 0, 1.05), dark, bevel=0.06)
    for x in (-1.55, 1.55):
        for y in (-2.9, 0.8, 2.9):
            cyl(0.86, 0.68, (x, y, 0.9), tire, verts=16, rot=(0, math.pi / 2, 0), bevel=0.04)
            cyl(0.36, 0.72, (x, y, 0.9), steel, verts=12, rot=(0, math.pi / 2, 0))
    # кабина
    box((3.6, 2.6, 2.55), (0, -3.0, 2.65), body_m, bevel=0.12)
    box((3.62, 0.1, 1.0), (0, -4.32, 3.35), glass, bevel=0.04)
    box((0.1, 1.6, 0.9), (-1.82, -2.9, 3.3), glass, bevel=0.03)
    box((0.1, 1.6, 0.9), (1.82, -2.9, 3.3), glass, bevel=0.03)
    box((3.7, 0.25, 0.22), (0, -3.0, 4.02), dark, bevel=0.05)
    for x in (-1.3, 1.3):
        box((0.42, 0.12, 0.24), (x, -4.42, 1.65), lamp, bevel=0.03)
        box((0.34, 0.12, 0.22), (x, -4.42, 1.32), red, bevel=0.03)
    # кузов-самосвал
    box((4.0, 5.6, 0.35), (0, 1.4, 1.65), body_m, bevel=0.06)
    box((4.0, 5.6, 2.1), (0, 1.4, 2.85), body_m, bevel=0.1)
    box((4.1, 0.22, 2.0), (0, 4.22, 2.95), body_m, bevel=0.06)
    box((4.1, 0.22, 2.0), (0, -1.42, 2.95), body_m, bevel=0.06)
    for x in (-1.78, 1.78):
        for y in (-0.6, 0.9, 2.4, 3.8):
            box((0.12, 0.16, 2.2), (x * 1.09, y, 2.9), body_m, bevel=0.03)
        cyl(0.09, 0.9, (x * 1.09, 3.6, 1.8), steel, verts=8)
    box((4.06, 0.16, 0.25), (0, 4.28, 2.0), dark, bevel=0.04)
    box((2.8, 0.18, 0.18), (0, 4.2, 3.9), dark, bevel=0.04)
    # лестница и бак
    for z in (1.4, 2.1, 2.8, 3.5):
        box((0.12, 1.3, 0.08), (1.98, -1.2, z), steel, bevel=0.02)
    cyl(0.36, 1.0, (-1.55, -0.6, 1.3), steel, verts=12, rot=(0, math.pi / 2, 0))
    return join_export('quarry_truck')


def quarry_excavator():
    reset(52)
    body_m = mat('qe_yellow', '#d7a02e', 0.55, 0.25)
    dark = mat('qe_dark', '#252b32', 0.6, 0.45)
    steel = mat('qe_steel', '#7d8791', 0.42, 0.65)
    glass = mat('qe_glass', '#76bfe2', 0.15, 0.2)
    lamp = mat('qe_lamp', '#fff0b8', 0.3, 0, emit='#ffe0a0', emit_strength=2.2)
    # гусеницы
    for x in (-1.75, 1.75):
        box((1.15, 6.0, 1.25), (x, 0, 0.72), dark, bevel=0.1)
        for y in (-2.3, -1.15, 0, 1.15, 2.3):
            cyl(0.43, 1.2, (x, y, 0.72), steel, verts=12, rot=(0, math.pi / 2, 0))
    box((2.9, 3.8, 0.7), (0, 0, 1.55), dark, bevel=0.08)
    # поворотная платформа и корпус
    cyl(2.3, 0.45, (0, 0, 2.05), dark, verts=16)
    box((3.9, 4.4, 2.7), (0, 0.5, 3.55), body_m, bevel=0.14)
    box((3.95, 0.2, 0.35), (0, 0.5, 4.95), dark, bevel=0.05)
    cyl(0.4, 1.4, (-1.3, 1.4, 3.3), steel, verts=12)
    # кабина
    box((1.9, 2.2, 2.5), (-1.15, -1.1, 5.1), dark, bevel=0.12)
    box((1.62, 0.08, 1.6), (-1.15, -2.22, 5.45), glass, bevel=0.04)
    box((0.08, 1.55, 1.5), (-2.11, -1.1, 5.4), glass, bevel=0.03)
    for dx in (-0.55, 0.55):
        box((0.3, 0.1, 0.2), (-1.15 + dx, -2.24, 3.98), lamp, bevel=0.03)
    # стрела и рукоять (вперёд = −Y)
    box((0.8, 6.0, 0.82), (0.85, -3.6, 6.35), body_m, bevel=0.12, rot=(-0.56, 0, 0))
    box((0.68, 4.6, 0.68), (0.85, -7.0, 5.05), body_m, bevel=0.1, rot=(0.95, 0, 0))
    box((0.9, 0.9, 0.9), (0.85, -5.8, 7.55), dark, bevel=0.1)
    box((1.7, 1.6, 1.45), (0.85, -8.35, 2.45), dark, bevel=0.12)
    for i in range(3):
        box((0.3, 0.55, 0.24), (0.35 + i * 0.5, -9.05, 2.0), steel, bevel=0.04, rot=(0.3, 0, 0))
    cyl(0.07, 4.0, (0.0, -3.5, 6.2), steel, verts=8, rot=(-0.56, 0, 0))
    cyl(0.06, 3.0, (-0.35, -6.9, 5.2), steel, verts=8, rot=(0.95, 0, 0))
    cyl(0.16, 0.5, (1.4, 0.4, 5.3), mat('qe_beacon', '#ff8a30', 0.4, 0, emit='#ff7a20', emit_strength=2.0), verts=8)
    return join_export('quarry_excavator')


def _container(name, color, accent, variant=0, seed=0):
    reset(seed)
    body = mat('container', color, 0.68, 0.25)
    acc = mat('container_accent', accent, 0.6, 0.2)
    steel = mat('container_steel', '#454d55', 0.45, 0.7)
    dark = mat('container_dark', '#22272d', 0.8)
    # длина 6.0 по X, глубина 2.4 по Y, высота 2.55
    box((6.0, 2.4, 2.45), (0, 0, 1.32), body, bevel=0.05)
    for x in (-2.9, 2.9):
        box((0.16, 2.5, 0.18), (x, 0, 0.13), steel, bevel=0.03)
        box((0.16, 2.5, 0.18), (x, 0, 2.52), steel, bevel=0.03)
    for y in (-1.2, 1.2):
        box((6.05, 0.16, 0.18), (0, y, 0.13), steel, bevel=0.03)
        box((6.05, 0.16, 0.18), (0, y, 2.52), steel, bevel=0.03)
    # гофра продольных сторон
    for i in range(19):
        x = -2.7 + i * 0.3
        for y in (-1.235, 1.235):
            box((0.09, 0.08, 2.05), (x, y, 1.32), body, bevel=0.015)
    # торцевые двери с замками (торец x=+3.04)
    for y in (-0.58, 0.58):
        box((0.08, 1.1, 2.0), (3.035, y, 1.32), acc if variant == 1 else body, bevel=0.03)
    for y in (-0.88, -0.25, 0.25, 0.88):
        cyl(0.035, 2.15, (3.09, y, 1.32), steel, verts=6)
    box((0.07, 1.8, 0.22), (3.08, 0, 2.28), acc, bevel=0.02)
    if variant == 0:
        box((0.06, 1.2, 0.46), (-3.05, 0, 1.6), acc, bevel=0.02)
    elif variant == 2:
        box((0.06, 1.5, 0.35), (-3.05, 0, 1.75), acc, bevel=0.02)
        box((0.07, 0.35, 0.16), (3.07, 0, 1.0), dark, bevel=0.02)
    for x in (-2.97, 2.97):
        for y in (-1.17, 1.17):
            for z in (0.16, 2.5):
                box((0.22, 0.22, 0.22), (x, y, z), steel, bevel=0.035)
    return join_export(name)


def port_containers():
    _container('port_container_a', '#b43a2f', '#e7c26a', 0, 53)
    _container('port_container_b', '#266a9f', '#d8e2ea', 1, 54)
    _container('port_container_c', '#2e7d5b', '#d9a441', 2, 55)


def port_crane():
    reset(56)
    orange = mat('pc_orange', '#d1662f', 0.58, 0.3)
    dark = mat('pc_dark', '#2b313c', 0.6, 0.45)
    steel = mat('pc_steel', '#7e8892', 0.45, 0.65)
    cable = mat('pc_cable', '#1d2228', 0.6, 0.4)
    glass = mat('pc_glass', '#9fdcff', 0.18, 0.2, emit='#2a6f95', emit_strength=0.8)
    lamp = mat('pc_lamp', '#fff0bd', 0.3, 0, emit='#ffe0a0', emit_strength=2.5)
    # Опоры: локальные z приложения 0 и 11 → Blender y = 0 и −11
    for x in (-3.2, 3.2):
        for y in (0.0, -11.0):
            box((0.8, 0.8, 18.0), (x, y, 9.0), orange, bevel=0.1)
            box((1.5, 1.5, 0.45), (x, y, 0.22), dark, bevel=0.08)
    # поперечные и продольные связи
    for z in (5.5, 12.5):
        for y in (0.0, -11.0):
            box((7.2, 0.35, 0.35), (0, y, z), orange, bevel=0.06)
        for x in (-3.2, 3.2):
            box((0.35, 11.4, 0.35), (x, -5.5, z), orange, bevel=0.06)
        ln = math.hypot(6.4, 11.0)
        ang = math.atan2(11.0, 6.4)
        for s in (-1, 1):
            box((ln, 0.24, 0.24), (0, -5.5, z + 0.1), steel, bevel=0.04, rot=(0, 0, s * ang))
            box((0.24, ln, 0.24), (s * 3.2, -5.5, z - 2.0), steel, bevel=0.04, rot=(s * ang, 0, 0))
    # верхняя балка и стрела (вперёд = −Y)
    box((7.2, 1.3, 1.1), (0, -5.5, 18.2), orange, bevel=0.1)
    box((2.6, 15.0, 1.35), (0, -18.0, 19.0), orange, bevel=0.1)
    box((2.9, 4.2, 1.6), (0, -2.2, 18.0), dark, bevel=0.1)
    box((1.8, 1.8, 1.8), (0, -0.5, 19.6), dark, bevel=0.1)
    # пилон и оттяжки
    box((1.0, 1.0, 7.0), (0, -11.0, 23.2), orange, bevel=0.1)
    for sy in (-9.0, -22.0):
        for sx in (-1, 1):
            box((0.18, 8.6, 0.18), (sx * 0.55, (sy - 11.0) / 2, 23.3), steel, bevel=0.03,
                rot=(sx * math.atan2(1.0, 5.5), 0, 0))
    # кабина
    box((2.3, 2.2, 2.1), (2.35, -7.0, 16.5), dark, bevel=0.1)
    box((0.08, 1.6, 1.0), (3.52, -7.0, 16.8), glass, bevel=0.03)
    box((2.1, 0.08, 1.0), (2.35, -8.12, 16.8), glass, bevel=0.03)
    # трос и спредер с грузом
    cyl(0.035, 12.8, (0, -20.0, 12.7), cable, verts=6)
    for x in (-0.75, 0.75):
        cyl(0.03, 4.2, (x, -20.0, 6.4), cable, verts=6)
    box((2.2, 1.1, 0.35), (0, -20.0, 4.2), dark, bevel=0.07)
    box((2.7, 2.3, 2.2), (0, -20.0, 2.8), mat('pc_load', '#b43a2f', 0.7), bevel=0.07)
    for x in (-1.0, 1.0):
        box((0.3, 0.14, 0.22), (x, -26.35, 20.6), lamp, bevel=0.03)
        box((0.3, 0.14, 0.22), (x, -9.45, 20.6), lamp, bevel=0.03)
    return join_export('port_crane')


def port_ship():
    reset(57)
    hull = mat('ship_hull', '#34495e', 0.62, 0.25)
    bottom = mat('ship_bottom', '#8f2f2a', 0.7)
    deck = mat('ship_deck', '#8b939c', 0.85)
    white = mat('ship_white', '#e6ebef', 0.55, 0.15)
    dark = mat('ship_dark', '#232a31', 0.6, 0.4)
    glass = mat('ship_glass', '#9fdcff', 0.15, 0.2, emit='#2d76a0', emit_strength=0.9)
    funnel = mat('ship_funnel', '#c94a32', 0.6)
    lamp = mat('ship_lamp', '#fff0bd', 0.3, 0, emit='#ffe2a0', emit_strength=2.0)
    cols = [mat('ship_c1', '#266a9f', 0.7), mat('ship_c2', '#b43a2f', 0.7),
            mat('ship_c3', '#d9a441', 0.7), mat('ship_c4', '#2e7d5b', 0.7)]
    # корпус: корма +Y (glTF −Z), нос −Y (glTF +Z)
    box((7.8, 26.0, 3.8), (0, 1.5, 0.9), hull, bevel=0.25)
    box((7.4, 25.0, 1.2), (0, 1.5, -0.35), bottom, bevel=0.2)
    # носовая оконечность (призма)
    verts = [(-3.9, 14.5, -1.0), (3.9, 14.5, -1.0), (0, 17.5, -1.0),
             (-3.9, 14.5, 2.7), (3.9, 14.5, 2.7), (0, 17.5, 2.2)]
    faces = [(0, 2, 1), (3, 4, 5), (0, 3, 5, 2), (1, 2, 5, 4), (0, 1, 4, 3)]
    make_mesh(verts, faces, (0, 0, 0), hull, 'ship_bow')
    box((7.0, 24.0, 0.35), (0, 1.5, 2.85), deck, bevel=0.08)
    # контейнеры на палубе
    for row, y in enumerate((-8.5, -4.5, -0.5, 3.5)):
        for col, x in enumerate((-1.75, 1.75)):
            m = cols[(row + col) % 4]
            box((3.2, 3.4, 2.5), (x, y, 4.35), m, bevel=0.06)
            if (row + col) % 2 == 0:
                box((3.2, 3.4, 2.2), (x, y, 6.7), cols[(row + col + 1) % 4], bevel=0.06)
    # надстройка и мостик (корма)
    box((6.2, 5.2, 6.2), (0, 10.2, 6.0), white, bevel=0.15)
    box((7.0, 4.2, 1.6), (0, 10.2, 9.9), white, bevel=0.12)
    box((7.04, 3.6, 0.9), (0, 10.2, 10.15), glass, bevel=0.05)
    box((7.2, 4.6, 0.3), (0, 10.2, 10.85), dark, bevel=0.08)
    box((2.4, 2.4, 2.6), (0, 12.6, 12.0), funnel, bevel=0.15)
    box((2.5, 2.5, 0.35), (0, 12.6, 13.4), dark, bevel=0.07)
    # мачты, антенны, иллюминаторы
    cyl(0.1, 5.0, (0, 10.2, 13.3), white, verts=8)
    box((2.2, 0.09, 0.09), (0, 10.2, 14.8), white)
    for x in (-1.8, -0.6, 0.6, 1.8):
        box((0.8, 0.08, 0.5), (x, 7.64, 6.1), glass, bevel=0.03)
    for sx in (-1, 1):
        box((0.14, 0.14, 0.5), (sx * 2.2, 10.2, 11.72), lamp, bevel=0.03)
    for y in (-11.5, -7.5, -3.5, 0.5, 7.5, 12.0):
        for sx in (-3.86, 3.86):
            box((0.1, 5.6, 0.1), (sx, y + 1.4, 3.75), white)
    return join_export('port_ship')


def port_warehouse():
    reset(58)
    wall = mat('pw_wall', '#9aa3ab', 0.82, 0.15)
    wall_d = mat('pw_wall_dark', '#74818d', 0.8, 0.2)
    roofm = mat('pw_roof', '#46515d', 0.72, 0.3)
    door = mat('pw_door', '#2f5570', 0.62, 0.3)
    trim = mat('pw_trim', '#d7a23c', 0.55, 0.3)
    glass = mat('pw_glass', '#9fdcff', 0.16, 0.2, emit='#2b6e92', emit_strength=0.7)
    dark = mat('pw_dark', '#242b32', 0.65, 0.35)
    base = 0.18
    box((7.2, 12.2, 0.36), (0, 0, 0.18), wall_d, bevel=0.05)
    box((7.0, 12.0, 6.5), (0, 0, base + 3.25), wall, bevel=0.08)
    prism_gable(7.4, 12.5, 2.15, (0, 0, base + 6.5), roofm)
    # рёбра гофры на длинных стенах
    for i in range(17):
        y = -5.7 + i * 0.71
        for x in (-3.52, 3.52):
            box((0.1, 0.12, 5.7), (x, y, base + 3.25), wall_d, bevel=0.02)
    # ворота на торце +Z (Blender −Y)
    box((4.5, 0.2, 4.8), (0, -6.04, base + 2.55), trim, bevel=0.06)
    box((4.1, 0.12, 4.4), (0, -6.14, base + 2.45), door, bevel=0.04)
    for i in range(7):
        box((3.9, 0.08, 0.08), (0, -6.22, base + 0.7 + i * 0.6), wall_d)
    box((5.4, 1.2, 0.16), (0, -6.5, base + 5.35), roofm, bevel=0.05, rot=(-0.14, 0, 0))
    for sx in (-1.8, 1.8):
        box((0.18, 0.18, 1.5), (sx, -6.95, base + 4.55), dark)
    # окна и служебная дверь на боковой стене
    for y in (-3.5, 0, 3.5):
        box((0.1, 1.8, 1.1), (3.53, y, base + 4.6), glass, bevel=0.03)
        box((0.14, 2.0, 0.16), (3.55, y, base + 5.22), wall_d)
    box((0.12, 1.1, 2.1), (-3.53, 4.2, base + 1.2), dark, bevel=0.04)
    # вентиляция и фонари
    for y in (-2.5, 2.5):
        box((1.2, 1.2, 0.8), (0, y, base + 8.1), wall_d, bevel=0.06)
        box((0.9, 0.9, 0.14), (0, y, base + 8.64), dark, bevel=0.04)
    for sx in (-2.6, 2.6):
        box((0.32, 0.2, 0.24), (sx, -6.18, base + 5.0), mat('pw_lamp', '#fff0bd', 0.3, 0, emit='#ffe2a0', emit_strength=2.2), bevel=0.03)
    return join_export('port_warehouse')


def foundry_furnace():
    reset(59)
    shell = mat('ff_shell', '#4d5660', 0.55, 0.5)
    dark = mat('ff_dark', '#2a3038', 0.6, 0.45)
    brick = mat('ff_brick', '#6a4b3c', 0.92)
    steel = mat('ff_steel', '#7d8791', 0.42, 0.65)
    hot = mat('ff_hot', '#ff5a1f', 0.35, 0, emit='#ff4a12', emit_strength=2.6)
    hot_s = mat('ff_hot_soft', '#ffa54a', 0.4, 0, emit='#ff7a1f', emit_strength=1.6)
    # основной корпус печи (0..17)
    cone(8.5, 7.0, 17.0, (0, 0, 8.5), brick, verts=18, bevel=0.12)
    for z, rad in ((3.0, 8.24), (7.5, 7.84), (12.0, 7.44)):
        torus(rad, 0.3, (0, 0, z), hot, rot=(math.pi / 2, 0, 0), major_seg=24, minor_seg=6)
    for i in range(10):
        a = i * math.pi * 2 / 10
        r = 8.3 - 1.5 * (5.0 / 17.0)
        box((1.4, 0.3, 0.9), (math.cos(a) * (r - 0.4), math.sin(a) * (r - 0.4), 5.0), hot_s,
            bevel=0.08, rot=(0, 0, a + math.pi / 2))
    # стальные пояса и площадка
    for z in (1.2, 9.8, 14.5):
        torus(8.3 - 1.5 * (z / 17.0) + 0.06, 0.16, (0, 0, z), shell, rot=(math.pi / 2, 0, 0), major_seg=24, minor_seg=4)
    torus(7.9, 0.2, (0, 0, 15.9), shell, rot=(math.pi / 2, 0, 0), major_seg=24, minor_seg=4)
    for i in range(8):
        a = i * math.pi * 2 / 8
        box((0.24, 0.24, 1.2), (math.cos(a) * 7.85, math.sin(a) * 7.85, 16.55), steel)
    # дымовая труба (до 37.3)
    cone(2.3, 1.8, 20.3, (0, 0, 27.15), steel, verts=12, bevel=0.08)
    cone(2.7, 2.1, 0.5, (0, 0, 37.25), dark, verts=12)
    for z in (21.0, 27.0, 33.0):
        torus(2.16, 0.14, (0, 0, z), dark, rot=(math.pi / 2, 0, 0), major_seg=14, minor_seg=4)
    # трубы и лестница
    for sx, sy in ((5.8, 2.8), (-5.2, -3.8)):
        cyl(0.3, 15.0, (sx, sy, 8.0), steel, verts=8)
        box((0.5, 0.5, 0.5), (sx, sy, 15.2), dark, bevel=0.08)
        box((0.9, 0.9, 0.6), (sx, sy, 1.5), dark, bevel=0.08)
    for z in (2.5, 6.0, 9.5, 13.0, 16.5):
        box((0.12, 1.2, 0.08), (7.95, 0.0, z), steel)
    for sy in (-0.55, 0.55):
        box((0.08, 0.08, 15.5), (7.95 + sy, 0.0, 8.0), steel)
    return join_export('foundry_furnace')


def foundry_robot():
    reset(60)
    steel = mat('fr_steel', '#5b666f', 0.5, 0.6)
    dark = mat('fr_dark', '#2d343c', 0.58, 0.45)
    orange = mat('fr_orange', '#ff8a3c', 0.5, 0.25)
    hot_s = mat('fr_hot', '#ffa54a', 0.4, 0, emit='#ff6a1a', emit_strength=1.8)
    lamp = mat('fr_lamp', '#fff0c0', 0.3, 0, emit='#ffe2a0', emit_strength=2.0)
    cyl(2.2, 1.2, (0, 0, 0.6), dark, verts=14, bevel=0.08)
    cyl(1.75, 0.7, (0, 0, 1.55), steel, verts=14)
    box((3.0, 2.8, 1.9), (0, 0, 2.75), orange, bevel=0.16)
    box((2.2, 0.18, 0.5), (0, -1.42, 3.0), hot_s, bevel=0.05)
    # стрела вперёд (−Y) и вверх
    box((1.15, 5.4, 0.95), (0, -2.0, 4.95), orange, bevel=0.14, rot=(-0.62, 0, 0))
    cyl(0.55, 1.5, (0, 0, 4.1), dark, verts=12, rot=(0, math.pi / 2, 0))
    box((1.0, 4.4, 0.85), (0, -5.0, 6.9), orange, bevel=0.12, rot=(-0.3, 0, 0))
    cyl(0.42, 1.3, (0, -3.6, 6.0), dark, verts=12, rot=(0, math.pi / 2, 0))
    cyl(0.34, 1.5, (0, -6.75, 6.35), dark, verts=12, rot=(math.pi / 2, 0, 0))
    box((1.7, 0.5, 0.5), (0, -7.45, 6.3), dark, bevel=0.1)
    for sx in (-0.62, 0.62):
        box((0.42, 2.0, 0.44), (sx, -8.1, 5.45), steel, bevel=0.08, rot=(-0.38, 0, 0))
        box((0.3, 0.5, 0.3), (sx, -8.65, 4.45), hot_s, bevel=0.06)
    cyl(0.14, 0.35, (1.2, 0, 3.95), lamp, verts=8)
    box((0.2, 2.8, 0.12), (-1.6, -0.3, 4.0), steel, bevel=0.03)
    return join_export('foundry_robot')
