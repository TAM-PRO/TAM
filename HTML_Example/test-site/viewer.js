// SMG web viewer - renders packages produced by tools/convert.py
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { mergeGeometries as mergeGeoms } from 'three/addons/utils/BufferGeometryUtils.js';

const qs = new URLSearchParams(location.search);
const BASE = (qs.get('model') || 'data/').replace(/\/?$/, '/');
if (qs.get('ui') === 'min') document.body.classList.add('ui-min'); // only the Composer page, like the EXE

const ARROW_PLANE = qs.get('ap') || 'cross'; // Composer arrows: two crossed flat fins in the anchor frame (debug: xy | xz | cross)
const $ = (s) => document.querySelector(s);
const stage = $('#stage'), paperEl = $('#paper'), canvas = $('#c3d'), overlay = $('#overlay'), leaders = $('#leaders');
const tooltip = $('#tooltip');

// ---------------------------------------------------------------- three setup
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setClearColor(0xffffff, 0);
const scene3 = new THREE.Scene();
scene3.add(new THREE.HemisphereLight(0xffffff, 0x9a9a9a, 1.0));
const camLight = new THREE.DirectionalLight(0xffffff, 1.5);
camLight.position.set(0.3, 0.6, 1);

const persp = new THREE.PerspectiveCamera(45, 1, 1, 1e6);
const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -1e6, 1e6);
persp.add(camLight); ortho.add(camLight.clone());
scene3.add(persp, ortho);
let camera = ortho;

// ---- outlines (like Composer): silhouettes come from depth discontinuities (thick, dark),
// feature edges (creases) from the edge geometry (thin, lighter). Both are drawn in screen space.
const EDGE_LAYER = 1;
const maskRT = new THREE.WebGLRenderTarget(1, 1, { samples: 4, depthTexture: new THREE.DepthTexture(1, 1) });
const outlineMat = new THREE.ShaderMaterial({
  uniforms: {
    tMask: { value: maskRT.texture }, tDepth: { value: maskRT.depthTexture }, texel: { value: new THREE.Vector2(1, 1) },
    rSil: { value: 1.5 }, rEdge: { value: 1 }, color: { value: new THREE.Color(0x0a0a28) },
    cNear: { value: 1 }, cFar: { value: 1000 }, isOrtho: { value: 1 }, thresh: { value: 1 },
  },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `#include <packing>
    uniform sampler2D tMask; uniform sampler2D tDepth; uniform vec2 texel; uniform float rSil; uniform float rEdge;
    uniform vec3 color; uniform float cNear; uniform float cFar; uniform float isOrtho; uniform float thresh;
    varying vec2 vUv;
    float vz(vec2 uv) {
      float d = texture2D(tDepth, uv).x;
      if (d >= 0.999999) return -cFar * 4.0;
      return isOrtho > 0.5 ? orthographicDepthToViewZ(d, cNear, cFar) : perspectiveDepthToViewZ(d, cNear, cFar);
    }
    void main() {
      float c = vz(vUv);
      float sil = 0.0, edge = 0.0;
      for (int x = -2; x <= 2; x++) for (int y = -2; y <= 2; y++) {
        vec2 o = vec2(float(x), float(y));
        float L = length(o);
        float we = clamp(rEdge + 0.5 - L, 0.0, 1.0);
        if (we > 0.0) edge = max(edge, texture2D(tMask, vUv + o * texel).a * we);
        float ws = clamp(rSil + 0.5 - L, 0.0, 1.0);
        if (ws > 0.0 && (x > 0 || (x == 0 && y > 0))) {
          float a = vz(vUv + o * texel), b = vz(vUv - o * texel);
          if (abs(a + b - 2.0 * c) > thresh * L) sil = max(sil, ws);
        }
      }
      float alpha = max(sil * 0.92, edge * 0.45);
      if (alpha < 0.01) discard;
      gl_FragColor = vec4(color, alpha);
    }`,
  transparent: true, depthTest: false, depthWrite: false,
});
const outlineScene = new THREE.Scene();
const outlineQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), outlineMat);
outlineQuad.frustumCulled = false;
outlineScene.add(outlineQuad);
const outlineCam = new THREE.Camera();

function renderFrame() {
  camera.layers.set(0);
  renderer.render(scene3, camera);
  // mask pass: model writes depth only, edges write alpha
  const mats = [];
  for (const m of materials) if (m) mats.push(m);
  for (const a of annos) { mats.push(a.mat); if (a.mat2) mats.push(a.mat2); }
  for (const m of mats) m.colorWrite = false;
  camera.layers.enable(EDGE_LAYER);
  renderer.setRenderTarget(maskRT);
  renderer.setClearColor(0x000000, 0);
  renderer.clear();
  renderer.render(scene3, camera);
  renderer.setRenderTarget(null);
  camera.layers.set(0);
  for (const m of mats) m.colorWrite = true;
  const u = outlineMat.uniforms;
  u.cNear.value = camera.near; u.cFar.value = camera.far; u.isOrtho.value = camera === ortho ? 1 : 0;
  u.thresh.value = pxWorld() * 6;
  renderer.autoClear = false;
  renderer.render(outlineScene, outlineCam);
  renderer.autoClear = true;
}
let orthoHeight = 1000;
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = false;
controls.zoomToCursor = true;
controls.addEventListener('change', requestRender);

// ---------------------------------------------------------------- data
let S = null;          // scene.json
let nodes = [];        // runtime node records
let views = [];
let curView = -1;
const objOf = [];      // node index -> Object3D (groups/meshes)
const materials = [];  // node index -> material (meshes)
const meshNodes = [];  // indices of mesh nodes
const bomOf = [];      // node index -> effective BOM id (own or inherited from ancestor)
const edgeMats = [];   // node index -> outline material (meshes)
const sceneBounds = new THREE.Sphere(new THREE.Vector3(), 1000);

function frameToMatrix(f, m = new THREE.Matrix4()) {
  if (!f) return m.identity();
  const x = new THREE.Vector3(f[3], f[4], f[5]), y = new THREE.Vector3(f[6], f[7], f[8]);
  const z = new THREE.Vector3().crossVectors(x, y);
  return m.set(x.x, y.x, z.x, f[0], x.y, y.y, z.y, f[1], x.z, y.z, z.z, f[2], 0, 0, 0, 1);
}

async function fetchWithProgress(url, onp) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(url + ' ' + r.status);
  const total = +r.headers.get('content-length') || 0;
  if (!r.body || !total) return new Uint8Array(await r.arrayBuffer());
  const reader = r.body.getReader(); const chunks = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; onp(got / total); }
  const out = new Uint8Array(got); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function setProgress(p) { $('#loading .bar div').style.width = (p * 100).toFixed(0) + '%'; }

// ---------------------------------------------------------------- geometry
function buildGeometries(bin) {
  const buf = bin.buffer;
  const out = {};
  for (const [gid, parts] of Object.entries(S.geoms)) {
    out[gid] = parts.map((p) => {
      const q = new Uint16Array(buf, bin.byteOffset + p.o, p.nv * 3);
      const pos = new Float32Array(p.nv * 3);
      const [lx, ly, lz, sx, sy, sz] = p.bb;
      for (let i = 0; i < p.nv; i++) {
        pos[i * 3] = lx + q[i * 3] / 65535 * sx;
        pos[i * 3 + 1] = ly + q[i * 3 + 1] / 65535 * sy;
        pos[i * 3 + 2] = lz + q[i * 3 + 2] / 65535 * sz;
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      if (p.on !== undefined) g.setAttribute('normal', new THREE.BufferAttribute(new Int8Array(buf, bin.byteOffset + p.on, p.nv * 3), 3, true));
      const idx = p.w === 2 ? new Uint16Array(buf, bin.byteOffset + p.oi, p.ni) : new Uint32Array(buf, bin.byteOffset + p.oi, p.ni);
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      if (p.on === undefined) g.computeVertexNormals();
      g.computeBoundingSphere();
      g.userData.color = p.c;
      if (p.oe !== undefined) {
        const eg = new THREE.BufferGeometry();
        eg.setAttribute('position', g.getAttribute('position'));
        eg.setIndex(new THREE.BufferAttribute(p.w === 2 ? new Uint16Array(buf, bin.byteOffset + p.oe, p.ne) : new Uint32Array(buf, bin.byteOffset + p.oe, p.ne), 1));
        eg.boundingSphere = g.boundingSphere;
        g.userData.edges = eg;
      }
      return g;
    });
  }
  return out;
}

// ---------------------------------------------------------------- scene graph
function buildScene(geoms) {
  const root = new THREE.Group();
  scene3.add(root);
  nodes = S.nodes;
  // create objects
  const newMat = (n) => {
    const c = n.pr['Actor.Color'] || [204, 204, 204];
    return new THREE.MeshPhongMaterial({ color: new THREE.Color(c[0] / 255, c[1] / 255, c[2] / 255).convertSRGBToLinear(),
      shininess: 30, side: THREE.DoubleSide, transparent: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  };
  nodes.forEach((n, i) => {
    if (n.k === 'other' && n.t === 'ActorPrim') {
      const o = new THREE.Group();
      const P = primParams((k) => n.pr[k], n.bb);
      const g = primGeometry(P);
      if (g) {
        materials[i] = newMat(n);
        const m = new THREE.Mesh(g, materials[i]); m.userData.node = i; m.userData.key = JSON.stringify(P); o.add(m);
        meshNodes.push(i);
      }
      objOf[i] = o;
    } else if (n.k === 'group' || n.k === 'other') {
      objOf[i] = new THREE.Group();
    } else if (n.k === 'mesh') {
      const o = new THREE.Group();
      const mat = newMat(n);
      materials[i] = mat;
      const oc = n.pr['Actor.Outline.Color'];
      const emat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 1, depthWrite: false });
      edgeMats[i] = emat;
      for (const g of (n.g && geoms[n.g]) || []) {
        const m = new THREE.Mesh(g, mat);
        m.userData.node = i;
        o.add(m);
        if (g.userData.edges) { const l = new THREE.LineSegments(g.userData.edges, emat); l.raycast = () => {}; l.layers.set(EDGE_LAYER); o.add(l); }
      }
      objOf[i] = o; meshNodes.push(i);
    }
    if (objOf[i]) {
      objOf[i].userData.node = i;
      objOf[i].matrixAutoUpdate = false;
      frameToMatrix(n.pr['Actor.Location'], objOf[i].matrix);
    }
  });
  nodes.forEach((n, i) => {
    if (!objOf[i]) return;
    const parent = n.p >= 0 ? objOf[n.p] : null;
    (parent || root).add(objOf[i]);
  });
  root.updateMatrixWorld(true);
  const box = new THREE.Box3();
  for (const i of meshNodes) if (nodes[i].k === 'mesh') box.expandByObject(objOf[i]);
  if (!box.isEmpty()) box.getBoundingSphere(sceneBounds);
  return root;
}

// Composer primitives are stored as parameters (they can change per view), not as geometry.
// 8 = cylinder/cone, 6 = sphere (Height = diameter), 7 = sphere (OuterRadius), 4/5 = disc
function primParams(get, bb) {
  const t = get('Domain1.DomainType');
  const r0 = bb ? (bb[3] - bb[0]) / 2 : 5, h0 = bb ? bb[5] - bb[2] : 10, z0 = bb ? bb[2] : 0;
  const h = get('Domain1.Height'), ro = get('Domain1.OuterRadius'), rt = get('Domain1.TopRadius');
  return { t, h: h || h0, ro: ro || r0, rt: rt ?? null, z0 };
}
function primGeometry(P) {
  let g;
  if (P.t === 8) {
    const rt = P.rt || P.ro;
    g = new THREE.CylinderGeometry(rt, P.ro, P.h, 32); g.rotateX(Math.PI / 2); g.translate(0, 0, P.h / 2);
  } else if (P.t === 6) {
    g = new THREE.SphereGeometry(P.h / 2, 32, 16); g.translate(0, 0, P.h / 2);
  } else if (P.t === 7) {
    g = new THREE.SphereGeometry(P.ro, 32, 16); g.translate(0, 0, P.ro);
  } else if (P.t === 4 || P.t === 5) {
    g = new THREE.CircleGeometry(P.ro, 48); g.translate(0, 0, P.z0);
  } else {
    g = new THREE.BoxGeometry(P.ro * 2, P.ro * 2, P.h); g.translate(0, 0, P.h / 2);
  }
  return g;
}
function updatePrim(v, i) {
  const P = primParams((k) => propOf(v, i, k), nodes[i].bb);
  const key = JSON.stringify(P);
  const m = objOf[i].children[0];
  if (!m || m.userData.key === key) return;
  m.geometry.dispose(); m.geometry = primGeometry(P); m.userData.key = key;
}

// ---------------------------------------------------------------- view state
const ghostAlpha = 0.12;

function computeVisibility(v) {
  // nearest ancestor-or-self entry wins: hide > ghost > visible
  const vis = new Set(v.vis), hide = new Set(v.hide), ghost = new Set(v.ghost);
  const state = new Array(nodes.length);
  const resolve = (i) => {
    if (state[i] !== undefined) return state[i];
    let s;
    if (hide.has(i)) s = 0; else if (ghost.has(i)) s = 2; else if (vis.has(i)) s = 1;
    else s = nodes[i].p >= 0 ? resolve(nodes[i].p) : 0;
    state[i] = s; return s;
  };
  for (let i = 0; i < nodes.length; i++) resolve(i);
  return state;
}

// effective BOM id per node for a view (own value, else inherited from the nearest ancestor)
function computeBom(v) {
  const own = (i) => { const b = propOf(v, i, 'Actor.BomId'); return b === undefined || b === null ? '' : String(b); };
  for (let i = 0; i < nodes.length; i++) bomOf[i] = undefined;
  const get = (i) => {
    if (bomOf[i] !== undefined) return bomOf[i];
    const b = own(i) || (nodes[i].p >= 0 ? get(nodes[i].p) : '');
    bomOf[i] = b; return b;
  };
  for (let i = 0; i < nodes.length; i++) get(i);
}

function propOf(v, i, key) {
  const c = v.cfg[i];
  if (c && key in c) return c[key];
  return nodes[i].pr[key];
}

// ---------------------------------------------------------------- camera
function cameraFromView(c) {
  const eye = new THREE.Vector3(c.eye[0], c.eye[1], c.eye[2]);
  const target = new THREE.Vector3(c.target[0], c.target[1], c.target[2]);
  const up = new THREE.Vector3(c.eye[6], c.eye[7], c.eye[8]).normalize();
  return { eye, target, up, persp: !!c.persp, h: c.h || 1000, fov: c.fov || 0.78 };
}

function setCamera(st) {
  const want = st.persp ? persp : ortho;
  if (want !== camera) { camera = want; controls.object = camera; }
  camera.position.copy(st.eye); camera.up.copy(st.up);
  controls.target.copy(st.target);
  camera.lookAt(st.target);
  if (st.persp) { persp.fov = THREE.MathUtils.radToDeg(st.fov); }
  else { orthoHeight = st.h; ortho.zoom = 1; }
  resize();
  controls.update();
}

function currentCamState() {
  return { eye: camera.position.clone(), target: controls.target.clone(), up: camera.up.clone(),
    persp: camera === persp, h: camera === ortho ? orthoHeight / ortho.zoom : orthoHeight, fov: THREE.MathUtils.degToRad(persp.fov) };
}

// ---------------------------------------------------------------- transitions
let anim = null;
const tmpM = new THREE.Matrix4();

function gotoView(vi, instant = false) {
  if (vi < 0 || vi >= views.length) return;
  const v = views[vi];
  curView = vi;
  document.querySelectorAll('.vitem').forEach((e) => e.classList.toggle('active', +e.dataset.v === vi));
  $('#view-name').textContent = v.name;
  const vis = computeVisibility(v);
  computeBom(v);
  const moves = [];
  for (let i = 0; i < nodes.length; i++) {
    const o = objOf[i];
    if (!o) continue;
    const target = frameToMatrix(propOf(v, i, 'Actor.Location'), new THREE.Matrix4());
    if (!o.matrix.equals(target)) {
      const a = decompose(o.matrix), b = decompose(target);
      moves.push({ o, a, b });
    }
  }
  // materials (alpha / color / ghost)
  const fades = [];
  for (const i of meshNodes) {
    const st = vis[i];
    if (st && nodes[i].t === 'ActorPrim') updatePrim(v, i);
    const alpha = (propOf(v, i, 'Actor.Alpha') ?? 255) / 255;
    const c = propOf(v, i, 'Actor.Color') || [204, 204, 204];
    const m = materials[i];
    const toOpacity = st === 0 ? 0 : st === 2 ? Math.min(alpha, ghostAlpha) : alpha;
    const fromOpacity = objOf[i].visible ? m.opacity : 0;
    m.color.setRGB(c[0] / 255, c[1] / 255, c[2] / 255).convertSRGBToLinear();
    m.userData.baseColor = m.color.clone();
    if (fromOpacity !== toOpacity) fades.push({ i, m, a: fromOpacity, b: toOpacity });
    else applyOpacity(i, toOpacity);
  }
  const camA = currentCamState(), camB = v.cam ? cameraFromView(v.cam) : camA;
  const dur = instant ? 0 : (S.settings.CameraSmoothTime || 1500);
  anim = { t0: performance.now(), dur, moves, fades, camA, camB, v, vis, annoIn: true };
  if (camB.persp !== camA.persp) setCamera(camB);
  buildAnnotations(v, vis);
  buildOverlay(v, vis);
  requestRender();
}

function applyOpacity(i, op) {
  const m = materials[i];
  m.opacity = op;
  const tr = op < 0.999;
  if (m.transparent !== tr) { m.transparent = tr; m.depthWrite = !tr; m.needsUpdate = true; }
  objOf[i].visible = op > 0.001;
  const e = edgeMats[i];
  if (e) e.opacity = Math.min(1, op * op);
}

function decompose(m) {
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  m.decompose(p, q, s); return { p, q, s };
}

const ease = (t) => t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;

function stepAnim(now) {
  if (!anim) return false;
  const t = anim.dur ? Math.min(1, (now - anim.t0) / anim.dur) : 1;
  const e = ease(t);
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  for (const mv of anim.moves) {
    p.lerpVectors(mv.a.p, mv.b.p, e); q.slerpQuaternions(mv.a.q, mv.b.q, e); s.lerpVectors(mv.a.s, mv.b.s, e);
    mv.o.matrix.compose(p, q, s); mv.o.matrixWorldNeedsUpdate = true;
  }
  for (const f of anim.fades) applyOpacity(f.i, f.a + (f.b - f.a) * e);
  if (anim.annoIn) annoFade = e;
  const A = anim.camA, B = anim.camB;
  const eye = new THREE.Vector3().lerpVectors(A.eye, B.eye, e);
  const tgt = new THREE.Vector3().lerpVectors(A.target, B.target, e);
  const up = new THREE.Vector3().lerpVectors(A.up, B.up, e).normalize();
  camera.position.copy(eye); camera.up.copy(up); controls.target.copy(tgt); camera.lookAt(tgt);
  if (camera === ortho) { orthoHeight = A.h + (B.h - A.h) * e; ortho.zoom = 1; resize(); }
  if (t >= 1) { anim = null; annoFade = 1; controls.update(); }
  return true;
}

// ---------------------------------------------------------------- 3D annotations (arrows, explosion lines, paths)
const annoRoot = new THREE.Group();
scene3.add(annoRoot);
let annos = [];      // {obj, mat, mat2?, base, upd?}
let annoFade = 1;
const LINE_TYPES = new Set(['ActorCurvePolylinePathAssociative', 'ActorCurvePolylinePath', 'ActorCurvePolyline']);
const idIndex = new Map();

function nodeById(id) {
  if (!idIndex.size) nodes.forEach((n, i) => { if (!idIndex.has(n.id)) idIndex.set(n.id, i); });
  return idIndex.get(id);
}
function resolveAttach(path, self) {
  if (!path) return null;
  if (path === nodes[self].id) return self;
  const r = resolvePath(path);
  if (r != null) return r;
  return nodeById(path) ?? nodeById(path.split('.').pop()) ?? null;
}
const neutralCache = new Map();
function neutralWorld(i) {
  if (neutralCache.has(i)) return neutralCache.get(i);
  const m = new THREE.Matrix4(), t = new THREE.Matrix4();
  for (let j = i; j >= 0; j = nodes[j].p) m.premultiply(frameToMatrix(nodes[j].pr['Actor.Location'], t));
  neutralCache.set(i, m); return m;
}
const localPt = (a) => a && a.frame ? new THREE.Vector3(a.frame[0], a.frame[1], a.frame[2]) : new THREE.Vector3();
function anchorsOf(v, i) {
  const keys = new Set(Object.keys(nodes[i].pr).concat(Object.keys(v.cfg[i] || {})));
  return [...keys].filter((k) => /^Anchor\.\d+$/.test(k)).sort((a, b) => a.slice(7) - b.slice(7))
    .map((k) => propOf(v, i, k)).filter((a) => a && a.attach);
}
const col3 = (c, d) => c ? new THREE.Color(c[0] / 255, c[1] / 255, c[2] / 255).convertSRGBToLinear() : new THREE.Color(d);

function clearAnnotations() {
  for (const a of annos) {
    a.obj.removeFromParent();
    a.obj.traverse((o) => o.geometry?.dispose());
    a.mat.dispose(); a.mat2?.dispose();
  }
  annos = [];
}

function buildAnnotations(v, vis) {
  clearAnnotations();
  annoFade = 0;
  nodes.forEach((n, i) => {
    if (n.k !== 'other' || vis[i] !== 1) return;
    const alpha = (propOf(v, i, 'Actor.Alpha') ?? 255) / 255;
    if (alpha <= 0.01) return;
    if (n.t === 'RLArrowLinear') buildArrow(v, i, alpha);
    else if (LINE_TYPES.has(n.t)) buildLine(v, i, alpha);
  });
}

// world matrix of a node in a given view (its Actor.Location and its ancestors' for that view)
function viewWorld(v, i) {
  const m = new THREE.Matrix4(), t = new THREE.Matrix4();
  for (let j = i; j >= 0; j = nodes[j].p) m.premultiply(frameToMatrix(propOf(v, j, 'Actor.Location'), t));
  return m;
}

// Composer linear arrow: starts at Anchor.0 (attached to a part) and runs to Anchor.1
// (or along the anchor's X axis for the stored length). Drawn as a round 3D arrow attached to the part.
function buildArrow(v, i, alpha) {
  const a0 = propOf(v, i, 'Anchor.0'), a1 = propOf(v, i, 'Anchor.1');
  if (!a0 || !a0.frame) return;
  const t0 = resolveAttach(a0.attach, i);
  if (t0 == null || !objOf[t0]) return;
  const f = a0.frame;
  const p0 = new THREE.Vector3(f[0], f[1], f[2]);
  let dir = new THREE.Vector3(f[3], f[4], f[5]).normalize();
  let L = 0;
  const t1 = a1 ? resolveAttach(a1.attach, i) : null;
  if (t1 != null && objOf[t1]) {
    const w0 = viewWorld(v, t0);
    const q1 = localPt(a1).applyMatrix4(viewWorld(v, t1)).applyMatrix4(w0.clone().invert());
    const d = q1.sub(p0);
    L = d.length();
    if (L > 1e-3) dir = d.divideScalar(L);
  } else if (a1 && a1.frame && !a1.attach) {
    // Anchor.1 given in world coordinates
    const q1 = localPt(a1).applyMatrix4(viewWorld(v, t0).invert());
    const d = q1.sub(p0); L = d.length(); if (L > 1e-3) dir = d.divideScalar(L);
  }
  if (!(L > 1e-3)) L = parseFloat(propOf(v, i, 'RLArrow.Inlaid.Text')) || 50;
  const th = propOf(v, i, 'Actor.Thickness') ?? propOf(v, i, 'Actor.Thickness2') ?? L * 0.08;
  const hw = Math.max(propOf(v, i, 'ActorArrow.Extremity.y') ?? th, th * 0.75);
  const hl = Math.min(propOf(v, i, 'ActorArrow.Extremity.Head') ?? hw * 2, L * 0.6);
  const twoHeads = propOf(v, i, 'ActorArrow.Extremity') === 1;
  // profile revolved around the axis (y = along the arrow). The head points at Anchor.0 (the part),
  // Extremity 1 = heads at both ends.
  const pts = [new THREE.Vector2(0, 0), new THREE.Vector2(hw, hl), new THREE.Vector2(th / 2, hl)];
  if (twoHeads) pts.push(new THREE.Vector2(th / 2, L - hl), new THREE.Vector2(hw, L - hl), new THREE.Vector2(0, L));
  else pts.push(new THREE.Vector2(th / 2, L), new THREE.Vector2(0, L));
  // flat arrow: the profile mirrored into an outline, extruded a little
  const sh = new THREE.Shape();
  sh.moveTo(pts[0].y, 0);
  for (const q of pts.slice(1)) sh.lineTo(q.y, -q.x);
  for (const q of pts.slice(1, -1).reverse()) sh.lineTo(q.y, q.x);
  sh.closePath();
  const depth = Math.max(th * 0.12, 0.1);
  const g1 = new THREE.ExtrudeGeometry(sh, { depth, bevelEnabled: false });
  g1.translate(0, 0, -depth / 2);
  let g = g1;
  if (ARROW_PLANE === 'cross') {
    const g2 = g1.clone().rotateX(Math.PI / 2);
    g = mergeGeoms([g1, g2]);
  }
  g.computeVertexNormals();
  const mat = new THREE.MeshPhongMaterial({ color: col3(propOf(v, i, 'Actor.Color'), 0xff0000), transparent: true, opacity: 0,
    depthWrite: alpha > 0.99, side: THREE.DoubleSide, shininess: 50 });
  const obj = new THREE.Mesh(g, mat);
  obj.raycast = () => {};
  let mat2 = null;
  if (propOf(v, i, 'ActorArrow.Border')) {
    mat2 = new THREE.LineBasicMaterial({ color: col3(propOf(v, i, 'ActorArrow.Border.Color'), 0), transparent: true, opacity: 0 });
    const e = new THREE.LineSegments(new THREE.EdgesGeometry(g, 40), mat2);
    e.raycast = () => {};
    obj.add(e);
  }
  // arrow plane from the anchor frame (VX = arrow axis): XY plane by default
  const fx = new THREE.Vector3(f[3], f[4], f[5]), fy = new THREE.Vector3(f[6], f[7], f[8]);
  const fz = new THREE.Vector3().crossVectors(fx, fy);
  let side = ARROW_PLANE === 'xz' ? fz : fy;
  side = side.clone().sub(dir.clone().multiplyScalar(side.dot(dir)));
  if (side.lengthSq() < 1e-8) side = Math.abs(dir.z) < 0.9 ? new THREE.Vector3(0, 0, 1).cross(dir) : new THREE.Vector3(0, 1, 0).cross(dir);
  const yv = side.normalize(), zv = new THREE.Vector3().crossVectors(dir, yv);
  obj.matrixAutoUpdate = false;
  obj.matrix.makeBasis(dir, yv, zv).setPosition(p0);
  obj.renderOrder = 2;
  objOf[t0].add(obj);
  annos.push({ obj, mat, mat2, base: alpha });
}

// explosion lines (one anchor: from the part's neutral position to its current one) and paths/polylines (through the anchors)
function buildLine(v, i, alpha) {
  const as = anchorsOf(v, i);
  const refs = as.map((a) => ({ t: resolveAttach(a.attach, i), p: localPt(a) })).filter((r) => r.t != null && objOf[r.t]);
  if (!refs.length) return;
  const fromNeutral = refs.length === 1;
  const np = fromNeutral ? 2 : refs.length;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(np * 3), 3));
  const type = propOf(v, i, 'ActorCurve.Line.Type') ?? 0;
  const color = col3(propOf(v, i, 'ActorCurve.Line.Color'), 0);
  const mat = type ? new THREE.LineDashedMaterial({ color, transparent: true, opacity: 0, dashSize: 4, gapSize: 2, depthWrite: false })
    : new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0, depthWrite: false });
  const onTop = !!propOf(v, i, 'Text.StayOnTop');
  mat.depthTest = !onTop;
  const obj = new THREE.Line(geo, mat);
  obj.frustumCulled = false; obj.renderOrder = onTop ? 5 : 1; obj.raycast = () => {};
  annoRoot.add(obj);
  const tmp = new THREE.Vector3();
  const upd = () => {
    const a = geo.attributes.position.array;
    if (fromNeutral) {
      const r = refs[0];
      tmp.copy(r.p).applyMatrix4(neutralWorld(r.t)); a[0] = tmp.x; a[1] = tmp.y; a[2] = tmp.z;
      tmp.copy(r.p).applyMatrix4(objOf[r.t].matrixWorld); a[3] = tmp.x; a[4] = tmp.y; a[5] = tmp.z;
    } else refs.forEach((r, k) => { tmp.copy(r.p).applyMatrix4(objOf[r.t].matrixWorld); a[k * 3] = tmp.x; a[k * 3 + 1] = tmp.y; a[k * 3 + 2] = tmp.z; });
    geo.attributes.position.needsUpdate = true;
    if (type) {
      const px = pxWorld();
      mat.dashSize = px * 6; mat.gapSize = px * (type === 3 ? 5 : 4);
      obj.computeLineDistances();
    }
  };
  annos.push({ obj, mat, base: alpha * ((propOf(v, i, 'ActorCurve.Line.Opacity') ?? 255) / 255), upd });
}

// world units per screen pixel at the target
function pxWorld() {
  const H = Math.max(1, paperEl.clientHeight);
  if (camera === ortho) return (orthoHeight / ortho.zoom) / H;
  const d = camera.position.distanceTo(controls.target);
  return 2 * d * Math.tan(THREE.MathUtils.degToRad(persp.fov) / 2) / H;
}

function updateAnnotations() {
  for (const a of annos) {
    a.upd?.();
    a.mat.opacity = a.base * annoFade;
    if (a.mat2) a.mat2.opacity = annoFade;
  }
}

// tight near/far around the model every frame -> enough depth precision for the outlines
const _dir = new THREE.Vector3(), _c = new THREE.Vector3();
function fitDepth() {
  camera.getWorldDirection(_dir);
  const dz = _dir.dot(_c.copy(sceneBounds.center).sub(camera.position));
  const R = sceneBounds.radius * 3;
  if (camera === ortho) { ortho.near = dz - R; ortho.far = dz + R; }
  else { persp.near = Math.max(dz - R, R * 0.001); persp.far = dz + R; }
  camera.updateProjectionMatrix();
}

// ---------------------------------------------------------------- overlay (2D widgets, callouts)

const paperW = () => S?.settings['Vectorize.Paper.Height'] || 373; // landscape: height value is the long side
const paperH = () => S?.settings['Vectorize.Paper.Width'] || 210;
let calloutEls = [];
let widgetLeaders = [];
const bgLayer = $('#bglayer');

function paperRect() {
  // paper space is fitted into the stage keeping aspect ratio
  return { s: paperEl.clientWidth / paperW(), x: 0, y: 0 };
}

const css = (c, a = 1) => c ? `rgba(${c[0]},${c[1]},${c[2]},${a})` : 'transparent';

function buildOverlay(v, vis) {
  overlay.innerHTML = ''; bgLayer.innerHTML = ''; calloutEls = []; widgetLeaders = [];
  const pr = paperRect();
  nodes.forEach((n, i) => {
    if (vis[i] !== 1) return;
    const alpha = (propOf(v, i, 'Actor.Alpha') ?? 255) / 255;
    if (alpha <= 0.01) return;
    if (n.k === 'text2d' || n.k === 'image2d') {
      const el = document.createElement('div');
      el.className = 'w2d';
      const L = propOf(v, i, 'Widget.Left'), T = propOf(v, i, 'Widget.Top'), Wd = propOf(v, i, 'Widget.Width'), Hd = propOf(v, i, 'Widget.Height');
      Object.assign(el.style, { left: pr.x + L * pr.s + 'px', top: pr.y + T * pr.s + 'px', width: Wd * pr.s + 'px', height: Hd * pr.s + 'px',
        opacity: alpha, zIndex: Math.round(propOf(v, i, 'Widget.Depth') || 0) });
      const shape = propOf(v, i, 'Widget.Shape');
      if (shape === 3) el.style.borderRadius = '50%';
      else if (shape === 1 || shape === 2) el.style.borderRadius = Math.min(Wd, Hd) * pr.s * 0.15 + 'px';
      if (propOf(v, i, 'ActorCurve.Border')) {
        const bw = Math.max(1, (propOf(v, i, 'ActorCurve.Border.Width') ?? 0.25) * pr.s);
        el.style.border = `${bw}px solid ${css(propOf(v, i, 'ActorCurve.Border.Color') || [0, 0, 0], (propOf(v, i, 'ActorCurve.Border.Opacity') ?? 255) / 255)}`;
      }
      // leader from the widget to a 3D point (e.g. detail-view images)
      for (const k of ['Anchor.4', 'Anchor.0']) {
        const a = propOf(v, i, k);
        if (!a || !a.attach) continue;
        const t = resolveAttach(a.attach, i);
        if (t != null && objOf[t]) {
          widgetLeaders.push({ el, L, T, Wd, Hd, target: t, local: localPt(a), color: css(propOf(v, i, 'Text.Attach.Line.Color') || [0, 0, 0]),
            width: Math.max(1, (propOf(v, i, 'Text.Attach.Line.Width') ?? 0.2) * pr.s) });
          break;
        }
      }
      if (n.k === 'text2d') {
        const f = propOf(v, i, 'Text.Font') || { face: 'Arial', h: 15, w: 400 };
        el.textContent = propOf(v, i, 'Text.String') || '';
        Object.assign(el.style, { fontFamily: `"${f.face}", Arial, sans-serif`, fontWeight: f.w, fontStyle: f.i ? 'italic' : 'normal',
          fontSize: (f.h * pr.s * 0.265) + 'px', color: css(propOf(v, i, 'Text.Foreground.Color') || [0, 0, 0]) });
        if (propOf(v, i, 'Widget.Background')) el.style.background = css(propOf(v, i, 'Actor.Color'), (propOf(v, i, 'ActorArrow.Bg.Opacity') ?? 255) / 255);
        const al = propOf(v, i, 'Text.Alignment');
        el.style.justifyContent = al === 1 ? 'center' : al === 2 ? 'flex-end' : 'flex-start';
      } else {
        const src = (v.cfg[i] && v.cfg[i].img) || n.img;
        // TexCheck = Composer's missing-texture placeholder: the widget acts as an invisible hotspot
        if (src && !/^img\/TexCheck/i.test(src)) { const im = new Image(); im.src = BASE + src; el.appendChild(im); }
      }
      const link = propOf(v, i, 'Link');
      if (link) { el.classList.add('link'); el.title = propOf(v, i, 'Actor.ToolTip') || ''; el.onclick = () => followLink(link); }
      else el.style.pointerEvents = 'none';
      (propOf(v, i, 'Widget.Freeze') === 1 ? bgLayer : overlay).appendChild(el);
    } else if (n.k === 'callout') {
      const a = propOf(v, i, 'Anchor.0');
      if (!a || !a.attach) return;
      const target = resolvePath(a.attach);
      if (target == null) return;
      let txt = propOf(v, i, 'Text.String');
      if (!txt) {
        let j = target; for (let k = propOf(v, i, 'Text.LinkedParentLevel') || 0; k > 0 && nodes[j].p >= 0; k--) j = nodes[j].p;
        const key = propOf(v, i, 'Text.LinkedPropertyName') || 'Actor.BomId';
        txt = key === 'Actor.BomId' ? bomOf[j] : (propOf(v, j, key) ?? '');
      }
      const el = document.createElement('div');
      el.className = 'callout'; el.textContent = txt;
      const c2 = propOf(v, i, 'Text.Callout2D') || [0.5, 0.5, 0];
      const bom = String(txt);
      el.onmouseenter = () => highlightBom(bom, true);
      el.onmouseleave = () => highlightBom(bom, false);
      overlay.appendChild(el);
      calloutEls.push({ el, c2, target, local: a.frame ? new THREE.Vector3(a.frame[0], a.frame[1], a.frame[2]) : new THREE.Vector3(), bom });
    }
  });
  buildBom(v, vis);
  placeCallouts();
}

const pathCache = new Map();
function resolvePath(path) {
  if (pathCache.has(path)) return pathCache.get(path);
  const kids = new Map();
  const childMap = (p) => {
    if (!kids.has(p)) { const m = new Map(); nodes.forEach((n, i) => { if (n.p === p) m.set(n.id, i); }); kids.set(p, m); }
    return kids.get(p);
  };
  const rec = (s, parent) => {
    const m = childMap(parent);
    if (m.has(s)) return m.get(s);
    for (let k = s.indexOf('.'); k !== -1; k = s.indexOf('.', k + 1)) {
      const h = s.slice(0, k);
      if (m.has(h)) { const r = rec(s.slice(k + 1), m.get(h)); if (r != null) return r; }
    }
    return null;
  };
  const r = rec(path, -1);
  pathCache.set(path, r);
  return r;
}

function placeCallouts() {
  const W = paperEl.clientWidth, H = paperEl.clientHeight;
  leaders.setAttribute('viewBox', `0 0 ${W} ${H}`);
  let svg = '';
  for (const c of calloutEls) {
    const x = c.c2[0] * W, y = c.c2[1] * H;
    c.el.style.left = x + 'px'; c.el.style.top = y + 'px';
    const o = objOf[c.target];
    if (!o || !o.visible) { c.el.style.display = 'none'; continue; }
    c.el.style.display = '';
    const p = c.local.clone().applyMatrix4(o.matrixWorld).project(camera);
    const px = (p.x + 1) / 2 * W, py = (1 - p.y) / 2 * H;
    svg += `<line x1="${x}" y1="${y}" x2="${px}" y2="${py}" stroke="#222" stroke-width="1"/><circle cx="${px}" cy="${py}" r="2" fill="#222"/>`;
  }
  const s = paperRect().s;
  for (const w of widgetLeaders) {
    const o = objOf[w.target];
    if (!o || !visibleChain(o)) continue;
    const p = w.local.clone().applyMatrix4(o.matrixWorld).project(camera);
    const px = (p.x + 1) / 2 * W, py = (1 - p.y) / 2 * H;
    const cx = (w.L + w.Wd / 2) * s, cy = (w.T + w.Hd / 2) * s;
    svg += `<line x1="${cx}" y1="${cy}" x2="${px}" y2="${py}" stroke="${w.color}" stroke-width="${w.width}"/><circle cx="${px}" cy="${py}" r="${w.width + 1.5}" fill="${w.color}"/>`;
  }
  leaders.innerHTML = svg;
}

function followLink(link) {
  const m = /^(\w+):\/\/(.*)$/.exec(link);
  if (!m) return;
  const [, kind, arg] = m;
  if (kind === 'view') {
    let vi = views.findIndex((v) => v.id === arg);
    if (vi < 0) vi = views.findIndex((v) => v.name === arg);
    if (vi >= 0) gotoView(vi);
  } else if (kind === 'next') stepView(1);
  else if (kind === 'previous') stepView(-1);
  else if (/^https?$/.test(kind)) window.open(link, '_blank');
}

// order used by next/previous: the views list as shown
let viewOrder = [];
function stepView(d) {
  const k = viewOrder.indexOf(curView);
  const n = viewOrder[k + d];
  if (n !== undefined) gotoView(n);
}

// ---------------------------------------------------------------- BOM
function buildBom(v, vis) {
  const ids = new Map();
  const visibleCallouts = new Set(calloutEls.map((c) => c.bom));
  for (const i of meshNodes) {
    if (vis[i] === 0) continue;
    const id = bomOf[i];
    if (!id || !visibleCallouts.has(id)) continue;
    // owner = top-most ancestor carrying this id
    let j = i; while (nodes[j].p >= 0 && bomOf[nodes[j].p] === id) j = nodes[j].p;
    if (!ids.has(id)) {
      const pn = metaUp(j, 'Meta.Part_Number');
      const desc = metaUp(j, 'Meta.Description') || metaUp(j, 'Meta.Description_cfg') || metaUp(j, 'Meta.007cDESCRIPTION');
      ids.set(id, { owners: new Set(), pn: pn || String(nodes[j].pr['Actor.Name'] || '').replace(/\.(sldprt|sldasm)$/i, ''), desc });
    }
    ids.get(id).owners.add(j);
  }
  const rows = [...ids.entries()].sort((a, b) => (parseFloat(a[0]) - parseFloat(b[0])) || a[0].localeCompare(b[0]));
  const tb = $('#bom tbody');
  tb.innerHTML = '';
  for (const [id, r] of rows) {
    const tr = document.createElement('tr');
    tr.dataset.bom = id;
    tr.innerHTML = `<td>${id}</td><td></td><td></td><td>${r.owners.size}</td>`;
    tr.children[1].textContent = r.pn;
    tr.children[2].textContent = r.desc;
    tr.onmouseenter = () => highlightBom(id, true);
    tr.onmouseleave = () => highlightBom(id, false);
    tb.appendChild(tr);
  }
}

// metadata lookup: the part's own value, else the closest ancestor's
function metaUp(i, key) {
  for (let j = i, k = 0; j >= 0 && k < 3; j = nodes[j].p, k++) { const v = nodes[j].pr[key]; if (v) return String(v); }
  return '';
}

const hlColor = new THREE.Color(1, 0.82, 0.1);
function highlightBom(id, on) {
  document.querySelectorAll(`#bom tr[data-bom="${CSS.escape(id)}"]`).forEach((e) => { e.classList.toggle('hl', on); if (on) e.scrollIntoView({ block: 'nearest' }); });
  calloutEls.forEach((c) => { if (c.bom === id) c.el.classList.toggle('hl', on); });
  for (const i of meshNodes) {
    if (bomOf[i] !== id) continue;
    const m = materials[i];
    m.emissive.copy(on ? hlColor : new THREE.Color(0));
    if (on) { m.userData.prev = m.color.clone(); m.color.copy(hlColor); } else if (m.userData.prev) { m.color.copy(m.userData.prev); m.userData.prev = null; }
  }
  requestRender();
}

// ---------------------------------------------------------------- picking & tooltip
const ray = new THREE.Raycaster();
let hoverNode = -1;
canvas.addEventListener('pointermove', (ev) => {
  const r = canvas.getBoundingClientRect();
  const p = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(p, camera);
  const hit = ray.intersectObjects(scene3.children, true).find((h) => h.object.isMesh && h.object.visible && h.object.material.opacity > 0.5 && visibleChain(h.object));
  const ni = hit ? hit.object.userData.node : -1;
  if (ni !== hoverNode) {
    if (hoverNode >= 0 && bomOf[hoverNode]) highlightBom(bomOf[hoverNode], false);
    hoverNode = ni;
    if (ni >= 0 && bomOf[ni]) highlightBom(bomOf[ni], true);
  }
  if (ni >= 0) {
    tooltip.style.display = 'block';
    tooltip.textContent = (bomOf[ni] ? bomOf[ni] + ' · ' : '') + nameOf(ni);
    tooltip.style.left = ev.clientX - r.left + 12 + 'px'; tooltip.style.top = ev.clientY - r.top + 12 + 'px';
  } else tooltip.style.display = 'none';
});
canvas.addEventListener('pointerleave', () => { tooltip.style.display = 'none'; });

function visibleChain(o) { for (; o; o = o.parent) if (!o.visible) return false; return true; }
function nameOf(i) {
  let j = i; const id = bomOf[i];
  while (id && nodes[j].p >= 0 && bomOf[nodes[j].p] === id) j = nodes[j].p;
  return String(nodes[j].pr['Actor.Name'] || '');
}

// ---------------------------------------------------------------- views panel
function buildViewsPanel() {
  const list = $('#views-list');
  const groups = new Map();
  for (const c of S.collections) groups.set(c, []);
  views.forEach((v, i) => {
    if (v.type !== 1) return;
    const key = v.col || '(no collection)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  viewOrder = [];
  for (const [name, idx] of groups) {
    if (!idx.length) continue;
    const d = document.createElement('details');
    d.className = 'coll'; d.open = name !== '(no collection)' && groups.size < 4;
    d.innerHTML = `<summary></summary>`;
    d.firstChild.textContent = `${name} (${idx.length})`;
    for (const i of idx) {
      viewOrder.push(i);
      const it = document.createElement('div');
      it.className = 'vitem'; it.dataset.v = i;
      it.innerHTML = `<img loading="lazy" alt=""><span></span>`;
      if (views[i].thumb) it.firstChild.src = BASE + views[i].thumb; else it.firstChild.style.visibility = 'hidden';
      it.lastChild.textContent = views[i].name;
      it.onclick = () => gotoView(i);
      d.appendChild(it);
    }
    list.appendChild(d);
  }
}

// ---------------------------------------------------------------- render loop
let needsRender = true;
function requestRender() { needsRender = true; }

function resize() {
  // the 3D viewport + 2D layer = the Composer paper (keeps its aspect ratio), centered in the stage
  const SW = stage.clientWidth, SH = stage.clientHeight;
  const sc = Math.min(SW / paperW(), SH / paperH());
  const W = Math.floor(paperW() * sc), H = Math.floor(paperH() * sc);
  Object.assign(paperEl.style, { width: W + 'px', height: H + 'px', left: ((SW - W) / 2) + 'px', top: ((SH - H) / 2) + 'px' });
  renderer.setSize(W, H, false);
  const db = renderer.getDrawingBufferSize(new THREE.Vector2());
  maskRT.setSize(db.x, db.y);
  outlineMat.uniforms.texel.value.set(1 / db.x, 1 / db.y);
  const pr = renderer.getPixelRatio();
  maskRT.depthTexture.image.width = db.x; maskRT.depthTexture.image.height = db.y;
  outlineMat.uniforms.rSil.value = Math.max(0.75, pr * 0.8);
  outlineMat.uniforms.rEdge.value = pr >= 1.5 ? 0.6 : 0.0;
  const asp = W / Math.max(1, H);
  persp.aspect = asp; persp.updateProjectionMatrix();
  const h = orthoHeight / 2;
  ortho.left = -h * asp; ortho.right = h * asp; ortho.top = h; ortho.bottom = -h; ortho.updateProjectionMatrix();
  requestRender();
}
const onStageResize = () => { resize(); if (curView >= 0) buildOverlay(views[curView], anim ? anim.vis : computeVisibility(views[curView])); };
// the stage also changes size when a side panel opens or closes
if (window.ResizeObserver) new ResizeObserver(onStageResize).observe(stage);
else window.addEventListener('resize', onStageResize);

// Views / BOM side panels: open and close with the button in their title (closed by default)
document.querySelectorAll('.panel-toggle').forEach((btn) => btn.addEventListener('click', () => {
  const panel = btn.closest('aside');
  const open = panel.classList.toggle('collapsed') === false;
  btn.setAttribute('aria-expanded', String(open));
}));

function loop(now) {
  requestAnimationFrame(loop);
  const animating = stepAnim(now);
  if (!animating && !needsRender) return;
  drawNow();
}

function drawNow() {
  needsRender = false;
  controls.update();
  scene3.updateMatrixWorld();
  updateAnnotations();
  fitDepth();
  renderFrame();
  placeCallouts();
}

// ---------------------------------------------------------------- toolbar
$('#toolbar').addEventListener('click', (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (act === 'next') stepView(1);
  else if (act === 'prev') stepView(-1);
  else if (act === 'home') gotoView(viewOrder[0] ?? 0);
  else if (act === 'fit') fitAll();
});

function fitAll() {
  const box = new THREE.Box3();
  for (const i of meshNodes) if (objOf[i].visible) box.expandByObject(objOf[i]);
  if (box.isEmpty()) return;
  const c = box.getCenter(new THREE.Vector3()), r = box.getSize(new THREE.Vector3()).length() / 2;
  const dir = camera.position.clone().sub(controls.target).normalize();
  const st = currentCamState();
  st.target = c; st.eye = c.clone().add(dir.multiplyScalar(r * 3)); st.h = r * 2.2;
  anim = { t0: performance.now(), dur: 600, moves: [], fades: [], camA: currentCamState(), camB: st, v: views[curView], vis: null };
}

// ---------------------------------------------------------------- boot
(async function main() {
  try {
    const sceneBytes = await fetchWithProgress(BASE + 'scene.json', (p) => setProgress(p * 0.3));
    S = JSON.parse(new TextDecoder().decode(sceneBytes));
    const bin = await fetchWithProgress(BASE + 'model.bin', (p) => setProgress(0.3 + p * 0.7));
    const geoms = buildGeometries(bin);
    buildScene(geoms);
    views = S.views;
    buildViewsPanel();
    resize();
    const home = views.findIndex((v) => v.col === 'Home');
    gotoView(home >= 0 ? home : (viewOrder[0] ?? 0), true);
    $('#loading').remove();
    requestAnimationFrame(loop);
  } catch (e) {
    console.error(e);
    $('#loading span').textContent = 'Failed to load: ' + e.message;
  }
})();

window.SMG = { gotoView, get views() { return views; }, get nodes() { return nodes; }, objOf, renderer, scene3, renderFrame, show: (name) => { gotoView(views.findIndex((v) => v.name === name), true); stepAnim(performance.now()); drawNow(); return curView; }, get camera() { return camera; } };
