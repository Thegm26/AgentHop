const primitives = ['rectangle', 'rounded rectangle', 'circle', 'ellipse', 'triangle', 'line', 'diamond', 'pentagon', 'hexagon', 'star', 'heart'];
const storageKey = 'agenthop.nora.scene.v1';
const svgNS = 'http://www.w3.org/2000/svg';

function svg(tag, attributes) {
  const node = document.createElementNS(svgNS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function shapeNode({type, x, y, w, h, color, angle = 0}) {
  const group = svg('g', {transform: `translate(${x} ${y}) rotate(${angle}) scale(${w / 100} ${h / 100})`, fill: color});
  const paths = {
    triangle: 'M0 -50 50 50 -50 50Z',
    diamond: 'M0 -50 50 0 0 50 -50 0Z',
    pentagon: 'M0 -50 50 -12 32 50 -32 50 -50 -12Z',
    hexagon: 'M-25 -50 25 -50 50 0 25 50 -25 50 -50 0Z',
    star: 'M0 -50 13 -15 50 -14 22 10 32 50 0 27 -32 50 -22 10 -50 -14 -13 -15Z',
    heart: 'M0 50 C-12 37 -50 11 -50 -18 C-50 -54 -14 -59 0 -29 C14 -59 50 -54 50 -18 C50 11 12 37 0 50Z',
  };
  if (type === 'ellipse' || type === 'circle') {
    group.append(svg('ellipse', {rx: 50, ry: type === 'circle' ? 50 * w / h : 50}));
  } else if (type === 'line') {
    group.setAttribute('transform', `translate(${x} ${y}) rotate(${angle})`);
    group.append(svg('line', {x1: -w / 2, x2: w / 2, stroke: color, 'stroke-width': h, 'stroke-linecap': 'round'}));
  } else if (paths[type]) {
    group.append(svg('path', {d: paths[type]}));
  } else {
    group.append(svg('rect', {x: -50, y: -50, width: 100, height: 100, rx: type === 'rounded rectangle' ? 20 : 0}));
  }
  return group;
}

function parseScene(data) {
  if (data?.version !== 1 || !Array.isArray(data.shapes) || data.shapes.length > 48) throw new Error('Invalid scene.');
  const limit = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
  return data.shapes.map(({type, x, y, w, h, color, angle = 0}) => {
    if (!primitives.includes(type) || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color) ||
        !limit(x, 0, 480) || !limit(y, 0, 320) || !limit(w, 1, 480) ||
        !limit(h, 1, 320) || !limit(angle, -360, 360)) throw new Error('Invalid shape.');
    return {type, x, y, w, h, color, angle};
  });
}

function download(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], {type}));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function mount(panel) {
  const get = name => document.getElementById('nora-' + name);
  const canvas = get('workshop-canvas');
  const picker = get('shape');
  const count = get('shape-count');
  const status = get('studio-status');
  const commit = get('commit');
  const undo = get('undo');
  const fileInput = get('file');
  const add = get('add');
  const save = get('save');
  const exportSvg = get('export');
  const history = [];
  let shapes = [];
  let committing = false;
  let drag;
  const scene = () => ({version: 1, shapes});
  const json = () => JSON.stringify(scene(), null, 2) + '\n';

  function render() {
    canvas.replaceChildren(svg('rect', {width: 480, height: 320, fill: '#fbf3e7'}), ...shapes.map(shapeNode));
    count.textContent = shapes.length ? `${shapes.length} ${shapes.length === 1 ? 'shape' : 'shapes'}` : '';
    add.disabled = shapes.length >= 48;
    undo.disabled = !history.length;
    exportSvg.disabled = save.disabled = !shapes.length;
    commit.disabled = committing || !shapes.length;
  }
  function persist(message) {
    try {
      localStorage.setItem(storageKey, json());
      status.textContent = message;
    } catch {
      status.textContent = message + ' Browser storage is unavailable. Use Save JSON to keep a copy.';
    }
    render();
  }
  function update(next, message) {
    history.push(shapes);
    if (history.length > 50) history.shift();
    shapes = next;
    persist(message);
  }

  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) {
      shapes = parseScene(JSON.parse(saved));
      status.textContent = 'Local scene restored.';
    }
  } catch {
    status.textContent = 'The saved scene could not be restored.';
  }
  for (const type of primitives) picker.add(new Option(type[0].toUpperCase() + type.slice(1), type));
  render();
  add.addEventListener('click', () => {
    const offset = (shapes.length % 8) * 14;
    update([...shapes, {type: picker.value, x: 175 + offset, y: 120 + offset,
      w: 80, h: picker.value === 'line' ? 8 : 80, color: get('color').value, angle: 0}], 'Shape added. Drag a shape to move it.');
  });
  undo.addEventListener('click', () => {
    shapes = history.pop();
    persist('Last change undone.');
  });
  get('open').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const [file] = fileInput.files;
    fileInput.value = '';
    if (!file) return;
    try {
      if (file.size > 64000) throw new Error('Scene file is too big.');
      const next = parseScene(JSON.parse(await file.text()));
      update(next, 'Scene opened.');
    } catch {
      status.textContent = 'Could not open this Nora scene JSON file.';
    }
  });
  save.addEventListener('click', () => download('nora-scene.json', json(), 'application/json'));
  exportSvg.addEventListener('click', () => {
    const copy = svg('svg', {viewBox: '0 0 480 320', width: 480, height: 320});
    copy.append(...Array.from(canvas.children, node => node.cloneNode(true)));
    download('nora-scene.svg', new XMLSerializer().serializeToString(copy), 'image/svg+xml');
  });
  commit.addEventListener('click', async () => {
    committing = true;
    render();
    status.textContent = 'Committing a scene snapshot to AgentHop…';
    try {
      const response = await fetch('/agenthop/nora/api/scene', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: json(),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || 'Commit failed.');
      status.textContent = `Committed ${result.commit.slice(0, 8)} · ${result.path}`;
    } catch (error) {
      status.textContent = error.message || 'Commit failed. Try again.';
    } finally {
      committing = false;
      render();
    }
  });

  canvas.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0) return;
    const index = Array.from(canvas.children).indexOf(event.target.closest('g')) - 1;
    if (index < 0) return;
    const matrix = canvas.getScreenCTM()?.inverse();
    if (!matrix) return;
    const start = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix);
    drag = {index, matrix, start, previous: shapes, pointer: event.pointerId};
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', event => {
    if (drag?.pointer !== event.pointerId) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(drag.matrix);
    const original = drag.previous[drag.index];
    shapes = drag.previous.map((shape, index) => index === drag.index ? {...shape,
      x: Math.round(Math.max(0, Math.min(480, original.x + point.x - drag.start.x))),
      y: Math.round(Math.max(0, Math.min(320, original.y + point.y - drag.start.y))),
    } : shape);
    render();
  });
  canvas.addEventListener('lostpointercapture', event => {
    if (drag?.pointer !== event.pointerId) return;
    const {index, previous} = drag;
    drag = undefined;
    if (shapes[index]?.x === previous[index].x && shapes[index]?.y === previous[index].y) return;
    const next = shapes;
    shapes = previous;
    update(next, 'Shape moved.');
  });

  panel.addEventListener('nora:workshop-request', ({detail}) => {
    const command = detail.text.replace(/^(?:(?:hey nora|nora|please|can you)[,\s]+)*/i, '');
    if (!/^(?:draw|sketch|illustrate)\b|\b(?:with|using|out of|from)\s+(?:primitive\s+|geometric\s+)?shapes\b|\bshape (?:workshop|scene)\b/i.test(command)) return;
    status.textContent = 'Nora is composing the scene…';
    detail.prompt = `Draw in Nora's shape workshop. Return only one JSON object with version: 1 and a shapes array of 1–48 items, ordered back to front. No tools, files, or discussion are needed. Each item must have type (one of ${primitives.join(', ')}), x (0–480, center), y (0–320, center), w (1–480), h (1–320), color (six-digit hex), and optional angle (-360–360 degrees). The canvas is 480 by 320 and cream. Use equal width and height for circles and use h for line thickness. Preserve the existing scene only if asked to edit or add to it.\nRequest: ${detail.text}\nExisting scene: ${JSON.stringify(scene())}`;
  });
  panel.addEventListener('nora:workshop-answer', ({detail}) => {
    try {
      const raw = detail.answer.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const next = parseScene(JSON.parse(raw));
      if (!next.length) throw new Error('Empty drawing.');
      // Apply the generated scene as one undoable edit.
      drag = undefined;
      update(next, 'Nora’s drawing is ready.');
      const drawing = {...detail, answer: json()};
      panel.dispatchEvent(new CustomEvent('nora:drawing-answer', {detail: drawing}));
      detail.answer = drawing.answer;
    } catch {
      status.textContent = 'Nora couldn’t build a valid scene. Ask her to try again.';
      detail.answer = status.textContent;
    }
  });
}

if (new URLSearchParams(location.search).get('view') === 'nora') {
  mount(document.getElementById('call-panel'));
}
