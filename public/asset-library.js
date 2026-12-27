/* Локальная библиотека GLB-ассетов: манифест, кэш шаблонов, клоны и инстансы.
   Ассеты — необязательное улучшение: пока GLB грузится или недоступен, уровень
   показывает процедурный фолбэк (его строит вызывающий код). */
import * as THREE from './three.module.min.js';
import { GLTFLoader } from './vendor/GLTFLoader.js';

const ASSETS_BASE = new URL('./assets/', import.meta.url).href;
const DISABLED = new URLSearchParams(location.search).get('assets') === 'off';
const Y_AXIS = new THREE.Vector3(0, 1, 0);

let manifestPromise = null;
let manifest = null;
const loader = new GLTFLoader();
const templates = new Map();   // key -> THREE.Group | null (null = ошибка загрузки)
const loading = new Map();     // key -> Promise
const waiters = new Map();     // key -> Set<fn>
const packsLoaded = new Set();
const state = {
  instances: 0, instancedGroups: 0, instancedItems: 0, failed: 0, loaded: 0,
  lastError: null,
};

function loadManifest(){
  if(manifestPromise) return manifestPromise;
  manifestPromise = fetch(new URL('manifest.json', ASSETS_BASE).href, { cache: 'no-cache' })
    .then(r => { if(!r.ok) throw new Error('manifest HTTP ' + r.status); return r.json(); })
    .then(m => { manifest = m; return m; })
    .catch(err => {
      manifest = { packs: {}, assets: {} };
      state.lastError = String(err && err.message || err);
      console.warn('[assets] манифест недоступен, остаются процедурные модели:', err);
      return manifest;
    });
  return manifestPromise;
}

function notify(key, template){
  const set = waiters.get(key);
  if(!set) return;
  waiters.delete(key);
  for(const fn of set){
    try { fn(template); } catch(err){ console.warn('[assets] waiter:', err); }
  }
}

export function subscribeAsset(key, fn){
  if(state.lastError && !manifest) return () => {};
  let set = waiters.get(key);
  if(!set){ set = new Set(); waiters.set(key, set); }
  set.add(fn);
  return () => { const s = waiters.get(key); if(s){ s.delete(fn); if(!s.size) waiters.delete(key); } };
}

export function loadAsset(key){
  if(DISABLED) return Promise.resolve(null);
  if(templates.has(key)) return Promise.resolve(templates.get(key));
  if(loading.has(key)) return loading.get(key);
  const p = loadManifest().then(m => {
    const meta = m.assets && m.assets[key];
    if(!meta || !meta.file){
      state.failed++;
      templates.set(key, null);
      notify(key, null);
      return null;
    }
    return loader.loadAsync(new URL(meta.file, ASSETS_BASE).href).then(gltf => {
      const tpl = gltf.scene;
      tpl.name = 'asset-template:' + key;
      tpl.updateMatrixWorld(true);
      tpl.traverse(o => {
        if(!o.isMesh) return;
        o.castShadow = true;
        o.receiveShadow = true;
        o.userData.assetShared = true;
        if(o.geometry && o.geometry.userData) o.geometry.userData.keep = true;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for(const mat of mats){
          if(!mat) continue;
          mat.userData = mat.userData || {};
          mat.userData.keep = true;
        }
      });
      templates.set(key, tpl);
      state.loaded++;
      notify(key, tpl);
      return tpl;
    }).catch(err => {
      state.failed++;
      state.lastError = key + ': ' + String(err && err.message || err);
      templates.set(key, null);
      console.warn('[assets] не удалось загрузить ' + key + ', остаётся фолбэк:', err);
      notify(key, null);
      return null;
    });
  });
  loading.set(key, p);
  return p;
}

export function isAssetsDisabled(){ return DISABLED; }
export function isAssetLoaded(key){ return !!templates.get(key); }
export function getAssetTemplate(key){ return templates.get(key) || null; }

export function preloadPack(pack){
  if(DISABLED) return Promise.resolve([]);
  packsLoaded.add(pack);
  return loadManifest().then(m => {
    const packs = m.packs || {};
    const keys = new Set();
    for(const k of (packs.shared || [])) keys.add(k);
    for(const k of (packs[pack] || [])) keys.add(k);
    return Promise.all(Array.from(keys).map(k => loadAsset(k)));
  });
}

function applyRootTransform(root, opts){
  opts = opts || {};
  if(opts.position) root.position.set(opts.position[0], opts.position[1], opts.position[2]);
  if(opts.rotation) root.rotation.set(opts.rotation[0], opts.rotation[1], opts.rotation[2]);
  else if(opts.yaw != null) root.rotation.y = opts.yaw;
  if(typeof opts.scale === 'number') root.scale.setScalar(opts.scale);
  else if(opts.scale) root.scale.set(opts.scale[0], opts.scale[1], opts.scale[2]);
}

function cloneTemplate(tpl){
  const clone = tpl.clone(true);
  clone.userData.assetKey = tpl.name.replace('asset-template:', '');
  clone.traverse(o => {
    if(o.isMesh){
      o.castShadow = true;
      o.receiveShadow = true;
      o.userData.assetShared = true;
    }
  });
  return clone;
}

/* Ссылки на GPU-ресурсы одного меша: геометрия, материалы и их текстуры. */
function meshResources(o, out){
  if(!o || !o.isMesh) return;
  if(o.geometry) out.add(o.geometry);
  const mats = Array.isArray(o.material) ? o.material : [o.material];
  for(const m of mats){
    if(!m) continue;
    out.add(m);
    for(const k in m){
      const v = m[k];
      if(v && v.isTexture) out.add(v);
    }
  }
}

/* Освободить только ПРИВАТНЫЕ ресурсы фолбэка: если геометрия/материал/текстура
   ещё используется где-то в сцене (общие кэши уровня, соседние ворота/здания,
   хост-материал g.mat, который переиспользует GLB через onAsset), не трогаем. */
function disposeFallback(root){
  const own = new Set();
  root.traverse(o => { if(o.isMesh) meshResources(o, own); });
  const shared = new Set();
  let top = root;
  while(top.parent) top = top.parent;
  if(top && top !== root && own.size){
    const walk = (node) => {
      if(node === root) return;
      if(node.isMesh){
        if(node.geometry && own.has(node.geometry)) shared.add(node.geometry);
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        for(const m of mats){
          if(!m) continue;
          if(own.has(m)) shared.add(m);
          for(const k in m){
            const v = m[k];
            if(v && v.isTexture && own.has(v)) shared.add(v);
          }
        }
      }
      for(const c of (node.children || [])) walk(c);
    };
    walk(top);
  }
  for(const r of own){
    const ud = r && r.userData;
    if(ud && (ud.keep || ud.assetHost)) continue;
    if(shared.has(r)) continue;
    try { r.dispose(); } catch(_e){}
  }
  root.traverse(o => { if(o.isInstancedMesh && o.dispose){ try { o.dispose(); } catch(_e){} } });
  for(let i = root.children.length - 1; i >= 0; i--) root.remove(root.children[i]);
}

/* Одноэкземплярный ассет. fallbackFactory(root) рисует процедурную замену. */
export function spawnAsset(key, opts, fallbackFactory){
  const root = new THREE.Group();
  root.name = 'asset:' + key;
  root.userData.assetKey = key;
  applyRootTransform(root, opts);
  const attachTemplate = (t) => {
    const clone = cloneTemplate(t);
    if(opts && typeof opts.onAsset === 'function') opts.onAsset(clone);
    root.add(clone);
    state.instances++;
  };
  const tpl = templates.get(key);
  if(tpl){ attachTemplate(tpl); return root; }
  if(fallbackFactory) fallbackFactory(root);
  if(DISABLED) return root;
  root.userData.assetPending = true;
  const cancel = subscribeAsset(key, t => {
    if(!root.userData.assetPending) return;
    root.userData.assetPending = false;
    disposeFallback(root);
    if(t) attachTemplate(t);
    else if(fallbackFactory) fallbackFactory(root);
  });
  root.userData.assetCancel = () => {
    root.userData.assetPending = false;
    if(cancel) cancel();
  };
  loadAsset(key);
  return root;
}

function buildInstancedGroup(tpl, items){
  const group = new THREE.Group();
  group.name = 'asset-instances:' + tpl.name.replace('asset-template:', '');
  tpl.updateMatrixWorld(true);
  const meshes = [];
  tpl.traverse(o => { if(o.isMesh) meshes.push(o); });
  const m = new THREE.Matrix4(), q = new THREE.Quaternion();
  const pos = new THREE.Vector3(), scl = new THREE.Vector3();
  for(const mesh of meshes){
    if(!mesh.geometry || !mesh.material) continue;
    const inst = new THREE.InstancedMesh(mesh.geometry, mesh.material, items.length);
    inst.castShadow = true;
    inst.receiveShadow = true;
    inst.frustumCulled = true;
    inst.userData.assetShared = true;
    const local = mesh.matrixWorld.clone();
    for(let i = 0; i < items.length; i++){
      const it = items[i] || {};
      const s = it.s != null ? it.s : 1;
      pos.set(it.x || 0, it.y || 0, it.z || 0);
      q.setFromAxisAngle(Y_AXIS, it.yaw || 0);
      scl.set(it.sx != null ? it.sx : s, it.sy != null ? it.sy : s, it.sz != null ? it.sz : s);
      m.compose(pos, q, scl).multiply(local);
      inst.setMatrixAt(i, m);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere && inst.computeBoundingSphere();
    group.add(inst);
  }
  return group;
}

/* Группа инстансов (деревья, фонари, здания, заборы).
   items: [{x,y,z, s|sx/sy/sz, yaw}]. fallbackFactory(root) — процедурная замена. */
export function spawnInstancedAsset(key, items, fallbackFactory){
  const root = new THREE.Group();
  root.name = 'asset-inst:' + key;
  root.userData.assetKey = key;
  root.userData.assetInstanced = true;
  const tpl = templates.get(key);
  if(tpl){
    root.add(buildInstancedGroup(tpl, items));
    state.instancedGroups++;
    state.instancedItems += items.length;
    return root;
  }
  if(fallbackFactory) fallbackFactory(root);
  if(DISABLED) return root;
  root.userData.assetPending = true;
  const cancel = subscribeAsset(key, t => {
    if(!root.userData.assetPending) return;
    root.userData.assetPending = false;
    disposeFallback(root);
    if(t){
      root.add(buildInstancedGroup(t, items));
      state.instancedGroups++;
      state.instancedItems += items.length;
    } else if(fallbackFactory) fallbackFactory(root);
  });
  root.userData.assetCancel = () => {
    root.userData.assetPending = false;
    if(cancel) cancel();
  };
  loadAsset(key);
  return root;
}

export function releaseAssetRoot(node){
  if(node && node.userData && node.userData.assetCancel){
    try { node.userData.assetCancel(); } catch(_e){}
    node.userData.assetCancel = null;
  }
}

export function assetStats(){
  return {
    disabled: DISABLED,
    manifestLoaded: !!manifest,
    loaded: Array.from(templates.entries()).filter(([, v]) => !!v).map(([k]) => k),
    failed: Array.from(templates.entries()).filter(([, v]) => !v).map(([k]) => k),
    pending: Array.from(loading.keys()).filter(k => !templates.has(k)),
    packs: Array.from(packsLoaded),
    instances: state.instances,
    instancedGroups: state.instancedGroups,
    instancedItems: state.instancedItems,
    errorCount: state.failed,
    lastError: state.lastError,
  };
}

export function waitForLevelAssets(pack, timeoutMs){
  if(DISABLED) return Promise.resolve(assetStats());
  const done = preloadPack(pack).then(() => assetStats());
  const ms = Number(timeoutMs);
  if(!(ms > 0)) return done;
  return Promise.race([
    done,
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        const stats = assetStats();
        stats.timedOut = true;
        resolve(stats);
      }, ms);
      if(timer && timer.unref) timer.unref();
      done.finally(() => clearTimeout(timer));
    }),
  ]);
}
