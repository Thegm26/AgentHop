"""Generate Nora's editable Blender scene, runtime GLB, and still poster."""

import math
import sys
from pathlib import Path

import bpy
from mathutils import Vector

OUT = Path(__file__).resolve().parent
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 30


def material(name, hex_color, roughness=.76, glow=0):
    def linear(channel):
        srgb = int(channel, 16) / 255
        return ((srgb + .055) / 1.055) ** 2.4 if srgb > .04045 else srgb / 12.92

    color = tuple(linear(hex_color[i:i+2]) for i in (0, 2, 4)) + (1,)
    mat = bpy.data.materials.new(name)
    mat.diffuse_color = color
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Base Color'].default_value = color
    shader.inputs['Roughness'].default_value = roughness
    shader.inputs['Emission Color'].default_value = color
    shader.inputs['Emission Strength'].default_value = glow
    return mat


forest = material('Forest green clay', '327c5b')
shoe = material('Evergreen soles', '25694f')
ivory = material('Warm oatmeal felt', 'fff1cd')
ink = material('Deep green embroidery', '15372a')
blush = material('Apricot cheeks', 'efa378')
lime = material('Pear fabric inserts', 'd5e897', glow=.12)
honey = material('Honey lantern', 'ffb75a', .56, .42)
chest = material('Chest lamp', 'd5e897', glow=.12)
ears = material('Listening ear inserts', 'd5e897', glow=.12)
glint = material('Eye catchlights', 'fff8db', glow=.3)
tongue = material('Smile lining', 'd77b68')
parts = {}


def finish(obj, name, mat, joint):
    obj.name = name
    obj.data.materials.append(mat)
    if obj.type == 'MESH':
        for face in obj.data.polygons:
            face.use_smooth = True
    parts[obj] = joint
    return obj


def oval(name, at, size, mat, joint, exponent=1, angle=0):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=32, ring_count=24, location=at)
    obj = bpy.context.object
    for vertex in obj.data.vertices:
        for i in range(3):
            value = vertex.co[i]
            vertex.co[i] = math.copysign(abs(value) ** exponent, value) * size[i]
    obj.rotation_euler.y = math.radians(angle)
    return finish(obj, name, mat, joint)


def piping(name, points, radius, mat, joint):
    curve = bpy.data.curves.new(name, 'CURVE')
    curve.dimensions = '3D'
    curve.bevel_depth = radius
    curve.bevel_resolution = 4
    curve.resolution_u = 16
    curve.use_fill_caps = True
    spline = curve.splines.new('BEZIER')
    spline.bezier_points.add(len(points)-1)
    for control, point in zip(spline.bezier_points, points):
        control.co = point
        control.handle_left_type = control.handle_right_type = 'AUTO'
    obj = bpy.data.objects.new(name, curve)
    scene.collection.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.select_all(action='DESELECT')
    obj.select_set(True)
    bpy.ops.object.convert(target='MESH')
    return finish(bpy.context.object, name, mat, joint)


oval('Soft torso', (0, .05, .69), (.64, .48, .60), forest, 'Body')
oval('Belly bib', (0, -.38, .68), (.47, .19, .45), ivory, 'Body')
oval('Chest bezel', (0, -.565, .79), (.149, .048, .149), shoe, 'Body')
oval('Chest insert', (0, -.602, .79), (.107, .026, .107), chest, 'Body')

# One folded shin crosses the foreground in front of the tucked foot.
oval('Far knee', (.42, -.14, .29), (.44, .44, .26), forest, 'Seat', .88, -15)
oval('Far ankle', (.34, -.41, .18), (.32, .24, .135), ivory, 'Seat', .93, -10)
oval('Tucked boot', (.61, -.49, .21), (.32, .34, .18), shoe, 'Seat', .86, -13)
oval('Near knee', (-.49, -.21, .29), (.47, .46, .28), forest, 'Seat', .91, 13)
piping('Crossed ivory shin', [(-.55,-.43,.34), (-.33,-.60,.31), (-.07,-.67,.17), (.23,-.57,.14), (.49,-.40,.23)], .105, ivory, 'Seat')
oval('Near boot', (-.44, -.62, .26), (.37, .27, .20), shoe, 'Seat', .87, 18)

for side, sign in [('L', -1), ('R', 1)]:
    joint = f'Mitt.{side}'
    oval(f'{side} sleeve', (sign*.61, -.08, .73), (.21,.24,.39), forest, joint, .95, sign*-27)
    oval(f'{side} mitten', (sign*.75, -.25, .48), (.24,.24,.18), forest, joint, .9, sign*-16)
    oval(f'{side} thumb', (sign*.62, -.37, .53), (.119,.121,.11), forest, joint)

oval('Helmet', (0,.025,1.64), (1.01,.68,.69), forest, 'Head', .82)
oval('Ivory faceplate', (0,-.485,1.58), (.858,.337,.535), ivory, 'Head', .79)
for side, sign in [('L', -1), ('R', 1)]:
    oval(f'{side} ear cushion', (sign*.964,-.075,1.57), (.213,.308,.32), shoe, 'Head', .92, sign*12)
    oval(f'{side} pear insert', (sign*1.019,-.29,1.58), (.116,.123,.209), ears, 'Head', .91, sign*12)
    joint = f'Eye.{side}'
    oval(f'{side} eye', (sign*.287,-.815,1.625), (.087,.045,.112), ink, joint)
    oval(f'{side} catchlight', (sign*.287-.024,-.855,1.665), (.023,.012,.025), glint, joint)
    oval(f'{side} cheek', (sign*.54,-.773,1.438), (.128,.023,.060), blush, 'Head', .94, sign*11)

piping('Happy smile', [(-.129,-.809,1.437), (-.07,-.831,1.392),
                       (0,-.836,1.382), (.07,-.831,1.392), (.129,-.809,1.437)], .022, ink, 'Head')
oval('Open mouth', (0,-.841,1.382), (.122,.031,.087), ink, 'Mouth', .96)
oval('Tongue', (0,-.865,1.352), (.057,.011,.024), tongue, 'Mouth')
piping('Spring stalk', [(0,.02,2.24),(-.035,.035,2.42),(-.035,.038,2.51)], .058, shoe, 'Antenna')
oval('Honey antenna bulb', (-.035,.038,2.59), (.171,.166,.176), honey, 'Antenna')

joints = {
    'Seat': (None, (0,0,.2)),
    'Body': ('Seat', (0,0,.40)),
    'Head': ('Body', (0,.02,1.12)),
    'Antenna': ('Head', (0,.02,2.24)),
    'Mitt.L': ('Body', (-.44,-.04,.94)),
    'Mitt.R': ('Body', (.44,-.04,.94)),
    'Eye.L': ('Head', (-.287,-.815,1.625)),
    'Eye.R': ('Head', (.287,-.815,1.625)),
    'Mouth': ('Head', (0,-.838,1.426)),
}
rig = bpy.data.objects.new('Nora puppet rig', bpy.data.armatures.new('Nora puppet bones'))
scene.collection.objects.link(rig)
bpy.context.view_layer.objects.active = rig
bpy.ops.object.mode_set(mode='EDIT')
for name, (parent, pivot) in joints.items():
    bone = rig.data.edit_bones.new(name)
    bone.head = pivot
    bone.tail = Vector(pivot) + Vector((0,0,.2))
    if parent:
        bone.parent = rig.data.edit_bones[parent]
bpy.ops.object.mode_set(mode='OBJECT')
for obj, joint in parts.items():
    obj.parent = rig
    weights = obj.vertex_groups.new(name=joint)
    weights.add(list(range(len(obj.data.vertices))), 1, 'REPLACE')
    deformer = obj.modifiers.new('Nora rig', 'ARMATURE')
    deformer.object = rig
bpy.context.view_layer.update()
for bone in rig.pose.bones:
    bone.rotation_mode = 'XYZ'
rig.pose.bones['Mouth'].scale = (.04,.04,.04)


def view(camera_at, file, keep_studio=False):
    camera = bpy.data.objects.new('Portrait camera', bpy.data.cameras.new('Portrait camera'))
    scene.collection.objects.link(camera)
    camera.location = camera_at
    camera.rotation_euler = (Vector((0,0,1.34)) - camera.location).to_track_quat('-Z','Y').to_euler()
    camera.data.type = 'ORTHO'
    camera.data.ortho_scale = 3.04
    scene.camera = camera
    for name, location, energy, size, color in [
        ('Warm key', (-3,-4,5), 330, 4, (1,.87,.70)),
        ('Soft fill', (3,-4,2.6), 145, 3, (.75,.92,1)),
        ('Rim', (1,3,4), 390, 2.8, (1,.90,.63)),
    ]:
        lamp = bpy.data.lights.new(name, 'AREA')
        lamp.energy, lamp.shape, lamp.size, lamp.color = energy, 'DISK', size, color
        light = bpy.data.objects.new(name, lamp)
        scene.collection.objects.link(light)
        light.location = location
        light.rotation_euler = (Vector((0,0,1.3))-light.location).to_track_quat('-Z','Y').to_euler()
    scene.world = bpy.data.worlds.new('Studio fill')
    scene.world.use_nodes = True
    scene.world.node_tree.nodes['Background'].inputs[0].default_value = (.20,.20,.20,1)
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 72
    scene.cycles.use_denoising = False
    scene.render.resolution_x = scene.render.resolution_y = 480
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.view_settings.view_transform = 'AgX'
    scene.render.filepath = str(file)
    bpy.ops.render.render(write_still=True)
    for obj in list(scene.objects):
        if not keep_studio and obj.type in {'LIGHT', 'CAMERA'}:
            bpy.data.objects.remove(obj, do_unlink=True)


if '--preview' in sys.argv:
    preview = Path(sys.argv[-1])
    preview.mkdir(parents=True, exist_ok=True)
    view((.30,-7,2.74), preview/'nora-front.png')
    view((3.45,-7,3.15), preview/'nora-three-quarter.png')
    sys.exit(0)


def rotation(x=0, y=0, z=0):
    return tuple(map(math.radians, (x, y, z)))


# Each clip owns its neutral pose and blends cleanly into another state.
NEUTRAL = {
    'Seat': {},
    'Body': {},
    'Head': {},
    'Antenna': {},
    'Mitt.L': {},
    'Mitt.R': {},
    'Eye.L': {},
    'Eye.R': {},
    'Mouth': {'scale': (.04,.04,.04)},
}


def turns(*poses):
    return {frame: {'rotation_euler': rotation(*angles)} for frame, angles in poses}


def scales(*poses):
    return {frame: {'scale': scale} for frame, scale in poses}


def blink(at):
    return scales((at-2,(1,1,1)), (at,(1,.07,1)), (at+3,(1,1,1)))


def clip(name, duration, choreography):
    track_data = rig.animation_data_create()
    action = bpy.data.actions.new(name)
    track_data.action = action
    for joint, baseline in NEUTRAL.items():
        bone = rig.pose.bones[joint]
        poses = choreography.get(joint, {})
        for frame in sorted({1, duration, *poses}):
            values = baseline | poses.get(frame, {})
            bone.rotation_euler = values.get('rotation_euler', (0,0,0))
            bone.scale = values.get('scale', (1,1,1))
            bone.keyframe_insert('rotation_euler', frame=frame, group=joint)
            bone.keyframe_insert('scale', frame=frame, group=joint)
    for channel in action.fcurves:
        for key in channel.keyframe_points:
            key.handle_left_type = key.handle_right_type = 'AUTO_CLAMPED'
    track_data.action = None
    track = track_data.nla_tracks.new()
    track.strips.new(name, 1, action)
    track.name = name
    track.mute = True


clip('Idle', 168, {
    'Body': scales((44,(1.012,1.027,1.012)), (108,(1.005,1.010,1.005))),
    'Head': turns((47,(-2,0,-1)), (97,(1,0,1.4)), (138,(-.8,0,0))),
    'Antenna': turns((54,(-4,0,-3)), (99,(1,0,2))),
    'Eye.L': blink(99), 'Eye.R': blink(99),
})
clip('Idle Curious', 136, {
    'Head': turns((42,(-1,-6,-5)), (75,(1,-3,-5)), (106,(2,1,2))),
    'Antenna': turns((52,(1,0,5)), (96,(-3,0,-2))),
    'Eye.L': blink(104), 'Eye.R': blink(104),
})
clip('Listening', 140, {
    'Head': turns((1,(-2,3,-4)), (46,(-4,1,-5)), (103,(-2,4,-3)), (140,(-2,3,-4))),
    'Eye.L': blink(81), 'Eye.R': blink(81),
    'Antenna': turns((52,(-3,0,3)), (107,(1,0,0))),
})


def speech(name, beats, emphasis):
    clip(name, 90, {
        'Head': turns((1,(0,-2,2)), (21,(-4,-2,3)), (46,(1,3,-1)), (65,(-3,1,2)), (90,(0,-2,2))),
        'Mouth': scales(*[(frame,(width,height,1)) for frame,width,height in beats]),
        'Antenna': turns((27,(-3,1,4)), (53,(2,0,-3)), (72,(-2,0,2))),
        'Mitt.L': turns((11,(2,0,0)), (27,(emphasis,1,-9)), (56,(5,0,-3))),
        'Eye.L': blink(57), 'Eye.R': blink(57),
    })


speech('Speaking', [(1,.7,.14),(8,.76,.53),(14,.93,.87),(20,.71,.22),
                    (28,.73,.60),(36,.85,.77),(44,.73,.16),(50,.88,.72),
                    (59,.68,.38),(67,.92,.78),(76,.78,.42),(90,.7,.14)], -13)
speech('Speaking Soft', [(1,.7,.14),(10,.87,.80),(16,.78,.43),(23,.68,.18),
                         (31,.84,.59),(40,.73,.19),(48,.90,.69),(60,.71,.21),
                         (68,.83,.62),(78,.84,.57),(90,.7,.14)], -7)

clip('Working', 156, {
    'Head': turns((1,(5,-6,5)), (42,(9,-7,7)), (69,(6,-4,5)),
                  (105,(3,1,3)), (128,(6,-3,6)), (156,(5,-6,5))),
    'Mitt.R': turns((1,(-8,-9,10)), (45,(-21,-10,17)), (78,(-19,-8,16)),
                    (110,(-9,-7,11)), (156,(-8,-9,10))),
    'Antenna': turns((49,(4,0,-4)), (109,(-3,0,1))),
    'Eye.L': blink(112), 'Eye.R': blink(112),
})

# Restore the portrait pose before saving and exporting.
scene.frame_set(1)
for joint in rig.pose.bones:
    joint.rotation_euler = (0,0,0)
    joint.scale = NEUTRAL[joint.name].get('scale', (1,1,1))
bpy.context.view_layer.update()
if '--stills' in sys.argv:
    destination = Path(sys.argv[-1])
    destination.mkdir(parents=True, exist_ok=True)
    view((.30,-7,2.74), destination/'nora-front.png')
    view((3.45,-7,3.15), destination/'nora-three-quarter.png')
else:
    bpy.ops.export_scene.gltf(
        filepath=str(OUT/'nora.glb'), export_format='GLB', export_animation_mode='NLA_TRACKS',
        export_frame_step=1, export_optimize_animation_size=True,
    )
    view((.30,-7,2.74), OUT/'nora-poster.png', keep_studio=True)
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(OUT/'nora.blend'), compress=True)
