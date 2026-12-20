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
    segments = 32 if max(size) >= .28 else 20
    bpy.ops.mesh.primitive_uv_sphere_add(segments=segments, ring_count=segments*3//4, location=at)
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


pink = material('Rose satin enamel', 'e794a3', .37)
lip = material('Rose shell edge', 'b76073', .50)
shell = material('Porcelain trim', 'fff1e2', .43)
peach = material('Peach face', 'f7b39d', .56, .06)
blush = material('Warm cheek tint', 'e69383', .65)
ink = material('Cocoa lash line', '543139', .50)
rose = material('Lip tint', 'a55861', .64)
metal = material('Warm titanium', '625452', .40)
steel = material('Machined titanium', 'a9948d', .34)
pearl = material('Listening ear inserts', 'f7c0c5', .37, .13)
chest = material('Chest lamp', 'f7c0c5', .38, .12)
glass = material('Blue enamel lens', '869bb6', .32)
glint = material('Eye catchlights', 'fff7ee', .30, .36)
iris = material('Glassy blue-grey irises', 'b9c9de', .29)

# The iris image is generated from a radial falloff and a vertical gradient.
# It is packed into the Blender file and embedded as a glTF base-color texture.
size = 96
image = bpy.data.images.new('Iris gradient', size, size, alpha=False)
pixels = []
for row in range(size):
    y = (row + .5) / size
    for col in range(size):
        x = (col + .5) / size
        radius = math.hypot(2*x-1, 2*y-1)
        shade = 1 - min(1, max(0, (radius-.82) / .18)) * .42
        blend = y ** .8
        pupil = max(0, 1 - math.hypot((x-.51)*2, (y-.64)*2) / .54) ** 2
        fleck = .07 if ((col*179 + row*307 + col*row*13) % 521) < 5 else 0
        pixels.extend([min(1, (a*(1-blend)+b*blend)*shade*(1-.63*pupil)+fleck)
                       for a,b in zip((.51,.68,.76), (.17,.23,.33))] + [1])
image.pixels.foreach_set(pixels)
image.pack()
shader = iris.node_tree.nodes.get('Principled BSDF')
texture = iris.node_tree.nodes.new('ShaderNodeTexImage')
texture.image = image
iris.node_tree.links.new(texture.outputs['Color'], shader.inputs['Base Color'])


def iris_lens(name, x, y, z, joint):
    segments, rings = 48, 10
    vertices = [(0,-.038,0)]
    coords = [(.5,.5)]
    for ring in range(1, rings+1):
        radius = ring/rings
        for segment in range(segments):
            theta = math.tau*segment/segments
            u, v = radius*math.cos(theta), radius*math.sin(theta)
            vertices.append((u*.126,-.038*(1-radius**2),v*.174))
            coords.append(((u+1)/2,(v+1)/2))
    faces = [(0, 1+i, 1+(i+1)%segments) for i in range(segments)]
    for ring in range(1, rings):
        start = 1+(ring-1)*segments
        for i in range(segments):
            j = (i+1)%segments
            faces.append((start+i, start+segments+i, start+segments+j, start+j))
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    uv = mesh.uv_layers.new()
    for loop in mesh.loops:
        uv.data[loop.index].uv = coords[loop.vertex_index]
    obj = bpy.data.objects.new(name, mesh)
    obj.location = (x,y,z)
    scene.collection.objects.link(obj)
    finish(obj, name, iris, joint)


oval('Neck swivel', (0,.012,1.35), (.17,.17,.19), metal, 'Body', .76)
oval('Neck collar', (0,-.006,1.275), (.22,.204,.082), steel, 'Body', .75)
oval('Torso undersuit', (0,.024,.91), (.391,.28,.405), metal, 'Body', .85)
oval('Torso enamel', (0,-.059,.909), (.397,.292,.411), pink, 'Body', .80)
oval('Porcelain chest shield', (0,-.263,.918), (.296,.133,.322), shell, 'Body', .86)
oval('Chest bezel', (0,-.385,.999), (.092,.025,.075), lip, 'Body', .72)
oval('Chest status lens', (0,-.407,1.004), (.065,.018,.048), chest, 'Body', .76)

for side, sign in [('L', -1), ('R', 1)]:
    x = sign*.277
    oval(f'{side} thigh actuator', (x,.018,.52), (.143,.173,.250), metal, 'Seat', .77, sign*15)
    oval(f'{side} knee ferrule', (x+sign*.055,-.008,.421), (.19,.194,.108), steel, 'Seat', .81, sign*10)
    oval(f'{side} boot collar', (x+sign*.065,-.042,.361), (.212,.225,.117), lip, 'Seat', .76)
    oval(f'{side} porcelain boot cuff', (x+sign*.073,-.075,.287), (.225,.260,.141), shell, 'Seat', .78, sign*8)
    oval(f'{side} rose boot', (x+sign*.079,-.108,.164), (.234,.282,.159), pink, 'Seat', .66)
    oval(f'{side} sole seam', (x+sign*.079,-.118,.071), (.235,.281,.036), lip, 'Seat', .64)
    oval(f'{side} heel tread', (x+sign*.079,-.121,.036), (.239,.286,.034), pink, 'Seat', .61)
    oval(f'{side} shin fastener', (x+sign*.074,-.327,.300), (.028,.013,.028), steel, 'Seat')

    joint = f'Mitt.{side}'
    oval(f'{side} shoulder hinge', (sign*.414,.003,1.127), (.128,.142,.133), metal, joint)
    oval(f'{side} shoulder plate', (sign*.448,-.029,1.163), (.139,.146,.114), pink, joint, .76, sign*28)
    oval(f'{side} upper arm servo', (sign*.526,-.004,.995), (.102,.109,.184), steel, joint, .73, sign*35)
    oval(f'{side} elbow seal', (sign*.584,-.013,.891), (.121,.118,.100), metal, joint)
    oval(f'{side} gauntlet', (sign*.647,-.052,.776), (.177,.180,.206), pink, joint, .72, sign*18)
    oval(f'{side} porcelain gauntlet inlay', (sign*.658,-.205,.804), (.092,.036,.125), shell, joint, .70, sign*18)
    oval(f'{side} wrist bearing', (sign*.678,-.071,.602), (.099,.097,.100), metal, joint)
    oval(f'{side} palm', (sign*.732,-.092,.543), (.095,.101,.097), pink, joint, .76)
    for finger in range(3):
        at = (sign*(.703+.037*finger), -.147+.014*finger, .481+.013*finger)
        oval(f'{side} finger joint {finger+1}', at, (.030,.045,.049), metal, joint, .84, sign*19)
        oval(f'{side} finger cap {finger+1}', (at[0]-sign*.009,at[1]-.016,at[2]-.028),
             (.030,.039,.037), pink, joint, .82, sign*25)
    oval(f'{side} thumb cap', (sign*.646,-.152,.520), (.040,.052,.059), pink, joint, .78, sign*-30)

oval('Helmet seam', (0,.024,2.184), (1.001,.593,.776), lip, 'Head', .91)
oval('Domed satin shell', (0,.045,2.219), (1.012,.602,.783), pink, 'Head', .91)
oval('Porcelain brow rim', (0,-.378,2.094), (.790,.276,.586), shell, 'Head', .77)
oval('Recessed face gasket', (0,-.465,2.060), (.720,.239,.528), lip, 'Head', .76)
oval('Peach face sculpt', (0,-.516,2.072), (.680,.275,.492), peach, 'Head', .82)
oval('Forehead lens rim', (0,-.348,2.833), (.252,.106,.106), lip, 'Head', .84)
oval('Forehead lens', (0,-.413,2.842), (.213,.065,.077), glass, 'Head', .88)
oval('Nose', (0,-.788,1.979), (.068,.039,.048), peach, 'Head')
piping('Quiet mouth', [(-.043,-.774,1.837),(0,-.779,1.850),(.043,-.774,1.837)], .009, rose, 'Head')
oval('Open mouth', (0,-.795,1.829), (.072,.026,.057), ink, 'Mouth', .90)
oval('Lower lip interior', (0,-.817,1.807), (.039,.009,.017), rose, 'Mouth')

for side, sign in [('L', -1), ('R', 1)]:
    oval(f'{side} ear gasket', (sign*.939,-.021,2.092), (.225,.289,.422), metal, 'Head', .83, sign*6)
    oval(f'{side} outer earpiece', (sign*.990,-.064,2.097), (.235,.301,.415), pink, 'Head', .80, sign*6)
    oval(f'{side} earpiece enamel', (sign*1.042,-.277,2.096), (.155,.095,.319), pearl, 'Head', .83, sign*6)
    oval(f'{side} earpiece pin', (sign*1.052,-.367,1.929), (.027,.016,.027), steel, 'Head')
    oval(f'{side} hinge recess', (sign*.792,-.302,2.588), (.101,.073,.127), lip, 'Head', .96, sign*-29)
    oval(f'{side} hinge cap', (sign*.802,-.354,2.587), (.069,.038,.090), steel, 'Head', .96, sign*-29)
    oval(f'{side} jaw guard', (sign*.663,-.530,1.707), (.138,.176,.241), pink, 'Head', .78, sign*40)
    oval(f'{side} jaw trim', (sign*.677,-.671,1.729), (.079,.048,.161), shell, 'Head', .82, sign*39)

    joint = f'Eye.{side}'
    x = sign*.269
    oval(f'{side} upper lash', (x,-.770,2.127), (.184,.081,.217), ink, joint, 1, sign*-9)
    oval(f'{side} sclera', (x+sign*.008,-.803,2.114), (.158,.064,.192), shell, joint, 1, sign*-8)
    iris_lens(f'{side} iris', x-sign*.016,-.859,2.111,joint)
    oval(f'{side} large catchlight', (x-sign*.050,-.896,2.205), (.032,.010,.015), glint, joint, 1, sign*-12)
    oval(f'{side} small catchlight', (x+sign*.014,-.890,2.195), (.011,.008,.010), glint, joint)
    piping(f'{side} brow', [(sign*.145,-.754,2.359),(sign*.254,-.752,2.388),
                            (sign*.367,-.726,2.367)], .016, blush, 'Head')
    for dot in range(3):
        oval(f'{side} freckle {dot+1}', (sign*(.386+.028*dot), -.774+.009*dot, 1.939+.012*dot),
             (.009,.008,.009), rose, 'Head')

piping('Offset aerial', [(.41,.104,2.87),(.444,.105,3.015),(.448,.105,3.070)], .035, pink, 'Antenna')
oval('Aerial porcelain tip', (.448,.105,3.071), (.040,.042,.044), shell, 'Antenna')

joints = {
    'Seat': (None, (0,0,.2)),
    'Body': ('Seat', (0,0,.40)),
    'Head': ('Body', (0,.02,1.39)),
    'Antenna': ('Head', (.41,.104,2.87)),
    'Mitt.L': ('Body', (-.414,.003,1.127)),
    'Mitt.R': ('Body', (.414,.003,1.127)),
    'Eye.L': ('Head', (-.269,-.806,2.110)),
    'Eye.R': ('Head', (.269,-.806,2.110)),
    'Mouth': ('Head', (0,-.795,1.850)),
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
    camera.rotation_euler = (Vector((0,0,1.54)) - camera.location).to_track_quat('-Z','Y').to_euler()
    camera.data.type = 'ORTHO'
    camera.data.ortho_scale = 3.38
    scene.camera = camera
    for name, location, energy, size, color in [
        ('Warm key', (-3,-4,5), 330, 4, (1,.94,.88)),
        ('Soft fill', (3,-4,2.6), 145, 3, (.86,.92,1)),
        ('Rim', (1,3,4), 390, 2.8, (1,.91,.86)),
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
    scene.cycles.samples = 32
    scene.render.threads_mode = 'FIXED'
    scene.render.threads = 2
    scene.cycles.use_denoising = False
    scene.render.resolution_x = scene.render.resolution_y = 960
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.view_settings.view_transform = 'AgX'
    scene.render.filepath = str(file)
    if '--skip-poster' not in sys.argv:
        bpy.ops.render.render(write_still=True)
    for obj in list(scene.objects):
        if not keep_studio and obj.type in {'LIGHT', 'CAMERA'}:
            bpy.data.objects.remove(obj, do_unlink=True)


if '--preview' in sys.argv:
    preview = Path(sys.argv[-1])
    preview.mkdir(parents=True, exist_ok=True)
    view((.25,-7,2.31), preview/'nora-front.png')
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
    'Head': turns((34,(-2,2,-1)), (78,(1,4,1.8)), (116,(2,-2,0)), (148,(-1,0,0))),
    'Antenna': turns((54,(-4,0,-3)), (99,(1,0,2))),
    'Eye.L': blink(99), 'Eye.R': blink(99),
})
clip('Idle Curious', 136, {
    'Head': turns((42,(-1,-6,-5)), (75,(1,-3,-5)), (106,(2,1,2))),
    'Antenna': turns((52,(1,0,5)), (96,(-3,0,-2))),
    'Eye.L': blink(104), 'Eye.R': blink(104),
})
clip('Listening', 140, {
    'Head': turns((1,(-2,3,-4)), (33,(-5,1,-7)), (62,(2,1,-5)),
                  (81,(-3,4,-4)), (107,(-2,4,-3)), (140,(-2,3,-4))),
    'Eye.L': blink(81), 'Eye.R': blink(81),
    'Antenna': turns((52,(-3,0,3)), (107,(1,0,0))),
})


def speech(name, beats, emphasis):
    clip(name, 90, {
        'Head': turns((1,(0,-2,2)), (21,(-4,-2,3)), (46,(1,3,-1)), (65,(-3,1,2)), (90,(0,-2,2))),
        'Mouth': scales(*[(frame,(width,height,1)) for frame,width,height in beats]),
        'Antenna': turns((27,(-3,1,4)), (53,(2,0,-3)), (72,(-2,0,2))),
        'Mitt.L': turns((11,(2,0,0)), (27,(emphasis,1,-9)), (56,(5,0,-3))),
        'Mitt.R': turns((47,(-3,0,2)), (63,(emphasis*.65,-1,7)), (81,(-3,0,2))),
        'Eye.L': blink(57), 'Eye.R': blink(57),
    })


speech('Speaking', [(1,.7,.14),(8,.76,.53),(14,.93,.87),(20,.71,.22),
                    (28,.73,.60),(36,.85,.77),(44,.73,.16),(50,.88,.72),
                    (59,.68,.38),(67,.92,.78),(76,.78,.42),(90,.7,.14)], -13)
speech('Speaking Soft', [(1,.7,.14),(10,.87,.80),(16,.78,.43),(23,.68,.18),
                         (31,.84,.59),(40,.73,.19),(48,.90,.69),(60,.71,.21),
                         (68,.83,.62),(78,.84,.57),(90,.7,.14)], -7)

def typing(sign, taps):
    ready = (-55, -sign * 29, sign * 20)
    down = (-47, -sign * 29, sign * 20)
    beats = [(frame + offset, pose) for frame in taps
             for offset, pose in [(-3, ready), (0, down), (4, ready)]]
    return turns((1, ready), *beats, (150, ready))


clip('Working', 150, {
    'Head': turns((1,(7,16,3)), (18,(16,5,1)), (52,(14,6,1)),
                  (68,(2,24,5)), (87,(-2,24,6)), (99,(5,20,3)),
                  (116,(14,7,1)), (135,(13,6,2)), (150,(7,16,3))),
    'Mitt.L': typing(-1, [12, 26, 42, 55, 112, 127, 141]),
    'Mitt.R': typing(1, [18, 33, 48, 101, 120, 134]),
    'Antenna': turns((21,(3,0,2)), (63,(-4,0,-3)), (77,(3,0,2)),
                     (99,(-4,0,1)), (110,(2,0,-2))),
    'Eye.L': blink(82), 'Eye.R': blink(82),
})

def restore_portrait_pose():
    scene.frame_set(1)
    for joint in rig.pose.bones:
        joint.rotation_euler = (0,0,0)
        joint.scale = NEUTRAL[joint.name].get('scale', (1,1,1))
    bpy.context.view_layer.update()


restore_portrait_pose()
if '--stills' in sys.argv:
    destination = Path(sys.argv[-1])
    destination.mkdir(parents=True, exist_ok=True)
    view((.25,-7,2.31), destination/'nora-front.png')
    view((3.45,-7,3.15), destination/'nora-three-quarter.png')
else:
    desk = bpy.data.objects.new('Workstation', None)
    scene.collection.objects.link(desk)
    wood = material('Oat desk laminate', 'b48d62')
    feet = material('Desk and PC feet', '335b53')
    plastic = material('Warm PC housing', 'deca9e')
    screen = material('Monitor glass', '203e3e')
    pixel = material('Phosphor mint', 'a7d6a5', glow=.35)

    def block(name, at, size, mat, radius=.025, parent=desk):
        bpy.ops.mesh.primitive_cube_add(size=1, location=at)
        obj = bpy.context.object
        obj.name = name
        obj.dimensions = size
        bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
        bevel = obj.modifiers.new('Soft edges', 'BEVEL')
        bevel.width = radius
        bevel.segments = 3
        normals = obj.modifiers.new('Weighted normals', 'WEIGHTED_NORMAL')
        normals.keep_sharp = True
        obj.data.materials.append(mat)
        obj.parent = parent
        return obj

    block('Low desk', (.20,-.94,.69), (2.12,.78,.105), wood)
    for x in [-.72,1.10]:
        for y in [-.67,-1.21]:
            block('Desk leg', (x,y,.34), (.10,.13,.68), feet)
    block('Keyboard case', (0,-.785,.763), (1.32,.29,.061), feet)
    for row in range(3):
        for col in range(11):
            block('Key', ((col-5)*.11,-.696-row*.079,.802),
                  (.090,.061,.031), plastic, .008)

    monitor = bpy.data.objects.new('Swiveled monitor', None)
    scene.collection.objects.link(monitor)
    monitor.parent = desk
    monitor.location = (.935,-1.063,.745)
    monitor.rotation_euler.z = math.radians(54)
    block('Monitor foot', (0,0,.026), (.38,.26,.052), plastic, parent=monitor)
    block('Monitor neck', (0,0,.115), (.13,.13,.20), feet, parent=monitor)
    block('CRT housing', (0,-.025,.348), (.60,.265,.415), plastic, .051, monitor)
    block('Inset glass', (0,.114,.366), (.49,.022,.298), screen, .018, monitor)
    for i, length in enumerate([.19,.33,.23,.27]):
        block('Screen line', (-.188 + length/2,.128,.447-i*.053),
              (length,.008,.015), pixel, .003, monitor)
    for i in range(4):
        block('Rear vent', (0,-.160,.329+i*.033), (.23,.008,.012), feet, .003, monitor)
    block('Power lamp', (.188,-.161,.253), (.041,.012,.025), pixel, .005, monitor)

    bpy.ops.export_scene.gltf(
        filepath=str(OUT/'nora.glb'), export_format='GLB', export_animation_mode='NLA_TRACKS',
        export_frame_step=1, export_optimize_animation_size=True,
    )
    restore_portrait_pose()
    # The desk stays out of the idle poster and remains editable in the source.
    prop_objects = [desk, *desk.children_recursive]
    for obj in prop_objects:
        obj.hide_render = True
    view((.25,-7,2.31), OUT/'nora-poster.png', keep_studio=True)
    for obj in prop_objects:
        obj.hide_render = False
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(OUT/'nora.blend'), compress=True)
