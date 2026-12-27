"""Ассеты Сити-17 и Равенхольма (вторая волна)."""
import math
from kit import *


def city17_citadel():
    reset(66)
    shell = mat('cz_shell', '#232a33', 0.5, 0.55)
    shell_d = mat('cz_shell_dark', '#151b23', 0.42, 0.6)
    steel = mat('cz_steel', '#36414d', 0.48, 0.6)
    panel = mat('cz_panel', '#1d2630', 0.55, 0.5)
    glow = mat('cz_glow', '#63d4ff', 0.35, 0, emit='#35b6ea', emit_strength=1.8)
    # основание
    cone(34.0, 26.0, 18.0, (0, 0, 9.0), shell_d, verts=10, bevel=0.3)
    cone(30.5, 27.0, 2.0, (0, 0, 1.0), steel, verts=10, bevel=0.2)
    for i in range(8):
        a = i * math.pi / 4 + 0.2
        box((4.2, 7.0, 3.0), (math.cos(a) * 24.0, math.sin(a) * 24.0, 19.5), steel, bevel=0.3, rot=(0, 0, a + math.pi / 2))
        box((1.0, 2.0, 1.4), (math.cos(a) * 29.5, math.sin(a) * 29.5, 13.0), glow, bevel=0.15, rot=(0, 0, a + math.pi / 2))
    # три опорных пилона
    for i in range(3):
        a = i * math.pi * 2 / 3 + 0.4
        px, py = math.cos(a) * 17.0, math.sin(a) * 17.0
        box((7.0, 9.0, 118.0), (px, py, 71.0), shell, bevel=0.45, rot=(0, 0, -a))
        box((2.4, 1.2, 100.0), (math.cos(a) * 20.4, math.sin(a) * 20.4, 72.0), panel, bevel=0.2, rot=(0, 0, -a))
        for z in (30, 58, 86, 114, 126):
            box((8.2, 10.2, 1.1), (px, py, z), steel, bevel=0.2, rot=(0, 0, -a))
        box((0.8, 1.4, 92.0), (math.cos(a + 0.11) * 21.8, math.sin(a + 0.11) * 21.8, 74.0), glow,
            bevel=0.12, rot=(0, 0, -a))
        box((0.8, 1.4, 92.0), (math.cos(a - 0.11) * 21.8, math.sin(a - 0.11) * 21.8, 74.0), panel,
            bevel=0.12, rot=(0, 0, -a))
    # центральный ствол (18..168)
    cone(19.0, 11.0, 150.0, (0, 0, 93.0), shell, verts=10, bevel=0.35)
    for z, r in ((26, 19.6), (42, 18.3), (60, 17.0), (82, 15.8), (104, 14.9), (126, 13.7), (146, 12.8), (160, 11.8)):
        torus(r, 0.35, (0, 0, z), steel, rot=(math.pi / 2, 0, 0), major_seg=12, minor_seg=4)
    for i in range(10):
        a = i * math.pi * 2 / 10 + 0.1
        for z in (36, 68, 90, 120, 140):
            r = 19.0 - 8.0 * (z - 18) / 150.0 + 0.25
            box((1.6, 1.2, 5.2), (math.cos(a) * r, math.sin(a) * r, z), panel, bevel=0.2, rot=(0, 0, -a))
        for z in (48, 78, 110, 134, 154):
            r = 19.0 - 8.0 * (z - 18) / 150.0 + 0.3
            box((0.7, 0.9, 1.4), (math.cos(a + 0.22) * r, math.sin(a + 0.22) * r, z), glow,
                bevel=0.12, rot=(0, 0, -(a + 0.22)))
    # верхняя корона (168..206)
    cone(15.2, 0.5, 38.0, (0, 0, 187.0), shell_d, verts=8, rot=(0, 0, math.pi / 8), smooth=False)
    for z, r in ((172, 13.6), (181, 10.8), (190, 7.8), (198, 4.5)):
        torus(r, 0.28, (0, 0, z), steel, rot=(math.pi / 2, 0, 0), major_seg=10, minor_seg=4)
    for i in range(4):
        a = i * math.pi / 2 + math.pi / 8
        box((1.2, 0.9, 32.0), (math.cos(a) * 8.4, math.sin(a) * 8.4, 185.0), panel, bevel=0.15, rot=(0, 0, -a))
    return join_export('city17_citadel')


def city17_checkpoint():
    reset(67)
    dark = mat('cp_dark', '#252d36', 0.55, 0.45)
    steel = mat('cp_steel', '#3b4651', 0.48, 0.55)
    panel = mat('cp_panel', '#1a222b', 0.6, 0.35)
    glow = mat('cp_glow', '#63d4ff', 0.35, 0, emit='#2fa7d8', emit_strength=2.0)
    white = mat('cp_white', '#f0f4f8', 0.4, 0, emit='#fff4d8', emit_strength=1.8)
    # пилоны (x = ±9.4, высота 13)
    for sx in (-1, 1):
        x = sx * 9.4
        box((1.35, 1.15, 13.0), (x, 0, 6.5), dark, bevel=0.12)
        box((1.75, 1.55, 0.6), (x, 0, 0.3), steel, bevel=0.1)
        box((1.55, 1.35, 0.4), (x, 0, 12.95), steel, bevel=0.08)
        # светящиеся вставки с внутренней и лицевой сторон
        box((0.16, 0.06, 10.4), (x - sx * 0.62, -0.62, 6.4), glow, bevel=0.04)
        box((0.16, 0.06, 7.0), (x, -0.63, 8.4), glow, bevel=0.04)
        for z in (2.2, 5.0, 9.8, 11.8):
            box((1.5, 1.36, 0.28), (x, 0, z), steel, bevel=0.06)
        box((0.9, 0.25, 0.45), (x - sx * 0.2, -0.72, 10.8), white, bevel=0.05)
    # балка и ферменные раскосы
    box((20.6, 1.15, 1.15), (0, 0, 12.5), dark, bevel=0.12)
    box((20.2, 0.25, 0.25), (0, -0.66, 13.25), steel, bevel=0.05)
    box((20.2, 0.25, 0.25), (0, -0.66, 11.75), steel, bevel=0.05)
    for x in (-6.8, -4.4, -2.2, 0.0, 2.2, 4.4, 6.8):
        box((0.16, 0.2, 1.4), (x, -0.42, 12.5), steel, bevel=0.04)
        box((0.24, 0.3, 0.24), (x, -0.58, 12.5), glow, bevel=0.05)
    for sx in (-1, 1):
        box((3.2, 0.24, 0.24), (sx * 7.25, -0.42, 13.1), steel, bevel=0.05, rot=(0, sx * 0.55, 0))
        box((3.2, 0.24, 0.24), (sx * 7.25, -0.42, 11.9), steel, bevel=0.05, rot=(0, -sx * 0.55, 0))
    # верхняя надстройка со сканерами
    box((11.0, 1.8, 0.5), (0, 0.1, 13.55), steel, bevel=0.1)
    for x in (-4.2, -1.4, 1.4, 4.2):
        box((0.65, 0.65, 0.5), (x, 0.0, 13.95), panel, bevel=0.08)
        box((0.3, 0.16, 0.16), (x, -0.42, 13.95), glow, bevel=0.04)
    # опоры под балкой
    for sx in (-1, 1):
        box((1.6, 1.0, 1.2), (sx * 7.2, 0.0, 11.85), dark, bevel=0.1, rot=(0, 0, sx * 0.35))
    return join_export('city17_checkpoint')


def ravenholm_church():
    reset(68)
    stone = mat('rc_stone', '#77716a', 0.94)
    stone_d = mat('rc_plinth', '#55514b', 0.95)
    trim = mat('rc_trim', '#8f887d', 0.9)
    roofm = mat('rc_roof', '#322d29', 0.9)
    slate = mat('rc_slate', '#403b36', 0.86)
    gold = mat('rc_gold', '#9a7a32', 0.45, 0.45)
    wood = mat('rc_door', '#2a211b', 0.9)
    glass = mat('rc_glass', '#ffb45a', 0.32, 0, emit='#ff9a3c', emit_strength=1.6)
    glass_d = mat('rc_glass_dark', '#15110d', 0.2, 0.1)
    # Неф: центр в glTF z=+3 → Blender y=−3, размеры 16 x 10 x 26
    cy = -3.0
    box((16.3, 26.3, 0.6), (0, cy, 0.3), stone_d, bevel=0.12)
    box((16.0, 26.0, 10.0), (0, cy, 5.0), stone, bevel=0.12)
    box((16.5, 26.5, 0.35), (0, cy, 10.1), trim, bevel=0.08)
    prism_gable(16.0, 26.0, 8.5, (0, cy, 10.2), stone)
    ang = math.atan2(8.5, 8.0)
    slope = math.hypot(8.0, 8.5) + 0.45
    for sx in (-1, 1):
        box((slope, 28.5, 0.32), (sx * 4.0, cy, 10.2 + 4.25 + 0.2), roofm, bevel=0.08, rot=(0, sx * ang, 0))
        # контрфорсы
        for by in (-12.5, -8.0, -3.5, 1.0, 5.5, 10.0):
            box((0.9, 1.2, 7.2), (sx * 8.2, cy + by, 3.6), trim, bevel=0.08)
            box((0.7, 1.0, 2.2), (sx * 8.45, cy + by, 8.1), trim, bevel=0.06)
    # высокие окна с тёплым светом по бокам
    for sx in (-1, 1):
        for by in (-10.5, -2.5, 5.5):
            box((0.16, 2.3, 4.8), (sx * 8.04, cy + by, 5.4), trim, bevel=0.05)
            box((0.1, 1.7, 4.1), (sx * 8.13, cy + by, 5.4), glass)
            box((0.16, 2.1, 0.2), (sx * 8.1, cy + by, 7.9), trim, bevel=0.04)
            box((0.14, 0.12, 4.1), (sx * 8.16, cy + by, 5.4), stone_d)
            box((0.14, 1.7, 0.12), (sx * 8.16, cy + by, 6.2), stone_d)
    # главный фасад (glTF +Z = Blender −Y для нефа): роза и портал
    fy = cy - 13.06
    cyl(2.7, 0.22, (0, fy, 12.2), trim, verts=18, rot=(math.pi / 2, 0, 0))
    cyl(2.2, 0.26, (0, fy - 0.04, 12.2), glass, verts=18, rot=(math.pi / 2, 0, 0))
    for a in (0, 45, 90, 135):
        box((0.22, 0.14, 4.6), (0, fy - 0.18, 12.2), stone_d, rot=(0, math.radians(a), 0))
    box((3.4, 0.3, 4.6), (0, fy, 2.5), trim, bevel=0.1)
    box((2.7, 0.2, 4.0), (0, fy - 0.12, 2.3), wood, bevel=0.08)
    box((3.8, 0.9, 0.3), (0, fy - 0.45, 5.2), roofm, bevel=0.08, rot=(0.2, 0, 0))
    # Башня: glTF z=−12 → Blender y=+12, 7x7, высота 24
    ty = 12.0
    box((7.7, 7.7, 0.8), (0, ty, 0.4), stone_d, bevel=0.12)
    box((7.0, 7.0, 24.0), (0, ty, 12.0), stone, bevel=0.12)
    for z in (5.0, 11.0, 16.0, 23.2):
        box((7.5, 7.5, 0.45), (0, ty, z), trim, bevel=0.08)
    box((8.0, 8.0, 0.5), (0, ty, 24.2), trim, bevel=0.1)
    # звонница: проёмы на 4 стороны
    for side in range(4):
        a = side * math.pi / 2
        ox, oy = math.sin(a), math.cos(a)
        for off in (-0.95, 0.95):
            cx = ox * 3.52 + (off * math.cos(a) if side % 2 == 0 else 0)
            cyy = ty + oy * 3.52 + (off * math.sin(a) if side % 2 == 0 else 0)
            if side % 2 == 0:
                box((0.9, 0.14, 2.6), (cx, cyy, 20.2), glass_d, bevel=0.05)
                box((0.3, 0.16, 1.5), (cx, cyy - 0.08, 20.2), wood)
            else:
                box((0.14, 0.9, 2.6), (cx, cyy, 20.2), glass_d, bevel=0.05)
                box((0.16, 0.3, 1.5), (cx + 0.08, cyy, 20.2), wood)
    # часы-медальон и вход в башню (наружная сторона +Y)
    cyl(1.25, 0.2, (0, ty + 3.58, 13.6), trim, verts=16, rot=(math.pi / 2, 0, 0))
    cyl(0.92, 0.24, (0, ty + 3.64, 13.6), glass, verts=16, rot=(math.pi / 2, 0, 0))
    box((2.6, 0.3, 4.4), (0, ty + 3.55, 2.1), trim, bevel=0.1)
    box((2.0, 0.2, 3.7), (0, ty + 3.68, 1.9), wood, bevel=0.08)
    box((3.2, 1.0, 0.3), (0, ty + 3.95, 4.75), roofm, bevel=0.08, rot=(-0.2, 0, 0))
    for sx in (-1, 1):
        box((1.2, 1.2, 3.0), (sx * 3.4, ty, 25.2), trim, bevel=0.1)
    # шпиль и крест
    cone(5.2, 0.12, 10.0, (0, ty, 29.5), slate, verts=4, rot=(0, 0, math.pi / 4), smooth=False)
    box((0.26, 0.26, 3.4), (0, ty, 35.9), gold, bevel=0.04)
    box((1.9, 0.26, 0.26), (0, ty, 36.2), gold, bevel=0.04)
    return join_export('ravenholm_church')


def ravenholm_sawmill():
    reset(69)
    wood = mat('sm_wood', '#7a6650', 0.94)
    wood_d = mat('sm_wood_dark', '#3f342a', 0.96)
    wood_l = mat('sm_wood_light', '#9a7c58', 0.92)
    roofm = mat('sm_roof', '#3a3028', 0.9)
    dark = mat('sm_dark', '#120e0b', 0.95)
    blade = mat('sm_blade', '#b9c4ce', 0.3, 0.75)
    glass = mat('sm_glass', '#ffb45a', 0.3, 0, emit='#ff9a3c', emit_strength=1.4)
    # корпус 14 x 5.5 x 9, вход на glTF +Z (Blender −Y)
    box((14.2, 9.2, 0.5), (0, 0, 0.25), wood_d, bevel=0.1)
    box((14.0, 9.0, 5.5), (0, 0, 2.9), wood, bevel=0.14)
    prism_gable(16.0, 10.0, 3.6, (0, 0, 5.65), roofm)
    ang = math.atan2(3.6, 8.0)
    slope = math.hypot(8.0, 3.6) + 0.35
    for sx in (-1, 1):
        box((slope, 10.8, 0.24), (sx * 4.0, 0, 5.65 + 1.8 + 0.14), roofm, bevel=0.07, rot=(0, sx * ang, 0))
    # фахверк на фасаде
    for x in (-6.4, -3.2, 3.2, 6.4):
        box((0.22, 0.16, 5.1), (x, -4.56, 2.9), wood_d, bevel=0.04)
    for z in (1.0, 4.6):
        box((13.9, 0.16, 0.24), (0, -4.56, z), wood_d, bevel=0.04)
    for sx in (-1, 1):
        box((0.16, 8.9, 0.22), (sx * 6.96, 0, 4.6), wood_d, bevel=0.04)
        for y in (-3.0, 0.0, 3.0):
            box((0.16, 0.22, 5.1), (sx * 6.98, y, 2.9), wood_d, bevel=0.04)
    # тёмный проём (оставляем место для вращающейся пилы приложения у x=2.8)
    box((7.2, 0.14, 3.3), (-1.0, -4.58, 2.1), dark, bevel=0.05)
    box((7.8, 0.22, 0.3), (-1.0, -4.64, 3.85), wood_l, bevel=0.06)
    for x in (-4.0, -1.0, 2.0):
        box((0.2, 0.2, 3.3), (x, -4.62, 2.1), wood_d, bevel=0.04)
    # окна на боковых стенах
    for sx in (-1, 1):
        for y in (-2.2, 1.8):
            box((0.14, 1.15, 1.35), (sx * 7.02, y, 3.1), wood_d, bevel=0.04)
            box((0.1, 0.86, 1.05), (sx * 7.1, y, 3.1), glass, bevel=0.02)
    # штабель брёвен перед пилорамой слева (локальный x≈−4.4, z≈2.2)
    for layer in range(3):
        for k in range(2):
            if layer == 2 and k == 1:
                continue
            cyl(0.34, 5.6, (-4.4 + (k - 0.5) * 0.7, -5.6, 0.62 + layer * 0.6), wood_l if (layer + k) % 2 else wood_d,
                verts=10, rot=(0, math.pi / 2, 0))
            cyl(0.26, 0.04, (-4.4 + (k - 0.5) * 0.7 - 2.83, -5.6, 0.62 + layer * 0.6),
                mat('sm_log_end', '#c9a06b', 0.85), verts=10, rot=(0, math.pi / 2, 0))
    # навес над штабелем и труба
    box((6.4, 3.0, 0.18), (-4.4, -5.4, 3.3), roofm, bevel=0.06, rot=(0.18, 0, 0))
    for x in (-7.4, -1.4):
        cyl(0.12, 3.3, (x, -6.7, 1.65), wood_d, verts=8)
    box((1.3, 1.3, 5.5), (4.6, 1.6, 9.1), wood_d, bevel=0.1)
    box((1.6, 1.6, 0.3), (4.6, 1.6, 12.0), roofm, bevel=0.08)
    # блок пилы (неподвижная станина; диск вращает приложение)
    box((0.5, 0.5, 2.2), (2.8, -4.2, 1.1), wood_d, bevel=0.08)
    box((2.4, 1.2, 0.25), (2.8, -4.2, 2.25), wood_l, bevel=0.06)
    return join_export('ravenholm_sawmill')
