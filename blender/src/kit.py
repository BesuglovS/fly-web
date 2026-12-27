"""Общие помощники процедурного моделирования пилотных ассетов (Blender 5.x)."""
import bpy
import math
import os
import random
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, 'public', 'assets', 'models')
os.makedirs(OUT, exist_ok=True)

_rng = random.Random(1)
_mats = {}


def rnd():
    return _rng.random()


def srgb(c):
    c = c / 255.0
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_rgb(h):
    h = h.lstrip('#')
    return (srgb(int(h[0:2], 16)), srgb(int(h[2:4], 16)), srgb(int(h[4:6], 16)))


def reset(seed=1):
    global _rng, _mats
    bpy.ops.wm.read_factory_settings(use_empty=True)
    _rng = random.Random(seed)
    _mats = {}


def mat(name, color, rough=0.75, metal=0.0, emit=None, emit_strength=0.0):
    if name in _mats:
        return _mats[name]
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = m.node_tree.nodes.get('Principled BSDF')
    r, g, b = hex_rgb(color)
    bsdf.inputs['Base Color'].default_value = (r, g, b, 1.0)
    bsdf.inputs['Roughness'].default_value = rough
    bsdf.inputs['Metallic'].default_value = metal
    if emit:
        er, eg, eb = hex_rgb(emit)
        bsdf.inputs['Emission Color'].default_value = (er, eg, eb, 1.0)
        bsdf.inputs['Emission Strength'].default_value = emit_strength
    _mats[name] = m
    return m


def _finish(obj, material):
    if material is not None:
        obj.data.materials.append(material)
    return obj


def box(size, loc, material, bevel=0.0, rot=(0, 0, 0), name='box', smooth=False):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc, rotation=rot)
    o = bpy.context.object
    o.name = name
    o.scale = size
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    if bevel > 0:
        b = o.modifiers.new('Bevel', 'BEVEL')
        b.width = min(bevel, min(size) * 0.28)
        b.segments = 2
        b.limit_method = 'ANGLE'
        b.angle_limit = math.radians(35)
        bpy.context.view_layer.objects.active = o
        bpy.ops.object.modifier_apply(modifier=b.name)
    if smooth:
        for p in o.data.polygons:
            p.use_smooth = True
    return _finish(o, material)


def cone(radius1, radius2, depth, loc, material, verts=10, rot=(0, 0, 0), name='cone', bevel=0.0, smooth=True):
    bpy.ops.mesh.primitive_cone_add(vertices=verts, radius1=radius1, radius2=radius2,
                                   depth=depth, end_fill_type='NGON', location=loc, rotation=rot)
    o = bpy.context.object
    o.name = name
    if smooth:
        for p in o.data.polygons:
            p.use_smooth = abs(p.normal.z) < 0.85
    if bevel > 0:
        b = o.modifiers.new('Bevel', 'BEVEL')
        b.width = bevel
        b.segments = 2
        b.limit_method = 'ANGLE'
        b.angle_limit = math.radians(40)
        bpy.context.view_layer.objects.active = o
        bpy.ops.object.modifier_apply(modifier=b.name)
    return _finish(o, material)


def cyl(radius, depth, loc, material, verts=10, rot=(0, 0, 0), name='cyl', bevel=0.0):
    return cone(radius, radius, depth, loc, material, verts=verts, rot=rot, name=name, bevel=bevel)


def ico(radius, loc, material, subdiv=2, scale=(1, 1, 1), name='ico', smooth=True, jitter=0.0):
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=subdiv, radius=radius, location=loc)
    o = bpy.context.object
    o.name = name
    if jitter:
        for v in o.data.vertices:
            v.co *= 1.0 + (rnd() - 0.5) * jitter
    o.scale = scale
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    if smooth:
        for p in o.data.polygons:
            p.use_smooth = True
    return _finish(o, material)


def torus(major, minor, loc, material, rot=(0, 0, 0), major_seg=16, minor_seg=6, name='torus'):
    bpy.ops.mesh.primitive_torus_add(major_radius=major, minor_radius=minor,
                                     major_segments=major_seg, minor_segments=minor_seg,
                                     location=loc, rotation=rot)
    o = bpy.context.object
    o.name = name
    for p in o.data.polygons:
        p.use_smooth = True
    return _finish(o, material)


def prism_gable(width, depth, height, loc, material, name='gable'):
    """Двускатная призма: конёк вдоль Y, основание width x depth в плоскости X-Y."""
    w, d, h = width, depth, height
    verts = [(-w / 2, -d / 2, 0), (w / 2, -d / 2, 0), (0, -d / 2, h),
             (-w / 2, d / 2, 0), (w / 2, d / 2, 0), (0, d / 2, h)]
    faces = [(0, 2, 1), (3, 4, 5), (0, 3, 5, 2), (1, 2, 5, 4), (0, 1, 4, 3)]
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    o = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(o)
    o.location = loc
    return _finish(o, material)


def make_mesh(verts, faces, loc, material, name='mesh'):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    o = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(o)
    o.location = loc
    return _finish(o, material)


def join_export(name, cast_shadow=True):
    """Применяет модификаторы/трансформы, объединяет сцену в один меш и пишет GLB."""
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    if not meshes:
        raise RuntimeError('asset %s: no meshes' % name)
    bpy.ops.object.select_all(action='DESELECT')
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    for o in meshes:
        bpy.context.view_layer.objects.active = o
        for m in list(o.modifiers):
            try:
                bpy.ops.object.modifier_apply(modifier=m.name)
            except Exception:
                pass
    bpy.ops.object.select_all(action='DESELECT')
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.join()
    obj = bpy.context.object
    obj.name = name
    obj.data.name = name
    # Нормализуем начало координат в (0,0,0) — ассет ставится «на землю».
    # (Трансформы уже применены, поэтому вершины в мировых координатах.)
    obj.location = (0, 0, 0)
    tris = sum(max(1, len(p.vertices) - 2) for p in obj.data.polygons)
    out = os.path.join(OUT, name + '.glb')
    bpy.ops.export_scene.gltf(
        filepath=out, export_format='GLB', use_selection=False,
        export_apply=True, export_yup=True, export_cameras=False, export_lights=False,
        export_animations=False, export_materials='EXPORT', export_extras=False,
        export_normals=True, export_tangents=False,
    )
    print('ASSET %s tris=%d bytes=%d' % (name, tris, os.path.getsize(out)))
    reset(1)
    return out
