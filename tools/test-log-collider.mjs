#!/usr/bin/env node
/**
 * Браузеронезависимая проверка цилиндрического коллайдера брёвен-помех:
 *   node tools/test-log-collider.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(resolve(ROOT, 'public/app.js'), 'utf8');

function scanBalanced(text, openIndex){
  let depth = 0;
  for(let i = openIndex; i < text.length; i++){
    if(text[i] === '{') depth++;
    else if(text[i] === '}'){
      depth--;
      if(depth === 0) return text.slice(openIndex, i + 1);
    }
  }
  throw new Error('не найден конец функции');
}

const at = src.indexOf('function resolveCylinderObstacle(');
if(at < 0){
  console.error('✗ в public/app.js нет resolveCylinderObstacle');
  process.exit(1);
}
const open = src.indexOf('{', at);
const decl = src.slice(at, open) + scanBalanced(src, open);

/* Геометрия бревна по умолчанию: len=8, rad=.65 → радиус коллайдера 1.1·rad. */
const RAD = .65 * 1.1;
const HALF = 8 / 2 + .06;
const DRONE_R = .5;

function makeSolver(){
  const state = { pos:{ x:0, y:0, z:0 } };
  const _colN = { x:0, y:0, z:0, set(x, y, z){ this.x = x; this.y = y; this.z = z; return this; } };
  const hits = [];
  const bounceOff = (n)=>{ hits.push({ x:n.x, y:n.y, z:n.z }); };
  const clamp = (v, a, b)=>Math.max(a, Math.min(b, v));
  const fn = new Function('state', '_colN', 'clamp', 'DRONE_R', 'bounceOff',
    decl + '; return resolveCylinderObstacle;')(state, _colN, clamp, DRONE_R, bounceOff);
  return { state, fn, hits };
}

let failed = 0;
function check(name, run){
  try {
    run();
    console.log(`✓ ${name}`);
  } catch(err){
    failed++;
    console.error(`✗ ${name}: ${err.message}`);
  }
}
function near(got, want, eps = 1e-9){
  if(Math.abs(got - want) > eps) throw new Error(`получено ${got}, ожидалось ${want}`);
}
const log = (yaw = 0)=>({ pos:[0, 0, 0], yaw, radius:RAD, halfLen:HALF });

check('сверху по центру: выталкивание на радиус + DRONE_R', ()=>{
  const { state, fn, hits } = makeSolver();
  state.pos = { x:0, y:RAD + .45, z:0 };
  fn(log());
  near(state.pos.y, RAD + DRONE_R);
  near(state.pos.x, 0); near(state.pos.z, 0);
  if(hits.length !== 1) throw new Error(`ожидался 1 отскок, получено ${hits.length}`);
  near(hits[0].x, 0); near(hits[0].y, 1); near(hits[0].z, 0);
});

check('угол старого AABB (yaw 45°) больше не задевает', ()=>{
  const { state, fn, hits } = makeSolver();
  state.pos = { x:0, y:RAD + .55, z:0 };
  fn(log(Math.PI / 4));
  near(state.pos.y, RAD + .55, 1e-12);
  near(state.pos.x, 0, 1e-12); near(state.pos.z, 0, 1e-12);
  if(hits.length) throw new Error('касания быть не должно');
});

check('радиальный толчок под углом в поперечной плоскости', ()=>{
  const { state, fn } = makeSolver();
  state.pos = { x:1.5, y:.6, z:.8 };   /* радиальное расстояние 1.0 до оси */
  fn(log());
  near(state.pos.x, 1.5);
  near(state.pos.y, .6 * (RAD + DRONE_R));
  near(state.pos.z, .8 * (RAD + DRONE_R));
});

check('кромка торца: нормаль от кромки, а не по оси AABB', ()=>{
  const { state, fn, hits } = makeSolver();
  const ex = .25, ey = .25;           /* расстояние до кромки .3536 < DRONE_R */
  state.pos = { x:HALF + ex, y:RAD + ey, z:0 };
  fn(log());
  const dist = Math.hypot(ex, ey), push = DRONE_R - dist;
  near(state.pos.x, HALF + ex + ex / dist * push);
  near(state.pos.y, RAD + ey + ey / dist * push);
  near(state.pos.z, 0, 1e-12);
  near(hits[0].x, ex / dist); near(hits[0].y, ey / dist); near(hits[0].z, 0);
});

check('центр дрона внутри цилиндра: выход через ближайшую сторону', ()=>{
  const { state, fn } = makeSolver();
  state.pos = { x:0, y:0, z:0 };
  fn(log());
  near(state.pos.y, RAD + DRONE_R);
  near(state.pos.x, 0); near(state.pos.z, 0);
});

check('центр внутри короткого толстого цилиндра: выход через торец', ()=>{
  const { state, fn } = makeSolver();
  state.pos = { x:.35, y:0, z:0 };
  fn({ pos:[0, 0, 0], yaw:0, radius:1, halfLen:.4 });
  near(state.pos.x, .4 + DRONE_R);
  near(state.pos.y, 0); near(state.pos.z, 0);
});

check('поворот yaw 90°: ось вдоль Z, толчок в мировую X', ()=>{
  const { state, fn, hits } = makeSolver();
  state.pos = { x:.5, y:0, z:0 };
  fn(log(Math.PI / 2));
  near(state.pos.x, RAD + DRONE_R);
  near(state.pos.z, 0);
  near(hits[0].x, 1); near(hits[0].y, 0); near(hits[0].z, 0);
});

check('за торцом: выталкивание только по оси бревна', ()=>{
  const { state, fn } = makeSolver();
  state.pos = { x:HALF + .4, y:0, z:0 };
  fn(log());
  near(state.pos.x, HALF + DRONE_R);
  near(state.pos.y, 0); near(state.pos.z, 0);
});

check('касание (dist == DRONE_R) не толкает', ()=>{
  const { state, fn, hits } = makeSolver();
  state.pos = { x:0, y:RAD + DRONE_R, z:0 };
  fn(log());
  near(state.pos.y, RAD + DRONE_R, 1e-12);
  if(hits.length) throw new Error('касания быть не должно');
});

if(failed){
  console.error(`\nПровалено проверок: ${failed}`);
  process.exit(1);
}
console.log('\nOK: цилиндрический коллайдер бревна работает как задумано.');
