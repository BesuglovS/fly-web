import * as THREE from './three.module.min.js';
import { TRACKS } from './tracks.js';
import { compassTicks, activeRaceTime } from './fpv-utils.js';
import { elapsedFromServer, countdownFromDeadline, clockSkewSample, deadlineFromServer } from './net-clock.js';
import {
  sampleAt, replayDuration, replayHasTimeline, timelineStateAt, timelineRevision,
  replayDataRev, gateTimesAt, sampleMetaAt, sampleExtrasAt, sampleSticksAt,
} from './replay-player.js';
import { replayApiMode, replayGetUrl } from './replay-api.js';
import { buildRaceLine } from './race-line.js';
import {
  NPC_MAX, NPC_DIFFICULTIES, NPC_DEFAULT_SETTINGS, normalizeNpcSettings,
  npcDifficulty, npcSummaryLabel, hashSeed, normalizeNpcRoute, sampleNpcRoute,
  createNpcPilot, stepNpcPilots,
} from './npc-pilots.js';
import {
  buildNpcRaceRoute, gatePositionsOnRoute, npcRaceGateRouteValid, createNpcRacePilot,
  planNpcRaceMistakes, stepNpcRacePilots, buildNpcRaceStandings,
  npcRacePlayerPlace,
} from './npc-race.js';
import {
  PILOT_STORAGE_KEY, PILOT_API_URL, ACHIEVEMENTS, PILOT_ACHIEVEMENTS_BY_ID,
  createPilotState, normalizePilotState, pilotEnsureRank, pilotForecast,
  pilotApplyEvent, pilotSummary, pilotMergeServer, pilotMergeLocal, pilotEvaluateAchievements,
  pilotEventKey, pilotRankForXp, pilotDayKey, pilotStorageKey, PILOT_RANKS, PILOT_LOCATIONS,
} from './achievements.js';
import {
  preloadPack, spawnAsset, spawnInstancedAsset, releaseAssetRoot, assetStats, getAssetTemplate,
} from './asset-library.js';
import {
  createStudioState, studioReset, studioSetEnabled, studioManualView,
  studioManualShot, studioArmBit,
  studioClearOverride, studioStep, studioFocusIds, studioReasonLabel,
  STUDIO_OVERRIDE_MS, leaderGroupIds, applyServerResults,
  EVENT_PRIORITY, EVENT_MAJOR_MIN, studioSetCfg, STUDIO_PHOTO_FINISH_S,
  gatePaceMs, pairTimeGap, pilotEta, sectorTimes, sectorBounds,
  linkStatsFromIntervals, STUDIO_PREVIEW_TOP, STUDIO_ARM_BIT_MS,
} from './studio-director.js';
/* Виртуальный «сборник» возможностей трансляции: ?broadcast=1 включает
   раскладку «эфир» и скрывает курсор для захвата окна OBS. */
const BROADCAST_MODE = new URLSearchParams(location.search).has('broadcast');
preloadPack('rivals');
preloadPack('traffic');
preloadPack('drone_skins');
if(BROADCAST_MODE) document.body.classList.add('broadcast-mode');

/* Режим 3D-повтора заезда: ?replay=<id> на локальном релее. */
const REPLAY_QS = new URLSearchParams(location.search);
const REPLAY_ID = String(REPLAY_QS.get('replay') || '').trim();
const REPLAY_MODE = !!REPLAY_ID;
if(REPLAY_MODE) document.body.classList.add('replay-mode');

/* ============================================================
   Константы симуляции
   ============================================================ */
const GROUND_REST   = 0.6;     // высота покоя корпуса над землёй
const MAX_YAW_RATE  = 1.9;     // рад/с
const LEVEL_RATE    = 9.0;     // скорость отработки целевого наклона (Angle)
const WORLD_LIMIT   = 240;
/* Физика полёта: тяга вдоль оси корпуса, гравитация и квадратичное
   сопротивление. THRUST_VREF — скорость потока, при которой тяга винтов
   заметно падает (advance ratio). */
const GRAVITY       = 9.81;    // м/с²
const THRUST_VREF   = 38;      // м/с
/* Анизотропия сопротивления в осях корпуса: +Z — вперёд, +X — вбок,
   +Y — вертикаль. Вперёд обтекание лучше, вбок — хуже. */
const DRAG_FRONT    = 0.85;
const DRAG_SIDE     = 1.25;
const DRAG_VERT     = 1.00;
/* Angle — режим-ассистент поверх той же силовой модели: стик задаёт не угол
   и не тягу, а ЦЕЛЕВУЮ СКОРОСТЬ (по земле) и вертикальную скорость. Контур
   сам считает нужный наклон и газ, поэтому вираж не «просасывает» борт вниз,
   а отпущенные стики тормозят аппарат, как в GPS-режиме. Acro остаётся
   честной силовой моделью без ассистента. */
const ANGLE_TILT_MAX = 0.50;    // рад (~29°) — рабочий наклон ассистента
const ANGLE_TAU_V    = 0.35;    // с — постоянная контура горизонтальной скорости
const ANGLE_TAU_VY   = 0.30;    // с — постоянная контура высоты
const ANGLE_ACC_H    = 6.0;     // м/с² — предел горизонтального ускорения
const ANGLE_ACC_V    = 5.0;     // м/с² — предел вертикального ускорения
const ANGLE_VZ_UP    = 3.0;     // м/с — набор по стику (вверх)
const ANGLE_VZ_DOWN  = 3.0;     // м/с — снижение по стику (вниз)
const ANGLE_CUSHION  = 1.2;     // м — высота, ниже которой снижение гасится

/* ============================================================
   Мобильные устройства: определения и оптимизации рендера
   ============================================================ */
const isMobile = matchMedia('(pointer: coarse)').matches;
let appInputReady = false;   // до конца module-init UI-функции не трогают поздние let
let renderScale = isMobile ? 1.25 : 1.5;
/* статистика кадров для адаптивного качества */
let qFrames = 0, qTime = 0;

/* ============================================================
   Авторизация через портал auth-web (SSO)
   Кука auth_session домена .nayanovaacademy.ru валидируется браузерным
   запросом к /api/check.php (CORS+credentials). Вход/выход — навигацией
   на портал с редиректом обратно. Анонимный вход разрешён: симулятор
   полностью доступен и без авторизации.
   ============================================================ */
const AUTH_BASE   = 'https://auth.nayanovaacademy.ru';
const AUTH_CHECK  = AUTH_BASE + '/api/check.php';
let authUser = null;         // {id,login,display_name,is_admin} | null
let authUnavailable = false; // true — auth-web не ответил/ошибка сети

function authLoginUrl(){
  return AUTH_BASE + '/index.php?page=login&redirect=' + encodeURIComponent(location.href);
}
function authLogoutUrl(){
  return AUTH_BASE + '/api/logout.php?redirect=' + encodeURIComponent(location.href);
}

/* Проверка сессии. Возвращает профиль пользователя либо null. */
async function checkAuth(){
  try{
    const res = await fetch(AUTH_CHECK, { credentials:'include', headers:{ 'Accept':'application/json' } });
    if(!res.ok){ authUnavailable = true; return null; }
    const data = await res.json();
    if(data && data.authenticated && data.user) return data.user;
    return null;
  }catch(_){
    authUnavailable = true;
    return null;
  }
}

/* Отрисовка состояния входа в панели «Управление» и на стартовом экране. */
function renderAuth(){
  const nameEl   = document.getElementById('authName');
  const loginEl  = document.getElementById('authLogin');
  const logoutEl = document.getElementById('authLogout');
  const boxEl    = document.getElementById('authBox');

  if(authUser){
    if(nameEl) nameEl.textContent = authUser.display_name || authUser.login || 'Пользователь';
    if(loginEl) loginEl.classList.add('auth-hidden');
    if(logoutEl){ logoutEl.classList.remove('auth-hidden'); logoutEl.href = authLogoutUrl(); }
  }else{
    if(nameEl) nameEl.textContent = authUnavailable ? 'Портал входа недоступен' : 'Гость';
    if(loginEl){ loginEl.classList.remove('auth-hidden'); loginEl.href = authLoginUrl(); }
    if(logoutEl) logoutEl.classList.add('auth-hidden');
  }
  if(boxEl) boxEl.classList.toggle('auth-unavailable', authUnavailable && !authUser);

  const stBtn = document.getElementById('stAuthBtn');
  if(stBtn){
    if(authUser){
      stBtn.textContent = '👤 ' + (authUser.display_name || authUser.login) + ' — выйти';
      stBtn.href = authLogoutUrl();
    }else if(authUnavailable){
      stBtn.textContent = '⚠ Портал входа временно недоступен';
      stBtn.href = AUTH_BASE;
    }else{
      stBtn.textContent = '🔑 Войти через портал';
      stBtn.href = authLoginUrl();
    }
  }
}

async function initAuth(){
  authUser = await checkAuth();
  renderAuth();
  try{ if(typeof pilotOnAuthChange === 'function') pilotOnAuthChange(); }catch(_){}
  try{ if(netModalEl && netModalEl.classList.contains('show')) renderNetBody(); }catch(_){}
}
renderAuth();   // немедленно проставляем ссылки входа/название «Гость»
if(location.protocol === 'http:' || REPLAY_MODE){
  /* LAN-релей работает без auth-web: не дёргаем портал из http-контекста. */
  authUnavailable = true;
  renderAuth();
} else {
  initAuth();     // фоновая проверка сессии — не блокирует запуск симулятора
}

/* ============================================================
   Рендерер / сцена / камера
   ============================================================ */
const app = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias:!isMobile, powerPreference:'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, renderScale));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.domElement.style.touchAction = 'none';
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0xaec9e6, 120, 320);

const camera = new THREE.PerspectiveCamera(62, innerWidth/innerHeight, 0.1, 1200);
camera.position.set(0, 4, -9);

/* ---------- Небо (градиентный купол) ---------- */
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(600, 32, 16),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite:false,
    uniforms:{ top:{value:new THREE.Color(0x2b6fd6)}, bottom:{value:new THREE.Color(0xdcecff)} },
    vertexShader:`varying vec3 vP; void main(){ vP=(modelMatrix*vec4(position,1.0)).xyz; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);} `,
    fragmentShader:`varying vec3 vP; uniform vec3 top; uniform vec3 bottom;
      void main(){ float h=clamp(normalize(vP).y*0.5+0.5,0.0,1.0); gl_FragColor=vec4(mix(bottom,top,pow(h,0.8)),1.0);} `
  })
);
scene.add(sky);

/* ---------- Свет ---------- */
const hemi = new THREE.HemisphereLight(0xdff0ff, 0x3a5a3a, 1.05);
scene.add(hemi);
const LEVEL_ATMOS = {
  default: {
    fog:0xaec9e6, fogNear:120, fogFar:320,
    skyTop:0x2b6fd6, skyBottom:0xdcecff,
    sun:0xfff3d6, sunIntensity:1.9,
    hemiSky:0xdff0ff, hemiGround:0x3a5a3a, hemiIntensity:1.05,
  },
  metro: {
    fog:0x0b131c, fogNear:28, fogFar:190,
    skyTop:0x07111c, skyBottom:0x172836,
    sun:0xa9ccff, sunIntensity:0.55,
    hemiSky:0x8fb0cc, hemiGround:0x26323a, hemiIntensity:0.78,
  },
  skyport: {
    fog:0x2f415c, fogNear:80, fogFar:320,
    skyTop:0x16305a, skyBottom:0xc08060,
    sun:0xffc080, sunIntensity:1.15,
    hemiSky:0xb0d2ff, hemiGround:0x313a48, hemiIntensity:0.95,
  },
  foundry: {
    fog:0x251c18, fogNear:38, fogFar:220,
    skyTop:0x121a28, skyBottom:0x70402a,
    sun:0xff9a60, sunIntensity:0.9,
    hemiSky:0xb08a70, hemiGround:0x2a1c16, hemiIntensity:0.8,
  },
  city17: {
    fog:0x8093a6, fogNear:80, fogFar:460,
    skyTop:0x24425e, skyBottom:0xc6d4e0,
    sun:0xe0ecff, sunIntensity:1.35,
    hemiSky:0xb4c8da, hemiGround:0x39424a, hemiIntensity:1.15,
  },
  ravenholm: {
    fog:0x303a44, fogNear:45, fogFar:300,
    skyTop:0x182636, skyBottom:0x46586a,
    sun:0xc0d8ee, sunIntensity:1.6,
    hemiSky:0xb4c8dc, hemiGround:0x40362c, hemiIntensity:2.0,
  },
};
function applyLevelAtmosphere(lv){
  const a = LEVEL_ATMOS[(lv && lv.atmosphere) || 'default'] || LEVEL_ATMOS.default;
  if(scene.fog){
    scene.fog.color.setHex(a.fog);
    scene.fog.near = a.fogNear;
    scene.fog.far = a.fogFar;
  }
  const u = sky.material && sky.material.uniforms;
  if(u && u.top && u.bottom){
    u.top.value.setHex(a.skyTop);
    u.bottom.value.setHex(a.skyBottom);
  }
  sun.color.setHex(a.sun);
  sun.intensity = a.sunIntensity;
  hemi.color.setHex(a.hemiSky);
  hemi.groundColor.setHex(a.hemiGround);
  hemi.intensity = a.hemiIntensity;
}
const sun = new THREE.DirectionalLight(0xfff3d6, 1.9);
sun.position.set(60, 90, 40);
sun.castShadow = true;
sun.shadow.mapSize.set(isMobile?1024:2048, isMobile?1024:2048);
const sc = sun.shadow.camera;
sc.left=-90; sc.right=90; sc.top=90; sc.bottom=-90; sc.near=1; sc.far=300;
sc.updateProjectionMatrix();
sun.shadow.bias = -0.0005;
scene.add(sun);
scene.add(sun.target);

/* ============================================================
   Земля и ориентиры
   ============================================================ */
/* Базовая подложка карты — вода (как на «Порте»), а не клетчатая зелёная сетка.
   Текстура повторяет makeWaterTexture(), но без rnd(): подложка создаётся до
   инициализации seed. */
function makeGroundTexture(){
  const W=256, H=256, c=document.createElement('canvas'); c.width=W; c.height=H;
  const g=c.getContext('2d');
  g.fillStyle='#2f6f8f'; g.fillRect(0,0,W,H);
  g.strokeStyle='rgba(190,225,240,.18)'; g.lineWidth=2;
  for(let y=8;y<H;y+=14){
    g.beginPath();
    for(let x=0;x<=W;x+=16){
      const yy=y+Math.sin((x+y)*0.09)*3;
      if(x) g.lineTo(x,yy); else g.moveTo(x,yy);
    }
    g.stroke();
  }
  g.fillStyle='rgba(255,255,255,.08)';
  let s=1337;
  const r=()=>{ s=(s*1664525+1013904223)%4294967296; return s/4294967296; };
  for(let i=0;i<300;i++) g.fillRect(r()*W, r()*H, 2, 1);
  const t=new THREE.CanvasTexture(c);
  t.colorSpace=THREE.SRGBColorSpace;
  t.wrapS=t.wrapT=THREE.RepeatWrapping; t.repeat.set(46,46);
  t.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return t;
}
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(1200,1200),
  new THREE.MeshStandardMaterial({
    map:makeGroundTexture(), color:0x9fd0e0, roughness:.45, metalness:.15,
    /* Подложка лежит под дорогами/брусчаткой/задниками карт на 2–15 см:
       сдвиг по глубине убирает z-fight с ними на дистанции. */
    polygonOffset:true, polygonOffsetFactor:1, polygonOffsetUnits:1,
  })
);
ground.rotation.x = -Math.PI/2;
ground.receiveShadow = true;
scene.add(ground);

/* ---------- Посадочная площадка в центре ---------- */
const pad = new THREE.Mesh(
  new THREE.CylinderGeometry(5,5,0.12,48),
  new THREE.MeshStandardMaterial({ color:0x2a3440, roughness:.9 })
);
pad.position.y = 0.06; pad.receiveShadow = true; scene.add(pad);
const padRing = new THREE.Mesh(
  new THREE.TorusGeometry(4.6,0.16,10,64),
  new THREE.MeshStandardMaterial({ color:0xffd23f, emissive:0x6b5200, roughness:.5 })
);
padRing.rotation.x = Math.PI/2; padRing.position.y=0.14; scene.add(padRing);

/* ---------- Деревья ---------- */
function makeTree(x,z,s=1){
  const g = new THREE.Group();
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18*s,0.24*s,1.6*s,7),
    new THREE.MeshStandardMaterial({ color:0x6b4b2a, roughness:1 })
  );
  trunk.position.y = 0.8*s; trunk.castShadow=true; g.add(trunk);
  const leafMat = new THREE.MeshStandardMaterial({ color:0x2f7d3a, roughness:1 });
  for(let i=0;i<2;i++){
    const cone = new THREE.Mesh(new THREE.ConeGeometry(1.5*s-i*0.4*s, 2.2*s, 8), leafMat);
    cone.position.y = 1.9*s + i*1.1*s; cone.castShadow=true; g.add(cone);
  }
  g.position.set(x,0,z);
  /* Ствол — физическое препятствие и на картах свободного полёта. */
  addSolid(x, 2.0*s, z, 0.55*s, 4.0*s, 0.55*s);
  return g;
}

/* ---------- Кольца-ворота ---------- */


/* Детерминированный псевдослучайный генератор */
let seed = 1337;
function rnd(){ seed = (seed*1664525 + 1013904223) % 4294967296; return seed/4294967296; }

/* Корень для объектов текущего уровня (перестраивается при загрузке) */
const levelRoot = new THREE.Group();
scene.add(levelRoot);
let levelDyn = null;   // анимации движущихся объектов текущей трассы
let levelTime = 0;     // время сцены: сбрасывается на уровне и стоит на паузе

/* ============================================================
   Модель БПЛА — с чёткой ориентацией
   Локальные оси: +Z = ПЕРЕД, +X = ЛЕВО, -X = ПРАВО, -Z = ЗАД
   ============================================================ */

/* twr — базовая тяговооружённость (отношение тяги к весу при множителях
   узлов = 1); dragK — коэффициент квадратичного сопротивления, 1/м;
   vmaxH — предел горизонтальной скорости в режиме Angle, м/с. */
const DRONE_MODELS = [
  { id:'mini2',  name:'Мини', desc:'Складной компакт с гимбалом: спокойный и послушный.',
    scale:1.0,  bodyColor:0x2c3138, accentColor:0x4a9eff, twr:1.9,  dragK:0.034, dragMul:1.0,  baseCap:3500, vmaxH:12 },
  { id:'base',   name:'Базовый', desc:'Учебный 5″ с защитой винтов: устойчивый, тяговитый.',
    scale:1.22, bodyColor:0x252d38, accentColor:0x39d353, twr:2.35, dragK:0.026, dragMul:1.12, baseCap:5200, vmaxH:12 },
  { id:'racing', name:'Гоночный дрон', desc:'Быстрый 5″: резкий отклик, максимальная скорость.',
    scale:0.85, bodyColor:0x1a1e26, accentColor:0x00d4ff, twr:3.1,  dragK:0.0175, dragMul:0.55, baseCap:1300, vmaxH:16 },
  { id:'hexa',   name:'Гекса-разведчик', desc:'Гексакоптер: 6 моторов, GPS и полезная нагрузка.',
    scale:1.35, bodyColor:0x394855, accentColor:0xc9a24a, twr:1.9,  dragK:0.024, dragMul:1.4,  baseCap:7000, vmaxH:10 },
];

/* узлы: моторы / винты / аккумуляторы */
const MOTOR_OPTS = [
  { id:'0802', name:'0802 · лёгкие',      thrust:0.62, rate:1.15, mass:0.8  },
  { id:'2306', name:'2306 · стандартные', thrust:1.0,  rate:1.0,  mass:1.0  },
  { id:'2807', name:'2807 · тяговитые',   thrust:1.45, rate:0.8,  mass:1.35 },
];
const PROP_OPTS = [
  { id:'2', name:'2" скоростные',    thrust:0.7,  drag:0.8,  rad:0.35 },
  { id:'3', name:'3" универсальные', thrust:1.0,  drag:1.0,  rad:0.5  },
  { id:'5', name:'5" дальнего полёта', thrust:1.3, drag:1.35, rad:0.68 },
];
const BATTERY_OPTS = [
  { id:'2s', name:'2S (7.4 В, 5200 мА·ч)',  thrust:0.7,  cap:1.25 },
  { id:'3s', name:'3S (11.1 В, 3000 мА·ч)', thrust:0.88, cap:1.0  },
  { id:'4s', name:'4S (14.8 В, 1500 мА·ч)', thrust:1.06, cap:0.8  },
  { id:'6s', name:'6S (22.2 В, 650 мА·ч)',  thrust:1.3,  cap:0.5  },
];

/* --- пользовательская сборка (localStorage) --- */
const CFG_KEY = 'pioneer-web-fly-cfg';
const DEFAULT_CFG = { model:0, motor:1, prop:1, battery:2, map:'meadow' };
/* Единая сборка для всех участников соревнования (не из локальных настроек). */
const COMP_STANDARD_EQUIP = { motor:'2306', prop:'3', battery:'4s' };
function loadCfg(){
  try{
    const raw = localStorage.getItem(CFG_KEY);
    if(!raw) return { ...DEFAULT_CFG };
    return { ...DEFAULT_CFG, ...(JSON.parse(raw)||{}) };
  }catch(_){ return { ...DEFAULT_CFG }; }
}
function saveCfg(){
  try{ localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); }catch(_){}
}
const cfg = loadCfg();

let batteryCharge = 1;   // 0..1 (0 — пустая батарея)
let appliedThrottle = 0.5;   // фактический газ прошлого кадра (для расхода/эффектов)
/* Положение обоих стиков кадра (после клавиатуры/пульта, −1…1) — для записи
   в 3D-повтор и разбора полёта (st.s, 20 Гц). */
const appliedSticks = { lx: 0, ly: 0, rx: 0, ry: 0 };
const BASE_ENDURANCE = 540;   // сек полёта на полном заряде для эталонной сборки

function model(){
  const idx = Math.max(0, Math.min(DRONE_MODELS.length-1, cfg.model|0));
  return DRONE_MODELS[idx] || DRONE_MODELS[0];
}
function droneOptId(list, idx, fallback){
  const i = Number.isFinite(Number(idx)) ? Math.trunc(Number(idx)) : fallback;
  const opt = list[Math.max(0, Math.min(list.length-1, i))] || list[fallback] || list[0];
  return (opt && opt.id) || '';
}
function droneOptIndexById(list, id, fallback){
  const s = String(id == null ? '' : id).trim();
  const i = list.findIndex(o => o && o.id === s);
  return i >= 0 ? i : fallback;
}
/* Все параметры текущей сборки в стабильных ID (для результатов/рекордов). */
function droneBuild(){
  const m = model();
  return {
    model: (m && m.id) || DRONE_MODELS[0].id,
    motor: droneOptId(MOTOR_OPTS, cfg.motor, 1),
    prop: droneOptId(PROP_OPTS, cfg.prop, 1),
    battery: droneOptId(BATTERY_OPTS, cfg.battery, 2),
  };
}
function droneModelId(){
  return droneBuild().model;
}
function droneModelIndexById(id){
  const s = String(id == null ? '' : id).trim();
  if(!s) return -1;
  return DRONE_MODELS.findIndex(m => m && m.id === s);
}
/* Сборка на соревновании задаётся только соревнованием, а не локальными
   настройками ПК: одинаковая модель и оборудование у всех. Личная сборка
   ученика при этом НЕ перезаписывается в localStorage (NEW-03): сохраняем
   её снимок в памяти и возвращаем после выхода из соревнования. */
let compCfgBackup = null;
function compApplyDrone(c){
  const idx = droneModelIndexById(c && c.model);
  if(idx < 0) return false;
  const motorIdx = droneOptIndexById(MOTOR_OPTS, c.motor, droneOptIndexById(MOTOR_OPTS, COMP_STANDARD_EQUIP.motor, 1));
  const propIdx = droneOptIndexById(PROP_OPTS, c.prop, droneOptIndexById(PROP_OPTS, COMP_STANDARD_EQUIP.prop, 1));
  const batteryIdx = droneOptIndexById(BATTERY_OPTS, c.battery, droneOptIndexById(BATTERY_OPTS, COMP_STANDARD_EQUIP.battery, 2));
  if((cfg.model|0) === idx && (cfg.motor|0) === motorIdx
    && (cfg.prop|0) === propIdx && (cfg.battery|0) === batteryIdx) return false;
  if(!compCfgBackup){
    compCfgBackup = { model: cfg.model|0, motor: cfg.motor|0, prop: cfg.prop|0, battery: cfg.battery|0 };
  }
  cfg.model = idx;
  cfg.motor = motorIdx;
  cfg.prop = propIdx;
  cfg.battery = batteryIdx;
  updatePerf();
  rebuildDroneModel();
  return true;
}
function compRestoreDrone(){
  if(!compCfgBackup) return false;
  cfg.model = compCfgBackup.model;
  cfg.motor = compCfgBackup.motor;
  cfg.prop = compCfgBackup.prop;
  cfg.battery = compCfgBackup.battery;
  compCfgBackup = null;
  updatePerf();
  rebuildDroneModel();
  return true;
}

/* расчётные характеристики текущей сборки */
const perf = { thrust:1, drag:1, rate:1, cap:1 };
function updatePerf(){
  const m  = model();
  const mt = MOTOR_OPTS[cfg.motor] || MOTOR_OPTS[1];
  const pr = PROP_OPTS[cfg.prop]   || PROP_OPTS[1];
  const bt = BATTERY_OPTS[cfg.battery] || BATTERY_OPTS[2];
  /* Пределы тяговооружённости: любая сборка должна уверенно висеть, но и
     «семь g» из 2807/5″/6S управлять невозможно — зажимаем в разумную полосу. */
  perf.thrust = Math.max(1.35, Math.min(2.8, m.twr * mt.thrust * pr.thrust * bt.thrust));
  perf.drag   = m.dragMul * pr.drag;
  perf.rate   = mt.rate;
  perf.cap    = bt.cap * (0.55 + 0.45 * m.scale) * (m.baseCap / 3500);
}

/* Коэффициент квадратичного сопротивления: ускорение a = -kd·|v|·v. */
function dragCoef(){ return model().dragK * (0.75 + 0.25 * perf.drag); }

/* Фактор разряда: ниже 15% заряда тяга падает. */
function batteryFactor(){
  return batteryCharge > 0.15 ? 1 : 0.25 + 0.75 * (batteryCharge / 0.15);
}

/* Номинальный газ висения (горизонт, полный заряд, вне экрана земли).
   Зависит от сборки: гоночный борт висит на ~14–30%, «Мини» — на ~50%. */
function hoverThrottleNominal(){
  return Math.max(0.05, Math.min(0.95, 1 / Math.max(0.01, perf.thrust)));
}

/* Газ висения с учётом текущих условий: экран земли, разряд, просадка.
   Именно он ставится в центр самовозвратного стика (stickThrottle). */
function hoverThrottle(){
  const agl = state.pos.y - GROUND_REST - groundHeightAt(state.pos.x, state.pos.z);
  const ge = 1 + 0.15 * Math.max(0, Math.min(1, 1 - agl/2));
  const tMax = Math.max(0.01, perf.thrust * ge * batteryFactor());
  let h = 1 / tMax;
  for(let i = 0; i < 4; i++){
    const sag = 1 - 0.08 * h * (1 - 0.5 * batteryCharge);
    h = 1 / (tMax * sag);
  }
  return Math.max(0.05, Math.min(0.95, h));
}

/* Газ из положения стика: центр = расчётное висение, крайние положения —
   0 и 100%. Для пульта в режиме 'full' — абсолютная шкала. */
function stickThrottle(ly){
  const hover = hoverThrottle();
  if(throttleCurve === 'full') return (ly + 1) / 2;
  return ly >= 0 ? hover + ly * (1 - hover) : hover * (1 + ly);
}

/* Падение тяги винтов от осевой скорости потока (advance ratio). */
function stallFactor(axial){
  const x = Math.max(0, axial) / THRUST_VREF;
  return 1 - Math.min(0.75, x*x);
}

/* Оценки для карточки сборки. Горизонт в Angle ограничен ассистентом
   (model.vmaxH), но если сборка физически не может столько — показываем
   физический предел: равновесие на максимальном наклоне ассистента. */
function topSpeedEstimate(){
  const sinT = Math.sin(ANGLE_TILT_MAX), cosT = Math.cos(ANGLE_TILT_MAX);
  /* в горизонтальном полёте скорость в осях корпуса: вперёд cosT, вниз sinT.
     Тяга по вертикали уравновешена (T·cosθ = mg), значит в горизонте
     доступно a = g·tgθ; дальше равновесие с сопротивлением. */
  const dragEff = DRAG_FRONT*cosT*cosT + DRAG_VERT*sinT*sinT;
  const aMax = GRAVITY * Math.tan(ANGLE_TILT_MAX);
  let lo = 0, hi = 80;
  for(let i = 0; i < 40; i++){
    const v = (lo + hi) / 2;
    if(aMax > dragCoef() * dragEff * v * v) lo = v; else hi = v;
  }
  return Math.min(model().vmaxH || 12, (lo + hi) / 2);
}
function climbEstimate(){
  let lo = 0, hi = 80;
  for(let i = 0; i < 40; i++){
    const v = (lo + hi) / 2;
    const a = GRAVITY * perf.thrust * stallFactor(v) - GRAVITY;
    if(a > dragCoef() * DRAG_VERT * v * v) lo = v; else hi = v;
  }
  return (lo + hi) / 2;
}

let drone = new THREE.Group();
drone.rotation.order = 'YXZ';
scene.add(drone);



/* цвета ориентации: перед/зад/лево/право */
const COL_FRONT = 0xff3b30;
const COL_BACK  = 0xf2f2f2;
const COL_LEFT  = 0x39d353;
const COL_RIGHT = 0x3b9dff;



/* ---------- реалистичные детали моделей БПЛА ---------- */
function droneCarbonTexture(){
  const canvas = document.createElement('canvas');
  canvas.width = 64; canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if(!ctx) return null;
  ctx.fillStyle = '#3f4852'; ctx.fillRect(0, 0, 64, 64);
  for(let y = 0; y < 64; y += 8){
    for(let x = 0; x < 64; x += 8){
      const odd = (((x / 8) | 0) + ((y / 8) | 0)) % 2;
      ctx.fillStyle = odd ? '#59636e' : '#48525c';
      ctx.fillRect(x, y, 8, 8);
      ctx.fillStyle = odd ? '#6b7682' : '#343d47';
      ctx.fillRect(x + 2, y + 2, 4, 4);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 4);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function droneMaterialSet(m){
  const topColor = new THREE.Color(m.bodyColor || 0x2c3138).offsetHSL(0, 0, 0.12);
  const accentColor = m.accentColor || 0x3b9dff;
  const carbonMap = droneCarbonTexture();
  return {
    carbon: new THREE.MeshStandardMaterial({ color:0xffffff, map:carbonMap, metalness:.35, roughness:.5 }),
    carbonPlain: new THREE.MeshStandardMaterial({ color:0x2b323a, metalness:.3, roughness:.55 }),
    shell: new THREE.MeshStandardMaterial({ color:m.bodyColor || 0x2c3138, metalness:.34, roughness:.4 }),
    shellTop: new THREE.MeshStandardMaterial({ color:topColor, metalness:.3, roughness:.28 }),
    shellDark: new THREE.MeshStandardMaterial({ color:0x20262d, metalness:.3, roughness:.5 }),
    plastic: new THREE.MeshStandardMaterial({ color:0x2d343c, metalness:.05, roughness:.66 }),
    arm: new THREE.MeshStandardMaterial({ color:0x2a3138, metalness:.15, roughness:.56 }),
    metal: new THREE.MeshStandardMaterial({ color:0xaab5bf, metalness:.9, roughness:.25 }),
    darkMetal: new THREE.MeshStandardMaterial({ color:0x424b54, metalness:.8, roughness:.32 }),
    rubber: new THREE.MeshStandardMaterial({ color:0x090b0e, metalness:0, roughness:.96 }),
    glass: new THREE.MeshStandardMaterial({ color:0x0c1a26, metalness:.65, roughness:.12, emissive:0x0a3550, emissiveIntensity:.22 }),
    accent: new THREE.MeshStandardMaterial({ color:accentColor, metalness:.35, roughness:.34 }),
    ledFront: new THREE.MeshStandardMaterial({ color:COL_FRONT, emissive:COL_FRONT, emissiveIntensity:1.1, roughness:.4 }),
    ledBack: new THREE.MeshStandardMaterial({ color:0xffffff, emissive:0xffffff, emissiveIntensity:1.0, roughness:.4 }),
    ledLeft: new THREE.MeshStandardMaterial({ color:COL_LEFT, emissive:COL_LEFT, emissiveIntensity:1.1, roughness:.4 }),
    ledRight: new THREE.MeshStandardMaterial({ color:COL_RIGHT, emissive:COL_RIGHT, emissiveIntensity:1.1, roughness:.4 }),
    prop: new THREE.MeshStandardMaterial({ color:0x252b32, metalness:.1, roughness:.58 }),
    propBlur: new THREE.MeshBasicMaterial({ color:0xb9d4e8, transparent:true, opacity:0, depthWrite:false, side:THREE.DoubleSide }),
  };
}

function droneRoundedGeo(w, h, d, r){
  const rr = Math.max(0.001, Math.min(r, w / 2, h / 2));
  const shape = new THREE.Shape();
  const x = -w / 2, y = -h / 2;
  shape.moveTo(x + rr, y);
  shape.lineTo(x + w - rr, y);
  shape.quadraticCurveTo(x + w, y, x + w, y + rr);
  shape.lineTo(x + w, y + h - rr);
  shape.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  shape.lineTo(x + rr, y + h);
  shape.quadraticCurveTo(x, y + h, x, y + h - rr);
  shape.lineTo(x, y + rr);
  shape.quadraticCurveTo(x, y, x + rr, y);
  const depth = Math.max(0.001, d - rr * 0.8);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth, steps:1, curveSegments:4,
    bevelEnabled:true, bevelSegments:2,
    bevelSize:rr * 0.4, bevelThickness:rr * 0.4,
  });
  geo.translate(0, 0, -depth / 2);
  return geo;
}

function droneAdd(parent, geo, mat, x, y, z, rx, ry, rz, cast){
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(x || 0, y || 0, z || 0);
  mesh.rotation.set(rx || 0, ry || 0, rz || 0);
  mesh.castShadow = cast !== false;
  mesh.receiveShadow = cast !== false;
  parent.add(mesh);
  return mesh;
}

function droneBar(parent, a, b, width, thick, mat, cast){
  const dir = b.clone().sub(a);
  const len = dir.length();
  if(len < 1e-5) return null;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(len, thick, width), mat);
  mesh.position.copy(a).add(b).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(1,0,0), dir.normalize());
  mesh.castShadow = cast !== false;
  mesh.receiveShadow = cast !== false;
  parent.add(mesh);
  return mesh;
}

function droneBolt(parent, x, y, z, s, mat){
  const geo = new THREE.CylinderGeometry(0.011*s, 0.011*s, 0.008*s, 6);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(x, y, z);
  mesh.castShadow = false;
  parent.add(mesh);
  return mesh;
}

function droneBladeGeo(radius, s){
  const r = Math.max(0.08, radius);
  const shape = new THREE.Shape();
  shape.moveTo(0.018*s, 0.014*s);
  shape.quadraticCurveTo(r*0.35, 0.05*s, r*0.9, 0.02*s);
  shape.quadraticCurveTo(r, 0.008*s, r*0.92, -0.009*s);
  shape.quadraticCurveTo(r*0.4, -0.042*s, 0.018*s, -0.012*s);
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth:0.006*s, steps:1, curveSegments:4,
    bevelEnabled:true, bevelSegments:1,
    bevelSize:0.003*s, bevelThickness:0.002*s,
  });
  geo.rotateX(-Math.PI/2);
  return geo;
}

function droneProp(s, radius, blades, mats, dir, front, detail){
  const group = new THREE.Group();
  const bladeGeo = droneBladeGeo(radius * 0.95, s);
  for(let i = 0; i < blades; i++){
    const blade = new THREE.Mesh(bladeGeo, mats.prop);
    blade.rotation.y = i * Math.PI * 2 / blades;
    blade.castShadow = false;
    group.add(blade);
  }
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.043*s, 0.05*s, 0.028*s, 10), mats.darkMetal);
  hub.castShadow = false;
  group.add(hub);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.048*s, 0.006*s, 5, 12), front ? mats.ledFront : mats.ledBack);
  ring.rotation.x = Math.PI / 2;
  ring.position.y = 0.012*s;
  ring.castShadow = false;
  group.add(ring);
  if(detail){
    const blur = new THREE.Mesh(new THREE.CircleGeometry(radius * 1.02, 20), mats.propBlur);
    blur.rotation.x = -Math.PI / 2;
    blur.position.y = 0.004*s;
    blur.visible = false;
    blur.castShadow = false;
    group.add(blur);
    group.userData.blur = blur;
  }
  group.userData.dir = dir;
  group.userData.front = front;
  return group;
}

function droneMotor(parent, mo, s, mats, radius, blades, detail){
  const pod = droneAdd(parent, new THREE.CylinderGeometry(0.10*s, 0.115*s, 0.07*s, 12),
    mats.darkMetal, mo.pos.x, mo.pos.y, mo.pos.z, 0, 0, 0, detail);
  pod.receiveShadow = false;
  if(detail){
    droneAdd(parent, new THREE.CylinderGeometry(0.13*s, 0.13*s, 0.012*s, 12),
      mats.carbonPlain, mo.pos.x, mo.pos.y - 0.035*s, mo.pos.z, 0, 0, 0, false);
  }
  droneAdd(parent, new THREE.CylinderGeometry(0.085*s, 0.09*s, 0.075*s, 14),
    mats.metal, mo.pos.x, mo.pos.y + 0.055*s, mo.pos.z, 0, 0, 0, detail);
  if(detail){
    droneAdd(parent, new THREE.CylinderGeometry(0.065*s, 0.07*s, 0.012*s, 12),
      mats.accent, mo.pos.x, mo.pos.y + 0.10*s, mo.pos.z, 0, 0, 0, false);
    droneAdd(parent, new THREE.CylinderGeometry(0.011*s, 0.011*s, 0.03*s, 8),
      mats.metal, mo.pos.x, mo.pos.y + 0.12*s, mo.pos.z, 0, 0, 0, false);
  }
  const ledRing = droneAdd(parent, new THREE.TorusGeometry(0.06*s, 0.007*s, 5, 12),
    mo.front ? mats.ledFront : mats.ledBack, mo.pos.x, mo.pos.y + 0.095*s, mo.pos.z, Math.PI/2, 0, 0, false);
  ledRing.receiveShadow = false;
  if(detail){
    for(let i = 0; i < 3; i++){
      const a = i * Math.PI * 2 / 3;
      droneBolt(parent, mo.pos.x + Math.cos(a)*0.095*s, mo.pos.y - 0.038*s, mo.pos.z + Math.sin(a)*0.095*s, s, mats.metal);
    }
  }
  const prop = droneProp(s, radius, blades, mats, mo.dir, mo.front, detail);
  prop.position.set(mo.pos.x, mo.pos.y + 0.135*s, mo.pos.z);
  parent.add(prop);
  return prop;
}

function droneBattery(parent, s, mats, x, y, z, w, h, d, detail){
  const body = droneAdd(parent, droneRoundedGeo(w, h, d, Math.min(w,h,d) * 0.18), mats.plastic, x, y, z, 0, 0, 0, true);
  body.receiveShadow = false;
  droneAdd(parent, new THREE.BoxGeometry(w*0.78, 0.006*s, d*0.70), mats.accent, x, y + h/2 + 0.004*s, z, 0, 0, 0, false);
  droneAdd(parent, new THREE.BoxGeometry(w*1.08, 0.008*s, d*0.16), mats.rubber, x, y + h/2 + 0.008*s, z, 0, 0, 0, false);
  droneAdd(parent, new THREE.BoxGeometry(w*0.22, h*0.35, 0.02*s), mats.darkMetal, x, y, z + d/2 + 0.005*s, 0, 0, 0, false);
  if(detail){
    const wire = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([
      new THREE.Vector3(x + w*0.2, y + h/2, z + d/2),
      new THREE.Vector3(x + w*0.35, y + h*0.7, z + d*0.35),
      new THREE.Vector3(x + w*0.4, y + h*0.3, z + d*0.15),
    ]), 8, 0.008*s, 5, false), mats.rubber);
    wire.castShadow = false;
    parent.add(wire);
  }
}

function droneGimbal(parent, s, mats, x, y, z, detail){
  droneAdd(parent, new THREE.CylinderGeometry(0.025*s, 0.025*s, 0.07*s, 8), mats.darkMetal, x, y + 0.04*s, z, 0, 0, 0, false);
  droneAdd(parent, new THREE.SphereGeometry(0.10*s, 16, 10), mats.shellDark, x, y, z, 0, 0, 0, detail);
  const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.046*s, 0.052*s, 0.055*s, 16), mats.glass);
  lens.rotation.x = Math.PI / 2;
  lens.position.set(x, y, z + 0.085*s);
  lens.castShadow = false;
  parent.add(lens);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.052*s, 0.007*s, 5, 14), mats.darkMetal);
  ring.position.set(x, y, z + 0.112*s);
  ring.castShadow = false;
  parent.add(ring);
}

function droneFpvCamera(parent, s, mats, x, y, z, tilt, detail){
  const group = new THREE.Group();
  group.position.set(x, y, z);
  group.rotation.x = tilt || 0;
  parent.add(group);
  droneAdd(group, droneRoundedGeo(0.14*s, 0.13*s, 0.16*s, 0.025*s), mats.shellDark, 0, 0, 0, 0, 0, 0, detail);
  const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.043*s, 0.048*s, 0.045*s, 16), mats.glass);
  lens.rotation.x = Math.PI / 2;
  lens.position.set(0, 0, 0.10*s);
  lens.castShadow = false;
  group.add(lens);
  const hood = new THREE.Mesh(new THREE.BoxGeometry(0.15*s, 0.012*s, 0.09*s), mats.carbonPlain);
  hood.position.set(0, 0.085*s, 0.07*s);
  hood.castShadow = false;
  group.add(hood);
}

function droneAntenna(parent, s, mats, x, y, z, rx, rz){
  const group = new THREE.Group();
  group.position.set(x, y, z);
  group.rotation.set(rx || 0, 0, rz || 0);
  parent.add(group);
  const len = 0.34*s;
  droneAdd(group, new THREE.CylinderGeometry(0.009*s, 0.012*s, len, 6), mats.rubber, 0, len/2, 0, 0, 0, 0, false);
  droneAdd(group, new THREE.SphereGeometry(0.025*s, 8, 6), mats.darkMetal, 0, len, 0, 0, 0, 0, false);
  droneAdd(group, new THREE.SphereGeometry(0.013*s, 6, 5), mats.ledFront, 0, len + 0.02*s, 0, 0, 0, 0, false);
}

function droneLed(parent, s, mat, x, y, z, size){
  droneAdd(parent, new THREE.SphereGeometry((size || 0.035)*s, 8, 6), mat, x, y, z, 0, 0, 0, false);
}

function droneMiniBody(g, s, mats, detail){
  droneAdd(g, droneRoundedGeo(0.46*s, 0.19*s, 0.84*s, 0.075*s), mats.shell, 0, 0.02*s, 0, 0, 0, 0, true);
  const top = droneAdd(g, new THREE.SphereGeometry(0.245*s, 18, 10), mats.shellTop, 0, 0.115*s, -0.02*s, 0, 0, 0, true);
  top.scale.set(1.02, 0.42, 1.62);
  droneAdd(g, droneRoundedGeo(0.36*s, 0.032*s, 0.70*s, 0.04*s), mats.shellDark, 0, -0.075*s, 0, 0, 0, 0, true);
  /* верхняя крышка батареи и передняя панель — чтобы силуэт читался как
     складной компакт, а не как плоская тарелка */
  droneAdd(g, droneRoundedGeo(0.27*s, 0.045*s, 0.36*s, 0.032*s), mats.shellDark, 0, 0.225*s, -0.07*s, 0, 0, 0, false);
  droneAdd(g, new THREE.BoxGeometry(0.22*s, 0.010*s, 0.035*s), mats.accent, 0, 0.252*s, -0.07*s, 0, 0, 0, false);
  droneAdd(g, droneRoundedGeo(0.27*s, 0.085*s, 0.18*s, 0.035*s), mats.shellTop, 0, 0.045*s, 0.39*s, 0, 0, 0, false);
  droneAdd(g, new THREE.BoxGeometry(0.19*s, 0.030*s, 0.018*s), mats.shellDark, 0, 0.052*s, 0.482*s, 0, 0, 0, false);
  droneAdd(g, new THREE.BoxGeometry(0.28*s, 0.012*s, 0.018*s), mats.ledFront, 0, 0.095*s, 0.424*s, 0, 0, 0, false);
  droneAdd(g, new THREE.BoxGeometry(0.30*s, 0.014*s, 0.11*s), mats.carbonPlain, 0, -0.015*s, -0.32*s, 0, 0, 0, false);
  for(const sx of [-1, 1]){
    droneAdd(g, new THREE.BoxGeometry(0.012*s, 0.035*s, 0.30*s), mats.shellDark, sx*0.225*s, 0.035*s, 0.03*s, 0, 0, 0, false);
  }
  droneGimbal(g, s, mats, 0, -0.095*s, 0.36*s, detail);
  for(const sx of [-1, 1]){
    for(const sz of [-1, 1]){
      const a = new THREE.Vector3(sx*0.15*s, -0.065*s, sz*0.20*s);
      const b = new THREE.Vector3(sx*0.20*s, -0.19*s, sz*0.25*s);
      droneBar(g, a, b, 0.032*s, 0.024*s, mats.rubber, false);
      droneAdd(g, new THREE.SphereGeometry(0.028*s, 8, 6), mats.rubber, b.x, b.y - 0.01*s, b.z, 0, 0, 0, false);
    }
  }
  droneLed(g, s, mats.ledLeft, 0.235*s, 0.035*s, 0.02*s, 0.026);
  droneLed(g, s, mats.ledRight, -0.235*s, 0.035*s, 0.02*s, 0.026);
  if(detail){
    for(const sx of [-1, 1]){
      droneAdd(g, new THREE.BoxGeometry(0.012*s, 0.016*s, 0.48*s), mats.carbonPlain, sx*0.232*s, 0.025*s, 0, 0, 0, 0, false);
    }
  }
}

function droneBaseBody(g, s, mats, detail){
  droneAdd(g, new THREE.BoxGeometry(0.42*s, 0.018*s, 0.92*s), mats.carbon, 0, 0.005*s, 0, 0, 0, 0, true);
  droneAdd(g, new THREE.BoxGeometry(0.34*s, 0.018*s, 0.50*s), mats.carbon, 0, 0.13*s, -0.04*s, 0, 0, 0, true);
  for(const x of [-1, 1]){
    for(const z of [-1, 1]){
      droneAdd(g, new THREE.CylinderGeometry(0.012*s, 0.012*s, 0.135*s, 8), mats.metal, x*0.135*s, 0.067*s, z*0.20*s, 0, 0, 0, false);
    }
  }
  droneAdd(g, new THREE.BoxGeometry(0.16*s, 0.045*s, 0.16*s), mats.shellDark, 0, 0.073*s, 0.02*s, 0, 0, 0, false);
  droneAdd(g, new THREE.BoxGeometry(0.10*s, 0.025*s, 0.13*s), mats.accent, 0, 0.10*s, 0.02*s, 0, 0, 0, false);
  for(const x of [-1, 1]){
    droneAdd(g, new THREE.BoxGeometry(0.018*s, 0.14*s, 0.18*s), mats.carbon, x*0.09*s, 0.10*s, 0.30*s, 0, 0, 0, false);
  }
  droneAdd(g, new THREE.BoxGeometry(0.20*s, 0.018*s, 0.06*s), mats.carbon, 0, 0.17*s, 0.28*s, 0, 0, 0, false);
  droneFpvCamera(g, s, mats, 0, 0.105*s, 0.34*s, -0.24, detail);
  droneBattery(g, s, mats, 0, 0.215*s, -0.08*s, 0.30*s, 0.09*s, 0.42*s, detail);
  droneAntenna(g, s, mats, -0.11*s, 0.16*s, -0.26*s, -0.38, 0.18);
  droneLed(g, s, mats.ledBack, 0.13*s, 0.145*s, -0.30*s, 0.025);
  droneLed(g, s, mats.ledBack, -0.13*s, 0.145*s, -0.30*s, 0.025);
  if(detail){
    droneAdd(g, new THREE.BoxGeometry(0.08*s, 0.012*s, 0.32*s), mats.accent, 0, 0.15*s, -0.25*s, 0, 0, 0, false);
  }
}

function droneRacingBody(g, s, mats, detail){
  droneAdd(g, new THREE.BoxGeometry(0.36*s, 0.014*s, 0.88*s), mats.carbon, 0, 0.005*s, 0, 0, 0, 0, true);
  droneAdd(g, new THREE.BoxGeometry(0.24*s, 0.014*s, 0.36*s), mats.carbon, 0, 0.10*s, 0.02*s, 0, 0, 0, true);
  for(const x of [-1, 1]){
    for(const z of [-1, 1]){
      droneAdd(g, new THREE.CylinderGeometry(0.010*s, 0.010*s, 0.10*s, 6), mats.metal, x*0.10*s, 0.052*s, z*0.14*s, 0, 0, 0, false);
    }
  }
  const canopy = droneAdd(g, new THREE.SphereGeometry(0.19*s, 16, 9), mats.shellTop, 0, 0.13*s, 0.10*s, 0, 0, 0, true);
  canopy.scale.set(0.9, 0.38, 1.45);
  droneAdd(g, new THREE.BoxGeometry(0.16*s, 0.016*s, 0.24*s), mats.accent, 0, 0.19*s, -0.02*s, 0, 0, 0, false);
  droneFpvCamera(g, s, mats, 0, 0.13*s, 0.30*s, -0.30, detail);
  droneBattery(g, s, mats, 0, 0.175*s, -0.10*s, 0.28*s, 0.08*s, 0.40*s, detail);
  droneAntenna(g, s, mats, 0.10*s, 0.13*s, -0.30*s, -0.42, -0.16);
  droneLed(g, s, mats.ledFront, 0.14*s, 0.135*s, 0.26*s, 0.022);
  droneLed(g, s, mats.ledBack, -0.14*s, 0.135*s, -0.35*s, 0.022);
  if(detail){
    droneAdd(g, new THREE.BoxGeometry(0.30*s, 0.012*s, 0.08*s), mats.accent, 0, 0.012*s, -0.32*s, 0, 0, 0, false);
  }
}

function droneHexaBody(g, s, mats, detail){
  droneAdd(g, new THREE.CylinderGeometry(0.32*s, 0.34*s, 0.022*s, 24), mats.carbon, 0, 0.005*s, 0, 0, 0, 0, true);
  droneAdd(g, new THREE.CylinderGeometry(0.245*s, 0.255*s, 0.020*s, 20), mats.carbon, 0, 0.12*s, 0, 0, 0, 0, true);
  for(const x of [-1, 1]){
    for(const z of [-1, 1]){
      droneAdd(g, new THREE.CylinderGeometry(0.013*s, 0.013*s, 0.12*s, 8), mats.metal, x*0.15*s, 0.062*s, z*0.16*s, 0, 0, 0, false);
    }
  }
  droneAdd(g, new THREE.BoxGeometry(0.20*s, 0.05*s, 0.20*s), mats.shellDark, 0, 0.075*s, 0, 0, 0, 0, false);
  droneAdd(g, droneRoundedGeo(0.34*s, 0.12*s, 0.34*s, 0.04*s), mats.shellDark, 0, -0.12*s, 0.03*s, 0, 0, 0, true);
  droneAdd(g, new THREE.BoxGeometry(0.30*s, 0.012*s, 0.06*s), mats.accent, 0, -0.055*s, 0.03*s, 0, 0, 0, false);
  const gps = droneAdd(g, new THREE.CylinderGeometry(0.075*s, 0.085*s, 0.035*s, 16), mats.shellTop, 0, 0.205*s, -0.12*s, 0, 0, 0, false);
  gps.receiveShadow = false;
  droneAdd(g, new THREE.CylinderGeometry(0.055*s, 0.055*s, 0.008*s, 16), mats.shellDark, 0, 0.225*s, -0.12*s, 0, 0, 0, false);
  droneGimbal(g, s, mats, 0, -0.045*s, 0.34*s, detail);
  droneBattery(g, s, mats, 0, 0.20*s, 0.02*s, 0.32*s, 0.10*s, 0.36*s, detail);
  droneAntenna(g, s, mats, 0.14*s, 0.17*s, -0.20*s, -0.28, -0.18);
  for(const x of [-1, 1]){
    droneBar(g, new THREE.Vector3(x*0.28*s, -0.03*s, 0.24*s), new THREE.Vector3(x*0.30*s, -0.24*s, 0.28*s), 0.035*s, 0.028*s, mats.darkMetal, false);
    droneBar(g, new THREE.Vector3(x*0.28*s, -0.03*s, -0.24*s), new THREE.Vector3(x*0.30*s, -0.24*s, -0.28*s), 0.035*s, 0.028*s, mats.darkMetal, false);
    droneBar(g, new THREE.Vector3(x*0.30*s, -0.24*s, -0.28*s), new THREE.Vector3(x*0.30*s, -0.24*s, 0.28*s), 0.035*s, 0.035*s, mats.rubber, false);
  }
  droneLed(g, s, mats.ledFront, 0.20*s, -0.01*s, 0.28*s, 0.026);
  droneLed(g, s, mats.ledBack, -0.20*s, -0.01*s, -0.28*s, 0.026);
}

let propBlurMaterial = null;
let propellers = [];
/* Навесной GLB-обвес дрона игрока: материалы с именами shell/shellTop/shellDark/
   accent/carbonPlain перекрашиваются под текущую модель; моторы, винты,
   батарея, LED и кастомизация остаются процедурными. */
function addDroneSkin(g, m, s, mats){
  const key = ({ mini2:'drone_skin_mini', base:'drone_skin_base', racing:'drone_skin_racing', hexa:'drone_skin_hexa' })[m.id];
  if(!key || !getAssetTemplate(key)) return;
  const skin = spawnAsset(key, {
    scale: s,
    onAsset: (clone)=>{
      clone.traverse(o => {
        if(o.isMesh && o.material && mats[o.material.name]) o.material = mats[o.material.name];
      });
    },
  }, null);
  g.add(skin);
}
function makeDroneMesh(m, lod){
  const detail = lod !== 'low';
  const g = new THREE.Group();
  g.rotation.order = 'YXZ';
  const s = m.scale;
  const mats = droneMaterialSet(m);
  const props = [];
  const isMini = m.id === 'mini2';
  const isHexa = m.id === 'hexa';
  const isRacing = m.id === 'racing';
  const isBase = m.id === 'base';
  const cnt = isHexa ? 6 : 4;
  const armLen = (isHexa ? 0.78 : isMini ? 0.58 : 0.62) * s;
  const motorY = (isMini ? 0.10 : 0.12) * s;
  const propOpt = PROP_OPTS[cfg.prop] || PROP_OPTS[1];
  const propRadius = propOpt.rad * 0.62 * s;
  const blades = isMini ? 2 : 3;

  if(isMini) droneMiniBody(g, s, mats, detail);
  else if(isBase) droneBaseBody(g, s, mats, detail);
  else if(isRacing) droneRacingBody(g, s, mats, detail);
  else droneHexaBody(g, s, mats, detail);
  if(detail) addDroneSkin(g, m, s, mats);

  const conf = [];
  for(let i = 0; i < cnt; i++){
    const a = (i + (isHexa ? 0 : 0.5)) * (Math.PI * 2 / cnt);
    const x = Math.sin(a) * armLen;
    const z = Math.cos(a) * armLen;
    conf.push({ pos:new THREE.Vector3(x, motorY, z), front:z > 0, dir:i % 2 === 0 ? 1 : -1, index:i });
  }

  conf.forEach((mo) => {
    if(isMini){
      droneBar(g, new THREE.Vector3(0, 0.015*s, 0), mo.pos, 0.075*s, 0.026*s, mats.arm, true);
      const hinge = new THREE.Vector3(mo.pos.x * 0.52, 0.06*s, mo.pos.z * 0.52);
      droneAdd(g, new THREE.CylinderGeometry(0.034*s, 0.034*s, 0.032*s, 8), mats.darkMetal,
        hinge.x, hinge.y, hinge.z, 0, Math.atan2(mo.pos.x, mo.pos.z), 0, false);
    } else {
      droneBar(g, new THREE.Vector3(0, 0.025*s, 0), new THREE.Vector3(mo.pos.x, motorY, mo.pos.z), 0.095*s, 0.022*s, mats.carbon, true);
    }
    if(isBase){
      const guard = droneAdd(g, new THREE.TorusGeometry(propRadius * 1.13, 0.012*s, 6, 20), mats.carbonPlain,
        mo.pos.x, mo.pos.y + 0.145*s, mo.pos.z, Math.PI/2, 0, 0, false);
      guard.receiveShadow = false;
      for(let k = 0; k < 3; k++){
        const a = k * Math.PI * 2 / 3;
        droneBar(g, new THREE.Vector3(mo.pos.x + Math.cos(a)*propRadius*1.10, mo.pos.y + 0.02*s, mo.pos.z + Math.sin(a)*propRadius*1.10),
          new THREE.Vector3(mo.pos.x + Math.cos(a)*propRadius*1.10, mo.pos.y + 0.145*s, mo.pos.z + Math.sin(a)*propRadius*1.10),
          0.014*s, 0.010*s, mats.carbonPlain, false);
      }
    }
    const prop = droneMotor(g, mo, s, mats, propRadius, blades, detail);
    if(isMini){
      droneAdd(g, new THREE.CylinderGeometry(0.075*s, 0.09*s, 0.055*s, 10), mats.shellDark,
        mo.pos.x, mo.pos.y - 0.005*s, mo.pos.z, 0, 0, 0, false);
    }
    props.push(prop);
  });

  /* боковые навигационные огни и хвостовой маяк */
  if(isMini){
    droneLed(g, s, mats.ledLeft, 0.245*s, -0.005*s, -0.16*s, 0.022);
    droneLed(g, s, mats.ledRight, -0.245*s, -0.005*s, -0.16*s, 0.022);
  } else {
    droneLed(g, s, mats.ledLeft, 0.16*s, 0.18*s, -0.32*s, 0.022);
    droneLed(g, s, mats.ledRight, -0.16*s, 0.18*s, -0.32*s, 0.022);
  }
  if(detail && !isMini){
    droneAdd(g, new THREE.BoxGeometry(0.16*s, 0.008*s, 0.018*s), mats.ledLeft, 0.13*s, 0.19*s, -0.35*s, 0, 0, 0, false);
    droneAdd(g, new THREE.BoxGeometry(0.16*s, 0.008*s, 0.018*s), mats.ledRight, -0.13*s, 0.19*s, -0.35*s, 0, 0, 0, false);
  }
  return { group:g, props, blurMaterial:mats.propBlur };
}

/* Упрощённая модель для бортов соперников: узнаваемый силуэт без мелкой
   детализации. В сетевой игре одновременно может быть до 8 аппаратов. */
function makeDroneMeshLow(m){
  const rivalKey = ({ mini2:'drone_rival_mini', base:'drone_rival_base', racing:'drone_rival_racing', hexa:'drone_rival_hexa' })[m.id] || '';
  if(rivalKey && getAssetTemplate(rivalKey)){
    const wrap = new THREE.Group();
    wrap.rotation.order = 'YXZ';
    const root = spawnAsset(rivalKey, {});
    root.scale.setScalar(m.scale || 1);
    /* Лёгкие борта соперников (до 8 в сети/NPC): без теней. */
    root.traverse(o => { if(o.isMesh){ o.castShadow = false; o.receiveShadow = false; } });
    wrap.add(root);
    return { group:wrap, props:[] };
  }
  const g = new THREE.Group();
  g.rotation.order = 'YXZ';
  const s = m.scale;
  const mats = droneMaterialSet(m);
  const props = [];
  const armLen = 0.58 * s;
  const propOpt = PROP_OPTS[cfg.prop] || PROP_OPTS[1];
  const propRadius = propOpt.rad * 0.62 * s;

  droneAdd(g, droneRoundedGeo(0.46*s, 0.19*s, 0.84*s, 0.075*s), mats.shell, 0, 0.02*s, 0, 0, 0, 0, true);
  const top = droneAdd(g, new THREE.SphereGeometry(0.245*s, 14, 8), mats.shellTop, 0, 0.115*s, -0.02*s, 0, 0, 0, true);
  top.scale.set(1.02, 0.42, 1.62);
  droneAdd(g, droneRoundedGeo(0.36*s, 0.032*s, 0.70*s, 0.04*s), mats.shellDark, 0, -0.075*s, 0, 0, 0, 0, true);
  droneAdd(g, droneRoundedGeo(0.24*s, 0.035*s, 0.34*s, 0.03*s), mats.shellDark, 0, 0.225*s, -0.07*s, 0, 0, 0, false);
  droneGimbal(g, s, mats, 0, -0.095*s, 0.36*s, false);
  for(let i = 0; i < 4; i++){
    const a = (i + 0.5) * (Math.PI * 2 / 4);
    const x = Math.sin(a) * armLen, z = Math.cos(a) * armLen;
    const mo = { pos:new THREE.Vector3(x, 0.10*s, z), front:z > 0, dir:i % 2 === 0 ? 1 : -1 };
    droneBar(g, new THREE.Vector3(0, 0.015*s, 0), mo.pos, 0.075*s, 0.026*s, mats.arm, true);
    props.push(droneMotor(g, mo, s, mats, propRadius, 2, false));
  }
  droneLed(g, s, mats.ledLeft, 0.235*s, 0.035*s, 0.02*s, 0.026);
  droneLed(g, s, mats.ledRight, -0.235*s, 0.035*s, 0.02*s, 0.026);
  return { group:g, props };
}

function rebuildDroneModel(){
  const built = makeDroneMesh(model());
  scene.remove(drone);
  disposeTree(drone);
  drone = built.group;
  propellers = built.props;
  propBlurMaterial = built.blurMaterial || null;
  scene.add(drone);
  /* Если GLB-обвес ещё не загрузился к моменту сборки, пересобираем дрон после
     его загрузки (один раз: после пересборки в группе появляется asset:drone_skin_*). */
  const skinKey = ({ mini2:'drone_skin_mini', base:'drone_skin_base', racing:'drone_skin_racing', hexa:'drone_skin_hexa' })[model().id];
  if(skinKey && !getAssetTemplate(skinKey) && !drone.children.some(c => c.name === 'asset:' + skinKey)){
    preloadPack('drone_skins').then(()=>{
      if(getAssetTemplate(skinKey) && !drone.children.some(c => c.name === 'asset:' + skinKey)) rebuildDroneModel();
    });
  }
}

updatePerf();
rebuildDroneModel();

/* тень-пятно под дроном для лучшего ощущения высоты */
const shadowBlob = new THREE.Mesh(
  new THREE.CircleGeometry(1.2,32),
  new THREE.MeshBasicMaterial({ color:0x000000, transparent:true, opacity:0.28, depthWrite:false })
);
shadowBlob.rotation.x = -Math.PI/2;
shadowBlob.position.y = 0.02;
scene.add(shadowBlob);

/* ============================================================
   Состояние дрона
   ============================================================ */
const state = {
  pos: new THREE.Vector3(0, GROUND_REST, 0),
  vel: new THREE.Vector3(),
  yaw: 0, pitch: 0, roll: 0,
  quat: new THREE.Quaternion(),  // каноническая ориентация (acro — кватернионная интеграция)
  ratePitch: 0, rateRoll: 0, rateYaw: 0,  // текущие угловые скорости Acro, рад/с
  vErrInt: 0                     // интегратор высоты ассистента Angle, м/с²
};

/* ============================================================
   Режимы полёта: 'angle' (автостабилизация) и 'acro'
   ============================================================ */
const FM_KEY = 'pioneer-web-fly-mode';
const FLIGHT_MODES = { angle:'Стабилизация', acro:'Акро' };
let flightMode = 'angle';
try{ const sv = localStorage.getItem(FM_KEY); if(sv && FLIGHT_MODES[sv]) flightMode = sv; }catch(_){}

function setFlightMode(m){
  if(!FLIGHT_MODES[m] || m === flightMode) return;
  flightMode = m;
  /* при смене режима не переносим накопленные угловые скорости и интегратор */
  state.ratePitch = state.rateRoll = state.rateYaw = 0;
  state.vErrInt = 0;
  try{ localStorage.setItem(FM_KEY, m); }catch(_){}
  updateFlightModeUI();
}

function updateFlightModeUI(){
  const btn = document.getElementById('modeBtn');
  if(btn) btn.textContent = 'Режим: ' + FLIGHT_MODES[flightMode];
}
function toggleFlightMode(){ setFlightMode(flightMode === 'angle' ? 'acro' : 'angle'); }

/* ============================================================
   Ввод: виртуальные стики (мышь + тач) + клавиатура
   ============================================================ */
const stickL = { x:0, y:0 };
const stickR = { x:0, y:0 };
const keys = {};
const sticks = [];
/* Пульт отвалился/выключен: стики нельзя оставлять в последнем положении,
   иначе борт продолжает лететь по последней команде. */
function zeroSticks(){
  stickL.x = stickL.y = stickR.x = stickR.y = 0;
}
/* Квантованный снимок стиков для сети/записи повтора: 4 числа −1…1 до 0.01
   (порядок: левый X/газ, левый Y/рыскание, правый X/крен, правый Y/тангаж —
   так же, как [lx,ly,rx,ry] в updatePhysics и в хвосте сэмпла повтора). */
function netStickSnapshot(){
  const q = (v) => Math.round(clamp(Number(v) || 0, -1, 1) * 100) / 100;
  return [q(appliedSticks.lx), q(appliedSticks.ly), q(appliedSticks.rx), q(appliedSticks.ry)];
}

function knobRadius(el){
  return Math.max(1, el.getBoundingClientRect().width/2 - 16);
}

function setupStick(el, out){
  const knob = el.querySelector('.knob');
  let activeId = null;
  let dragging = false;

  function apply(e){
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width/2, cy = r.top + r.height/2;
    const max = r.width/2 - 16;
    let dx = e.clientX - cx, dy = e.clientY - cy;
    const d = Math.hypot(dx,dy);
    if(d > max){ dx = dx/d*max; dy = dy/d*max; }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    out.x = dx/max;
    out.y = -dy/max;   // вверх = +1
  }
  function reset(){
    activeId = null;
    dragging = false;
    knob.style.transform = 'translate(0,0)';
    out.x = 0; out.y = 0;
  }

  el.addEventListener('pointerdown', e=>{
    if(activeId !== null) return;
    activeId = e.pointerId;
    dragging = true;
    try{ el.setPointerCapture(e.pointerId); }catch(_){}
    apply(e); e.preventDefault();
  });
  el.addEventListener('pointermove', e=>{
    if(e.pointerId !== activeId) return;
    apply(e); e.preventDefault();
  });
  const end = e=>{ if(e.pointerId === activeId) reset(); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('lostpointercapture', end);

  sticks.push({ el, knob, out, isDragging: ()=>dragging });
}
setupStick(document.getElementById('stickLeft'), stickL);
setupStick(document.getElementById('stickRight'), stickR);

// Отрисовка положения ручек с учётом суммарного ввода (стик + клавиатура).
// Пока стик перетаскивают мышью/пальцем — не трогаем (им управляет pointermove).
function syncStickVisuals(lx, ly, rx, ry){
  const pairs = [[lx,ly],[rx,ry]];
  sticks.forEach((s, i)=>{
    if(s.isDragging()) return;
    const [x, y] = pairs[i];
    const max = knobRadius(s.el);
    s.knob.style.transform = `translate(${x*max}px, ${-y*max}px)`;
  });
}

/* Сетевой заезд фиксирует трассу, режим, модель и общий таймер: локальные
   сервисные команды не должны менять попытку в обход хоста. */
function netRaceControlsLocked(){
  return !!(netRoom.active && netRoom.info && netRoom.info.started);
}
function gameModalOpen(){
  return !!(gpCalOpen || cfgOpen || netModalEl.classList.contains('show'));
}
function oneShotKeyAllowed(code){
  if(code === 'KeyC') return true;
  if(netRaceControlsLocked()) return false;
  if(code === 'KeyR' || code === 'KeyN' || code === 'KeyM' || code === 'KeyF') return false;
  return !/^Digit/.test(code);
}
addEventListener('keydown', e=>{
  if(REPLAY_MODE) return;
  const tag = e.target && e.target.tagName;
  /* В полях ввода не перехватываем буквы/пробел/стрелки — иначе нельзя
     ввести имя в сетевом окне и случайно улететь/сбросить уровень. */
  if(tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
  /* Горячие клавиши режима студии (только наблюдатель/админ, без модалок). */
  if(netSpectator && netRoom && netRoom.active && stStep === 0 && !gameModalOpen()
     && !pauseOverlay && !overlayEl.classList.contains('show')
     && !e.ctrlKey && !e.metaKey && specStudioSupported()
     && specDesk.on && specStudio.enabled && /^Digit[1-6]$/.test(e.code) && !e.repeat){
    e.preventDefault();
    const idx = Number(e.code.slice(5)) - 1;
    if(e.altKey) specDeskTakeFpv(idx, true);
    else specDeskTakeFpv(idx, false);
    return;
  }
  if(netSpectator && netRoom && netRoom.active && stStep === 0 && !gameModalOpen()
     && !pauseOverlay && !overlayEl.classList.contains('show')
     && !e.ctrlKey && !e.metaKey && !e.altKey && specStudioSupported()){
    if(e.code === 'KeyT' && !e.repeat){ e.preventDefault(); specStudioToggle(); return; }
    if(e.code === 'KeyB' && !e.repeat){ e.preventDefault(); specStudioCycleLayout(); return; }
    if(e.code === 'KeyL' && !e.repeat){ e.preventDefault(); specStudioLockToggle(); return; }
    if(e.code === 'KeyV' && !e.repeat){ e.preventDefault(); specFreecamToggle(); return; }
    if(e.code === 'KeyX' && !e.repeat){ e.preventDefault(); specInstantToggle(); return; }
    if(e.code === 'Enter' && !e.repeat && specDesk.on && specStudio.enabled){
      e.preventDefault(); specDeskTake(); return;
    }
    if(e.code === 'KeyP' && !e.repeat && specDesk.on && specStudio.enabled){
      e.preventDefault(); specDeskCyclePreview(1); return;
    }
    if(e.code === 'KeyG' && !e.repeat && specDesk.on && specStudio.enabled){
      e.preventDefault();
      const rows = netRaceSortRows();
      const leadId = rows[0] ? String(rows[0].id) : '';
      const idx = (((Number(specDesk.gateIdx) || 0) % Math.max(1, netRaceTotal())) + Math.max(1, netRaceTotal())) % Math.max(1, netRaceTotal());
      specDesk.gateIdx = idx + 1;
      if(leadId){
        specDesk.preview = {
          key: 'gate:' + leadId, kind: 'gate', ids: [leadId], pilotId: leadId,
          label: 'Ворота ' + (idx + 1), reason: 'gate', score: 0, gateIndex: idx,
        };
        specStudioHudKey = '';
        specLastHud = 0;
      }
      return;
    }
  }
  /* пока открыт стартовый экран — игровые клавиши не работают (кроме Esc) */
  if(stStep !== 0 && e.code !== 'Escape') return;
  /* пауза, результаты и модальные окна блокируют игровые горячие клавиши */
  if(pauseOverlay && e.code !== 'Escape') return;
  if(overlayEl.classList.contains('show') && !pauseOverlay && e.code !== 'Escape') return;
  if(gameModalOpen() && e.code !== 'Escape') return;
  if(e.code === 'Escape'){
    if(pauseOverlay){ closePause(); return; }
    if(levelmenuEl.classList.contains('open')){ closeLevelMenu(); return; }
    if(stStep === 0 && !gpCalOpen && !cfgOpen && !netModalEl.classList.contains('show')) openPause();
    closeLevelMenu();
    return;
  }
  const oneShot = e.code === 'KeyC' || e.code === 'KeyR' || e.code === 'KeyN'
    || e.code === 'KeyF' || e.code === 'KeyM' || /^Digit/.test(e.code);
  /* В сетевом заезде уровни/модель/режим задаёт комната, а не игрок. */
  if(oneShot && !oneShotKeyAllowed(e.code)) return;
  keys[e.code] = true;
  if(oneShot && !e.repeat){
    if(e.code === 'KeyC') cycleCamera();
    if(e.code === 'KeyR') resetDrone();
    if(e.code === 'KeyN') nextLevel();
    if(e.code === 'KeyF') toggleFlightMode();
    if(e.code === 'KeyM') openCfgModal();
    if(e.code.startsWith('Digit')){
      const n = parseInt(e.code.slice(5),10);
      /* 1…9 — уровни 1–9, 0 — уровень 10; далее — клавиша N или меню */
      const idx = (n === 0) ? 9 : n - 1;
      if(idx >= 0 && idx < LEVELS.length) loadLevel(idx);
    }
  }
  if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Space'].includes(e.code)) e.preventDefault();
});
addEventListener('keyup', e=>{
  keys[e.code] = false;
  /* Shift + ↑/↓ меняет наклон камеры — фиксируем результат при отпускании */
  if(e.code === 'ArrowUp' || e.code === 'ArrowDown') saveCamTilt();
});
/* Уход со вкладки в одиночном полёте — автоматическая пауза. */
document.addEventListener('visibilitychange', ()=>{
  if(!document.hidden) return;
  for(const k in keys) keys[k] = false;
  if(canPauseGame()) openPause();
});
addEventListener('blur', ()=>{
  if(!appInputReady) return;
  for(const k in keys) keys[k]=false;
  saveCamTilt();
  /* Некоторые браузеры при переключении окна не выставляют document.hidden.
     Одиночный полёт не должен продолжаться за спиной у пользователя. */
  if(canPauseGame()) openPause();
});

const clamp = (v,a,b)=>Math.max(a,Math.min(b,v));
const deadzone = (v, dz)=>Math.abs(v) < dz ? 0 : (v - Math.sign(v)*dz) / (1 - dz);

/* ============================================================
   Пульт (Gamepad API) — BetaFPV и любой USB-джойстик/HID
   Расклад по умолчанию: Mode 2 (левый стик — газ/рыскание,
   правый — тангаж/крен). Значения осей для каждого пульта
   уточняются в окне калибровки и хранятся в localStorage.
   ============================================================ */
const GP_KEY = 'pioneer-web-fly-gamepad';

// Смысловые каналы: какую ось Джойстика во что превращаем.
const GP_CHANNELS = [
  { id:'yaw',      label:'Рыскание',  group:'left',  def: 3,     invert:false },
  { id:'throttle', label:'Газ',       group:'left',  def: 2,     invert:false },
  { id:'pitch',    label:'Тангаж',    group:'right', def: 1,     invert:false },
  { id:'roll',     label:'Крен',      group:'right', def: 0,     invert:false },
];

const DEFAULT_GP = {
  enabled: true,
  axes: { yaw:3, throttle:2, pitch:1, roll:0 },
  invert: { yaw:false, throttle:false, pitch:false, roll:false },
  deadzone: 0.06,
  throttleMode: 'centered',   // 'centered' — самовозвратный стик (Mode 2), 'full' — от края до края
  armButton: -1,              // кнопка «взвести» (значение индекса Gamepad API), -1 = без кнопки
};
/* Активная кривая газа: 'centered' — центр стика = расчётное висение,
   'full' — абсолютная шкала 0…100% (для несамовозвратного стика). */
let throttleCurve = 'centered';

function gpClone(o){ return JSON.parse(JSON.stringify(o)); }

function loadGpConfig(){
  try{
    const raw = localStorage.getItem(GP_KEY);
    if(!raw) return gpClone(DEFAULT_GP);
    const saved = JSON.parse(raw);
    return {
      ...gpClone(DEFAULT_GP),
      ...saved,
      axes:   { ...DEFAULT_GP.axes,   ...(saved.axes||{}) },
      invert: { ...DEFAULT_GP.invert, ...(saved.invert||{}) },
    };
  }catch(_){ return gpClone(DEFAULT_GP); }
}
function saveGpConfig(cfg){
  try{ localStorage.setItem(GP_KEY, JSON.stringify(cfg)); }catch(_){}
}

const gamepad = {
  config: loadGpConfig(),
  raw: null,          // Gamepad из навигатора (сырой)
  list: [],           // все активные устройства [{index, id, axes, buttons, moved}]
  connected: false,
  id: '',
  axisIndex: -1,      // индекс выбранного устройства
  preferredIndex: null, // ручной выбор устройства (или авто)
  axes: [],           // сырые значения осей выбранного устройства
  buttons: [],        // сырые значения кнопок выбранного устройства
  active: false,      // используется ли пульт как источник управления
  armLatch: false,    // для кнопки arm — фиксируем нажатие
  count: 0,           // сколько активных устройств видит браузер
  lastActivity: 0,
};
let gpCalOpen = false;
let gpAssigning = null;   // канал, ожидающий назначения оси

/* ============================================================
   WebHID — прямое чтение HID-отчётов в обход Gamepad API.
   Нужен для пультов (BetaFPV и др.), которые Windows видит
   (joy.cpl), но Chrome в gamepad-список не добавляет из-за
   нестандартного дескриптора. Пульт подключается кнопкой в
   окне «Настройка пульта» и далее используется как обычное
   устройство — калибровка осей и кнопок работает так же.
   ============================================================ */
const WEBHID_PAD_INDEX = 1000;   // синтетический индекс «устройства»
const HID_AXIS_USAGES = new Set([0x30,0x31,0x32,0x33,0x34,0x35,0x36,0x37,0x38]);

const webhid = {
  supported: !!(navigator.hid && navigator.hid.addEventListener),
  device: null,
  opened: false,
  id: '',
  axes: [],
  buttons: [],
  layouts: null,      // Map<reportId, layout>
  moved: false,
  lastActivity: 0,
};

function webhidConnected(){ return webhid.opened && !!webhid.device; }

/* Отдаёт WebHID-пульт в том же виде, что и Gamepad из навигатора. */
function webhidPseudoPad(){
  if(!webhidConnected()) return null;
  return {
    index: WEBHID_PAD_INDEX,
    id: webhid.id || 'USB HID пульт',
    connected: true,
    axes: webhid.axes,
    buttons: webhid.buttons,
    moved: webhid.moved,
  };
}

/* Разбираем дескриптор: какие биты каждого отчёта — это оси и кнопки. */
function webhidBuildLayouts(device){
  const layouts = new Map();
  const seen = new Set();
  const visit = (cols)=>{
    for(const c of (cols || [])){
      for(const r of (c.inputReports || [])){
        if(seen.has(r.reportId)) continue;
        seen.add(r.reportId);
        let layout = webhidBuildReport(r, false);
        /* Нестандартный дескриптор (vendor usage) — пробуем по размеру полей. */
        if(!layout.axisCount && !layout.buttonCount) layout = webhidBuildReport(r, true);
        layouts.set(r.reportId, layout);
      }
      if(c.children && c.children.length) visit(c.children);
    }
  };
  visit(device.collections || []);
  return layouts;
}

function webhidBuildReport(report, loose){
  let bit = 0, axisIdx = 0, btnIdx = 0;
  const fields = [];
  for(const item of (report.items || [])){
    const size  = item.reportSize  | 0;
    const count = item.reportCount | 0;
    if(size <= 0 || count <= 0) continue;
    if(!item.isConstant){
      const up = item.usagePage, us = item.usage;
      const isAxis = loose ? (size > 1) : (up === 0x01 && HID_AXIS_USAGES.has(us));
      const isBtn  = loose ? (size === 1) : (up === 0x09);
      if(isAxis){
        for(let k=0;k<count;k++){
          fields.push({ t:'a', bit:bit+k*size, size, min:item.logicalMinimum, max:item.logicalMaximum, idx:axisIdx++ });
        }
      } else if(isBtn){
        for(let k=0;k<count;k++){
          fields.push({ t:'b', bit:bit+k*size, size, min:item.logicalMinimum, max:item.logicalMaximum, idx:btnIdx++ });
        }
      }
    }
    bit += size * count;
  }
  return { fields, totalBits:bit, dataBytes:Math.ceil(bit/8), axisCount:axisIdx, buttonCount:btnIdx };
}

function webhidReadBits(data, bitOff, size, signed){
  let v = 0;
  for(let i=0;i<size;i++){
    const b = bitOff + i;
    const byte = b >> 3, bit = b & 7;
    if(byte < data.byteLength) v += ((data.getUint8(byte) >> bit) & 1) * Math.pow(2, i);
  }
  if(signed && size > 1){
    const half = Math.pow(2, size - 1);
    if(v >= half) v -= Math.pow(2, size);
  }
  return v;
}

function webhidDecode(reportId, data){
  const layout = webhid.layouts && webhid.layouts.get(reportId);
  if(!layout) return;
  /* Chrome обычно отдаёт data без байта reportId, но подстрахуемся. */
  const shift = (reportId !== 0 && data.byteLength > layout.dataBytes) ? 8 : 0;
  if(webhid.axes.length    !== layout.axisCount)   webhid.axes    = new Array(layout.axisCount).fill(0);
  if(webhid.buttons.length !== layout.buttonCount) webhid.buttons = new Array(layout.buttonCount).fill(0);
  let changed = false;
  for(const f of layout.fields){
    const raw = webhidReadBits(data, f.bit + shift, f.size, f.min < 0);
    if(f.t === 'a'){
      const half = (f.max - f.min) / 2 || 1;
      const val = clamp((raw - (f.min + f.max) / 2) / half, -1, 1);
      if(Math.abs(val - webhid.axes[f.idx]) > 0.001) changed = true;
      webhid.axes[f.idx] = val;
    } else {
      const val = raw > 0 ? 1 : 0;
      if(val !== webhid.buttons[f.idx]) changed = true;
      webhid.buttons[f.idx] = val;
    }
  }
  if(changed){ webhid.moved = true; webhid.lastActivity = performance.now(); }
}

function webhidOnReport(e){
  try{ webhidDecode(e.reportId, e.data); }catch(_){}
}

function webhidOnNativeDisconnect(e){
  if(e && e.device && e.device === webhid.device) webhidCloseDevice();
}

async function webhidOpenDevice(device, quiet){
  if(!webhid.supported || !device) return;
  if(webhid.device === device && webhid.opened) return;
  await webhidCloseDevice(true);
  try{ await device.open(); }
  catch(_){ if(!quiet) webhidUpdateUi('Нет доступа к устройству'); return; }
  webhid.device = device;
  webhid.opened = true;
  webhid.id = 'HID: ' + (device.productName || ('0x' + device.vendorId.toString(16)));
  webhid.layouts = webhidBuildLayouts(device);
  let nAx = 0, nBtn = 0;
  for(const L of webhid.layouts.values()){ nAx = Math.max(nAx, L.axisCount); nBtn = Math.max(nBtn, L.buttonCount); }
  webhid.axes = new Array(nAx).fill(0);
  webhid.buttons = new Array(nBtn).fill(0);
  webhid.moved = true;
  device.addEventListener('inputreport', webhidOnReport);
  gamepad.preferredIndex = WEBHID_PAD_INDEX;
  webhidUpdateUi();
  gpPoll();
  updateGamepadHud();
  if(gpCalOpen){ buildGpAxesLive(); buildGpButtonSelects(); updateGpCalibrationLive(); }
  if(!nAx && !nBtn) webhidUpdateUi('Дескриптор не распознан');
}

async function webhidCloseDevice(silent){
  const d = webhid.device;
  if(d){
    try{ d.removeEventListener('inputreport', webhidOnReport); }catch(_){}
    try{ await d.close(); }catch(_){}
  }
  webhid.device = null;
  webhid.opened = false;
  webhid.id = '';
  webhid.axes = [];
  webhid.buttons = [];
  webhid.layouts = null;
  if(gamepad.preferredIndex === WEBHID_PAD_INDEX) gamepad.preferredIndex = null;
  if(!silent){
    webhidUpdateUi();
    gpPoll();
    updateGamepadHud();
    if(gpCalOpen) updateGpCalibrationLive();
  }
}

async function webhidRequest(){
  if(!webhid.supported){ webhidUpdateUi('Браузер не поддерживает WebHID'); return; }
  let devices = [];
  try{ devices = await navigator.hid.requestDevice({ filters: [] }) || []; }
  catch(err){
    if(err && err.name === 'TypeError'){
      /* некоторые версии Chrome не принимают пустой filters */
      try{
        devices = await navigator.hid.requestDevice({ filters: [
          { usagePage:0x01, usage:0x04 }, { usagePage:0x01, usage:0x05 },
          { usagePage:0x01, usage:0x06 }, { usagePage:0x01, usage:0x08 },
          { vendorId:0x0483 },
        ]}) || [];
      }catch(_){ webhidUpdateUi('Выбор отменён'); return; }
    } else { webhidUpdateUi('Выбор отменён'); return; }
  }
  if(!devices.length){ webhidUpdateUi('Устройство не выбрано'); return; }
  await webhidOpenDevice(devices[0]);
}

async function webhidAutoReconnect(){
  if(!webhid.supported || webhid.opened) return;
  try{
    const granted = await navigator.hid.getDevices();
    if(granted && granted.length){ await webhidOpenDevice(granted[0], true); webhidUpdateUi(); }
  }catch(_){}
}

function webhidUpdateUi(msg){
  const st  = document.getElementById('webhidStatus');
  const con = document.getElementById('webhidConnect');
  const dis = document.getElementById('webhidDisconnect');
  if(!st) return;
  if(!webhid.supported){
    st.textContent = '○ Не поддерживается этим браузером';
    st.className = '';
    if(con) con.disabled = true;
    if(dis) dis.style.display = 'none';
    return;
  }
  if(webhidConnected()){
    const nm = (webhid.device && webhid.device.productName) || webhid.id || 'HID-устройство';
    st.textContent = '● ' + String(nm).slice(0, 36);
    st.className = 'ok';
    if(con) con.textContent = '🔌 Подключить другое';
    if(dis) dis.style.display = '';
  } else {
    st.textContent = '○ ' + (msg || 'Не подключено');
    st.className = '';
    if(con) con.textContent = '🔌 Подключить напрямую';
    if(dis) dis.style.display = 'none';
  }
}

function gpPoll(){
  const pads = (navigator.getGamepads && navigator.getGamepads()) || [];
  /* список всех активных устройств */
  const list = [];
  for(let i=0; i<pads.length; i++){
    const p = pads[i];
    if(p && p.axes && p.axes.length){
      const axes = Array.from(p.axes);
      const buttons = Array.from(p.buttons || []).map(b => (typeof b === 'number' ? b : b.value));
      const prev = gamepad.list.find(g => g.index === p.index);
      /* «живое» устройство — у которого оси/кнопки реально меняются */
      const moved = prev
        ? prev.moved || prev.axes.some((v, k) => Math.abs(v - (axes[k] ?? 0)) > 0.01)
            || prev.buttons.some((v, k) => Math.abs(v - (buttons[k] ?? 0)) > 0.01)
        : false;
      list.push({ index: p.index, id: p.id || ('Пульт ' + p.index), connected: p.connected !== false, axes, buttons, moved });
    }
  }
  /* WebHID-пульт (подключён напрямую) — в общем списке устройств. */
  const hidPad = webhidPseudoPad();
  if(hidPad) list.push(hidPad);
  gamepad.list = list;
  gamepad.count = list.length;

  /* текущее устройство: ручной выбор > автопоиск «живого» > первое доступное */
  let pad = null;
  if(gamepad.preferredIndex != null){
    pad = list.find(g => g.index === gamepad.preferredIndex) || null;
    if(!pad) gamepad.preferredIndex = null;      /* устройство отпало */
  }
  if(!pad){
    pad = list.find(g => g.moved) || null;
    if(pad) gamepad.preferredIndex = pad.index;  /* захватываем «живое» */
  }
  if(!pad && list.length){ pad = list[0]; }

  gamepad.raw = pad;
  const wasConnected = gamepad.connected;
  gamepad.connected = !!pad;
  gamepad.id = pad ? pad.id : '';
  gamepad.axisIndex = pad ? pad.index : -1;
  if(pad){
    gamepad.axes = pad.axes;
    gamepad.buttons = pad.buttons;
  } else {
    gamepad.axes = [];
    gamepad.buttons = [];
    gamepad.active = false;
    gamepad.armLatch = false;
  }
  if(wasConnected !== gamepad.connected) onGamepadConnectionChange();
  if(gpCalOpen){
    /* пересобираем селектор только когда состав устройств изменился */
    const sig = list.map(g => g.index + ':' + g.id).join('|') + '#' + gamepad.axisIndex;
    if(sig !== gamepad._listSig){
      gamepad._listSig = sig;
      buildGpDeviceList();
    }
  }
  /* moved-флаги живут один кадр, сбросим */
  list.forEach(g => { g.moved = false; });
  webhid.moved = false;
}

/* Gamepad API в Chrome/Edge скрывает устройства до первого действия пользователя
   (нажатия кнопки/движения стика) и не всегда сообщает о пульте, подключённом до
   загрузки страницы. Поэтому принудительно перечитываем список по любому жесту. */
function gpForceRescan(){
  gpPoll();
  updateGamepadHud();
  if(gpCalOpen) updateGpCalibrationLive();
}
addEventListener('pointerdown', gpForceRescan, { passive:true });
addEventListener('keydown', gpForceRescan);
addEventListener('focus', gpForceRescan);
setInterval(gpForceRescan, 1500);

function onGamepadConnectionChange(){
  updateGamepadHud();
  updateGpCalibrationLive();
}

// Активен ли пульт: подключён, включён и «взведён» (если назначена кнопка arm).
function gpIsActive(){
  if(!gamepad.connected || !gamepad.config.enabled) return false;
  const armed = gamepad.config.armButton >= 0 ? gamepad.armLatch : true;
  return armed;
}

// Преобразование сырых осей пульта в стики (в диапазоне [-1..1]).
function gpReadSticks(){
  const c = gamepad.config;
  const ax = i => (i >= 0 && i < gamepad.axes.length) ? gamepad.axes[i] : 0;
  const inv = (id, v) => c.invert[id] ? -v : v;

  const yawRaw   = inv('yaw',      ax(c.axes.yaw));
  const pitchRaw = inv('pitch',    ax(c.axes.pitch));
  const rollRaw  = inv('roll',     ax(c.axes.roll));
  const thrRaw   = inv('throttle', ax(c.axes.throttle));

  const yaw   = clamp(deadzone(yawRaw,   c.deadzone), -1, 1);
  const pitch = clamp(deadzone(pitchRaw, c.deadzone), -1, 1);
  const roll  = clamp(deadzone(rollRaw,  c.deadzone), -1, 1);

  // Газ: 'centered' — стик самовозвратный (центр = висение),
  //       'full'     — стик-растяжка: -1 = минимум, +1 = максимум.
  // Физика трактует ly как -1..1 и переводит его в газ через stickThrottle().
  const thrInput = clamp(deadzone(thrRaw, c.deadzone), -1, 1);

  return {
    L: { x: yaw, y: thrInput },
    R: { x: roll, y: pitch },
  };
}

// Обработка кнопки arm (взведение) и сервисных кнопок пульта.
function gpHandleButtons(){
  const c = gamepad.config;
  if(c.armButton >= 0){
    const b = gamepad.buttons[c.armButton] || 0;
    if(b > 0.5){ gamepad.armLatch = true; }
  }
}

// Кнопки пульта для действий (камера / заново / следующий уровень).
let gpPrevButtons = [];
function gpServiceButtons(){
  const pressed = gamepad.buttons.map(v => v > 0.5);
  const hit = i => pressed[i] && !gpPrevButtons[i];
  const b = gamepad.config;
  if(!appInputReady){ gpPrevButtons = pressed; return; }
  const uiBlocked = paused || pauseOverlay || stStep !== 0
    || (overlayEl && overlayEl.classList.contains('show'))
    || gameModalOpen();
  if(!uiBlocked){
    if(hit(b.btnCamera)) cycleCamera();
    if(!netRaceControlsLocked()){
      if(hit(b.btnReset))  resetDrone();
      if(hit(b.btnNext))   nextLevel();
    }
  }
  gpPrevButtons = pressed;
}

addEventListener('gamepadconnected', e=>{
  gamepad.active = gamepad.config.enabled;
  gpPoll();
  updateGamepadHud();
  if(gpCalOpen) updateGpCalibrationLive();
});
addEventListener('gamepaddisconnected', ()=>{ gpPoll(); updateGamepadHud(); });

/* --- отрисовка состояния пульта в HUD/легенде --- */
function updateGamepadHud(){
  const el = document.getElementById('gpStatus');
  if(!el) return;
  if(!gamepad.connected){
    el.textContent = gamepad.count > 0
      ? `○ Пульт не в режиме джойстика`
      : '○ Пульт не найден';
    el.classList.remove('ok');
    return;
  }
  const name = gamepad.id.replace(/\(.*?\)/g,'').replace(/\s+/g,' ').trim().slice(0, 34);
  if(!gamepad.config.enabled){
    el.textContent = `◌ ${name} (выкл.)`;
    el.classList.remove('ok');
    return;
  }
  if(gamepad.config.armButton >= 0 && !gamepad.armLatch){
    el.textContent = `⚠ ${name} — нажмите «взвести»`;
    el.classList.remove('ok');
    return;
  }
  el.textContent = `● ${name}` + (gamepad.count > 1
    ? (gamepad.axisIndex === WEBHID_PAD_INDEX ? ' (HID)' : ` (#${gamepad.axisIndex})`)
    : '');
  el.classList.add('ok');
}

/* --- применение пульта к управлению каждый кадр --- */
function gpUpdate(){
  /* Опрос Gamepad API раз в кадр — это аллокации массивов осей/кнопок на
     каждое устройство 60 раз в секунду. Состояние стиков достаточно свежее
     и на 30 Гц, а короткое нажатие кнопки (>33 мс) не теряется. */
  const now = performance.now();
  if(!gamepad._lastPollAt || now - gamepad._lastPollAt >= 33){
    gamepad._lastPollAt = now;
    gpPoll();
  }
  /* без активного пульта самовозвратные стики/клавиатура используют
     кривую «центр = висение» */
  throttleCurve = (gamepad.connected && gpIsActive())
    ? (gamepad.config.throttleMode || 'centered') : 'centered';
  const active = gamepad.connected && gpIsActive();
  /* Пульт выключили/отвалился/сняли с «взвода»: последняя команда стиков
     не должна оставаться в силе (борт улетал с прежним газом). */
  if(gamepad._wasActive && !active) zeroSticks();
  gamepad._wasActive = active;
  if(!gamepad.connected){ return; }
  gpHandleButtons();
  if(active){
    const s = gpReadSticks();
    stickL.x = s.L.x; stickL.y = s.L.y;
    stickR.x = s.R.x; stickR.y = s.R.y;
  }
  /* Сервисные кнопки — только с активного (включённого и взведённого)
     пульта; иначе «выключенный» пульт всё равно менял камеру/уровень. */
  if(active) gpServiceButtons();
  else gpPrevButtons = gamepad.buttons.map(v => v > 0.5);
  if(gpCalOpen) updateGpCalibrationLive();
  updateGamepadHud();
}

/* --- кнопки пульта по умолчанию (индексы Gamepad API) --- */
Object.assign(DEFAULT_GP, { btnCamera:3, btnReset:1, btnNext:0 });
gamepad.config.btnCamera ??= 3;
gamepad.config.btnReset  ??= 1;
gamepad.config.btnNext   ??= 0;

/* ============================================================
   UI калибровки пульта
   ============================================================ */
const gpModalEl   = document.getElementById('gpModal');
const gpBtnEl     = document.getElementById('gpBtn');
const gpStatusEl  = document.getElementById('gpStatus');
const gpAxesLiveEl= document.getElementById('gpAxesLive');
const gpMapEl     = document.getElementById('gpMap');
const gpModalStatusEl = document.getElementById('gpModalStatus');
const gpModalCountEl  = document.getElementById('gpModalCount');
const gpRescanEl      = document.getElementById('gpRescan');
const gpDeviceEl      = document.getElementById('gpDevice');
const gpThrModeEl = document.getElementById('gpThrMode');
const gpDzEl      = document.getElementById('gpDz');
const gpDzValEl   = document.getElementById('gpDzVal');
const gpArmEl     = document.getElementById('gpArm');
const gpBtnCamEl  = document.getElementById('gpBtnCam');
const gpBtnRstEl  = document.getElementById('gpBtnRst');
const gpBtnNxtEl  = document.getElementById('gpBtnNxt');
const gpEnableEl  = document.getElementById('gpEnable');

const GP_AXIS_NAMES = ['Ось 0','Ось 1','Ось 2','Ось 3','Ось 4','Ось 5','Ось 6','Ось 7'];

function gpOpenModal(){
  gpCalOpen = true;
  gpModalEl.classList.add('show');
  gpModalEl.setAttribute('aria-hidden','false');
  makeCollapsible(gpModalEl);
  expandWindow(gpModalEl);
  /* Диалог: переводим фокус внутрь, чтобы Tab не уходил в игру за оверлеем. */
  const gpCard = gpModalEl.querySelector('.gp-card');
  if(gpCard) gpCard.focus();
  buildGpDeviceList();
  buildGpAxesLive();
  buildGpMap();
  buildGpButtonSelects();
  syncGpControls();
  gpShownDevice = gamepad.preferredIndex != null ? gamepad.preferredIndex
                : (gamepad.axisIndex >= 0 ? gamepad.axisIndex : null);
  updateGpCalibrationLive();
  pauseForModal();
}
function gpCloseModal(){
  gpCalOpen = false;
  gpAssigning = null;
  gpModalEl.classList.remove('show');
  gpModalEl.setAttribute('aria-hidden','true');
  saveGpConfig(gamepad.config);
  updateGamepadHud();
  resumeAfterModal();
  /* Esc/клик по фону закрывают настройки, не возвращая стартовый экран:
     иначе меню исчезало, а хоткеи не работали (stStep !== 0). */
  if(stStep !== 0 && !startScreenEl.classList.contains('show')){
    showStart(stStep, stTarget);
  }
}

let gpShownDevice = null;   // устройство, чьи оси сейчас показываются

function shortGpName(id, index){
  return (id || 'Пульт ' + index).replace(/\(.*?\)/g,'').replace(/\s+/g,' ').trim().slice(0, 36);
}

/* Список устройств в селекторе; ожившее «движение» подсвечивается автопереключением */
function buildGpDeviceList(){
  if(!gpDeviceEl) return;
  const active = gamepad.axisIndex;
  const opts = gamepad.list.map(g =>
    `<option value="${g.index}" ${g.index===active?'selected':''}>${escapeHtml(shortGpDeviceLabel(g))}</option>`
  ).join('');
  gpDeviceEl.innerHTML = opts || '<option value="-1">— нет устройств —</option>';
  // если текущее устройство отсутствует в списке, добавим его, чтобы не терять выбор
  if(active >= 0 && !gamepad.list.some(g => g.index === active)){
    const fallback = document.createElement('option');
    fallback.value = active;
    fallback.textContent = 'Отключено #' + active;
    gpDeviceEl.appendChild(fallback);
  }
}
function shortGpDeviceLabel(g){
  return shortGpName(g.id, g.index) + (g.moved ? ' ●' : '');
}

gpDeviceEl.addEventListener('change', ()=>{
  const v = parseInt(gpDeviceEl.value, 10);
  if(!isNaN(v) && v >= 0){
    gamepad.preferredIndex = v;
    gpPoll();                // немедленно переключаемся на выбранное устройство
    gpShownDevice = v;
    updateGpCalibrationLive();
  }
});

function buildGpAxesLive(){
  const n = Math.max(8, gamepad.axes.length);
  gpAxesLiveEl.innerHTML = '';
  for(let i=0;i<n;i++){
    const row = document.createElement('div');
    row.className = 'gp-axis';
    row.dataset.axis = i;
    row.innerHTML = `<span>${GP_AXIS_NAMES[i]||('Ось '+i)}</span>
      <span class="bar"><i></i><b></b></span>
      <span class="val">0.00</span>`;
    gpAxesLiveEl.appendChild(row);
  }
}

function buildGpMap(){
  gpMapEl.innerHTML = '';
  for(const ch of GP_CHANNELS){
    const box = document.createElement('div');
    box.className = 'gp-chan';
    const opts = GP_AXIS_NAMES.map((nm,i)=>
      `<option value="${i}" ${gamepad.config.axes[ch.id]===i?'selected':''}>${nm}</option>`).join('');
    box.innerHTML = `<span>${ch.label}</span>
      <select data-chan="${ch.id}">${opts}</select>
      <label class="gp-inv"><input type="checkbox" data-inv="${ch.id}" ${gamepad.config.invert[ch.id]?'checked':''}> инвертировать</label>
      <button type="button" class="gp-learn" data-learn="${ch.id}">Определить движением</button>`;
    gpMapEl.appendChild(box);
  }
  gpMapEl.querySelectorAll('select[data-chan]').forEach(sel=>{
    sel.addEventListener('change', ()=>{
      gamepad.config.axes[sel.dataset.chan] = parseInt(sel.value,10);
      saveGpConfig(gamepad.config);
    });
  });
  gpMapEl.querySelectorAll('input[data-inv]').forEach(cb=>{
    cb.addEventListener('change', ()=>{
      gamepad.config.invert[cb.dataset.inv] = cb.checked;
      saveGpConfig(gamepad.config);
    });
  });
  gpMapEl.querySelectorAll('button[data-learn]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      gpAssigning = btn.dataset.learn;
      btn.textContent = 'Двигайте стик…';
      btn.classList.add('learning');
    });
  });
}

function buildGpButtonSelects(){
  const maxBtn = Math.max(16, gamepad.buttons.length);
  const opts = (sel)=> [`<option value="-1" ${sel<0?'selected':''}>— нет —</option>`]
    .concat(Array.from({length:maxBtn},(_,i)=>`<option value="${i}" ${sel===i?'selected':''}>Кнопка ${i}</option>`))
    .join('');
  gpArmEl.innerHTML  = opts(gamepad.config.armButton);
  gpBtnCamEl.innerHTML = opts(gamepad.config.btnCamera ?? -1);
  gpBtnRstEl.innerHTML = opts(gamepad.config.btnReset ?? -1);
  gpBtnNxtEl.innerHTML = opts(gamepad.config.btnNext ?? -1);
}
function syncGpControls(){
  gpThrModeEl.value = gamepad.config.throttleMode;
  gpDzEl.value = gamepad.config.deadzone;
  gpDzValEl.textContent = Number(gamepad.config.deadzone).toFixed(2);
  gpEnableEl.textContent = gamepad.config.enabled ? 'Выключить пульт' : 'Включить пульт';
}

// Живое обновление значений осей и авто-назначение при обучении.
function updateGpCalibrationLive(){
  if(!gpCalOpen) return;
  const rows = gpAxesLiveEl.querySelectorAll('.gp-axis');
  rows.forEach(row=>{
    const i = parseInt(row.dataset.axis,10);
    const v = (gamepad.axes[i] != null) ? gamepad.axes[i] : 0;
    row.querySelector('.val').textContent = v.toFixed(2);
    const b = row.querySelector('b');
    const pct = Math.abs(v)*50;
    b.style.width = pct + '%';
    b.style.left = v >= 0 ? '50%' : (50-pct) + '%';
    row.classList.toggle('hot', Math.abs(v) > 0.35);
    // авто-назначение: пользователь выбрал «Определить движением» и сильно отклонил ось
    if(gpAssigning && Math.abs(v) > 0.6){
      gamepad.config.axes[gpAssigning] = i;
      gpAssigning = null;
      saveGpConfig(gamepad.config);
      buildGpMap();
    }
  });
  // статус в модалке
  const name = gamepad.connected ? gamepad.id.replace(/\(.*?\)/g,'').trim().slice(0,40) : '';
  gpModalStatusEl.textContent = gamepad.connected ? ('● ' + name) : '○ Пульт не найден';
  gpModalStatusEl.className = gamepad.connected ? 'ok' : '';
  if(gpModalCountEl) gpModalCountEl.textContent = String(gamepad.count || 0);
}

gpBtnEl.addEventListener('click', (e)=>{ e.stopPropagation(); openGpModalSafe(); });
function openGpModalSafe(){ closeLevelMenu(); gpOpenModal(); }
document.getElementById('gpClose').addEventListener('click', gpCloseModal);
document.getElementById('gpDefaults').addEventListener('click', ()=>{
  gamepad.config = { ...gpClone(DEFAULT_GP),
    axes:{...DEFAULT_GP.axes}, invert:{...DEFAULT_GP.invert},
    btnCamera:3, btnReset:1, btnNext:0 };
  saveGpConfig(gamepad.config);
  buildGpMap(); buildGpButtonSelects(); syncGpControls(); updateGamepadHud();
});
gpEnableEl.addEventListener('click', ()=>{
  gamepad.config.enabled = !gamepad.config.enabled;
  saveGpConfig(gamepad.config);
  syncGpControls(); updateGamepadHud();
});
gpThrModeEl.addEventListener('change', ()=>{
  gamepad.config.throttleMode = gpThrModeEl.value; saveGpConfig(gamepad.config);
});
gpDzEl.addEventListener('input', ()=>{
  gamepad.config.deadzone = parseFloat(gpDzEl.value);
  gpDzValEl.textContent = Number(gamepad.config.deadzone).toFixed(2); saveGpConfig(gamepad.config);
});
gpArmEl.addEventListener('change', ()=>{
  gamepad.config.armButton = parseInt(gpArmEl.value,10);
  gamepad.armLatch = false; saveGpConfig(gamepad.config); updateGamepadHud();
});
gpBtnCamEl.addEventListener('change', ()=>{ gamepad.config.btnCamera = parseInt(gpBtnCamEl.value,10); saveGpConfig(gamepad.config); });
gpBtnRstEl.addEventListener('change', ()=>{ gamepad.config.btnReset  = parseInt(gpBtnRstEl.value,10); saveGpConfig(gamepad.config); });
gpBtnNxtEl.addEventListener('change', ()=>{ gamepad.config.btnNext   = parseInt(gpBtnNxtEl.value,10); saveGpConfig(gamepad.config); });
gpModalEl.addEventListener('click', (e)=>{ if(e.target === gpModalEl) gpCloseModal(); });
addEventListener('keydown', e=>{ if(e.code === 'Escape' && gpCalOpen) gpCloseModal(); });

/* Инициализация статуса пульта (без ожидания события). */
gpPoll();
updateGamepadHud();

/* WebHID: кнопки, авто-восстановление доступа и слушатель отключения. */
const webhidConnectEl    = document.getElementById('webhidConnect');
const webhidDisconnectEl = document.getElementById('webhidDisconnect');
if(webhidConnectEl)    webhidConnectEl.addEventListener('click', webhidRequest);
if(webhidDisconnectEl) webhidDisconnectEl.addEventListener('click', ()=>webhidCloseDevice());
function webhidInit(){
  webhidUpdateUi();
  if(!webhid.supported) return;
  navigator.hid.addEventListener('disconnect', webhidOnNativeDisconnect);
  /* После физического переподключения браузер присылает connect: без этого
     пульт оживал только после повторного выбора в модалке. */
  navigator.hid.addEventListener('connect', () => webhidAutoReconnect());
  document.addEventListener('visibilitychange', () => {
    if(!document.hidden) webhidAutoReconnect();
  });
  webhidAutoReconnect();
}
webhidInit();

/* Кнопка и клавиша переключения режима полёта (Angle/Acro). */
document.getElementById('modeBtn').addEventListener('click', e=>{
  e.stopPropagation();
  if(netRaceControlsLocked()){
    netSetStatus('Режим заезда задаёт комната', false);
    return;
  }
  toggleFlightMode();
});
updateFlightModeUI();
/* Кнопка камеры в легенде; текст кнопки обновляется при переключении. */
const camBtnEl = document.getElementById('camBtn');
if(camBtnEl) camBtnEl.addEventListener('click', e=>{ e.stopPropagation(); cycleCamera(); });
function updateCamBtn(){
  const el = document.getElementById('camBtn');
  if(el) el.textContent = 'Камера: ' + CAM_MODES[camMode];
}

/* ============================================================
   Модалка «Модель и оборудование»
   ============================================================ */
let cfgOpen = false;
const cfgModalEl = document.getElementById('cfgModal');
const cfgBtnEl   = document.getElementById('cfgBtn');
const cfgModelsEl= document.getElementById('cfgModels');
const cfgMotorEl = document.getElementById('cfgMotor');
const cfgPropEl  = document.getElementById('cfgProp');
const cfgBatteryEl = document.getElementById('cfgBattery');
const cfgMapEl   = document.getElementById('cfgMap');
const cfgStatsEl = document.getElementById('cfgStats');
const cfgMaps = [
  { id:'meadow', name:'Луг' },
  { id:'city',   name:'Город' },
  { id:'canyon', name:'Каньон' },
];
/* Настройки NPC свободного полёта (отдельно от сборки БПЛА). */
const NPC_KEY = 'pioneer-web-fly-npc';
function loadNpcPrefs(){
  try{
    const raw = localStorage.getItem(NPC_KEY);
    return normalizeNpcSettings(raw ? JSON.parse(raw) : NPC_DEFAULT_SETTINGS);
  }catch(_){ return normalizeNpcSettings(NPC_DEFAULT_SETTINGS); }
}
function saveNpcPrefs(){
  try{ localStorage.setItem(NPC_KEY, JSON.stringify(npcPrefs)); }catch(_){}
}
let npcPrefs = loadNpcPrefs();

function buildCfgModels(){
  cfgModelsEl.innerHTML = DRONE_MODELS.map((m,i)=>
    `<button type="button" class="cfg-card ${i===cfg.model?'sel':''}" data-model="${i}">
      <b>${m.name}</b>${m.desc}</button>`).join('');
  cfgModelsEl.querySelectorAll('button[data-model]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      cfg.model = parseInt(btn.dataset.model,10);
      saveCfg(); updatePerf(); rebuildDroneModel();
      buildCfgModels(); updateCfgStats();
    });
  });
}
function buildCfgSelects(){
  const opts = (list, key) => list.map((o,i)=>
    `<option value="${i}" ${i===cfg[key]?'selected':''}>${o.name}</option>`).join('');
  cfgMotorEl.innerHTML   = opts(MOTOR_OPTS, 'motor');
  cfgPropEl.innerHTML    = opts(PROP_OPTS, 'prop');
  cfgBatteryEl.innerHTML = opts(BATTERY_OPTS, 'battery');
  cfgMapEl.innerHTML     = cfgMaps.map(o =>
    `<option value="${o.id}" ${o.id===cfg.map?'selected':''}>${o.name}</option>`).join('');
}
function updateCfgStats(){
  const m = model();
  const vTop = topSpeedEstimate();
  cfgStatsEl.textContent = [
    'Модель: ' + m.name,
    'макс. скорость ~' + vTop.toFixed(1) + ' м/с (' +
      Math.round(vTop*3.6) + ' км/ч)',
    'вертикаль ~' + Math.min(climbEstimate(), ANGLE_VZ_UP).toFixed(1) + ' м/с',
    'висение ~' + Math.round(hoverThrottleNominal()*100) + '% газа',
    'тяга ×' + perf.thrust.toFixed(2),
    'полёт ~' + (BASE_ENDURANCE*perf.cap/60).toFixed(0) + ' мин',
  ].join(' · ');
}
function openCfgModal(){
  if(typeof netRaceControlsLocked === 'function' && netRaceControlsLocked()) return;
  cfgOpen = true;
  cfgModalEl.classList.add('show');
  cfgModalEl.setAttribute('aria-hidden','false');
  makeCollapsible(cfgModalEl);
  expandWindow(cfgModalEl);
  const cfgCard = cfgModalEl.querySelector('.gp-card');
  if(cfgCard) cfgCard.focus();
  buildCfgModels(); buildCfgSelects(); updateCfgStats();
  pauseForModal();
}
function closeCfgModal(){
  cfgOpen = false;
  cfgModalEl.classList.remove('show');
  cfgModalEl.setAttribute('aria-hidden','true');
  resumeAfterModal();
}
cfgBtnEl.addEventListener('click', e=>{ e.stopPropagation(); closeLevelMenu(); openCfgModal(); });
document.getElementById('cfgClose').addEventListener('click', closeCfgModal);
cfgModalEl.addEventListener('click', e=>{ if(e.target === cfgModalEl) closeCfgModal(); });
addEventListener('keydown', e=>{ if(e.code === 'Escape' && cfgOpen) closeCfgModal(); });

function applyPartSelect(cfgKey, selEl){
  selEl.addEventListener('change', ()=>{
    cfg[cfgKey] = parseInt(selEl.value,10);
    saveCfg(); updatePerf(); rebuildDroneModel(); updateCfgStats();
  });
}
applyPartSelect('motor', cfgMotorEl);
applyPartSelect('prop', cfgPropEl);
applyPartSelect('battery', cfgBatteryEl);
cfgMapEl.addEventListener('change', ()=>{
  cfg.map = cfgMapEl.value;
  saveCfg();
  const lv = LEVELS[currentLevelIndex];
  if(lv && lv.free) loadLevel(currentLevelIndex);
});

/* ============================================================
   Стартовый экран: шаг 1 — БПЛА + режим, шаг 2 — упражнения/карта
   ============================================================ */
const startScreenEl = document.getElementById('startScreen');
const stCardEl      = document.getElementById('stCard');
let stStep = 0;            // 0 — закрыт, 1 — выбор модели/режима, 2 — выбор упражнения/карты
let stTarget = '';         // 'lessons' | 'free'
let stOpened = false;      // уже открывался старт-экран (для надписи «Продолжить»)

function showStart(step, target){
  stStep = step;
  stTarget = target || stTarget;
  stOpened = true;
  startScreenEl.classList.add('show');
  startScreenEl.setAttribute('aria-hidden','false');
  paused = true;
  if(stStep === 1) renderStart1();
  else renderStart2();
  expandWindow(startScreenEl);
}
function hideStart(){
  stStep = 0;
  startScreenEl.classList.remove('show');
  startScreenEl.setAttribute('aria-hidden','true');
  paused = false;
}
function renderStart1(){
  stCardEl.innerHTML = `
    <p class="st-title">Симулятор полёта БПЛА</p>
    <p class="st-sub">Шаг 1 из 2 — выберите аппарат и режим</p>
    ${pilotChipHtml()}
    <p class="st-h3">БПЛА</p>
    <div class="st-models">
      ${DRONE_MODELS.map((m,i)=>
        `<button type="button" class="cfg-card ${i===cfg.model?'sel':''}" data-model="${i}">
          <b>${m.name}</b>${m.desc}</button>`).join('')}
    </div>
    <p class="st-h3">Режим и камера</p>
    <div class="st-modes">
      <button type="button" class="st-mode st-small" id="stModeBtn">${flightMode === 'acro' ? '🌀 Акро' : '🎯 Стабилизация'}</button>
      <button type="button" class="st-mode st-small" id="stCamBtn">📹 ${CAM_MODES[camMode]}</button>
    </div>
    <p class="st-h3">Что делаем?</p>
    <div class="st-modes">
      <button type="button" class="st-mode" data-target="lessons">🎯 Обучающие упражнения
        <small>15 уровней: взлёт, висение, слалом, гонка, отказ мотора…</small></button>
      <button type="button" class="st-mode" data-target="races">🏁 Гонки на время
        <small>Трассы по мотивам MultiGP: серпантин, цунами, спираль…</small></button>
      <button type="button" class="st-mode" data-target="free">🛩️ Свободный полёт
        <small>Просто летайте: Луг, Город или Каньон</small></button>
    </div>
    <p class="st-h3">Ещё</p>
    <div class="st-modes">
      <button type="button" class="st-mode st-small" id="stNetBtn">🌐 Сетевая игра</button>
      <a class="st-mode st-small" href="/results.html" target="_blank" rel="noopener">🏆 Рейтинг</a>
      <a class="st-mode st-small" href="/records.html" target="_blank" rel="noopener">🏅 Рекорды</a>
      <a class="st-mode st-small" href="/pilot.html" target="_blank" rel="noopener">🎖️ Лётная книжка</a>
      <button type="button" class="st-mode st-small" id="stFsBtn">⛶ Полный экран</button>
    </div>
    <p class="st-h3">Аккаунт</p>
    <div class="st-modes">
      <a class="st-mode st-small" id="stAuthBtn" href="#">🔑 Войти через портал</a>
    </div>
    <div class="st-foot">
      <div class="gp-sec"><button type="button" class="st-gpbtn" id="stGpBtn">🎮 Настроить пульт</button></div>
      <button type="button" class="st-back" id="stQuit">${stOpened ? 'Продолжить' : 'Не сейчас'}</button>
    </div>`;
  stCardEl.querySelectorAll('button[data-model]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      cfg.model = parseInt(btn.dataset.model,10);
      saveCfg(); updatePerf(); rebuildDroneModel();
      renderStart1();
    });
  });
  stCardEl.querySelectorAll('button[data-target]').forEach(btn=>{
    btn.addEventListener('click', ()=> showStart(2, btn.dataset.target));
  });
  document.getElementById('stModeBtn').addEventListener('click', ()=>{
    toggleFlightMode(); renderStart1();
  });
  document.getElementById('stCamBtn').addEventListener('click', ()=>{
    cycleCamera(); renderStart1();
  });
  document.getElementById('stNetBtn').addEventListener('click', ()=>{
    startScreenEl.classList.remove('show');
    openNetModal();
  });
  document.getElementById('stFsBtn').addEventListener('click', ()=>{
    toggleFullscreen(); renderStart1();
  });
  document.getElementById('stGpBtn').addEventListener('click', e=>{
    e.stopPropagation(); openGpFromStart();
  });
  document.getElementById('stQuit').addEventListener('click', ()=> hideStart());
  renderAuth();
  makeCollapsible(startScreenEl);
}
/* Общие контролы NPC для «Свободного полёта» и «Гонок на время». */
function npcControlsHtml(){
  const prefs = normalizeNpcSettings(npcPrefs);
  const countOpts = Array.from({length: NPC_MAX + 1}, (_, n) =>
    `<option value="${n}" ${n === prefs.count ? 'selected' : ''}>${n === 0 ? 'Без соперников' : n}</option>`).join('');
  const diffOpts = NPC_DIFFICULTIES.map(d =>
    `<option value="${d.id}" ${d.id === prefs.difficulty ? 'selected' : ''}>${d.name}</option>`).join('');
  return `
    <div class="st-npc-row">
      <label class="st-npc-field">Количество
        <select id="stNpcCount">${countOpts}</select>
      </label>
      <label class="st-npc-field">Сложность
        <select id="stNpcDiff" ${prefs.count === 0 ? 'disabled' : ''}>${diffOpts}</select>
      </label>
    </div>
    <p class="st-npc-hint" id="stNpcHint"></p>`;
}
function wireNpcControls(emptyText){
  const countEl = document.getElementById('stNpcCount');
  const diffEl = document.getElementById('stNpcDiff');
  const hintEl = document.getElementById('stNpcHint');
  if(!countEl || !diffEl || !hintEl) return;
  const updateHint = ()=>{
    const cur = normalizeNpcSettings(npcPrefs);
    const prof = npcDifficulty(cur.difficulty);
    hintEl.textContent = cur.count > 0
      ? `${npcSummaryLabel(cur)}. ${prof.hint}`
      : (emptyText || 'Соперников нет.');
    hintEl.classList.toggle('muted', cur.count === 0);
  };
  const applyNpcControls = ()=>{
    npcPrefs = normalizeNpcSettings({ count: countEl.value, difficulty: diffEl.value });
    saveNpcPrefs();
    diffEl.disabled = npcPrefs.count === 0;
    updateHint();
  };
  countEl.addEventListener('change', applyNpcControls);
  diffEl.addEventListener('change', applyNpcControls);
  updateHint();
}
function renderStart2(){
  if(stTarget === 'free'){
    const mapDesc = { meadow:'Деревья и поляна, мягкая сцена', city:'Кварталы домов, интересные силуэты', canyon:'Скальные пики и расщелины' };
    const activeMap = cfgMaps.some(o => o.id === cfg.map) ? cfg.map : 'meadow';
    let selectedMap = activeMap;
    stCardEl.innerHTML = `
      <p class="st-title">Свободный полёт</p>
      <p class="st-sub">Шаг 2 из 2 — карта, соперники и сложность</p>
      <p class="st-h3">Карта</p>
      <div class="st-maps">
        ${cfgMaps.map(o=>
          `<button type="button" class="st-map-btn ${o.id === activeMap ? 'active' : ''}" data-map="${o.id}">
            <b>${o.name}</b><small>${mapDesc[o.id]||''}</small></button>`).join('')}
      </div>
      <p class="st-h3">Соперники</p>
      ${npcControlsHtml()}
      <div class="st-foot">
        <button type="button" class="st-back" id="stBack">← Назад</button>
        <button type="button" class="st-go" id="stFreeGo">Взлететь</button>
      </div>`;
    wireNpcControls('Соперников нет — свободный полёт без NPC.');
    stCardEl.querySelectorAll('button[data-map]').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        selectedMap = btn.dataset.map;
        cfg.map = selectedMap;
        saveCfg();
        stCardEl.querySelectorAll('button[data-map]').forEach(b => b.classList.toggle('active', b === btn));
      });
    });
    document.getElementById('stFreeGo').addEventListener('click', ()=>{
      cfg.map = selectedMap;
      saveCfg();
      const fi = LEVELS.findIndex(l => l.free);
      hideStart();
      loadLevel(fi >= 0 ? fi : LEVELS.length-1);
    });
    document.getElementById('stBack').addEventListener('click', ()=> showStart(1));
  } else if(stTarget === 'races'){
    stCardEl.innerHTML = `
      <p class="st-title">Гонки на время</p>
      <p class="st-sub">Шаг 2 из 2 — соперники и трасса</p>
      <p class="st-h3">Соперники</p>
      ${npcControlsHtml()}
      <p class="st-h3">Трасса</p>
      <div class="st-levels">
        ${LEVELS.map((lv,i)=>({lv,i})).filter(o=>o.lv.race).map(({lv,i})=>
          `<button type="button" data-id="${lv.id}">🏁 ${levelProgress[lv.id] && levelProgress[lv.id].done ? '✓ ' : ''}${lv.name}<small>${lv.brief}${levelProgressLabel(lv)}</small></button>`).join('')}
      </div>
      <div class="st-foot">
        <button type="button" class="st-back" id="stBack">← Назад</button>
      </div>`;
    wireNpcControls('Соперников нет — гонка без NPC.');
    stCardEl.querySelectorAll('button[data-id]').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        hideStart();
        loadLevel(btn.dataset.id);
      });
    });
    document.getElementById('stBack').addEventListener('click', ()=> showStart(1));
  } else {
    stCardEl.innerHTML = `
      <p class="st-title">Обучающие упражнения</p>
      <p class="st-sub">Шаг 2 из 2 — выберите уровень</p>
      <div class="st-levels">
        ${LEVELS.map((lv,i)=>({lv,i})).filter(o=>!o.lv.race).map(({lv,i},n)=>
          `<button type="button" data-id="${lv.id}" class="${i===currentLevelIndex?'active':''}">
            ${n+1}. ${levelProgress[lv.id] && levelProgress[lv.id].done ? '✓ ' : ''}${lv.name}<small>${lv.brief}${levelProgressLabel(lv)}</small></button>`).join('')}
      </div>
      <div class="st-foot">
        <button type="button" class="st-back" id="stBack">← Назад</button>
      </div>`;
    stCardEl.querySelectorAll('button[data-id]').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        hideStart();
        loadLevel(btn.dataset.id);
      });
    });
    document.getElementById('stBack').addEventListener('click', ()=> showStart(1));
  }
  makeCollapsible(startScreenEl);
}
/* Открытие пульта из стартового экрана: скрываем его, gpBtnOfStart вернёт */
function openGpFromStart(){
  startScreenEl.classList.remove('show');
  gpOpenModal();
  const gpClose = document.getElementById('gpClose');
  if(gpClose._stHooked) gpClose.removeEventListener('click', gpClose._stHooked);
  gpClose._stHooked = ()=>{
    if(stStep !== 0) showStart(stStep, stTarget);
  };
  gpClose.addEventListener('click', gpClose._stHooked, { once:true });
}
/* Esc-навигация стартового экрана: шаг 2 → шаг 1 */
addEventListener('keydown', e=>{
  if(REPLAY_MODE) return;
  if(e.code === 'Escape' && stStep === 2) showStart(1);
});

/* Кнопка «УРОВНИ ▾» открывает стартовый экран на шаге выбора уровня.
   Обработчик ровно один: раньше здесь же вешался toggle выпадающего меню
   (`#levelmenu`), и один клик открывал и стартовый экран, и меню под ним. */
const menuBtnTop = document.getElementById('menuBtn');
/* на тач-устройствах кнопка меню — маленький круглый «☰» */
if(isMobile) menuBtnTop.textContent = '☰';
menuBtnTop.addEventListener('click', e=>{
  e.stopPropagation();
  if(gpCalOpen || cfgOpen) { closeLevelMenu(); return; }
  if(netRaceControlsLocked()){
    openNetModal();
    return;
  }
  /* на тач-устройствах всё меню — в старт-экране */
  showStart(isMobile ? 1 : 2, 'lessons');
});

/* ============================================================
   Сетевая игра: комнаты до 8 участников, парные и с наблюдателем.
   Хост (первый участник) выбирает карту и режим, жмёт «Начать игру»;
   остальные подключаются к нужной комнате и получают карту/режим хоста.
   Сигналинг — HTTP-поллинг бэкенда fly-web (/api/signal/*), затем P2P.
   ============================================================ */
const netModalEl  = document.getElementById('netModal');
const netBtnEl    = document.getElementById('netBtn');
const netStatusEl = document.getElementById('netStatus');
const netStepsEl  = document.getElementById('netSteps');

const NET_API     = '/api/signal';
const NET_MAX     = 4;
const NET_POLL_MS = 2000;
const NET_MAP_NAMES = { meadow:'Луг', city:'Город', canyon:'Каньон', forest:'Лесная дорога' };
/* Гоночные трассы (ID общие с сервером/релеем) — единый реестр в tracks.js. */
const NET_RACE_NAMES = TRACKS;
/* Адрес релея по умолчанию: машина в локальной сети школы. */
const NET_RELAY_DEFAULT = '10.12.114.100:8080';
/* Точки спавна по слоту игрока (0..7): сетка 2×4, чтобы не появляться в одной точке. */
const NET_SPAWNS = [
  { x:-5.25, z:-2.5 }, { x:-1.75, z:-2.5 }, { x:1.75, z:-2.5 }, { x:5.25, z:-2.5 },
  { x:-5.25, z: 2.5 }, { x:-1.75, z: 2.5 }, { x:1.75, z: 2.5 }, { x:5.25, z: 2.5 },
];
/* Спавн по слоту: для кольцевых трасс — на дороге у стартовой арки, по рельефу;
   для плоских карт — прежняя сетка у нуля. Возвращает {x,y,z}. */
function netInfoRaceId(info){
  return (info && info.params && info.params.race) || '';
}
function netInfoLoop(info){
  const rid = netInfoRaceId(info);
  if(rid) return TRACK_LOOPS[rid] || null;
  if(info && info.map === 'forest') return TRACK_LOOPS.forest;
  return null;
}
function netSpawn(slot){
  slot = Math.max(0, Number(slot) || 0);
  const loop = netInfoLoop(netRoom.info);
  if(loop){
    const t0 = -1/80, p = loop.path(t0), tg = loop.tangent(t0);
    const nx = tg.z, nz = -tg.x;          /* нормаль к дороге */
    const col = slot % 4, row = (slot / 4) | 0;
    const lat = -3.0 + col * 2.0;         /* поперёк дороги: -3,-1,1,3 */
    const lon = -row * 3.6;               /* второй ряд — позади старта */
    const x = p.x + nx*lat + tg.x*lon;
    const z = p.z + nz*lat + tg.z*lon;
    const base = loop.height ? loop.height(t0)
      : (loop.terrain ? loop.terrain(x, z) : 0);
    return { x, z, y: GROUND_REST + base };
  }
  const s = NET_SPAWNS[slot] || { x:0, z:0 };
  return { x:s.x, z:s.z, y:GROUND_REST };
}

/* LAN-релей: включается на http (локальная сеть), либо по ?lan / ?relay=host:port.
   В этом режиме транспорт — один WebSocket к релею (звезда), без auth-web/TURN. */
const NET_QS = new URLSearchParams(location.search);
const NET_RELAY = NET_QS.has('lan') || NET_QS.has('relay') || location.protocol === 'http:';
const NET_ADMIN_KEY = NET_QS.get('admin') || '';
const NET_WATCH_TOKEN = NET_QS.get('watch') || '';
/* Наблюдатель за соревнованием: тот же ADMIN_KEY, но без управления. */
const COMP_VIEWER = NET_QS.has('compwatch') || NET_QS.has('compview');
const NET_AUTO_PAIR = NET_QS.has('pair') || NET_QS.get('join') === 'pair';
const NET_AUTO_DIRECTOR = NET_QS.has('director') || NET_QS.get('join') === 'director';
/* Компьютеры аудиторий: 109 — 6 машин, 110 — 7, 114 — 24.
   Метки: R109-01…06, R110-01…07, R114-01…24. */
const STATION_ROOMS = ['109', '110', '114'];
const STATION_ROOM_MAX = { '109': 6, '110': 7, '114': 24 };
const STATION_CATALOG = [];
for(const room of STATION_ROOMS){
  for(let n = 1; n <= STATION_ROOM_MAX[room]; n++) STATION_CATALOG.push('R' + room + '-' + String(n).padStart(2, '0'));
}
const COMP_STATIONS = STATION_CATALOG;
const DEFAULT_STATIONS = ['R114-01', 'R114-02', 'R114-03', 'R114-17', 'R114-18', 'R114-19'];
const COMP_STATION_KEY = 'fly-lan-station';
function normalizeStation(id){
  const m = /^R(109|110|114)-(\d{1,2})$/i.exec(String(id == null ? '' : id).trim());
  if(!m) return '';
  const n = Number(m[2]);
  const max = STATION_ROOM_MAX[m[1]] || 0;
  if(!Number.isFinite(n) || n < 1 || n > max) return '';
  return 'R' + m[1] + '-' + String(n).padStart(2, '0');
}
function stationRoomTitle(room){ return 'Аудитория ' + room + ' · ' + STATION_ROOM_MAX[room] + ' ПК'; }

function stationSortKeyApp(id){
  const m = /^R(109|110|114)-(\d{1,2})$/.exec(normalizeStation(id));
  if(!m) return 99999;
  return STATION_ROOMS.indexOf(m[1]) * 1000 + Number(m[2]);
}
/* Метка ПК: ?station=R114-01 либо сохранённая на этом компьютере. На сайте
   (https) не используем, чтобы случайно не включить соревнование. */
function compStationFromEnv(){
  if(!NET_RELAY) return '';
  /* На странице администратора/наблюдателя метка ПК из localStorage не должна включать режим ученика. */
  if(NET_QS.has('compadmin') || COMP_VIEWER || /(?:^#|&)comp=/.test(String(location.hash || ''))) return '';
  /* Парная гонка/гонка с наблюдателем — это не соревнование по станциям:
     сохранённая метка иначе уводила ПК в comp-режим вместо входа в пару. */
  if(NET_AUTO_PAIR || NET_AUTO_DIRECTOR) return '';
  const q = normalizeStation(NET_QS.get('station') || '');
  if(q){
    try{ localStorage.setItem(COMP_STATION_KEY, q); }catch(_){}
    return q;
  }
  try{ const s = normalizeStation(localStorage.getItem(COMP_STATION_KEY) || ''); return s || ''; }catch(_){ return ''; }
}
const NET_STATION = compStationFromEnv();
const COMP_ADMIN_PAGE = NET_QS.has('compadmin') || COMP_VIEWER || /(?:^#|&)comp=/.test(String(location.hash || ''));
const NET_AUTO_COMP = !!(NET_STATION || COMP_ADMIN_PAGE);
/* Пакет соревнования передаётся с сайта в hash ссылки (не уходит на сервер). */
function b64UrlEncode(str){
  const bytes = new TextEncoder().encode(String(str));
  let bin = '';
  for(const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function b64UrlDecode(str){
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while(s.length % 4) s += '=';
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for(let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function parseCompPayload(){
  const hash = String(location.hash || '').replace(/^#/, '');
  if(!hash) return null;
  for(const part of hash.split('&')){
    const eq = part.indexOf('=');
    if(eq < 0) continue;
    if(part.slice(0, eq) !== 'comp') continue;
    try{ return JSON.parse(b64UrlDecode(part.slice(eq + 1))); }catch(_){ return null; }
  }
  return null;
}
const COMP_PAYLOAD = parseCompPayload();
let compCreateSent = false;
const LAN_NAME_KEY = 'fly-lan-name';
/* v2: старые сохранённые адреса (до переезда релея на 10.12.114.100)
   игнорируем, чтобы поле по умолчанию было заполнено актуальным адресом. */
const LAN_RELAY_KEY = 'fly-lan-relay-v2';
const RELAY_LEGACY_HOSTS = ['10.12.6.23'];

/* Адрес релея «host[:port]» → URL WebSocket. Пустая строка = текущий хост. */
function relayWsUrlFromAddr(addr){
  addr = String(addr == null ? '' : addr).trim();
  if(addr === '') addr = location.host;
  if(/^wss?:\/\//.test(addr)) return addr;
  if(/^https?:\/\//.test(addr)) return addr.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws';
  const scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
  let path = '/ws';
  let host = addr;
  const slash = addr.indexOf('/');
  if(slash >= 0){ host = addr.slice(0, slash); path = addr.slice(slash) || '/ws'; }
  if(host.indexOf(':') < 0) host += ':8080';   // порт релея по умолчанию
  if(path.charAt(0) !== '/') path = '/' + path;
  return scheme + host + path;
}
function relayDefaultAddr(){
  /* relayaddr — адрес для мастера соревнования без включения режима релея
     на https-сайте (иначе браузер блокирует ws:// из защищённой страницы). */
  const q = NET_QS.get('relayaddr') || NET_QS.get('relay');
  if(q) return q;
  /* На сайте адрес по умолчанию всегда заполнен; на самом релее — его хост. */
  if(NET_RELAY) return location.host;
  try{
    const saved = localStorage.getItem(LAN_RELAY_KEY);
    if(saved){
      /* Релей переехал: старый адрес из localStorage больше не используем. */
      if(!RELAY_LEGACY_HOSTS.some(h => saved.indexOf(h) >= 0)) return saved;
      try{ localStorage.removeItem(LAN_RELAY_KEY); }catch(_){}
    }
  }catch(_){}
  return NET_RELAY_DEFAULT;
}
/* Адрес релея «host[:port]» → http-URL его страницы (?lan). Пусто, если адрес не задан. */
function relayHttpUrlFromAddr(addr){
  addr = String(addr == null ? '' : addr).trim();
  if(addr === '') return '';
  if(/^https?:\/\//.test(addr)) return addr.replace(/\/+$/, '') + '/?lan';
  if(/^wss?:\/\//.test(addr)) return addr.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/ws\/?$/, '') + '/?lan';
  let host = addr;
  const slash = addr.indexOf('/');
  if(slash >= 0) host = addr.slice(0, slash);
  if(host.indexOf(':') < 0) host += ':8080';
  return 'http://' + host + '/?lan';
}
/* С сайта (https) ws:// к LAN-IP запрещён (mixed content) — открываем страницу релея в новой вкладке.
   opts.pair — сразу войти в первую открытую парную гонку на релее. */
function openLocalRelay(addr, opts){
  addr = String(addr == null ? '' : addr).trim();
  if(addr === ''){ netSetStatus('⚠ Укажите адрес релея (IP:порт)', false); return; }
  try{ localStorage.setItem(LAN_RELAY_KEY, addr); }catch(_){}
  let url = relayHttpUrlFromAddr(addr);
  if(opts && opts.pair) url += '&pair=1';
  else if(opts && opts.director) url += '&director=1';
  /* С 'noopener' window.open возвращает null при блокировке всплывающих,
     а не бросает — прежний catch был недостижим. */
  const w = window.open(url, '_blank');
  if(w){ try{ w.opener = null; }catch(_){} }
  else location.href = url;
  netSetStatus((opts && (opts.pair || opts.director) ? '↗ Открываю гонку на релее: ' : '↗ Открываю локальный релей: ') + url, true);
}
let relayTarget = relayDefaultAddr();
let relayUrl = relayWsUrlFromAddr(relayTarget);
function lanName(){
  let n = '';
  try{ n = localStorage.getItem(LAN_NAME_KEY) || ''; }catch(_){}
  if(!n){ n = 'Пилот-' + Math.floor(Math.random()*900 + 100); try{ localStorage.setItem(LAN_NAME_KEY, n); }catch(_){} }
  return n;
}
/* Случайный маркер вкладки: переживает F5 и позволяет релею заменить
   полуоткрытый старый сокет, не отбирая метку ПК у другой вкладки. */
const RELAY_RESUME_KEY = 'fly-relay-resume';
let relayResumeCurrent = '';
let relayResumeFinalized = false;
let relayResumeChannel = null;
let relayPageAlive = true;
function relayNewResumeToken(){
  const bytes = new Uint8Array(24);
  try{
    if(window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for(let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }catch(_){
    for(let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
function relayResumeToken(){
  if(relayResumeCurrent) return relayResumeCurrent;
  let token = '';
  try{ token = sessionStorage.getItem(RELAY_RESUME_KEY) || ''; }catch(_){}
  relayResumeCurrent = /^[A-Za-z0-9_-]{20,80}$/.test(token)
    ? token : relayNewResumeToken();
  try{ sessionStorage.setItem(RELAY_RESUME_KEY, relayResumeCurrent); }catch(_){}
  return relayResumeCurrent;
}
/* Duplicate tab копирует sessionStorage (включая resume-token). Такой tab не
   должен вытеснять живую вкладку: обмениваемся probe/alive через
   BroadcastChannel и при копии генерируем новый токен. F5 видит мёртвую
   старую страницу (pagehide) и сохраняет токен. */
function relayInitResumeToken(){
  relayResumeToken();
  const finish = (token) => {
    relayResumeCurrent = token;
    try{ sessionStorage.setItem(RELAY_RESUME_KEY, token); }catch(_){}
    relayResumeFinalized = true;
  };
  if(typeof BroadcastChannel === 'undefined'){ finish(relayResumeCurrent); return; }
  try{
    relayResumeChannel = new BroadcastChannel('fly-relay-resume');
    const original = relayResumeCurrent;
    let duplicate = false;
    relayResumeChannel.onmessage = (ev) => {
      const d = ev && ev.data;
      if(!d || String(d.token || '') !== relayResumeCurrent) return;
      if(d.type === 'probe' && relayPageAlive){
        try{ relayResumeChannel.postMessage({ type:'alive', token:relayResumeCurrent }); }catch(_){}
      } else if(d.type === 'alive' && d.token === original){
        duplicate = true;
      }
    };
    relayResumeChannel.postMessage({ type:'probe', token:original });
    setTimeout(() => {
      finish(duplicate ? relayNewResumeToken() : original);
    }, 90);
  }catch(_){
    finish(relayResumeCurrent);
  }
}
relayInitResumeToken();
addEventListener('pagehide', () => { relayPageAlive = false; });
addEventListener('pageshow', () => { relayPageAlive = true; });
function netReady(){ return NET_RELAY || !!authUser; }

/* ---------- LAN-релей: транспорт по WebSocket ---------- */
let relayWs = null;
let relayReady = false;
let relayHelloSeen = false;
let relayAutoPairDone = false;
/* Автопереподключение: обрыв Wi-Fi на секунду не должен заканчивать урок. */
let relayRetryTimer = null;
let relayRetryDelay = 1500;
let relayRejoinRoomId = 0;
let relayRejoinAttempts = 0;
let relayRejoinPending = false;
const RELAY_ROOM_KEY = 'fly-relay-room';
function rememberRelayRoom(roomId){
  relayRejoinRoomId = Number(roomId) || 0;
  try{
    if(relayRejoinRoomId){
      sessionStorage.setItem(RELAY_ROOM_KEY, JSON.stringify({
        roomId: relayRejoinRoomId, at: Date.now(),
      }));
    } else {
      sessionStorage.removeItem(RELAY_ROOM_KEY);
    }
  }catch(_){}
}
function savedRelayRoom(){
  if(relayRejoinRoomId) return relayRejoinRoomId;
  try{
    const raw = sessionStorage.getItem(RELAY_ROOM_KEY);
    if(!raw) return 0;
    const obj = JSON.parse(raw);
    const id = Number(obj && obj.roomId) || 0;
    const at = Number(obj && obj.at) || 0;
    if(!id || !at || Date.now() - at > 6 * 3600 * 1000){
      sessionStorage.removeItem(RELAY_ROOM_KEY);
      return 0;
    }
    relayRejoinRoomId = id;
    return id;
  }catch(_){ return 0; }
}
/* ---------- часы релея (общий старт) ----------
   Сервер отвечает своим Date.now(), клиент считает сдвиг к performance.now().
   Часы школьных ПК могут расходиться на минуты, поэтому абсолютное время
   берём только у релея: так дедлайн отсчёта одинаков для всех станций и не
   зависит от задержки доставки сообщения. */
const relayClock = { skew: 0, rtt: 0, at: 0, ok: false };
const RELAY_CLOCK_EVERY_MS = 8000;
let relayClockTimer = null;
let relayClockSentAt = 0;
let relayClockReq = 0;
function relayClockPing(){
  if(!relayReady) return;
  /* Предыдущий замер не дождались — просто перезаписываем: RTT тогда
     получится завышенным и замер отбросится (см. clockSkewSample). */
  relayClockReq += 1;
  relayClockSentAt = performance.now();
  relaySend({ t:'clock', n: relayClockReq });
}
function relayClockStart(){
  relayClockPing();
  if(relayClockTimer) return;
  relayClockTimer = setInterval(relayClockPing, RELAY_CLOCK_EVERY_MS);
}
function relayClockStop(){
  if(relayClockTimer){ clearInterval(relayClockTimer); relayClockTimer = null; }
  relayClockSentAt = 0;
  relayClock.ok = false;
  relayClock.skew = 0;
  relayClock.rtt = 0;
  relayClock.at = 0;
}
function relayClockApply(m){
  const sentAt = relayClockSentAt;
  if(!(sentAt > 0)) return;
  relayClockSentAt = 0;
  const sample = clockSkewSample(
    relayClock.ok ? relayClock : null, sentAt, performance.now(), Number(m.at));
  if(!sample) return;
  relayClock.skew = sample.skew;
  relayClock.rtt = sample.rtt;
  relayClock.at = sample.at;
  relayClock.ok = true;
}
/* Текущее время сервера по локальным часам (мс). */
function relayNowMs(){ return performance.now() + relayClock.skew; }
/* Дедлайн в локальной шкале performance.now() из абсолютного времени релея. */
function relayDeadlineAt(serverMs){
  if(!relayClock.ok) return 0;
  return deadlineFromServer(serverMs, relayClock.skew);
}

function scheduleRelayReconnect(){
  if(relayRetryTimer) return;
  const shown = Math.max(1, Math.round(relayRetryDelay/1000));
  netSetStatus('○ Релей отключён — переподключение через ' + shown + ' с', false);
  relayRetryTimer = setTimeout(()=>{
    relayRetryTimer = null;
    relayRetryDelay = Math.min(15000, Math.round(relayRetryDelay * 1.7));
    relayConnect();
  }, relayRetryDelay);
}

function relaySend(obj){
  try{ if(relayWs && relayWs.readyState === 1) relayWs.send(JSON.stringify(obj)); }catch(_){}
}
/* Автовход в открытую комнату с наблюдателем при переходе с сайта
   (?lan&pair=1 или ?lan&director=1). */
function relayRejoinTry(){
  if(!relayHelloSeen || netRoom.active || !relayReady) return false;
  if(NET_AUTO_COMP) return false;   // у станции/доски свой comp lifecycle
  const roomId = savedRelayRoom();
  if(!roomId) return false;
  if(relayRejoinPending) return true;
  if(relayRejoinAttempts >= 3){
    rememberRelayRoom(0);
    netSetStatus('⚠ Не удалось вернуться в комнату — возможно, она закрыта', false);
    return false;
  }
  relayRejoinAttempts += 1;
  relayRejoinPending = true;
  netSetStatus('⟳ Восстанавливаем сетевую игру…', true);
  relaySend({ t:'join', roomId });
  return true;
}
function relayAutoPairTry(){
  if((!NET_AUTO_PAIR && !NET_AUTO_DIRECTOR) || !relayHelloSeen || netRoom.active || !relayReady || relayAutoPairDone) return false;
  const room = netRoom.lobbyRooms.find(r => {
    const p = r.params || {};
    if(NET_AUTO_PAIR && !p.pair) return false;
    if(NET_AUTO_DIRECTOR && !p.director) return false;
    const cap = p.pair ? 2 : (p.director ? (Number(p.racersMax) || 6) : 0);
    if(!cap) return false;
    /* Идущую гонку тоже пробуем: сервер пустит только того, кто выпал из
       неё недавно под тем же именем (возврат после F5/обрыва Wi-Fi). */
    return Math.max(0, Number(r.count) - 1) < cap;
  });
  if(!room) return false;
  relayAutoPairDone = true;
  netSetStatus('⟳ Подключение к гонке…', true);
  relaySend({ t:'join', roomId: room.id });
  return true;
}
function relayHello(name){
  relaySend({
    t:'hello', name, admin: NET_ADMIN_KEY, station: NET_STATION,
    compadmin: (COMP_ADMIN_PAGE && !COMP_VIEWER) ? 1 : 0,
    compview: COMP_VIEWER ? 1 : 0,
    watch: COMP_VIEWER ? NET_WATCH_TOKEN : '',
    resume: relayResumeToken(),
  });
}
let compSyncSent = false;
/* Автозапуск соревнования: админ создаёт турнир из пакета в hash, ученик
   просит текущее состояние. Вызывается после hello (ключ администратора уже
   проверен сервером). */
function compMaybeAuto(){
  if(!NET_AUTO_COMP || !relayHelloSeen) return;
  if(COMP_VIEWER){
    if(!compSyncSent){
      compSyncSent = true;
      relaySend({ t:'comp_sync' });
    }
    return;
  }
  if(COMP_PAYLOAD){
    if(compCreateSent) return;
    if(!netRoom.isAdmin){
      compAdminNotice('Ключ администратора не принят. Проверьте ADMIN_KEY и ссылку.', false);
      compCreateSent = true;
      return;
    }
    compCreateSent = true;
    relaySend(Object.assign({}, COMP_PAYLOAD, { t:'comp_create' }));
    try{ history.replaceState(null, '', location.pathname + location.search); }catch(_){}
    return;
  }
  if(!compSyncSent){
    compSyncSent = true;
    relaySend({ t:'comp_sync' });
  }
}
let relayResumeConnectQueued = false;
function relayConnect(addr){
  const target = (addr === undefined || addr === null || String(addr).trim() === '')
    ? relayTarget : String(addr).trim();
  if(!relayResumeFinalized){
    if(!relayResumeConnectQueued){
      relayResumeConnectQueued = true;
      setTimeout(() => {
        relayResumeConnectQueued = false;
        relayConnect(target);
      }, 100);
    }
    return;
  }
  const url = relayWsUrlFromAddr(target);
  if(relayWs && url === relayUrl && (relayWs.readyState === 0 || relayWs.readyState === 1)) return;

  // Переключение на другой релей: уходим из комнаты, закрываем старое соединение.
  if(netRoom.active){
    if(target !== relayTarget){
      rememberRelayRoom(0);
      relayRejoinAttempts = 0;
      relayRejoinPending = false;
    }
    try{ relaySend({ t:'leave' }); }catch(_){}
    for(const id of Array.from(netRoom.peers.keys())) removePeer(id);
    netRoom.active = false;
    netRoom.info = null;
  }
  if(relayWs){ try{ relayWs.close(); }catch(_){} }
  relayWs = null;
  relayReady = false;
  relayHelloSeen = false;
  relayAutoPairDone = false;
  compSyncSent = false;
  relayTarget = target;
  relayUrl = url;
  try{ localStorage.setItem(LAN_RELAY_KEY, target); }catch(_){}
  netRoom.lobbyRooms = [];
  netSetStatus('○ Подключение к релею…', false);

  let ws;
  try{ ws = new WebSocket(relayUrl); }
  catch(_){ netSetStatus('⚠ Некорректный адрес релея', false); renderNetBody(); return; }
  relayWs = ws;

  ws.addEventListener('open', ()=>{
    if(ws !== relayWs) return;
    relayReady = true;
    relayRetryDelay = 1500;
    netRoom.selfName = lanName();
    relayHello(netRoom.selfName);
    relaySend({ t:'lobby' });
    relayClockStart();
    renderNetBody();
  });
  ws.addEventListener('close', ()=>{
    if(ws !== relayWs) return;   // закрылось старое соединение — игнорируем
    relayReady = false;
    relayWs = null;
    relayRejoinPending = false;
    relayClockStop();
    if(netRoom.active){
      relayRejoinRoomId = NET_AUTO_COMP ? 0 : Number(netRoom.id) || 0;
      for(const id of Array.from(netRoom.peers.keys())) removePeer(id);
      netRoom.active = false;
      netRoom.info = null;
      netRaceStop();
    }
    netSetStatus('○ Релей отключён', false);
    if(COMP_ADMIN_PAGE) compAdminNotice('Релей отключён. Проверьте, что сервер запущен, и обновите страницу.', false);
    else if(NET_STATION) compStationNotice('Релей отключён. Проверьте, что сервер запущен, и обновите страницу.', true);
    renderNetBody();
    /* В режиме релея пробуем подняться сами (в comp/pair клиент заходит обратно
       автоматически, в обычной комнате — из лобби). */
    if(NET_RELAY) scheduleRelayReconnect();
  });
  ws.addEventListener('error', ()=>{});
  ws.addEventListener('message', ev => { if(ws === relayWs) relayOnMessage(ev.data); });
  renderNetBody();
}
function relayOnMessage(data){
  let m;
  try{ m = JSON.parse(data); }catch(_){ return; }
  if(!m || !m.t) return;
  if(m.t === 'clock'){ relayClockApply(m); return; }
  if(m.t === 'hello'){
    if(m.self && m.self.name) netRoom.selfName = m.self.name;
    if(m.self) netRoom.isAdmin = !!m.self.isAdmin;
    relayHelloSeen = true;
    if(NET_AUTO_COMP) compMaybeAuto();
    else if(!relayRejoinTry()) relayAutoPairTry();
    return;
  }
  if(m.t === 'lobby'){
    if(m.self && m.self.name) netRoom.selfName = m.self.name;
    if(m.self) netRoom.isAdmin = !!m.self.isAdmin;
    netRoom.lobbyRooms = m.rooms || [];
    syncNetMeta(m);
    if(NET_AUTO_COMP){ compMaybeAuto(); return; }
    if(!netRoom.active){
      if(!relayRejoinTry() && !relayAutoPairTry()) renderNetBody();
    }
    return;
  }
  if(m.t === 'replay_warning'){ setReplayWarning(m.message || 'Запись повтора на сайте недоступна', 12000, m.code || '', false); return; }
  if(m.t === 'comp'){ compOnState(m); return; }
  if(m.t === 'welcome'){ relayEnter(m); syncReplaySiteWarning(m.room && m.room.replaySite); return; }
  if(m.t === 'room'){ relayRoomUpdate(m); syncReplaySiteWarning(m.room && m.room.replaySite); return; }
  if(m.t === 'st'){
    const p = netRoom.peers.get(Number(m.id));
    if(p && Array.isArray(m.p) && Array.isArray(m.q)) specNetStApply(p, m);
    return;
  }
  if(m.t === 'ready' || m.t === 'go' || m.t === 'reset' || m.t === 'race' || m.t === 'tournament'){ netRaceHandle(m.id, m); return; }
  if(m.t === 'error'){
    relayRejoinPending = false;
    if(m.code === 'replay_write_failed'){
      setReplayWarning(m.message || 'Ошибка записи 3D-повтора на диск релея', 15000, 'replay_write_failed', false);
      return;
    }
    if(m.code === 'comp_closed'){
      compHandleClosed(m.message || 'Соревнование закрыто');
      return;
    }
    if(m.code === 'comp_admin_replaced'){
      stopNet(true);
      compNotice = m.message || 'Доска открыта в другой вкладке';
      compNoticeOk = false;
      compAdminBoot();
      return;
    }
    if(m.code === 'station_taken' || m.code === 'station_in_use'){
      compStationNotice('Этот компьютер уже открыт в другой вкладке. Закройте лишнюю вкладку.', true);
      return;
    }
    if(m.code === 'comp_view_denied'){
      stopNet(true);
      compStationNotice(m.message || 'Ссылка наблюдателя недействительна.', true);
      return;
    }
    if(m.code === 'comp_full'){
      compStationNotice('Свободных мест в соревновании нет. Сообщите учителю.', true);
      return;
    }
    if(m.code === 'comp_station_inactive'){
      compStationNotice('Этот компьютер не задействован в соревновании.', false);
      return;
    }
    if(/^comp_/.test(String(m.code || ''))){
      netSetStatus('⚠ ' + (m.message || 'Ошибка соревнования'), false);
      compAdminNotice(m.message || 'Ошибка соревнования', false);
      return;
    }
    if(m.code === 'room_closed'){
      const wasRace = netRace.active;
      rememberRelayRoom(0);
      relayRejoinAttempts = 0;
      stopNet();
      netSetStatus('⚠ ' + (m.message || 'Игра закрыта'), false);
      renderNetBody();
      if(wasRace){
        showOverlay('<div class="card"><h2>Гонка завершена</h2>' +
          '<p>Администратор закрыл гонку.</p>' +
          '<div class="btns"><button data-action="close">Продолжить полёт</button>' +
          '<button class="primary" data-action="menu">К уровням</button></div></div>');
      }
    } else {
      if(m.code === 'race_started'){
        /* Идущую гонку автовходом не берём: сервер пустит только того, кто
           недавно выпал из неё под тем же именем. */
        relayAutoPairDone = true;
        netSetStatus('⚠ ' + m.message, false);
        renderNetBody();
        return;
      }
      if(/Комната заполнена/i.test(String(m.message || ''))){
        /* Автовход не удался — попробуем другую открытую пару при следующем лобби. */
        relayAutoPairDone = false;
        relaySend({ t:'lobby' });
      }
      netSetStatus('⚠ ' + m.message, false);
    }
    return;
  }
}
function syncNetMeta(m){
  if(Array.isArray(m.maps) && m.maps.length) netRoom.maps = m.maps;
  if(Array.isArray(m.maxOptions) && m.maxOptions.length) netRoom.maxOptions = m.maxOptions;
  if(m.maxHard) netRoom.maxHard = Number(m.maxHard) || netRoom.maxHard;
}
function relayEnter(m){
  soloCountdownCancel();
  netRoom.active = true;
  relayRejoinRoomId = 0;
  relayRejoinAttempts = 0;
  relayRejoinPending = false;
  netRoom.id = m.room ? Number(m.room.id) : 0;
  if(netRoom.id) rememberRelayRoom(netRoom.id);
  netRoom.selfId = Number(m.self.id);
  netRoom.selfSlot = Number(m.self.slot) || 0;
  netRoom.selfName = m.self.name;
  netRoom.selfRole = (m.self && m.self.role) || 'racer';
  netRoom.isAdmin = !!(m.isAdmin || (m.self && m.self.isAdmin));
  netRoom.info = m.room || null;
  netRoom.infoAt = performance.now();
  netRoom.max = (m.room && m.room.max) || netRoom.max;
  syncNetMeta(m);
  netRoom.control = {};
  netRoom.appliedMap = '';
  netRoom.appliedMode = '';
  netRoom.startedSeen = false;
  netRoom.rejoinStarted = !!(m.room && m.room.started);
  netRoom.rejoinAt = Date.now();
  applyParticipants(m.participants || []);
  applyNetGame(true);
  netUpdateSpectator();
  updateNetStatusText();
  renderNetBody();
}
function relayRoomUpdate(m){
  if(!netRoom.active) return;
  const prevHost = netRoom.info && netRoom.info.host_user_id;
  if(m.room){ netRoom.info = m.room; netRoom.infoAt = performance.now(); netRoom.max = m.room.max || netRoom.max; }
  applyParticipants(m.participants || []);
  applyNetGame(false);
  netSyncWaitingEpoch();
  netTournamentHostMaybeChanged(prevHost);
  netUpdateSpectator();
  updateNetStatusText();
  renderNetBody();
}
/* Смена хоста не должна оставить нового организатора без watchdog и кнопок. */
function netTournamentHostMaybeChanged(prevHost){
  if(!netRoom.info) return;
  const host = netRoom.info.host_user_id;
  if(Number(prevHost) === Number(host)) return;
  /* Обычная сетевая гонка: новый хост должен перевзвести watchdog отчёта,
     иначе таймаут-DNF никто не отправит (NET-12). */
  if(!netIsTournament()){
    if(host === netRoom.selfId) netRaceArmReportWatchdog();
    return;
  }
  const st = netTournamentState() || {};
  if(host === netRoom.selfId){
    if(st.phase === 'racing'){
      tournamentArmTimeout();
      /* Если этот клиент уже финишировал и ждал организатора, перерисовываем
         ожидание с кнопками нового хоста. */
      if(overlayEl.classList.contains('show') && netRoom.tournamentSelfDone){
        showTournamentWait(false);
      }
    }
    if(st.phase === 'between' || st.phase === 'finished'){
      netRoom.tournamentShownKey = '';
      tournamentApplyState(st);
    }
    const btn = overlayEl.querySelector('[data-action="tour-next"]');
    if(st.phase === 'between' && !btn){
      netRoom.tournamentShownKey = '';
      tournamentApplyState(st || {});
    }
  }
}

const netRoom = {
  active: false,
  id: 0,
  selfId: 0,
  selfSlot: 0,
  selfName: 'Пилот',
  selfRole: 'racer',
  isAdmin: false,
  max: NET_MAX,
  pollTimer: null,
  lobbyTimer: null,
  polling: false,
  pending: [],                 // исходящие SDP: { to, type, sdp }
  control: {},                 // неотправленное управление хоста: { map?, mode?, started? }
  peers: new Map(),            // userId -> peer
  info: null,                  // данные комнаты с сервера
  infoAt: 0,                   // performance.now() при получении info
  comp: null,                  // текущее состояние соревнования класса
  compId: 0,
  compSelf: null,              // представление этого клиента в турнире
  compActive: false,           // местный ученик едет в текущем заезде
  compBlocked: false,          // ожидание/результат: физика остановлена
  compToken: '',               // стартовый токен текущего заезда
  compSeenPhase: '',
  compLocalDone: false,        // ученик уже финишировал в текущем заезде
  lobbyRooms: [],
  maps: ['meadow', 'city', 'canyon', 'forest'],
  maxOptions: [2, 4, 6, 8],
  maxHard: 8,
  appliedMap: '',
  appliedMode: '',
  startedSeen: false,
  rejoinStarted: false,
  rejoinAt: 0,
  iceServers: [
    { urls:['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls:'stun:stun.cloudflare.com:3478' },
  ],
};

let netKickTimer = null;

function netMapName(id){ return NET_MAP_NAMES[id] || 'Луг'; }
function netRaceName(id){ return NET_RACE_NAMES[id] || 'Трасса'; }
function netIsAdminUser(){ return !!(netRoom.isAdmin || (authUser && authUser.is_admin)); }
function netIsPair(){
  const p = netRoom.info && netRoom.info.params;
  return !!(p && p.pair);
}
function netIsDirector(){
  const p = netRoom.info && netRoom.info.params;
  return !!(p && p.director);
}
function netIsComp(){
  const p = netRoom.info && netRoom.info.params;
  return !!(p && p.competition);
}
/* Сайтовый турнир (без релея): серия заездов с очками среди вошедших. */
function netIsTournament(){
  const p = netRoom.info && netRoom.info.params;
  return !!(p && p.tournament);
}
function netTournamentCfg(){
  const p = netRoom.info && netRoom.info.params;
  return (p && p.tournament) || null;
}
function netTournamentState(){
  const p = netRoom.info && netRoom.info.params;
  return (p && p.tournamentState) || null;
}
function compIsAdminPage(){ return COMP_ADMIN_PAGE; }

function netIsSpectate(){ return netIsPair() || netIsDirector(); }
function netRacerLimit(){
  if(netIsPair()) return 2;
  if(netIsComp()){
    const n = Number(netRoom.comp && netRoom.comp.heatSize);
    return (n >= 1 && n <= 6) ? n : 6;
  }
  if(netIsDirector()){
    const n = Number(netRoom.info && netRoom.info.params && netRoom.info.params.racersMax);
    return (n >= 2 && n <= 6) ? n : 6;
  }
  return 0;
}
function netSelfIsSpectator(){
  if(COMP_VIEWER) return !!(netRoom.active && netRoom.info);
  if(netRoom.compSelf && netRoom.compSelf.observer) return !!(netRoom.active && netRoom.info);
  return !!(netIsSpectate() && netRoom.info && netRoom.selfId === netRoom.info.host_user_id);
}
/* Доска только для просмотра: явная ссылка наблюдателя или серверное решение
   (повторное подключение к доске, когда организатор уже онлайн). */
function compViewOnly(self){
  const s = self || netRoom.compSelf;
  return !!(COMP_VIEWER || (s && (s.observer || s.canControl === false)));
}
/* Индекс уровня для сетевой игры: трасса из params.race либо карта/лес/свободный полёт. */
function netLevelIndex(info){
  const rid = netInfoRaceId(info);
  if(rid){
    const i = LEVELS.findIndex(l => l.raceId === rid);
    if(i >= 0) return i;
  }
  if(info && info.map === 'forest'){
    const i = LEVELS.findIndex(l => l.terrain === 'forest');
    if(i >= 0) return i;
  }
  const i = LEVELS.findIndex(l => l.free);
  return i >= 0 ? i : LEVELS.length - 1;
}
function netSelfName(){
  if(NET_RELAY) return netRoom.selfName || lanName();
  return (authUser && (authUser.display_name || authUser.login)) || 'Пилот';
}
function netSetStatus(txt, ok){
  netStatusEl.textContent = txt;
  netStatusEl.className = ok ? 'ok' : '';
}
function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}

/* ---------- окно ---------- */
netBtnEl.addEventListener('click', e=>{ e.stopPropagation(); closeLevelMenu(); openNetModal(); });
document.getElementById('netClose').addEventListener('click', closeNetModal);
netModalEl.addEventListener('click', e=>{ if(e.target === netModalEl) closeNetModal(); });
addEventListener('keydown', e=>{ if(e.code === 'Escape' && netModalEl.classList.contains('show')) closeNetModal(); });
addEventListener('pagehide', ()=>{
  if(!NET_RELAY && netRoom.active){
    try{
      navigator.sendBeacon(NET_API + '/leave.php',
        new Blob([JSON.stringify({ room_id: netRoom.id })], { type:'application/json' }));
    }catch(_){}
  }
});

function openNetModal(){
  netModalEl.classList.add('show');
  netModalEl.setAttribute('aria-hidden','false');
  makeCollapsible(netModalEl);
  expandWindow(netModalEl);
  const netCard = netModalEl.querySelector('.gp-card');
  if(netCard) netCard.focus();
  updateNetStatusText();
  renderNetBody();
  if(NET_RELAY) relayConnect();
  else if(authUser && !netRoom.active) startLobbyPolling();
  pauseForModal();
}
function closeNetModal(){
  netModalEl.classList.remove('show');
  netModalEl.setAttribute('aria-hidden','true');
  stopLobbyPolling();
  if(stStep !== 0 && !netSpectator) showStart(stStep, stTarget);
  resumeAfterModal();
}

/* Пока открыт диалог/оверлей, Tab не должен уходить в игру за ним.
   Работает и для старт-экрана, и для экранов соревнования. */
const FOCUS_TRAP_IDS = ['gpModal','cfgModal','netModal','startScreen','overlay','compPrep','compStation'];
function activeFocusTrap(){
  for(const id of FOCUS_TRAP_IDS){
    const el = document.getElementById(id);
    if(el && el.classList.contains('show')) return el;
  }
  return null;
}
document.addEventListener('keydown', (e)=>{
  if(e.key !== 'Tab') return;
  const box = activeFocusTrap();
  if(!box) return;
  const focusables = Array.from(box.querySelectorAll(
    'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
  )).filter(el=>el.getClientRects().length > 0);
  if(!focusables.length) return;
  const first = focusables[0], last = focusables[focusables.length - 1];
  const active = document.activeElement;
  const inside = focusables.indexOf(active) >= 0;
  if(e.shiftKey){
    if(!inside || active === first){ e.preventDefault(); last.focus(); }
  }else if(!inside || active === last){
    e.preventDefault(); first.focus();
  }
});

function updateNetStatusText(){
  if(!netRoom.active){ netSetStatus('○ Не подключено', false); return; }
  const total = netRoom.peers.size + 1;
  const anyOpen = Array.from(netRoom.peers.values()).some(p=>p.open);
  const info = netRoom.info || {};
  const phase = info.started ? 'игра идёт' : 'ожидание';
  netSetStatus('● ' + (info.title || 'Игра') + ' ' + total + '/' + netRoom.max + ' · ' + phase + (anyOpen ? ' · соединено' : ''), true);
}

/* ---------- отрисовка ---------- */
/* Строка «Релей»: в LAN-режиме — подключение в этом окне, на сайте (https) —
   открытие страницы релея (ws:// к LAN-IP из https браузер блокирует). */
function netRelayHtml(){
  return '<p class="net-step">Релей: ' +
    '<input id="netRelay" class="net-addr" value="' + escapeHtml(relayTarget) + '" placeholder="' + NET_RELAY_DEFAULT + '"> ' +
    '<button type="button" id="netRelayGo" class="net-mini">' + (NET_RELAY ? 'Подключиться' : 'Открыть релей') + '</button>' +
    (!NET_RELAY ? ' <button type="button" id="netRelayPair" class="net-mini net-pair" title="Открыть релей и войти в открытую парную гонку">🏁 Парная гонка</button>' : '') +
    (!NET_RELAY ? ' <button type="button" id="netRelayDirector" class="net-mini net-director" title="Открыть релей и войти в открытую гонку с наблюдателем">🎬 Гонка с наблюдателем</button>' : '') +
    (NET_RELAY ? (relayReady ? ' <span class="net-ok">● онлайн</span>' : ' <span class="net-wait">● подключение…</span>') : '') +
  '</p>';
}
function netBindRelayLine(){
  const rg = document.getElementById('netRelayGo');
  if(rg) rg.addEventListener('click', ()=>{
    const el = document.getElementById('netRelay');
    const val = el ? el.value : '';
    if(NET_RELAY) relayConnect(val); else openLocalRelay(val);
  });
  const rp = document.getElementById('netRelayPair');
  if(rp) rp.addEventListener('click', ()=>{
    const el = document.getElementById('netRelay');
    openLocalRelay(el ? el.value : relayTarget, { pair:true });
  });
  const rd = document.getElementById('netRelayDirector');
  if(rd) rd.addEventListener('click', ()=>{
    const el = document.getElementById('netRelay');
    openLocalRelay(el ? el.value : relayTarget, { director:true });
  });
  const rl = document.getElementById('netRelay');
  if(rl) rl.addEventListener('keydown', e=>{
    if(e.key !== 'Enter') return;
    if(NET_RELAY) relayConnect(rl.value); else openLocalRelay(rl.value);
  });
}

let tourSetupOpen = false;
const tourSetup = {
  title: '',
  rounds: 3,
  tracks: new Set(['utt1']),
  mode: 'angle',
  notice: '',
  creating: false,
};
let compSetupOpen = false;
const compSetup = {
  loading: false,
  error: '',
  groups: [],
  users: [],
  memberships: [],
  groupId: '',
  present: new Set(),
  participantMeta: new Map(),
  stations: new Set(DEFAULT_STATIONS),
  title: '',
  track: 'utt1',
  tracks: new Set(),
  model: 0,            /* «Мини» по умолчанию: модель соревнования не берётся из локальных настроек */
  mode: 'angle',
  format: 'heats',
  rounds: 3,
  rated: false,
  key: '',
  relay: '',
  launchUrl: '',
  loaded: false,
  notice: '',
};
/* Псевдогруппа для участников с учётной записью, но без класса (нет ни одной группы). */
const COMP_NO_CLASS_ID = '__none__';
const COMP_NO_CLASS_NAME = 'Без класса';
/* Справочник auth-web передаётся в ссылке релея целиком: школа — это несколько
   сотен учеников, поэтому запас большой (было 120 и список обрезался). */
const COMP_ROSTER_MAX = 1500;
function compGenKey(){
  return 'fly-' + Math.random().toString(36).slice(2, 8) + Math.random().toString(36).slice(2, 6);
}
/* Форматы турнира: подписи для интерфейса (значения — как в relay/server.js). */
const COMP_FORMAT_LABELS = {
  heats: 'Заезды с отбором',
  olympic: 'Олимпийская сетка 1×1',
  points: 'Накопление очков',
};
function compFormatName(format){ return COMP_FORMAT_LABELS[format] || COMP_FORMAT_LABELS.heats; }
function compFormatOptionsHtml(current){
  const cur = COMP_FORMAT_LABELS[current] ? current : 'heats';
  return Object.keys(COMP_FORMAT_LABELS).map(k =>
    '<option value="' + k + '"' + (k === cur ? ' selected' : '') + '>' + escapeHtml(COMP_FORMAT_LABELS[k]) + '</option>').join('');
}
function compRoundsOptionsHtml(current){
  const cur = Math.max(1, Math.min(8, Number(current) || 3));
  let out = '';
  for(let n = 1; n <= 8; n++){
    out += '<option value="' + n + '"' + (n === cur ? ' selected' : '') + '>' + n + '</option>';
  }
  return out;
}
/* Трассы для «накопления очков»: можно отметить несколько — сервер выберет
   трассу каждого заезда случайно из отмеченных. */
function compSetupTrackList(){
  const list = Array.from(compSetup.tracks).filter(id => LEVELS.some(l => l.race && l.raceId === id));
  return list.length ? list : [compSetup.track];
}
function compSetupRaceTracksHtml(){
  return LEVELS.filter(l => l.race).map(l =>
    '<label class="cp-student"><input type="checkbox" data-cp-track="' + escapeHtml(l.raceId) + '"' +
      (compSetup.tracks.has(l.raceId) ? ' checked' : '') + '><span>' + escapeHtml(l.name) + '</span></label>').join('');
}
/* Режим полёта: Angle (автостабилизация) или Acro (ручной). */
const COMP_MODE_LABELS = { angle: 'Стабилизация', acro: 'Акро' };
function compModeName(mode){ return mode === 'acro' ? 'Акро' : 'Стабилизация'; }
function compModeOptionsHtml(current){
  const cur = current === 'acro' ? 'acro' : 'angle';
  return Object.keys(COMP_MODE_LABELS).map(k =>
    '<option value="' + k + '"' + (k === cur ? ' selected' : '') + '>' + escapeHtml(COMP_MODE_LABELS[k]) + '</option>').join('');
}
/* Модель БПЛА, передаваемая станциям при старте соревнования через релей. */
function compModelIndex(v){
  const n = Number(v);
  if(Number.isFinite(n)) return Math.max(0, Math.min(DRONE_MODELS.length-1, Math.trunc(n)));
  const byId = droneModelIndexById(v);
  return byId >= 0 ? byId : 0;
}
function compModelId(v){
  return DRONE_MODELS[compModelIndex(v)].id;
}
function compModelName(v){
  return droneNameById(v) || DRONE_MODELS[compModelIndex(v)].name;
}
function compDroneLabel(c){
  const parts = [compModelName(c && c.model)];
  if(c && c.motor) parts.push(String(c.motor));
  if(c && c.prop) parts.push(String(c.prop) + '″');
  if(c && c.battery) parts.push(String(c.battery).toUpperCase());
  return parts.join(' · ');
}
function droneNameById(id){
  const idx = droneModelIndexById(id);
  return idx >= 0 ? DRONE_MODELS[idx].name : '';
}
function compModelOptionsHtml(current){
  const cur = compModelIndex(current);
  return DRONE_MODELS.map((m, i) =>
    '<option value="' + i + '"' + (i === cur ? ' selected' : '') + '>' + escapeHtml(m.name) + '</option>').join('');
}
function compSetupInit(){
  if(!compSetup.key){
    /* Ключ из ссылки пульта NetcDrone (?admin=...) важнее сохранённого:
       релей запущен именно с этим ADMIN_KEY. */
    compSetup.key = NET_ADMIN_KEY || '';
    if(!compSetup.key){
      try{ compSetup.key = localStorage.getItem('fly-comp-admin-key') || ''; }catch(_){}
    }
    if(!compSetup.key) compSetup.key = compGenKey();
  }
  if(!compSetup.relay) compSetup.relay = relayTarget || NET_RELAY_DEFAULT;
}
function compSetupUserById(id){
  return compSetup.users.find(u => Number(u.id) === Number(id)) || null;
}
/* Подгруппа («7 В1», «7 В2») относится к основному классу «7 В»: в
   соревновании ученики подгрупп показываются и выбираются как ученики
   основного класса, отдельного пункта «7 В1» в списке классов нет. */
function compMainClassName(name){
  const raw = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if(!raw) return '';
  const m = /^(\d{1,2})\s*([A-Za-zА-Яа-яЁё])\s*\d+$/.exec(raw);
  return m ? (m[1] + ' ' + m[2].toUpperCase()) : raw;
}
/* Классы для выбора: подгруппы объединены с основным классом. */
function compSetupClasses(){
  const byKey = new Map();
  const nameById = new Map();
  for(const g of compSetup.groups){
    const name = String(g.name == null ? '' : g.name).replace(/\s+/g, ' ').trim();
    if(!name) continue;
    const key = compMainClassName(name);
    nameById.set(String(g.id), name);
    let cls = byKey.get(key);
    if(!cls){
      cls = { key, name: key, groupIds: [], baseId: '', count: 0 };
      byKey.set(key, cls);
    }
    cls.groupIds.push(String(g.id));
    if(!cls.baseId && name === key) cls.baseId = String(g.id);
  }
  const usersPerClass = new Map();
  for(const m of compSetup.memberships){
    const gid = String(m.group_id);
    if(!nameById.has(gid)) continue;
    const key = compMainClassName(nameById.get(gid));
    if(!byKey.has(key)) continue;
    if(!usersPerClass.has(key)) usersPerClass.set(key, new Set());
    usersPerClass.get(key).add(Number(m.user_id));
  }
  for(const cls of byKey.values()){
    const seen = usersPerClass.get(cls.key);
    cls.count = seen ? seen.size : 0;
  }
  return Array.from(byKey.values()).sort((a, b) =>
    a.name.localeCompare(b.name, 'ru', { numeric: true }));
}
function compSetupClassByKey(key){
  const k = String(key == null ? '' : key);
  if(!k) return null;
  return compSetupClasses().find(c => c.key === k) || null;
}
function compSetupStudentsForGroup(groupKey){
  const key = String(groupKey == null ? '' : groupKey);
  if(!key) return [];
  if(key === COMP_NO_CLASS_ID){
    const memberIds = new Set(compSetup.memberships.map(m => Number(m.user_id)));
    return compSetup.users
      .filter(u => !memberIds.has(Number(u.id)))
      .map(u => ({
        id: Number(u.id),
        name: u.display_name || u.login || ('Ученик ' + u.id),
        groupId: COMP_NO_CLASS_ID,
        className: COMP_NO_CLASS_NAME,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  }
  const cls = compSetupClassByKey(key);
  if(!cls) return [];
  const groupIds = new Set(cls.groupIds);
  const ids = new Set();
  for(const m of compSetup.memberships){
    if(groupIds.has(String(m.group_id))) ids.add(Number(m.user_id));
  }
  return compSetup.users
    .filter(u => ids.has(Number(u.id)))
    .map(u => ({
      id: Number(u.id),
      name: u.display_name || u.login || ('Ученик ' + u.id),
      groupId: cls.key,
      className: cls.name,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}
function compSetupStudents(){ return compSetupStudentsForGroup(compSetup.groupId); }
/* Список auth-web для добавления участников между заездами: передаём состав
   всего загруженного справочника (класс + ученики), а не только выбранных. */
function compSetupRoster(){
  const nameById = new Map(compSetup.groups.map(g => [String(g.id), g.name]));
  const classOfUser = new Map();
  for(const m of compSetup.memberships){
    const uid = Number(m.user_id);
    if(!uid || classOfUser.has(uid)) continue;
    const gid = String(m.group_id);
    if(!nameById.has(gid)) continue;
    const cls = compMainClassName(nameById.get(gid));
    if(cls) classOfUser.set(uid, cls);
  }
  /* Классы выбранных участников идут первыми, чтобы при ограничении списка
     в него точно попали ученики из соревнования. */
  const preferred = new Set();
  for(const rawId of compSetup.present){
    const uid = Number(rawId);
    preferred.add(classOfUser.get(uid) || COMP_NO_CLASS_ID);
  }
  const seen = new Set();
  const out = [];
  for(const u of compSetup.users){
    const id = Number(u.id);
    if(!id || seen.has(id)) continue;
    const cls = classOfUser.get(id) || '';
    seen.add(id);
    out.push({
      id,
      name: String(u.display_name || u.login || ('Ученик ' + id)).slice(0, 60),
      className: String(cls || COMP_NO_CLASS_NAME).slice(0, 60),
      cls: cls || COMP_NO_CLASS_ID,
    });
  }
  out.sort((a, b) => (preferred.has(a.cls) ? 0 : 1) - (preferred.has(b.cls) ? 0 : 1)
    || a.className.localeCompare(b.className, 'ru', { numeric: true })
    || a.name.localeCompare(b.name, 'ru'));
  return out.slice(0, COMP_ROSTER_MAX).map(({ cls, ...row }) => row);
}
function compSetupParticipantMeta(id){
  const known = compSetup.participantMeta.get(Number(id));
  if(known) return known;
  for(const cls of compSetupClasses()){
    const found = compSetupStudentsForGroup(cls.key).find(s => s.id === Number(id));
    if(found) return { groupId: cls.key, className: cls.name };
  }
  return { groupId: '', className: COMP_NO_CLASS_NAME };
}
function compSetupParticipants(){
  const out = [];
  for(const rawId of compSetup.present){
    const id = Number(rawId);
    const user = compSetupUserById(id);
    if(!user) continue;
    const meta = compSetupParticipantMeta(id);
    out.push({
      id,
      name: user.display_name || user.login || ('Ученик ' + id),
      className: meta.className || COMP_NO_CLASS_NAME,
    });
  }
  out.sort((a, b) => a.className.localeCompare(b.className, 'ru')
    || a.name.localeCompare(b.name, 'ru'));
  return out;
}
function compSetupSetParticipant(id, on, meta){
  id = Number(id);
  if(on){
    compSetup.present.add(id);
    if(meta) compSetup.participantMeta.set(id, meta);
  }else{
    compSetup.present.delete(id);
    compSetup.participantMeta.delete(id);
  }
}
function compSetupSelectedClassNames(){
  const names = new Set();
  for(const p of compSetupParticipants()){
    if(p.className && p.className !== COMP_NO_CLASS_NAME) names.add(p.className);
  }
  return Array.from(names);
}
function compSetupStationList(){
  return Array.from(compSetup.stations)
    .map(normalizeStation)
    .filter(Boolean)
    .filter((id, i, arr) => arr.indexOf(id) === i)
    .sort((a, b) => stationSortKeyApp(a) - stationSortKeyApp(b));
}
function compSetupSelectGroup(groupId){
  compSetup.groupId = String(groupId || '');
  compSetup.notice = '';
  const name = compSetupGroupName();
  if(name && (!compSetup.title || compSetup.title.indexOf('Соревнование · ') === 0)) {
    compSetup.title = 'Соревнование · ' + name;
  }
  renderCompSetup();
}
function compSetupGroupName(){
  if(String(compSetup.groupId) === COMP_NO_CLASS_ID) return COMP_NO_CLASS_NAME;
  const cls = compSetupClassByKey(compSetup.groupId);
  return cls ? cls.name : '';
}
function compSetupAdminUrl(payload){
  let base;
  try{ base = relayHttpUrlFromAddr(compSetup.relay); }catch(_){ base = 'http://' + compSetup.relay + '/?lan'; }
  const u = new URL(base);
  u.searchParams.set('admin', compSetup.key);
  u.searchParams.set('compadmin', '1');
  u.hash = 'comp=' + b64UrlEncode(JSON.stringify(payload));
  return u.toString();
}
/* Ссылка для наблюдателей: тот же ключ, но без создания турнира и без управления. */
function compSetupWatchUrl(){
  let base;
  try{ base = relayHttpUrlFromAddr(compSetup.relay); }catch(_){ base = 'http://' + compSetup.relay + '/?lan'; }
  const u = new URL(base);
  if(compSetup.key) u.searchParams.set('admin', compSetup.key);
  u.searchParams.set('compwatch', '1');
  return u.toString();
}
function compSetupStationUrls(ids){
  let base;
  try{ base = relayHttpUrlFromAddr(compSetup.relay); }catch(_){ base = 'http://' + compSetup.relay + '/?lan'; }
  base = base.replace(/\/?\?lan$/, '');
  const list = Array.isArray(ids) && ids.length ? ids : [];
  return list.map(id => ({ id, url: base + '/?lan&station=' + encodeURIComponent(id) }));
}
function compSetupLinksHtml(ids){
  const urls = compSetupStationUrls(ids);
  if(!urls.length) return '<div class="cp-muted">Компьютеры не выбраны.</div>';
  return urls.map(x => '<div><b>' + escapeHtml(x.id) + '</b> <code>' + escapeHtml(x.url) + '</code></div>').join('');
}
function compSetupInstructions(key, relay){
  const selectedStations = compSetupStationList();
  return '<div class="cp-instructions">' +
    '<h3>Как запустить релей</h3>' +
    '<ol>' +
      '<li>На машине-релее включите <b>Node.js 18+</b> и откройте PowerShell.</li>' +
      '<li>Выполните команды (папка релея на этой машине):' +
        '<pre class="cp-pre" id="cpKeyCmd">cd C:\\websites\\na\\fly-web\\relay\nnpm install\n$env:ADMIN_KEY="' + escapeHtml(key) + '"\nnpm start</pre>' +
        '<span class="cp-muted">Linux/macOS: <code>ADMIN_KEY=' + escapeHtml(key) + ' npm start</code></span>' +
      '</li>' +
      '<li>Разрешите в брандмауэре порт <b>8080</b> (TCP).</li>' +
      '<li>На каждом выбранном компьютере аудитории откройте свою ссылку из списка ниже.</li>' +
      '<li>Вернитесь сюда и нажмите «Создать и открыть доску». Ученикам логин не нужен.</li>' +
    '</ol>' +
    '<p class="cp-muted">Адрес релея: <b>' + escapeHtml(relay || '—') + '</b>. Проверка: <code>http://' +
      escapeHtml((relay || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') || 'IP:8080') + '/healthz</code> → ok.</p>' +
    '<details class="cp-details" open><summary>Ссылки для выбранных компьютеров</summary>' +
      '<div class="cp-links" id="cpStationLinks">' + compSetupLinksHtml(selectedStations) + '</div>' +
      '<p class="cp-hint">Можно один раз открыть на каждом ПК <code>http://' +
        escapeHtml((relay || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') || 'IP:8080') +
        '/station.html</code> и выбрать R109-xx, R110-xx или R114-xx — метка сохранится в браузере.</p>' +
    '</details>' +
    '<details class="cp-details"><summary>Ссылка для наблюдателей (только просмотр)</summary>' +
      '<div class="cp-links"><div><b>Наблюдатель</b> <code>' + escapeHtml(compSetupWatchUrl()) + '</code></div></div>' +
      '<p class="cp-hint">Откройте эту ссылку на компьютерах, с которых нужно смотреть турнир. ' +
        'Управление остаётся на доске организатора; наблюдатели не могут стартовать заезды, менять состав, трассу или компьютеры.</p>' +
    '</details>' +
    '<p class="cp-hint">Логин — централизованный: учитель входит на сайт через портал, ученики не вводят логин и пароль.</p>' +
  '</div>';
}
function compSetupHeatText(selected, stationCount){
  const format = compSetup.format || 'heats';
  if(!stationCount) return 'Выберите хотя бы один компьютер.';
  if(!selected) return 'Отметьте участников.';
  if(format === 'olympic'){
    if(selected < 2) return 'Для олимпийской сетки нужно минимум два участника.';
    if(stationCount < 2) return 'Для олимпийской сетки нужно минимум два компьютера.';
    const rounds = Math.max(1, Math.ceil(Math.log2(selected)));
    const byes = Math.pow(2, rounds) > selected
      ? ' Участники без соперника проходят раунд без гонки.' : '';
    const bronze = selected >= 3 ? ', плюс матч за 3-е место' : '';
    return 'Олимпийская сетка 1×1: в каждом заезде двое, победитель идёт дальше. Раундов: ' + rounds + bronze + '.' + byes;
  }
  const heat = Math.max(1, Math.min(6, stationCount, selected));
  if(format === 'points'){
    const rounds = Math.max(1, Math.min(8, Number(compSetup.rounds) || 3));
    return 'Накопление очков: ' + rounds + ' раунд(ов), в каждом летают все участники. В заезде — до ' + heat + ' чел.';
  }
  if(selected > 1 && stationCount < 2) return 'Для нескольких участников нужно минимум два компьютера.';
  return 'В одном заезде — до ' + heat + ' чел. (компьютеров: ' + stationCount + ', участников: ' + selected + ').';
}
function compSetupBreakdownText(){
  const counts = new Map();
  for(const p of compSetupParticipants()) counts.set(p.className, (counts.get(p.className) || 0) + 1);
  return counts.size
    ? Array.from(counts.entries()).map(([name, n]) => name + ': ' + n).join(' · ')
    : 'Участники не выбраны.';
}
function compSetupSummary(){
  if(!compSetupOpen) return;
  const students = compSetupStudents();
  const selected = students.filter(s => compSetup.present.has(s.id)).length;
  const participants = compSetupParticipants();
  const total = participants.length;
  const stationCount = compSetupStationList().length;
  const part = document.getElementById('cpPartSummary');
  if(part) part.textContent = 'В группе: ' + selected + ' / ' + students.length + ' · всего: ' + total;
  const st = document.getElementById('cpStSummary');
  if(st) st.textContent = 'Компьютеры: ' + stationCount + ' / 6';
  const hint = document.getElementById('cpHeatHint');
  if(hint) hint.textContent = compSetupHeatText(total, stationCount);
  const breakdown = document.getElementById('cpClassBreakdown');
  if(breakdown) breakdown.textContent = compSetupBreakdownText();
  const countEl = document.getElementById('cpCount');
  if(countEl && countEl.value !== String(selected)) countEl.value = String(selected);
}
function compSetupApplyCount(n){
  const groupStudents = compSetupStudents();
  const take = Math.max(0, Math.min(Number(n) || 0, groupStudents.length));
  const keep = new Set(groupStudents.slice(0, take).map(s => s.id));
  for(const s of groupStudents){
    const meta = { groupId: s.groupId, className: s.className };
    if(keep.has(s.id)) compSetupSetParticipant(s.id, true, meta);
    else compSetupSetParticipant(s.id, false);
  }
  document.querySelectorAll('#cpStudents input[data-uid]').forEach(cb => {
    cb.checked = compSetup.present.has(Number(cb.dataset.uid));
  });
  compSetupSummary();
}
function compSetupUpdateStationLinks(){
  const box = document.getElementById('cpStationLinks');
  if(box) box.innerHTML = compSetupLinksHtml(compSetupStationList());
}
function renderCompSetup(){
  compSetupInit();
  if(!compSetupOpen) return;
  netModalEl.classList.add('comp-setup');
  if(!authUser || !authUser.is_admin){
    const msg = authUnavailable
      ? 'Портал входа сейчас недоступен. Проверьте соединение и повторите.'
      : (!authUser
        ? 'Для создания соревнования войдите через портал под аккаунтом администратора.'
        : 'Соревнование доступно только администратору (is_admin). Войдите под другим аккаунтом.');
    netStepsEl.innerHTML = '<p class="net-step">' + escapeHtml(msg) + '</p>' +
      '<p class="net-step">' + (!authUser || authUnavailable
        ? '<a href="' + escapeHtml(authLoginUrl()) + '" rel="noopener">🔑 Войти через портал</a>'
        : '') + '</p>' +
      '<div class="gp-btns net-row">' +
        '<button type="button" id="cpAuthRetry">🔄 Проверить вход</button>' +
        '<button type="button" id="cpBack">← Назад</button>' +
      '</div>';
    const retry = document.getElementById('cpAuthRetry');
    if(retry) retry.addEventListener('click', async ()=>{
      authUnavailable = false;
      authUser = await checkAuth();
      renderAuth();
      if(authUser && authUser.is_admin) compLoadClasses();
      else renderCompSetup();
    });
    const b = document.getElementById('cpBack'); if(b) b.addEventListener('click', ()=>{ compSetupOpen = false; renderNetBody(); });
    return;
  }
  if(compSetup.loading){
    netStepsEl.innerHTML = '<p class="net-step">Загружаю классы из auth-web…</p>' +
      '<div class="gp-btns net-row"><button type="button" id="cpBack">Отмена</button></div>';
    const b = document.getElementById('cpBack'); if(b) b.addEventListener('click', ()=>{ compSetupOpen = false; renderNetBody(); });
    return;
  }
  if(compSetup.error){
    netStepsEl.innerHTML = '<p class="net-step cp-warn">' + escapeHtml(compSetup.error) + '</p>' +
      '<div class="gp-btns net-row"><button type="button" id="cpReload">🔄 Повторить</button>' +
      '<button type="button" id="cpBack">← Назад</button></div>';
    document.getElementById('cpReload').addEventListener('click', compLoadClasses);
    document.getElementById('cpBack').addEventListener('click', ()=>{ compSetupOpen = false; renderNetBody(); });
    return;
  }
  const noClassStudents = compSetupStudentsForGroup(COMP_NO_CLASS_ID);
  const classes = compSetupClasses();
  if(!classes.length && !noClassStudents.length){
    netStepsEl.innerHTML = '<p class="net-step">В auth-web не найдено ни классов, ни пользователей без класса. Проверьте, что вы вошли как администратор.</p>' +
      '<div class="gp-btns net-row"><button type="button" id="cpReload">🔄 Повторить</button>' +
      '<button type="button" id="cpBack">← Назад</button></div>';
    document.getElementById('cpReload').addEventListener('click', compLoadClasses);
    document.getElementById('cpBack').addEventListener('click', ()=>{ compSetupOpen = false; renderNetBody(); });
    return;
  }

  const students = compSetupStudents();
  const selected = students.filter(s => compSetup.present.has(s.id)).length;
  const participants = compSetupParticipants();
  const totalParticipants = participants.length;
  const stationIds = compSetupStationList();
  const groupOptions = classes.map(c =>
    '<option value="' + escapeHtml(c.key) + '"' + (c.key === String(compSetup.groupId) ? ' selected' : '') + '>' +
    escapeHtml(c.name) + (c.count ? ' · ' + c.count + ' чел.' : '') + '</option>').join('') +
    (noClassStudents.length
      ? '<option value="' + COMP_NO_CLASS_ID + '"' + (String(compSetup.groupId) === COMP_NO_CLASS_ID ? ' selected' : '') + '>' +
        escapeHtml(COMP_NO_CLASS_NAME) + ' · ' + noClassStudents.length + ' чел.</option>'
      : '');
  const studentRows = students.length
    ? students.map(s =>
      '<label class="cp-student"><input type="checkbox" data-uid="' + s.id + '"' +
        (compSetup.present.has(s.id) ? ' checked' : '') + '><span>' + escapeHtml(s.name) + '</span></label>').join('')
    : '<p class="cp-muted">В этой группе нет участников.</p>';
  const stationCheckbox = id =>
    '<label class="cp-student"><input type="checkbox" data-station="' + escapeHtml(id) + '"' +
      (compSetup.stations.has(id) ? ' checked' : '') + '><span>' + escapeHtml(id) + '</span></label>';
  let stationRows = STATION_ROOMS.map(room => {
    const ids = STATION_CATALOG.filter(id => id.indexOf('R' + room + '-') === 0);
    return '<div class="cp-room"><div class="cp-room-title">' + stationRoomTitle(room) + '</div>' +
      '<div class="cp-station-grid">' + ids.map(stationCheckbox).join('') + '</div></div>';
  }).join('');
  const customStations = stationIds.filter(id => COMP_STATIONS.indexOf(id) < 0);
  if(customStations.length){
    stationRows += '<div class="cp-room"><div class="cp-room-title">Добавлены вручную</div>' +
      '<div class="cp-station-grid">' + customStations.map(stationCheckbox).join('') + '</div></div>';
  }
  const countOptions = students.length
    ? '<option value="0"' + (selected === 0 ? ' selected' : '') + '>—</option>' +
      students.map((s, i) => '<option value="' + (i + 1) + '"' + (selected === i + 1 ? ' selected' : '') + '>' + (i + 1) + '</option>').join('')
    : '<option value="0" selected>0</option>';
  const heatHint = compSetupHeatText(totalParticipants, stationIds.length);
  const breakdown = compSetupBreakdownText();

  netStepsEl.innerHTML =
    '<div class="cp-setup">' +
      '<div class="cp-setup-head"><div class="cp-kicker">СОРЕВНОВАНИЕ</div>' +
        '<p class="cp-muted">Выберите класс и отметьте участников. Можно переключить класс и добавить участников из нескольких классов. ' +
        'Ученики подгрупп (например, 7 В1 и 7 В2) входят в основной класс (7 В) — отдельных подгрупп в списке нет. ' +
        'Ученики с учётной записью, но без класса, доступны в пункте «Без класса». ' +
        'Формат турнира: заезды с отбором, олимпийская сетка 1×1 или накопление очков за несколько раундов.</p>' +
        '<p class="cp-muted">Выбор участников работает без релея. Для заездов запустите relay по инструкции ниже и нажмите «Создать и открыть доску».</p></div>' +
      (compSetup.notice ? '<div class="cp-note err">' + escapeHtml(compSetup.notice) + '</div>' : '') +
      '<label class="cp-field">Класс или «Без класса»<select id="cpGroup"><option value="">— выберите класс —</option>' + groupOptions + '</select></label>' +
      '<div class="cp-setup-grid">' +
        '<label class="cp-field">Участников из группы<select id="cpCount">' + countOptions + '</select></label>' +
        '<label class="cp-field">Название<input id="cpTitle" class="net-name" maxlength="60" value="' + escapeHtml(compSetup.title) + '"></label>' +
        '<label class="cp-field">Формат<select id="cpFormat">' + compFormatOptionsHtml(compSetup.format) + '</select></label>' +
        '<label class="cp-field">Тип гонки<select id="cpRatedSel">' +
          '<option value="0"' + (compSetup.rated ? '' : ' selected') + '>Тренировка</option>' +
          '<option value="1"' + (compSetup.rated ? ' selected' : '') + '>Рейтинговая</option>' +
        '</select></label>' +
        (compSetup.format === 'points'
          ? '<label class="cp-field">Раундов (все летают в каждом)<select id="cpRounds">' + compRoundsOptionsHtml(compSetup.rounds) + '</select></label>'
          : '') +
        (compSetup.format === 'points'
          ? '<div class="cp-field cp-tracks-field"><span>Трассы (случайный выбор)</span>' +
              '<div class="cp-students cp-track-list" id="cpTrackList">' + compSetupRaceTracksHtml() + '</div>' +
              '<span class="cp-hint">Можно отметить несколько трасс — трасса каждой гонки выбирается случайно. Отмечено: <b id="cpTrackCount">' +
                compSetup.tracks.size + '</b>.</span></div>'
          : '<label class="cp-field">Трасса<select id="cpTrackSel">' + compRaceOptionsHtml({ track: compSetup.track }) + '</select></label>') +
        '<label class="cp-field">Режим полёта<select id="cpMode">' + compModeOptionsHtml(compSetup.mode) + '</select></label>' +
        '<label class="cp-field">БПЛА<select id="cpModel">' + compModelOptionsHtml(compSetup.model) + '</select></label>' +
        '<label class="cp-field">Адрес релея<input id="cpRelayAddr" class="net-name" value="' + escapeHtml(compSetup.relay) + '" placeholder="' + NET_RELAY_DEFAULT + '"></label>' +
        '<label class="cp-field">Ключ ADMIN_KEY<input id="cpAdminKey" class="net-name" value="' + escapeHtml(compSetup.key) + '"></label>' +
      '</div>' +
      '<div class="cp-present-head"><b id="cpPartSummary">В группе: ' + selected + ' / ' + students.length + ' · всего: ' + totalParticipants + '</b>' +
        '<span><button type="button" class="net-mini" id="cpAll">Все из группы</button> ' +
        '<button type="button" class="net-mini" id="cpNone">Никого из группы</button></span></div>' +
      '<div class="cp-students" id="cpStudents">' + studentRows + '</div>' +
      '<p class="cp-hint">Счётчик выбирает первых N в текущей группе; ниже состав можно изменить вручную. Для другой группы выберите её в списке.</p>' +
      '<div class="cp-present-head"><b id="cpClassBreakdown">' + escapeHtml(breakdown) + '</b>' +
        '<span><button type="button" class="net-mini" id="cpClearAll">Сбросить всех</button></span></div>' +
      '<div class="cp-present-head"><b id="cpStSummary">Компьютеры: ' + stationIds.length + ' / 6</b>' +
        '<span><button type="button" class="net-mini" id="cpStNone">Сброс</button></span></div>' +
      '<div class="cp-students cp-stations" id="cpStations">' + stationRows + '</div>' +
      '<p class="cp-hint">Выберите до 6 компьютеров: 109 — 6 ПК, 110 — 7 ПК, 114 — 24 ПК. Метки вида R109-01, R110-07, R114-17.</p>' +
      '<p class="cp-hint" id="cpHeatHint">' + escapeHtml(heatHint) + '</p>' +
      compSetupInstructions(compSetup.key, compSetup.relay) +
      (compSetup.launchUrl ? '<p class="cp-ok">Доска соревнования: <a href="' + escapeHtml(compSetup.launchUrl) + '" target="_blank" rel="noopener">открыть ещё раз</a></p>' : '') +
      '<div class="cp-foot">' +
        '<button type="button" class="cp-primary" id="cpCreate">🏆 Создать и открыть доску</button>' +
        '<button type="button" id="cpReload">🔄 Обновить классы</button>' +
        '<button type="button" id="cpBack">← Назад</button>' +
      '</div>' +
    '</div>';

  document.getElementById('cpBack').addEventListener('click', ()=>{ compSetupOpen = false; renderNetBody(); });
  document.getElementById('cpReload').addEventListener('click', compLoadClasses);
  document.getElementById('cpGroup').addEventListener('change', e => compSetupSelectGroup(e.target.value));
  const fmtEl = document.getElementById('cpFormat');
  if(fmtEl) fmtEl.addEventListener('change', ()=>{
    compSetup.format = COMP_FORMAT_LABELS[fmtEl.value] ? fmtEl.value : 'heats';
    if(compSetup.format === 'points' && !compSetup.tracks.size) compSetup.tracks.add(compSetup.track);
    compSetup.notice = '';
    renderCompSetup();
  });
  const roundsEl = document.getElementById('cpRounds');
  if(roundsEl) roundsEl.addEventListener('change', ()=>{
    compSetup.rounds = Math.max(1, Math.min(8, Number(roundsEl.value) || 3));
    compSetupSummary();
  });
  const modeEl = document.getElementById('cpMode');
  if(modeEl) modeEl.addEventListener('change', ()=>{
    compSetup.mode = modeEl.value === 'acro' ? 'acro' : 'angle';
  });
  const modelEl = document.getElementById('cpModel');
  if(modelEl) modelEl.addEventListener('change', ()=>{
    compSetup.model = compModelIndex(modelEl.value);
  });
  document.getElementById('cpAll').addEventListener('click', ()=>{
    for(const s of compSetupStudents()){
      compSetupSetParticipant(s.id, true, { groupId: s.groupId, className: s.className });
    }
    document.querySelectorAll('#cpStudents input[data-uid]').forEach(cb => { cb.checked = true; });
    compSetupSummary();
  });
  document.getElementById('cpNone').addEventListener('click', ()=>{
    for(const s of compSetupStudents()) compSetupSetParticipant(s.id, false);
    document.querySelectorAll('#cpStudents input[data-uid]').forEach(cb => { cb.checked = false; });
    compSetupSummary();
  });
  document.getElementById('cpClearAll').addEventListener('click', ()=>{
    compSetup.present.clear();
    compSetup.participantMeta.clear();
    document.querySelectorAll('#cpStudents input[data-uid]').forEach(cb => { cb.checked = false; });
    compSetupSummary();
  });
  const countEl = document.getElementById('cpCount');
  if(countEl) countEl.addEventListener('change', ()=> compSetupApplyCount(countEl.value));
  document.getElementById('cpStudents').addEventListener('change', e=>{
    const cb = e.target.closest('input[data-uid]');
    if(!cb) return;
    const id = Number(cb.dataset.uid);
    compSetupSetParticipant(id, cb.checked, { groupId: compSetup.groupId, className: compSetupGroupName() });
    compSetupSummary();
  });
  document.getElementById('cpStNone').addEventListener('click', ()=>{
    compSetup.stations.clear();
    document.querySelectorAll('#cpStations input[data-station]').forEach(cb => { cb.checked = false; });
    compSetupSummary();
    compSetupUpdateStationLinks();
  });
  document.getElementById('cpStations').addEventListener('change', e=>{
    const cb = e.target.closest('input[data-station]');
    if(!cb) return;
    const id = normalizeStation(cb.dataset.station);
    if(!id){ cb.checked = false; return; }
    if(cb.checked && compSetup.stations.size >= 6){
      cb.checked = false;
      compSetup.notice = 'Можно выбрать не более 6 компьютеров.';
      renderCompSetup();
      return;
    }
    if(cb.checked) compSetup.stations.add(id); else compSetup.stations.delete(id);
    compSetupSummary();
    compSetupUpdateStationLinks();
  });
  const titleEl = document.getElementById('cpTitle');
  if(titleEl) titleEl.addEventListener('input', ()=>{ compSetup.title = titleEl.value.slice(0, 60); });
  const trackEl = document.getElementById('cpTrackSel');
  if(trackEl) trackEl.addEventListener('change', ()=>{ compSetup.track = trackEl.value; });
  const trackListEl = document.getElementById('cpTrackList');
  if(trackListEl) trackListEl.addEventListener('change', e=>{
    const cb = e.target.closest('input[data-cp-track]');
    if(!cb) return;
    const id = cb.dataset.cpTrack;
    if(cb.checked) compSetup.tracks.add(id); else compSetup.tracks.delete(id);
    const countEl = document.getElementById('cpTrackCount');
    if(countEl) countEl.textContent = compSetup.tracks.size;
  });
  const relayEl = document.getElementById('cpRelayAddr');
  if(relayEl) relayEl.addEventListener('input', ()=>{
    compSetup.relay = relayEl.value.trim();
    compSetupUpdateStationLinks();
  });
  const ratedEl = document.getElementById('cpRatedSel');
  if(ratedEl) ratedEl.addEventListener('change', ()=>{
    compSetup.rated = ratedEl.value === '1';
    compSetup.notice = '';
  });
  const keyEl = document.getElementById('cpAdminKey');
  if(keyEl) keyEl.addEventListener('input', ()=>{
    compSetup.key = keyEl.value.trim();
    const cmd = document.getElementById('cpKeyCmd');
    if(cmd) cmd.textContent = 'cd C:\\websites\\na\\fly-web\\relay\nnpm install\n$env:ADMIN_KEY="' + compSetup.key + '"\nnpm start';
  });
  document.getElementById('cpCreate').addEventListener('click', compCreateFromSite);
}
async function compLoadClasses(){
  compSetup.loading = true;
  compSetup.error = '';
  compSetupOpen = true;
  renderCompSetup();
  try{
    const opts = { credentials:'include', headers:{ 'Accept':'application/json' } };
    const [gr, us, mb] = await Promise.all([
      fetch(AUTH_BASE + '/api/groups.php', opts),
      fetch(AUTH_BASE + '/api/public_users.php', opts),
      fetch(AUTH_BASE + '/api/user_groups.php', opts),
    ]);
    if(!gr.ok || !us.ok || !mb.ok) throw new Error('auth-web вернул HTTP ' + [gr.status, us.status, mb.status].join('/'));
    const gd = await gr.json(), ud = await us.json(), md = await mb.json();
    compSetup.groups = Array.isArray(gd.groups) ? gd.groups : [];
    compSetup.users = Array.isArray(ud.users) ? ud.users : [];
    compSetup.memberships = Array.isArray(md.memberships) ? md.memberships : [];
    compSetup.loaded = true;
    const first = compSetupClasses()[0];
    const noClassStudents = compSetupStudentsForGroup(COMP_NO_CLASS_ID);
    compSetup.groupId = first ? first.key : (noClassStudents.length ? COMP_NO_CLASS_ID : '');
    // В начале соревнования участники не отмечены — их выбирает учитель вручную.
    if(!compSetup.title){
      if(first) compSetup.title = 'Соревнование · ' + first.name;
      else if(noClassStudents.length) compSetup.title = 'Соревнование · ' + COMP_NO_CLASS_NAME;
    }
  }catch(err){
    compSetup.error = 'Не удалось загрузить классы из auth-web: ' + (err && err.message ? err.message : 'ошибка сети') +
      '. Войдите на портал и повторите.';
  }finally{
    compSetup.loading = false;
    renderCompSetup();
  }
}
function openCompSetup(){
  compSetupOpen = true;
  compSetupInit();
  if(!authUser || !authUser.is_admin){
    renderCompSetup();
    /* Если сессия ещё проверяется — дадим ей завершиться и перерисуем. */
    if(!authUser && !authUnavailable){
      initAuth().then(()=>{
        if(!compSetupOpen) return;
        if(authUser && authUser.is_admin) compLoadClasses();
        else renderCompSetup();
      });
    }
    return;
  }
  if(!compSetup.loaded) compLoadClasses();
  else renderCompSetup();
}
function compCreateFromSite(){
  const students = compSetupParticipants();
  const stations = compSetupStationList();
  if(!students.length){
    compSetup.notice = 'Отметьте хотя бы одного участника.';
    renderCompSetup();
    return;
  }
  if((compSetup.format || 'heats') === 'olympic' && students.length < 2){
    compSetup.notice = 'Для олимпийской сетки нужно минимум два участника.';
    renderCompSetup();
    return;
  }
  if((compSetup.format || 'heats') === 'points' && !compSetup.tracks.size){
    compSetup.notice = 'Отметьте хотя бы одну трассу для накопления очков.';
    renderCompSetup();
    return;
  }
  if(!stations.length){
    compSetup.notice = 'Выберите хотя бы один компьютер для соревнования.';
    renderCompSetup();
    return;
  }
  if(stations.length > 6){
    compSetup.notice = 'Можно выбрать не более 6 компьютеров.';
    renderCompSetup();
    return;
  }
  if(students.length > 1 && stations.length < 2){
    compSetup.notice = 'Для нескольких участников выберите минимум два компьютера.';
    renderCompSetup();
    return;
  }
  if(!compSetup.relay){
    compSetup.notice = 'Укажите адрес релея (IP:порт), например 10.12.114.100:8080.';
    renderCompSetup();
    return;
  }
  if(!compSetup.key){
    compSetup.key = compGenKey();
    try{ localStorage.setItem('fly-comp-admin-key', compSetup.key); }catch(_){}
  }
  compSetup.key = String(compSetup.key).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || compGenKey();
  const classNames = compSetupSelectedClassNames();
  const noClassGroup = String(compSetup.groupId) === COMP_NO_CLASS_ID;
  const groupName = (classNames.length ? classNames.join(' + ') : compSetupGroupName()) || COMP_NO_CLASS_NAME;
  const autoTitle = !compSetup.title || compSetup.title.indexOf('Соревнование · ') === 0;
  const title = (autoTitle ? ('Соревнование · ' + groupName) : compSetup.title).trim().slice(0, 60);
  const classId = noClassGroup
    ? ''
    : (classNames.length > 1
      ? 'mixed'
      : (((compSetupClassByKey(compSetup.groupId) || {}).baseId) || compSetup.groupId || ''));
  const tracks = (compSetup.format || 'heats') === 'points'
    ? compSetupTrackList()
    : [compSetup.track];
  const payload = {
    title,
    classId,
    className: groupName.slice(0, 60),
    track: tracks[0] || compSetup.track,
    tracks: tracks,
    model: compModelId(compSetup.model),
    motor: COMP_STANDARD_EQUIP.motor,
    prop: COMP_STANDARD_EQUIP.prop,
    battery: COMP_STANDARD_EQUIP.battery,
    mode: compSetup.mode === 'acro' ? 'acro' : 'angle',
    format: compSetup.format || 'heats',
    rounds: Math.max(1, Math.min(8, Number(compSetup.rounds) || 3)),
    rated: !!compSetup.rated,
    adminName: (authUser && (authUser.display_name || authUser.login)) || 'Учитель',
    stations: stations,
    students: students.map(s => ({ id: s.id, name: s.name, className: s.className || '' })),
    roster: compSetupRoster(),
  };
  let url = '';
  try{ url = compSetupAdminUrl(payload); }
  catch(_){
    compSetup.notice = 'Некорректный адрес релея. Укажите host:port, например 10.12.114.100:8080.';
    renderCompSetup();
    return;
  }
  compSetup.launchUrl = url;
  try{ localStorage.setItem('fly-comp-admin-key', compSetup.key); }catch(_){}
  try{ localStorage.setItem(LAN_RELAY_KEY, compSetup.relay); }catch(_){}
  const w = window.open(url, '_blank');
  if(w){
    try{ w.opener = null; }catch(_){}
    compSetup.notice = '';
  } else {
    compSetup.notice = 'Браузер заблокировал новую вкладку. Разрешите всплывающие окна и нажмите ссылку «открыть ещё раз» ниже.';
  }
  renderCompSetup();
}

/* ---------- сайтовый турнир: мастер создания ---------- */
function tourSetupTrackList(){
  return Array.from(tourSetup.tracks).filter(id => LEVELS.some(l => l.race && l.raceId === id));
}
function tourSetupTrackOptionsHtml(){
  return LEVELS.filter(l => l.race).map(l =>
    '<label class="cp-student"><input type="checkbox" data-tour-track="' + escapeHtml(l.raceId) + '"' +
      (tourSetup.tracks.has(l.raceId) ? ' checked' : '') + '><span>' + escapeHtml(l.name) + '</span></label>').join('');
}
function tourSetupRoundsOptionsHtml(){
  let out = '';
  for(let n = 1; n <= 8; n++){
    out += '<option value="' + n + '"' + (n === Number(tourSetup.rounds) ? ' selected' : '') + '>' + n + '</option>';
  }
  return out;
}
function openTourSetup(){
  if(NET_RELAY || netRoom.active) return;
  if(netModalEl) netModalEl.classList.remove('comp-setup');
  tourSetupOpen = true;
  tourSetup.notice = '';
  tourSetup.creating = false;
  if(!tourSetup.title){
    const who = authUser && (authUser.display_name || authUser.login);
    tourSetup.title = 'Турнир' + (who ? ' · ' + who : '');
  }
  renderTourSetup();
}
function renderTourSetup(){
  if(!tourSetupOpen) return;
  if(!authUser){
    netStepsEl.innerHTML = '<p class="net-step">Для создания турнира войдите через портал auth-web.</p>' +
      '<div class="gp-btns net-row"><button type="button" id="tourBack">← Назад</button></div>';
    const b = document.getElementById('tourBack');
    if(b) b.addEventListener('click', ()=>{ tourSetupOpen = false; renderNetBody(); });
    return;
  }
  const tracks = tourSetupTrackList();
  netStepsEl.innerHTML =
    '<div class="cp-setup">' +
      '<div class="cp-setup-head"><div class="cp-kicker">ТУРНИР НА САЙТЕ</div>' +
        '<p class="cp-muted">Серия заездов с очками для вошедших участников: до 8 человек, без релея и без станций. ' +
        'Каждый заезд летят все; очки считает сервер. Турнир тренировочный и не влияет на рейтинг.</p></div>' +
      (tourSetup.notice ? '<div class="cp-note err">' + escapeHtml(tourSetup.notice) + '</div>' : '') +
      '<label class="cp-field">Название<input id="tourTitle" class="net-name" maxlength="60" value="' + escapeHtml(tourSetup.title) + '"></label>' +
      '<div class="cp-setup-grid">' +
        '<label class="cp-field">Заездов<select id="tourRounds">' + tourSetupRoundsOptionsHtml() + '</select></label>' +
        '<label class="cp-field">Режим полёта<select id="tourMode">' +
          '<option value="angle"' + (tourSetup.mode === 'angle' ? ' selected' : '') + '>Стабилизация</option>' +
          '<option value="acro"' + (tourSetup.mode === 'acro' ? ' selected' : '') + '>Акро</option>' +
        '</select></label>' +
      '</div>' +
      '<div class="cp-field cp-tracks-field"><span>Трассы (чередуются по заездам)</span>' +
        '<div class="cp-students cp-track-list" id="tourTracks">' + tourSetupTrackOptionsHtml() + '</div>' +
        '<span class="cp-hint">Отмечено трасс: <b id="tourTrackCount">' + tracks.length + '</b>. ' +
          'Если трасс несколько, они идут по кругу; перед заездом организатор может выбрать другую.</span></div>' +
      '<div class="cp-foot">' +
        '<button type="button" class="cp-primary" id="tourCreate"' + (tourSetup.creating ? ' disabled' : '') + '>🏆 Создать турнир</button>' +
        '<button type="button" id="tourBack">← Назад</button>' +
      '</div>' +
    '</div>';
  const titleEl = document.getElementById('tourTitle');
  if(titleEl) titleEl.addEventListener('input', ()=>{ tourSetup.title = titleEl.value.slice(0, 60); });
  const roundsEl = document.getElementById('tourRounds');
  if(roundsEl) roundsEl.addEventListener('change', ()=>{ tourSetup.rounds = Math.max(1, Math.min(8, Number(roundsEl.value) || 3)); });
  const modeEl = document.getElementById('tourMode');
  if(modeEl) modeEl.addEventListener('change', ()=>{ tourSetup.mode = modeEl.value === 'acro' ? 'acro' : 'angle'; });
  const tracksEl = document.getElementById('tourTracks');
  if(tracksEl) tracksEl.addEventListener('change', e=>{
    const cb = e.target.closest('input[data-tour-track]');
    if(!cb) return;
    const id = cb.dataset.tourTrack;
    if(cb.checked) tourSetup.tracks.add(id); else tourSetup.tracks.delete(id);
    const countEl = document.getElementById('tourTrackCount');
    if(countEl) countEl.textContent = tourSetupTrackList().length;
  });
  const back = document.getElementById('tourBack');
  if(back) back.addEventListener('click', ()=>{ tourSetupOpen = false; renderNetBody(); });
  const create = document.getElementById('tourCreate');
  if(create) create.addEventListener('click', netCreateTournament);
}
async function netCreateTournament(){
  if(!netReady() || netRoom.active || tourSetup.creating) return;
  const tracks = tourSetupTrackList();
  if(!tracks.length){
    tourSetup.notice = 'Отметьте хотя бы одну трассу.';
    renderTourSetup();
    return;
  }
  const title = String(tourSetup.title || '').trim().slice(0, 60) || 'Турнир';
  tourSetup.creating = true;
  tourSetup.notice = '';
  renderTourSetup();
  netSetStatus('⟳ Создание турнира…', true);
  try{
    const data = await netApi('create.php', {
      title,
      tournament: {
        rounds: Math.max(1, Math.min(8, Number(tourSetup.rounds) || 3)),
        tracks,
        mode: tourSetup.mode === 'acro' ? 'acro' : 'angle',
      },
    });
    tourSetupOpen = false;
    await enterRoom(data);
  }catch(err){
    tourSetup.creating = false;
    tourSetup.notice = 'Не удалось создать турнир: ' + (err && err.message ? err.message : 'ошибка сети');
    renderTourSetup();
  }
}

function renderNetBody(){
  if(NET_AUTO_COMP) return;   // на релее/ПК соревнования — отдельный экран
  if(!netReady()){
    netStepsEl.innerHTML = '<p class="net-step">Для сетевой игры нужен вход через портал — соперники подбираются среди вошедших. Нажмите «🔑 Войти через портал» в панели или на стартовом экране.</p>' + netRelayHtml();
    netBindRelayLine();
    return;
  }
  if(compSetupOpen){ renderCompSetup(); return; }
  if(tourSetupOpen){ renderTourSetup(); return; }
  netModalEl.classList.remove('comp-setup');
  if(!netRoom.active){ renderLobby(); return; }
  renderRoom();
}

function renderLobby(){
  if(compSetupOpen || tourSetupOpen) return;   // не затираем мастер поллингом лобби
  const canStart = NET_RELAY ? relayReady : true;
  const rows = netRoom.lobbyRooms.map(r=>{
    const pair = !!(r.params && r.params.pair);
    const director = !!(r.params && r.params.director);
    const tour = !!(r.params && r.params.tournament);
    const spectate = pair || director;
    const racers = spectate ? Math.max(0, r.count - 1) : r.count;   // хост — наблюдатель
    const cap = pair ? 2 : (director ? (Number(r.params.racersMax) || 6) : r.max);
    const full = spectate ? (racers >= cap || r.started) : (r.count >= r.max);
    const status = r.started ? 'идёт' : 'ожидание';
    const place = tour
      ? ('Турнир · ' + (Number(r.params.tournament.rounds) || 0) + ' заезд(ов)')
      : ((spectate ? netRaceName(r.params.race) : netMapName(r.map)) +
        ((r.params && r.params.rated) ? ' · рейтинговая' : ''));
    const title = r.title || (pair ? 'Парная гонка' : (director ? 'Гонка с наблюдателем' : (tour ? 'Турнир' : 'Игра')));
    const suffix = pair ? ' · 1×1' : (director ? ' · наблюдатель' : (tour ? ' · турнир' : ''));
    return '<div class="net-room">' +
      '<div class="net-room-main"><b>' + escapeHtml(title) + suffix + '</b>' +
        '<small>' + escapeHtml(r.host_name || '—') + ' · ' + escapeHtml(place) + ' · ' + status + '</small></div>' +
      '<div class="net-room-side"><span>' + racers + '/' + cap + '</span>' +
        '<button type="button" data-join="' + r.id + '"' + ((full || !canStart) ? ' disabled' : '') + '>Войти</button></div>' +
    '</div>';
  }).join('');

  let head = netRelayHtml();
  if(!NET_RELAY){
    head += '<p class="net-step">Гонки с наблюдателем на релее: ученики нажимают «🏁 Парная гонка» ' +
      'или «🎬 Гонка с наблюдателем» — откроется релей и произойдёт вход в открытую комнату.</p>';
  }
  if(NET_RELAY){
    head +=
      '<p class="net-step">Ваше имя: ' +
        '<input id="netName" class="net-name" maxlength="24" value="' + escapeHtml(lanName()) + '"></p>';
    if(NET_AUTO_PAIR || NET_AUTO_DIRECTOR) head += '<p class="net-step">Ищем открытую гонку на релее…</p>';
  }

  netStepsEl.innerHTML = head +
    '<p class="net-step">Название новой игры: ' +
      '<input id="netTitle" class="net-name" maxlength="40" placeholder="по умолчанию"></p>' +
    '<div class="gp-btns net-row">' +
      '<button type="button" id="netCreate"' + (canStart ? '' : ' disabled') + '>➕ Создать игру</button>' +
      '<button type="button" id="netQuick"' + (canStart ? '' : ' disabled') + '>⚡ Быстрая игра</button>' +
      (!NET_RELAY && authUser ? '<button type="button" id="netTournament" class="net-comp"' + (canStart ? '' : ' disabled') + '>🏆 Турнир</button>' : '') +
      (netIsAdminUser() ? '<button type="button" id="netPair" class="net-pair"' + (canStart ? '' : ' disabled') + '>🏁 Парная гонка 1×1</button>' : '') +
      (netIsAdminUser() ? '<button type="button" id="netDirector" class="net-director"' + (canStart ? '' : ' disabled') + '>🎬 Гонка с наблюдателем</button>' : '') +
      (netIsAdminUser() ? '<button type="button" id="netComp" class="net-comp"' + (canStart ? '' : ' disabled') + '>🏆 Соревнование</button>' : '') +
      '<button type="button" id="netRefresh" title="Обновить список">🔄</button>' +
    '</div>' +
    '<p class="net-step">Открытые игры — выберите нужную и нажмите «Войти»:</p>' +
    (netRoom.lobbyRooms.length
      ? '<div class="net-rooms">' + rows + '</div>'
      : '<p class="net-step">Пока нет открытых игр. Создайте первую.</p>');

  const c = document.getElementById('netCreate');  if(c) c.addEventListener('click', netCreate);
  const q = document.getElementById('netQuick');   if(q) q.addEventListener('click', netQuick);
  const tn = document.getElementById('netTournament'); if(tn) tn.addEventListener('click', openTourSetup);
  const pr = document.getElementById('netPair');   if(pr) pr.addEventListener('click', netCreatePair);
  const dr = document.getElementById('netDirector'); if(dr) dr.addEventListener('click', netCreateDirector);
  const cp = document.getElementById('netComp');   if(cp) cp.addEventListener('click', openCompSetup);
  const rf = document.getElementById('netRefresh'); if(rf) rf.addEventListener('click', refreshLobby);
  const nm = document.getElementById('netName');
  if(nm) nm.addEventListener('change', ()=>{
    const v = nm.value.trim().slice(0, 24);
    if(!v) return;
    try{ localStorage.setItem(LAN_NAME_KEY, v); }catch(_){}
    netRoom.selfName = v;
    relayHello(v);
  });
  netBindRelayLine();
  netStepsEl.querySelectorAll('button[data-join]').forEach(b=>
    b.addEventListener('click', ()=> netJoin(Number(b.dataset.join))));
}

function netRatedButtonsHtml(info){
  const rated = !!(info.params && info.params.rated);
  const can = !NET_RELAY && netIsAdminUser() && !info.started;
  const label = rated ? 'рейтинговая' : 'тренировка';
  if(!can){
    return '<p class="net-step">Тип: <b>' + label + '</b>' +
      (NET_RELAY ? ' · на LAN-рееле рейтинг не ведётся' :
        (!netIsAdminUser() ? ' · включает администратор' : ' · зафиксирован после старта')) + '</p>';
  }
  return '<div class="net-maps">' +
    '<button type="button" data-rated="0" class="' + (!rated ? 'sel' : '') + '">🎓 Тренировка</button>' +
    '<button type="button" data-rated="1" class="' + (rated ? 'sel' : '') + '">🏆 Рейтинговая</button>' +
  '</div>';
}
function tournamentTrackName(id){
  const lv = LEVELS.find(l => l.raceId === id);
  return lv ? lv.name : String(id || '—');
}
function tournamentStandingsPanelHtml(state){
  const rows = state && Array.isArray(state.standings) ? state.standings : [];
  if(!rows.length) return '<p class="net-step">Зачёт появится после первого заезда.</p>';
  return '<div class="net-players">' + rows.map((r, i) =>
    '<div class="net-player"><span>' + (i + 1) + '. ' + escapeHtml(r.name || 'Участник') + '</span><em>' +
      Number(r.points || 0) + ' очк.' + (Number(r.wins || 0) ? ' · ' + Number(r.wins) + ' поб.' : '') + '</em></div>').join('') + '</div>';
}
function tournamentPhaseText(state, cfg){
  const phase = state && state.phase || 'prep';
  const round = Number(state && state.round) || 0;
  const total = Math.max(1, Number(cfg && cfg.rounds) || 1);
  if(phase === 'prep') return 'Готов к старту · заездов: ' + total;
  if(phase === 'racing') return 'Заезд ' + round + ' из ' + total + ' · ' + tournamentTrackName(state.track);
  if(phase === 'finished') return 'Турнир завершён';
  return 'Заезд ' + round + ' завершён · ожидание следующего';
}
function tournamentControlsHtml(info, isHost, state){
  const cfg = (info.params && info.params.tournament) || {};
  const phase = (state && state.phase) || 'prep';
  const round = Number(state && state.round) || 0;
  const total = Math.max(1, Number(cfg.rounds) || 1);
  const tracks = Array.isArray(cfg.tracks) && cfg.tracks.length ? cfg.tracks : ['utt1'];
  const peers = [...netRoom.peers.values()];
  const participants = 1 + peers.length;
  const openParticipants = 1 + peers.filter(p => p.open).length;
  let buttons = '';
  if(isHost){
    if(phase === 'prep'){
      buttons = '<button type="button" data-tour="start"' + (openParticipants < 2 || openParticipants < participants ? ' disabled' : '') + '>🚀 Начать турнир</button>';
    } else if(phase === 'racing'){
      buttons = '<button type="button" data-tour="finish">🏁 Завершить заезд</button>';
    } else if(phase === 'between'){
      const nextTrack = tracks[round % tracks.length] || tracks[0];
      buttons =
        '<label class="net-step">Трасса следующего заезда: <select id="tourNextTrack" class="net-name">' +
          tracks.map(id => '<option value="' + escapeHtml(id) + '"' + (id === nextTrack ? ' selected' : '') + '>' +
            escapeHtml(tournamentTrackName(id)) + '</option>').join('') +
        '</select></label>' +
        '<button type="button" data-tour="next">➡ Следующий заезд</button>';
    }
    buttons += ' <button type="button" id="netLeave" class="net-ghost">Выйти</button>';
  } else {
    buttons = '<span class="net-step">' + escapeHtml(tournamentPhaseText(state, cfg)) + '</span>' +
      ' <button type="button" id="netLeave" class="net-ghost">Выйти</button>';
  }
  return '<p class="net-h3">Турнир</p>' +
    '<p class="net-step"><b>' + escapeHtml(tournamentPhaseText(state, cfg)) + '</b>' +
      ' · участников: ' + participants + ' / ' + (Number(info.max) || 8) + '</p>' +
    (phase === 'prep'
      ? '<p class="net-step">Режим: <b>' + (cfg.mode === 'acro' ? 'Акро' : 'Стабилизация') + '</b>, трассы: <b>' +
          escapeHtml(tracks.map(tournamentTrackName).join(', ')) + '</b>. Турнир тренировочный.</p>'
      : '') +
    '<div class="gp-btns net-row">' + buttons + '</div>' +
    '<p class="net-h3">Общий зачёт</p>' + tournamentStandingsPanelHtml(state);
}
function renderRoom(){
  const info = netRoom.info || {};
  const isHost = info.host_user_id === netRoom.selfId;
  const tournament = netIsTournament();
  const tourState = netTournamentState();
  const pair = netIsPair();
  const director = netIsDirector();
  const spectate = pair || director;
  const spectator = isHost && spectate;
  const racerLimit = netRacerLimit();
  const mode = (info.params && info.params.mode) || 'angle';
  const peers = [...netRoom.peers.values()];
  const racerPeers = peers.filter(p => (p.role || 'racer') === 'racer');
  const racerCount = racerPeers.length + (spectator ? 0 : 1);
  const openRacers = racerPeers.filter(p => p.open).length;

  const selfTag = spectator ? 'вы · наблюдатель'
    : (isHost ? 'вы · хост' : (spectate ? 'вы · гонщик' : 'вы'));
  const rows = ['<div class="net-player"><span>' + escapeHtml(netRoom.selfName) + '</span><em>' + selfTag + '</em></div>'];
  for(const p of peers){
    let stateTxt;
    if(p.open) stateTxt = 'соединён';
    else if(p.iceState === 'failed' || p.connState === 'failed') stateTxt = 'ошибка соединения';
    else stateTxt = 'подключение…';
    const tagParts = [];
    if(spectate) tagParts.push((p.role === 'spectator') ? 'наблюдатель' : 'гонщик');
    if(p.userId === info.host_user_id) tagParts.push('хост');
    tagParts.push(stateTxt);
    rows.push('<div class="net-player"><span>' + escapeHtml(p.name) + '</span><em>' +
      tagParts.join(' · ') + '</em></div>');
  }

  let controls;
  if(tournament){
    controls = tournamentControlsHtml(info, isHost, tourState);
  } else if(spectator){
    const raceLevels = LEVELS.filter(l => l.race);
    const curRace = (info.params && info.params.race) || '';
    const raceBtns = raceLevels.map(l =>
      '<button type="button" data-race="' + l.raceId + '" class="' + (l.raceId === curRace ? 'sel' : '') + '"' +
      (info.started ? ' disabled' : '') + '>' + escapeHtml(l.name) + '</button>').join('');
    const modeBtns =
      '<button type="button" data-mode="angle" class="' + (mode === 'angle' ? 'sel' : '') + '">🎯 Стабилизация</button>' +
      '<button type="button" data-mode="acro" class="' + (mode === 'acro' ? 'sel' : '') + '">🌀 Акро</button>';
    const needMore = !info.started && (racerCount < 2 || openRacers < racerCount);
    controls =
      '<p class="net-h3">Трасса</p><div class="net-maps">' + raceBtns + '</div>' +
      '<p class="net-h3">Режим полёта</p><div class="net-maps">' + modeBtns + '</div>' +
      '<p class="net-h3">Тип гонки</p>' + netRatedButtonsHtml(info) +
      '<p class="net-step">Гонщики: ' + racerCount + ' / ' + racerLimit +
        (needMore ? ' — ждём участников' : '') + '</p>' +
      '<div class="gp-btns net-row">' +
        (info.started ? '<button type="button" id="netStart">🔁 Перезапустить гонку</button>'
                      : '<button type="button" id="netStart"' + (needMore ? ' disabled' : '') + '>🚀 Начать гонку</button>') +
        '<button type="button" id="netLeave" class="net-ghost">Выйти</button>' +
      '</div>';
  } else if(spectate){
    controls =
      '<p class="net-step">Трасса: <b>' + escapeHtml(netRaceName(info.params && info.params.race)) +
        '</b>, режим <b>' + (mode === 'angle' ? 'Стабилизация' : 'Акро') + '</b>.' +
        (director ? ' Гонщики: <b>' + racerCount + ' / ' + racerLimit + '</b>.' : '') + '</p>' +
      (info.started ? '<p class="net-step">Гонка идёт — вы гонщик.</p>'
                    : '<p class="net-step">Ожидание старта администратора…</p>') +
      '<div class="gp-btns net-row"><button type="button" id="netLeave" class="net-ghost">Выйти из игры</button></div>';
  } else if(isHost){
    const mapBtns = netRoom.maps.map(m =>
      '<button type="button" data-map="' + m + '" class="' + (m === info.map ? 'sel' : '') + '">' + netMapName(m) + '</button>').join('');
    const modeBtns =
      '<button type="button" data-mode="angle" class="' + (mode === 'angle' ? 'sel' : '') + '">🎯 Стабилизация</button>' +
      '<button type="button" data-mode="acro" class="' + (mode === 'acro' ? 'sel' : '') + '">🌀 Акро</button>';
    const curCount = 1 + netRoom.peers.size;
    const sizeBtns = netRoom.maxOptions.map(n =>
      '<button type="button" data-max="' + n + '" class="' + (n === info.max ? 'sel' : '') + '"' +
      (n < curCount ? ' disabled' : '') + '>' + n + '</button>').join('');
    controls =
      '<p class="net-h3">Локация</p><div class="net-maps">' + mapBtns + '</div>' +
      '<p class="net-h3">Режим полёта</p><div class="net-maps">' + modeBtns + '</div>' +
      '<p class="net-h3">Тип гонки</p>' + netRatedButtonsHtml(info) +
      '<p class="net-h3">Участников (макс.)</p><div class="net-maps">' + sizeBtns + '</div>' +
      '<div class="gp-btns net-row">' +
        (info.started ? '<button type="button" id="netStart">🔁 Перезапустить гонку</button>'
                      : '<button type="button" id="netStart">🚀 Начать игру</button>') +
        '<button type="button" id="netLeave" class="net-ghost">Выйти</button>' +
      '</div>';
  } else {
    controls =
      '<p class="net-step">Локация хоста: <b>' + netMapName(info.map) + '</b>, режим <b>' + (mode === 'angle' ? 'Стабилизация' : 'Акро') + '</b>.</p>' +
      (info.started ? '<p class="net-step">Игра идёт — летайте вместе.</p>'
                    : '<p class="net-step">Ожидание старта хоста…</p>') +
      '<div class="gp-btns net-row"><button type="button" id="netLeave" class="net-ghost">Выйти из игры</button></div>';
  }

  const place = tournament
    ? ('Турнир · ' + tournamentPhaseText(tourState, info.params && info.params.tournament))
    : ((spectate ? netRaceName(info.params && info.params.race) : netMapName(info.map)) +
      ((info.params && info.params.rated) ? ' · рейтинговая' : ' · тренировка'));
  const suffix = pair ? ' · 1×1' : (director ? ' · наблюдатель' : '');
  netStepsEl.innerHTML =
    '<div class="net-player"><span>' + escapeHtml(info.title || 'Игра') + '</span><em>' +
      (info.started ? 'идёт' : 'ожидание') + ' · ' + escapeHtml(place) + suffix + '</em></div>' +
    '<p class="net-step">Участники (' + rows.length + '/' + netRoom.max + '):</p>' +
    '<div class="net-players">' + rows.join('') + '</div>' + controls;

  const st = document.getElementById('netStart');  if(st) st.addEventListener('click', hostStart);
  const lv = document.getElementById('netLeave');  if(lv) lv.addEventListener('click', netLeave);
  netStepsEl.querySelectorAll('button[data-tour]').forEach(b=> b.addEventListener('click', ()=>{
    if(b.dataset.tour === 'start') tournamentHostStart();
    else if(b.dataset.tour === 'finish') tournamentFinalizeHeat(true);
    else if(b.dataset.tour === 'next') tournamentHostNext();
  }));
  netStepsEl.querySelectorAll('button[data-race]').forEach(b=> b.addEventListener('click', ()=> hostSetRace(b.dataset.race)));
  netStepsEl.querySelectorAll('button[data-map]').forEach(b=> b.addEventListener('click', ()=> hostSetMap(b.dataset.map)));
  netStepsEl.querySelectorAll('button[data-mode]').forEach(b=> b.addEventListener('click', ()=> hostSetMode(b.dataset.mode)));
  netStepsEl.querySelectorAll('button[data-rated]').forEach(b=> b.addEventListener('click', ()=> hostControl({ rated: b.dataset.rated === '1' })));
  netStepsEl.querySelectorAll('button[data-max]').forEach(b=> b.addEventListener('click', ()=> hostSetMax(Number(b.dataset.max))));
}

/* ---------- HTTP API ---------- */
const NET_REQ_TIMEOUT_MS = 8000;
async function netApi(path, body){
  /* Без таймаута зависший запрос сигналинга держал netRoom.polling=true
     навсегда: комната выглядела подключённой, но состояние не обновлялось. */
  const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  const timer = ctrl ? setTimeout(()=>{ try{ ctrl.abort(); }catch(_){} }, NET_REQ_TIMEOUT_MS) : null;
  try{
    const res = await fetch(NET_API + '/' + path, {
      method:'POST',
      credentials:'include',
      headers:{ 'Content-Type':'application/json', 'Accept':'application/json' },
      body: JSON.stringify(body || {}),
      signal: ctrl ? ctrl.signal : undefined,
    });
    let data = null;
    try{ data = await res.json(); }catch(_){}
    if(!res.ok){
      const err = new Error((data && data.error) || ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data || {};
  }catch(err){
    if(err && err.name === 'AbortError'){
      const e = new Error('Таймаут запроса к серверу');
      e.timeout = true;
      throw e;
    }
    throw err;
  }finally{
    if(timer) clearTimeout(timer);
  }
}

async function netCreate(){
  if(!netReady() || netRoom.active) return;
  const titleEl = document.getElementById('netTitle');
  const title = titleEl ? titleEl.value.trim().slice(0, 40) : '';
  if(NET_RELAY){ relaySend({ t:'create', title }); netSetStatus('⟳ Создание игры…', true); return; }
  netSetStatus('⟳ Создание игры…', true);
  try{ await enterRoom(await netApi('create.php', { title })); }
  catch(err){ netSetStatus('⚠ ' + err.message, false); }
}
async function netCreatePair(){
  if(!netReady() || netRoom.active || !netIsAdminUser()) return;
  const titleEl = document.getElementById('netTitle');
  const title = (titleEl ? titleEl.value.trim().slice(0, 40) : '') || 'Парная гонка';
  if(NET_RELAY){
    relaySend({ t:'create', title, pair:true });
    netSetStatus('⟳ Создание парной гонки…', true);
    return;
  }
  netSetStatus('⟳ Создание парной гонки…', true);
  try{ await enterRoom(await netApi('create.php', { title, pair:true })); }
  catch(err){ netSetStatus('⚠ ' + err.message, false); }
}
async function netCreateDirector(){
  if(!netReady() || netRoom.active || !netIsAdminUser()) return;
  const titleEl = document.getElementById('netTitle');
  const title = (titleEl ? titleEl.value.trim().slice(0, 40) : '') || 'Гонка с наблюдателем';
  if(NET_RELAY){
    relaySend({ t:'create', title, director:true });
    netSetStatus('⟳ Создание гонки с наблюдателем…', true);
    return;
  }
  netSetStatus('⟳ Создание гонки с наблюдателем…', true);
  try{ await enterRoom(await netApi('create.php', { title, director:true })); }
  catch(err){ netSetStatus('⚠ ' + err.message, false); }
}
async function netQuick(){
  if(!netReady() || netRoom.active) return;
  if(NET_RELAY){ relaySend({ t:'quick' }); netSetStatus('⟳ Поиск игры…', true); return; }
  netSetStatus('⟳ Поиск игры…', true);
  try{ await enterRoom(await netApi('find.php', {})); }
  catch(err){ netSetStatus('⚠ ' + err.message, false); }
}
async function netJoin(roomId){
  if(!netReady() || netRoom.active) return;
  if(NET_RELAY){ relaySend({ t:'join', roomId }); netSetStatus('⟳ Подключение…', true); return; }
  netSetStatus('⟳ Подключение…', true);
  try{ await enterRoom(await netApi('join.php', { room_id: roomId })); }
  catch(err){ netSetStatus('⚠ ' + err.message, false); }
}

async function enterRoom(data){
  stopLobbyPolling();
  soloCountdownCancel();
  netRoom.active = true;
  netRoom.id = Number(data.room && data.room.id) || 0;
  netRoom.selfId = data.self ? Number(data.self.id) : (Number(authUser.id) || 0);
  netRoom.selfSlot = data.self && data.self.slot != null ? Number(data.self.slot) : 0;
  netRoom.selfName = (data.self && data.self.name) || netSelfName();
  netRoom.selfRole = (data.self && data.self.role) || 'racer';
  netRoom.isAdmin = !!data.isAdmin;
  netRoom.max = Number(data.max) || NET_MAX;
  if(Array.isArray(data.maxOptions) && data.maxOptions.length) netRoom.maxOptions = data.maxOptions;
  if(data.maxHard) netRoom.maxHard = Number(data.maxHard) || netRoom.maxHard;
  if(Array.isArray(data.maps) && data.maps.length) netRoom.maps = data.maps;
  netRoom.info = data.room || null;
  netRoom.infoAt = performance.now();
  netRoom.control = {};
  netRoom.appliedMap = '';
  netRoom.appliedMode = '';
  netRoom.startedSeen = false;
  netRoom.rejoinStarted = !!(data.room && data.room.started);
  netRoom.rejoinAt = Date.now();
  await netLoadIce();            // STUN/TURN до создания соединений
  if(!netRoom.active) return;    // пока ждали — могли выйти
  applyParticipants(data.participants || []);
  applyNetGame(true);
  netSyncWaitingEpoch();
  netUpdateSpectator();
  startNetPolling();
  updateNetStatusText();
  renderNetBody();
}

/* ICE-серверы (STUN + TURN с временными креденшелами) с бэкенда. */
async function netLoadIce(){
  try{
    const data = await netApi('ice.php', {});
    if(Array.isArray(data.iceServers) && data.iceServers.length){
      netRoom.iceServers = data.iceServers;
    }
  }catch(_){ /* остаются STUN по умолчанию */ }
}

async function netLeave(){
  stopLobbyPolling();
  rememberRelayRoom(0);
  relayRejoinAttempts = 0;
  relayRejoinPending = false;
  stopNet();
  updateNetStatusText();
  renderNetBody();
  if(!NET_RELAY && authUser && netModalEl.classList.contains('show')) startLobbyPolling();
}
/* Остановка с видимым уведомлением, если парная гонка прервалась. */
function netStopWithNotice(text){
  const wasRace = netRace.active;
  const wasSpectate = netIsSpectate();
  stopNet();
  netSetStatus('○ ' + text, false);
  if(wasRace && wasSpectate){
    showOverlay('<div class="card"><h2>Гонка завершена</h2><p>' + escapeHtml(text) + '</p>' +
      '<div class="btns"><button data-action="close">Продолжить полёт</button>' +
      '<button class="primary" data-action="menu">К уровням</button></div></div>');
  }
}

function stopNet(skipRelayLeave){
  if(netKickTimer){ clearTimeout(netKickTimer); netKickTimer = null; }
  if(netRoom.pollTimer){ clearInterval(netRoom.pollTimer); netRoom.pollTimer = null; }
  if(netRoom.tournamentTimeout){ clearTimeout(netRoom.tournamentTimeout); netRoom.tournamentTimeout = null; }
  if(netRoom.tournamentFinishTimer){ clearTimeout(netRoom.tournamentFinishTimer); netRoom.tournamentFinishTimer = null; }
  const roomId = netRoom.id;
  for(const id of Array.from(netRoom.peers.keys())) removePeer(id);
  netRoom.pending = [];
  netRoom.control = {};
  netRoom.active = false;
  /* Подтверждения и дедупликация SDP живут только в пределах комнаты. */
  netRoom.signalAck = [];
  netRoom.signalSeen = null;
  netRaceStop();
  netRoom.polling = false;
  netRoom.info = null;
  netRoom.selfRole = 'racer';
  netUpdateSpectator();
  if(NET_RELAY){
    if(!skipRelayLeave) relaySend({ t:'leave' });
    return;
  }
  if(roomId){
    // best-effort: уведомить сервер (sendBeacon тоже сработает при уходе со страницы)
    fetch(NET_API + '/leave.php', {
      method:'POST', credentials:'include',
      headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ room_id: roomId }), keepalive:true,
    }).catch(()=>{});
  }
}

/* ---------- поллинг лобби и комнаты ---------- */
function startLobbyPolling(){
  if(netRoom.lobbyTimer) clearInterval(netRoom.lobbyTimer);
  refreshLobby();
  netRoom.lobbyTimer = setInterval(refreshLobby, NET_POLL_MS);
}
function stopLobbyPolling(){
  if(netRoom.lobbyTimer){ clearInterval(netRoom.lobbyTimer); netRoom.lobbyTimer = null; }
}
async function refreshLobby(){
  if(NET_RELAY){ relaySend({ t:'lobby' }); return; }
  if(netRoom.active || !authUser) return;
  try{
    const data = await netApi('rooms.php', {});
    netRoom.lobbyRooms = data.rooms || [];
    if(data.isAdmin != null) netRoom.isAdmin = !!data.isAdmin;
    if(Array.isArray(data.maps) && data.maps.length) netRoom.maps = data.maps;
    if(!netRoom.active && !compSetupOpen) renderLobby();
  }catch(_){}
}

function startNetPolling(){
  if(netRoom.pollTimer) clearInterval(netRoom.pollTimer);
  netPollOnce();
  netRoom.pollTimer = setInterval(netPollOnce, NET_POLL_MS);
}
function netKick(){
  if(!netRoom.active || netKickTimer) return;
  netKickTimer = setTimeout(()=>{ netKickTimer = null; netPollOnce(); }, 150);
}

async function netPollOnce(){
  if(!netRoom.active || netRoom.polling) return;
  const pollRoomId = netRoom.id;
  netRoom.polling = true;
  try{
    const send = netRoom.pending.slice();
    const control = (netRoom.control && Object.keys(netRoom.control).length) ? netRoom.control : null;
    const body = { room_id: netRoom.id, send };
    if(control) body.control = control;
    /* Подтверждаем уже обработанные SDP: сервер удаляет их только по ack. */
    const ack = (netRoom.signalAck || []).slice(0, 64);
    if(ack.length) body.ack = ack;
    const data = await netApi('exchange.php', body);
    /* Пока ждали ответ, игрок мог выйти из комнаты: применять данные к
       остановленной сессии нельзя (иначе восстанавливались пиры и уровень). */
    if(!netRoom.active || netRoom.id !== pollRoomId) return;
    if(ack.length && netRoom.signalAck){
      netRoom.signalAck = netRoom.signalAck.filter(id => ack.indexOf(id) === -1);
    }
    if(send.length) netRoom.pending = netRoom.pending.filter(x => send.indexOf(x) === -1);
    if(control) netRoom.control = {};
    const prevHost = netRoom.info && netRoom.info.host_user_id;
    if(data.room){ netRoom.info = data.room; netRoom.infoAt = performance.now(); }
    if(data.max) netRoom.max = Number(data.max);
    if(data.isAdmin != null) netRoom.isAdmin = !!data.isAdmin;
    if(data.self && data.self.role) netRoom.selfRole = data.self.role;
    if(Array.isArray(data.maxOptions) && data.maxOptions.length) netRoom.maxOptions = data.maxOptions;
    applyParticipants(data.participants || []);
    applyNetGame(false);
    netSyncWaitingEpoch();
    netTournamentHostMaybeChanged(prevHost);
    for(const sig of (data.signals || [])){
      /* Подтверждаем только успешно обработанные: иначе сигнал потеряется
         (сервер удаляет его по ack). */
      const ok = await handleSignal(sig);
      const sid = Number(sig.id) || 0;
      if(ok && sid){
        netRoom.signalAck = netRoom.signalAck || [];
        if(netRoom.signalAck.indexOf(sid) === -1) netRoom.signalAck.push(sid);
      }
    }
    netRoom.pollTimeouts = 0;
    updateNetStatusText();
    renderNetBody();
  }catch(err){
    if(err && err.timeout){
      /* Сервер сигналинга не ответил: поллинг продолжается сам, но игрок
         должен видеть, что связь нестабильна. */
      netRoom.pollTimeouts = (netRoom.pollTimeouts || 0) + 1;
      if(netRoom.pollTimeouts === 3) netSetStatus('⚠ Сервер не отвечает — повторяем подключение…', false);
      return;
    }
    if(err.status === 401)      stopNet(), netSetStatus('⚠ Требуется вход через портал', false);
    else if(err.status === 404) netStopWithNotice(netIsSpectate() ? 'Гонка закрыта' : 'Игра закрыта');
    else if(err.status === 403) netStopWithNotice(netIsSpectate() ? 'Гонка закрыта' : 'Сессия закрыта');
  }finally{
    netRoom.polling = false;
  }
}

/* ---------- управление игрой (хост) ---------- */
/* Единый хост-контроль: mesh — через exchange (control), релей — через WS. */
function hostControl(patch){
  const info = netRoom.info;
  if(!info || info.host_user_id !== netRoom.selfId) return;
  if('map' in patch) info.map = patch.map;
  if('mode' in patch){ info.params = info.params || {}; info.params.mode = patch.mode; }
  if('race' in patch){ info.params = info.params || {}; info.params.race = patch.race; }
  if('rated' in patch){ info.params = info.params || {}; info.params.rated = !!patch.rated; }
  if('tournament' in patch){ info.params = info.params || {}; info.params.tournament = patch.tournament; }
  if('max' in patch){ info.max = patch.max; netRoom.max = patch.max; }
  if('started' in patch){
    info.started = !!patch.started;
    if(info.started && !info.startedAt){
      info.startedAt = Date.now();
      patch.startedAt = info.startedAt;
    }
  }
  if('raceStartedAt' in patch){
    info.raceStartedAt = Date.now();
    info.raceElapsed = 0;
    netRoom.infoAt = performance.now();
    patch.raceStartedAt = info.raceStartedAt;
  }
  if('tournamentPhase' in patch || 'tournamentRound' in patch){
    info.params = info.params || {};
    info.params.tournamentState = info.params.tournamentState || {};
    if(patch.tournamentPhase === 'racing' && !patch.startedAt){
      patch.startedAt = Date.now();
      info.params.startedAt = patch.startedAt;
    }
    if('tournamentPhase' in patch) info.params.tournamentState.phase = patch.tournamentPhase;
    if('tournamentRound' in patch) info.params.tournamentState.round = Number(patch.tournamentRound) || 0;
    if('race' in patch) info.params.tournamentState.track = patch.race;
    info.params.tournamentState.updatedAt = Date.now();
  }
  if(NET_RELAY){
    relaySend(Object.assign({ t:'control' }, patch));
  } else {
    netRoom.control = Object.assign(netRoom.control || {}, patch);
    netKick();
  }
  applyNetGame(true);
  renderNetBody();
}
function hostSetMap(map){ hostControl({ map }); }
function hostSetMode(mode){ hostControl({ mode }); }
function hostSetRace(race){
  if(!netRoom.info || netRoom.info.started) return;
  hostControl({ race });
}
function hostSetMax(max){
  if(max < (1 + netRoom.peers.size)) return; // нельзя меньше числа текущих участников
  hostControl({ max });
}
function hostStart(){
  if(netIsTournament()){
    tournamentHostStart();
    return;
  }
  /* Комната с наблюдателем: старт, когда подключены минимум двое гонщиков
     и все, кто уже в комнате, успели соединиться. */
  if(netIsSpectate() && netRoom.info && !netRoom.info.started){
    const list = [...netRoom.peers.values()].filter(p => (p.role || 'racer') === 'racer');
    const open = list.filter(p => p.open).length;
    if(open < 2 || open < list.length){
      netSetStatus('⚠ Нужно минимум два подключённых гонщика', false);
      return;
    }
  }
  /* повторное «Начать игру» в идущей гонке — общий перезапуск */
  if(netRoom.info && netRoom.info.started){
    netRestartRace();
    return;
  }
  hostControl({ started:true });
}
/* Перезапуск идущей/завершённой сетевой гонки — только хост. */
function netRestartRace(){
  if(netIsComp() || netIsTournament()) return;
  if(!netRoom.active || !netRoom.info || !netRoom.info.started) return;
  if(!netRaceIsHost()) return;
  const startedAt = Date.now();
  if(netRoom.info){
    netRoom.info.startedAt = startedAt;
    netRoom.info.params = netRoom.info.params || {};
    netRoom.info.params.startedAt = startedAt;
  }
  if(NET_RELAY) relaySend({ t:'control', started:true, startedAt });
  else {
    netRoom.control = Object.assign(netRoom.control || {}, { started:true, startedAt });
    netKick();
  }
  netRaceReset(null, netRoomRaceEpoch(netRoom.info));
  netBroadcastOnce({ t:'reset', epoch: netRace.epoch }, 3);
}

/* Страховка от рассинхрона: если игра уже идёт, а локально загружен не тот
   уровень (например, клиент остался на «Взлёт и посадка»), принудительно
   загружаем трассу из params.race / карту из info.map. */
function netEnsureTrack(info){
  if(!info || !info.started) return false;
  const lv = LEVELS[currentLevelIndex] || {};
  const rid = netInfoRaceId(info);
  if(rid){
    if(lv.raceId === rid) return false;
    const li = LEVELS.findIndex(l => l.raceId === rid);
    if(li >= 0 && li !== currentLevelIndex){
      loadLevel(li);
      netPlaceLocalAtSpawn();
      netUpdateSpectator();
      return true;
    }
    return false;
  }
  if(info.map === 'forest' && lv.terrain !== 'forest'){
    const li = LEVELS.findIndex(l => l.terrain === 'forest');
    if(li >= 0 && li !== currentLevelIndex){
      loadLevel(li);
      netPlaceLocalAtSpawn();
      netUpdateSpectator();
      return true;
    }
  }
  return false;
}

/* Применить карту/режим хоста: у хоста — сразу, у гостей — при старте. */
function applyNetGame(force){
  const info = netRoom.info;
  if(!info) return;
  if(netIsComp()){
    /* Турниром управляют сообщения comp; обычный старт/перезапуск не нужен. */
    compEnsureTrack(info);
    netUpdateSpectator();
    return;
  }
  const isHost = info.host_user_id === netRoom.selfId;
  const started = !!info.started;
  if(!(started || (force && isHost))) return;

  let loadedNow = false;
  const raceId = netInfoRaceId(info);
  const gameKey = raceId ? ('race:' + raceId) : ('map:' + (info.map || 'meadow'));
  if(netRoom.appliedMap !== gameKey){
    netRoom.appliedMap = gameKey;
    if(!raceId && info.map !== 'forest'){ cfg.map = info.map; saveCfg(); }   /* 'forest' — только сетевая трасса */
    hideStart();
    const li = netLevelIndex(info);
    loadLevel(li);
    netPlaceLocalAtSpawn();
    loadedNow = true;
  }
  const mode = (info.params && info.params.mode) || 'angle';
  if(netRoom.appliedMode !== mode){
    netRoom.appliedMode = mode;
    setFlightMode(mode);
  }

  /* Как только игра началась — переходим в неё, окно закрываем сами.
     Для трасс на время у хоста перезагружаем уровень, чтобы таймер стартовал
     ровно с началом игры, а не с выбора карты (у гостей уровень только что загружен). */
  if(started && !netRoom.startedSeen){
    netRoom.startedSeen = true;
    if(!loadedNow){ loadLevel(currentLevelIndex); netPlaceLocalAtSpawn(); }   /* чистый старт */
    if(netModalEl.classList.contains('show')) closeNetModal();
    netUpdateSpectator();
    if(netIsTournament()){
      const st = netTournamentState() || {};
      if(st.phase === 'racing'){
        /* room.raceElapsed на сайте учитывает startedAt текущего раунда. */
        const resumed = netRoom.rejoinStarted && netRaceResume(info);
        if(!resumed){
          netRace.active = false;
          netRace.phase = 'idle';
          showOverlay('<div class="card"><h2>Заезд уже идёт</h2>' +
            '<p>Вы переподключились во время текущего заезда. Дождитесь его завершения — ' +
            'следующий раунд запустит организатор.</p></div>');
        }
      } else tournamentApplyState(st);
    } else if(!(netRoom.rejoinStarted && netRaceResume(info))){
      netRaceBegin();
    }
    netRoom.rejoinStarted = false;
  }
  netEnsureTrack(info);
  netUpdateSpectator();
  if(netIsTournament()){
    const st = netTournamentState();
    if(st && st.phase){
      const key = String(st.phase) + ':' + String(st.round || 0);
      if(netRoom.tournamentShownKey !== key) tournamentApplyState(st);
    }
  }
}

/* Поставить местный дрон в персональную точку спавна (не в общий ноль). */
function netPlaceLocalAtSpawn(){
  const s = netSpawn(netRoom.selfSlot);
  const lv = LEVELS[currentLevelIndex] || {};
  state.pos.set(s.x, s.y, s.z);
  state.vel.set(0, 0, 0);
  state.yaw = (lv.start && lv.start.yaw) || 0;
  state.pitch = 0; state.roll = 0;
  state.quat.setFromEuler(_e.set(0, state.yaw, 0, 'YXZ'));
  camera.position.set(s.x, s.y + 3.4, s.z - 9);
  /* Перестановка борта — не пролёт: сбрасываем состояние пересечения ворот,
     иначе телепорт через плоскость мог засчитать ворота. */
  for(const g of levelGates) g._cross = null;
}

/* ============================================================
   СЕТЕВАЯ ГОНКА: общий старт (ready → go → отсчёт), общий прогресс
   и итоговое табло. Сообщения идут тем же каналом, что и состояние
   (DataChannel в mesh, WebSocket в LAN-релее).
   ============================================================ */
const netRace = {
  active: false,
  phase: 'idle',       // idle | waiting | countdown | running | done
  countdown: 0,
  countdownEndsAt: 0,  // абсолютный дедлайн: скрытая вкладка не растягивает старт
  cdSec: 0,            // длительность короткого отсчёта (после выбора камеры)
  camSec: 0,           // длительность окна выбора камеры в начале countdown
  pickRace: false,     // гарантированное окно выбора камеры (только для трасс)
  waitUntil: 0,
  ready: new Set(),    // id участников, подтвердивших готовность (для хоста)
  results: new Map(),  // id -> { name, prog, time, done, failed, fin }
  roster: new Map(),   // id -> { name, role } на старте попытки
  lastSent: 0,
  startedAt: 0,
  epoch: '',
  lastResetEpoch: '',
  retryTimers: [],
  selfFailed: false,
  spectatorResultShown: false,
  reportedKey: '',
  reportTimer: null,
  rev: 0,             // ревизия race-данных: подтверждение обгонов по свежему пакету
};
function netNewRaceEpoch(){
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
function netRoomRaceEpoch(info){
  const startedAt = Number(info && (info.startedAt || (info.params && info.params.startedAt))) || 0;
  const roomId = Number(info && info.id) || 0;
  return startedAt > 0 ? ('room-' + roomId + '-' + startedAt) : '';
}
/* Относительное серверное время не зависит от Date.now() на школьном ПК. */
function netInfoElapsedNow(info, receivedAt){
  if(!info) return 0;
  /* В LAN-рееле есть абсолютный raceStartedAt в часах сервера: в отличие от
     raceElapsed он не «стареет» на время доставки снимка (на сайте поле
     приходит с часов хоста — его не используем). */
  const startedAt = Number(info.raceStartedAt) || 0;
  if(startedAt > 0 && relayClock.ok){
    return Math.max(0, (relayNowMs() - startedAt) / 1000);
  }
  const base = Number(info.raceElapsed) || 0;
  if(!(base > 0) && !(Number(info.startedAt) > 0)) return 0;
  const at = Number(receivedAt) || Number(netRoom.infoAt) || performance.now();
  return elapsedFromServer(base, at, performance.now());
}
function netSyncWaitingEpoch(){
  if(!netRace.active || netRace.phase !== 'waiting') return;
  const epoch = netRoomRaceEpoch(netRoom.info);
  if(epoch) netRace.epoch = epoch;
}
function netClearRaceTimers(){
  for(const id of netRace.retryTimers) clearTimeout(id);
  netRace.retryTimers = [];
}
const countdownEl = document.getElementById('countdown');
const raceBoardEl = document.getElementById('raceBoard');
/* Одиночная гонка на время (level.timeLimit): предстартовый отсчёт
   3-2-1-СТАРТ! до запуска физики и таймера. Сетевой отсчёт живёт отдельно
   в netRace и renderCountdown, но использует тот же #countdown. */
const SOLO_COUNTDOWN_SEC = 3.0;
const SOLO_GO_SEC = 0.6;
const soloCountdown = {
  active: false,
  left: 0,
  goLeft: 0,
  lastN: 0,
  goShown: false,
  visible: false,
};

function netBroadcast(obj){
  if(NET_RELAY){ relaySend(obj); return; }
  const payload = JSON.stringify(obj);
  for(const p of netRoom.peers.values()){
    if(p.open && p.dc && p.dc.readyState === 'open'){ try{ p.dc.send(payload); }catch(_){} }
  }
}
/* go/reset — одноразовые команды, а канал ненадёжный (ordered:false,
   maxRetransmits:1): потерянный 'go' задерживал старт гостя, потерянный
   'reset' оставлял его на экране финиша. Повторяем 3 раза; обработчики
   идемпотентны ('go' действует только в waiting/idle, повтор reset при
   уже сброшенном заезде игнорируется). */
function netBroadcastOnce(obj, times){
  netBroadcast(obj);
  const n = Math.max(1, times || 1);
  for(let i = 1; i < n; i++){
    const id = setTimeout(()=>{
      netRace.retryTimers = netRace.retryTimers.filter((x) => x !== id);
      netBroadcast(obj);
    }, 150 * i);
    netRace.retryTimers.push(id);
  }
}
function netRaceIsHost(){ return !!(netRoom.info && netRoom.selfId === netRoom.info.host_user_id); }
function netRaceTotal(){ return levelGates.length || ((LEVELS[currentLevelIndex] || {}).gates || []).length; }
function netRaceStop(){
  soloCountdownCancel();
  netClearRaceTimers();
  if(netRace.spectatorResultShown && overlayEl && overlayEl.classList.contains('show')) hideOverlay();
  if(netRace.reportTimer){ clearTimeout(netRace.reportTimer); netRace.reportTimer = null; }
  netRace.active = false; netRace.phase = 'idle';
  netRace.epoch = '';
  netRace.lastResetEpoch = '';
  netRace.countdown = 0; netRace.countdownEndsAt = 0;
  netRace.cdSec = 0; netRace.camSec = 0; netRace.pickRace = false;
  netRace.ready.clear(); netRace.results.clear(); netRace.roster.clear();
  netRace.startedAt = 0;
  netRace.spectatorResultShown = false;
  netRace.reportedKey = '';
  if(raceBoardEl) raceBoardEl.classList.remove('show');
  if(countdownEl) countdownEl.classList.remove('show', 'wait', 'pick');
}
/* Возврат в уже идущую сетевую попытку: не начинаем новый нулевой отсчёт,
   а восстанавливаем фазу от серверного startedAt. */
function netRaceResume(info){
  if(!netRoom.active || !info || !info.started) return false;
  soloCountdownCancel();
  /* raceElapsed посчитан сервером; абсолютный startedAt оставляем только
     для совместимости со старым релеем (часы ПК могут быть сдвинуты). */
  let serverElapsed = netInfoElapsedNow(info);
  if(!(serverElapsed > 0)){
    const startedAt = Number(info.startedAt || (info.params && info.params.startedAt)) || 0;
    if(!(startedAt > 0)) return false;
    serverElapsed = Math.max(0, (Date.now() - startedAt) / 1000);
  }
  const raceId = netInfoRaceId(info);
  const prestart = raceId ? 14.2 : 9.2;
  const hasRaceStartedAt = Number(info.raceStartedAt) > 0;
  const countdownLeft = hasRaceStartedAt ? 0 : Math.max(0, prestart - serverElapsed);
  const elapsed = hasRaceStartedAt ? serverElapsed : Math.max(0, serverElapsed - prestart);
  /* Комната после финиша остаётся started=true до явного рестарта хоста.
     Поздний участник не должен «войти в старый заезд» и мгновенно получить
     «Время вышло»: показываем ожидание следующего запуска. */
  const lvInfo = LEVELS[netLevelIndex(info)] || {};
  const limit = Number(lvInfo.timeLimit) || 180;
  if(elapsed > limit + 20){
    netRace.active = false;
    netRace.phase = 'done';
    netRace.startedAt = 0;
    showOverlay('<div class="card"><h2>Заезд завершён</h2>' +
      '<p>Вы подключились после финиша. Дождитесь, пока организатор запустит следующий заезд.</p>' +
      '<div class="btns"><button data-action="close">Продолжить</button></div></div>');
    return true;
  }
  netClearRaceTimers();
  netRace.active = true;
  netRace.results.clear();
  netRace.ready.clear();
  netRace.roster = new Map();
  if(!netSelfIsSpectator()){
    netRace.roster.set(Number(netRoom.selfId), {
      name: netRoom.selfName || 'Я',
      role: 'racer',
    });
  }
  for(const p of netRoom.peers.values()){
    netRace.roster.set(Number(p.userId), { name: p.name || 'Пилот', role: p.role || 'racer' });
  }
  netRace.selfFailed = false;
  netRace.epoch = netRoomRaceEpoch(info) || netNewRaceEpoch();
  netRace.lastResetEpoch = netRace.epoch;
  netRace.reportedKey = '';
  netRace.spectatorResultShown = false;
  if(countdownLeft <= 0.01){
    netRace.phase = 'running';
    netRace.countdown = 0;
    netRace.countdownEndsAt = 0;
    netRace.startedAt = performance.now() - elapsed * 1000;
    if(levelState) levelState.wallElapsed = elapsed;
    if(raceBoardEl) raceBoardEl.classList.add('show');
    if(countdownEl) countdownEl.classList.remove('show', 'wait', 'pick');
  } else {
    netRace.phase = 'countdown';
    netRace.countdown = Math.max(0.6, countdownLeft);
    netRace.countdownEndsAt = performance.now() + netRace.countdown * 1000;
    netRace.cdSec = netRace.countdown;
    netRace.camSec = 0;
    netRace.startedAt = 0;
    renderCountdown();
  }
  netRaceSendState(true);
  if(netRaceIsHost() && !netIsComp()){
    if(netRace.reportTimer) clearTimeout(netRace.reportTimer);
    const limit = (LEVELS[currentLevelIndex] && LEVELS[currentLevelIndex].timeLimit) || 180;
    const elapsedNow = raceElapsedTime();
    netRace.reportTimer = setTimeout(
      () => netTryReportRace(true),
      Math.max(1000, (limit + 15 - elapsedNow) * 1000),
    );
  }
  return true;
}

/* Уровень загружен, все на старте — начинаем общий отсчёт. */
function netRaceBegin(opts){
  if(!netRoom.active || !netRoom.info || !netRoom.info.started || netIsComp()) return;
  soloCountdownCancel();
  netClearRaceTimers();
  if(netRace.reportTimer){ clearTimeout(netRace.reportTimer); netRace.reportTimer = null; }
  netRace.active = true;
  netRace.results.clear(); netRace.ready.clear();
  netRace.roster = new Map();
  if(!netSelfIsSpectator()){
    netRace.roster.set(Number(netRoom.selfId), {
      name: netRoom.selfName || 'Я',
      role: 'racer',
    });
  }
  for(const p of netRoom.peers.values()){
    netRace.roster.set(Number(p.userId), { name: p.name || 'Пилот', role: p.role || 'racer' });
  }
  netRace.selfFailed = false;
  netRace.startedAt = 0;
  netRace.countdown = 0;
  netRace.countdownEndsAt = 0;
  netRace.epoch = (opts && opts.epoch) || netRoomRaceEpoch(netRoom.info) || netNewRaceEpoch();
  netRace.reportedKey = '';
  netRace.spectatorResultShown = false;
  netRace.phase = 'waiting';
  netRace.cdSec = 0;
  netRace.camSec = 0;
  /* Гоночные трассы — гарантированное окно выбора камеры (C) ~10 с.
     Свободный полёт стартует как раньше, по готовности. */
  const raceId = netInfoRaceId(netRoom.info);
  const raceLevel = LEVELS[currentLevelIndex] || {};
  const isRace = !!raceId || !!raceLevel.race;
  netRace.pickRace = isRace;
  const hostWait = isRace ? 10000 : 6000;
  const guestWait = isRace ? 11000 : 9000;
  netRace.waitUntil = performance.now() + (netRaceIsHost() ? hostWait : guestWait);
  netRaceSendState(true);
  netBroadcast({ t:'ready', name: netRoom.selfName, epoch: netRace.epoch });
  netRaceMaybeGo();
}
function netRaceMaybeGo(){
  if(netIsComp() || !netRaceIsHost() || netRace.phase !== 'waiting') return;
  /* Не обрываем окно выбора камеры раньше времени, даже если все готовы. */
  if(netRace.pickRace && performance.now() < netRace.waitUntil) return;
  if(netRace.ready.size >= netRoom.peers.size) netRaceGo();
}
function netRaceGo(){
  if(netIsComp()) return;
  if(netRace.phase === 'countdown' || netRace.phase === 'running') return;
  netRace.phase = 'countdown';
  netRace.countdown = 3.2;
  /* Абсолютный дедлайн в часах релея: у гостей он один и тот же независимо от
     задержки доставки «go». Без синхронизации часов (сайт, WebRTC) — как
     раньше, от момента получения. */
  const startAt = relayClock.ok ? Math.round(relayNowMs() + netRace.countdown * 1000) : 0;
  netRace.countdownEndsAt = startAt > 0
    ? relayDeadlineAt(startAt)
    : performance.now() + netRace.countdown * 1000;
  netRace.cdSec = 3.2;
  netRace.camSec = 0;
  if(netRaceIsHost()) netBroadcastOnce({ t:'go', sec: netRace.countdown, epoch: netRace.epoch, startAt }, 3);
  renderCountdown();
}
/* Полный перезапуск гонки (по кнопке хоста). raceId — трасса следующего
   заезда турнира; без него остаёмся на текущем уровне. */
function netRaceReset(raceId, epoch){
  netClearRaceTimers();
  netRace.results.clear(); netRace.ready.clear();
  netRace.selfFailed = false;
  netRace.startedAt = 0;
  netRace.epoch = epoch || netNewRaceEpoch();
  netRace.spectatorResultShown = false;
  if(overlayEl && overlayEl.classList.contains('show')) hideOverlay();
  let li = currentLevelIndex;
  if(raceId){
    if(netRoom.info && netRoom.info.params) netRoom.info.params.race = raceId;
    const found = LEVELS.findIndex(l => l.raceId === raceId);
    if(found >= 0) li = found;
  }
  loadLevel(li);
  netPlaceLocalAtSpawn();
  netUpdateSpectator();
  netRaceBegin({ epoch: netRace.epoch });
}
/* Управляющие сообщения заезда принимаем только от хоста комнаты: в
   WebRTC-mesh пакет приходит от любого участника (в релее это фильтрует
   сервер), иначе один ученик мог сбросить/запустить гонку всем. */
function netRaceFromHost(fromId){
  const hostId = netRoom.info && netRoom.info.host_user_id;
  return hostId != null && Number(fromId) === Number(hostId);
}
function netRaceHandle(fromId, m){
  if(m.t === 'tournament'){
    if(!netRaceFromHost(fromId)) return;
    tournamentApplyState(m.state);
    return;
  }
  if(netIsComp()){
    if(m.t === 'race' && compIsAdminPage()){
      const fromKey = Number(fromId);
      const sid = Number(m.sid) || 0;
      const sidMap = netRace.compSidMap || (netRace.compSidMap = new Map());
      let prevRow = null;
      if(sid){
        const prevId = sidMap.get(sid);
        if(prevId && prevId !== fromKey){
          prevRow = netRace.results.get(prevId) || null;
          netRace.results.delete(prevId);
        }
        sidMap.set(sid, fromKey);
      }
      const next = {
        name: String(m.name || 'Ученик').slice(0, 60),
        prog: Number(m.prog) || 0,
        time: Number(m.time) || 0,
        done: !!m.done,
        failed: !!m.failed,
        fin: m.fin != null && Number.isFinite(Number(m.fin)) ? Number(m.fin) : null,
        track: String(m.track || ''),
        mode: String(m.mode || ''),
        model: String(m.model || ''),
        motor: String(m.motor || ''),
        prop: String(m.prop || ''),
        battery: String(m.battery || ''),
        sid,
        disconnected: false,
        gt: Array.isArray(m.gt) ? m.gt.slice(0, 1000) : null,
      };
      if(prevRow){
        /* Станция переподключилась (новый clientId, тот же sid): не теряем
           терминальный финиш и уже пройденные ворота (REP-01). */
        if(prevRow.done){
          next.done = true;
          next.failed = false;
          if(prevRow.fin != null) next.fin = Number(prevRow.fin);
          next.time = Math.max(next.time, Number(prevRow.time) || 0);
        }
        next.prog = Math.max(next.prog, Number(prevRow.prog) || 0);
        if(prevRow.name) next.name = prevRow.name;
        if(prevRow.sid && !next.sid) next.sid = prevRow.sid;
        if((!next.gt || !next.gt.length) && Array.isArray(prevRow.gt)) next.gt = prevRow.gt.slice();
      }
      netRace.results.set(fromKey, next);
      netRace.rev = (netRace.rev || 0) + 1;
      updateRaceBoard();
    }
    return;
  }
  if(m.t === 'ready'){
    if(netRaceIsHost()){
      if(m.epoch && netRace.epoch && String(m.epoch) !== netRace.epoch
        && netRace.lastResetEpoch === netRace.epoch) return;
      netRace.ready.add(Number(fromId));
      netRaceMaybeGo();
    }
    return;
  }
  if(m.t === 'go'){
    if(!netRaceFromHost(fromId)) return;
    if(m.epoch && netRace.lastResetEpoch === netRace.epoch
      && String(m.epoch) !== netRace.epoch) return;
    if(netRace.phase === 'waiting' || netRace.phase === 'idle'){
      netRace.active = true;
      if(m.epoch) netRace.epoch = String(m.epoch);
      netRace.phase = 'countdown';
      netRace.countdown = Number(m.sec) || 3.2;
      const startAt = Number(m.startAt) || 0;
      const deadline = startAt > 0 ? relayDeadlineAt(startAt) : 0;
      if(deadline > 0){
        /* Хост присылает дедлайн в часах релея — старт общий для всех. */
        netRace.countdownEndsAt = deadline;
        netRace.countdown = countdownFromDeadline(deadline, performance.now());
      } else {
        netRace.countdownEndsAt = performance.now() + netRace.countdown * 1000;
      }
      netRace.cdSec = netRace.countdown;
      netRace.camSec = 0;
      renderCountdown();
    }
    return;
  }
  if(m.t === 'reset'){
    if(!netRaceFromHost(fromId)) return;
    const epoch = String(m.epoch || '');
    /* Одну и ту же команду reset отправляем трижды для ненадёжного канала. */
    if(epoch && epoch === netRace.lastResetEpoch) return;
    if(epoch) netRace.lastResetEpoch = epoch;
    netRaceReset(m.race, epoch || undefined);
    return;
  }
  if(m.t === 'race'){
    if(m.epoch && netRace.epoch && String(m.epoch) !== netRace.epoch) return;
    netRace.results.set(Number(fromId), {
      name: String(m.name || 'Пилот').slice(0, 24),
      prog: Number(m.prog) || 0,
      time: Number(m.time) || 0,
      done: !!m.done,
      failed: !!m.failed,
      fin: m.fin != null ? Number(m.fin) : null,
      track: String(m.track || ''),
      mode: String(m.mode || ''),
      model: String(m.model || ''),
      motor: String(m.motor || ''),
      prop: String(m.prop || ''),
      battery: String(m.battery || ''),
      gt: Array.isArray(m.gt) ? m.gt.slice(0, 1000) : null,
    });
    netRace.rev = (netRace.rev || 0) + 1;
    updateRaceBoard();
    if(netRace.phase === 'done') renderRaceResult();
    netSpectatorMaybeResult();
    if(netIsTournament()) tournamentCheckAllDone();
    else netTryReportRace(false);
    return;
  }
}
function netRaceSendState(force){
  if(!netRace.active || netSelfIsSpectator()) return;
  if(netIsComp() && !netRoom.compActive) return;
  const now = performance.now();
  if(!force && now - netRace.lastSent < 300) return;
  netRace.lastSent = now;
  const ended = !!(levelState && levelState.done);
  const failed = !!netRace.selfFailed;
  const done = ended && !failed;
  const time = levelState ? raceElapsedTime() : 0;
  const lv = LEVELS[currentLevelIndex] || {};
  const build = droneBuild();
  const rec = {
    name: netRoom.selfName,
    prog: levelState ? levelState.progress : 0,
    time,
    done,
    failed,
    fin: done ? time : null,
    epoch: netRace.epoch,
    track: lv.raceId || '',
    mode: flightMode,
    model: build.model,
    motor: build.motor,
    prop: build.prop,
    battery: build.battery,
  };
  if(levelState && Array.isArray(levelState.gateTimes) && levelState.gateTimes.length){
    rec.gt = levelState.gateTimes.slice(0, 1000);
  }
  netRace.results.set(netRoom.selfId, rec);
  netBroadcast(Object.assign({ t:'race' }, rec));
  updateRaceBoard();
  netTryReportRace(false);
}
/* Общая сортировка: финишировавшие по времени, затем «в гонке»/DNF по прогрессу. */
function netRaceSortRows(){
  const rows = [...netRace.results.entries()].map(([id, r]) => Object.assign({ id }, r));
  rows.sort((a, b) => {
    if(a.done !== b.done) return a.done ? -1 : 1;
    if(a.done) return (a.fin || 0) - (b.fin || 0);
    if(a.failed !== b.failed) return a.failed ? 1 : -1;
    return b.prog - a.prog;
  });
  return rows;
}
function netRaceReportRacers(){
  const out = [];
  const seen = new Set();
  for(const [id, r] of netRace.roster){
    if(!id || (r.role || 'racer') !== 'racer' || seen.has(id)) continue;
    seen.add(id);
    out.push({ id: Number(id), name: r.name || ('Участник ' + id) });
  }
  /* Fallback для очень старой/восстановленной сессии без roster. */
  if(!out.length){
    if(!netSelfIsSpectator()) out.push({ id: Number(netRoom.selfId), name: netRoom.selfName });
    for(const p of netRoom.peers.values()){
      if((p.role || 'racer') === 'racer') out.push({ id: Number(p.userId), name: p.name });
    }
  }
  return out;
}
/* Итоговая таблица рейтинговой/тренировочной гонки — только на сайте,
   от имени хоста. Сервер сам проверяет комнату и пересчитывает места. */
/* Перевзвести таймер принудительного отчёта (DNF по таймауту) для хоста
   обычной сетевой гонки: вызывается на старте заезда и при смене хоста. */
function netRaceArmReportWatchdog(){
  if(netIsComp() || netIsTournament()) return;
  if(!netRace.active || netRace.phase !== 'running') return;
  if(!netRaceIsHost() || !netRoom.info || !netRoom.info.started) return;
  if(!netRace.startedAt) return;
  const lvInfo = LEVELS[currentLevelIndex] || {};
  const limit = Number(lvInfo.timeLimit) || 180;
  const elapsed = Math.max(0, (performance.now() - netRace.startedAt) / 1000);
  if(netRace.reportTimer) clearTimeout(netRace.reportTimer);
  netRace.reportTimer = setTimeout(
    () => netTryReportRace(true),
    Math.max(1000, (limit + 15 - elapsed) * 1000),
  );
}
function netTryReportRace(force){
  if(netIsComp() || netIsTournament()) return;
  if(!netRace.active) return;
  if(!netRaceIsHost() || !netRoom.info || !netRoom.info.started) return;
  const race = (netRoom.info.params && netRoom.info.params.race)
    || ((LEVELS[currentLevelIndex] || {}).raceId) || '';
  if(!race) return;
  if(netRace.phase !== 'running' && netRace.phase !== 'done') return;
  if(!netRace.startedAt) return;
  const key = 'r' + Number(netRoom.info.id) + ':' + String(netRace.epoch || Math.round(netRace.startedAt));
  if(netRace.reportedKey === key) return;
  const racers = netRaceReportRacers();
  if(racers.length < 2) return;
  const rows = [];
  for(const p of racers){
    let r = netRace.results.get(Number(p.id));
    if(!r){
      if(!force) return;   /* ждём остальных до таймаута */
      r = { prog: 0, time: 0, done: false, failed: true, fin: null };
    }
    rows.push({
      user_id: Number(p.id),
      name: p.name || '',
      place: 0,
      fin: r.fin != null ? Number(r.fin) : null,
      time: Number(r.time) || 0,
      prog: Number(r.prog) || 0,
      done: !!r.done,
      failed: !!r.failed,
      track: String(r.track || ''),
      mode: String(r.mode || ''),
      model: String(r.model || ''),
      motor: String(r.motor || ''),
      prop: String(r.prop || ''),
      battery: String(r.battery || ''),
    });
  }
  rows.sort((a, b) => {
    if(a.done !== b.done) return a.done ? -1 : 1;
    if(a.done) return (a.fin || 0) - (b.fin || 0);
    if(a.failed !== b.failed) return a.failed ? 1 : -1;
    return b.prog - a.prog;
  });
  rows.forEach((r, i) => { r.place = i + 1; });
  netRace.reportedKey = key;
  if(NET_RELAY){
    if(!relayReady){ netRace.reportedKey = ''; return; }
    relaySend({ t: 'race_result', race_key: key, track: race, rows });
    return;
  }
  const payload = {
    room_id: Number(netRoom.info.id),
    race_key: key,
    track: String(race),
    rows,
  };
  fetch('/api/results/report.php', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(async (res) => {
    let data = null;
    try{ data = await res.json(); }catch(_){}
    if(!res.ok){
      netRace.reportedKey = '';
      if(data && data.error) reportNotice('Отчёт не принят: ' + data.error);
      return;
    }
    if(data && data.status === 'rated_once'){
      reportNotice('Комната уже засчитана в рейтинге в прошлом заезде — этот заезд не вошёл в рейтинг и историю.');
    } else if(data && data.rated === false){
      reportNotice('Заезд без финиша сохранён как тренировочный.');
    }
  }).catch(() => { netRace.reportedKey = ''; });
}
/* ---------- сайтовый турнир: заезды, очки и общий зачёт ---------- */
function tournamentRoster(){
  const p = netRoom.info && netRoom.info.params;
  const roster = p && Array.isArray(p.roster) ? p.roster : null;
  if(roster && roster.length){
    const out = [];
    const seen = new Set();
    for(const r of roster){
      const id = Number(r && (r.user_id != null ? r.user_id : r.id));
      if(!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, name: String((r && r.name) || 'Участник').slice(0, 60) });
    }
    if(out.length) return out;
  }
  const out = [{ id: Number(netRoom.selfId), name: netRoom.selfName || 'Я' }];
  for(const p of netRoom.peers.values()){
    const id = Number(p.userId);
    if(!id || id === out[0].id) continue;
    out.push({ id, name: String(p.name || 'Пилот').slice(0, 60) });
  }
  return out;
}
function tournamentCurrentRows(force){
  const roster = tournamentRoster();
  const rows = roster.map(p => {
    const r = netRace.results.get(p.id);
    if(!r){
      return { user_id: p.id, name: p.name, place: 0, fin: null, time: 0, prog: 0,
        done: false, failed: !!force, track: '', mode: '',
        model: '', motor: '', prop: '', battery: '' };
    }
    return {
      user_id: p.id,
      name: p.name,
      place: 0,
      fin: r.fin != null ? Number(r.fin) : null,
      time: Number(r.time) || 0,
      prog: Number(r.prog) || 0,
      done: !!r.done,
      failed: !!r.failed || (!!force && !r.done),
      track: String(r.track || ''),
      mode: String(r.mode || ''),
      model: String(r.model || ''),
      motor: String(r.motor || ''),
      prop: String(r.prop || ''),
      battery: String(r.battery || ''),
    };
  });
  rows.sort((a, b) => {
    if(a.done !== b.done) return a.done ? -1 : 1;
    if(a.done) return (a.fin || 0) - (b.fin || 0);
    if(a.failed !== b.failed) return a.failed ? 1 : -1;
    return b.prog - a.prog;
  });
  rows.forEach((r, i) => { r.place = i + 1; });
  return rows;
}
function tournamentArmTimeout(){
  if(netRoom.tournamentTimeout) clearTimeout(netRoom.tournamentTimeout);
  const lv = LEVELS[currentLevelIndex] || {};
  const limit = Number(lv.timeLimit) || 180;
  netRoom.tournamentTimeout = setTimeout(()=>{
    netRoom.tournamentTimeout = null;
    if(netIsTournament() && netRaceIsHost() && (netTournamentState() || {}).phase === 'racing'){
      tournamentFinalizeHeat(true);
    }
  }, (limit + 25) * 1000);
}
function tournamentCheckAllDone(){
  if(!netIsTournament() || !netRaceIsHost() || netRoom.tournamentFinishing) return;
  const state = netTournamentState() || {};
  if(state.phase !== 'racing') return;
  const rows = tournamentCurrentRows(false);
  if(rows.length < 2) return;
  if(rows.every(r => r.done || r.failed)){
    if(netRoom.tournamentFinishTimer) clearTimeout(netRoom.tournamentFinishTimer);
    netRoom.tournamentFinishTimer = setTimeout(()=>{
      netRoom.tournamentFinishTimer = null;
      tournamentFinalizeHeat(false);
    }, 600);
  }
}
function showTournamentWait(failed){
  const state = netTournamentState() || {};
  if(state.phase && state.phase !== 'racing') return;
  const cfg = netTournamentCfg() || {};
  const round = Number(state.round) || 0;
  const total = Math.max(1, Number(cfg.rounds) || 1);
  const host = netRaceIsHost();
  overlayEl.innerHTML = '<div class="card"><h2>' + (failed ? 'Сход' : 'Финиш!') + '</h2>' +
    '<p>' + (failed ? 'Заезд засчитан как сход.' : 'Ждём остальных участников.') +
      ' Заезд ' + round + ' из ' + total + '.</p>' +
    (host ? '<div class="btns"><button class="primary" data-action="tour-finish">Завершить заезд</button>' +
      '<button data-action="tour-leave">Выйти</button></div>' : '<p>Ждём организатора…</p>') +
    '</div>';
  overlayEl.classList.add('show');
  makeCollapsible(overlayEl);
  paused = true;
}
function tournamentLocalFinish(failed){
  netRoom.tournamentSelfDone = true;
  netRace.selfFailed = !!failed;
  if(netRaceIsHost()) tournamentCheckAllDone();
  showTournamentWait(failed);
}
function tournamentHeatRowsHtml(state){
  const round = Number(state && state.round) || 0;
  const heat = state && state.heats && state.heats[String(round)];
  const rows = heat && Array.isArray(heat.rows) ? heat.rows : [];
  if(!rows.length) return '<p class="net-step">Результаты заезда ещё не готовы.</p>';
  return '<div class="results">' + rows.map(r => {
    const status = r.done
      ? ((Number(r.fin != null ? r.fin : r.time) || 0).toFixed(2) + ' с')
      : 'сход';
    return '<div class="res-row' + (Number(r.user_id) === Number(netRoom.selfId) ? ' me' : '') + '">' +
      '<b>' + (Number(r.place) || '—') + '</b> <span>' + escapeHtml(r.name || 'Участник') + '</span>' +
      ' <em>' + status + ' · ' + Number(r.points || 0) + ' очк.</em></div>';
  }).join('') + '</div>';
}
function tournamentStandingsHtml(state){
  const rows = state && Array.isArray(state.standings) ? state.standings : [];
  if(!rows.length) return '<p class="net-step">Зачёт появится после первого заезда.</p>';
  return '<div class="results">' + rows.map((r, i) =>
    '<div class="res-row' + (Number(r.user_id) === Number(netRoom.selfId) ? ' me' : '') + '">' +
      '<b>' + (i + 1) + '</b> <span>' + escapeHtml(r.name || 'Участник') + '</span>' +
      ' <em>' + Number(r.points || 0) + ' очк.' +
      (Number(r.wins || 0) ? ' · ' + Number(r.wins) + ' поб.' : '') + '</em></div>').join('') + '</div>';
}
function showTournamentResult(state){
  if(!state) return;
  const cfg = netTournamentCfg() || {};
  const final = state.phase === 'finished';
  const round = Number(state.round) || 0;
  const total = Math.max(1, Number(cfg.rounds) || 1);
  const host = netRaceIsHost();
  const heat = state.heats && state.heats[String(round)];
  const tracks = Array.isArray(cfg.tracks) && cfg.tracks.length ? cfg.tracks : ['utt1'];
  const nextTrack = tracks[round % tracks.length] || tracks[0];
  overlayEl.innerHTML = '<div class="card"><h2>' + (final ? 'Турнир завершён' : 'Заезд ' + round + ' завершён') + '</h2>' +
    (heat && heat.track ? '<p>' + escapeHtml(tournamentTrackName(heat.track)) + '</p>' : '') +
    '<h3>Результаты заезда</h3>' + tournamentHeatRowsHtml(state) +
    '<h3>Общий зачёт' + (final ? '' : ' · заезд ' + round + ' из ' + total) + '</h3>' +
    tournamentStandingsHtml(state) +
    (host && !final
      ? '<label class="net-step">Трасса следующего заезда: <select id="tourNextTrackResult" class="net-name">' +
          tracks.map(id => '<option value="' + escapeHtml(id) + '"' + (id === nextTrack ? ' selected' : '') + '>' +
            escapeHtml(tournamentTrackName(id)) + '</option>').join('') +
        '</select></label>'
      : '') +
    '<div class="btns">' +
      (host && !final ? '<button class="primary" data-action="tour-next">Следующий заезд</button>' : '') +
      '<button data-action="tour-leave">' + (final ? 'В лобби' : 'Выйти из турнира') + '</button>' +
    '</div>' +
    (!host && !final ? '<p>Следующий заезд запускает организатор.</p>' : '') +
    '</div>';
  overlayEl.classList.add('show');
  makeCollapsible(overlayEl);
  paused = true;
}
function tournamentApplyState(state){
  if(!state || !netIsTournament()) return;
  const prevState = netTournamentState();
  if(prevState && Number(prevState.round || 0) > Number(state.round || 0)) return;
  if(prevState && prevState.phase !== 'racing' && state.phase === 'racing'
    && Number(prevState.round || 0) === Number(state.round || 0)) return;
  if(netRoom.info){
    netRoom.info.params = netRoom.info.params || {};
    netRoom.info.params.tournamentState = state;
  }
  const key = String(state.phase || '') + ':' + String(Number(state.round) || 0);
  if(state.phase === 'racing'){
    if(netRoom.tournamentShownKey !== key){
      const prev = netRoom.tournamentShownKey;
      netRoom.tournamentShownKey = key;
      netRoom.tournamentSelfDone = false;
      if(overlayEl && overlayEl.classList.contains('show')) hideOverlay();
      /* Если сообщение reset потерялось, гость всё равно начнёт новый заезд. */
      if(prev && !netRaceIsHost() && netRoom.startedSeen && !netRace.active) netRaceBegin();
    }
  } else if(state.phase === 'between' || state.phase === 'finished'){
    if(netRoom.tournamentShownKey !== key){
      netRoom.tournamentShownKey = key;
      netRaceStop();
      pilotRecordTournamentHeat(state);
      showTournamentResult(state);
    }
  }
  if(netModalEl && netModalEl.classList.contains('show')) renderNetBody();
}
function tournamentHostStart(){
  if(!netIsTournament() || !netRaceIsHost()) return;
  const state = netTournamentState() || {};
  if(state.phase && state.phase !== 'prep') return;
  const cfg = netTournamentCfg() || {};
  const roster = tournamentRoster();
  const peers = [...netRoom.peers.values()];
  const open = peers.filter(p => p.open).length;
  if(roster.length < 2 || open + 1 < 2 || open < peers.length){
    netSetStatus('⚠ Нужно минимум два подключённых участника', false);
    renderNetBody();
    return;
  }
  const tracks = Array.isArray(cfg.tracks) && cfg.tracks.length ? cfg.tracks : ['utt1'];
  const track = tracks[0] || 'utt1';
  const next = Object.assign({}, state, {
    phase: 'racing', round: 1, track, startedAt: Date.now(), updatedAt: Date.now(),
  });
  if(netRoom.info){
    netRoom.info.params = netRoom.info.params || {};
    netRoom.info.params.tournamentState = next;
  }
  netRoom.tournamentSelfDone = false;
  netRoom.tournamentShownKey = '';
  hostControl({ started: true, race: track, tournamentRound: 1, tournamentPhase: 'racing' });
  netBroadcast({ t: 'tournament', state: next });
  if(!netRace.active) netRaceBegin();
  tournamentArmTimeout();
  renderNetBody();
}
function tournamentHostNext(){
  if(!netIsTournament() || !netRaceIsHost()) return;
  const state = netTournamentState() || {};
  if(state.phase !== 'between') return;
  const cfg = netTournamentCfg() || {};
  const total = Math.max(1, Number(cfg.rounds) || 1);
  const nextRound = (Number(state.round) || 0) + 1;
  if(nextRound > total) return;
  const tracks = Array.isArray(cfg.tracks) && cfg.tracks.length ? cfg.tracks : ['utt1'];
  let track = tracks[(nextRound - 1) % tracks.length] || tracks[0];
  const sel = document.getElementById('tourNextTrackResult') || document.getElementById('tourNextTrack');
  if(sel && sel.value) track = sel.value;
  const next = Object.assign({}, state, {
    phase: 'racing', round: nextRound, track, startedAt: Date.now(), updatedAt: Date.now(),
  });
  if(netRoom.info){
    netRoom.info.params = netRoom.info.params || {};
    netRoom.info.params.tournamentState = next;
  }
  netRoom.tournamentSelfDone = false;
  netRoom.tournamentShownKey = '';
  if(netRoom.tournamentTimeout){ clearTimeout(netRoom.tournamentTimeout); netRoom.tournamentTimeout = null; }
  hideOverlay();
  paused = false;
  hostControl({ race: track, tournamentRound: nextRound, tournamentPhase: 'racing' });
  netBroadcast({ t: 'tournament', state: next });
  netRaceReset(track);
  netBroadcastOnce({ t: 'reset', race: track }, 3);
  tournamentArmTimeout();
  renderNetBody();
}
async function tournamentFinalizeHeat(force){
  if(!netIsTournament() || !netRaceIsHost() || netRoom.tournamentFinishing) return;
  const state = netTournamentState() || {};
  if(state.phase !== 'racing') return;
  const round = Number(state.round) || 0;
  if(!round) return;
  const rows = tournamentCurrentRows(!!force);
  const allDone = rows.length > 1 && rows.every(r => r.done || r.failed);
  if(!force && !allDone) return;
  netRoom.tournamentFinishing = true;
  if(netRoom.tournamentTimeout){ clearTimeout(netRoom.tournamentTimeout); netRoom.tournamentTimeout = null; }
  if(netRoom.tournamentFinishTimer){ clearTimeout(netRoom.tournamentFinishTimer); netRoom.tournamentFinishTimer = null; }
  const cfg = netTournamentCfg() || {};
  const track = state.track || netInfoRaceId(netRoom.info) || (cfg.tracks && cfg.tracks[0]) || 'utt1';
  try{
    const res = await fetch('/api/results/report.php', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        room_id: Number(netRoom.info && netRoom.info.id),
        track,
        tournamentRound: round,
        rows,
      }),
    });
    let data = {};
    try{ data = await res.json(); }catch(_){}
    if(!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
    if(data.tournamentState){
      tournamentApplyState(data.tournamentState);
      netBroadcast({ t: 'tournament', state: data.tournamentState });
    }
  }catch(err){
    netSetStatus('⚠ Не удалось сохранить заезд: ' + (err && err.message ? err.message : 'ошибка сети'), false);
    renderNetBody();
  }finally{
    netRoom.tournamentFinishing = false;
  }
}

function netRaceRowHtml(r, i, total, result){
  const status = r.done ? (r.fin || 0).toFixed(result ? 2 : 1) + ' с'
               : r.failed ? 'сход'
               : r.prog + '/' + total + (result ? ' — в гонке' : '');
  const meCls = (r.id === netRoom.selfId ? ' me' : '') + (r.done ? ' done' : '');
  if(result){
    return '<div class="res-row' + meCls + '"><b>' + (i + 1) + '</b> ' +
      '<span>' + escapeHtml(r.name) + '</span> <em>' + status + '</em></div>';
  }
  return '<div class="rr' + meCls + '">' +
    '<span class="nm">' + (i + 1) + '. ' + escapeHtml(r.name) + '</span>' +
    '<span class="tm">' + status + '</span></div>';
}
function updateRaceBoard(){
  if(!raceBoardEl) return;
  if(!netRace.active || netRace.results.size === 0){ raceBoardEl.classList.remove('show'); return; }
  const total = netRaceTotal();
  const rows = netRaceSortRows();
  const fin = rows.filter(r => r.done).length;
  raceBoardEl.innerHTML = '<div class="ttl">ГОНКА · финиш ' + fin + '/' + rows.length + '</div>' +
    rows.map((r, i) => netRaceRowHtml(r, i, total, false)).join('');
  raceBoardEl.classList.add('show');
}
function renderCameraPick(left){
  if(!countdownEl) return;
  const spectator = netSpectator;
  const cam = CAM_MODES[camMode] || '';
  const title = spectator ? 'Гонщики выбирают камеру — C' : 'Выберите камеру — C';
  const camLine = spectator ? '' :
    '<div class="cd-cam">Сейчас: ' + escapeHtml(cam) + '</div>';
  const sec = left > 0 ? ('Отсчёт через ' + left + ' с') : 'Приготовьтесь…';
  const html = '<div class="cd-box">' +
    '<div class="cd-main">' + title + '</div>' +
    camLine +
    '<div class="cd-sub">' + sec + '</div>' +
    '</div>';
  if(countdownEl._pickHtml !== html){
    countdownEl._pickHtml = html;
    countdownEl.innerHTML = html;
  }
  countdownEl.classList.remove('wait');
  countdownEl.classList.add('show', 'pick');
}
/* Доступность (UX-01a): объявление смены состояния скринридеру (SR-only
   регион #srAnnounce). Не дублируем одинаковый текст. */
let _srAnnounceLast = '';
let _srAnnounceAt = 0;
function srAnnounce(text){
  const msg = String(text || '').trim();
  if(!msg) return;
  const now = performance.now();
  if(msg === _srAnnounceLast && now - _srAnnounceAt < 1500) return;
  _srAnnounceLast = msg;
  _srAnnounceAt = now;
  const el = document.getElementById('srAnnounce');
  if(el) el.textContent = msg;
}
/* Одиночный отсчёт допустим только вне сети/соревнования/повтора. */
function soloCountdownAllowed(){
  return !REPLAY_MODE && !NET_AUTO_COMP && !NET_AUTO_PAIR && !NET_AUTO_DIRECTOR &&
    !netRace.active && !netRoom.active && !netRoom.compActive && !netRoom.compBlocked &&
    !netSpectator;
}
/* Сбросить одиночный отсчёт (перед загрузкой уровня, при входе в сеть и т.п.).
   DOM #countdown чистим только когда сеть не ведёт там свой отсчёт. */
function soloCountdownCancel(){
  soloCountdown.active = false;
  soloCountdown.left = 0;
  soloCountdown.goLeft = 0;
  soloCountdown.lastN = 0;
  soloCountdown.goShown = false;
  soloCountdown.visible = false;
  if(countdownEl && !netRace.active){
    countdownEl.classList.remove('show', 'wait', 'pick');
    countdownEl.textContent = '';
    countdownEl._pickHtml = '';
    countdownEl._srN = null;
  }
}
function armSoloCountdown(lv){
  soloCountdownCancel();
  if(!lv || !(Number(lv.timeLimit) > 0) || !soloCountdownAllowed()) return;
  soloCountdown.active = true;
  soloCountdown.left = SOLO_COUNTDOWN_SEC;
  soloCountdown.goLeft = 0;
  renderSoloCountdown();
}
function renderSoloCountdown(){
  if(!countdownEl || netRace.active) return;
  if(soloCountdown.active){
    const n = Math.max(1, Math.ceil(soloCountdown.left));
    if(!soloCountdown.visible || soloCountdown.lastN !== n){
      countdownEl.classList.remove('wait', 'pick');
      countdownEl._pickHtml = '';
      countdownEl.textContent = String(n);
      countdownEl.classList.add('show');
      const changed = soloCountdown.lastN !== n;
      soloCountdown.visible = true;
      soloCountdown.goShown = false;
      soloCountdown.lastN = n;
      if(changed) srAnnounce('Отсчёт: ' + n);
    }
    return;
  }
  if(soloCountdown.goLeft > 0){
    if(!soloCountdown.goShown){
      countdownEl.classList.remove('wait', 'pick');
      countdownEl._pickHtml = '';
      countdownEl.textContent = 'СТАРТ!';
      countdownEl.classList.add('show');
      soloCountdown.visible = true;
      soloCountdown.goShown = true;
      soloCountdown.lastN = 0;
      srAnnounce('Старт!');
    }
    return;
  }
  if(soloCountdown.visible){
    countdownEl.classList.remove('show', 'wait', 'pick');
    countdownEl.textContent = '';
    countdownEl._pickHtml = '';
    soloCountdown.visible = false;
  }
  soloCountdown.lastN = 0;
  soloCountdown.goShown = false;
}
function renderCountdown(){
  if(!countdownEl) return;
  if(netRace.phase === 'waiting'){
    const left = Math.max(0, Math.ceil((netRace.waitUntil - performance.now()) / 1000));
    renderCameraPick(left);
    return;
  }
  if(netRace.phase === 'countdown'){
    const cd = Math.max(0, Number(netRace.cdSec) || 0);
    if(netRace.camSec > 0 && cd > 0 && netRace.countdown > cd + 0.001){
      renderCameraPick(Math.max(1, Math.ceil(netRace.countdown - cd)));
      return;
    }
    countdownEl.classList.remove('wait', 'pick');
    countdownEl._pickHtml = '';
    const n = Math.ceil(netRace.countdown);
    countdownEl.textContent = n > 0 ? String(n) : 'СТАРТ!';
    countdownEl.classList.add('show');
    if(countdownEl._srN !== n){
      countdownEl._srN = n;
      srAnnounce(n > 0 ? 'Отсчёт: ' + n : 'Старт!');
    }
    return;
  }
  countdownEl.classList.remove('show', 'wait', 'pick');
  countdownEl._pickHtml = '';
  countdownEl._srN = null;
}
/* Уведомление хосту на итоговом табло (например, rated_once — комната уже
   засчитана в рейтинге в прошлом заезде). UX-06. */
let _reportNoticeLast = '';
function reportNotice(text){
  try{
    _reportNoticeLast = String(text || '').trim();
    let el = document.getElementById('reportNote');
    if(!_reportNoticeLast){
      if(el){ el.hidden = true; el.textContent = ''; }
      return;
    }
    if(!el){
      el = document.createElement('div');
      el.id = 'reportNote';
      el.className = 'report-note';
      el.setAttribute('role', 'status');
      (overlayEl.querySelector('.card') || overlayEl).appendChild(el);
    }
    el.textContent = _reportNoticeLast;
    el.hidden = false;
  }catch(_){}
}
/* Итоговое табло гонки (оверлей поверх всего). */
function showRaceResult(){
  netRace.phase = 'done';
  pilotRecordNetRace();
  renderRaceResult();
  overlayEl.classList.add('show');
  makeCollapsible(overlayEl);
  paused = true;
  const topRows = netRaceSortRows();
  const top = topRows[0];
  srAnnounce('Гонка завершена.' + (top
    ? ' Первое место: ' + (top.name || 'пилот') +
      (top.fin != null && Number.isFinite(Number(top.fin)) ? ', ' + Number(top.fin).toFixed(1) + ' секунд.' : '.')
    : ''));
  netTryReportRace(false);
}
function renderRaceResult(){
  const total = netRaceTotal();
  const rows = netRaceSortRows();
  const host = netRaceIsHost();
  const rowsHtml = rows.map((r, i) => netRaceRowHtml(r, i, total, true)).join('');
  /* Табло уже открыто — обновляем только строки. Полная перерисовка на
     каждом пакете (до ~3/с) пересоздавала кнопки, и клик по «Перезапустить»
     терялся, если попадал между pointerdown и pointerup. */
  const rowsEl = document.getElementById('raceResultRows');
  if(rowsEl && overlayEl.classList.contains('show')){
    rowsEl.innerHTML = rowsHtml;
    return;
  }
  overlayEl.innerHTML = '<div class="card"><h2>Результаты гонки</h2>' +
    '<div class="results" id="raceResultRows">' + rowsHtml + '</div>' +
    '<div class="btns">' +
      (host ? '<button class="primary" data-action="restart">🔁 Перезапустить гонку</button>' : '') +
      '<button data-action="close">Продолжить</button>' +
      '<button data-action="menu">К уровням</button></div>' +
    (host ? '' : '<p>Перезапустить гонку может хост.</p>') +
    '</div>';
  if(_reportNoticeLast) reportNotice(_reportNoticeLast);
}
/* Итоги для админа-наблюдателя: показываем, когда оба гонщика финишировали/сошли. */
function netSpectatorMaybeResult(){
  if(netIsComp()) return;
  if(!netSelfIsSpectator() || !netRace.active || netRace.spectatorResultShown) return;
  const racerIds = [...netRace.roster.entries()]
    .filter(([id, p]) => id && (p.role || 'racer') === 'racer')
    .map(([id]) => id);
  if(!racerIds.length) return;
  const allDone = racerIds.every((id) => {
    const r = netRace.results.get(id);
    return !!(r && (r.done || r.failed));
  });
  if(!allDone) return;
  netRace.spectatorResultShown = true;
  showSpectatorResult();
}
function showSpectatorResult(){
  const total = netRaceTotal();
  const rows = netRaceSortRows();
  overlayEl.innerHTML = '<div class="card"><h2>Результаты парной гонки</h2>' +
    '<div class="results">' + rows.map((r, i) => netRaceRowHtml(r, i, total, true)).join('') + '</div>' +
    '<div class="btns">' +
      '<button class="primary" data-action="restart">🔁 Перезапустить гонку</button>' +
      '<button data-action="close">Продолжить просмотр</button>' +
      '<button data-action="leave">Выйти из комнаты</button></div></div>';
  overlayEl.classList.add('show');
  makeCollapsible(overlayEl);
}

/* ---------- участники и пары ---------- */
function applyParticipants(list){
  const seen = new Set();
  for(const part of list){
    const id = Number(part.user_id);
    if(!id || id === netRoom.selfId) continue;
    seen.add(id);
    ensurePeer(id, part.name, part.slot, part.role);
  }
  for(const id of Array.from(netRoom.peers.keys())){
    if(!seen.has(id)) removePeer(id);
  }
}

function ensurePeer(userId, name, slot, role){
  userId = Number(userId);
  let p = netRoom.peers.get(userId);
  if(!p){
    const s = netSpawn(slot != null ? Number(slot) : 0);
    p = {
      userId,
      name: name || 'Пилот',
      slot: slot != null ? Number(slot) : 0,
      role: role || 'racer',
      pc: null, dc: null,
      targetPos: new THREE.Vector3(s.x, s.y, s.z),
      targetQuat: new THREE.Quaternion(),
      obj: null, props: [], label: null,
      open: false,
    };
    netRoom.peers.set(userId, p);
  }
  if(name) p.name = name;
  if(slot != null) p.slot = Number(slot);
  if(role && role !== p.role){
    p.role = role;
    if(p.open) showPeerDrone(p, role === 'racer');
  }
  if(NET_RELAY){
    /* Релей: соединение одно (WebSocket), борт показываем сразу. */
    if(!p.open){ p.open = true; if(p.role === 'racer') showPeerDrone(p, true); }
  } else if(!p.pc){
    createPeerConnection(p);
  }
  return p;
}

function createPeerConnection(p){
  p.pc = new RTCPeerConnection({ iceServers: netRoom.iceServers });
  p.createdAt = Date.now();
  p.iceState = '';
  p.connState = '';
  p.pc.oniceconnectionstatechange = ()=>{
    p.iceState = p.pc ? p.pc.iceConnectionState : '';
    if(!p.open) renderNetBody();
  };
  p.pc.onconnectionstatechange = ()=>{
    p.connState = p.pc ? p.pc.connectionState : '';
    if(!p.open) renderNetBody();
  };
  p.pc.ondatachannel = e => wirePeerChannel(p, e.channel);

  /* Инициатор пары — участник с меньшим user_id: в паре ровно один offer. */
  if(netRoom.selfId && netRoom.selfId < p.userId){
    const dc = p.pc.createDataChannel('fly', { ordered:false, maxRetransmits:1 });
    wirePeerChannel(p, dc);
    (async ()=>{
      try{
        const offer = await p.pc.createOffer();
        await p.pc.setLocalDescription(offer);
        await netIceDone(p.pc);
        netQueueSdp(p.userId, 'offer', p.pc.localDescription.sdp);
      }catch(_){}
    })();
  }
}

function wirePeerChannel(p, dc){
  p.dc = dc;
  dc.addEventListener('open', ()=>{
    p.open = true;
    /* Канал восстановился — счётчик watchdog'а обнуляем, иначе после
       шести «морганий» пара навсегда оставалась мёртвой. */
    p.retries = 0;
    p.failedShown = false;
    try{ dc.send(JSON.stringify({ t:'hello', name: netRoom.selfName })); }catch(_){}
    showPeerDrone(p, true);
    updateNetStatusText();
    renderNetBody();
  });
  dc.addEventListener('close', ()=>{ p.open = false; });
  dc.addEventListener('error', ()=>{ p.open = false; });
  dc.addEventListener('message', ev=>{
    try{
      const m = JSON.parse(ev.data);
      if(m.t === 'hello'){
        if(m.name){ p.name = String(m.name).slice(0, 60); updatePeerLabel(p); renderNetBody(); }
      }else if(m.t === 'st'){
        specNetStApply(p, m);
      }else if(m.t === 'ready' || m.t === 'go' || m.t === 'reset' || m.t === 'race' || m.t === 'tournament'){
        netRaceHandle(p.userId, m);
      }
    }catch(_){}
  });
}

function netQueueSdp(to, type, sdp){
  netRoom.pending = netRoom.pending.filter(x => !(x.to === to && x.type === type));
  netRoom.pending.push({ to, type, sdp });
  netKick();
}

async function handleSignal(sig){
  const from = Number(sig.from_user_id);
  const sid = Number(sig.id) || 0;
  /* Повторная доставка (at-least-once): уже обработанный сигнал игнорируем,
     чтобы не создавать второй ответ на тот же offer. */
  netRoom.signalSeen = netRoom.signalSeen || new Set();
  if(sid && netRoom.signalSeen.has(sid)) return true;
  if(sid){
    netRoom.signalSeen.add(sid);
    if(netRoom.signalSeen.size > 400){
      const oldest = netRoom.signalSeen.values().next().value;
      netRoom.signalSeen.delete(oldest);
    }
  }
  if(!from || from === netRoom.selfId) return true;
  const p = ensurePeer(from);
  if(!p.pc) return false;
  let sdp = sig.sdp, type = sig.type;
  // Совместимость со старым форматом (слал JSON описания целиком как sdp).
  if(typeof sdp === 'string' && sdp.charAt(0) === '{'){
    try{ const d = JSON.parse(sdp); if(d && d.sdp){ sdp = d.sdp; if(d.type) type = d.type; } }catch(_){}
  }
  const desc = { type, sdp };
  try{
    if(sig.type === 'offer'){
      await p.pc.setRemoteDescription(desc);
      const answer = await p.pc.createAnswer();
      await p.pc.setLocalDescription(answer);
      await netIceDone(p.pc);
      netQueueSdp(from, 'answer', p.pc.localDescription.sdp);
    }else if(sig.type === 'answer'){
      if(p.pc.signalingState === 'have-local-offer'){
        await p.pc.setRemoteDescription(desc);
      }
    }
  }catch(_){
    /* Не подтверждаем: сервер выдаст сигнал повторно через 5 с. */
    if(sid) netRoom.signalSeen.delete(sid);
    return false;
  }
  return true;
}

function netIceDone(p){
  if(!p || !p.iceGatheringState) return Promise.resolve(p);
  if(p.iceGatheringState === 'complete') return Promise.resolve(p);
  return new Promise(res=>{
    const onChange = ()=>{
      if(p.iceGatheringState === 'complete'){
        p.removeEventListener('icegatheringstatechange', onChange);
        res(p);
      }
    };
    p.addEventListener('icegatheringstatechange', onChange);
    setTimeout(()=>{ p.removeEventListener('icegatheringstatechange', onChange); res(p); }, 6000);
  });
}

/* ---------- удалённые борта и подписи имён ---------- */
function showPeerDrone(p, on){
  if(on && (p.role || 'racer') !== 'racer'){
    /* Наблюдатель и ожидающие гонщики не летят: их борт не показываем. */
    if(p.obj) showPeerDrone(p, false);
    return;
  }
  if(on && !p.obj){
    const built = makeDroneMeshLow(DRONE_MODELS[0]);
    p.obj = built.group;
    p.props = built.props;
    const s = netSpawn(p.slot);
    p.obj.position.set(s.x, s.y, s.z);
    p.targetPos.set(s.x, s.y, s.z);
    p.targetQuat.set(0, 0, 0, 1);
    scene.add(p.obj);
    updatePeerLabel(p);
  }else if(!on && p.obj){
    if(p.label){ p.obj.remove(p.label); disposeTree(p.label); p.label = null; }
    scene.remove(p.obj);
    disposeTree(p.obj);
    p.obj = null;
    p.props = [];
  }
}

function updatePeerLabel(p){
  if(!p.obj) return;
  if(p.label){ p.obj.remove(p.label); disposeTree(p.label); p.label = null; }
  p.label = makeNameLabel(p.name);
  p.label.position.set(0, 1.7, 0);
  p.obj.add(p.label);
}

function makeNameLabel(name, fullText){
  const raw = name || 'Пилот';
  const text = fullText ? raw : raw.slice(0, 24);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const font = '600 30px system-ui, "Segoe UI", sans-serif';
  ctx.font = font;
  const pad = 18;
  const w = Math.max(64, Math.ceil(ctx.measureText(text).width) + pad * 2);
  const h = 46;
  canvas.width = w; canvas.height = h;
  ctx.font = font;
  ctx.fillStyle = 'rgba(6,12,20,0.74)';
  roundRectPath(ctx, 1, 1, w - 2, h - 2, 11);
  ctx.fill();
  ctx.strokeStyle = 'rgba(159,208,255,0.5)';
  ctx.lineWidth = 2;
  roundRectPath(ctx, 1, 1, w - 2, h - 2, 11);
  ctx.stroke();
  ctx.fillStyle = '#cfe6ff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, w / 2, h / 2 + 1);

  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex, transparent: true, depthTest: false, depthWrite: false,
  }));
  const k = 0.011;
  sprite.scale.set(w * k, h * k, 1);
  sprite.renderOrder = 999;
  return sprite;
}
function roundRectPath(ctx, x, y, w, h, r){
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function removePeer(userId){
  userId = Number(userId);
  const p = netRoom.peers.get(userId);
  if(!p) return;
  showPeerDrone(p, false);
  try{ if(p.dc) p.dc.close(); }catch(_){}
  try{ if(p.pc) p.pc.close(); }catch(_){}
  netRoom.peers.delete(userId);
  netRace.ready.delete(userId);
  if(netIsComp()){
    /* Соревнование: строка ученика НЕ удаляется при обрыве связи — помечается
       «нет связи»; после переподключения станции новый clientId сольётся по
       sid в netRaceHandle, и строка продолжится (REP-01). */
    const prevComp = netRace.results.get(userId);
    if(prevComp){
      prevComp.disconnected = true;
      prevComp.disconnectedAt = Date.now();
    }
  } else if(netRace.active && netRace.roster.has(userId)){
    /* Участник стартового roster не исчезает из итогов: обрыв связи — DNF,
       а не повод пересобрать гонку только из оставшихся. */
    const prev = netRace.results.get(userId) || {};
    netRace.results.set(userId, Object.assign({}, prev, {
      name: (netRace.roster.get(userId) || {}).name || prev.name || 'Пилот',
      done: false,
      failed: true,
      fin: null,
    }));
  } else {
    netRace.results.delete(userId);
  }
  if(netRace.active) updateRaceBoard();
  netSpectatorMaybeResult();
  updateNetStatusText();
}

/* ---------- интерполяция удалённых бортов (каждый кадр, по dt) ----------
   Раньше она шла дискретными тиками 20 Гц (lerp 0.5 каждые 50 мс): чужие борта
   «шагали», а камера наблюдателя (особенно «Лидеры») дёргалась на каждом шаге.
   Экспоненциальное сглаживание по dt не зависит от частоты кадров. */
const NET_PEER_TAU = 0.065;   /* с; ≈ прежний lerp 0.5 за 50 мс */
function netInterpPeers(dt){
  if(!(dt > 0)) return;
  const k = 1 - Math.exp(-dt / NET_PEER_TAU);
  for(const p of netRoom.peers.values()){
    if(!p.obj) continue;
    p.obj.position.lerp(p.targetPos, k);
    p.obj.quaternion.slerp(p.targetQuat, k);
    for(const prop of p.props) prop.rotation.y += prop.userData.dir * 10 * dt;
  }
}

/* ---------- отправка состояния (20 Гц) ---------- */
let specStSeq = 0;
setInterval(()=>{
  netRaceSendState();
  if(netIsComp() && !netRoom.compActive) return;
  if(netSelfIsSpectator()) return;
  specStSeq++;
  const stOptional = {};
  if(specStSeq % 5 === 1){
    stOptional.bat = Math.round(Math.max(0, Math.min(1, batteryCharge)) * 1000) / 1000;
  }
  if(specStSeq % 20 === 1){
    stOptional.lq = {
      loss: 0,
      jit: 0,
      rtt: relayClock.ok ? Math.round(relayClock.rtt) : 0,
    };
  }
  if(NET_RELAY){
    if(!netRoom.active || !relayReady) return;
    const qr = state.quat;
    const v = [Math.round(state.vel.x * 100) / 100, Math.round(state.vel.y * 100) / 100, Math.round(state.vel.z * 100) / 100];
    relaySend(Object.assign({ t:'st', p:[state.pos.x, state.pos.y, state.pos.z], q:[qr.x, qr.y, qr.z, qr.w], ct: Math.round(camTilt * 1000) / 1000, v, s: netStickSnapshot() }, stOptional));
    return;
  }
  if(netRoom.peers.size === 0) return;
  const q = state.quat;
  const payload = JSON.stringify(Object.assign({
    t:'st', p:[state.pos.x, state.pos.y, state.pos.z],
    q:[q.x, q.y, q.z, q.w], ct: Math.round(camTilt * 1000) / 1000,
    v:[Math.round(state.vel.x * 100) / 100, Math.round(state.vel.y * 100) / 100, Math.round(state.vel.z * 100) / 100],
  }, stOptional));
  for(const p of netRoom.peers.values()){
    if(p.open && p.dc && p.dc.readyState === 'open'){
      try{ p.dc.send(payload); }catch(_){}
    }
  }
}, 50);

/* Страховка: если сетевая игра уже идёт, а локально загружен не тот уровень,
   принудительно подхватываем трассу из параметров комнаты (раз в секунду). */
setInterval(()=>{
  if(netRoom.active && netRoom.info && netRoom.info.started) netEnsureTrack(netRoom.info);
}, 1000);

/* Страховка: если у инициатора канал не открылся — пересоздаём связь.
   Раньше после двух попыток пара «умирала» навсегда: в интерфейсе вечное
   «подключение…» без шанса восстановиться. Теперь — до 6 попыток с
   экспоненциальной паузой (7 с, 14 с, 28 с…), после чего показываем ошибку. */
setInterval(netPeerWatchdog, 3000);
function netPeerWatchdog(){
  if(NET_RELAY || !netRoom.active) return;
  const now = Date.now();
  for(const p of netRoom.peers.values()){
    if(p.open || !p.pc) continue;
    if(!(netRoom.selfId && netRoom.selfId < p.userId)) continue; // пересоздаёт инициатор пары
    if(!p.createdAt) continue;
    const retries = p.retries || 0;
    const wait = 7000 * Math.pow(2, Math.min(retries, 3));
    if((now - p.createdAt) <= wait) continue;
    if(retries >= 6){
      if(!p.failedShown){
        p.failedShown = true;
        netSetStatus('⚠ Не удалось установить соединение с участником', false);
      }
      continue;
    }
    p.retries = retries + 1;
    try{ if(p.dc) p.dc.close(); }catch(_){}
    try{ p.pc.close(); }catch(_){}
    p.pc = null;
    p.dc = null;
    createPeerConnection(p);
  }
}

/* ============================================================
   Парная гонка: админ-наблюдатель, сплит-скрин FPV и статистика.
   Два вида строятся по st-пакетам гонщиков (позиция + кватернион).
   ============================================================ */
const specHudEl = document.getElementById('specHud');
let netSpectator = false;
let specHudBuilt = false;
let specLastHud = 0;
const SPEC_FOV = 105;
const specCamL = new THREE.PerspectiveCamera(SPEC_FOV, 1, 0.1, 1200);
const specCamR = new THREE.PerspectiveCamera(SPEC_FOV, 1, 0.1, 1200);
const specCamIdle = new THREE.PerspectiveCamera(62, 1, 0.1, 1200);
const _specV = new THREE.Vector3();
/* Мини-карта лесной трассы для админа-наблюдателя. */
const SPEC_MAP_PX = 220;
let specMapCanvas = null;
let specMapCtx = null;
let specMapData = null;
let specMapLegendKey = '';
let specViewMode = 'leaders';
let specViewKey = '';
let specLeadIds = [];   /* состав группы «Лидеры» с прошлого кадра (гистерезис) */
const SPEC_COLORS = ['#ffe066', '#5cd6ff', '#39d353', '#ff7ab8', '#ff9f43', '#b18cff'];
const specCamOverview = new THREE.PerspectiveCamera(62, 1, 0.1, 2500);
const specCamDirector = new THREE.PerspectiveCamera(105, 1, 0.1, 1200);
const specCamChase = new THREE.PerspectiveCamera(72, 1, 0.1, 1500);
const specCamGate = new THREE.PerspectiveCamera(52, 1, 0.1, 2500);
const specCamPip = new THREE.PerspectiveCamera(SPEC_FOV, 1, 0.1, 1200);
/* Свободная камера оператора и мгновенный повтор последних 10 с (трансляция). */
const specCamFree = new THREE.PerspectiveCamera(70, 1, 0.1, 2500);
const specFreecam = { on: false, yaw: 0, pitch: -0.25, fov: 70 };
const SPEC_INSTANT_MS = 10000;
const SPEC_RING_MS = 20000;
const specInstant = { active: false, fromMs: 0, toMs: 0, startWall: 0, speed: 1, tPlay: 0, snaps: null, savedVis: null, label: '' };
const specRing = new Map();
const specReplayQueue = [];
let specAutoReplayCooldownUntil = 0;
let specFreecamDrag = null;
/* UX-01b: пропуск PiP через кадр на медленных ПК (средний кадр > 34 мс). */
let specPipSkipFlag = false;
let specFrameEma = 0.016;
const _specMapV = new THREE.Vector3();
const _specCamV = new THREE.Vector3();
const _specCamDesired = new THREE.Vector3();
const _specChasePos = new THREE.Vector3();
const _specChaseYawQ = new THREE.Quaternion();
const _specChaseAxisY = new THREE.Vector3(0, 1, 0);
const _specChaseTarget = new THREE.Vector3();
const _specGateTarget = new THREE.Vector3();
const STUDIO_PIP_W = 240;
const STUDIO_PIP_H = 135;
const STUDIO_PIP_RIGHT = 14;
const STUDIO_PIP_BOTTOM = 340;

/* ---------- режим студии: автовыбор вида и события заезда ---------- */
const STUDIO_PREF_KEY = 'pioneer-web-fly-studio';
const STUDIO_LAYOUT_KEY = 'pioneer-web-fly-studio-layout';
const STUDIO_LAYOUTS = ['full', 'compact', 'clean'];
const specStudio = createStudioState();
let specStudioLast = null;      /* последний результат studioStep() */
let specStudioFocus = [];       /* id бортов в текущем плане студии */
let specStudioRaceKey = '';     /* сброс автомата при смене трассы/заезда */
let specStudioHeatKey = '';     /* ключ заезда без phase-зависимых полей: сброс буферов */
let specPhotoShown = false;     /* автослоумо фотофиниша — один раз за заезд */
let specStudioHudKey = '';      /* кэш DOM студийной плашки */
let specRenderedCutKey = '';    /* смена плана — «склейка» без перелёта камеры */
let specTableLast = 0;
let specTableLastHtml = '';
let specStudioLastRowKey = '';

function studioPrefLoad(){
  try{
    const v = localStorage.getItem(STUDIO_PREF_KEY);
    if(v === '0') return false;
    if(v === '1') return true;
  }catch(_){}
  return true;   /* по умолчанию студия включена на страницах наблюдателя/админа */
}
function studioPrefSave(on){
  try{ localStorage.setItem(STUDIO_PREF_KEY, on ? '1' : '0'); }catch(_){}
}
function studioLayoutLoad(){
  try{
    const v = localStorage.getItem(STUDIO_LAYOUT_KEY);
    if(STUDIO_LAYOUTS.indexOf(v) >= 0) return v;
  }catch(_){}
  return 'full';
}
function studioLayoutSave(v){
  try{ localStorage.setItem(STUDIO_LAYOUT_KEY, v); }catch(_){}
}
function studioLayoutLabel(v){
  return v === 'compact' ? 'компактный' : (v === 'clean' ? 'эфир' : 'полный');
}
let specStudioLayout = BROADCAST_MODE ? 'clean' : studioLayoutLoad();

/* ---------- пульт режиссёра: настройки, пресеты камер, шот-лог, задержка ---------- */
const STUDIO_CFG_KEY = 'pioneer-web-fly-studio-cfg';
const DEFAULT_STUDIO_TUNE = {
  aggression: 0.5, minHoldMs: 4000, margin: 0.18, delayMs: 0, cams: [null, null, null],
  preArm: true, urgentCuts: true, timeDuel: true, dramaturgy: true, podium: true,
  programClock: true, desk: true, splitScreen: true,
};
function studioTuneLoad(){
  const out = JSON.parse(JSON.stringify(DEFAULT_STUDIO_TUNE));
  try{
    const raw = JSON.parse(localStorage.getItem(STUDIO_CFG_KEY) || 'null');
    if(raw && typeof raw === 'object'){
      if(Number.isFinite(Number(raw.aggression))) out.aggression = Math.max(0, Math.min(1, Number(raw.aggression)));
      if(Number.isFinite(Number(raw.minHoldMs))) out.minHoldMs = Math.max(1500, Math.min(10000, Number(raw.minHoldMs)));
      if(Number.isFinite(Number(raw.margin))) out.margin = Math.max(0.05, Math.min(0.6, Number(raw.margin)));
      if(Number.isFinite(Number(raw.delayMs))) out.delayMs = Math.max(0, Math.min(8000, Number(raw.delayMs)));
      for(const k of ['preArm','urgentCuts','timeDuel','dramaturgy','podium','programClock','desk','splitScreen']){
        if(k in raw) out[k] = !!raw[k];
      }
      if(Array.isArray(raw.cams)){
        out.cams = [0, 1, 2].map(i => (raw.cams[i] && typeof raw.cams[i] === 'object' && Number.isFinite(Number(raw.cams[i].x))) ? raw.cams[i] : null);
      }
    }
  }catch(_){}
  return out;
}
let specTune = studioTuneLoad();
let specDelayMs = Math.max(0, Math.min(8000, Number(specTune.delayMs) || 0));
let specLastProgramCam = null;
let specProgramNow = 0;
let specProgramCoverage = 0;
let specDelayedRev = 0;
let specDelayedRevKey = '';
/* Стики пилотов на момент программы (live или задержанный эфир): Map id → {lx,ly,rx,ry}|null.
   Заполняется в specStudioTick(); используется плашкой фокуса, PiP и OBS-оверлеем. */
let specProgramSticks = new Map();
const specDesk = {
  on: false, preview: null, previewIdx: 0, gateIdx: 0, queue: [], autoTake: true,
  lastTakeAt: 0, seq: 0, lastPubAt: 0, pubKey: '', top3: null, next: null,
};
const specStudioMetrics = {
  cuts: 0, lastCutAt: 0, holdSumMs: 0, holdCount: 0, boringMs: 0, totalMs: 0,
  pipFrames: 0, frames: 0,
};
let specBdDebug = NET_QS.has('bdDebug');
let specOfficialPilotsById = new Map();
let specOfficialRows = [];
let specBroadcastCh = null;
function studioTuneSave(){
  const cfg = specStudio.cfg || specTune;
  specTune.aggression = cfg.aggression;
  specTune.minHoldMs = cfg.minHoldMs;
  specTune.margin = cfg.margin;
  specTune.delayMs = specDelayMs;
  for(const k of ['preArm','urgentCuts','timeDuel','dramaturgy','podium','programClock','desk','splitScreen']){
    if(k in cfg) specTune[k] = !!cfg[k];
  }
  try{ localStorage.setItem(STUDIO_CFG_KEY, JSON.stringify(specTune)); }catch(_){}
}
function studioTuneApply(){
  studioSetCfg(specStudio, specTune);
  specDelayMs = Math.max(0, Math.min(8000, Number(specTune.delayMs) || 0));
  const sync = (id, v) => { const el = document.getElementById(id); if(el) el.value = String(v); };
  sync('stAggr', specStudio.cfg.aggression);
  sync('stHold', specStudio.cfg.minHoldMs);
  sync('stMargin', specStudio.cfg.margin);
  sync('stDelay', specDelayMs);
  specDesk.on = !!(specTune.desk !== false && specStudioSupported() && specStudio.enabled);
  specStudioHudKey = '';
  specLastHud = 0;
}
/* Шот-лог: история планов эфира (tIn/tOut в мс заезда) для экспорта JSON/CSV. */
const specShotLog = [];
let specShotLogCur = null;
function specShotLogTrack(shot, manual){
  if(specInstant.active) return;
  const key = shot ? [shot.key, shot.reason, manual ? 1 : 0].join('|') : '';
  if(specShotLogCur && specShotLogCur.key === key) return;
  const clockMs = netRace.startedAt ? Math.max(0, programNowMs() - netRace.startedAt) : 0;
  if(specShotLogCur){
    specShotLogCur.tOut = Math.max(specShotLogCur.tIn, Math.round(clockMs));
    const dur = specShotLogCur.tOut - specShotLogCur.tIn;
    specStudioMetrics.cuts++;
    specStudioMetrics.holdSumMs += dur;
    specStudioMetrics.holdCount++;
    if(dur > 12000 || (specShotLogCur.kind === 'fpv' && specShotLogCur.reason === 'leader' && dur > 8000)){
      specStudioMetrics.boringMs += dur;
    }
  }
  specShotLogCur = {
    key, tIn: Math.round(clockMs), tOut: Math.round(clockMs),
    kind: shot ? String(shot.kind || '') : '',
    reason: shot ? String(shot.reason || '') : '',
    label: shot ? String(shot.label || '') : '',
    manual: !!manual,
  };
  specShotLog.push(specShotLogCur);
  if(specShotLog.length > 600) specShotLog.splice(0, specShotLog.length - 600);
}
function specShotLogReset(){ specShotLog.length = 0; specShotLogCur = null; }
function specDownloadText(name, mime, text){
  try{
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => { try{ URL.revokeObjectURL(url); }catch(_){} }, 3000);
  }catch(_){}
}
function specStudioProtocolPayload(){
  if(specShotLogCur) specShotLogCur.tOut = Math.max(specShotLogCur.tIn, specShotLogCur.tOut);
  const comp = netRoom.comp || null;
  const heat = comp ? (comp.activeHeat || comp.currentHeat || null) : null;
  const totalMs = specStudioMetrics.totalMs || Math.max(0, programNowMs() - (netRace.startedAt || programNowMs()));
  const cutsPerMin = totalMs > 1000 ? Math.round((specStudioMetrics.cuts / (totalMs / 60000)) * 10) / 10 : 0;
  const avgHoldMs = specStudioMetrics.holdCount
    ? Math.round(specStudioMetrics.holdSumMs / specStudioMetrics.holdCount) : 0;
  return {
    v: 2,
    exportedAt: new Date().toISOString(),
    title: (comp && comp.title) || (netRoom.info && netRoom.info.title) || 'Сетевая гонка',
    track: (heat && heat.track) || (comp && comp.track)
      || (netRoom.info && netRoom.info.params && netRoom.info.params.race) || '',
    comp: comp ? {
      id: comp.id, title: comp.title,
      heat: heat ? { id: heat.id, label: heat.label, track: heat.track, gateCount: Number(heat.gateCount) || 0 } : null,
    } : null,
    programClock: {
      enabled: specDelayMs > 0 && specTune.programClock !== false,
      delayMs: specDelayMs,
      coverage: Math.round((specProgramCoverage || 1) * 100),
    },
    desk: {
      enabled: !!specDesk.on,
      preview: specDesk.preview ? specDesk.preview.key : '',
      autoTake: !!specDesk.autoTake,
    },
    metrics: {
      cuts: specStudioMetrics.cuts,
      cutsPerMin,
      avgHoldMs,
      boringShare: totalMs > 0 ? Math.round((specStudioMetrics.boringMs / totalMs) * 100) / 100 : 0,
      fps: specFrameEma > 0 ? Math.round(1000 / specFrameEma) : 0,
      frameEmaMs: Math.round((specFrameEma || 0) * 1000),
      pipShare: specStudioMetrics.frames > 0
        ? Math.round((specStudioMetrics.pipFrames / specStudioMetrics.frames) * 100) / 100 : 0,
      debug: (specStudioLast && specStudioLast.debug) || null,
    },
    shots: specShotLog.map(s => Object.assign({}, s)),
    events: ((specStudio && specStudio.events) || []).map(ev => ({
      id: ev.id, kind: ev.kind, priority: Number(ev.priority) || 0, text: ev.text,
      clockMs: ev.clockMs, ids: (ev.ids || []).slice(),
    })),
  };
}
function specStudioExportJson(){
  specDownloadText('fly-studio-protocol.json', 'application/json', JSON.stringify(specStudioProtocolPayload(), null, 2));
}
function specStudioExportCsv(){
  const quote = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const rows = ['t_in_s;t_out_s;kind;reason;label;manual'];
  for(const s of specShotLog){
    rows.push([
      (s.tIn / 1000).toFixed(1), (s.tOut / 1000).toFixed(1),
      quote(s.kind), quote(s.reason), quote(s.label), s.manual ? '1' : '0',
    ].join(';'));
  }
  specDownloadText('fly-studio-shotlist.csv', 'text/csv;charset=utf-8', '\uFEFF' + rows.join('\r\n'));
}
function specCamPresetSave(n){
  const idx = Math.max(0, Math.min(2, Number(n) - 1));
  let pos, yaw, pitch, fov;
  if(specFreecam.on){
    pos = specCamFree.position;
    yaw = specFreecam.yaw;
    pitch = specFreecam.pitch;
    fov = specFreecam.fov;
  } else {
    const cam = specLastProgramCam || camera;
    pos = cam.position;
    fov = cam.fov || 62;
    const e = new THREE.Euler().setFromQuaternion(cam.quaternion, 'YXZ');
    yaw = e.y;
    pitch = e.x;
  }
  specTune.cams[idx] = {
    x: Math.round(pos.x * 100) / 100,
    y: Math.round(pos.y * 100) / 100,
    z: Math.round(pos.z * 100) / 100,
    yaw: Math.round(yaw * 1000) / 1000,
    pitch: Math.round(pitch * 1000) / 1000,
    fov: Math.round(fov || 70),
  };
  studioTuneSave();
  specLastHud = 0;
}
function specCamPresetApply(n){
  if(!specStudioSupported()) return;
  const idx = Math.max(0, Math.min(2, Number(n) - 1));
  const c = specTune.cams[idx];
  if(!c) return;
  specFreecam.on = true;
  specCamFree.position.set(Number(c.x) || 0, Number(c.y) || 0, Number(c.z) || 0);
  specFreecam.yaw = Number(c.yaw) || 0;
  specFreecam.pitch = Math.max(-1.35, Math.min(1.35, Number(c.pitch) || 0));
  specFreecam.fov = Math.max(30, Math.min(100, Number(c.fov) || 70));
  specFreecamDrag = null;
  studioManualView(specStudio, '__freecam', performance.now(), false);
  specStudioHudKey = '';
  specLastHud = 0;
}
function specStudioApplyLayout(){
  const layout = specStudioLayout;
  const active = specStudioOn();
  if(specHudEl){
    specHudEl.classList.toggle('studio-compact', active && layout === 'compact');
    specHudEl.classList.toggle('studio-clean', active && layout === 'clean');
  }
  const btn = document.getElementById('specLayoutBtn');
  if(btn){
    btn.textContent = 'Вид: ' + studioLayoutLabel(layout);
    btn.title = 'Раскладка студии: полный / компактный / чистый эфир (B)';
  }
}
function specStudioCycleLayout(){
  const i = STUDIO_LAYOUTS.indexOf(specStudioLayout);
  specStudioLayout = STUDIO_LAYOUTS[(i + 1) % STUDIO_LAYOUTS.length];
  studioLayoutSave(specStudioLayout);
  specStudioApplyLayout();
}
function specStudioSupported(){
  return !!(netSpectator && (netIsDirector() || netIsComp()));
}
function specStudioOn(){
  return specStudioSupported() && !!specStudio.enabled;
}
function specStudioEffectiveShot(){
  if(!specStudioOn() || !specStudioLast) return null;
  return specStudioLast.shot || null;
}
function specStudioResetSession(){
  studioReset(specStudio);
  studioSetEnabled(specStudio, studioPrefLoad(), 0);
  studioTuneApply();
  specShotLogReset();
  specStudioLast = null;
  specStudioFocus = [];
  specStudioRaceKey = '';
  specStudioHeatKey = '';
  specPhotoShown = false;
  specStudioHudKey = '';
  specRenderedCutKey = '';
  specTableLast = 0;
  specTableLastHtml = '';
  specStudioLastRowKey = '';
  specStudioLastShotKey = '';
  specStudioLastEventSig = '';
  specStudioLastEventId = 0;
  specReplayQueue.length = 0;
  specAutoReplayCooldownUntil = 0;
  specOfficialPilotsById = new Map();
  specOfficialRows = [];
  specDelayedRev = 0;
  specDelayedRevKey = '';
  specDesk.preview = null;
  specDesk.previewIdx = 0;
  specDesk.top3 = [];
  specDesk.next = null;
  specDesk.pubKey = '';
  specStudioMetrics.cuts = 0;
  specStudioMetrics.lastCutAt = 0;
  specStudioMetrics.holdSumMs = 0;
  specStudioMetrics.holdCount = 0;
  specStudioMetrics.boringMs = 0;
  specStudioMetrics.totalMs = 0;
  specStudioMetrics.pipFrames = 0;
  specStudioMetrics.frames = 0;
}
function specStudioToggle(){
  if(!specStudioSupported()) return;
  /* T при свободной камере оператора возвращает к авто-режиссёру. */
  if(specFreecam.on){ specFreecamToggle(); return; }
  const now = performance.now();
  /* Если сейчас идёт ручной выбор — клик по «Студия» возвращает авто,
     не выключая режим; выключение — следующим кликом. */
  if(specStudio.enabled && specStudioLast && specStudioLast.manual){
    studioClearOverride(specStudio);
    specStudioHudKey = '';
    specLastHud = 0;
    specHudUpdate(now);
    return;
  }
  const on = !specStudio.enabled;
  studioSetEnabled(specStudio, on, now);
  specDesk.on = !!(on && specTune.desk !== false && specStudioSupported());
  studioPrefSave(on);
  specStudioLast = null;
  specStudioFocus = [];
  specStudioHudKey = '';
  specRenderedCutKey = '';
  specCamOverview.userData.init = false;
  specLastHud = 0;
  specHudUpdate(now);
}
function specManualSelect(view, lock){
  const now = performance.now();
  if(specStudioSupported() && specStudio.enabled){
    const keepLock = !!lock || !!specStudio.overrideLocked;
    studioManualView(specStudio, view, now, keepLock);
  }
  if(specViewMode !== view) specCamOverview.userData.init = false;
  specViewMode = view;
  specStudioHudKey = '';
  specLastHud = 0;
  specHudUpdate(performance.now());
}
function specStudioLockToggle(){
  if(!specStudioSupported() || !specStudio.enabled) return;
  const last = specStudioLast;
  if(!last || !last.manual) return;
  const now = performance.now();
  const view = specStudio.overrideView || specViewMode;
  const lock = !specStudio.overrideLocked;
  studioManualView(specStudio, view, now, lock);
  specStudioHudKey = '';
  specLastHud = 0;
  specHudUpdate(now);
}

function netUpdateSpectator(){
  const on = netSelfIsSpectator();
  const changed = (on !== netSpectator);
  netSpectator = on;
  document.body.classList.toggle('spec-mode', on);
  if(changed) specStudioResetSession();
  if(on){
    drone.visible = false;
    shadowBlob.visible = false;
    guideArrow.visible = false;
  if(changed){
    if(specFreecam.on){ specFreecam.on = false; specFreecamDrag = null; }
    if(specInstant.active){ specInstant.active = false; specInstantRestore(); }
    specRing.clear();
    specHudBuilt = false;
      specViewMode = 'leaders';
      specViewKey = '';
      specLeadIds = [];
      specCamOverview.userData.init = false;
    }
  } else {
    drone.visible = camMode !== 3;
    shadowBlob.visible = true;
    guideArrow.visible = false;   /* updateGuide вернёт, если нужно */
    if(changed && specHudEl) specHudEl.innerHTML = '';
    specHudBuilt = false;
    specViewMode = 'leaders';
    specViewKey = '';
    specLeadIds = [];
    specCamOverview.userData.init = false;
  }
}

function specRacers(){
  return [...netRoom.peers.values()]
    .filter(p => (p.role || 'racer') === 'racer')
    .sort((a, b) => (a.slot || 0) - (b.slot || 0) || a.userId - b.userId);
}

/* Группа лидеров — одна реализация для ручного вида, студии и повтора
   (leaderGroupIds из studio-director.js, DIR-02). Здесь — только адаптер
   «борта с three.js-объектами → чистые данные». */
function leaderGroupForPilots(orderedPilots, prevIds){
  const active = [];
  const byId = new Map();
  const seen = new Set();
  for(const p of orderedPilots || []){
    if(!p) continue;
    const id = p.userId != null ? String(p.userId) : String(p.id);
    if(seen.has(id) || !p.obj) continue;
    seen.add(id);
    active.push({ id: p.id != null ? p.id : id, x: p.obj.position.x, y: p.obj.position.y, z: p.obj.position.z });
    byId.set(id, p);
  }
  const stub = { leadIds: (prevIds || []).slice() };
  const ids = leaderGroupIds(active, stub).map(String);
  return { ids, nextPrev: stub.leadIds.slice(), byId };
}
function specLeaderGroup(racers){
  const rows = netRaceSortRows();
  if(!rows.length){ specLeadIds = []; return []; }
  const byId = new Map(racers.map(p => [String(p.userId), p]));
  const ordered = [];
  for(const r of rows){
    const p = byId.get(String(r.id));
    if(p && p.obj) ordered.push(p);
  }
  if(!ordered.length){ specLeadIds = []; return []; }
  const res = leaderGroupForPilots(ordered, specLeadIds);
  specLeadIds = res.nextPrev;
  return res.ids.map(id => res.byId.get(id)).filter(Boolean);
}

/* Стики в st.s: 4 числа −1…1 (левый X/Y, правый X/Y). Невалидный массив
   отбрасываем целиком, иначе клампим и округляем до 0.01 — как релей/повтор. */
function specParseSticks(raw){
  if(!Array.isArray(raw) || raw.length < 4) return null;
  const out = [];
  for(let i = 0; i < 4; i++){
    const n = Number(raw[i]);
    if(!Number.isFinite(n)) return null;
    out.push(Math.max(-1, Math.min(1, Math.round(n * 100) / 100)));
  }
  return { lx: out[0], ly: out[1], rx: out[2], ry: out[3] };
}
function specSticksSig(v){
  if(!v) return '-';
  return [v.lx, v.ly, v.rx, v.ry].map(n => Math.round(Number(n) * 100) / 100).join(',');
}
/* Приём st: поза, ct, скорость, качество связи, батарея и стики (BD-11/BD-13).
   Качество связи оцениваем по интервалам прибытия; lq со станции — приоритет.
   Стики s присылаются только наблюдателям/режиссёру (студия, PiP, оверлей). */
function specNetStApply(p, m){
  if(!p || !m || !Array.isArray(m.p) || !Array.isArray(m.q)) return;
  const now = performance.now();
  if(p._linkLastAt){
    const dt = now - p._linkLastAt;
    if(dt > 8 && dt < 3000){
      const arr = p._linkIntervals || (p._linkIntervals = []);
      arr.push(dt);
      if(arr.length > 12) arr.shift();
      const ls = linkStatsFromIntervals(arr);
      p.linkLoss = ls.loss;
      p.linkJitter = ls.jitter;
    }
  }
  p._linkLastAt = now;
  p.targetPos.set(m.p[0], m.p[1], m.p[2]);
  p.targetQuat.set(m.q[0], m.q[1], m.q[2], m.q[3]);
  p.camTilt = Math.max(-0.8, Math.min(1.1, Number(m.ct) || 0));
  p._specNetAt = now;
  if(Array.isArray(m.v) && m.v.length === 3 && m.v.every(v => Number.isFinite(Number(v)))){
    p.netVel = { x: Number(m.v[0]), y: Number(m.v[1]), z: Number(m.v[2]) };
    p.netVelAt = now;
  }
  if(m.lq && typeof m.lq === 'object'){
    if(Number.isFinite(Number(m.lq.loss))) p.linkLoss = Math.max(0, Math.min(1, Number(m.lq.loss)));
    if(Number.isFinite(Number(m.lq.jit))) p.linkJitter = Math.max(0, Number(m.lq.jit));
  }
  if(Number.isFinite(Number(m.bat))) p.battery = Math.max(0, Math.min(1, Number(m.bat)));
  const sticks = specParseSticks(m.s);
  if(sticks){
    p.netSticks = sticks;
    p.netSticksAt = now;
  }
}
const SPEC_STICKS_FRESH_MS = 2500;
function specLiveSticks(p, now){
  if(!p || !p.netSticks || !p.netSticksAt) return null;
  if(now - p.netSticksAt > SPEC_STICKS_FRESH_MS) return null;
  return p.netSticks;
}
function specDelayedSticks(ring, t){
  return ring ? sampleSticksAt(ring, t, 2000, 11) : null;
}
/* Стики текущего программного времени: при задержке эфира — из кольца на
   момент программы, при мгновенном повторе — из снимка повтора, иначе live. */
function specProgramSticksForPilot(p, now){
  if(!p) return null;
  const id = String(p.userId != null ? p.userId : p.id);
  if(specInstant.active && specInstant.snaps){
    const snap = specInstant.snaps.get(id);
    if(snap && snap.length){
      const tPlay = specInstant.tPlay > 0
        ? specInstant.tPlay
        : Math.max(0, specInstant.fromMs + (now - specInstant.startWall) * (Number(specInstant.speed) || 1));
      const st = sampleSticksAt(snap, tPlay, 900, 11);
      if(st) return st;
    }
  }
  return specProgramSticks.has(id) ? specProgramSticks.get(id) : specLiveSticks(p, now);
}

function specTelemetry(p, now){
  if(!p) return;
  const pos = (p.targetPos && Number.isFinite(p.targetPos.x)) ? p.targetPos
    : (p.obj ? p.obj.position : null);
  if(!pos) return;
  /* Во время мгновенного повтора позы бортов подменены записанными (STU-06):
     не считаем по ним скорость/высоту и не пишем их в кольцевой буфер. */
  if(!specInstant.active){
    if(p._specLastT){
      const dt = (now - p._specLastT) / 1000;
      if(dt > 0.08){
        const dx = pos.x - p._specLastPos.x;
        const dy = pos.y - p._specLastPos.y;
        const dz = pos.z - p._specLastPos.z;
        const vx = dx / dt, vy = dy / dt, vz = dz / dt;
        const inst = Math.hypot(vx, vy, vz);
        /* Телепорт/спавн/рывок >25 м за тик или скорость >80 м/с — сбрасываем
           EMA, иначе ложный closing/дребезг дуэли после переподключения. */
        if(Math.hypot(dx, dy, dz) > 25 || inst > 80){
          p.specSpeed = 0;
          p.vx = 0; p.vy = 0; p.vz = 0;
        } else {
          p.specSpeed = (p.specSpeed || 0) * 0.55 + inst * 0.45;
          /* Вектор скорости (EMA) — для анализа сближения в дуэли (catchEta). */
          p.vx = (p.vx || 0) * 0.55 + vx * 0.45;
          p.vy = (p.vy || 0) * 0.55 + vy * 0.45;
          p.vz = (p.vz || 0) * 0.55 + vz * 0.45;
          /* Если станция шлёт точный вектор скорости (st.v), используем его
             как приоритетный источник для сближения/скорости. */
          if(p.netVel && p.netVelAt && now - p.netVelAt < 250){
            p.vx = p.vx * 0.4 + p.netVel.x * 0.6;
            p.vy = p.vy * 0.4 + p.netVel.y * 0.6;
            p.vz = p.vz * 0.4 + p.netVel.z * 0.6;
            p.specSpeed = Math.hypot(p.vx, p.vy, p.vz);
          }
        }
        p._specLastPos.copy(pos);
        p._specLastT = now;
      }
    } else {
      p._specLastPos = pos.clone();
      p._specLastT = now;
      p.specSpeed = 0;
      p.vx = 0; p.vy = 0; p.vz = 0;
    }
    p.specAlt = Math.max(0, pos.y - GROUND_REST - groundHeightAt(pos.x, pos.z));
  }
  /* Кольцевой буфер истории пишется каждый кадр в animate (specRingTick). */
}

function specApplyCamera(cam, p){
  if(!p) return false;
  const obj = p.obj;
  const pos = obj ? obj.position : p.targetPos;
  const quat = obj ? obj.quaternion : p.targetQuat;
  cam.position.copy(pos);
  cam.position.add(_specV.set(0, 0.22, 0.55).applyQuaternion(quat));
  cam.quaternion.copy(quat);
  cam.rotateY(Math.PI);
  /* Честный FPV (DIR-01): наклон реальной камеры пилота (Shift+↑/↓) едет в
     st полем ct; без него — прежние 4,6°. */
  cam.rotateX(0.08 + (Number(p.camTilt) || 0));
  cam.updateMatrixWorld(true);
  return true;
}

function specIdleCamera(aspect){
  const lv = LEVELS[currentLevelIndex] || {};
  const s = lv.start || { x:0, y:GROUND_REST, z:0 };
  specCamIdle.aspect = aspect;
  specCamIdle.updateProjectionMatrix();
  specCamIdle.position.set(s.x + 10, s.y + 8, s.z - 16);
  specCamIdle.up.set(0, 1, 0);
  specCamIdle.lookAt(s.x, s.y + 2, s.z);
  specCamIdle.updateMatrixWorld(true);
  return specCamIdle;
}

/* ---------- карта трассы ---------- */
function specMapPrepare(){
  const lv = LEVELS[currentLevelIndex] || {};
  const key = lv.raceId || ('idx:' + currentLevelIndex);
  if(specMapData && specMapData.key === key) return specMapData;

  const pts = [];
  const gates = [];
  let start = null, closed = false;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  const add = (x, z) => {
    if(x < minX) minX = x; if(x > maxX) maxX = x;
    if(z < minZ) minZ = z; if(z > maxZ) maxZ = z;
  };

  const loop = TRACK_LOOPS[lv.raceId];
  if(loop){
    closed = true;
    for(let i = 0; i <= 240; i++){
      const p = loop.path(i / 240);
      pts.push({ x:p.x, z:p.z });
      add(p.x, p.z);
    }
    for(const g of (lv.gates || [])){
      if(!g || !Array.isArray(g.pos)) continue;
      gates.push({ x:g.pos[0], z:g.pos[2] });
      add(g.pos[0], g.pos[2]);
    }
    start = loop.path(-1/80);
    add(start.x, start.z);
  } else {
    const s = lv.start || { x:0, z:0 };
    start = { x:s.x, z:s.z };
    pts.push(start); add(start.x, start.z);
    for(const g of (lv.gates || [])){
      if(!g || !Array.isArray(g.pos)) continue;
      const p = { x:Number(g.pos[0]) || 0, z:Number(g.pos[2]) || 0 };
      pts.push(p);
      gates.push(p);
      add(p.x, p.z);
    }
  }
  if(!pts.length){ pts.push({x:0,z:0}); add(0,0); }
  if(!start){ start = pts[0]; }
  if(minX === Infinity){ minX = -10; maxX = 10; minZ = -10; maxZ = 10; }

  const pad = 18;
  const span = Math.max(maxX - minX, maxZ - minZ) + pad * 2;
  specMapData = {
    key, pts, gates, start, closed,
    minX: (minX + maxX) / 2 - span / 2,
    minZ: (minZ + maxZ) / 2 - span / 2,
    span,
  };
  return specMapData;
}
function specMapXY(x, z, m){
  const pad = 14;
  const s = (SPEC_MAP_PX - pad * 2) / m.span;
  return { x: pad + (x - m.minX) * s, y: pad + (z - m.minZ) * s };
}
/* Клик по мини-карте: по воротам — ручной план «ворота», по метке борта — его FPV. */
function specMapClickAt(cx, cy){
  if(!specStudioSupported()) return;
  const m = specMapPrepare();
  let bestGate = -1, bestD = 16;
  for(let i = 0; i < m.gates.length; i++){
    const q = specMapXY(m.gates[i].x, m.gates[i].z, m);
    const d = Math.hypot(q.x - cx, q.y - cy);
    if(d < bestD){ bestD = d; bestGate = i; }
  }
  if(bestGate >= 0){
    specManualSelect('gate:' + bestGate, false);
    return;
  }
  let bestId = '', bestP = 16;
  for(const p of specRacers()){
    const pos = p.obj ? p.obj.position : null;
    if(!pos) continue;
    const q = specMapXY(pos.x, pos.z, m);
    const d = Math.hypot(q.x - cx, q.y - cy);
    if(d < bestP){ bestP = d; bestId = String(p.userId); }
  }
  if(bestId) specManualSelect(bestId, false);
}
function specMapDraw(racers){
  if(!specMapCtx || !specMapCanvas) return;
  const m = specMapPrepare();
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const px = Math.round(SPEC_MAP_PX * dpr);
  if(specMapCanvas.width !== px || specMapCanvas.height !== px){
    specMapCanvas.width = px;
    specMapCanvas.height = px;
  }
  const ctx = specMapCtx;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, SPEC_MAP_PX, SPEC_MAP_PX);

  ctx.fillStyle = 'rgba(9,16,13,.92)';
  ctx.fillRect(0, 0, SPEC_MAP_PX, SPEC_MAP_PX);
  ctx.strokeStyle = 'rgba(159,208,255,.07)';
  ctx.lineWidth = 1;
  for(let i = 1; i < 5; i++){
    const p = i * SPEC_MAP_PX / 5;
    ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, SPEC_MAP_PX); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(SPEC_MAP_PX, p); ctx.stroke();
  }

  /* Траектория трассы. */
  ctx.beginPath();
  m.pts.forEach((pt, i) => {
    const q = specMapXY(pt.x, pt.z, m);
    if(i) ctx.lineTo(q.x, q.y); else ctx.moveTo(q.x, q.y);
  });
  if(m.closed) ctx.closePath();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(159,208,255,.16)';
  ctx.lineWidth = 9;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(150,160,172,.92)';
  ctx.lineWidth = 3.2;
  ctx.stroke();

  /* Ворота. */
  ctx.fillStyle = 'rgba(255,224,102,.42)';
  for(const g of m.gates){
    const q = specMapXY(g.x, g.z, m);
    ctx.beginPath();
    ctx.arc(q.x, q.y, 1.4, 0, Math.PI * 2);
    ctx.fill();
  }

  /* Старт/финиш. */
  const sq = specMapXY(m.start.x, m.start.z, m);
  ctx.fillStyle = '#39d353';
  ctx.fillRect(sq.x - 3, sq.y - 3, 6, 6);
  ctx.font = '700 9px system-ui, "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = '#c8ffd5';
  ctx.fillText('СТАРТ', sq.x - 7, sq.y - 7);

  /* Позиции гонщиков; близкие метки разводим по кругу. */
  const studioShot = specStudioEffectiveShot();
  const studioFocusSet = studioShot
    ? new Set(studioFocusIds(studioShot).map(String))
    : null;
  const leadSet = studioShot
    ? (studioShot.kind === 'leaders' ? studioFocusSet : null)
    : (specViewMode === 'leaders' && (netIsDirector() || netIsComp())
      ? new Set(specLeaderGroup(racers).map(p => String(p.userId)))
      : null);
  const marks = [];
  for(let i = 0; i < racers.length; i++){
    const p = racers[i];
    if(!p) continue;
    const pos = p.obj ? p.obj.position : p.targetPos;
    if(!pos) continue;
    const q = specMapXY(pos.x, pos.z, m);
    const quat = p.obj ? p.obj.quaternion : p.targetQuat;
    _specMapV.set(0, 0, 1).applyQuaternion(quat);
    marks.push({
      q,
      ang: Math.atan2(_specMapV.x, _specMapV.z),
      color: SPEC_COLORS[i] || SPEC_COLORS[SPEC_COLORS.length - 1],
      num: i + 1,
      lead: !!(leadSet && leadSet.has(String(p.userId))),
      focus: !!(studioFocusSet && studioShot.kind !== 'leaders'
        && studioFocusSet.has(String(p.userId))),
    });
  }
  const offsets = marks.map(() => ({ x:0, y:0 }));
  const used = new Set();
  for(let i = 0; i < marks.length; i++){
    if(used.has(i)) continue;
    const group = [i];
    used.add(i);
    for(let j = i + 1; j < marks.length; j++){
      if(used.has(j)) continue;
      if(Math.hypot(marks[i].q.x - marks[j].q.x, marks[i].q.y - marks[j].q.y) < 16){
        group.push(j);
        used.add(j);
      }
    }
    if(group.length < 2) continue;
    let cx = 0, cy = 0;
    for(const k of group){ cx += marks[k].q.x; cy += marks[k].q.y; }
    cx /= group.length; cy /= group.length;
    const rad = 7 + Math.min(2, group.length - 2) * 2;
    for(let n = 0; n < group.length; n++){
      const k = group[n];
      const a = -Math.PI / 2 + 2 * Math.PI * n / group.length;
      offsets[k] = { x: cx + Math.cos(a) * rad - marks[k].q.x, y: cy + Math.sin(a) * rad - marks[k].q.y };
    }
  }

  for(let i = 0; i < marks.length; i++){
    const mk = marks[i];
    const off = offsets[i];
    const cx = mk.q.x + off.x, cy = mk.q.y + off.y;

    if(off.x || off.y){
      ctx.strokeStyle = 'rgba(255,255,255,.32)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(mk.q.x, mk.q.y);
      ctx.lineTo(cx, cy);
      ctx.stroke();
    }

    ctx.strokeStyle = mk.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.sin(mk.ang) * 11, cy + Math.cos(mk.ang) * 11);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, 5.4, 0, Math.PI * 2);
    ctx.fillStyle = mk.color;
    ctx.fill();
    ctx.strokeStyle = 'rgba(6,12,20,.9)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    if(mk.lead){
      ctx.beginPath();
      ctx.arc(cx, cy, 8, 0, Math.PI * 2);
      ctx.strokeStyle = '#ffe066';
      ctx.lineWidth = 1.7;
      ctx.stroke();
    }
    if(mk.focus){
      ctx.beginPath();
      ctx.arc(cx, cy, 10.8, 0, Math.PI * 2);
      ctx.strokeStyle = '#eaf6ff';
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    ctx.fillStyle = '#0b0f14';
    ctx.font = '700 9px system-ui, "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(mk.num), cx, cy + 0.5);
  }
}
function specMapLegendUpdate(racers){
  const el = document.getElementById('specMapLegend');
  if(!el) return;
  const key = racers.map(p => (p && (p.name || 'Гонщик'))).join('|');
  if(key === specMapLegendKey) return;
  specMapLegendKey = key;
  if(!racers.length){
    el.innerHTML = '<span class="lg">Ожидание гонщиков…</span>';
    return;
  }
  el.innerHTML = racers.map((p, i) =>
    '<span class="lg lg' + (i + 1) + '">' + (i + 1) + ' · ' +
    escapeHtml((p && p.name) || 'Гонщик') + '</span>').join('');
}
function specMapUpdate(racers){
  const lv = LEVELS[currentLevelIndex] || {};
  const show = !!lv.race;
  const box = document.getElementById('specMapBox');
  if(box) box.classList.toggle('show', show);
  if(!show) return;
  const titleEl = document.getElementById('specMapTitle');
  if(titleEl) titleEl.textContent = (lv.name || 'Трасса') + ' · КАРТА' +
    (specStudioEffectiveShot() ? ' · СТУДИЯ' : '');
  specMapLegendUpdate(racers);
  specMapDraw(racers);
}

/* ---------- таблица всех гонщиков (режим директора) ---------- */
function specPilotById(racers, id){
  const key = String(id);
  for(const p of racers || []) if(p && String(p.userId) === key) return p;
  return null;
}
/* Пилот для плашки/таблицы: живой борт или строка результата соревнования
   без объекта (обрыв связи — REP-01). */
function specPilotOrResult(racers, id){
  const p = specPilotById(racers, id);
  if(p) return p;
  const off = specOfficialPilotsById.get(String(id));
  if(off){
    const out = Object.assign({}, off);
    out.userId = off.userId != null ? off.userId : off.id;
    return out;
  }
  const r = netRace.results.get(Number(id));
  if(!r) return null;
  return { userId: Number(id), name: r.name || 'Гонщик', obj: null, specSpeed: 0, specAlt: 0 };
}
/* Секторная плашка (BD-03/BD-15): последний завершённый сектор борта и
   отставание/лучший результат относительно остальных участников заезда. */
function specSectorTagHtml(p, r, total){
  if(!r || !Array.isArray(r.gt) || !r.gt.length || !netRace.results.size) return '';
  const mine = sectorTimes(r.gt, total).filter(s => s.ms != null);
  if(!mine.length) return '';
  const s = mine[mine.length - 1];
  let best = Infinity;
  for(const row of netRace.results.values()){
    if(!row || !Array.isArray(row.gt)) continue;
    const secs = sectorTimes(row.gt, total);
    const other = secs.find(x => x.index === s.index);
    if(other && other.ms != null) best = Math.min(best, other.ms);
  }
  if(!Number.isFinite(best)) return '';
  if(s.ms <= best + 5) return ' · <span class="studio-sector best">S' + (s.index + 1) + ' лучший</span>';
  return ' · <span class="studio-sector">S' + (s.index + 1) + ' +' + ((s.ms - best) / 1000).toFixed(2) + ' с</span>';
}
function specPlaceMoveHtml(id){
  const moves = specStudioLast && specStudioLast.placeMoves;
  const d = moves ? Number(moves[String(id)]) : 0;
  if(!d) return '';
  return d > 0
    ? '<span class="st-move up">▲' + d + '</span>'
    : '<span class="st-move down">▼' + Math.abs(d) + '</span>';
}
function specPilotGapText(p, racers, rows){
  const r = p ? (p._raceResult || netRace.results.get(p.userId)) : null;
  if(!p) return '—';
  if(r && r.dns) return 'не явился';
  if(r && r.failed && !r.done) return 'сход';
  if(!rows || !rows.length) return '—';
  const idx = rows.findIndex(x => String(x.id) === String(p.userId));
  if(idx === 0) return (r && r.done) ? 'финиш' : 'лидер';
  if(idx < 0) return r ? '—' : 'нет данных';
  const leadRow = rows[0];
  const leadP = specPilotById(racers, leadRow.id);
  if(r && r.done && leadRow.done && r.fin != null && leadRow.fin != null){
    const d = Math.max(0, Number(r.fin) - Number(leadRow.fin));
    return '+' + d.toFixed(1) + ' с';
  }
  if(r && Array.isArray(r.gt) && Array.isArray(leadRow.gt)){
    const common = Math.min(r.gt.length, leadRow.gt.length, Number(r.prog) || 0, Number(leadRow.prog) || 0);
    if(common > 0){
      const d = (Number(r.gt[common - 1]) - Number(leadRow.gt[common - 1])) / 1000;
      if(Number.isFinite(d) && d > 0.05) return '+' + d.toFixed(1) + ' с';
    }
  }
  const myProg = r ? Number(r.prog) || 0 : 0;
  const leadProg = Number(leadRow.prog) || 0;
  const gateDiff = Math.max(0, leadProg - myProg);
  if(gateDiff > 0) return '+' + gateDiff + ' вор.';
  if(leadP && p.obj && leadP.obj){
    const d = p.obj.position.distanceTo(leadP.obj.position);
    if(Number.isFinite(d)) return '+' + Math.round(d) + ' м';
  }
  return '—';
}
function specTableUpdate(racers, rows, total){
  const body = document.getElementById('specTableBody');
  if(!body) return;
  const comp = netRoom.comp || null;
  const official = !!(netIsComp() && comp && (comp.phase === 'heat_done' || comp.phase === 'finished')
    && specOfficialRows.length);
  const studioShot = specStudioEffectiveShot();
  const focusSet = studioShot ? new Set(studioFocusIds(studioShot).map(String)) : null;
  const leaderId = rows[0] ? String(rows[0].id) : '';
  const title = document.querySelector('#specTable .spec-table-title');
  if(official){
    if(title){
      title.textContent = 'ГОНЩИКИ · ОФИЦИАЛЬНО · ' + specOfficialRows.length
        + ' / ' + (netRacerLimit() || 6);
    }
    const html = specOfficialRows.map((r, i) => {
      const id = String(r.id != null ? r.id : (r.sid || ('sid:' + (r.sid || i))));
      const dns = !!r.dns;
      const done = !!r.done;
      const failed = !done && !dns && !!r.failed;
      let state = dns ? 'не явился' : (done ? 'финиш' : (failed ? 'сход' : 'в гонке'));
      const place = Number(r.place) || (i + 1);
      const prog = Number(r.prog) || 0;
      const time = Number(r.time) || 0;
      const fin = Number(r.fin);
      const leadFin = Number(rows[0] && rows[0].fin);
      const gap = dns ? '—'
        : (done && Number.isFinite(fin) && Number.isFinite(leadFin) && fin >= leadFin
          ? '+' + (fin - leadFin).toFixed(1) + ' с'
          : (prog < total ? '+' + Math.max(0, total - prog) + ' вор.' : 'финиш'));
      let cls = '';
      if(String(id) === leaderId || place === 1) cls += ' leader';
      if(focusSet && focusSet.has(String(id))) cls += ' focus';
      if(failed || dns) cls += ' lost';
      return '<div class="st-row' + cls + '">' +
        '<span class="st-num dot' + ((i % SPEC_COLORS.length) + 1) + '">' + (i + 1) + '</span>' +
        '<span class="st-name">' + escapeHtml(r.name || 'Гонщик') + '</span>' +
        '<span class="st-place">' + place + '</span>' +
        '<span class="st-gates">' + prog + '/' + total + '</span>' +
        '<span class="st-time">' + (done ? (Number.isFinite(fin) && fin > 0 ? fin : time).toFixed(1) : '0.0') + '</span>' +
        '<span class="st-gap">' + escapeHtml(gap) + '</span>' +
        '<span class="st-speed">—</span>' +
        '<span class="st-alt">—</span>' +
        '<span class="st-state">' + state + '</span>' +
      '</div>';
    }).join('');
    if(html !== specTableLastHtml){
      specTableLastHtml = html;
      body.innerHTML = html;
    }
    return;
  }
  let racersView = racers;
  if(netIsComp()){
    const extra = [];
    for(const [rid, rr] of netRace.results.entries()){
      if(!rr) continue;
      if(!racers.some(p => String(p.userId) === String(rid))){
        extra.push({ userId: Number(rid), name: rr.name || 'Гонщик', obj: null, specSpeed: 0, specAlt: 0 });
      }
    }
    if(extra.length) racersView = racers.concat(extra);
  }
  let leadSet = null;
  let leaderIdLive = '';
  if(studioShot){
    leaderIdLive = rows[0] ? String(rows[0].id) : '';
  } else {
    const leaderMode = specViewMode === 'leaders';
    const leadGroup = leaderMode ? specLeaderGroup(racers) : [];
    leadSet = new Set(leadGroup.map(p => String(p.userId)));
    leaderIdLive = leadGroup[0] ? String(leadGroup[0].userId) : '';
  }
  if(title){
    const modeTag = netIsComp() && netRace.phase === 'running' ? 'ПРЕДВАРИТЕЛЬНО' : '';
    title.textContent = (studioShot ? 'ГОНЩИКИ · СТУДИЯ' :
      (specViewMode === 'leaders' ? 'ГОНЩИКИ · ЛИДЕРЫ' : 'ГОНЩИКИ')) +
      (modeTag ? ' · ' + modeTag : '') +
      ' · ' + racersView.length + ' / ' + (netRacerLimit() || 6);
  }
  if(!racersView.length){
    if(specTableLastHtml !== '<div class="st-empty">Ожидание гонщиков…</div>'){
      specTableLastHtml = '<div class="st-empty">Ожидание гонщиков…</div>';
      body.innerHTML = specTableLastHtml;
    }
    return;
  }
  const html = racersView.map((p, i) => {
    const r = netRace.results.get(Number(p.userId));
    const idx = rows.findIndex(x => String(x.id) === String(p.userId));
    const placeVisible = netRace.phase === 'running' || (r && (r.done || r.failed || r.dns));
    const place = (placeVisible && idx >= 0) ? (idx + 1) : '—';
    let state = 'старт';
    if(r){
      if(r.dns) state = 'не явился';
      else if(r.done) state = 'финиш';
      else if(r.failed) state = 'сход';
      else if(r.disconnected) state = 'нет связи';
      else state = 'в гонке';
    } else if(netRace.phase === 'running') state = 'в гонке';
    const prog = r ? r.prog : 0;
    const time = r ? r.time : 0;
    let cls = '';
    if(String(p.userId) === leaderIdLive) cls += ' leader';
    else if(!studioShot && leadSet && leadSet.has(String(p.userId))) cls += ' lead';
    if(focusSet && focusSet.has(String(p.userId))) cls += ' focus';
    if(r && ((r.disconnected || r.dns) && !r.done && !r.failed)) cls += ' lost';
    const loss = Number(p.linkLoss);
    const linkTag = Number.isFinite(loss) && loss > 0.3 ? ' ⚠' : '';
    return '<div class="st-row' + cls + '">' +
      '<span class="st-num dot' + (i + 1) + '">' + (i + 1) + '</span>' +
      '<span class="st-name">' + escapeHtml(p.name || 'Гонщик') + specPlaceMoveHtml(p.userId) +
        (linkTag ? '<span class="st-link-warn" title="Плохая связь">' + linkTag + '</span>' : '') + '</span>' +
      '<span class="st-place">' + place + '</span>' +
      '<span class="st-gates">' + prog + '/' + total + '</span>' +
      '<span class="st-time">' + (Number(time) || 0).toFixed(1) + '</span>' +
      '<span class="st-gap">' + escapeHtml(specPilotGapText(p, racersView, rows)) + '</span>' +
      '<span class="st-speed">' + Math.round(Number(p.specSpeed) || 0) + '</span>' +
      '<span class="st-alt">' + Math.round(Number(p.specAlt) || 0) + '</span>' +
      '<span class="st-state">' + state + '</span>' +
    '</div>';
  }).join('');
  if(html !== specTableLastHtml){
    specTableLastHtml = html;
    body.innerHTML = html;
  }
}

/* ---------- переключение «Лидеры / Обзор / FPV гонщика» ---------- */
function specViewButtonsUpdate(racers){
  const el = document.getElementById('specViews');
  if(!el) return;
  const studioOk = specStudioSupported();
  const key = (studioOk ? 'studio|' : 'manual|') +
    racers.map(p => p.userId + ':' + (p.name || '')).join('|');
  if(key !== specViewKey){
    specViewKey = key;
    el.innerHTML =
      (studioOk
        ? '<button type="button" class="studio-toggle" data-view="__studio" ' +
          'title="Режим студии: автовыбор вида (T). Ручной клик по виду — временно, Shift+клик — зафиксировать">🎬 Студия</button>' +
          '<button type="button" class="studio-lock" data-view="__lock" ' +
          'title="Зафиксировать/снять фиксацию ручного вида (L)" hidden>🔓</button>' +
          '<button type="button" class="studio-freecam" data-view="__freecam" ' +
          'title="Свободная камера оператора (V): WASD/QE — полёт, мышь — обзор, колесо — зум; T — назад к авто">🎥 Оператор</button>' +
          '<button type="button" class="studio-instant" data-view="__instant" ' +
          'title="Мгновенный повтор последних 10 секунд (X)">⟲ −10 с</button>'
        : '') +
      '<button type="button" data-view="overview">Обзор</button>' +
      '<button type="button" data-view="leaders" title="Следить за лидером и ближайшей группой">Лидеры</button>' +
      racers.map((p, i) =>
        '<button type="button" data-view="' + p.userId + '" title="' +
        escapeHtml(p.name || 'Гонщик') + '">' + (i + 1) + '</button>').join('');
    el.querySelectorAll('button[data-view]').forEach(b => {
      b.addEventListener('click', (e) => {
        const view = b.dataset.view;
        if(view === '__studio'){ specStudioToggle(); return; }
        if(view === '__lock'){ specStudioLockToggle(); return; }
        if(view === '__freecam'){ specFreecamToggle(); return; }
        if(view === '__instant'){ specInstantToggle(); return; }
        specManualSelect(view, !!(e && e.shiftKey));
      });
    });
  }
  if(specViewMode !== 'overview' && specViewMode !== 'leaders' &&
     !/^gate:\d+$/.test(String(specViewMode)) &&
     !racers.some(p => String(p.userId) === String(specViewMode))){
    specViewMode = 'leaders';
    specCamOverview.userData.init = false;
  }
  const studioOn = specStudioOn();
  const last = studioOn ? specStudioLast : null;
  const shot = last ? last.shot : null;
  const override = !!(studioOn && last && last.manual);
  const locked = !!(override && last && last.locked);
  const studioBtn = el.querySelector('button[data-view="__studio"]');
  if(studioBtn){
    const leftMs = override && !locked ? Math.ceil((last.overrideLeftMs || 0) / 1000) : 0;
    studioBtn.textContent = studioOn
      ? (locked ? '🎬 Студия · 🔒'
        : (leftMs > 0 ? '🎬 Студия · ' + leftMs + 'с' : '🎬 Студия · авто'))
      : '🎬 Студия';
    studioBtn.classList.toggle('on', studioOn);
    studioBtn.classList.toggle('override', override && !locked);
    studioBtn.classList.toggle('locked', locked);
    studioBtn.title = !studioOn
      ? 'Включить режим студии: автовыбор самого интересного вида (T)'
      : (override
        ? 'Клик — вернуть автовыбор студии (T)'
        : 'Режим студии включён: авторежиссёр. Клик — выключить (T)');
  }
  const lockBtn = el.querySelector('button[data-view="__lock"]');
  if(lockBtn){
    lockBtn.hidden = !override;
    lockBtn.textContent = locked ? '🔒' : '🔓';
    lockBtn.classList.toggle('on', locked);
    lockBtn.title = locked
      ? 'Ручной вид зафиксирован — нажмите, чтобы вернуть временный override (L)'
      : 'Зафиксировать ручной вид (L / Shift+клик по виду)';
  }
  const freeBtn = el.querySelector('button[data-view="__freecam"]');
  if(freeBtn){
    freeBtn.classList.toggle('on', !!specFreecam.on);
    freeBtn.textContent = specFreecam.on ? '🎥 Оператор · вкл' : '🎥 Оператор';
  }
  const instBtn = el.querySelector('button[data-view="__instant"]');
  if(instBtn){
    instBtn.classList.toggle('on', !!specInstant.active);
    instBtn.textContent = specInstant.active ? '⟲ повтор…' : '⟲ −10 с';
  }
  el.querySelectorAll('button[data-view]').forEach(b => {
    if(b.dataset.view === '__studio' || b.dataset.view === '__lock') return;
    let sel;
    if(studioOn && !override && shot){
      const view = b.dataset.view;
      if(view === 'overview') sel = shot.kind === 'overview';
      else if(view === 'leaders') sel = shot.kind === 'leaders';
      else {
        const focusId = (shot.kind === 'fpv' || shot.kind === 'finish')
          ? String(shot.pilotId || (shot.ids && shot.ids[0]) || '')
          : '';
        sel = focusId === String(view);
      }
    } else {
      sel = String(b.dataset.view) === String(specViewMode);
    }
    b.classList.toggle('sel', sel);
  });
}

/* ---------- обзорная камера на всех гонщиков ---------- */
/* Центр/радиус группы и позиция камеры сглаживаются по времени: без этого
   камера «дрожала» — она каждый кадр наводилась на мгновенный центр
   ограничивающего бокса, который прыгает вместе с 20-герцовыми пакетами. */
const SPEC_CAM_AIM_TAU = 0.11;     /* с; точка взгляда */
const SPEC_CAM_RADIUS_TAU = 0.30;  /* с; масштаб группы (без «зума») */
const SPEC_CAM_POS_TAU = 0.09;     /* с; позиция камеры */
/* Медленный орбитальный дрейф обзорной камеры (±20° от диагонали): длинные
   обзорные планы не статичны, но направление остаётся предсказуемым. */
function specOverviewOfferDir(out, timeSec){
  const az = Math.PI / 4 + Math.sin(timeSec * 0.12) * 0.35;
  return out.set(Math.cos(az) * 0.778, 0.9, Math.sin(az) * 0.778);
}

function specGroundSegmentMax(tx, ty, tz, px, py, pz, minH, samples){
  const n = Math.max(1, Number(samples) || 5);
  let need = 0;
  for(let i = 1; i <= n; i++){
    const k = i / n;
    const x = tx + (px - tx) * k;
    const z = tz + (pz - tz) * k;
    need = Math.max(need, groundHeightAt(x, z) + minH);
  }
  return need;
}
function specOverviewCamera(racers, aspect, dt, opts){
  const st = specCamOverview.userData;
  const o = opts || {};
  const step = (dt > 0 && dt < 0.25) ? dt : (1 / 60);
  const orbitTime = Number.isFinite(Number(o.timeSec)) ? Number(o.timeSec) : performance.now() / 1000;
  const fov = Number.isFinite(Number(o.fov)) ? Number(o.fov) : 62;
  const heightMin = Number.isFinite(Number(o.heightMin)) ? Number(o.heightMin) : 1.2;
  const distMul = Number.isFinite(Number(o.distMul)) ? Number(o.distMul) : 2.25;
  if(!racers.length) return specIdleCamera(aspect);
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let count = 0;
  for(const p of racers){
    const pos = p.obj ? p.obj.position : p.targetPos;
    if(!pos) continue;
    count++;
    if(pos.x < minX) minX = pos.x; if(pos.x > maxX) maxX = pos.x;
    if(pos.y < minY) minY = pos.y; if(pos.y > maxY) maxY = pos.y;
    if(pos.z < minZ) minZ = pos.z; if(pos.z > maxZ) maxZ = pos.z;
  }
  if(!count) return specIdleCamera(aspect);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const cz = (minZ + maxZ) / 2;
  const radius = Math.max(9, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2);
  const dist = radius * distMul;

  if(!st.center) st.center = new THREE.Vector3();
  if(!st.init){
    st.center.set(cx, cy, cz);
    st.radius = radius;
    specOverviewOfferDir(_specCamV, orbitTime).normalize().multiplyScalar(dist);
    _specCamDesired.copy(st.center).add(_specCamV);
    _specCamDesired.y = Math.max(_specCamDesired.y, groundHeightAt(_specCamDesired.x, _specCamDesired.z) + heightMin);
    specCamOverview.position.copy(_specCamDesired);
    st.init = true;
  } else {
    const aC = 1 - Math.exp(-step / SPEC_CAM_AIM_TAU);
    st.center.x += (cx - st.center.x) * aC;
    st.center.y += (cy - st.center.y) * aC;
    st.center.z += (cz - st.center.z) * aC;
    const aR = 1 - Math.exp(-step / SPEC_CAM_RADIUS_TAU);
    st.radius += (radius - st.radius) * aR;
    specOverviewOfferDir(_specCamV, orbitTime).normalize().multiplyScalar(st.radius * distMul);
    _specCamDesired.copy(st.center).add(_specCamV);
    _specCamDesired.y = Math.max(_specCamDesired.y, groundHeightAt(_specCamDesired.x, _specCamDesired.z) + heightMin);
    const aP = 1 - Math.exp(-step / SPEC_CAM_POS_TAU);
    specCamOverview.position.lerp(_specCamDesired, aP);
  }
  const segMin = specGroundSegmentMax(st.center.x, st.center.y, st.center.z,
    specCamOverview.position.x, specCamOverview.position.y, specCamOverview.position.z, heightMin, 5);
  specCamOverview.position.y = Math.max(specCamOverview.position.y,
    groundHeightAt(specCamOverview.position.x, specCamOverview.position.z) + heightMin, segMin);
  specCamOverview.fov = fov;
  specCamOverview.aspect = aspect;
  specCamOverview.updateProjectionMatrix();
  specCamOverview.up.set(0, 1, 0);
  specCamOverview.lookAt(st.center.x, st.center.y + 1, st.center.z);
  return specCamOverview;
}

function specStudioPipVisible(W, H){
  /* PiP — это видео, а не операторский хром: в «эфире»/OBS он тоже нужен.
     Подпись PiP при этом скрыта стилями clean, чтобы не засорять кадр. */
  return W >= 900 && H >= 620;
}
function specStudioPipPilot(shot, racers){
  if(!shot) return null;
  if(shot.kind === 'gate'){
    /* ПиП у ворот — FPV лидера, а на фотофинише — FPV преследователя. */
    if(shot.reason === 'photo-finish' && shot.ids && shot.ids.length > 1){
      return specPilotById(racers, shot.ids[1]);
    }
    const gid = String(shot.pilotId || (shot.ids && shot.ids[0]) || '');
    return gid ? specPilotById(racers, gid) : null;
  }
  if(shot.kind !== 'battle') return null;
  const ids = studioFocusIds(shot);
  if(!ids.length) return null;
  /* В дуэли показываем FPV преследователя (второго в паре), а не лидера:
     основной вид уже показывает пару снаружи, а в FPV преследователя
     видно трассу впереди и лидера, к которому он приближается. */
  const id = ids.length > 1 ? ids[ids.length - 1] : ids[0];
  return specPilotById(racers, id);
}
/* Погоня за бортом: третье лицо, сглаженное по положению/ориентации. */
function specChaseCamera(p, aspect, dt){
  if(!p || !p.obj) return null;
  const obj = p.obj;
  /* Смещение «погони» — от путевого угла (рыскания), а не от полной
     ориентации: кувырки и бочки Acro больше не вращают камеру вокруг
     борта (DIR-03). */
  const q = obj.quaternion;
  const yaw = Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.z * q.z));
  _specChaseYawQ.setFromAxisAngle(_specChaseAxisY, yaw);
  _specChasePos.set(0, 2.05, -6.2).applyQuaternion(_specChaseYawQ).add(obj.position);
  _specChasePos.y = Math.max(_specChasePos.y, groundHeightAt(_specChasePos.x, _specChasePos.z) + 0.6);
  _specChaseTarget.set(0, 0.35, 2.8).applyQuaternion(_specChaseYawQ).add(obj.position);
  const st = specCamChase.userData;
  const id = String(p.userId);
  if(!st.target) st.target = new THREE.Vector3();
  if(!st.init || st.pilotId !== id){
    specCamChase.position.copy(_specChasePos);
    st.target.copy(_specChaseTarget);
    st.pilotId = id;
    st.init = true;
  } else {
    const step = (dt > 0 && dt < 0.25) ? dt : (1 / 60);
    const k = 1 - Math.exp(-step / 0.11);
    specCamChase.position.lerp(_specChasePos, k);
    st.target.lerp(_specChaseTarget, k);
  }
  specCamChase.aspect = aspect;
  specCamChase.updateProjectionMatrix();
  specCamChase.position.y = Math.max(specCamChase.position.y,
    groundHeightAt(specCamChase.position.x, specCamChase.position.z) + 0.6,
    specGroundSegmentMax(st.target.x, st.target.y, st.target.z,
      specCamChase.position.x, specCamChase.position.y, specCamChase.position.z, 0.6, 5));
  specCamChase.up.set(0, 1, 0);
  specCamChase.lookAt(st.target);
  specCamChase.updateMatrixWorld(true);
  return specCamChase;
}
/* Камера у ворот: сбоку от рамы, слегка до неё, с наведением на борт/ворота. */
function specGateCamera(gateIndex, targetPilot, aspect){
  const gates = levelGates || [];
  const idx = Math.max(0, Math.min(gates.length - 1, Number(gateIndex) || 0));
  let g = gates[idx];
  if(!g || !Array.isArray(g.pos)) g = gates.find(x => x && x.type === 'ring' && Array.isArray(x.pos)) || null;
  if(!g || !Array.isArray(g.pos)) return null;
  const yaw = Number(g.faceYaw) || 0;
  const r = Number(g.r) || 3;
  const side = ((idx % 2) ? -1 : 1) * (r + 5.4);
  const zoff = -3.2;
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const x = g.pos[0] + cos * side + sin * zoff;
  const z = g.pos[2] - sin * side + cos * zoff;
  const gy = groundHeightAt(x, z);
  const baseY = Math.max((Number(g.pos[1]) || 0) + 0.4, gy + 1.6);
  const y = Math.max(baseY,
    specGroundSegmentMax(g.pos[0], (Number(g.pos[1]) || 0) + 0.4, g.pos[2], x, baseY, z, 0.9, 4));
  specCamGate.position.set(x, y, z);
  _specGateTarget.set(g.pos[0], Number(g.pos[1]) || 0, g.pos[2]);
  if(targetPilot && targetPilot.obj){
    const pp = targetPilot.obj.position;
    const d2 = pp.distanceToSquared(specCamGate.position);
    if(d2 < 75 * 75){
      const k = d2 < 22 * 22 ? 0.65 : 0.45;
      _specGateTarget.lerp(pp, k);
    }
  }
  specCamGate.aspect = aspect;
  specCamGate.updateProjectionMatrix();
  specCamGate.up.set(0, 1, 0);
  specCamGate.lookAt(_specGateTarget);
  specCamGate.updateMatrixWorld(true);
  return specCamGate;
}
/* Картинка-в-картинке: FPV лидера дуэли поверх основного обзора пары. */
function renderStudioPip(shot, racers){
  const W = innerWidth, H = innerHeight;
  if(!specStudioPipVisible(W, H) || !shot || (shot.kind !== 'battle' && shot.kind !== 'gate')) return;
  if(specFrameEma > 0.034){
    specPipSkipFlag = !specPipSkipFlag;
    if(specPipSkipFlag) return;
  }
  const p = specStudioPipPilot(shot, racers);
  if(!p || !p.obj) return;
  if(Number(p.linkLoss) > 0.3) return;
  if(!specApplyCamera(specCamPip, p)) return;
  specCamPip.aspect = STUDIO_PIP_W / STUDIO_PIP_H;
  specCamPip.updateProjectionMatrix();
  const x = W - STUDIO_PIP_RIGHT - STUDIO_PIP_W;
  const y = STUDIO_PIP_BOTTOM;
  renderer.setScissorTest(true);
  renderer.setViewport(x, y, STUDIO_PIP_W, STUDIO_PIP_H);
  renderer.setScissor(x, y, STUDIO_PIP_W, STUDIO_PIP_H);
  const was = p.obj.visible;
  p.obj.visible = false;
  renderer.render(scene, specCamPip);
  p.obj.visible = was;
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, W, H);
  specStudioMetrics.pipFrames += 1;
}
/* BD-07: split-screen дуэли 50/50 для фотофиниша (два FPV через scissor). */
function renderSplitPilots(a, b, dt){
  const W = innerWidth, H = innerHeight;
  const horizontal = W >= H * 1.15;
  renderer.setScissorTest(true);
  const draw = (cam, p, x, y, w, h) => {
    if(!p || !p.obj || !specApplyCamera(cam, p)) return;
    cam.aspect = w / h;
    cam.updateProjectionMatrix();
    renderer.setViewport(x, y, w, h);
    renderer.setScissor(x, y, w, h);
    const was = p.obj.visible;
    p.obj.visible = false;
    renderer.render(scene, cam);
    p.obj.visible = was;
  };
  if(horizontal){
    const hw = Math.floor(W / 2);
    draw(specCamL, a, 0, 0, hw, H);
    draw(specCamR, b, hw, 0, W - hw, H);
  } else {
    const hh = Math.floor(H / 2);
    draw(specCamL, a, 0, hh, W, H - hh);
    draw(specCamR, b, 0, 0, W, hh);
  }
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, W, H);
  specLastProgramCam = specCamL;
}
function renderDirector(dt){
  const W = innerWidth, H = innerHeight;
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, W, H);
  /* Задержка эфира: на кадр подменяем позы историей, затем возвращаем live
     (HUD/интерполяция сети/решения студии не должны видеть подмену). */
  const delaySaved = specDelayApply();
  try {
  /* Свободная камера оператора (V): рендер с ручной камеры, студия ждёт. */
  if(specFreecam.on){ renderFreecam(dt); return; }
  specFrameEma = specFrameEma * 0.9 + Math.max(0.001, Math.min(0.25, Number(dt) || 0.016)) * 0.1;
  specStudioMetrics.frames += 1;
  /* Мгновенный повтор −10 с: подменяем позы на записанные из кольцевого
     буфера (чисто клиентски), камеры/планы работают по этим позам. */
  specInstantApply();
  const racers = specRacers();
  const shot = specStudioEffectiveShot();
  let fpvPilot = null;
  let chasePilot = null;
  let chaseCam = null;
  let gateShot = null;
  let gateCam = null;
  let group = null;
  let splitPair = null;
  let overviewOpts = null;
  let cutKey = '';
  if(shot){
    const shotPilotId = String(shot.pilotId || (shot.ids && shot.ids[0]) || '');
    if(shot.kind === 'fpv' || shot.kind === 'finish'){
      cutKey = 'studio:' + shot.kind + ':' + shotPilotId;
      const p = racers.find(x => String(x.userId) === shotPilotId);
      if(p && specApplyCamera(specCamDirector, p)) fpvPilot = p;
      else group = racers;
    } else if(shot.kind === 'chase'){
      cutKey = 'studio:chase:' + shotPilotId;
      const p = racers.find(x => String(x.userId) === shotPilotId);
      const cam = p ? specChaseCamera(p, W / H, dt) : null;
      if(p && cam){ chasePilot = p; chaseCam = cam; }
      else group = racers;
    } else if(shot.kind === 'gate'){
      cutKey = 'studio:gate:' + (Number(shot.gateIndex) || 0) + ':' + shotPilotId;
      if(shot.reason === 'photo-finish' && (shot.ids || []).length >= 2
        && specTune.splitScreen !== false && specFrameEma <= 0.028){
        const ids = shot.ids.map(String);
        const a = racers.find(p => p && p.obj && String(p.userId) === ids[0]);
        const b = racers.find(p => p && p.obj && String(p.userId) === ids[1]);
        if(a && b){
          splitPair = { a, b };
          cutKey = 'studio:split:' + ids.join(',');
        }
      }
      if(!splitPair){
        const p = racers.find(x => String(x.userId) === shotPilotId) || null;
        const cam = specGateCamera(shot.gateIndex, p, W / H);
        if(cam){ gateShot = shot; gateCam = cam; }
        else group = racers;
      }
    } else if(shot.kind === 'leaders' || shot.kind === 'battle'){
      cutKey = 'studio:' + shot.kind + ':' +
        (shot.kind === 'battle' ? shot.key : String(shot.reason || 'leaders'));
      const ids = new Set((shot.ids && shot.ids.length ? shot.ids : studioFocusIds(shot)).map(String));
      const list = racers.filter(p => p && p.obj && ids.has(String(p.userId)));
      group = list.length ? list : racers;
    } else if(shot.kind === 'grid'){
      cutKey = 'studio:grid';
      group = racers;
      overviewOpts = { heightMin: 1.5, fov: 62 };
    } else if(shot.kind === 'podium'){
      cutKey = 'studio:podium:' + (shot.ids || []).join(',');
      const ids = new Set((shot.ids || []).map(String));
      const list = racers.filter(p => p && p.obj && ids.has(String(p.userId)));
      group = list.length ? list : racers;
      overviewOpts = { fov: 45, heightMin: 2.2, distMul: 1.9 };
    } else {
      cutKey = 'studio:overview:' + String(shot.reason || 'overview');
      group = racers;
    }
  } else {
    cutKey = 'manual:' + String(specViewMode);
    if(specViewMode === 'leaders'){
      const g = specLeaderGroup(racers);
      group = g.length ? g : racers;
    } else if(/^gate:\d+$/.test(String(specViewMode))){
      const gi = Number(String(specViewMode).slice(5)) || 0;
      const rows = netRaceSortRows();
      const lead = rows.map(r => racers.find(p => String(p.userId) === String(r.id))).find(Boolean) || null;
      const cam = specGateCamera(gi, lead, W / H);
      if(cam){ gateShot = { kind: 'gate', gateIndex: gi, pilotId: lead ? String(lead.userId) : '' }; gateCam = cam; }
      else group = racers;
    } else {
      const selected = (specViewMode !== 'overview')
        ? racers.find(p => String(p.userId) === String(specViewMode))
        : null;
      if(selected && specApplyCamera(specCamDirector, selected)) fpvPilot = selected;
      else group = racers;
    }
  }
  if(cutKey !== specRenderedCutKey){
    specRenderedCutKey = cutKey;
    specCamOverview.userData.init = false;
  }
  if(splitPair){
    renderSplitPilots(splitPair.a, splitPair.b, dt);
    return;
  }
  if(fpvPilot){
    specCamDirector.aspect = W / H;
    specCamDirector.updateProjectionMatrix();
    const was = fpvPilot.obj ? fpvPilot.obj.visible : true;
    if(fpvPilot.obj) fpvPilot.obj.visible = false;
    specLastProgramCam = specCamDirector;
    renderer.render(scene, specCamDirector);
    if(fpvPilot.obj) fpvPilot.obj.visible = was;
    return;
  }
  if(chasePilot && chaseCam){
    specLastProgramCam = chaseCam;
    renderer.render(scene, chaseCam);
    return;
  }
  if(gateShot && gateCam){
    specLastProgramCam = gateCam;
    renderer.render(scene, gateCam);
    if(shot && shot.kind === 'gate') renderStudioPip(shot, racers);
    return;
  }
  const overviewCam = specOverviewCamera(group && group.length ? group : racers, W / H, dt, overviewOpts);
  specLastProgramCam = overviewCam;
  renderer.render(scene, overviewCam);
  if(shot && (shot.kind === 'battle' || shot.kind === 'gate')) renderStudioPip(shot, racers);
  } finally {
    specDelayRestore(delaySaved);
  }
}

/* ---------- свободная камера оператора и мгновенный повтор ---------- */
function specFreecamToggle(){
  if(!specStudioSupported()) return;
  const on = !specFreecam.on;
  specFreecam.on = on;
  if(on){
    specCamFree.position.copy(camera.position);
    const dir = new THREE.Vector3();
    camera.getWorldDirection(dir);
    specFreecam.yaw = Math.atan2(-dir.x, -dir.z);
    specFreecam.pitch = Math.asin(Math.max(-1, Math.min(1, dir.y)));
    specFreecam.fov = 70;
    specFreecamDrag = null;
    studioManualView(specStudio, '__freecam', performance.now(), false);
  } else {
    studioClearOverride(specStudio);
    specFreecamDrag = null;
  }
  specStudioHudKey = '';
  specLastHud = 0;
  specHudUpdate(performance.now());
}
function renderFreecam(dt){
  const step = (dt > 0 && dt < 0.25) ? dt : (1 / 60);
  const speed = ((keys['ShiftLeft'] || keys['ShiftRight']) ? 30 : 11) * step;
  const f = (keys['KeyW'] ? 1 : 0) - (keys['KeyS'] ? 1 : 0);
  const s = (keys['KeyD'] ? 1 : 0) - (keys['KeyA'] ? 1 : 0);
  const v = (keys['KeyE'] ? 1 : 0) - (keys['KeyQ'] ? 1 : 0);
  const cy = Math.cos(specFreecam.yaw), sy = Math.sin(specFreecam.yaw);
  const cp = Math.cos(specFreecam.pitch), sp = Math.sin(specFreecam.pitch);
  specCamFree.position.x += (-sy * f + cy * s) * speed;
  specCamFree.position.z += (-cy * f - sy * s) * speed;
  specCamFree.position.y += (sp * f + v) * speed;
  const gy = groundHeightAt(specCamFree.position.x, specCamFree.position.z);
  if(specCamFree.position.y < gy + 0.5) specCamFree.position.y = gy + 0.5;
  specCamFree.rotation.order = 'YXZ';
  specCamFree.rotation.set(specFreecam.pitch, specFreecam.yaw, 0);
  specCamFree.fov = specFreecam.fov;
  specCamFree.aspect = innerWidth / Math.max(1, innerHeight);
  specCamFree.updateProjectionMatrix();
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, innerWidth, innerHeight);
  specLastProgramCam = specCamFree;
  renderer.render(scene, specCamFree);
}
addEventListener('pointerdown', (e) => {
  if(!specFreecam.on) return;
  if(e.target && e.target.closest && e.target.closest('#specHud, #studioOverlay, #hud, #legend')) return;
  specFreecamDrag = { id: e.pointerId, x: e.clientX, y: e.clientY };
});
addEventListener('pointermove', (e) => {
  if(!specFreecam.on || !specFreecamDrag || e.pointerId !== specFreecamDrag.id) return;
  const dx = e.clientX - specFreecamDrag.x;
  const dy = e.clientY - specFreecamDrag.y;
  specFreecamDrag.x = e.clientX;
  specFreecamDrag.y = e.clientY;
  specFreecam.yaw -= dx * 0.0032;
  specFreecam.pitch = Math.max(-1.35, Math.min(1.35, specFreecam.pitch - dy * 0.0032));
});
addEventListener('pointerup', (e) => {
  if(specFreecamDrag && e.pointerId === specFreecamDrag.id) specFreecamDrag = null;
});
addEventListener('wheel', (e) => {
  if(!specFreecam.on) return;
  if(e.target && e.target.closest && e.target.closest('#specHud, #studioOverlay, #hud, #legend')) return;
  specFreecam.fov = Math.max(30, Math.min(100, specFreecam.fov + Math.sign(e.deltaY) * 4));
}, { passive: true });

function specRingRecord(p, now){
  if(!p) return;
  /* Источник — сетевые targetPos/targetQuat: их не подменяет ни интерполяция,
     ни мгновенный повтор (STU-06), поэтому буфер всегда хранит живой полёт. */
  const pos = (p.targetPos && Number.isFinite(p.targetPos.x)) ? p.targetPos : (p.obj ? p.obj.position : null);
  const q = p.targetQuat || (p.obj ? p.obj.quaternion : null);
  if(!pos || !q) return;
  const lp = p._specRingLastPos, lq = p._specRingLastQ;
  let moved = false;
  if(!lp || !lq){
    moved = true;
  } else {
    const dx = pos.x - lp.x, dy = pos.y - lp.y, dz = pos.z - lp.z;
    const dot = Math.abs(q.x*lq.x + q.y*lq.y + q.z*lq.z + q.w*lq.w);
    moved = (dx*dx + dy*dy + dz*dz) > 1e-6 || dot < 0.9999;
  }
  const key = String(p.userId);
  let ring = specRing.get(key);
  if(!ring){ ring = []; specRing.set(key, ring); }
  const lastT = ring.length ? ring[ring.length-1][0] : 0;
  /* Program-clock (BD-01): хвост [prog, flags, raceMs] в кольце задержки. */
  const rr = netRace.results.get(Number(p.userId)) || netRace.results.get(p.userId) || null;
  const prog = rr ? Number(rr.prog) || 0 : 0;
  const flags = rr ? ((rr.done ? 1 : 0) | (rr.failed ? 2 : 0)) : 0;
  const raceMs = rr ? Math.max(0, Math.round((Number(rr.time) || 0) * 1000)) : 0;
  const last = ring.length ? ring[ring.length - 1] : null;
  const metaChanged = !last || Number(last[8]) !== prog || Number(last[9]) !== flags || Number(last[10]) !== raceMs;
  /* Стики (хвост 11..14: lx, ly, rx, ry) в кольце задержки/мгновенного повтора.
     Записываем только свежие данные; старые записи без стиков остаются 11-элементными. */
  const sticks = specLiveSticks(p, now);
  const lastSt = (last && last.length >= 15)
    ? { lx: Number(last[11]), ly: Number(last[12]), rx: Number(last[13]), ry: Number(last[14]) }
    : null;
  const sticksChanged = sticks
    ? (!lastSt || lastSt.lx !== sticks.lx || lastSt.ly !== sticks.ly
      || lastSt.rx !== sticks.rx || lastSt.ry !== sticks.ry)
    : !!lastSt;
  if(!moved && !metaChanged && !sticksChanged){
    /* Неподвижный, но живой борт: heartbeat раз в 250 мс, чтобы задержка
       и повтор не считали висение обрывом. Свежесть связи ведём отдельно
       по _specPoseAt (обновляется только при реальном движении). */
    if(now - lastT < 250) return;
  } else if((moved || sticksChanged) && !metaChanged && !p.nearGate && lastT && now - lastT < 40){
    /* Децимация до 25 Гц (BD-19): 20 с кольца ≈ 500 выборок на борт. */
    return;
  } else if(moved){
    p._specRingLastPos = pos.clone ? pos.clone() : { x: pos.x, y: pos.y, z: pos.z };
    p._specRingLastQ = q.clone ? q.clone() : { x: q.x, y: q.y, z: q.z, w: q.w };
    p._specPoseAt = now;
  }
  if(!moved && metaChanged){
    p._specRingLastPos = pos.clone ? pos.clone() : { x: pos.x, y: pos.y, z: pos.z };
    p._specRingLastQ = q.clone ? q.clone() : { x: q.x, y: q.y, z: q.z, w: q.w };
  }
  const row = [
    now,
    Math.round(pos.x * 100) / 100, Math.round(pos.y * 100) / 100, Math.round(pos.z * 100) / 100,
    Math.round(q.x * 1000) / 1000, Math.round(q.y * 1000) / 1000,
    Math.round(q.z * 1000) / 1000, Math.round(q.w * 1000) / 1000,
    prog, flags, raceMs,
  ];
  if(sticks) row.push(sticks.lx, sticks.ly, sticks.rx, sticks.ry);
  ring.push(row);
  while(ring.length && ring[0][0] < now - SPEC_RING_MS) ring.shift();
  if(ring.length > 1200) ring.splice(0, ring.length - 1200);
}
/* Борт без свежих данных дольше 2.5 с: его поза «заморожена», в эфире его
   скрываем и не даём авто выбирать его крупным планом. */
const SPEC_STALE_MS = 2500;
function specPilotStale(p, now){
  const at = p && (p._specNetAt || p._specPoseAt);
  return !!(at && now - at > SPEC_STALE_MS);
}
/* Высокочастотная запись кольцевого буфера (каждый кадр наблюдателя):
   нужна для плавной задержки эфира и повторов. */
function specRingTick(now){
  if(!netSpectator) return;
  for(const p of specRacers()) specRingRecord(p, now);
}
/* Задержка эфира 0–8 с: позы бортов на время рендера берутся из истории на
   now-delay; HUD, таблица и интерполяция сети остаются live. Возвращает
   снимок живых поз для восстановления после кадра (не портим netInterpPeers). */
function specDelayApply(){
  if(!(specDelayMs > 0) || specInstant.active) return null;
  const now = performance.now();
  const tTarget = now - specDelayMs;
  const saved = [];
  for(const p of specRacers()){
    if(!p.obj) continue;
    const stale = specPilotStale(p, now);
    const ring = specRing.get(String(p.userId));
    const pose = (!stale && ring && ring.length >= 2) ? sampleAt(ring, tTarget, 2000) : null;
    if(!stale && !pose) continue;
    const o = p.obj;
    saved.push([
      o, o.position.x, o.position.y, o.position.z,
      o.quaternion.x, o.quaternion.y, o.quaternion.z, o.quaternion.w,
      o.visible,
    ]);
    if(stale){ o.visible = false; continue; }
    o.position.set(pose.x, pose.y, pose.z);
    o.quaternion.set(pose.qx, pose.qy, pose.qz, pose.qw);
  }
  return saved;
}
function specDelayRestore(saved){
  for(const s of saved || []){
    const o = s[0];
    o.position.set(s[1], s[2], s[3]);
    o.quaternion.set(s[4], s[5], s[6], s[7]);
    o.visible = s[8] !== false;
  }
}
function specInstantRestore(){
  if(specInstant.savedVis){
    for(const p of specRacers()){
      const was = specInstant.savedVis.get(String(p.userId));
      if(p.obj && was != null) p.obj.visible = was;
      /* Возвращаем live-позу из сетевых target-полей, чтобы после повтора
         борт не «выплывал» из прошлого кадра через интерполяцию. */
      if(p.obj && p.targetPos && Number.isFinite(p.targetPos.x)) p.obj.position.copy(p.targetPos);
      if(p.obj && p.targetQuat) p.obj.quaternion.copy(p.targetQuat);
    }
  }
  specInstant.snaps = null;
  specInstant.savedVis = null;
  specInstant.label = '';
  specInstant.tPlay = 0;
  specReplayFrameSync();
}
function specReplayFrameSync(){
  const el = document.getElementById('studioReplayFrame');
  if(!el) return;
  el.hidden = !specInstant.active;
  const span = el.querySelector('span');
  if(span && specInstant.active){
    const sp = Math.round((Number(specInstant.speed) || 1) * 100) / 100;
    span.textContent = '⟲ REPLAY' + (sp !== 1 ? ' · ' + sp + '×' : '')
      + (specInstant.label ? ' · ' + specInstant.label : '');
  }
}
function specInstantStart(fromMs, toMs, speed, label){
  if(specInstant.active) specInstantRestore();
  const snaps = new Map();
  for(const p of specRacers()){
    const ring = specRing.get(String(p.userId));
    if(ring && ring.length >= 2) snaps.set(String(p.userId), ring.slice());
  }
  if(!snaps.size) return false;
  specInstant.active = true;
  specInstant.fromMs = Math.max(0, Number(fromMs) || 0);
  specInstant.toMs = Math.max(specInstant.fromMs + 100, Number(toMs) || 0);
  specInstant.startWall = performance.now();
  specInstant.tPlay = specInstant.fromMs;
  specInstant.speed = Math.max(0.1, Math.min(4, Number(speed) || 1));
  specInstant.snaps = snaps;
  specInstant.label = String(label || '');
  specInstant.savedVis = new Map();
  for(const p of specRacers()) specInstant.savedVis.set(String(p.userId), !!(p.obj && p.obj.visible));
  specLastHud = 0;
  specReplayFrameSync();
  return true;
}
function specInstantToggle(){
  if(!specStudioSupported()) return;
  if(specInstant.active){
    specInstant.active = false;
    specInstantRestore();
    specLastHud = 0;
    return;
  }
  const nowMs = performance.now();
  specInstantStart(nowMs - SPEC_INSTANT_MS, nowMs, 1);
}
/* Повтор момента события ленты: клик по событию перематывает эфир на него,
   если момент ещё жив в кольцевом буфере (окно ~20 с). */
function specInstantReplayClock(clockMs, label){
  if(!specStudioSupported() || !netRace.startedAt) return false;
  if(specInstant.active){ specInstant.active = false; specInstantRestore(); }
  const now = performance.now();
  const wall = netRace.startedAt + Math.max(0, Number(clockMs) || 0);
  const ringStart = now - SPEC_RING_MS + 300;
  const to = Math.min(now, wall + 500);
  if(to <= ringStart) return false;
  const from = Math.max(ringStart, Math.min(to - 800, wall - 1800));
  const ok = specInstantStart(from, to, 1, label);
  specLastHud = 0;
  return ok;
}
function specInstantApply(){
  if(!specInstant.active) return;
  const wall = performance.now();
  const tPlay = specInstant.fromMs + (wall - specInstant.startWall) * (specInstant.speed || 1);
  specInstant.tPlay = tPlay;
  if(tPlay >= specInstant.toMs){
    specInstant.active = false;
    specInstantRestore();
    specLastHud = 0;
    return;
  }
  for(const p of specRacers()){
    const snap = specInstant.snaps && specInstant.snaps.get(String(p.userId));
    if(!snap || !p.obj) continue;
    if(specPilotStale(p, wall)){ p.obj.visible = false; continue; }
    const pose = sampleAt(snap, tPlay, 900);
    if(!pose){ p.obj.visible = false; continue; }
    p.obj.visible = true;
    p.obj.position.set(pose.x, pose.y, pose.z);
    p.obj.quaternion.set(pose.qx, pose.qy, pose.qz, pose.qw);
  }
}

function specHudBuild(){
  if(!specHudEl || specHudBuilt) return;
  specTableLastHtml = '';
  specTableLast = 0;
  specStudioLastRowKey = '';
  specHudEl.innerHTML =
    '<div class="spec-top">' +
      '<span class="spec-badge" id="specBadge">НАБЛЮДАТЕЛЬ · ПАРНАЯ ГОНКА</span>' +
      '<span id="specTrackName" class="spec-track"></span>' +
      '<span id="specClock" class="spec-clock">0.0 с</span>' +
      '<span id="specFinish" class="spec-finish">финиш 0/2</span>' +
      '<span class="spec-views" id="specViews"></span>' +
      '<button type="button" id="specLayoutBtn" class="spec-btn" title="Раскладка студии: полный / компактный / чистый эфир (B)">Вид: полный</button>' +
      '<button type="button" id="specMenuBtn" class="spec-btn">Панель</button>' +
      '<button type="button" id="specLeaveBtn" class="spec-btn spec-exit">Выйти</button>' +
    '</div>' +
    '<div class="spec-half spec-left">' +
      '<div class="spec-label"><b id="specNameL">—</b><i id="specStateL">Ожидание гонщика</i></div>' +
      '<div class="spec-stats" id="specStatsL"></div>' +
    '</div>' +
    '<div class="spec-half spec-right">' +
      '<div class="spec-label"><b id="specNameR">—</b><i id="specStateR">Ожидание гонщика</i></div>' +
      '<div class="spec-stats" id="specStatsR"></div>' +
    '</div>' +
    '<div class="spec-divider"></div>' +
    '<div class="spec-table" id="specTable">' +
      '<div class="spec-table-title">ГОНЩИКИ</div>' +
      '<div class="spec-table-head">' +
        '<span>#</span><span>Гонщик</span><span>М</span><span>Ворота</span>' +
        '<span>Время</span><span class="st-h-gap">Отст.</span>' +
        '<span class="st-h-speed">Скор.</span><span class="st-h-alt">Выс.</span><span>Статус</span>' +
      '</div>' +
      '<div id="specTableBody"></div>' +
    '</div>' +
    '<div class="spec-map-box" id="specMapBox">' +
      '<div class="spec-map-title" id="specMapTitle">КАРТА ТРАССЫ</div>' +
      '<canvas id="specMap" width="220" height="220"></canvas>' +
      '<div class="spec-map-legend" id="specMapLegend"></div>' +
    '</div>' +
    '<div class="studio-overlay" id="studioOverlay">' +
      '<div class="studio-context" id="studioContext"></div>' +
      '<div class="studio-feed-tools">' +
        '<button type="button" class="spec-btn" id="studioFeedBtn" title="Фильтр ленты событий: все / только крупные">Лента: все</button>' +
        '<button type="button" class="spec-btn" id="studioSoundBtn" title="Звуковые сигналы событий (по клику включаются)">🔇 Звук</button>' +
        '<button type="button" class="spec-btn" id="studioTuneBtn" title="Пульт режиссёра: напор, удержание, порог, задержка эфира, пресеты камер, экспорт">⚙ Пульт</button>' +
      '</div>' +
      '<div class="studio-tune" id="studioTune" hidden>' +
        '<span class="studio-tune-presets">' +
          '<button type="button" class="spec-btn st-preset" data-preset="calm" title="Спокойный темп: длинные планы, реже склейки">Спокойный</button>' +
          '<button type="button" class="spec-btn st-preset" data-preset="normal" title="Стандартный темп">Стандарт</button>' +
          '<button type="button" class="spec-btn st-preset" data-preset="dynamic" title="Динамичный темп: короче удержание, чаще склейки">Динамичный</button>' +
        '</span>' +
        '<label>Напор<input type="range" id="stAggr" min="0" max="1" step="0.05" value="0.5"></label>' +
        '<label>Удерж.<input type="range" id="stHold" min="1500" max="8000" step="500" value="4000"></label>' +
        '<label>Порог<input type="range" id="stMargin" min="0.05" max="0.5" step="0.01" value="0.18"></label>' +
        '<label>Эфир −с<input type="range" id="stDelay" min="0" max="8" step="0.5" value="0"></label>' +
        '<span class="studio-tune-cams">' +
          '<button type="button" class="spec-btn st-cam" data-cam="1" title="Клик — применить пресет камеры, Shift+клик — сохранить текущую">Кам 1</button>' +
          '<button type="button" class="spec-btn st-cam" data-cam="2" title="Клик — применить пресет камеры, Shift+клик — сохранить текущую">Кам 2</button>' +
          '<button type="button" class="spec-btn st-cam" data-cam="3" title="Клик — применить пресет камеры, Shift+клик — сохранить текущую">Кам 3</button>' +
        '</span>' +
        '<span class="studio-tune-export">' +
          '<button type="button" class="spec-btn" id="studioExpJson" title="Скачать протокол эфира (шоты + события) JSON">⤓ JSON</button>' +
          '<button type="button" class="spec-btn" id="studioExpCsv" title="Скачать шот-лист CSV с таймкодами">⤓ CSV</button>' +
        '</span>' +
      '</div>' +
      '<div class="studio-desk" id="studioDesk" hidden>' +
        '<div class="studio-desk-row">' +
          '<span class="studio-desk-tag">ПУЛЬТ</span>' +
          '<button type="button" class="spec-btn" id="studioDeskNext" title="Следующий план в превью (P)">Превью ▸ P</button>' +
          '<button type="button" class="spec-btn primary" id="studioDeskTake" title="Взять превью в эфир (Enter)">TAKE ⏎</button>' +
          '<button type="button" class="spec-btn" id="studioDeskAuto" title="Автоперехваты событий">Авто: вкл</button>' +
          '<span class="studio-desk-preview" id="studioDeskPreview">—</span>' +
        '</div>' +
        '<div class="studio-desk-rundown" id="studioDeskRundown"></div>' +
        '<div class="studio-desk-shots" id="studioDeskShots"></div>' +
      '</div>' +
      '<div class="studio-feed" id="studioFeed"></div>' +
      '<div class="studio-ticker" id="studioTicker" hidden></div>' +
      '<div class="studio-card" id="studioCard">' +
        '<div class="studio-card-head">' +
          '<span class="studio-card-tag" id="studioTag">СТУДИЯ</span>' +
          '<span class="studio-card-title" id="studioCardTitle"></span>' +
        '</div>' +
        '<div class="studio-card-body" id="studioCardBody"></div>' +
      '</div>' +
    '</div>' +
    '<div class="studio-pip-label" id="studioPipLabel">' +
      '<span>FPV · ПРЕСЛЕДОВАТЕЛЬ</span><b id="studioPipName"></b>' +
      '<div class="studio-pip-sticks" id="studioPipSticks" hidden>' + specStickPadsMarkup() + '</div>' +
    '</div>' +
    '<div class="studio-replay-frame" id="studioReplayFrame" hidden><span>⟲ REPLAY</span></div>' +
    '<div class="studio-debug" id="studioDebug" hidden></div>';
  specMapCanvas = document.getElementById('specMap');
  specMapCtx = specMapCanvas ? specMapCanvas.getContext('2d') : null;
  if(specMapCanvas) specMapCanvas.addEventListener('click', (e) => {
    const rect = specMapCanvas.getBoundingClientRect();
    if(!rect.width || !rect.height) return;
    const x = (e.clientX - rect.left) * (SPEC_MAP_PX / rect.width);
    const y = (e.clientY - rect.top) * (SPEC_MAP_PX / rect.height);
    specMapClickAt(x, y);
  });
  specMapLegendKey = '';
  specViewKey = '';
  const menu = document.getElementById('specMenuBtn');
  if(menu) menu.addEventListener('click', ()=>{
    if(COMP_ADMIN_PAGE){ compBoardOpen = true; compAdminRender(netRoom.comp, netRoom.compSelf); }
    else openNetModal();
  });
  const layoutBtn = document.getElementById('specLayoutBtn');
  if(layoutBtn) layoutBtn.addEventListener('click', specStudioCycleLayout);
  const feedBtn = document.getElementById('studioFeedBtn');
  if(feedBtn) feedBtn.addEventListener('click', ()=>{
    specFeedMajorOnly = !specFeedMajorOnly;
    feedBtn.textContent = specFeedMajorOnly ? 'Лента: крупные' : 'Лента: все';
    specStudioHudKey = '';
    specLastHud = 0;
  });
  const soundBtn = document.getElementById('studioSoundBtn');
  if(soundBtn) soundBtn.addEventListener('click', ()=>{
    specSoundOn = !specSoundOn;
    soundBtn.textContent = specSoundOn ? '🔊 Звук' : '🔇 Звук';
    if(specSoundOn) specSoundBeep('lead');
  });
  /* Пульт режиссёра: ползунки настроек, задержка эфира, пресеты камер, экспорт. */
  const tuneBtn = document.getElementById('studioTuneBtn');
  if(tuneBtn) tuneBtn.addEventListener('click', ()=>{
    const panel = document.getElementById('studioTune');
    if(panel) panel.hidden = !panel.hidden;
  });
  const bindTuneRange = (id, setter) => {
    const el = document.getElementById(id);
    if(!el) return;
    el.addEventListener('input', () => {
      setter(Number(el.value));
      studioTuneApply();
      studioTuneSave();
    });
  };
  bindTuneRange('stAggr', (v) => { specTune.aggression = v; });
  bindTuneRange('stHold', (v) => { specTune.minHoldMs = v; });
  bindTuneRange('stMargin', (v) => { specTune.margin = v; });
  bindTuneRange('stDelay', (v) => { specTune.delayMs = v; });
  const tempoPresets = {
    calm: { aggression: 0.3, minHoldMs: 6000, margin: 0.3 },
    normal: { aggression: 0.5, minHoldMs: 4000, margin: 0.18 },
    dynamic: { aggression: 0.8, minHoldMs: 2500, margin: 0.12 },
  };
  document.querySelectorAll('#studioTune .st-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = tempoPresets[btn.dataset.preset];
      if(!p) return;
      specTune.aggression = p.aggression;
      specTune.minHoldMs = p.minHoldMs;
      specTune.margin = p.margin;
      studioTuneApply();
      studioTuneSave();
    });
  });
  document.querySelectorAll('#studioTune .st-cam').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const n = Number(btn.dataset.cam);
      if(e.shiftKey){
        specCamPresetSave(n);
        btn.textContent = 'Кам ' + n + ' ✓';
        setTimeout(() => { btn.textContent = 'Кам ' + n; }, 900);
      } else {
        specCamPresetApply(n);
      }
    });
  });
  const expJson = document.getElementById('studioExpJson');
  if(expJson) expJson.addEventListener('click', specStudioExportJson);
  const expCsv = document.getElementById('studioExpCsv');
  if(expCsv) expCsv.addEventListener('click', specStudioExportCsv);
  const deskNext = document.getElementById('studioDeskNext');
  if(deskNext) deskNext.addEventListener('click', () => specDeskCyclePreview(1));
  const deskTake = document.getElementById('studioDeskTake');
  if(deskTake) deskTake.addEventListener('click', specDeskTake);
  const deskAuto = document.getElementById('studioDeskAuto');
  if(deskAuto) deskAuto.addEventListener('click', () => {
    specDesk.autoTake = !specDesk.autoTake;
    deskAuto.textContent = specDesk.autoTake ? 'Авто: вкл' : 'Авто: выкл';
  });
  const deskRundown = document.getElementById('studioDeskRundown');
  if(deskRundown) deskRundown.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('button[data-bit]') : null;
    if(!b) return;
    studioArmBit(specStudio, b.dataset.bit, performance.now());
    specStudioHudKey = '';
    specLastHud = 0;
  });
  const deskShots = document.getElementById('studioDeskShots');
  if(deskShots) deskShots.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('button[data-tin]') : null;
    if(!b) return;
    specInstantReplayClock(Number(b.dataset.tin) || 0, b.title || '');
  });
  const feedList = document.getElementById('studioFeed');
  if(feedList) feedList.addEventListener('click', (e) => {
    const row = e.target && e.target.closest ? e.target.closest('.studio-event') : null;
    if(!row) return;
    specInstantReplayClock(Number(row.dataset.clock) || 0);
  });
  studioTuneApply();
  const leave = document.getElementById('specLeaveBtn');
  if(leave) leave.addEventListener('click', ()=>{
    if(COMP_ADMIN_PAGE) compCloseRequest();
    else netLeave();
  });
  if(leave && (COMP_VIEWER || (netRoom.compSelf && netRoom.compSelf.observer))) leave.hidden = true;
  specHudBuilt = true;
  specStudioApplyLayout();
}

function specPaneUpdate(side, p, rows, total){
  const nameEl = document.getElementById('specName' + side);
  const stateEl = document.getElementById('specState' + side);
  const statsEl = document.getElementById('specStats' + side);
  if(!nameEl || !stateEl || !statsEl) return;
  const num = side === 'L' ? '1' : '2';
  if(!p){
    nameEl.textContent = num + ' · —';
    stateEl.textContent = 'Ожидание гонщика';
    statsEl.textContent = '';
    return;
  }
  const r = netRace.results.get(p.userId);
  let state = 'на старте';
  if(r){
    if(r.dns) state = 'не явился';
    else if(r.done) state = 'финиш · ' + ((r.fin != null ? r.fin : r.time) || 0).toFixed(2) + ' с';
    else if(r.failed) state = 'сход';
    else state = 'в гонке';
  } else if(netRace.phase === 'running'){
    state = 'в гонке';
  }
  const idx = rows.findIndex(x => x.id === p.userId);
  const placeVisible = netRace.phase === 'running' || (r && (r.done || r.failed));
  const place = (placeVisible && idx >= 0) ? (idx + 1) + '-е' : '—';
  const prog = r ? r.prog : 0;
  const time = r ? r.time : 0;
  nameEl.textContent = num + ' · ' + (p.name || 'Гонщик');
  stateEl.textContent = state;
  statsEl.textContent =
    'Место: ' + place +
    '\nВорота: ' + prog + '/' + total +
    '\nВремя: ' + time.toFixed(1) + ' с' +
    '\nСкорость: ' + (p.specSpeed || 0).toFixed(1) + ' м/с' +
    '\nВысота: ' + (p.specAlt || 0).toFixed(1) + ' м';
}

function specStudioRaceKeyNow(){
  const lv = LEVELS[currentLevelIndex] || {};
  const comp = netRoom.comp || null;
  const heat = comp && (comp.activeHeat || comp.currentHeat) || null;
  /* startedAt намеренно не входит в ключ: иначе переход running → heat_done
     (startedAt сбрасывается в 0) очищал бы события финиша и рвал повтор. */
  return [
    lv.raceId || lv.id || currentLevelIndex,
    comp ? comp.id : '',
    heat ? heat.id : '',
    heat ? (heat.startToken || '') : '',
    netRace.epoch || '',
  ].join('|');
}
function specProgramCoverageAt(now){
  if(!(specDelayMs > 0)) return 1;
  const racers = specRacers();
  if(!racers.length) return 0;
  let min = 1;
  for(const p of racers){
    const ring = specRing.get(String(p.userId));
    if(!ring || !ring.length){ min = 0; continue; }
    const have = Math.max(0, now - Number(ring[0][0] || now));
    min = Math.min(min, Math.max(0, Math.min(1, have / Math.max(1, specDelayMs))));
  }
  return min;
}
function programNowMs(){
  if(specDelayMs > 0 && specTune.programClock !== false && !specInstant.active && !REPLAY_MODE && specProgramNow > 0){
    return specProgramNow;
  }
  return performance.now();
}
function specDelayReady(now){
  if(!(specDelayMs > 0) || specInstant.active || REPLAY_MODE) return false;
  if(specTune.programClock === false) return false;
  const racers = specRacers();
  if(!racers.length) return false;
  const need = now - specDelayMs;
  for(const p of racers){
    if(!p.obj && !p.targetPos) continue;
    const ring = specRing.get(String(p.userId));
    if(!ring || ring.length < 2 || Number(ring[0][0]) > need + 280) return false;
  }
  return true;
}
function specDelayedTelemetry(ring, t){
  const pose = ring ? sampleAt(ring, t, 2000) : null;
  if(!pose) return { pose: null, vx: 0, vy: 0, vz: 0, speed: 0, sticks: null };
  let vx = 0, vy = 0, vz = 0, speed = 0;
  const prev = t > 100 ? sampleAt(ring, t - 100, 2000) : null;
  if(prev){
    vx = (pose.x - prev.x) / 0.1;
    vy = (pose.y - prev.y) / 0.1;
    vz = (pose.z - prev.z) / 0.1;
    speed = Math.hypot(vx, vy, vz);
  }
  return { pose, vx, vy, vz, speed, sticks: specDelayedSticks(ring, t) };
}
function specOfficialEnrich(serverPilots){
  const map = new Map();
  for(const sp of serverPilots || []){
    if(!sp) continue;
    const rr = {
      name: sp.name, prog: sp.prog, time: sp.time,
      done: sp.done, failed: sp.failed, dns: !!sp.dns,
      fin: sp.fin, place: sp.place, sid: Number(sp.sid) || 0,
    };
    const enriched = Object.assign({}, sp, { _raceResult: rr });
    const idKey = String(sp.id != null ? sp.id : '');
    if(idKey) map.set(idKey, enriched);
    if(sp.userId != null) map.set(String(sp.userId), enriched);
  }
  return map;
}
function specStudioTick(now, racers, rows, total){
  const key = specStudioRaceKeyNow();
  if(key !== specStudioRaceKey){
    /* Новый заезд/трасса: чистим кольцо повтора, шот-лог и авто-повтор.
       Переход running → heat_done ключ НЕ меняет (startedAt не в ключе),
       поэтому фотофиниш и экспорт шот-листа переживают финиш. */
    specStudioRaceKey = key;
    specStudioHeatKey = key;
    specRing.clear();
    for(const p of netRoom.peers.values()){
      delete p._specRingLastPos;
      delete p._specRingLastQ;
      delete p._specPoseAt;
      delete p._specNetAt;
      delete p.netSticks;
      delete p.netSticksAt;
      delete p._linkLastAt;
      delete p._linkIntervals;
      delete p.linkLoss;
      delete p.linkJitter;
    }
    specProgramSticks = new Map();
    specShotLogReset();
    if(specInstant.active){ specInstant.active = false; specInstantRestore(); }
    specReplayQueue.length = 0;
    specAutoReplayCooldownUntil = 0;
    specPhotoShown = false;
    specTableLast = 0;
    specTableLastHtml = '';
    specStudioHudKey = '';
    specOfficialPilotsById = new Map();
    specOfficialRows = [];
    specDelayedRev = 0;
    specDelayedRevKey = '';
    specStudioMetrics.cuts = 0;
    specStudioMetrics.lastCutAt = 0;
    specStudioMetrics.holdSumMs = 0;
    specStudioMetrics.holdCount = 0;
    specStudioMetrics.boringMs = 0;
    specStudioMetrics.totalMs = 0;
    specStudioMetrics.pipFrames = 0;
    specStudioMetrics.frames = 0;
    specDesk.preview = null;
    specDesk.previewIdx = 0;
    studioReset(specStudio);
    specStudioLast = null;
    specStudioFocus = [];
  }
  if(!specStudioSupported() || !specStudio.enabled){
    specStudioLast = null;
    specStudioFocus = [];
    specDesk.on = false;
    specProgramSticks = new Map();
    specProgramNow = now;
    specProgramCoverage = specDelayMs > 0 ? specProgramCoverageAt(now) : 1;
    return;
  }
  const useDelay = specDelayReady(now);
  specProgramSticks = new Map();
  specProgramNow = useDelay ? now - specDelayMs : now;
  specProgramCoverage = specProgramCoverageAt(now);
  const nowArg = specProgramNow;
  const placeById = new Map();
  rows.forEach((r, i) => placeById.set(String(r.id), i + 1));
  const clock = netRace.startedAt
    ? Math.max(0, (nowArg - netRace.startedAt) / 1000) : 0;
  const running = !!(netRace.active && netRace.phase === 'running');
  let phase = 'waiting';
  if(netRace.phase === 'prep') phase = 'prep';
  else if(netRace.phase === 'countdown') phase = 'countdown';
  else if(netRace.phase === 'running') phase = 'running';
  else if(netRace.phase === 'done') phase = 'done';
  /* В соревновании к живым бортам добавляем строки учеников без объекта
     (обрыв связи): они остаются в таблице/планах как «нет связи» (REP-01). */
  const pilotList = racers.slice();
  if(netIsComp()){
    for(const [rid, rr] of netRace.results.entries()){
      if(!rr) continue;
      if(!pilotList.some(p => String(p.userId) === String(rid))){
        pilotList.push({
          userId: Number(rid), name: rr.name || 'Гонщик', obj: null,
          targetPos: null, targetQuat: null, specSpeed: 0, specAlt: 0,
        });
      }
    }
  }
  let pilots;
  const comp = netRoom.comp || null;
  if(useDelay){
    const entries = pilotList.map((p) => {
      const ring = specRing.get(String(p.userId));
      const meta = ring ? sampleMetaAt(ring, nowArg, 2000) : null;
      const tm = specDelayedTelemetry(ring, nowArg);
      const r = netRace.results.get(Number(p.userId)) || netRace.results.get(p.userId) || null;
      const prog = meta ? meta.prog : 0;
      const done = meta ? meta.done : false;
      const failed = meta ? meta.failed : false;
      const time = meta ? meta.timeMs / 1000 : 0;
      const fin = done && r && r.fin != null && Number.isFinite(Number(r.fin))
        ? Number(r.fin) : (done ? time : null);
      const gtRaw = r && Array.isArray(r.gt)
        ? r.gt.slice(0, Math.max(0, Math.min(r.gt.length, prog))) : null;
      return { p, r, meta, tm, prog, done, failed, time, fin, gt: gtRaw };
    });
    const sorted = entries.slice().sort((a, b) => {
      if(a.done !== b.done) return a.done ? -1 : 1;
      if(a.done) return (a.fin || 0) - (b.fin || 0);
      if(a.failed !== b.failed) return a.failed ? 1 : -1;
      if(a.prog !== b.prog) return b.prog - a.prog;
      return (a.time - b.time) || String(a.p.userId).localeCompare(String(b.p.userId));
    });
    const dPlace = new Map();
    sorted.forEach((e, i) => dPlace.set(String(e.p.userId), i + 1));
    const sig = entries.map((e) => String(e.p.userId) + ':' + e.prog + ':'
      + (e.done ? 1 : 0) + ':' + (e.failed ? 1 : 0)).join('|');
    if(sig !== specDelayedRevKey){ specDelayedRevKey = sig; specDelayedRev++; }
    pilots = entries.map((e) => {
      const p = e.p;
      const ring = specRing.get(String(p.userId));
      const pose = e.tm.pose;
      const x = pose ? pose.x : null, y = pose ? pose.y : null, z = pose ? pose.z : null;
      let nearGate = false;
      if(pose && levelGates && levelGates[e.prog] && Array.isArray(levelGates[e.prog].pos)){
        const gp = levelGates[e.prog].pos;
        const gd = Math.hypot(x - gp[0], y - gp[1], z - gp[2]);
        nearGate = gd < 14 && e.tm.speed > 5;
      }
      const poseAt = p._specNetAt || p._specPoseAt;
      const staleMs = poseAt ? Math.max(0, now - poseAt) : null;
      const sticks = pose ? (e.tm.sticks || null) : null;
      specProgramSticks.set(String(p.userId), sticks);
      return {
        id: String(p.userId),
        name: p.name || (e.r && e.r.name) || 'Гонщик',
        place: dPlace.get(String(p.userId)) || 0,
        prog: e.prog,
        done: e.done,
        failed: e.failed,
        disconnected: !pose || !!(e.r && e.r.disconnected),
        fin: e.fin,
        time: e.time,
        x, y, z,
        speed: e.tm.speed,
        vx: e.tm.vx, vy: e.tm.vy, vz: e.tm.vz,
        alt: pose ? Math.max(0, y - GROUND_REST - groundHeightAt(x, z)) : 0,
        staleMs,
        nearGate,
        sticks,
        gt: e.gt,
        linkLoss: Number(p.linkLoss) || 0,
        linkJitter: Number(p.linkJitter) || 0,
        battery: p.battery != null ? Number(p.battery) : null,
      };
    });
  } else {
    pilots = pilotList.map((p) => {
      const id = String(p.userId);
      const r = netRace.results.get(Number(p.userId)) || netRace.results.get(p.userId);
      const pos = (p.targetPos && Number.isFinite(p.targetPos.x)) ? p.targetPos
        : (p.obj ? p.obj.position : null);
      const prog = r ? Number(r.prog) || 0 : 0;
      let nearGate = false;
      if(pos && prog >= 0 && levelGates && levelGates[prog] && Array.isArray(levelGates[prog].pos)){
        const gp = levelGates[prog].pos;
        const gd = Math.hypot(pos.x - gp[0], pos.y - gp[1], pos.z - gp[2]);
        nearGate = gd < 14 && (Number(p.specSpeed) || 0) > 5;
      }
      const poseAt = p._specNetAt || p._specPoseAt;
      const staleMs = poseAt ? Math.max(0, now - poseAt) : null;
      const hasLivePos = !!(p.obj || (p.targetPos && Number.isFinite(p.targetPos.x)));
      const sticks = specLiveSticks(p, now);
      specProgramSticks.set(id, sticks);
      return {
        id,
        name: p.name || 'Гонщик',
        place: placeById.get(id) || 0,
        prog,
        done: !!(r && r.done),
        failed: !!(r && r.failed),
        disconnected: !!(r && r.disconnected) || !hasLivePos,
        fin: r && r.fin != null ? Number(r.fin) : null,
        time: r ? Number(r.time) || 0 : 0,
        x: pos ? pos.x : null,
        y: pos ? pos.y : null,
        z: pos ? pos.z : null,
        speed: Number(p.specSpeed) || 0,
        vx: Number(p.vx) || 0,
        vy: Number(p.vy) || 0,
        vz: Number(p.vz) || 0,
        alt: Number(p.specAlt) || 0,
        staleMs,
        nearGate,
        sticks,
        gt: r && Array.isArray(r.gt) ? r.gt : null,
        linkLoss: Number(p.linkLoss) || 0,
        linkJitter: Number(p.linkJitter) || 0,
        battery: p.battery != null ? Number(p.battery) : null,
      };
    });
  }
  /* В фазе завершённого заезда места/статусы — из серверного heat.results
     (истина сервера, а не локальная сортировка строк). */
  const heatDone = !running && netIsComp() && comp
    && (comp.phase === 'heat_done' || comp.phase === 'finished');
  if(heatDone){
    const srvHeat = comp.lastHeat || comp.currentHeat || comp.activeHeat || null;
    if(srvHeat && Array.isArray(srvHeat.results) && srvHeat.results.length){
      const nameById = new Map((comp.students || []).map(s => [Number(s.id), s.name]));
      /* STU-07: сопоставление по sid из race-сообщений, имя — только fallback. */
      const sidByPilot = new Map();
      for(const p of pilots){
        const pr = netRace.results.get(Number(p.id));
        if(pr && Number(pr.sid) > 0) sidByPilot.set(p.id, Number(pr.sid));
      }
      const serverPilots = applyServerResults(pilots, srvHeat.results, sidByPilot, nameById);
      pilots.length = 0;
      for(const sp of serverPilots) pilots.push(sp);
      specOfficialPilotsById = specOfficialEnrich(serverPilots);
      specOfficialRows = serverPilots.map((sp) => Object.assign({}, sp._raceResult || {}, {
        id: sp.id, userId: sp.userId != null ? sp.userId : sp.id, name: sp.name,
      }));
    } else {
      specOfficialPilotsById = new Map();
      specOfficialRows = [];
    }
  } else if(running){
    specOfficialPilotsById = new Map();
    specOfficialRows = [];
  }
  let totalGatesForStudio = total;
  if(heatDone && comp){
    const sh = comp.lastHeat || comp.currentHeat || comp.activeHeat || null;
    if(sh && Number(sh.gateCount) > 0) totalGatesForStudio = Number(sh.gateCount);
  }
  const res = studioStep(specStudio, {
    running, phase, totalGates: totalGatesForStudio, clockMs: clock * 1000,
    dataRev: useDelay ? specDelayedRev : (netRace.rev || 0),
    pilots,
  }, nowArg);
  specStudioLast = res;
  specStudioFocus = studioFocusIds(res.shot);
  if(specStudio.enabled && !specInstant.active) specShotLogTrack(res.shot, res.manual);
  if(res && res.top3) specDesk.top3 = res.top3;
  if(res && res.next) specDesk.next = res.next;
}

/* ---------- мини-пады стиков (студия, PiP, повтор, OBS-оверлей) ---------- */
function specStickPadsMarkup(){
  return '<div class="stick-pad" title="Левый стик: рыскание / газ">' +
      '<i class="stick-dot"></i>' +
    '</div>' +
    '<div class="stick-pad" title="Правый стик: крен / тангаж">' +
      '<i class="stick-dot"></i>' +
    '</div>';
}
function specStickDotSet(pad, x, y){
  if(!pad) return;
  const dot = pad.querySelector('.stick-dot');
  if(!dot) return;
  const cx = Math.max(-1, Math.min(1, Number(x) || 0));
  const cy = Math.max(-1, Math.min(1, Number(y) || 0));
  dot.style.left = (50 + cx * 38).toFixed(1) + '%';
  dot.style.top = (50 - cy * 38).toFixed(1) + '%';
}
/* Обновляет две площадки внутри контейнера (widget / PiP / карточка повтора).
   Без данных скрывает контейнер; кэширует подпись, чтобы не трогать DOM зря. */
function specStickPadsApply(el, sticks){
  if(!el) return;
  const vals = sticks ? [sticks.lx, sticks.ly, sticks.rx, sticks.ry].map(Number) : null;
  if(!vals || vals.some(v => !Number.isFinite(v))){
    if(!el.hidden) el.hidden = true;
    el.dataset.sticks = '';
    return;
  }
  if(el.hidden) el.hidden = false;
  const sig = specSticksSig(sticks);
  if(el.dataset.sticks === sig) return;
  el.dataset.sticks = sig;
  const pads = el.querySelectorAll('.stick-pad');
  specStickDotSet(pads[0], vals[0], vals[1]);
  specStickDotSet(pads[1], vals[2], vals[3]);
}
function specStickWidgetHtml(pilotId, extraClass){
  const id = String(pilotId == null ? '' : pilotId);
  return '<div class="stick-widget' + (extraClass ? ' ' + extraClass : '') +
    '" data-stick-pilot="' + escapeHtml(id) + '" hidden>' + specStickPadsMarkup() + '</div>';
}
function specStudioSticksForId(id, racers, now){
  const key = String(id);
  const p = specPilotById(racers, key)
    || (specOfficialPilotsById ? specOfficialPilotsById.get(key) : null);
  if(p) return specProgramSticksForPilot(p, now);
  return specProgramSticks.has(key) ? specProgramSticks.get(key) : null;
}
function specStudioSticksApply(root, racers, now){
  if(!root) return;
  const widgets = root.querySelectorAll('.stick-widget[data-stick-pilot]');
  for(const w of widgets){
    const st = specStudioSticksForId(w.dataset.stickPilot, racers, now);
    specStickPadsApply(w, st);
  }
}
/* ---------- студийная плашка фокуса и лента событий ---------- */
function specStudioPilotRowHtml(p, racers, rows, total, withSticks){
  if(!p) return '';
  const r = p && p._raceResult ? p._raceResult : netRace.results.get(p.userId);
  const idx = rows.findIndex(x => String(x.id) === String(p.userId));
  const place = (r && r.place) ? r.place + '-е' : (idx >= 0 ? (idx + 1) + '-е' : '—');
  const ri = Math.max(0, racers.findIndex(x => String(x.userId) === String(p.userId)));
  let state = 'в гонке';
  if(r){
    if(r.dns){
      state = 'не явился';
    } else if(r.done){
      state = 'финиш' + (r.fin != null ? ' · ' + Number(r.fin).toFixed(1) + ' с' : '');
    } else if(r.failed){
      state = 'сход';
    } else if(r.disconnected){
      state = 'нет связи';
    }
  } else {
    state = 'на старте';
  }
  const prog = r ? Number(r.prog) || 0 : 0;
  const left = Math.max(0, total - prog);
  const gap = specPilotGapText(p, racers, rows);
  const speed = String(Math.round(Number(p.specSpeed) || 0));
  const alt = String(Math.round(Number(p.specAlt) || 0));
  const ct = Number(p.camTilt) || 0;
  const camTag = Math.abs(ct) > 0.005
    ? ' · КАМ ' + (ct > 0 ? '+' : '') + Math.round(ct * 180 / Math.PI) + '°' : '';
  /* Lower-third соревнования: класс, ПК, рейтинг (из comp-снимка) + ETA. */
  let compMeta = '';
  if(netIsComp() && netRoom.comp){
    const pidKey = p.userId != null ? Number(p.userId) : Number(p.id);
    const sid = Number((r && r.sid) || (netRace.results.get(pidKey) || {}).sid) || 0;
    if(sid){
      const st = (netRoom.comp.students || []).find(s => Number(s.id) === sid);
      const heat = netRoom.comp.activeHeat || netRoom.comp.currentHeat || null;
      const asg = heat && heat.assignments ? heat.assignments : null;
      const station = asg ? (asg[sid] || asg[String(sid)] || '') : '';
      const bits = [];
      if(st && st.className) bits.push(st.className);
      if(station) bits.push(station);
      if(st && Number(st.rating) > 0) bits.push('рейтинг ' + Math.round(Number(st.rating)));
      if(bits.length) compMeta = ' · ' + escapeHtml(bits.join(' · '));
    }
  }
  let etaTag = '';
  if(r && !r.done && !r.failed && !r.dns && netRace.startedAt && prog > 0 && left > 0 && netRace.phase === 'running'){
    const elapsed = Math.max(0, (programNowMs() - netRace.startedAt) / 1000);
    if(elapsed > 2){
      const rate = prog / elapsed;
      if(rate > 0.02){
        const eta = left / rate;
        if(Number.isFinite(eta) && eta < 600) etaTag = ' · финиш ≈ +' + Math.round(eta) + ' с';
      }
    }
  }
  const pct = total > 0 ? Math.max(0, Math.min(10, Math.round((prog / total) * 10))) : 0;
  const loss = Number(p.linkLoss);
  const linkTag = Number.isFinite(loss) && (loss > 0.01 || Number(p.linkJitter) > 15)
    ? ' · связь ' + Math.max(0, Math.round((1 - loss) * 100)) + '%' : '';
  const sectorTag = specSectorTagHtml(p, r, total);
  const stickWidget = withSticks ? specStickWidgetHtml(p.userId != null ? p.userId : p.id) : '';
  return '<div class="studio-p' + (r && r.disconnected && !r.done && !r.failed ? ' lost' : '') + '">' +
    '<span class="st-num dot' + ((ri % SPEC_COLORS.length) + 1) + '">' + (ri + 1) + '</span>' +
    '<div class="studio-p-main">' +
      '<div class="studio-p-top"><b>' + escapeHtml(p.name || 'Гонщик') + '</b>' +
        specPlaceMoveHtml(p.userId) +
        '<span class="studio-p-place">' + place + ' · ' + state + '</span></div>' +
      '<div class="studio-p-meta">Ворота ' + prog + '/' + total +
        ' · до финиша ' + left + ' вор. · Отст. ' + escapeHtml(gap) + sectorTag + compMeta + '</div>' +
      '<div class="studio-progress" aria-hidden="true"><span class="pct-' + pct + '"></span></div>' +
      '<div class="studio-p-meta">' + speed + ' м/с · высота ' + alt + ' м' + camTag + linkTag + etaTag + '</div>' +
    '</div>' +
    stickWidget +
  '</div>';
}
function specCompTournamentParts(comp){
  const parts = [];
  const rounds = Array.isArray(comp.rounds) ? comp.rounds : [];
  const ids = [];
  for(const rd of rounds){
    for(const h of (rd && rd.heats) || []) ids.push(h && h.id);
  }
  const heat = comp.activeHeat || comp.currentHeat || null;
  const total = ids.length;
  if(total > 0){
    const idx = heat ? ids.indexOf(heat.id) : -1;
    if(idx >= 0) parts.push('Заезд ' + (idx + 1) + ' из ' + total);
    else if(!comp.startedOnce) parts.push('Заездов: ' + total);
  }
  const st = Array.isArray(comp.standings) ? comp.standings : [];
  const leader = st.find(r => r && Number(r.place) === 1) || st[0];
  if(leader && comp.startedOnce) parts.push('лидер турнира: ' + (leader.name || '—'));
  const next = comp.nextHeat;
  if(next && next.status === 'pending' && next.assignments){
    const stations = Object.values(next.assignments).filter(Boolean);
    if(stations.length){
      parts.push('следующий: ' + stations.slice(0, 3).join(', ') + (stations.length > 3 ? '…' : ''));
    }
  }
  return parts;
}
function specStudioContextText(){
  const comp = netRoom.comp;
  if(comp){
    const heat = comp.activeHeat || comp.currentHeat || null;
    const parts = ['СОРЕВНОВАНИЕ'];
    if(comp.title) parts.push(comp.title);
    if(heat && heat.label) parts.push(heat.label);
    const trackId = (heat && heat.track) || comp.track || '';
    if(trackId) parts.push(compTrackName(trackId));
    for(const part of specCompTournamentParts(comp)) parts.push(part);
    return parts.join(' · ');
  }
  if(netIsDirector()){
    const lv = LEVELS[currentLevelIndex] || {};
    const raceId = (lv && lv.raceId) || netInfoRaceId(netRoom.info) || '';
    return 'ГОНКА С НАБЛЮДАТЕЛЕМ' + (raceId ? ' · ' + netRaceName(raceId) : '');
  }
  return '';
}
/* ── Пульт v2 (BD-05): превью/TAKE, rundown, шот-таймлайн, debug (BD-17) ── */
function specDeskEnsurePreview(studio){
  const top = (studio && studio.top3) || [];
  if(!top.length){ specDesk.preview = null; return; }
  const hi = Number(specDesk.previewIdx) || 0;
  if(!specDesk.preview || !top.some(c => c.key === specDesk.preview.key)){
    const idx = ((hi % top.length) + top.length) % top.length;
    specDesk.preview = top[idx];
    specDesk.previewIdx = idx;
  } else {
    const idx = top.findIndex(c => c.key === specDesk.preview.key);
    if(idx >= 0){ specDesk.preview = top[idx]; specDesk.previewIdx = idx; }
  }
}
function specDeskCyclePreview(dir){
  const top = (specStudioLast && specStudioLast.top3) || [];
  if(!top.length) return;
  let idx = top.findIndex(c => specDesk.preview && c.key === specDesk.preview.key);
  if(idx < 0) idx = 0;
  idx = ((idx + (Number(dir) || 1)) % top.length + top.length) % top.length;
  specDesk.preview = Object.assign({}, top[idx]);
  specDesk.previewIdx = idx;
  specStudioHudKey = '';
  specLastHud = 0;
}
function specDeskTake(){
  if(!specStudioSupported() || !specStudio.enabled) return;
  specDeskEnsurePreview(specStudioLast);
  const shot = specDesk.preview || (specStudioLast && specStudioLast.next);
  if(!shot) return;
  studioManualShot(specStudio, shot, performance.now(), false);
  specDesk.lastTakeAt = performance.now();
  specStudioHudKey = '';
  specLastHud = 0;
  specHudUpdate(performance.now());
}
function specDeskTakeFpv(pilotIndex, previewOnly){
  if(!specStudioSupported() || !specStudio.enabled) return;
  const racers = specRacers();
  const p = racers[Math.max(0, Number(pilotIndex) || 0)];
  if(!p) return;
  const id = String(p.userId);
  const shot = {
    key: 'fpv:' + id, kind: 'fpv', ids: [id], pilotId: id,
    label: p.name || 'Гонщик', reason: 'manual', score: 0,
  };
  if(previewOnly){
    specDesk.preview = shot;
    specStudioHudKey = '';
    specLastHud = 0;
    return;
  }
  studioManualShot(specStudio, shot, performance.now(), false);
  specDesk.preview = shot;
  specStudioHudKey = '';
  specLastHud = 0;
  specHudUpdate(performance.now());
}
function specDeskRundownHtml(studio, now){
  const bits = [
    ['grid', 'Грид'], ['start', 'Старт'], ['overview', 'Обзор'],
    ['battle', 'Дуэль'], ['leaders', 'Лидеры'], ['finish', 'Финиш'],
    ['podium', 'Подиум'], ['protocol', 'Протокол'],
  ];
  const shot = studio && studio.shot;
  const phase = String(shot && shot.kind === 'grid' ? (shot.reason === 'start' ? 'countdown' : 'prep') : '');
  const active = new Set();
  if(phase === 'prep') active.add('grid');
  else if(phase === 'countdown'){ active.add('grid'); active.add('start'); }
  if(shot){
    if(shot.reason === 'start') active.add('start');
    if(shot.kind === 'overview') active.add('overview');
    if(shot.kind === 'battle') active.add('battle');
    if(shot.kind === 'leaders') active.add('leaders');
    if(shot.kind === 'podium'){ active.add('podium'); active.add('protocol'); }
    if(shot.reason === 'finish' || shot.reason === 'finish-arm' || shot.reason === 'finish-run'
      || shot.reason === 'photo-finish' || shot.kind === 'finish') active.add('finish');
  }
  const armed = specStudio.armedBit && specStudio.armedBit.until > now ? specStudio.armedBit.bit : '';
  return bits.map(([bit, label]) =>
    '<button type="button" class="desk-bit' + (active.has(bit) ? ' active' : '')
    + (armed === bit ? ' armed' : '') + '" data-bit="' + bit + '" title="Мягкий перехват: +0.4 к score на 6 с">'
    + label + '</button>').join('');
}
function specDeskUpdate(studio, now){
  specDesk.on = !!(specTune.desk !== false && specStudioSupported() && specStudioOn());
  const desk = document.getElementById('studioDesk');
  if(!desk) return;
  const visible = specDesk.on;
  desk.hidden = !visible;
  if(!visible) return;
  specDeskEnsurePreview(studio);
  const prev = specDesk.preview;
  const previewEl = document.getElementById('studioDeskPreview');
  const previewText = prev
    ? ((prev.urgent ? '⚡ ' : '') + studioReasonLabel(prev) + (prev.label ? ' · ' + prev.label : '')
      + (prev.score != null ? ' · ' + Number(prev.score).toFixed(2) : ''))
    : '—';
  if(previewEl && previewEl.textContent !== previewText) previewEl.textContent = previewText;
  const rd = document.getElementById('studioDeskRundown');
  if(rd){
    const html = specDeskRundownHtml(studio, now);
    if(rd.dataset.html !== html){ rd.dataset.html = html; rd.innerHTML = html; }
  }
  const shotsEl = document.getElementById('studioDeskShots');
  if(shotsEl){
    const list = specShotLog.slice(-30);
    const key = list.length + '|' + (list.length ? list[list.length - 1].key + list[list.length - 1].tIn : '');
    if(shotsEl.dataset.key !== key){
      shotsEl.dataset.key = key;
      shotsEl.innerHTML = list.map((s) => {
        const dur = Math.max(0, (s.tOut || s.tIn) - s.tIn);
        const cls = dur < 3000 ? 'dur-s' : (dur < 8000 ? 'dur-m' : 'dur-l');
        const text = (s.tIn / 1000).toFixed(1) + 'с ' + (studioReasonLabel({ reason: s.reason, label: s.label }) || s.kind);
        return '<button type="button" class="desk-shot ' + cls + '" data-tin="' + s.tIn
          + '" title="' + escapeHtml((s.label || s.kind) + ' · повтор') + '">'
          + escapeHtml(text) + '</button>';
      }).join('');
    }
  }
  const dbg = document.getElementById('studioDebug');
  if(dbg){
    dbg.hidden = !specBdDebug;
    if(specBdDebug && studio){
      const d = studio.debug || {};
      const top = (d.top || []).map((c) =>
        c.key + ' ' + c.score + (c.eff !== c.score ? '/' + c.eff : '') + (c.urgent ? ' ⚡' : '')).join(' · ');
      dbg.textContent = 'BD debug · решение: ' + (d.decision || '—')
        + ' · gateLock: ' + (d.gateLock ? 'да' : 'нет')
        + ' · arm: ' + (d.armKey || '—')
        + ' · склеек: ' + specStudioMetrics.cuts
        + ' · эфир −' + (specDelayMs / 1000).toFixed(1) + ' с (' + Math.round((specProgramCoverage || 1) * 100) + '%)'
        + ' · кадр ' + Math.round((specFrameEma || 0) * 1000) + ' мс'
        + '\n' + (top || '—');
    }
  }
}

/* ── Лента событий режиссёра: фильтр «крупные», звуковые cue и внешний хук ── */
let specFeedMajorOnly = false;
function specEventIsMajor(ev){
  if(!ev) return false;
  const kind = String(ev.kind || '');
  const pr = Number.isFinite(Number(ev.priority))
    ? Number(ev.priority) : (EVENT_PRIORITY[kind] || 1);
  return pr >= EVENT_MAJOR_MIN;
}
let specSoundOn = false;
let specAudioCtx = null;
let specStudioLastShotKey = '';
let specStudioLastEventSig = '';
let specStudioLastEventId = 0;
function specSoundBeep(kind){
  if(!specSoundOn) return;
  try{
    specAudioCtx = specAudioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const ctx = specAudioCtx;
    if(ctx.state === 'suspended'){ const p = ctx.resume(); if(p && p.catch) p.catch(()=>{}); }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = kind === 'finish' ? 880
      : (kind === 'lead' || kind === 'overtake' ? 660
        : (kind === 'fail' || kind === 'dropout' ? 220 : 520));
    gain.gain.value = 0.05;
    osc.connect(gain); gain.connect(ctx.destination);
    const t0 = ctx.currentTime;
    osc.start(t0);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
    osc.stop(t0 + 0.18);
  }catch(_){}
}
/* Тикер топ-3 в раскладке «эфир» на завершённом заезде/финале турнира. */
function specCompTickerHtml(){
  if(!netIsComp() || !netRoom.comp) return '';
  if(specStudioLayout !== 'clean' && !BROADCAST_MODE) return '';
  const comp = netRoom.comp;
  if(comp.phase !== 'heat_done' && comp.phase !== 'finished') return '';
  const st = Array.isArray(comp.standings) ? comp.standings.slice() : [];
  if(!st.length) return '';
  return '<div class="studio-tick-title">' + (comp.phase === 'finished' ? 'ИТОГ ТУРНИРА' : 'ПОЛОЖЕНИЕ') + '</div>' +
    st.sort((a, b) => (Number(a.place) || 99) - (Number(b.place) || 99)).slice(0, 3).map(r =>
      '<span class="studio-tick-row"><b>' + escapeHtml(compPlaceText(r.place)) + '</b> ' +
      escapeHtml(r.name || 'Ученик') + (r.note ? ' <em>' + escapeHtml(r.note) + '</em>' : '') + '</span>').join('');
}
/* Пакет стиков для OBS-оверлея: фокус плана (одиночный пилот/дуэль) + пилот PiP. */
function specBroadcastSticksPack(studio, now){
  const shot = studio && studio.shot;
  const racers = specRacers();
  const focus = [];
  const pushPilot = (arr, p) => {
    if(!p) return;
    const id = String(p.userId != null ? p.userId : p.id);
    const st = specProgramSticksForPilot(p, now);
    if(!st) return;
    arr.push({ id, name: p.name || 'Гонщик', lx: st.lx, ly: st.ly, rx: st.rx, ry: st.ry });
  };
  if(shot){
    const ids = studioFocusIds(shot).map(String);
    if(ids.length === 1 || shot.kind === 'battle'){
      for(const id of ids.slice(0, 2)){
        const p = specPilotById(racers, id)
          || (specOfficialPilotsById ? specOfficialPilotsById.get(id) : null);
        if(p) pushPilot(focus, p);
      }
    }
  }
  const pipPilot = specStudioPipPilot(shot, racers);
  let pip = null;
  if(pipPilot){
    const arr = [];
    pushPilot(arr, pipPilot);
    if(arr.length) pip = arr[0];
  }
  return { focus, pip };
}
function specBroadcastSticksKey(pack){
  if(!pack) return '';
  const sig = (r) => r.id + ':' + specSticksSig(r);
  return 'f=' + (pack.focus || []).map(sig).join(';') + '|p=' + (pack.pip ? sig(pack.pip) : '');
}
function specBroadcastSnapshot(studio, sticksPack){
  const shot = studio && studio.shot;
  const comp = netRoom.comp || null;
  const heat = comp ? (comp.activeHeat || comp.currentHeat || null) : null;
  const official = specOfficialRows.length ? specOfficialRows : [];
  const standings = Array.isArray(comp && comp.standings) ? comp.standings.slice(0, 6).map((r) => ({
    place: Number(r.place) || 0, name: r.name || 'Ученик', note: r.note || '',
  })) : official.slice(0, 6).map((r) => ({
    place: Number(r.place) || 0, name: r.name || 'Ученик',
    note: r.dns ? 'DNS' : (r.failed ? 'DNF' : (r.fin != null ? Number(r.fin).toFixed(1) + ' с' : '')),
  }));
  const shotPack = (s) => s ? {
    key: String(s.key || ''), kind: String(s.kind || ''),
    ids: (s.ids || []).map(String), pilotId: String(s.pilotId || ''),
    label: String(s.label || ''), reason: String(s.reason || ''),
    score: Number(s.score) || 0,
    gapS: s.gapS != null ? Number(s.gapS) : null,
    gateIndex: s.gateIndex != null ? Number(s.gateIndex) : null,
    urgent: !!s.urgent,
  } : null;
  return {
    v: 1,
    seq: ++specDesk.seq,
    at: Date.now(),
    clockMs: netRace.startedAt ? Math.max(0, programNowMs() - netRace.startedAt) : 0,
    delayMs: specDelayMs,
    coverage: Math.round((specProgramCoverage || 1) * 100),
    phase: String(netRace.phase || ''),
    manual: !!(studio && studio.manual),
    locked: !!(studio && studio.locked),
    program: shotPack(shot),
    next: shotPack(studio && studio.next),
    heat: {
      id: heat ? heat.id : 0, label: heat ? heat.label : '',
      track: heat ? heat.track : '', phase: comp ? comp.phase : '',
    },
    standings,
    sticks: sticksPack || { focus: [], pip: null },
    events: ((studio && studio.events) || []).slice(-4).map((ev) => ({
      id: ev.id, kind: ev.kind, text: ev.text, priority: Number(ev.priority) || 0,
      clockMs: Number(ev.clockMs) || 0,
    })),
  };
}
function specPublishBroadcast(studio, now){
  if(!studio || !studio.shot) return;
  if(now - specDesk.lastPubAt < 200) return;
  const shot = studio.shot;
  const next = studio.next;
  const evs = studio.events || [];
  const sticksPack = specBroadcastSticksPack(studio, now);
  const key = [shot.key, shot.reason, shot.label, next ? next.key : '',
    netRoom.comp ? netRoom.comp.phase : '', evs.length ? evs[evs.length - 1].id : 0,
    specBroadcastSticksKey(sticksPack)].join('|');
  if(key === specDesk.pubKey && now - specDesk.lastPubAt < 1000) return;
  specDesk.pubKey = key;
  specDesk.lastPubAt = now;
  const snap = specBroadcastSnapshot(studio, sticksPack);
  try{
    if(!specBroadcastCh && typeof BroadcastChannel !== 'undefined'){
      specBroadcastCh = new BroadcastChannel('fly-studio');
    }
    if(specBroadcastCh) specBroadcastCh.postMessage(snap);
  }catch(_){}
  try{ localStorage.setItem('fly-studio-broadcast', JSON.stringify(snap)); }catch(_){}
}
/* Уведомление внешних оверлеев (OBS/титры): CustomEvent 'fly-studio' при
   смене плана; звуковой cue — только на новые события после первого снимка. */
function specStudioEventHook(studio, evsAll){
  const shot = studio && studio.shot;
  const shotKey = shot ? String(shot.key || '') + '|' + String(shot.reason || '') + '|' + (studio && studio.manual ? 1 : 0) + '|' + (studio && studio.locked ? 1 : 0) : '';
  if(shotKey !== specStudioLastShotKey){
    specStudioLastShotKey = shotKey;
    if(shot){
      try{
        const detailShot = {
          key: String(shot.key || ''), kind: String(shot.kind || ''),
          ids: (shot.ids || []).map(String), pilotId: String(shot.pilotId || ''),
          label: String(shot.label || ''), reason: String(shot.reason || ''),
        };
        if(shot.gateIndex != null) detailShot.gateIndex = Number(shot.gateIndex);
        if(shot.gapS != null) detailShot.gapS = Number(shot.gapS);
        if(shot.catchEta != null) detailShot.catchEta = Number(shot.catchEta);
        if(shot.urgent) detailShot.urgent = true;
        dispatchEvent(new CustomEvent('fly-studio', { detail: {
          shot: detailShot,
          next: studio && studio.next ? {
            key: String(studio.next.key || ''), kind: String(studio.next.kind || ''),
            label: String(studio.next.label || ''), reason: String(studio.next.reason || ''),
          } : null,
          manual: !!(studio && studio.manual),
          locked: !!(studio && studio.locked),
          sticks: specBroadcastSticksPack(studio, performance.now()),
          events: ((studio && studio.events) || []).slice(-4).map(ev => ({
            id: ev.id, kind: ev.kind, text: ev.text, clockMs: ev.clockMs,
            priority: Number(ev.priority) || 0,
          })),
        } }));
      }catch(_){}
    }
  }
  const maxId = evsAll.reduce((m, ev) => Math.max(m, Number(ev.id) || 0), 0);
  if(maxId !== specStudioLastEventId){
    const prevId = specStudioLastEventId;
    specStudioLastEventId = maxId;
    if(prevId > 0 && maxId > prevId){
      for(const ev of evsAll){
        if((Number(ev.id) || 0) <= prevId) continue;
        specSoundBeep(String(ev.kind || ''));
        const kind = String(ev.kind || '');
        if((kind === 'lead' || kind === 'fail' || kind === 'duel' || kind === 'overtake')
          && !(studio && (studio.manual || studio.locked))
          && specReplayQueue.length < 4){
          specReplayQueue.push({
            clockMs: Number(ev.clockMs) || 0,
            label: String(ev.text || '').slice(0, 48),
            at: performance.now(),
          });
        }
      }
    }
  }
  specPublishBroadcast(studio, performance.now());
}
function specStudioHudUpdate(studio, racers, rows, total, now){
  const tagEl = document.getElementById('studioTag');
  const titleEl = document.getElementById('studioCardTitle');
  const bodyEl = document.getElementById('studioCardBody');
  const feedEl = document.getElementById('studioFeed');
  const ctxEl = document.getElementById('studioContext');
  const pipEl = document.getElementById('studioPipLabel');
  const pipNameEl = document.getElementById('studioPipName');
  if(!tagEl || !titleEl || !bodyEl || !feedEl) return;
  const shot = studio && studio.shot;
  if(!shot) return;
  const pipPilot = specStudioPipPilot(shot, racers);
  const pipShown = !!(pipPilot && specStudioPipVisible(innerWidth, innerHeight));
  const pipLabel = pipShown ? (pipPilot.name || 'Гонщик') : '';
  const tagText = studio.manual
    ? (studio.locked ? 'РУЧНОЙ ВЫБОР · 🔒' : 'РУЧНОЙ ВЫБОР')
    : 'СТУДИЯ';
  const reason = studioReasonLabel(shot);
  const shotLabel = shot.label || '';
  const prefixReason = !studio.manual && reason && shotLabel
    && !shotLabel.toUpperCase().startsWith(reason) ? reason + ' · ' : '';
  const titleText = (studio.manual ? '' : prefixReason) + shotLabel;
  const focusIds = studioFocusIds(shot).map(String);
  const contextText = specStudioContextText();
  let bodyHtml = '';
  let duelPct = null;
  if(focusIds.length && shot.kind !== 'overview'){
    const limit = shot.kind === 'battle' ? 2 : (shot.kind === 'leaders' ? 4 : 1);
    const list = focusIds.map(id => specPilotOrResult(racers, id)).filter(Boolean).slice(0, limit);
    /* Пады стиков — на одиночном фокусе и в дуэли; у «Лидеров» (4 строки) не
       загромождаем плашку. */
    const withSticks = focusIds.length === 1 || shot.kind === 'battle';
    bodyHtml = list.map(p => specStudioPilotRowHtml(p, racers, rows, total, withSticks)).join('');
    if(shot.kind === 'battle' && list.length >= 2){
      const rA = netRace.results.get(list[0].userId);
      const rB = netRace.results.get(list[1].userId);
      const gateGap = Math.abs((rA ? Number(rA.prog) || 0 : 0) - (rB ? Number(rB.prog) || 0 : 0));
      const timeGap = (shot.gapS != null && Number.isFinite(Number(shot.gapS)))
        ? Math.abs(Number(shot.gapS)) : null;
      let dist = (shot.gapM != null && Number.isFinite(Number(shot.gapM)))
        ? Number(shot.gapM) : null;
      if(dist == null && list[0].obj && list[1].obj){
        dist = list[0].obj.position.distanceTo(list[1].obj.position);
      }
      const closer = Number.isFinite(Number(shot.closing)) ? Number(shot.closing) : 0;
      const catchEta = (Number.isFinite(Number(shot.catchEta)) && Number(shot.catchEta) > 0)
        ? Number(shot.catchEta) : null;
      const gapBits = [];
      if(timeGap != null) gapBits.push('Δ' + timeGap.toFixed(2) + ' с');
      if(gateGap > 0) gapBits.push(gateGap + ' вор.');
      if(dist != null && timeGap == null) gapBits.push(Math.round(dist) + ' м');
      const gapText = gapBits.length ? gapBits.join(' · ') : '—';
      if(timeGap != null){
        duelPct = Math.max(0, Math.min(100, 100 * (1 - Math.min(1, timeGap / 6))));
      } else if(dist != null){
        duelPct = Math.max(0, Math.min(100, 100 * (1 - dist / 70)));
      } else {
        duelPct = Math.max(0, Math.min(100, 100 * (1 - gateGap / 6)));
      }
      duelPct = Math.round(duelPct);
      const closeTag = closer > 0.35
        ? 'сближение ' + closer.toFixed(1) + ' м/с' : 'разрыв стабилен';
      const catchTag = catchEta != null
        ? 'догонит через ~' + Math.max(1, Math.round(catchEta)) + ' с' : closeTag;
      bodyHtml += '<div class="studio-duel" data-gap-s="' + (timeGap != null ? timeGap.toFixed(2) : '') + '">' +
        '<div>Разрыв в дуэли: <b>' + escapeHtml(gapText) + '</b>' +
          (closer > 0.35 ? ' · <em>' + escapeHtml(closeTag) + '</em>' : '') + '</div>' +
        '<div class="studio-duel-bar"><span></span></div>' +
        '<div class="studio-duel-catch' + (catchEta != null ? ' hot' : '') + '">' +
          escapeHtml(catchTag) + '</div>' +
      '</div>';
    }
  } else {
    const doneCount = racers.filter(p => {
      const r = netRace.results.get(Number(p.userId));
      return !!(r && r.done);
    }).length;
    const runningCount = racers.filter(p => {
      const r = netRace.results.get(Number(p.userId));
      return !!(r && !r.done && !r.failed && !r.disconnected);
    }).length;
    const leadRow = rows[0] || null;
    const leadP = leadRow ? specPilotById(racers, leadRow.id) : null;
    const leadName = leadRow ? (leadRow.name || (leadP && leadP.name) || 'Гонщик') : '';
    const leadProg = leadRow ? Number(leadRow.prog) || 0 : 0;
    const leadLeft = Math.max(0, total - leadProg);
    bodyHtml = '<div class="studio-summary">' +
      '<div><span>Лидер</span><b>' + escapeHtml(leadName || '—') + '</b>' +
        '<em>' + (leadRow
          ? leadProg + '/' + total + (leadLeft > 0 ? ' · ост. ' + leadLeft : ' · финиш')
          : '—') + '</em></div>' +
      '<div><span>В гонке</span><b>' + runningCount + ' / ' + racers.length + '</b>' +
        '<em>финиш ' + doneCount + '</em></div>' +
    '</div>';
    if(!leadRow && racers.length){
      const names = racers.slice(0, 6).map(p => escapeHtml(p.name || 'Гонщик')).join(' · ');
      bodyHtml += '<div class="studio-roster">Участники: ' + names +
        (racers.length > 6 ? ' и ещё ' + (racers.length - 6) : '') + '</div>';
    }
    if(shot.kind === 'podium' && specOfficialRows.length){
      bodyHtml += '<div class="studio-protocol">' + specOfficialRows.slice(0, 6).map((r) => {
        const mark = r.dns ? 'DNS' : (r.failed && !r.done ? 'DNF'
          : (r.fin != null ? Number(r.fin).toFixed(2) + ' с' : (Number(r.time) || 0).toFixed(1) + ' с'));
        return '<div class="studio-protocol-row"><b>' + (Number(r.place) || '—') + '</b>' +
          '<span>' + escapeHtml(r.name || 'Ученик') + '</span><em>' + escapeHtml(mark) + '</em></div>';
      }).join('') + '</div>';
    }
  }
  const evsAll = ((studio && studio.events) || [])
    .filter(ev => ev && ev.expiresAt > now);
  const evs = evsAll
    .filter(ev => !specFeedMajorOnly || specEventIsMajor(ev))
    .slice(-4)
    .reverse();
  const feedHtml = evs.map(ev => {
    const kind = String(ev.kind || '').replace(/[^a-z]/g, '');
    const sec = Math.max(0, Number(ev.clockMs) || 0) / 1000;
    const clockMs = Math.max(0, Math.round(Number(ev.clockMs) || 0));
    return '<div class="studio-event ev-' + kind + '" data-clock="' + clockMs +
      '" title="Клик — повтор момента события">' +
      '<time>' + sec.toFixed(1) + ' с</time>' +
      '<span>' + escapeHtml(ev.text || '') + '</span>' +
    '</div>';
  }).join('');
  const tickerHtml = specCompTickerHtml();
  const pipTitle = shot.kind === 'gate'
    ? (shot.reason === 'photo-finish' ? 'FPV · ПРЕСЛЕДОВАТЕЛЬ' : 'FPV · ЛИДЕР')
    : 'FPV · ПРЕСЛЕДОВАТЕЛЬ';
  specStudioEventHook(studio, evsAll);
  const key = [tagText, titleText, bodyHtml, feedHtml, contextText, pipShown ? pipLabel : '', pipShown ? pipTitle : '', tickerHtml].join('\u0001');
  if(key !== specStudioHudKey){
    specStudioHudKey = key;
    tagEl.textContent = tagText;
    titleEl.textContent = titleText;
    bodyEl.innerHTML = bodyHtml;
    feedEl.innerHTML = feedHtml;
    const tickEl = document.getElementById('studioTicker');
    if(tickEl){
      if(tickerHtml){ tickEl.innerHTML = tickerHtml; tickEl.hidden = false; }
      else { tickEl.innerHTML = ''; tickEl.hidden = true; }
    }
    if(ctxEl){
      ctxEl.textContent = contextText;
      ctxEl.hidden = !contextText;
    }
    if(pipEl){
      pipEl.classList.toggle('show', pipShown);
      const pipSpan = pipEl.querySelector('span');
      if(pipSpan) pipSpan.textContent = pipTitle;
      if(pipNameEl) pipNameEl.textContent = pipLabel;
    }
  }
  /* Пады стиков карточки и PiP обновляются каждый тик, даже если HTML карточки
     не менялся (позиции стиков меняются чаще текста). */
  specStudioSticksApply(bodyEl, racers, now);
  const pipSticksEl = document.getElementById('studioPipSticks');
  if(pipSticksEl){
    const pipSticks = pipShown ? specProgramSticksForPilot(pipPilot, now) : null;
    specStickPadsApply(pipSticksEl, pipSticks);
  }
  /* Полоса сближения обновляется каждый тик, даже если текст карточки тот же. */
  if(duelPct != null){
    const bar = bodyEl.querySelector('.studio-duel-bar span');
    if(bar) bar.style.setProperty('--v', duelPct + '%');
  }
}

/* Автослоумо фотофиниша: два финиша в пределах 0.5 с — один повтор 0.5× за
   заезд (если оператор не в ручном/зафиксированном плане и нет задержки эфира).
   Работает и после перехода в heat_done: буфер и события заезда не сбрасываются. */
function specPhotoFinishPair(){
  const done = [];
  for(const [id, r] of netRace.results.entries()){
    if(!r || !r.done || r.failed || r.fin == null) continue;
    const fin = Number(r.fin);
    if(Number.isFinite(fin)) done.push({ id: String(id), fin });
  }
  for(let i = 0; i < done.length; i++){
    for(let j = i + 1; j < done.length; j++){
      if(Math.abs(done[i].fin - done[j].fin) <= STUDIO_PHOTO_FINISH_S) return [done[i], done[j]];
    }
  }
  return null;
}
function specPhotoFinishMaybe(now){
  if(specInstant.active) return;
  if(!netSpectator || !specStudioOn() || !specStudioLast) return;
  if(specStudioLast.manual || specStudioLast.locked) return;
  /* BD-19: очередь авто-повторов событий (обгон/сход/дуэль) с cooldown 12 с. */
  while(specReplayQueue.length && now - specReplayQueue[0].at > 14000) specReplayQueue.shift();
  if(specDelayMs <= 0 && specReplayQueue.length && now >= specAutoReplayCooldownUntil){
    const q = specReplayQueue[0];
    if(specInstantReplayClock(q.clockMs, q.label)){
      specReplayQueue.shift();
      specAutoReplayCooldownUntil = now + 12000;
      specLastHud = 0;
      return;
    }
    specReplayQueue.shift();
  }
  if(specPhotoShown || specDelayMs > 0) return;
  if(!specPhotoFinishPair()) return;
  if(specInstantStart(now - 3200, now - 200, 0.5, 'Фотофиниш')){
    specPhotoShown = true;
    specAutoReplayCooldownUntil = now + 12000;
    specLastHud = 0;
  }
}
function specHudUpdate(now){
  if(!netSpectator) return;
  if(!specHudBuilt) specHudBuild();
  const hudGap = specFrameEma > 0.028 ? 200 : 100;
  if(now - specLastHud < hudGap) return;
  specLastHud = now;
  const racers = specRacers();
  const rows = netRaceSortRows();
  const total = netRaceTotal();
  const director = netIsDirector();
  const directorView = director || netIsComp();
  for(const p of racers) specTelemetry(p, now);
  specStudioTick(now, racers, rows, total);
  specPhotoFinishMaybe(now);
  const studioOn = specStudioOn();
  const studio = studioOn ? specStudioLast : null;
  const studioShot = studio ? studio.shot : null;
  const vertical = innerHeight > innerWidth * 1.1;
  document.body.classList.toggle('studio-vertical', vertical);
  if(netRace.startedAt) specStudioMetrics.totalMs = Math.max(0, programNowMs() - netRace.startedAt);

  if(specHudEl){
    specHudEl.classList.toggle('director', directorView);
    specHudEl.classList.toggle('studio', studioOn);
  }
  specStudioApplyLayout();
  const layoutBtn = document.getElementById('specLayoutBtn');
  if(layoutBtn) layoutBtn.hidden = !specStudioSupported();
  const badge = document.getElementById('specBadge');
  const observer = !!(COMP_VIEWER || (netRoom.compSelf && netRoom.compSelf.observer));
  let badgeText = director ? 'НАБЛЮДАТЕЛЬ · ГОНКА' : 'НАБЛЮДАТЕЛЬ · ПАРНАЯ ГОНКА';
  if(studioOn && studioShot){
    badgeText += ' · СТУДИЯ · ' + (studio && studio.manual
      ? (studio.locked ? '🔒 ' : '') + 'РУЧНОЙ' +
        (studioShot.label ? ' · ' + studioShot.label.toUpperCase() : '')
      : studioReasonLabel(studioShot));
  } else if(director && specViewMode === 'leaders'){
    badgeText += ' · ЛИДЕРЫ';
  }
  if(specFreecam.on) badgeText += ' · ОПЕРАТОР';
  if(specInstant.active) badgeText += ' · ⟲ ПОВТОР'
    + (Math.abs((Number(specInstant.speed) || 1) - 1) > 0.01 ? ' ' + specInstant.speed + '×' : ' −10 с');
  else if(specDelayMs > 0) badgeText += ' · ЭФИР −' + (specDelayMs / 1000).toFixed(1) + ' с';
  badgeText += (observer ? ' · ТОЛЬКО ПРОСМОТР' : '');
  if(badge) badge.textContent = badgeText;
  specReplayFrameSync();
  const leaveBtn = document.getElementById('specLeaveBtn');
  if(leaveBtn) leaveBtn.hidden = observer;

  if(directorView){
    if(specTableLast === 0 || now - specTableLast >= 200){
      specTableLast = now;
      specTableUpdate(racers, rows, total);
    }
    specViewButtonsUpdate(racers);
    if(studioOn && studio) specStudioHudUpdate(studio, racers, rows, total, now);
    specDeskUpdate(studio, now);
  } else {
    specPaneUpdate('L', racers[0], rows, total);
    specPaneUpdate('R', racers[1], rows, total);
    specDeskUpdate(null, now);
  }

  const trackEl = document.getElementById('specTrackName');
  const clockEl = document.getElementById('specClock');
  const finishEl = document.getElementById('specFinish');
  const lv = LEVELS[currentLevelIndex] || {};
  if(trackEl) trackEl.textContent = lv.name || '';
  const programActive = specDelayMs > 0 && specTune.programClock !== false && !specInstant.active;
  const clockBase = (programActive && (specStudioLayout === 'clean' || BROADCAST_MODE))
    ? (specProgramNow || now) : now;
  const clock = netRace.startedAt
    ? Math.max(0, (clockBase - netRace.startedAt) / 1000)
    : (netRace.phase === 'done' ? Math.max(0, Number(netRace.doneClock) || 0) : 0);
  if(clockEl) clockEl.textContent = clock.toFixed(1) + ' с';
  if(finishEl){
    const fin = rows.filter(r => r.done).length;
    const expected = racers.length || netRacerLimit() || 2;
    finishEl.textContent = 'финиш ' + fin + '/' + expected;
  }
  specMapUpdate(racers);
}

function renderSpectator(dt){
  const W = innerWidth, H = innerHeight;
  if(!W || !H) return;
  if(netIsDirector() || netIsComp()){
    renderDirector(dt);
    return;
  }
  const racers = specRacers();
  const leftP = racers[0] || null;
  const rightP = racers[1] || null;
  const horizontal = W > 700 && (W / H) > 0.9;

  if(!leftP && !rightP){
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, W, H);
    renderer.render(scene, specIdleCamera(W / H));
    return;
  }

  const okL = specApplyCamera(specCamL, leftP);
  const okR = specApplyCamera(specCamR, rightP);
  renderer.setScissorTest(true);

  if(horizontal){
    const hw = Math.floor(W / 2);
    let camL = specCamL;
    if(okL){ specCamL.aspect = hw / H; specCamL.updateProjectionMatrix(); }
    else camL = specIdleCamera(hw / H);
    renderer.setViewport(0, 0, hw, H);
    renderer.setScissor(0, 0, hw, H);
    /* Камера стоит в носу борта — сам борт в этом проходе не рисуем. */
    const wasL = leftP && leftP.obj ? leftP.obj.visible : true;
    if(leftP && leftP.obj) leftP.obj.visible = false;
    renderer.render(scene, camL);
    if(leftP && leftP.obj) leftP.obj.visible = wasL;

    let camR = specCamR;
    if(okR){ specCamR.aspect = (W - hw) / H; specCamR.updateProjectionMatrix(); }
    else camR = specIdleCamera((W - hw) / H);
    renderer.setViewport(hw, 0, W - hw, H);
    renderer.setScissor(hw, 0, W - hw, H);
    const wasR = rightP && rightP.obj ? rightP.obj.visible : true;
    if(rightP && rightP.obj) rightP.obj.visible = false;
    renderer.render(scene, camR);
    if(rightP && rightP.obj) rightP.obj.visible = wasR;
  } else {
    const hh = Math.floor(H / 2);
    /* Верхняя половина — левый гонщик, нижняя — правый (y=0 в three.js снизу). */
    let camL = specCamL;
    if(okL){ specCamL.aspect = W / (H - hh); specCamL.updateProjectionMatrix(); }
    else camL = specIdleCamera(W / (H - hh));
    renderer.setViewport(0, hh, W, H - hh);
    renderer.setScissor(0, hh, W, H - hh);
    const wasL = leftP && leftP.obj ? leftP.obj.visible : true;
    if(leftP && leftP.obj) leftP.obj.visible = false;
    renderer.render(scene, camL);
    if(leftP && leftP.obj) leftP.obj.visible = wasL;

    let camR = specCamR;
    if(okR){ specCamR.aspect = W / hh; specCamR.updateProjectionMatrix(); }
    else camR = specIdleCamera(W / hh);
    renderer.setViewport(0, 0, W, hh);
    renderer.setScissor(0, 0, W, hh);
    const wasR = rightP && rightP.obj ? rightP.obj.visible : true;
    if(rightP && rightP.obj) rightP.obj.visible = false;
    renderer.render(scene, camR);
    if(rightP && rightP.obj) rightP.obj.visible = wasR;
  }

  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, W, H);
}

/* ============================================================
   СОРЕВНОВАНИЕ: доска администратора и экран ученика.
   Турнир ведёт релей (relay/server.js): он строит сетку, назначает
   учеников на компьютеры аудиторий 109/110/114 и присылает comp.
   ============================================================ */
const compAdminEl = document.getElementById('compAdmin');
const compPrepEl = document.getElementById('compPrep');
const compStationEl = document.getElementById('compStation');
const compLiveEl = document.getElementById('compLive');
let compBoardOpen = false;
let compNotice = '';
let compNoticeOk = false;
let compNoticeTimer = null;
let compRenderedKey = '';
let compDraftName = '';
let compDraftClass = '';
let compDraftRosterSid = 0;

function compTrackIndex(track){
  const i = LEVELS.findIndex(l => l.raceId === track);
  if(i >= 0) return i;
  return LEVELS.findIndex(l => l.race);
}
function compTrackName(track){
  return NET_RACE_NAMES[track] || 'Трасса';
}
function compHasMultiTracks(c){
  return !!(c && Array.isArray(c.tracks) && c.tracks.length > 1);
}
function compTracksLabel(c){
  if(compHasMultiTracks(c)) return 'Трассы: ' + c.tracks.map(compTrackName).join(', ');
  return compTrackName((c && c.track) || 'utt1');
}
function compHeatTrackName(c, heat){
  return compTrackName((heat && heat.track) || (c && c.track) || 'utt1');
}
/* Место/статус приходят с релея; в разметку подставляем только числа и
   безопасный CSS-класс (в отличие от остальных полей, здесь их не экранируют). */
function compPlaceText(v){
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? String(Math.trunc(n)) : '—';
}
function compStatusClass(v){
  return String(v == null ? '' : v).replace(/[^a-z-]/gi, '');
}
function compPhaseText(phase){
  return ({
    prep: 'подготовка заезда',
    countdown: 'отсчёт',
    running: 'заезд идёт',
    heat_done: 'заезд завершён',
    finished: 'соревнование завершено',
  })[phase] || 'ожидание';
}
function compStudentNameById(c, sid){
  const s = c && c.students ? c.students.find(x => Number(x.id) === Number(sid)) : null;
  if(s) return s.name;
  const r = c && c.removedStudents ? c.removedStudents.find(x => Number(x.id) === Number(sid)) : null;
  return r ? r.name : ('Ученик ' + sid);
}
function compHeatResultFor(c, sid){
  if(!c || !c.rounds) return null;
  let best = null;
  for(const round of c.rounds){
    for(const h of round.heats){
      for(const r of (h.results || [])){
        if(Number(r.sid) === Number(sid)){
          if(!best || h.id > best.heatId) best = Object.assign({ heatId:h.id, label:h.label, round:h.round }, r);
        }
      }
    }
  }
  return best;
}
function compLoadTrack(track, force){
  const i = compTrackIndex(track);
  if(i < 0) return;
  if(force || currentLevelIndex !== i || !(LEVELS[currentLevelIndex] || {}).race){
    loadLevel(i);
    netRoom.appliedMap = 'race:' + track;
  }
}
function compEnsureTrack(info){
  if(!NET_AUTO_COMP && !netIsComp()) return;
  const track = (netRoom.comp && netRoom.comp.track) || netInfoRaceId(info) || 'utt1';
  compLoadTrack(track, false);
}
function compAdminNotice(text, ok){
  compNotice = String(text || '');
  compNoticeOk = !!ok;
  if(compNoticeTimer) clearTimeout(compNoticeTimer);
  compNoticeTimer = setTimeout(()=>{
    compNotice = '';
    if(COMP_ADMIN_PAGE) compAdminRender(netRoom.comp, netRoom.compSelf);
  }, 9000);
  if(COMP_ADMIN_PAGE){
    if(netRoom.comp) compAdminRender(netRoom.comp, netRoom.compSelf);
    else compAdminBoot();
  }
}
function compStationNotice(text, isError){
  if(!compStationEl) return;
  netRoom.compBlocked = true;
  netRoom.compActive = false;
  if(typeof drone !== 'undefined') drone.visible = false;
  if(typeof netRace !== 'undefined' && netRace.active) netRaceStop();
  compStationEl.innerHTML = '<div class="cs-wait-in">' +
    '<div class="cs-kicker">СОРЕВНОВАНИЕ</div>' +
    '<div class="cs-name">Компьютер ' + escapeHtml(NET_STATION || '—') + '</div>' +
    '<div class="cs-state ' + (isError ? 'err' : '') + '">' + escapeHtml(text) + '</div>' +
    '<div class="cs-hint">Не закрывайте страницу. Учитель видит подключённые компьютеры.</div>' +
    '</div>';
  compStationEl.classList.add('show');
  if(compLiveEl) compLiveEl.classList.remove('show');
}
function compAdminBoot(){
  if(!compPrepEl) return;
  const viewOnly = compViewOnly();
  document.body.classList.add('comp-admin');
  compAdminEl.innerHTML = '';
  compPrepEl.classList.add('show');
  compPrepEl.innerHTML = '<div class="cp-card cp-boot">' +
    '<div class="cp-kicker">СОРЕВНОВАНИЕ' + (viewOnly ? ' · НАБЛЮДАТЕЛЬ' : '') + '</div>' +
    '<h2>Ожидание турнира</h2>' +
    (viewOnly
      ? '<p>Режим наблюдателя: управление недоступно. Когда организатор создаст турнир, ' +
          'здесь автоматически появится обзор заездов и таблица.</p>'
      : '<p>Создайте соревнование на сайте <b>fly.nayanovaacademy.ru</b>: «Сетевая игра» → «🏆 Соревнование». ' +
          'Сайт откроет эту страницу с составом участников и запустит сетку.</p>') +
    (compNotice ? '<div class="cp-note ' + (compNoticeOk ? 'ok' : 'err') + '">' + escapeHtml(compNotice) + '</div>' : '') +
    '<p class="cp-muted">Релей: <b>' + escapeHtml(relayTarget || location.host) + '</b>. ' +
      'Компьютеры: ' + COMP_STATIONS.map(escapeHtml).join(', ') + '.</p>' +
    '<div class="cp-foot"><button type="button" data-comp="refresh">🔄 Проверить турнир</button>' +
      (viewOnly ? '' : '<a class="cp-linkbtn" href="https://fly.nayanovaacademy.ru/" target="_blank" rel="noopener">Открыть сайт</a>') +
    '</div>' +
    '</div>';
}
function compRaceOptionsHtml(c, selected){
  const cur = selected || (c ? c.track : 'utt1');
  return LEVELS.filter(l => l.race).map(l =>
    '<option value="' + escapeHtml(l.raceId) + '"' + (l.raceId === cur ? ' selected' : '') + '>' +
    escapeHtml(l.name) + '</option>').join('');
}
/* Заезд, для которого сейчас выбирается трасса: в heat_done — следующий,
   в prep — готовящийся. */
function compNextTrackHeat(c){
  if(!c) return null;
  if(c.phase === 'heat_done') return c.nextHeat || null;
  if(c.phase === 'prep') return c.currentHeat || c.nextHeat || null;
  return null;
}
function compNextTrackSelectHtml(c, viewOnly){
  const heat = compNextTrackHeat(c);
  if(!heat) return '';
  const cur = heat.track || (c && c.track) || 'utt1';
  if(viewOnly){
    return '<div class="cp-track"><span>Трасса следующего заезда: <b>' +
      escapeHtml(compHeatTrackName(c, heat)) + '</b></span>' +
      '<span class="cp-muted">Выбирает организатор</span></div>';
  }
  return '<div class="cp-track"><label>Трасса следующего заезда: ' +
    '<select id="cpNextTrack" data-heat-id="' + Number(heat.id) + '">' + compRaceOptionsHtml(c, cur) + '</select></label>' +
    '<span class="cp-muted">Можно менять перед каждым заездом · сейчас ' +
      escapeHtml(compHeatTrackName(c, heat)) + '</span></div>';
}
function compRosterEntry(c, sid){
  const id = Number(sid) || 0;
  if(!id || !c || !Array.isArray(c.roster)) return null;
  return c.roster.find(s => Number(s.id) === id) || null;
}
function compRosterOptionsHtml(c){
  const students = new Set(((c && c.students) || []).map(s => Number(s.id)));
  const list = ((c && c.roster) || [])
    .filter(s => !students.has(Number(s.id)))
    .sort((a, b) => String(a.className || '').localeCompare(String(b.className || ''), 'ru')
      || String(a.name || '').localeCompare(String(b.name || ''), 'ru'));
  if(!list.length) return '';
  const groups = new Map();
  for(const s of list){
    const key = s.className || 'Без класса';
    if(!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  return Array.from(groups.entries()).map(([cls, rows]) =>
    '<optgroup label="' + escapeHtml(cls) + '">' +
      rows.map(s => '<option value="' + Number(s.id) + '"' +
        (Number(s.id) === Number(compDraftRosterSid) ? ' selected' : '') + '>' +
        escapeHtml(s.name) + '</option>').join('') +
    '</optgroup>').join('');
}
function compRosterHtml(c, viewOnly){
  const students = (c && c.students) || [];
  const rosterOptions = viewOnly ? '' : compRosterOptionsHtml(c);
  const selectedRoster = viewOnly ? null : compRosterEntry(c, compDraftRosterSid);
  const nameValue = selectedRoster ? selectedRoster.name : compDraftName;
  const classValue = selectedRoster ? (selectedRoster.className || '') : compDraftClass;
  const rows = students.map(s =>
    '<div class="cp-roster-row">' +
      '<span>' + escapeHtml(s.name) +
        (s.className && s.className !== c.className ? ' <em>' + escapeHtml(s.className) + '</em>' : '') +
      '</span>' +
      (viewOnly ? '' : '<button type="button" class="cp-roster-del" data-comp="remove-student" data-sid="' + Number(s.id) +
        '" title="Удалить участника из турнира">✕</button>') +
    '</div>').join('');
  return '<details class="cp-details" open><summary>Участники · ' + students.length +
    (viewOnly ? '' : ' <em class="cp-muted">(добавление/удаление между заездами)</em>') + '</summary>' +
    '<div class="cp-roster">' + (rows || '<p class="cp-muted">Нет участников.</p>') + '</div>' +
    (viewOnly
      ? '<p class="cp-hint">Состав участников меняет организатор между заездами.</p>'
      : '<div class="cp-roster-add">' +
          (rosterOptions
            ? '<select id="cpNewFromRoster" title="Выбрать ученика из auth-web">' +
                '<option value="0">— из списка auth-web —</option>' + rosterOptions + '</select>' +
              '<span class="cp-muted">или</span>'
            : '') +
          '<input id="cpNewStudent" type="text" maxlength="60" placeholder="Фамилия и имя" value="' +
            escapeHtml(nameValue) + '"' + (selectedRoster ? ' disabled title="Выбран ученик из auth-web"' : '') + '>' +
          '<input id="cpNewClass" type="text" maxlength="60" placeholder="Класс (необязательно)" value="' +
            escapeHtml(classValue) + '"' + (selectedRoster ? ' disabled' : '') + '>' +
          '<button type="button" data-comp="add-student">＋ Добавить</button>' +
        '</div>' +
        '<p class="cp-hint">' +
          (rosterOptions
            ? 'Выберите ученика из списка auth-web (загружен при создании турнира) или введите произвольное имя. '
            : 'Список auth-web не передан — можно ввести произвольное имя. ') +
          'Новый участник попадёт в ещё не сыгранные заезды; уже сыгранные результаты остаются в истории.</p>') +
    '</details>';
}
function compStationPickerHtml(c){
  const selected = new Set((Array.isArray(c.stationIds) && c.stationIds.length ? c.stationIds : DEFAULT_STATIONS)
    .map(normalizeStation).filter(Boolean));
  const cb = id =>
    '<label class="cp-student"><input type="checkbox" data-admin-station="' + escapeHtml(id) + '"' +
      (selected.has(id) ? ' checked' : '') + '><span>' + escapeHtml(id) + '</span></label>';
  let rows = STATION_ROOMS.map(room => {
    const ids = STATION_CATALOG.filter(id => id.indexOf('R' + room + '-') === 0);
    return '<div class="cp-room"><div class="cp-room-title">' + stationRoomTitle(room) + '</div>' +
      '<div class="cp-station-grid">' + ids.map(cb).join('') + '</div></div>';
  }).join('');
  return '<details class="cp-details"><summary>Компьютеры для следующих заездов (' + selected.size + ' / 6)</summary>' +
    rows +
    '<div class="cp-foot"><button type="button" data-comp="save-stations">Применить компьютеры</button>' +
      '<button type="button" data-comp="clear-stations">Сброс</button></div>' +
    '<p class="cp-hint">Можно менять между заездами. Выберите до 6 ПК; для текущего заезда нужно не меньше его участников.</p>' +
    '</details>';
}
function compAssignGrid(c, heat, opts){
  if(!heat) return '<p class="cp-muted">Заезд не назначен.</p>';
  const readOnly = !!(opts && opts.readOnly);
  const map = heat.assignments || {};
  const byStation = {};
  const stationOf = {};
  for(const [sid, st] of Object.entries(map)){
    byStation[st] = Number(sid);
    stationOf[Number(sid)] = st;
  }
  const participants = heat.participants || [];
  const stations = (c.stations || COMP_STATIONS.map(id => ({ id, connected:false })));
  const rows = stations.map(s => {
    const sid = byStation[s.id] || 0;
    const options = ['<option value="0">— свободно —</option>'].concat(
      participants.map(pid => {
        const n = Number(pid);
        const at = stationOf[n];
        return '<option value="' + n + '"' + (n === sid ? ' selected' : '') + '>' +
          escapeHtml(compStudentNameById(c, n)) +
          (at && at !== s.id ? ' (' + escapeHtml(at) + ')' : '') +
          '</option>';
      })).join('');
    return '<div class="cp-assign-row' + (sid ? ' filled' : '') + '">' +
      '<b>' + escapeHtml(s.id) + '</b>' +
      '<span class="cp-pc ' + (s.connected ? 'on' : 'off') + '">' +
        (s.connected ? '● подключён' : '○ нет связи') + '</span>' +
      '<select class="cp-assign-sel" data-admin-assign="' + escapeHtml(s.id) + '" data-heat-id="' + Number(heat.id) + '"' +
        (s.connected && !readOnly ? '' : ' disabled title="' + (readOnly ? 'Только просмотр' : 'Компьютер не подключён') + '"') + '>' +
        options + '</select>' +
    '</div>';
  }).join('');
  const assigned = new Set(Object.values(map).map(String));
  const freeStations = stations.filter(s => s.connected && !assigned.has(s.id));
  const lacking = participants.filter(sid => !map[sid]).map(sid => compStudentNameById(c, sid));
  return '<div class="cp-assign">' + rows + '</div>' +
    (readOnly
      ? '<p class="cp-hint">Наблюдатель: расстановку участников по компьютерам выполняет организатор.</p>'
      : (freeStations.length ? '<p class="cp-muted">Свободные подключённые ПК: ' + freeStations.map(s => escapeHtml(s.id)).join(', ') + '.</p>' : '') +
        (lacking.length ? '<p class="cp-warn">Не назначены на компьютеры: ' + lacking.map(escapeHtml).join(', ') + '. Выберите их в списках выше.</p>' : '') +
        '<p class="cp-hint">Для каждого компьютера выберите ученика этого заезда. Если компьютер уже занят, участники поменяются местами. «— свободно —» освобождает компьютер.</p>');
}
function compResultsHtml(c, heat){
  if(!heat || !heat.results || !heat.results.length) return '<p class="cp-muted">Результатов пока нет.</p>';
  const replay = heat.replayId
    ? '<div class="cp-replay-link"><a class="cp-linkbtn" href="/?replay=' + encodeURIComponent(String(heat.replayId)) +
      '" target="_blank" rel="noopener">▶ 3D-повтор заезда</a></div>'
    : '';
  return '<div class="cp-results">' + heat.results.map(r =>
    '<div class="cp-res-row' + (r.failed ? ' fail' : '') + '">' +
      '<b>' + compPlaceText(r.place) + '</b>' +
      '<span>' + escapeHtml(compStudentNameById(c, r.sid)) + '</span>' +
      '<em>' + (r.failed ? 'сход' : (r.fin != null ? Number(r.fin).toFixed(2) + ' с' : '—')) + '</em>' +
    '</div>').join('') + '</div>' + replay;
}
function compBracketHtml(c){
  if(!c || !c.rounds) return '';
  return c.rounds.map(round => {
    const heats = round.heats.map(h => {
      const participants = h.participants && h.participants.length
        ? h.participants.map(sid => {
            const res = (h.results || []).find(r => Number(r.sid) === Number(sid));
            const isQual = (h.qualifiers || []).some(q => Number(q) === Number(sid));
            return '<div class="cp-bp' + (isQual ? ' qual' : '') + (h.status === 'done' && !isQual ? ' out' : '') + '">' +
              '<span>' + escapeHtml(compStudentNameById(c, sid)) + '</span>' +
              (res ? '<em>' + res.place + (res.failed ? ' · сход' : (res.fin != null ? ' · ' + Number(res.fin).toFixed(2) + ' с' : '')) + '</em>' : '') +
            '</div>';
          }).join('')
        : (h.sources && h.sources.length
            ? h.sources.map(src => '<div class="cp-bp src"><span>' + src.place + '-е · Заезд ' + src.heatId + '</span></div>').join('')
            : '<div class="cp-bp src"><span>—</span></div>');
      const activeCls = c.currentHeat && c.currentHeat.id === h.id ? ' active' : '';
      const doneCls = h.status === 'done' ? ' done' : '';
      return '<div class="cp-heat' + activeCls + doneCls + '">' +
        '<div class="cp-heat-h"><b>' + escapeHtml(h.label) + '</b>' +
          (compHasMultiTracks(c) && h.track ? '<em class="cp-heat-track">' + escapeHtml(compTrackName(h.track)) + '</em>' : '') +
          '<span>' +
          (h.status === 'done' ? 'завершён' : (h.status === 'running' ? 'идёт' : 'ожидание')) + '</span></div>' +
        participants +
      '</div>';
    }).join('');
    return '<div class="cp-round"><h4>' + escapeHtml(round.name) + '</h4><div class="cp-heats">' + heats + '</div></div>';
  }).join('');
}
function compStandingsHtml(c, final){
  if(!c || !c.standings || !c.standings.length) return '<p class="cp-muted">Положение ещё не определено.</p>';
  return '<div class="cp-stand">' + c.standings.map(r =>
    '<div class="cp-stand-row ' + compStatusClass(r.status) + '">' +
      '<b>' + compPlaceText(r.place) + '</b>' +
      '<span>' + escapeHtml(r.name) + '</span>' +
      '<em>' + escapeHtml(r.note || '') + (r.fin != null ? ' · ' + Number(r.fin).toFixed(2) + ' с' : '') + '</em>' +
    '</div>').join('') + '</div>' +
    '<p class="cp-hint">' + (final ? 'Итоговое положение.' : 'Текущее положение: обновляется после каждого заезда.') + '</p>';
}
function compStationLinks(ids){
  let base = '';
  try{ base = relayHttpUrlFromAddr(relayTarget || location.host); }catch(_){ base = 'http://' + (relayTarget || location.host) + '/?lan'; }
  base = base.replace(/\/?\?lan$/, '');
  const list = (Array.isArray(ids) && ids.length ? ids : DEFAULT_STATIONS)
    .map(normalizeStation)
    .filter(Boolean)
    .filter((id, i, arr) => arr.indexOf(id) === i)
    .sort((a, b) => stationSortKeyApp(a) - stationSortKeyApp(b));
  return list.map(id => ({ id, url: base + '/?lan&station=' + encodeURIComponent(id) }));
}
/* Ссылка для дополнительных компьютеров-наблюдателей (только просмотр). */
function compWatchUrl(){
  let base = '';
  try{ base = relayHttpUrlFromAddr(relayTarget || location.host); }
  catch(_){ base = 'http://' + (relayTarget || location.host) + '/?lan'; }
  base = base.replace(/\/?\?lan$/, '');
  /* Отдельный read-only token из состояния турнира; ADMIN_KEY в ссылку
     наблюдателя не попадает. */
  const token = String((netRoom.comp && netRoom.comp.watchToken) || '');
  return token ? base + '/?lan&compwatch=1&watch=' + encodeURIComponent(token) : '';
}
function compIsPicking(c){
  if(!c || c.phase !== 'countdown') return false;
  if(typeof c.picking === 'boolean') return c.picking;
  return (Number(c.startsInMs) || 0) > (Number(c.countdownMs) || 5000);
}
function compRatingHtml(c){
  const rows = (c && c.ratingTop) || [];
  if(!rows.length){
    return '<p class="cp-muted">Рейтинг ещё не накоплен: нужны рейтинговые заезды.</p>';
  }
  const participants = new Set(((c && c.students) || []).map(s => Number(s.id)));
  return '<div class="cp-stand">' + rows.map(r =>
    '<div class="cp-stand-row' + (participants.has(Number(r.user_id)) ? ' final' : '') + '">' +
      '<b>' + Number(r.rank) + '</b>' +
      '<span>' + escapeHtml(r.name) + (r.class_name ? ' · ' + escapeHtml(r.class_name) : '') + '</span>' +
      '<em>' + Number(r.rating) + ' · ' + Number(r.races) + ' г.' +
        (r.wins ? ' · ' + Number(r.wins) + ' поб.' : '') +
        (r.provisional ? ' · новичок' : '') + '</em>' +
    '</div>').join('') + '</div>' +
    '<p class="cp-hint">Elo: старт 1200, K=24 (первые 5 гонок — 32). Тренировки не считаются.</p>' +
    '<div class="cp-foot"><a class="cp-linkbtn" href="https://fly.nayanovaacademy.ru/records.html" target="_blank" rel="noopener">Доска рекордов</a> ' +
      '<a class="cp-linkbtn" href="https://fly.nayanovaacademy.ru/results-admin.html" target="_blank" rel="noopener">Полная история на сайте</a></div>';
}
function compAdminRender(c, self){
  if(!COMP_ADMIN_PAGE) return;
  document.body.classList.add('comp-admin');
  if(!c){
    compAdminBoot();
    return;
  }
  compLoadTrack(c.track, false);
  const viewOnly = compViewOnly(self);
  const key = [
    c.phase, c.track, (c.tracks || []).join(','),
    viewOnly ? 1 : 0,
    c.currentHeat && c.currentHeat.id, c.currentHeat && c.currentHeat.track,
    c.currentHeat && (c.currentHeat.participants || []).join(','),
    c.nextHeat && c.nextHeat.id, c.nextHeat && c.nextHeat.track,
    c.nextHeat && (c.nextHeat.participants || []).join(','),
    c.lastHeat && c.lastHeat.id, c.lastHeat && c.lastHeat.track,
    c.lastHeat && c.lastHeat.replayId,
    c.currentHeat && c.currentHeat.replayId, c.activeHeat && c.activeHeat.replayId,
    (c.students || []).map(s => s.id + ':' + s.name + ':' + (s.className || '')).join(','),
    c.rated ? 1 : 0,
    c.standings && c.standings.map(r => r.place + ':' + r.sid + ':' + (r.note || '') + ':' + (r.fin == null ? '' : r.fin)).join(','),
    c.stations && c.stations.map(s => s.id + ':' + (s.connected ? 1 : 0)).join(','),
    c.currentHeat && JSON.stringify(c.currentHeat.assignments || {}),
    c.nextHeat && JSON.stringify(c.nextHeat.assignments || {}),
    compNotice, compBoardOpen,
  ].join('|');
  if(key === compRenderedKey && c.phase !== 'running' && c.phase !== 'countdown') return;
  compRenderedKey = key;

  const inRace = c.phase === 'running' || c.phase === 'countdown';
  const picking = compIsPicking(c);
  const showPrep = !inRace || compBoardOpen;
  const phaseLabel = picking ? 'Игроки выбирают камеру' : compPhaseText(c.phase);
  const current = c.currentHeat || c.activeHeat;
  const head = '<div class="cp-live-title"><span>ТУРНИР · ' + escapeHtml(c.className || 'КЛАСС') + '</span>' +
    '<b>' + escapeHtml(c.title || '') + '</b></div>' +
    '<div class="cp-live-sub">' + escapeHtml(compTracksLabel(c)) + ' · ' + (c.rated ? 'РЕЙТИНГОВАЯ' : 'ТРЕНИРОВКА') +
      ' · ' + phaseLabel +
      ' · до ' + (Number(c.heatSize) || 6) + ' в заезде' +
      (current ? ' · ' + escapeHtml(current.label) : '') +
      (viewOnly ? ' · НАБЛЮДАТЕЛЬ · ТОЛЬКО ПРОСМОТР' : '') + '</div>';

  const topRows = (c.standings || []).slice(0, 8).map(r =>
    '<div class="cp-live-row ' + compStatusClass(r.status) + '"><b>' + compPlaceText(r.place) + '</b><span>' + escapeHtml(r.name) + '</span><em>' + escapeHtml(r.note || '') + '</em></div>').join('');
  compAdminEl.innerHTML = head +
    '<div class="cp-live-rows">' + (topRows || '<div class="cp-muted">Нет участников</div>') + '</div>' +
    '<div class="cp-live-actions">' +
      (inRace ? '<button type="button" data-comp="board">' + (compBoardOpen ? 'Скрыть доску' : 'Сетка и положение') + '</button>' : '') +
      (inRace && !picking && !viewOnly ? '<button type="button" data-comp="finish">■ Завершить заезд</button>' : '') +
    '</div>' +
    (compNotice ? '<div class="cp-note ' + (compNoticeOk ? 'ok' : 'err') + '">' + escapeHtml(compNotice) + '</div>' : '');

  compPrepEl.classList.toggle('show', showPrep);
  if(!showPrep){ compPrepEl.innerHTML = ''; return; }

  let body = '';
  if(c.phase === 'prep'){
    const heat = current;
    body = '<div class="cp-section"><div class="cp-kicker">ЗАЕЗД · ' + escapeHtml(heat ? heat.label : '—') + '</div>' +
      '<h3>' + escapeHtml((c.rounds.find(r => r.heats.some(h => heat && h.id === heat.id)) || {}).name || '') + '</h3>' +
      compAssignGrid(c, heat, { readOnly: viewOnly }) +
      '<div class="cp-participants"><span>Участники:</span> ' +
        ((heat && heat.participants || []).map(sid => '<b class="cp-pill">' + escapeHtml(compStudentNameById(c, sid)) + '</b>').join('')) +
      '</div>' +
      compRosterHtml(c, viewOnly) +
      (c.startedOnce || compHasMultiTracks(c)
        ? '<div class="cp-track"><span>Набор трасс: <b>' +
            escapeHtml((c.tracks && c.tracks.length ? c.tracks.map(compTrackName).join(', ') : compTrackName(c.track))) + '</b></span>' +
            (compHasMultiTracks(c) ? '<span class="cp-muted">В «накоплении очков» трассы чередуются; следующую можно выбрать вручную.</span>' : '') +
          '</div>' + compNextTrackSelectHtml(c, viewOnly)
        : '<div class="cp-track">' + (viewOnly
            ? '<span>Трасса: <b>' + escapeHtml(compTrackName(c.track)) + '</b></span><span class="cp-muted">Выбирает организатор</span>'
            : '<label>Трасса: <select id="cpTrack">' + compRaceOptionsHtml(c) + '</select></label>' +
              '<span class="cp-muted">Трассу можно будет менять перед каждым заездом</span>') + '</div>') +
      '<div class="cp-track"><label><input type="checkbox" id="cpRated"' + (c.rated ? ' checked' : '') +
        (c.startedOnce || viewOnly ? ' disabled' : '') + '> Рейтинговая гонка</label>' +
        '<span class="cp-muted">' + (c.startedOnce
          ? 'Тип зафиксирован после первого заезда'
          : (viewOnly ? 'Тип турнира задаёт организатор'
            : 'Тренировка не влияет на рейтинг, но сохраняется в истории')) + '</span></div>' +
      '<div class="cp-foot">' +
        (viewOnly
          ? '<span class="cp-muted">Старт заезда выполняет организатор со своей доски.</span>'
          : '<button class="cp-primary" type="button" data-comp="start"' + (heat && heat.assignmentsReady ? '' : ' disabled') + '>▶ Начать заезд</button>') +
        '<button type="button" data-comp="refresh">Обновить</button>' +
        (viewOnly ? '' : '<button class="cp-danger" type="button" data-comp="close">Закрыть соревнование</button>') +
      '</div></div>';
  } else if(c.phase === 'heat_done'){
    const last = c.lastHeat;
    const next = c.nextHeat;
    body = '<div class="cp-section"><div class="cp-kicker">ЗАЕЗД ЗАВЕРШЁН · ' + escapeHtml(last ? last.label : '') +
      (compHasMultiTracks(c) && last && last.track ? ' · ' + escapeHtml(compTrackName(last.track)) : '') + '</div>' +
      compResultsHtml(c, last) +
      compRosterHtml(c, viewOnly) +
      (next ? '<h3>Следующий заезд · ' + escapeHtml(next.label) + ' · ' + escapeHtml(compHeatTrackName(c, next)) + '</h3>' +
        compNextTrackSelectHtml(c, viewOnly) +
        compAssignGrid(c, next, { readOnly: viewOnly }) : '<p class="cp-muted">Следующего заезда нет — финал завершён.</p>') +
      '<div class="cp-foot">' +
        (viewOnly
          ? '<span class="cp-muted">Следующий заезд запускает организатор.</span>'
          : '<button class="cp-primary" type="button" data-comp="next">' + (next ? 'Готовить следующий заезд →' : 'Показать итог') + '</button>') +
        '<button type="button" data-comp="refresh">Обновить</button>' +
        (viewOnly ? '' : '<button class="cp-danger" type="button" data-comp="close">Закрыть соревнование</button>') +
      '</div></div>';
  } else if(c.phase === 'finished'){
    body = '<div class="cp-section"><div class="cp-kicker">СОРЕВНОВАНИЕ ЗАВЕРШЕНО</div>' +
      '<h3>Итоговое положение</h3>' + compStandingsHtml(c, true) +
      '<div class="cp-foot">' +
        '<a class="cp-linkbtn" href="https://fly.nayanovaacademy.ru/" target="_blank" rel="noopener">На сайт</a>' +
        (viewOnly ? '' : '<button class="cp-danger" type="button" data-comp="close">Закрыть соревнование</button>') +
      '</div></div>';
  } else {
    body = '<div class="cp-section"><div class="cp-kicker">' + (picking ? 'ПОДГОТОВКА К СТАРТУ' : 'ЗАЕЗД ИДЁТ') + '</div>' +
      '<h3>' + escapeHtml(current ? current.label : '') + ' · ' + escapeHtml(compHeatTrackName(c, current)) + '</h3>' +
      '<p class="cp-muted">' + (picking
        ? 'Игроки выбирают камеру кнопкой C — отсчёт начнётся автоматически.'
        : 'Трансляция — на доске наблюдателя. Ниже — сетка и текущее положение.') + '</p>' +
      '<h3>Положение</h3>' + compStandingsHtml(c, false) +
      '<div class="cp-foot"><button type="button" data-comp="board">Скрыть доску</button>' +
        (picking || viewOnly ? '' : '<button class="cp-danger" type="button" data-comp="finish">■ Завершить заезд</button>') +
      '</div></div>';
  }

  compPrepEl.innerHTML = '<div class="cp-card">' +
    '<div class="cp-head"><div><div class="cp-kicker">СОРЕВНОВАНИЕ' + (viewOnly ? ' · НАБЛЮДАТЕЛЬ' : '') + '</div>' +
      '<h2>' + escapeHtml(c.title || 'Турнир') + '</h2>' +
      '<div class="cp-sub">' + escapeHtml(c.className || 'Класс') + ' · ' + escapeHtml(compFormatName(c.format)) + ' · ' + escapeHtml(compTracksLabel(c)) + ' · ' + escapeHtml(compModeName(c.mode)) + ' · БПЛА: ' + escapeHtml(compDroneLabel(c)) + ' · ' + phaseLabel + '</div></div>' +
      (inRace ? '<button type="button" class="cp-x" data-comp="board" title="Свернуть доску">✕</button>' : '') + '</div>' +
    (compNotice ? '<div class="cp-note ' + (compNoticeOk ? 'ok' : 'err') + '">' + escapeHtml(compNotice) + '</div>' : '') +
    body +
    ((c.phase === 'prep' || c.phase === 'heat_done') && !viewOnly ? compStationPickerHtml(c) : '') +
    '<details class="cp-details"><summary>Рейтинг</summary>' + compRatingHtml(c) + '</details>' +
    '<details class="cp-details"><summary>Текущее турнирное положение</summary>' + compStandingsHtml(c, c.phase === 'finished') + '</details>' +
    '<details class="cp-details"><summary>Турнирная сетка</summary>' + compBracketHtml(c) + '</details>' +
    '<details class="cp-details"><summary>Ссылки для компьютеров 109/110/114 и наблюдателей</summary>' +
      '<div class="cp-links">' + compStationLinks(c.stationIds).map(x =>
        '<div><b>' + escapeHtml(x.id) + '</b> <code>' + escapeHtml(x.url) + '</code></div>').join('') +
        '<div><b>Наблюдатель</b> <code>' + escapeHtml(compWatchUrl() || 'ссылка появится после создания турнира') + '</code></div></div>' +
      '<button type="button" data-comp="copy-links">Скопировать все ссылки</button> ' +
      '<button type="button" data-comp="copy-watch"' + (compWatchUrl() ? '' : ' disabled') + '>Ссылка наблюдателя</button>' +
      '<p class="cp-hint">Ссылка наблюдателя открывает турнир без управления — её можно открыть на нескольких компьютерах.</p></details>' +
    '</div>';
}
function compBeginHeat(c, self){
  netRoom.compToken = c.currentHeat ? c.currentHeat.startToken : '';
  netRoom.compActive = true;
  netRoom.compBlocked = false;
  netRoom.compLocalDone = false;
  compApplyDrone(c);
  hideStart();
  hideOverlay();
  soloCountdownCancel();
  paused = false;
  compLoadTrack(c.track, true);
  netPlaceLocalAtSpawn();
  netRaceStop();
  setFlightMode(c.mode || 'angle');
  drone.visible = camMode !== 3;
  shadowBlob.visible = true;
  netRace.active = true;
  const heatMeta = c.currentHeat || c.activeHeat || {};
  netRace.epoch = String(heatMeta.startToken || c.startToken || '');
  const serverElapsed = compServerElapsed(c);
  if(c.phase === 'running' && serverElapsed > 0){
    /* Возврат в уже идущий заезд: никакого нового 15-секундного отсчёта.
       Локальное гоночное время продолжаем от серверного elapsed. */
    const elapsed = serverElapsed;
    netRace.phase = 'running';
    netRace.countdown = 0;
    netRace.countdownEndsAt = 0;
    netRace.cdSec = 0;
    netRace.camSec = 0;
    netRace.startedAt = compLocalStart(c, elapsed);
    if(levelState) levelState.wallElapsed = elapsed;
    if(countdownEl) countdownEl.classList.remove('show', 'wait', 'pick');
  } else {
    netRace.phase = 'countdown';
    netRace.startedAt = 0;
    /* Дедлайн берём абсолютный (startAtMs в часах релея) — тогда сборка сцены
       трассы и задержка доставки не сдвигают старт этой станции. */
    const deadline = compStartDeadline(c);
    if(deadline > 0){
      netRace.countdownEndsAt = deadline;
      netRace.countdown = countdownFromDeadline(deadline, performance.now());
    } else {
      const startsIn = c.startsInMs != null ? Number(c.startsInMs) : 15000;
      netRace.countdown = Math.max(0.6, startsIn / 1000);
      netRace.countdownEndsAt = performance.now() + netRace.countdown * 1000;
    }
    netRace.cdSec = Math.max(0.1, Number(c.countdownMs || 5000) / 1000);
    netRace.camSec = Math.max(0, Number(c.pickMs || 10000) / 1000);
    renderCountdown();
  }
  netRace.selfFailed = false;
  netRace.spectatorResultShown = true;
  netRace.results.clear();
  netRace.ready.clear();
  compStationLive(c, self);
}
/* Абсолютный дедлайн старта заезда в локальной шкале performance.now().
   Сервер присылает startAtMs (свой Date.now), сдвиг часов релея уже посчитан,
   поэтому у всех станций это один и тот же момент. 0 — если синхронизации
   ещё нет или данные подозрительные: тогда работает старый относительный
   отсчёт от момента получения. */
function compStartDeadline(c){
  if(!c) return 0;
  const abs = Number(c.startAtMs) || 0;
  if(!(abs > 0)) return 0;
  const deadline = relayDeadlineAt(abs);
  if(!(deadline > 0)) return 0;
  const left = deadline - performance.now();
  const maxWindow = (Number(c.pickMs) || 10000) + (Number(c.countdownMs) || 5000);
  /* Больше окна подготовки старт быть не может — значит, замер часов битый. */
  if(left > maxWindow + 5000) return 0;
  return deadline;
}
/* Локальное performance.now, соответствующее серверному старту заезда. */
function compLocalStart(c, elapsed){
  const abs = Number(c && c.raceStartedAtMs) || 0;
  const local = abs > 0 ? relayDeadlineAt(abs) : 0;
  const now = performance.now();
  if(local > 0 && local <= now) return local;
  return now - Math.max(0, Number(elapsed) || 0) * 1000;
}
function compServerElapsed(c){
  if(!c) return 0;
  /* При синхронизированных часах elapsed считается по абсолютному startedAt:
     задержка доставки снимка уже не накапливается. */
  const abs = Number(c.raceStartedAtMs) || 0;
  if(abs > 0 && relayClock.ok){
    return Math.max(0, (relayNowMs() - abs) / 1000);
  }
  const base = Number(c.raceElapsed) || 0;
  const at = Number(netRoom.compAt) || performance.now();
  return elapsedFromServer(base, at, performance.now());
}
function compSyncRunningClock(c){
  if(!c || c.phase !== 'running' || !(compServerElapsed(c) > 0) || !netRace.active) return;
  const elapsed = compServerElapsed(c);
  const local = netRace.startedAt
    ? Math.max(0, (performance.now() - netRace.startedAt) / 1000)
    : -1;
  /* Серверный startedAt — источник истины. Небольшой дрейф не дёргаем,
     заметное расхождение (вкладка была в фоне, reconnect) исправляем. */
  if(netRace.phase !== 'running' || Math.abs(local - elapsed) > 1.0){
    netRace.phase = 'running';
    netRace.countdown = 0;
    netRace.countdownEndsAt = 0;
    netRace.startedAt = compLocalStart(c, elapsed);
    if(levelState) levelState.wallElapsed = elapsed;
    if(countdownEl) countdownEl.classList.remove('show', 'pick', 'wait');
  }
}
function compLocalFinish(failed){
  netRaceSendState(true);
  pilotRecordCompHeat(failed);
  netRoom.compLocalDone = true;
  netRoom.compActive = false;
  netRoom.compBlocked = true;
  netRace.active = false;
  netRace.phase = 'idle';
  netRace.selfFailed = !!failed;
  if(raceBoardEl) raceBoardEl.classList.remove('show');
  if(countdownEl) countdownEl.classList.remove('show');
  drone.visible = false;
  shadowBlob.visible = false;
  guideArrow.visible = false;
  if(compLiveEl) compLiveEl.classList.remove('show');
  if(compStationEl){
    compStationEl.classList.add('show');
    compStationEl.innerHTML = '<div class="cs-wait-in">' +
      '<div class="cs-kicker">ЗАЕЗД ЗАВЕРШЁН</div>' +
      '<div class="cs-name">' + escapeHtml((netRoom.compSelf && netRoom.compSelf.name) || 'Ученик') + '</div>' +
      '<div class="cs-state">' + (failed ? 'Сход. Ждём итогов заезда…' : 'Финиш! Ждём итогов заезда…') + '</div>' +
      '<div class="cs-hint">Не закрывайте страницу — учитель увидит результат и объявит следующий заезд.</div>' +
      '</div>';
  }
}
function compStopLocal(){
  netRaceStop();
  netRoom.compActive = false;
  netRoom.compBlocked = true;
  netRoom.compLocalDone = false;
  drone.visible = false;
  shadowBlob.visible = false;
  guideArrow.visible = false;
  netRoom.compSeenPhase = (netRoom.comp && netRoom.comp.phase) || '';
}
function compStationLive(c, self){
  if(!compLiveEl) return;
  const heat = c.currentHeat || c.activeHeat || {};
  compLiveEl.innerHTML =
    '<span class="cl-name">' + escapeHtml((self && self.name) || 'Ученик') + '</span>' +
    '<span class="cl-pc">' + escapeHtml(NET_STATION || '') + '</span>' +
    '<span class="cl-heat">' + escapeHtml(heat.label || 'Заезд') + '</span>' +
    '<span class="cl-track">' + escapeHtml(compHeatTrackName(c, heat)) + '</span>';
  compLiveEl.classList.add('show');
}
/* Итоговый результат строки положения: время финала либо пояснение. */
function compStandResultText(r){
  if(r.status === 'out') return r.note || 'выбыл';
  if(r.fin != null) return Number(r.fin).toFixed(2) + ' с';
  return r.note || '';
}
function compHeatResultText(r){
  if(r.failed) return 'сход';
  if(r.fin != null) return Number(r.fin).toFixed(2) + ' с';
  return r.done ? 'финиш' : '—';
}
/* Итоговый экран компьютера: таблица положения + все результаты заездов. */
function compFinalHtml(c, self){
  const mySid = Number(self && self.sid) || 0;
  const myRow = (c.standings || []).find(r => Number(r.sid) === mySid);
  const myStudent = (c.students || []).find(s => Number(s.id) === mySid);
  const myRating = myStudent && myStudent.rating ? myStudent.rating : null;
  const standings = (c.standings || []).slice().sort((a, b) => a.place - b.place);
  const standRows = standings.length
    ? standings.map(r =>
      '<tr' + (mySid && Number(r.sid) === mySid ? ' class="me"' : '') + '>' +
        '<td class="p">' + compPlaceText(r.place) + '</td>' +
        '<td class="n">' + escapeHtml(r.name) + '</td>' +
        '<td class="r">' + escapeHtml(compStandResultText(r)) + '</td>' +
      '</tr>').join('')
    : '<tr><td class="none" colspan="3">Нет участников.</td></tr>';

  const roundBlocks = (c.rounds || []).map(round => {
    const heats = (round.heats || []).filter(h => (h.results || []).length);
    if(!heats.length) return '';
    const heatBlocks = heats.map(h => {
      const rows = h.results.slice().sort((a, b) => a.place - b.place).map(r =>
        '<tr' + (mySid && Number(r.sid) === mySid ? ' class="me"' : '') + '>' +
          '<td class="p">' + compPlaceText(r.place) + '</td>' +
          '<td class="n">' + escapeHtml(compStudentNameById(c, r.sid)) + '</td>' +
          '<td class="r">' + escapeHtml(compHeatResultText(r)) + '</td>' +
        '</tr>').join('');
      return '<div class="cs-heat"><div class="cs-heat-t">' + escapeHtml(h.label || 'Заезд') +
        (h.track ? ' · ' + escapeHtml(compTrackName(h.track)) : '') + '</div>' +
        '<table class="cs-table"><tbody>' + rows + '</tbody></table></div>';
    }).join('');
    return '<div class="cs-round"><div class="cs-round-t">' + escapeHtml(round.name || '') + '</div>' + heatBlocks + '</div>';
  }).join('');

  return '<div class="cs-final">' +
    '<div class="cs-kicker">СОРЕВНОВАНИЕ · ' + escapeHtml(c.className || '') + '</div>' +
    '<div class="cs-final-head">' +
      (myRow ? '<div class="cs-place">' + myRow.place + '</div>' : '') +
      '<div class="cs-final-title">' +
        '<div class="cs-name">' + escapeHtml(myRow ? myRow.name : (c.title || c.className || 'Соревнование')) + '</div>' +
        '<div class="cs-state">' + (myRow ? 'место в соревновании' : 'Соревнование завершено') + '</div>' +
        '<div class="cs-hint">' + (myRow ? escapeHtml(c.title || '') + ' · ' : '') + escapeHtml(compTracksLabel(c)) + '</div>' +
        (myRating ? '<div class="cs-hint">Рейтинг: <b>' + Math.round(Number(myRating.rating) || 0) + '</b>' +
          (myRating.races ? ' · ' + Number(myRating.races) + ' рейт. гонок' : '') + '</div>' : '') +
      '</div>' +
    '</div>' +
    '<div class="cs-final-grid">' +
      '<section><h3>Итоговое положение</h3>' +
        '<table class="cs-table cs-stand">' +
          '<thead><tr><th class="p">#</th><th class="n">Участник</th><th class="r">Результат</th></tr></thead>' +
          '<tbody>' + standRows + '</tbody>' +
        '</table>' +
      '</section>' +
      '<section><h3>Все результаты</h3>' +
        (roundBlocks || '<p class="cs-hint">Заезды не проводились.</p>') +
      '</section>' +
    '</div>' +
    '<div class="cs-hint">Соревнование завершено. Результаты остаются на экране.</div>' +
  '</div>';
}
function compStudentResultHtml(c, self){
  const sid = self && self.sid;
  const final = (c.standings || []).find(r => Number(r.sid) === Number(sid));
  const last = compHeatResultFor(c, sid);
  if(c.phase === 'finished'){
    return '<div class="cs-place">' + (final ? final.place : '—') + '</div>' +
      '<div class="cs-state">' + (final ? 'место в соревновании' : 'соревнование завершено') + '</div>' +
      (last ? '<div class="cs-hint">Последний заезд: ' + escapeHtml(last.label) + ' · ' +
        (last.failed ? 'сход' : (last.fin != null ? Number(last.fin).toFixed(2) + ' с' : '—')) + '</div>' : '');
  }
  if(c.phase === 'heat_done'){
    const res = (c.lastHeat && c.lastHeat.results || []).find(r => Number(r.sid) === Number(sid));
    if(res){
      return '<div class="cs-place">' + res.place + '</div>' +
        '<div class="cs-state">' + (res.failed ? 'сход в заезде' : 'место в заезде') + '</div>' +
        '<div class="cs-hint">' + escapeHtml(c.lastHeat.label) + ' · ' +
          (res.failed ? 'сход' : (res.fin != null ? Number(res.fin).toFixed(2) + ' с' : '—')) + '</div>';
    }
    return '<div class="cs-state">Заезд завершён</div><div class="cs-hint">Ожидайте следующего заезда.</div>';
  }
  return '';
}
function compStudentOnState(c, self){
  document.body.classList.add('comp-station');
  compStationEl.classList.add('show');
  if(!c){
    if(compLiveEl) compLiveEl.classList.remove('show');
    compStationNotice('Ожидание соревнования. Учитель ещё не запустил турнир.', false);
    return;
  }
  if(self && self.name) netRoom.selfName = self.name;
  if(c.phase === 'finished'){
    compStopLocal();
    if(compLiveEl) compLiveEl.classList.remove('show');
    netRoom.compActive = false;
    netRoom.compBlocked = true;
    compStationEl.innerHTML = compFinalHtml(c, self);
    compStationEl.classList.add('show');
    return;
  }
  if(self && self.allowed === false){
    compStopLocal();
    if(compLiveEl) compLiveEl.classList.remove('show');
    compStationEl.classList.add('show');
    compStationEl.innerHTML = '<div class="cs-wait-in">' +
      '<div class="cs-kicker">СОРЕВНОВАНИЕ · ' + escapeHtml(c.className || '') + '</div>' +
      '<div class="cs-name">Компьютер ' + escapeHtml(self.station || NET_STATION || '') + '</div>' +
      '<div class="cs-state">Этот компьютер не задействован в соревновании.</div>' +
      '<div class="cs-hint">Учитель выбрал другие компьютеры. Ожидайте или сообщите учителю.</div>' +
      '</div>';
    return;
  }
  const active = !!(self && self.active);
  netRoom.compActive = active && !netRoom.compLocalDone;
  netRoom.compBlocked = !active || netRoom.compLocalDone;
  const heat = c.currentHeat || c.activeHeat || {};
  if(active && (c.phase === 'countdown' || c.phase === 'running')){
    const token = heat.startToken || '';
    if(token && token !== netRoom.compToken){
      netRoom.compLocalDone = false;
      compBeginHeat(c, self);
    }
    if(netRoom.compLocalDone){
      compStationEl.classList.add('show');
      return;
    }
    if(c.phase === 'running' && netRoom.compActive && !netRace.active && !netRoom.compBlocked){
      /* Стадия 'running' уже идёт, а локальный заезд так и не стартовал
         (сообщение о старте потерялось, вкладка была в фоне). Раньше здесь
         был no-op, и станция не летела вовсе — запускаем заезд сейчас. */
      compBeginHeat(c, self);
    }
    compSyncRunningClock(c);
    compStationEl.classList.remove('show');
    compStationLive(c, self);
    return;
  }

  compStopLocal();
  if(compLiveEl) compLiveEl.classList.remove('show');
  const name = (self && self.name) || NET_STATION || 'Ученик';
  const assignedHere = !!(self && self.sid);
  const showPlace = !!(self && self.place && c.phase === 'heat_done');
  let state = '';
  if(c.phase === 'prep'){
    const myHeat = c.currentHeat;
    const inHeat = myHeat && (myHeat.participants || []).some(sid => Number(sid) === Number(self && self.sid));
    if(inHeat) state = 'Вы в заезде ' + escapeHtml(myHeat.label) + '. Сядьте за компьютер ' + escapeHtml(NET_STATION) + ' и ждите команды учителя.';
    else state = 'Ваш заезд позже. Ожидайте команды учителя.';
  } else if(c.phase === 'heat_done' || c.phase === 'finished'){
    state = compStudentResultHtml(c, self);
  } else if(c.phase === 'countdown' || c.phase === 'running'){
    state = 'Сейчас едет другой заезд. Ожидайте своей очереди.';
  }
  compStationEl.innerHTML = '<div class="cs-wait-in">' +
    '<div class="cs-kicker">СОРЕВНОВАНИЕ · ' + escapeHtml(c.className || '') + '</div>' +
    '<div class="cs-name">' + escapeHtml(name) + '</div>' +
    '<div class="cs-pc">Компьютер: <b>' + escapeHtml(NET_STATION || '—') + '</b></div>' +
    '<div class="cs-state">' + state + '</div>' +
    (showPlace ? '<div class="cs-hint">Текущее место в турнире: <b>' + compPlaceText(self.place) + '</b>' +
      (self.note ? ' · ' + escapeHtml(self.note) : '') + '</div>' : '') +
    '<div class="cs-hint">' + escapeHtml(compTracksLabel(c)) +
      (c.phase === 'prep' && assignedHere ? ' · ваш заезд: ' + escapeHtml(heat.label || '') + ' · ' + escapeHtml(compHeatTrackName(c, heat)) : '') +
      '. Не закрывайте страницу.</div>' +
    '</div>';
}
function compOnState(m){
  if(!NET_STATION && !COMP_ADMIN_PAGE) return;
  const c = m.comp || null;
  const self = m.self || null;
  netRoom.compAt = performance.now();
  if(!c){
    netRoom.compId = 0;
    netRoom.compToken = '';
    netRoom.compLocalDone = false;
    netRoom.compActive = false;
    netRoom.compBlocked = true;
    compRestoreDrone();
  } else if (Number(c.id) !== netRoom.compId){
    netRoom.compId = Number(c.id) || 0;
    netRoom.compToken = '';
    netRoom.compLocalDone = false;
    netRoom.compActive = false;
    netRoom.compBlocked = true;
    compNotice = '';
  }
  netRoom.comp = c;
  netRoom.compSelf = self;
  if(c && COMP_ADMIN_PAGE) syncReplaySiteWarning(c.replaySite);
  if(c) compApplyDrone(c);
  if(self && self.name) netRoom.selfName = self.name;
  if(NET_STATION){
    document.body.classList.add('comp-station');
    compStudentOnState(c, self);
    return;
  }
  if(COMP_ADMIN_PAGE){
    document.body.classList.add('comp-admin');
    compAdminOnState(c, self);
  }
}
function compAdminOnState(c, self){
  if(!COMP_ADMIN_PAGE) return;
  document.body.classList.add('comp-admin');
  if(!c){
    compAdminBoot();
    return;
  }
  netUpdateSpectator();
  if(!netRoom.compToken || (c.activeHeat && c.activeHeat.startToken && c.activeHeat.startToken !== netRoom.compToken)){
    netRoom.compToken = c.activeHeat ? c.activeHeat.startToken : '';
    netRace.results.clear();
    netRace.compSidMap = new Map();
    netRace.ready.clear();
    netRace.selfFailed = false;
    netRace.spectatorResultShown = true;
    if(c.phase === 'countdown' || c.phase === 'running'){
      compLoadTrack(c.track, true);
      netRace.active = true;
      netRace.phase = 'countdown';
      netRace.startedAt = 0;
    }
  }
  if(c.phase === 'countdown'){
    netRace.active = true;
    netRace.phase = 'countdown';
    netRace.spectatorResultShown = true;
    netRace.doneClock = 0;
    /* Дедлайн абсолютный (часы релея), чтобы отсчёт на доске не откатывался
       к «15 с» на каждом снимке и совпадал со станциями. */
    const deadline = compStartDeadline(c);
    if(deadline > 0){
      netRace.countdownEndsAt = deadline;
      netRace.countdown = countdownFromDeadline(deadline, performance.now());
    } else {
      netRace.countdown = Math.max(0.6, (Number(c.startsInMs) || 15000) / 1000);
      netRace.countdownEndsAt = performance.now() + netRace.countdown * 1000;
    }
    netRace.cdSec = Math.max(0.1, (Number(c.countdownMs) || 5000) / 1000);
    netRace.camSec = Math.max(0, (Number(c.pickMs) || 10000) / 1000);
    renderCountdown();
  } else if(c.phase === 'running'){
    netRace.active = true;
    netRace.phase = 'running';
    netRace.spectatorResultShown = true;
    const elapsed = compServerElapsed(c);
    if(!netRace.startedAt) netRace.startedAt = compLocalStart(c, elapsed);
    if(countdownEl) countdownEl.classList.remove('show', 'pick', 'wait');
  } else if(c.phase === 'prep'){
    /* Подготовка следующего заезда (STU-03): это не «заезд завершён» —
       студия показывает «Ожидание заезда», часы не убегают. */
    netRace.active = false;
    netRace.phase = 'prep';
    netRace.startedAt = 0;
    netRace.doneClock = 0;
    if(countdownEl) countdownEl.classList.remove('show', 'pick', 'wait');
  } else {
    if(netRace.phase === 'running' && netRace.startedAt){
      netRace.doneClock = Math.max(0, (performance.now() - netRace.startedAt) / 1000);
    }
    netRace.active = false;
    netRace.phase = 'done';
    netRace.startedAt = 0;
    if(countdownEl) countdownEl.classList.remove('show', 'pick', 'wait');
  }
  compAdminRender(c, self);
}
function compHandleClosed(message){
  const wasAdmin = COMP_ADMIN_PAGE;
  stopNet(true);
  compRestoreDrone();
  netSetStatus('○ ' + (message || 'Соревнование закрыто'), false);
  if(wasAdmin){
    compNotice = message || 'Соревнование закрыто';
    compNoticeOk = false;
    compAdminBoot();
  } else {
    netRoom.compBlocked = true;
    drone.visible = false;
    compStationNotice(message || 'Соревнование закрыто. Ожидайте новое.', false);
  }
}
function compCloseRequest(){
  if(!COMP_ADMIN_PAGE) return;
  if(compViewOnly()){ compAdminNotice('Режим наблюдателя: закрыть турнир может только организатор.', false); return; }
  if(!relayReady){ compAdminNotice('Релей не подключён. Закрыть соревнование нельзя.', false); return; }
  if(!confirm('Закрыть соревнование для всех участников?')) return;
  relaySend({ t:'comp_close' });
}
function compAdminClick(e){
  const btn = e.target.closest('button[data-comp]');
  if(!btn) return;
  const action = btn.dataset.comp;
  if(action === 'refresh'){ compNotice = ''; relaySend({ t:'comp_sync' }); return; }
  if(!relayReady){ compAdminNotice('Релей не подключён. Проверьте, что сервер запущен, и обновите страницу.', false); return; }
  if(compViewOnly() && ['start','finish','next','close','save-stations','clear-stations','add-student','remove-student'].indexOf(action) >= 0){
    compAdminNotice('Режим наблюдателя: управление доступно только организатору.', false);
    return;
  }
  if(action === 'start') relaySend({ t:'comp_start' });
  else if(action === 'finish'){
    if(confirm('Завершить текущий заезд и зафиксировать результаты?')) relaySend({ t:'comp_finish' });
  } else if(action === 'next') relaySend({ t:'comp_next' });
  else if(action === 'close') compCloseRequest();
  else if(action === 'save-stations'){
    const list = [...compPrepEl.querySelectorAll('input[data-admin-station]:checked')]
      .map(cb => normalizeStation(cb.dataset.adminStation || cb.value))
      .filter(Boolean);
    if(list.length > 6){ compAdminNotice('Можно выбрать не более 6 компьютеров.', false); return; }
    relaySend({ t:'comp_set_stations', stations: list });
  }
  else if(action === 'clear-stations'){
    compPrepEl.querySelectorAll('input[data-admin-station]').forEach(cb => { cb.checked = false; });
  }
  else if(action === 'add-student'){
    const rosterEl = compPrepEl.querySelector('#cpNewFromRoster');
    const rosterSid = Number(rosterEl && rosterEl.value) || 0;
    if(rosterSid){
      relaySend({ t:'comp_add_student', sid: rosterSid });
    } else {
      const nameEl = compPrepEl.querySelector('#cpNewStudent');
      const classEl = compPrepEl.querySelector('#cpNewClass');
      const name = String((nameEl && nameEl.value) || compDraftName || '').trim();
      const className = String((classEl && classEl.value) || compDraftClass || '').trim();
      if(!name){ compAdminNotice('Выберите ученика из auth-web или укажите имя.', false); return; }
      relaySend({ t:'comp_add_student', name, className });
    }
    compDraftName = '';
    compDraftClass = '';
    compDraftRosterSid = 0;
    compRenderedKey = '';
    compAdminRender(netRoom.comp, netRoom.compSelf);
  }
  else if(action === 'remove-student'){
    const sid = Number(btn.dataset.sid) || 0;
    if(!sid) return;
    const name = compStudentNameById(netRoom.comp, sid);
    if(!confirm('Удалить участника «' + name + '» из турнира?')) return;
    relaySend({ t:'comp_remove_student', sid });
  }
  else if(action === 'board'){ compBoardOpen = !compBoardOpen; compAdminRender(netRoom.comp, netRoom.compSelf); }
  else if(action === 'copy-links'){
    const text = compStationLinks(netRoom.comp && netRoom.comp.stationIds).map(x => x.url)
      .concat([compWatchUrl()]).filter(Boolean).join('\n');
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(()=> compAdminNotice('Ссылки скопированы', true)).catch(()=> window.prompt('Ссылки для компьютеров', text));
    } else {
      window.prompt('Ссылки для компьютеров', text);
    }
  }
  else if(action === 'copy-watch'){
    const text = compWatchUrl();
    if(!text){ compAdminNotice('Ссылка наблюдателя ещё не готова', false); return; }
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(()=> compAdminNotice('Ссылка наблюдателя скопирована', true)).catch(()=> window.prompt('Ссылка наблюдателя', text));
    } else {
      window.prompt('Ссылка наблюдателя', text);
    }
  }
}
function compAdminChange(e){
  if(compViewOnly()) return;
  if(e.target && e.target.id === 'cpNewFromRoster'){
    const sid = Number(e.target.value) || 0;
    compDraftRosterSid = sid;
    const entry = compRosterEntry(netRoom.comp, sid);
    const nameEl = compPrepEl.querySelector('#cpNewStudent');
    const classEl = compPrepEl.querySelector('#cpNewClass');
    compDraftName = '';
    compDraftClass = '';
    if(nameEl){
      nameEl.disabled = !!entry;
      nameEl.value = entry ? entry.name : '';
    }
    if(classEl){
      classEl.disabled = !!entry;
      classEl.value = entry ? (entry.className || '') : '';
    }
    return;
  }
  if(e.target && e.target.id === 'cpTrack'){
    relaySend({ t:'comp_set_track', track: e.target.value });
    compNotice = '';
    return;
  }
  if(e.target && e.target.id === 'cpNextTrack'){
    relaySend({
      t: 'comp_set_next_track',
      track: e.target.value,
      heatId: Number(e.target.dataset.heatId) || 0,
    });
    compNotice = '';
    return;
  }
  if(e.target && e.target.id === 'cpRated'){
    relaySend({ t:'comp_set_rated', rated: !!e.target.checked });
    compNotice = '';
    return;
  }
  const sel = e.target && e.target.closest ? e.target.closest('select[data-admin-assign]') : null;
  if(sel){
    if(!relayReady){ compAdminNotice('Релей не подключён. Проверьте, что вкладка релея открыта.', false); return; }
    relaySend({
      t: 'comp_assign',
      heatId: Number(sel.dataset.heatId) || 0,
      station: sel.dataset.adminAssign || '',
      sid: Number(sel.value) || 0,
    });
  }
}
function compAdminInput(e){
  if(!e.target || compViewOnly()) return;
  if(e.target.id === 'cpNewStudent') compDraftName = e.target.value;
  else if(e.target.id === 'cpNewClass') compDraftClass = e.target.value;
}
function compInitUi(){
  if(compAdminEl) compAdminEl.addEventListener('click', compAdminClick);
  if(compPrepEl){
    compPrepEl.addEventListener('click', compAdminClick);
    compPrepEl.addEventListener('change', compAdminChange);
    compPrepEl.addEventListener('input', compAdminInput);
  }
}
compInitUi();

/* ============================================================
   Камеры
   ============================================================ */
const CAM_MODES = ['Погоня', 'Сверху', 'Фиксированная', 'От 1-го лица'];
let camMode = 3;   /* по умолчанию — вид от 1-го лица (FPV) */
function cycleCamera(){
  camMode = (camMode+1) % CAM_MODES.length;
  updateCamBtn();
  /* оверлей FPV рисуется только в FPV; при уходе из режима стираем его */
  if(camMode !== 3 && fpvCtx) fpvCtx.clearRect(0, 0, innerWidth, innerHeight);
}
updateCamBtn();

const camTarget = new THREE.Vector3();
const camDesired = new THREE.Vector3();
const tmpV = new THREE.Vector3();
/* Переиспользуемые векторы для режима «погоня»: раньше два Vector3
   создавались каждый кадр. */
const _camOff = new THREE.Vector3();
const _camUp = new THREE.Vector3(0, 1, 0);

/* --- Наклон камеры относительно БПЛА (гимбал): Shift + ↑/↓ ---
   Положительный угол — взгляд вверх. В FPV это угол установки камеры (как
   у реальных FPV-камер), в остальных режимах — наклон обзора относительно
   линии «камера → БПЛА». Значение сохраняется в localStorage. */
const CAM_TILT_KEY  = 'pioneer-web-fly-camtilt';
const CAM_TILT_MIN  = -40 * Math.PI/180;   // вниз
const CAM_TILT_MAX  =  60 * Math.PI/180;   // вверх
const CAM_TILT_RATE =  50 * Math.PI/180;   // рад/с при удержании клавиш
let camTilt = 0;
try{
  const v = parseFloat(localStorage.getItem(CAM_TILT_KEY));
  if(isFinite(v)) camTilt = clamp(v, CAM_TILT_MIN, CAM_TILT_MAX);
}catch(_){}
function saveCamTilt(){ try{ localStorage.setItem(CAM_TILT_KEY, String(camTilt)); }catch(_){} }
function camTiltDeg(){ return camTilt * 180 / Math.PI; }
function updateCamTilt(dt){
  if(!(keys.ShiftLeft || keys.ShiftRight)) return;
  const dir = (keys.ArrowUp?1:0) - (keys.ArrowDown?1:0);
  if(!dir) return;
  camTilt = clamp(camTilt + dir * CAM_TILT_RATE * dt, CAM_TILT_MIN, CAM_TILT_MAX);
}

function updateCamera(dt){
  /* в FPV аппарат скрыт целиком: пропеллеры, нос и корпус не загораживают вид */
  drone.visible = camMode !== 3;
  if(camMode === 3){
    /* FPV: камера в носу дрона, ориентация = канонический кватернион дрона.
       Ранний выход: общий lerp/lookAt ниже затёр бы позицию и кватернион. */
    camera.position.copy(state.pos);
    camera.position.add(tmpV.set(0, 0.22, 0.55).applyQuaternion(state.quat));
    camera.quaternion.copy(state.quat);
    /* камера по умолчанию смотрит вдоль локальной −Z, а нос дрона — +Z,
       поэтому разворачиваем FPV-камеру на 180° вокруг вертикали */
    camera.rotateY(Math.PI);
    camera.rotateX(0.08 + camTilt);   // угол установки FPV-камеры (Shift + ↑/↓)
    return;
  } else if(camMode === 0){
    /* позади дрона, вращается вместе с рысканием */
    const off = _camOff.set(0, 3.0, -7.0).applyAxisAngle(_camUp, state.yaw);
    camDesired.copy(state.pos).add(off);
    camera.up.set(0,1,0);
    camTarget.copy(state.pos).add(tmpV.set(Math.sin(state.yaw),0,Math.cos(state.yaw)).multiplyScalar(2));
    camTarget.y = state.pos.y + 0.4;
  }else if(camMode === 1){
    /* строго сверху, север вверху */
    camera.up.set(0,0,-1);
    camDesired.copy(state.pos).add(tmpV.set(0,42,0.001));
    camTarget.copy(state.pos);
  }else{
    /* фиксированный мировой ракурс — видно, как дрон поворачивается */
    camera.up.set(0,1,0);
    camDesired.copy(state.pos).add(tmpV.set(12,6,-12));
    camTarget.copy(state.pos);
  }
  const k = 1 - Math.pow(0.001, dt);
  /* Фиксированная камера раньше сглаживалась константой 0.25 — на 30 fps
     заметно медленнее, чем на 144. Делаем зависимость от dt, как у остальных. */
  const kFixed = 1 - Math.exp(-dt / 0.05);
  camera.position.lerp(camDesired, camMode===2 ? kFixed : k);
  camera.lookAt(camTarget);
  /* дополнительный наклон обзора относительно БПЛА (Shift + ↑/↓) */
  if(camTilt) camera.rotateX(camTilt);
}

/* Плавный FOV: FPV — 105°, остальные — 62°. */
let camFovCurrent = 62;
function updateCameraFov(dt){
  const target = (camMode === 3) ? 105 : 62;
  const k = 1 - Math.exp(-Math.max(0.001, Number(dt) || 0.016) / 0.08);
  camFovCurrent += (target - camFovCurrent) * k;
  if(Math.abs(camFovCurrent - target) > 0.01){
    camera.fov = camFovCurrent;
    camera.updateProjectionMatrix();
  }
}

/* ============================================================
   Сброс — перезапуск текущего уровня
   ============================================================ */
function resetDrone(){ restartLevel(); }

/* Модификаторы управления, задаваемые уровнем (например, отказ мотора).
   Значения 1 = норма; <1 ослабляет соответствующий канал. */
const ctrl = { pitch:1, roll:1, yaw:1, climb:1, biasYaw:0, emergency:false };

/* продвинутые константы acro */
const ACRO_MAX_YAW = 3.4;       // рад/с
const ACRO_MAX_RATE = 6.5;      // рад/с тангаж/крен
const ACRO_RATE_TAU = 0.05;     // базовая инерция отклика ставки, с
const ACRO_RATE_ACCEL = 90;     // предел углового ускорения, рад/с²
/* временные объекты для расчёта ориентации */
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _e = new THREE.Euler();
const _q2 = new THREE.Quaternion();
const _dq = new THREE.Quaternion();
const _yawQ = new THREE.Quaternion();
const Y_AXIS = new THREE.Vector3(0,1,0);
const _up = new THREE.Vector3();
const _wind = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();

/* --- рельеф ---
   По умолчанию земля плоская (y=0). Уровень с `terrain:'forest'` задаёт функцию
   высоты `forestTerrain`, которую используют и физика приземления, и постановка
   объектов леса. `aglAlt()` — высота над рельефом (AGL) для HUD и целей. */
let terrainFn = null;
function groundHeightAt(x, z){ return terrainFn ? terrainFn(x, z) : 0; }
function aglAlt(){
  return state.pos.y - GROUND_REST - groundHeightAt(state.pos.x, state.pos.z);
}
/* лес: список деревьев и пространственная сетка для быстрых столкновений */
let forestTrees = [];
let forestGrid = null;

function updatePhysics(dt){
  /* --- итоговые входы: стики + клавиатура --- */
  const lx = clamp(stickL.x + (keys.KeyD?1:0) - (keys.KeyA?1:0), -1, 1);
  const ly = clamp(stickL.y + (keys.KeyW?1:0) - (keys.KeyS?1:0), -1, 1);
  const rx = clamp(stickR.x + (keys.ArrowRight?1:0) - (keys.ArrowLeft?1:0), -1, 1);
  /* Shift + ↑/↓ — наклон камеры (см. updateCamTilt), а не тангаж */
  const camAdj = keys.ShiftLeft || keys.ShiftRight;
  const ry = clamp(stickR.y + (camAdj?0:(keys.ArrowUp?1:0)) - (camAdj?0:(keys.ArrowDown?1:0)), -1, 1);
  syncStickVisuals(lx, ly, rx, ry);
  appliedSticks.lx = lx; appliedSticks.ly = ly;
  appliedSticks.rx = rx; appliedSticks.ry = ry;

  const throttle = stickThrottle(ly);   // центр стика = расчётное висение (Acro)

  /* --- батарея: расход пропорционален фактическому газу, при разряде тяга
     падает. В Angle газ считает ассистент, поэтому берём значение прошлого
     кадра (задержка в один кадр на расход не влияет). --- */
  const usage = 0.28 + 0.72*appliedThrottle*appliedThrottle;
  /* Запас хода масштабируем от лимита трассы: на Равенхольме (360 с) самая
     быстрая сборка (гоночная + 6S) разряжалась раньше финиша. */
  const lvNow = LEVELS[currentLevelIndex] || {};
  const baseEndurance = Math.max(BASE_ENDURANCE, (Number(lvNow.timeLimit) || 0) * 2.4);
  batteryCharge = Math.max(0, batteryCharge - dt * usage / (baseEndurance * perf.cap + 1));
  const bf = batteryFactor();

  if(flightMode === 'acro'){
    appliedThrottle = throttle;
    updateAcroPhysics(dt, lx, ly, rx, ry, throttle, bf);
  } else {
    updateAnglePhysics(dt, lx, ly, rx, ry, throttle, bf);
  }

  /* --- винты: вращение и лёгкое размытие на высоком газе --- */
  const spin = 8 + appliedThrottle*55;
  const blurOpacity = clamp((spin - 16) / 54, 0, 1) * 0.26;
  if(propBlurMaterial) propBlurMaterial.opacity = blurOpacity;
  for(const p of propellers){
    p.rotation.y += p.userData.dir * spin * dt;
    if(p.userData.blur) p.userData.blur.visible = blurOpacity > 0.015;
  }

  /* --- позиция солнца/тени следует за дроном --- */
  /* Смещение солнца задаём относительно самого дрона по всем осям (включая Y):
     иначе при наборе высоты направление света становилось положе и тени
     объектов на земле удлинялись тем сильнее, чем выше поднялся борт. */
  sun.position.set(state.pos.x+60, state.pos.y+90, state.pos.z+40);
  sun.target.position.copy(state.pos);
  sun.target.updateMatrixWorld();

  /* --- пятно-тень --- */
  shadowBlob.position.set(state.pos.x, groundHeightAt(state.pos.x, state.pos.z) + 0.03, state.pos.z);
  const h = clamp(1 - (state.pos.y-GROUND_REST - groundHeightAt(state.pos.x, state.pos.z))/26, 0.15, 1);
  shadowBlob.scale.setScalar(0.7 + (state.pos.y-GROUND_REST - groundHeightAt(state.pos.x, state.pos.z))*0.05);
  shadowBlob.material.opacity = 0.30 * h;

  updateHUD(appliedThrottle);
}

/* Ветер только на свободных и гоночных картах: в обучающих упражнениях
   воздух спокойный, чтобы не сбивать точные висения/посадки. Базовая
   скорость зависит от карты, направление медленно вращается, поверх —
   порывы и слабая вертикальная составляющая. */
const WIND_BY_MAP = {
  meadow:0.8, city:0.9, canyon:1.4, stadium:0.4,
  forest:0.5, village:0.7, quarry:1.2, port:1.6, alpine:2.4,
  metro:0.25, skyport:1.0, foundry:0.4, city17:0.9, ravenholm:0.5
};
function updateWind(){
  const lv = LEVELS[currentLevelIndex];
  if(!lv || !(lv.free || lv.race)){ _wind.set(0,0,0); return; }
  const key = lv.terrain || lv.map || (lv.free ? cfg.map : 'meadow');
  const s = WIND_BY_MAP[key] ?? 0.6;
  const t = levelState ? levelState.elapsed : 0;
  _wind.set(
    s * (0.70*Math.sin(t*0.13 + 1.7) + 0.30*Math.sin(t*0.47 + 0.3)),
    s * 0.18 * Math.sin(t*0.31 + 1.1),
    s * (0.70*Math.cos(t*0.11) + 0.30*Math.cos(t*0.53 + 0.6))
  );
}

/* ---------- общая динамика: тяга по оси корпуса, гравитация, сопротивление ---------- */
function applyFlightForces(dt, throttle, bf){
  updateWind();
  /* ось тяги — локальная вертикаль корпуса */
  _up.set(0,1,0).applyQuaternion(state.quat);
  /* экран земли: у самой поверхности винты тянут чуть сильнее */
  const agl = state.pos.y - GROUND_REST - groundHeightAt(state.pos.x, state.pos.z);
  const groundEffect = 1 + 0.15 * clamp(1 - agl/2, 0, 1);
  /* просадка напряжения под нагрузкой: на полном газе тяга чуть ниже */
  const sag = 1 - 0.08 * throttle * (1 - 0.5 * batteryCharge);
  /* тяга падает с ростом осевой скорости потока (advance ratio) */
  const axial = state.vel.dot(_up) - _wind.dot(_up);
  const thrust = throttle * GRAVITY * perf.thrust * ctrl.climb * bf *
                 stallFactor(axial) * groundEffect * sag;
  state.vel.addScaledVector(_up, thrust * dt);
  state.vel.y -= GRAVITY * dt;
  /* квадратичное сопротивление относительно воздуха, анизотропное по осям
     корпуса: вперёд меньше, вбок больше. Считаем в локальных осях. */
  const kd = dragCoef();
  _v1.copy(state.vel).sub(_wind);
  const sp = _v1.length();
  if(sp > 1e-5){
    _qi.copy(state.quat).invert();
    _v2.copy(_v1).applyQuaternion(_qi);
    _v2.x *= DRAG_SIDE; _v2.y *= DRAG_VERT; _v2.z *= DRAG_FRONT;
    _v2.applyQuaternion(state.quat);
    state.vel.addScaledVector(_v2, -kd * sp * dt);
  }
}

/* ---------- Angle: ассистент «стик = скорость» + удержание высоты ---------- */
/* Экспонента стика: мелкие отклонения мягче, полный ход остаётся полным. */
function angleExpo(v){
  const a = Math.abs(v);
  return (v < 0 ? -1 : 1) * Math.pow(a, 1.35);
}
/* Экран земли — та же поправка, что и в applyFlightForces. */
function groundEffectAt(agl){
  return 1 + 0.15 * clamp(1 - agl/2, 0, 1);
}
/* Газ, дающий заданное вертикальное ускорение при текущем наклоне и условиях
   полёта (обобщение hoverThrottle: там aVert = 0, наклон нулевой). */
function angleThrottleFor(aVert, cosTilt, bf, agl){
  const axial = state.vel.dot(_up) - _wind.dot(_up);
  const base = GRAVITY * perf.thrust * ctrl.climb * bf *
               stallFactor(axial) * groundEffectAt(agl) * Math.max(0.2, cosTilt);
  if(base < 1e-4) return 0;
  let thr = (GRAVITY + aVert) / base;
  /* просадка напряжения зависит от самого газа — 3 итерации сходятся */
  for(let i = 0; i < 3; i++){
    const sag = 1 - 0.08 * thr * (1 - 0.5 * batteryCharge);
    thr = (GRAVITY + aVert) / (base * Math.max(0.5, sag));
  }
  return clamp(thr, 0, 1);
}

function updateAnglePhysics(dt, lx, ly, rx, ry, throttle, bf){
  /* ветер нужен и контуру высоты, и общей динамике сил */
  updateWind();
  /* --- рыскание (с учётом возможного сноса при отказе) --- */
  state.yaw += (-lx * MAX_YAW_RATE * ctrl.yaw + ctrl.biasYaw) * dt;

  /* --- горизонт: стик задаёт ЦЕЛЕВУЮ скорость по земле ---
     Ошибка скорости превращается в желаемое ускорение, ускорение — в наклон.
     Поэтому отпущенные стики тормозят борт, а ветер компенсируется сам. */
  const fx = Math.sin(state.yaw),  fz = Math.cos(state.yaw);    // вперёд
  const gx = -Math.cos(state.yaw), gz = Math.sin(state.yaw);    // вправо
  const vmax = (model().vmaxH || 12) * (0.70 + 0.30 * bf);
  let vTf = angleExpo(ry) * vmax * ctrl.pitch;
  let vTr = angleExpo(rx) * vmax * ctrl.roll;
  /* диагональ не должна давать прироста сверх предела: ограничиваем модуль */
  const vTlen = Math.hypot(vTf, vTr);
  if(vTlen > vmax){ const k = vmax / vTlen; vTf *= k; vTr *= k; }
  const vTx = fx*vTf + gx*vTr;
  const vTz = fz*vTf + gz*vTr;

  const kd = dragCoef();
  const spdH = Math.hypot(state.vel.x, state.vel.z);
  let ax = (vTx - state.vel.x) / ANGLE_TAU_V;
  let az = (vTz - state.vel.z) / ANGLE_TAU_V;
  /* feedforward: заранее покрываем квадратичное сопротивление, иначе на
     рабочей скорости контур «недотягивает» до заданной скорости */
  if(spdH > 1e-4){
    ax += kd * DRAG_FRONT * spdH * state.vel.x;
    az += kd * DRAG_FRONT * spdH * state.vel.z;
  }
  const aMag = Math.hypot(ax, az);
  if(aMag > ANGLE_ACC_H){
    const k = ANGLE_ACC_H / aMag; ax *= k; az *= k;
  }

  /* --- наклон из ускорения: θ = atan(a/g), знак — по осям корпуса --- */
  const aRef = Math.max(1e-5, Math.hypot(ax, az));
  const theta = Math.min(ANGLE_TILT_MAX, Math.atan2(aRef, GRAVITY));
  const pitchTarget = theta * ((ax*fx + az*fz) / aRef);   // вперёд → нос вниз
  const rollTarget  = theta * ((ax*gx + az*gz) / aRef);   // вправо → крен вправо

  const lk = Math.min(1, LEVEL_RATE*dt);
  state.pitch += (pitchTarget - state.pitch) * lk;
  state.roll  += (rollTarget  - state.roll ) * lk;
  state.quat.setFromEuler(_e.set(state.pitch, state.yaw, state.roll, 'YXZ'));

  /* --- высота: центр стика = держать высоту, отклонение = вертикальная скорость --- */
  const agl = state.pos.y - GROUND_REST - groundHeightAt(state.pos.x, state.pos.z);
  let vyCmd = (ly >= 0 ? ly * ANGLE_VZ_UP : ly * ANGLE_VZ_DOWN) * ctrl.climb;
  /* подушка у земли: не вбиваемся в площадку и держим посадочную скорость */
  if(agl < ANGLE_CUSHION && vyCmd < 0) vyCmd = Math.max(vyCmd, -Math.max(0.35, agl/0.9));
  if(agl <= 0.03 && vyCmd < 0) vyCmd = 0;
  /* ПД по вертикальной скорости + интеграл: он держит высоту и в вираже,
     где наклонённый корпус даёт вертикальную составляющую сопротивления,
     и при вертикальном порыве ветра. */
  const vyErr = vyCmd - state.vel.y;
  let aVert = vyErr / ANGLE_TAU_VY + state.vErrInt;
  if(Math.abs(aVert) < ANGLE_ACC_V){
    state.vErrInt = clamp(state.vErrInt + vyErr * 1.4 * dt, -3, 3);
  }
  aVert = clamp(aVert, -ANGLE_ACC_V, ANGLE_ACC_V);
  if(agl <= 0.03 && aVert < 0) aVert = 0;

  /* газ считаем из требуемой вертикальной тяги при текущем наклоне */
  _up.set(0,1,0).applyQuaternion(state.quat);
  throttle = angleThrottleFor(aVert, _up.y, bf, agl);
  appliedThrottle = throttle;

  applyFlightForces(dt, throttle, bf);
  integrateDrone(dt);
}

/* ---------- Acro: угловые скорости + та же динамика сил ---------- */
function updateAcroPhysics(dt, lx, ly, rx, ry, throttle, bf){
  /* ставки угловых скоростей (рад/с) + инерция отклика: моторы и винты
     не выходят на ставку мгновенно, а догоняют её с постоянной времени.
     Никакого автовыравнивания; AUTHORITY падает при малом газе/разряде
     (airmode-пол ~0.85). */
  const yawCmd    = -lx * ACRO_MAX_YAW  * ctrl.yaw + ctrl.biasYaw;
  const pitchCmd  =  ry * ACRO_MAX_RATE * perf.rate * ctrl.pitch;   // стик вверх → нос вниз
  const rollCmd   =  rx * ACRO_MAX_RATE * perf.rate * ctrl.roll;
  const authority = (0.85 + 0.15 * Math.min(1, throttle*1.2)) * (0.75 + 0.25 * bf);
  const yawTarget   = yawCmd * authority;
  const pitchTarget = pitchCmd * authority;
  const rollTarget  = rollCmd * authority;

  const tau = Math.max(0.035, ACRO_RATE_TAU / Math.max(0.6, perf.rate));
  const kRate = 1 - Math.exp(-dt / tau);
  const maxDelta = ACRO_RATE_ACCEL * perf.rate * dt;
  state.ratePitch += clamp((pitchTarget - state.ratePitch) * kRate, -maxDelta, maxDelta);
  state.rateRoll  += clamp((rollTarget  - state.rateRoll ) * kRate, -maxDelta, maxDelta);
  state.rateYaw   += clamp((yawTarget   - state.rateYaw  ) * kRate, -maxDelta, maxDelta);

  /* вращение вокруг ЛОКАЛЬНЫХ осей корпуса (кватернионная интеграция):
     pitch — вокруг поперечной (X), roll — вокруг продольной (Z) */
  _dq.setFromEuler(_e.set(state.ratePitch*dt, 0, state.rateRoll*dt, 'XYZ'));
  state.quat.multiply(_dq);
  /* рыскание — вокруг ЛОКАЛЬНОЙ вертикали корпуса (Y=up), поэтому наклон
     учитывается: при крене/тангаже рыскание уводит нос по конусу (снос
     `biasYaw` при отказе мотора — тоже в локальной оси) */
  if(state.rateYaw !== 0){
    _yawQ.setFromAxisAngle(Y_AXIS, state.rateYaw*dt);
    state.quat.multiply(_yawQ);
  }
  state.quat.normalize();

  /* согласование угловых величин с ориентацией (HUD/физика/гейты) */
  _e.setFromQuaternion(state.quat, 'YXZ');
  state.pitch = _e.x; state.yaw = _e.y; state.roll = _e.z;

  applyFlightForces(dt, throttle, bf);
  integrateDrone(dt);
}

/* ============================================================
   Столкновения: ОТСКОК от препятствий и рамок ворот.
   Дрон — сфера радиуса DRONE_R; при проникновении выталкиваем его
   на поверхность и отражаем скорость (с потерей на упругость/трение).
   Провал уровня за удар не наступает — только гасится/меняется вектор.
   ============================================================ */
const DRONE_R       = 0.5;    /* радиус корпуса для столкновений */
const BOUNCE_REST   = 0.45;   /* упругость отскока (0..1) */
const BOUNCE_FRIC   = 0.35;   /* потеря касательной скорости */
const _colN = new THREE.Vector3();
const _colT = new THREE.Vector3();
const _colP = new THREE.Vector3();
const _colQ = new THREE.Quaternion();
const _colOff = new THREE.Vector3();
let stadiumSolids = [];   /* AABB-коллайдеры стадиона (собирает buildStadium) */
let trackSolids = [];     /* AABB-коллайдеры городских/деревенских построек */

/* отражение скорости относительно единичной нормали n (наружу поверхности) */
function bounceOff(n){
  const vn = state.vel.dot(n);
  if(vn >= 0) return;                       /* уже расходятся — не отражаем */
  state.vel.addScaledVector(n, -(1 + BOUNCE_REST) * vn);
  const vn2 = state.vel.dot(n);
  _colT.copy(state.vel).addScaledVector(n, -vn2).multiplyScalar(1 - BOUNCE_FRIC);
  state.vel.copy(_colT).addScaledVector(n, vn2);
}

/* отскок от прямоугольного препятствия (AABB или OBB с o.yaw,
   ось наименьшего проникновения в локальных осях препятствия) */
function resolveObstacle(o){
  const [w,h,d] = o.size;
  const hx = w/2 + DRONE_R, hy = h/2 + DRONE_R, hz = d/2 + DRONE_R;
  const dx = state.pos.x - o.pos[0], dy = state.pos.y - o.pos[1], dz = state.pos.z - o.pos[2];
  const yaw = o.yaw || 0;
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  /* мировые координаты → локальные оси препятствия */
  const lx = dx*cy - dz*sy;
  const lz = dx*sy + dz*cy;
  if(Math.abs(lx) >= hx || Math.abs(dy) >= hy || Math.abs(lz) >= hz) return;
  const px = hx - Math.abs(lx), py = hy - Math.abs(dy), pz = hz - Math.abs(lz);
  let nlx = 0, ny = 0, nlz = 0, pen;
  if(px <= py && px <= pz){ pen = px; nlx = lx < 0 ? -1 : 1; }
  else if(py <= pz)      { pen = py; ny = dy < 0 ? -1 : 1; }
  else                   { pen = pz; nlz = lz < 0 ? -1 : 1; }
  const nx = nlx*cy + nlz*sy;
  const nz = -nlx*sy + nlz*cy;
  state.pos.x += nx*pen; state.pos.y += ny*pen; state.pos.z += nz*pen;
  _colN.set(nx, ny, nz);
  bounceOff(_colN);
}

/* отскок от цилиндра (ствол бревна): ось вдоль локальной X, поворот yaw вокруг Y.
   Дрон — сфера DRONE_R; ближайшая точка ищется на цилиндре (бок/торец), поэтому
   у круглого бревна нет лишних углов AABB, а у торцов — скругление радиуса дрона. */
function resolveCylinderObstacle(o){
  const dx = state.pos.x - o.pos[0], dy = state.pos.y - o.pos[1], dz = state.pos.z - o.pos[2];
  const yaw = o.yaw || 0, cy = Math.cos(yaw), sy = Math.sin(yaw);
  /* мировые координаты → локальные: X — ось бревна, Y — вверх, Z — поперёк */
  const lx = dx*cy - dz*sy, lz = dx*sy + dz*cy;
  const rad = o.radius, half = o.halfLen;
  const rr = Math.hypot(dy, lz);
  const qx = clamp(lx, -half, half);
  const k = rr > rad ? rad / rr : 1;       /* ближайшая точка на боковой поверхности */
  const ex = lx - qx, ey = dy*(1 - k), ez = lz*(1 - k);
  const d2 = ex*ex + ey*ey + ez*ez;
  let nx, ny, nz, pen;
  if(d2 > 1e-12){
    const dist = Math.sqrt(d2);
    if(dist >= DRONE_R) return;
    nx = ex/dist; ny = ey/dist; nz = ez/dist;
    pen = DRONE_R - dist;
  } else {
    /* Центр дрона внутри цилиндра: выходим через ближайшую поверхность. */
    const sidePen = rad - rr, capPen = half - Math.abs(lx);
    if(sidePen <= capPen){
      nx = 0;
      if(rr > 1e-9){ ny = dy/rr; nz = lz/rr; } else { ny = 1; nz = 0; }
      pen = DRONE_R + sidePen;
    } else {
      nx = lx < 0 ? -1 : 1; ny = 0; nz = 0;
      pen = DRONE_R + capPen;
    }
  }
  /* локальная нормаль → мировые оси */
  const wnx = nx*cy + nz*sy, wny = ny, wnz = -nx*sy + nz*cy;
  state.pos.x += wnx*pen; state.pos.y += wny*pen; state.pos.z += wnz*pen;
  _colN.set(wnx, wny, wnz);
  bounceOff(_colN);
}

/* отскок от рамы ворот: квадрат (гонки) или кольцо (упражнения) */
function resolveGate(g){
  if(g.type !== 'ring' || !g.pos) return;
  const r = g.r;
  const yaw = g.faceYaw || 0, cy = Math.cos(yaw), sy = Math.sin(yaw);
  const dx = state.pos.x - g.pos[0], dy = state.pos.y - g.pos[1], dz = state.pos.z - g.pos[2];
  /* локальные оси ворот (поворот на -yaw вокруг Y) */
  const lx = dx*cy - dz*sy, lz = dx*sy + dz*cy, ly = dy;
  let nx, ny, barR;
  if(g.raceGate){
    barR = 0.14;                            /* половина толщины бруса */
    if(Math.abs(lx) <= r && Math.abs(ly) <= r){    /* внутри — тянемся к ближайшей стороне */
      const dR = r - lx, dL = lx + r, dT = r - ly, dB = ly + r;
      const m = Math.min(dR, dL, dT, dB);
      nx = lx; ny = ly;
      if(m === dR) nx = r; else if(m === dL) nx = -r; else if(m === dT) ny = r; else ny = -r;
    } else { nx = clamp(lx, -r, r); ny = clamp(ly, -r, r); }
  } else {
    barR = 0.22;                            /* радиус трубы кольца */
    const phi = Math.atan2(ly, lx);
    nx = r*Math.cos(phi); ny = r*Math.sin(phi);
  }
  let ox = lx - nx, oy = ly - ny, oz = lz;
  let dist = Math.hypot(ox, oy, oz);
  const reach = barR + DRONE_R;
  if(dist >= reach){ g._gateTouch = false; return; }
  if(!g._gateTouch){
    /* Касание рамы/кольца — для «чистого круга» (одно касание за подлёт). */
    g._gateTouch = true;
    if(pilotRun && levelSpec && levelSpec.race) pilotRun.gateHits = (pilotRun.gateHits || 0) + 1;
  }
  if(dist < 1e-4){ ox = lx; oy = ly; oz = lz; dist = Math.hypot(ox, oy, oz) || 1; }
  const nlx = ox/dist, nly = oy/dist, nlz = oz/dist;
  /* выталкиваем центр дрона на поверхность бруса и возвращаем в мировые оси */
  const tx = nx + nlx*reach, ty = ny + nly*reach, tz = nlz*reach;
  state.pos.set(g.pos[0] + tx*cy + tz*sy, g.pos[1] + ty, g.pos[2] - tx*sy + tz*cy);
  _colN.set(nlx*cy + nlz*sy, nly, -nlx*sy + nlz*cy);
  bounceOff(_colN);
}

/* отскок от стволов деревьев: цилиндры, выборка по пространственной сетке */
const FOREST_CELL = 18;
function resolveForestTrees(){
  if(!forestGrid) return;
  const cx = Math.floor(state.pos.x / FOREST_CELL), cz = Math.floor(state.pos.z / FOREST_CELL);
  for(let ix = cx-1; ix <= cx+1; ix++) for(let iz = cz-1; iz <= cz+1; iz++){
    const arr = forestGrid.get(ix + ',' + iz);
    if(!arr) continue;
    for(const i of arr){
      const t = forestTrees[i];
      const dx = state.pos.x - t.x, dz = state.pos.z - t.z;
      const reach = t.r + DRONE_R;
      const d2 = dx*dx + dz*dz;
      if(d2 >= reach*reach) continue;
      if(state.pos.y < t.y0 - 0.3 || state.pos.y > t.y1) continue;
      const d = Math.sqrt(d2) || 1;
      const nx = dx/d, nz = dz/d;
      state.pos.x = t.x + nx*reach; state.pos.z = t.z + nz*reach;
      _colN.set(nx, 0, nz);
      bounceOff(_colN);
    }
  }
}

function resolveCollisions(){
  if(!levelState) return;
  const lv = LEVELS[currentLevelIndex];
  if(!lv) return;
  if(lv.obstacles) for(const o of lv.obstacles) resolveObstacle(o);
  for(const o of stadiumSolids) resolveObstacle(o);   /* борта/трибуны/мачты арены */
  for(const o of trackSolids) resolveObstacle(o);     /* дома городской/деревенской трасс */
  /* Движущиеся препятствия трасс: каретки, подвесные контейнеры, ковши, брёвна. */
  if(levelDyn && levelDyn.solids){
    for(const s of levelDyn.solids){
      s.obj.updateWorldMatrix(true, false);
      s.obj.getWorldPosition(_colP);
      /* Смещение центра коллайдера в локальных осях объекта (например, надстройка
         платформы или свисающий шланг крана): визуальная модель не всегда
         симметрична относительно точки привязки. */
      if(s.offset){
        s.obj.getWorldQuaternion(_colQ);
        _colOff.set(s.offset[0] || 0, s.offset[1] || 0, s.offset[2] || 0).applyQuaternion(_colQ);
        _colP.add(_colOff);
      }
      const pos = [_colP.x, _colP.y, _colP.z];
      if(s.shape === 'cylinder'){
        resolveCylinderObstacle({ pos, yaw:s.yaw, radius:s.radius, halfLen:s.halfLen });
      } else {
        resolveObstacle({ pos, size:s.size });
      }
    }
  }
  resolveForestTrees();                                /* стволы деревьев трасс */
  if(!lv.free){
    for(const g of levelGates){
      /* Пройденная рама остаётся видимой и физически твёрдой: зачёт и
         столкновение — независимые состояния. */
      if(g.type !== 'ring') continue;
      resolveGate(g);
    }
  }
}

/* общее завершение шага: интегрирование, земля, границы, модель */
function integrateDrone(dt){
  state.pos.addScaledVector(state.vel, dt);

  const gY = GROUND_REST + groundHeightAt(state.pos.x, state.pos.z);
  if(state.pos.y < gY){
    state.pos.y = gY;
    if(state.vel.y < 0) state.vel.y = 0;
    /* на земле ориентация доворачивается к «ровно на курсе» (и в acro тоже) */
    const gk = Math.min(1, 8*dt);
    _q2.setFromEuler(_e.set(0, state.yaw, 0, 'YXZ'));
    state.quat.slerp(_q2, gk);
    _e.setFromQuaternion(state.quat, 'YXZ');
    state.pitch = _e.x; state.roll = _e.z;
    state.vel.x *= 1 - Math.min(1, 4*dt);
    state.vel.z *= 1 - Math.min(1, 4*dt);
  }
  state.pos.x = clamp(state.pos.x, -WORLD_LIMIT, WORLD_LIMIT);
  state.pos.z = clamp(state.pos.z, -WORLD_LIMIT, WORLD_LIMIT);
  if(state.pos.x <= -WORLD_LIMIT && state.vel.x < 0) state.vel.x = 0;
  if(state.pos.x >=  WORLD_LIMIT && state.vel.x > 0) state.vel.x = 0;
  if(state.pos.z <= -WORLD_LIMIT && state.vel.z < 0) state.vel.z = 0;
  if(state.pos.z >=  WORLD_LIMIT && state.vel.z > 0) state.vel.z = 0;

  resolveCollisions();   /* отскок от препятствий и рамок ворот */
  /* Выталкивание из препятствия могло вернуть борт под землю или за границу. */
  const gY2 = GROUND_REST + groundHeightAt(state.pos.x, state.pos.z);
  if(state.pos.y < gY2){
    state.pos.y = gY2;
    if(state.vel.y < 0) state.vel.y = 0;
  }
  state.pos.x = clamp(state.pos.x, -WORLD_LIMIT, WORLD_LIMIT);
  state.pos.z = clamp(state.pos.z, -WORLD_LIMIT, WORLD_LIMIT);

  /* в acro ограничения уровня по крену не действуют (см. updateLevel) */
  drone.position.copy(state.pos);
  drone.quaternion.copy(state.quat);
}

/* нормализация угла к диапазону [-PI, PI] */


/* ============================================================
   HUD
   ============================================================ */
const vAlt = document.getElementById('vAlt');
const vSpd = document.getElementById('vSpd');
const vThr = document.getElementById('vThr');
const vPitch = document.getElementById('vPitch');
const vRoll = document.getElementById('vRoll');
const vHdg = document.getElementById('vHdg');
const vMode = document.getElementById('vMode');
const vBat = document.getElementById('vBat');
const vCam = document.getElementById('vCam');
const compassArrow = document.getElementById('compassArrow');
let hudLastAt = 0;

function updateHUD(throttle){
  /* 9 записей в DOM каждый кадр — лишнее: телеметрия читается глазом,
     10 Гц достаточно даже для вариометра. */
  const nowAt = performance.now();
  if(nowAt - hudLastAt < 90) return;
  hudLastAt = nowAt;
  const deg = r => r*180/Math.PI;
  vAlt.textContent = aglAlt().toFixed(1) + ' м';
  vSpd.textContent = state.vel.length().toFixed(1) + ' м/с';
  vThr.textContent = Math.round(throttle*100) + '%';
  vPitch.textContent = deg(state.pitch).toFixed(0) + '°';
  vRoll.textContent = deg(state.roll).toFixed(0) + '°';
  if(vMode) vMode.textContent = FLIGHT_MODES[flightMode];
  if(vCam){ const t = camTiltDeg(); vCam.textContent = (t>=0?'+':'') + t.toFixed(0) + '°'; }
  if(vBat){
    const pct = Math.round(batteryCharge*100);
    vBat.textContent = pct + '%';
    vBat.classList.toggle('bat-low', pct < 20);
  }
  let hd = (deg(state.yaw) % 360 + 360) % 360;
  vHdg.textContent = hd.toFixed(0) + '°';
  /* стрелка компаса: 0° = нос вверх (вперёд) */
  compassArrow.style.transform = `rotate(${-hd}deg)`;
  compassArrow.style.borderBottomColor = (levelState && levelState.aligned) ? '#39d353' : '#9fd0ff';
}

/* ============================================================
   FPV HUD (canvas): авиагоризонт, pitch-лестница, компас-лента,
   вариометр, шкала скорости и высоты. Рисуется поверх 3D каждый кадр.
   ============================================================ */
const fpvCanvas = document.getElementById('fpvHud');
const fpvCtx = fpvCanvas ? fpvCanvas.getContext('2d') : null;
const FPV_GREEN = '#7dff8a';
const FPV_OVERLAY_WARN = '#ff5c4d';

function fpvResize(){
  if(!fpvCanvas) return;
  /* Холст в физических пикселях, рисование — в CSS-пикселях (масштаб dpr):
     иначе на retina/HiDPI весь оверлей растягивается и мылится. */
  const dpr = Math.max(1, Math.min(2, devicePixelRatio || 1));
  const w = Math.round(innerWidth * dpr), h = Math.round(innerHeight * dpr);
  if(fpvCanvas.width !== w || fpvCanvas.height !== h){
    fpvCanvas.width = w;
    fpvCanvas.height = h;
  }
  if(fpvCtx) fpvCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
addEventListener('resize', fpvResize);
fpvResize();

function drawFpvHud(){
  if(!fpvCtx) return;
  /* Базовый масштаб выставляем перед каждым кадром: canvas.width сбрасывает
     трансформацию при изменении размера, а рисование идёт в CSS-пикселях. */
  fpvResize();
  const W = innerWidth, H = innerHeight;
  fpvCtx.clearRect(0, 0, W, H);
  const cx = W/2, cy = H/2;
  const G = FPV_GREEN, WARN = FPV_OVERLAY_WARN;

  fpvCtx.save();
  fpvCtx.translate(cx, cy);
  fpvCtx.lineCap = 'round';

  /* ---------- Мировая линия горизонта (проекция камеры) ----------
     Берём две точки далеко впереди на уровне глаз, разнесённые по мировой
     горизонтали, и проецируем их экранными координатами. Так линия горизонта
     отражает горизонт мира: наклоняется при крене, смещается при тангаже. */
  const degToPx = H * 0.0055;            // пикселей на градус (для лестницы)
  const eye  = _v1.copy(camera.position);
  const fwdH = _v2.set(Math.sin(state.yaw), 0, Math.cos(state.yaw));
  const rgtH = _v3.set(fwdH.z, 0, -fwdH.x);
  const DIST = 60000, SPAN = 26000;

  /* Позади камеры (петля, переворот) проекция зеркалится — горизонт и
     лестницу тогда не рисуем, иначе они «прыгают» на другую сторону. */
  const camDir = _v4.set(0, 0, -1).applyQuaternion(camera.quaternion);
  if(camDir.dot(fwdH) > 0.02){
  const p1 = _v4.copy(eye).addScaledVector(fwdH, DIST).addScaledVector(rgtH,  SPAN).project(camera);
  const s1x = (p1.x*0.5 + 0.5) * W - cx, s1y = (-p1.y*0.5 + 0.5) * H - cy;
  const p2 = _v4.copy(eye).addScaledVector(fwdH, DIST).addScaledVector(rgtH, -SPAN).project(camera);
  const s2x = (p2.x*0.5 + 0.5) * W - cx, s2y = (-p2.y*0.5 + 0.5) * H - cy;

  /* направление линии горизонта на экране и нормаль к ней (вниз экрана) */
  let dirX = s2x - s1x, dirY = s2y - s1y;
  const dirLen = Math.hypot(dirX, dirY) || 1;
  dirX /= dirLen; dirY /= dirLen;
  let nrmX = -dirY, nrmY = dirX;
  if(nrmY < 0){ nrmX = -nrmX; nrmY = -nrmY; }   // нормаль вниз экрана

  /* линия горизонта */
  fpvCtx.strokeStyle = G; fpvCtx.lineWidth = 2;
  fpvCtx.beginPath();
  fpvCtx.moveTo(s1x, s1y); fpvCtx.lineTo(s2x, s2y);
  fpvCtx.stroke();

  /* штриховка «вниз к земле» вдоль линии горизонта */
  fpvCtx.lineWidth = 1.2;
  for(let t=-0.9; t<0.95; t+=0.11){
    const bx = s1x + (s2x - s1x)*(t*0.5 + 0.5);
    const by = s1y + (s2y - s1y)*(t*0.5 + 0.5);
    fpvCtx.beginPath();
    fpvCtx.moveTo(bx, by);
    fpvCtx.lineTo(bx + nrmX*15 - dirX*16, by + nrmY*15 - dirY*16);
    fpvCtx.stroke();
  }

  /* лестница тангажа: шаги вдоль нормали к горизонту (мировая вертикаль) */
  const mx = (s1x + s2x)/2, my = (s1y + s2y)/2;
  fpvCtx.lineWidth = 1.4;
  fpvCtx.font = '10px system-ui,Segoe UI,Arial';
  fpvCtx.textAlign = 'center';
  for(const d of [10,20,30,45,60,-10,-20,-30,-45,-60]){
    const off = d * degToPx;                      // d>0 → вверх по экрану
    const bx = mx - nrmX*off, by = my - nrmY*off;
    const w = (d % 30 === 0) ? 96 : 60;
    fpvCtx.globalAlpha = 0.7;
    fpvCtx.strokeStyle = (d > 0) ? G : 'rgba(255,255,255,.75)';
    fpvCtx.beginPath();
    fpvCtx.moveTo(bx - dirX*w, by - dirY*w);
    fpvCtx.lineTo(bx - dirX*24, by - dirY*24);
    fpvCtx.moveTo(bx + dirX*24, by + dirY*24);
    fpvCtx.lineTo(bx + dirX*w, by + dirY*w);
    fpvCtx.stroke();
    fpvCtx.globalAlpha = 1;
    if(d % 30 === 0){
      fpvCtx.fillStyle = (d > 0) ? G : 'rgba(255,255,255,.8)';
      fpvCtx.fillText(String(Math.abs(d)), bx - dirX*(w+16), by - dirY*(w+16) + 3);
      fpvCtx.fillText(String(Math.abs(d)), bx + dirX*(w+16), by + dirY*(w+16) + 3);
    }
  }

  }

  /* ---------- Шкала крена (дуга сверху, маркер по крену дрона) ---------- */
  {
    const R = Math.min(W,H)*0.30;
    const a0 = -Math.PI/2 - 1.31;         // −75° от вертикали
    const a1 = -Math.PI/2 + 1.31;         // +75°
    fpvCtx.strokeStyle = G; fpvCtx.lineWidth = 1.6;
    fpvCtx.beginPath();
    fpvCtx.arc(0, 0, R, a0, a1);
    fpvCtx.stroke();
    /* деления ±15/±30/±45/±60 и центр */
    fpvCtx.lineWidth = 1.4;
    for(const d of [-60,-45,-30,-15,0,15,30,45,60]){
      const a = -Math.PI/2 + d*Math.PI/180;
      const len = (d === 0) ? 14 : (d % 30 === 0 ? 10 : 6);
      const cA = Math.cos(a), sA = Math.sin(a);
      fpvCtx.beginPath();
      fpvCtx.moveTo(R*cA, R*sA);
      fpvCtx.lineTo((R+len)*cA, (R+len)*sA);
      fpvCtx.stroke();
      if(d % 30 === 0 && d !== 0){
        fpvCtx.font = '10px system-ui,Segoe UI,Arial';
        fpvCtx.fillStyle = G;
        fpvCtx.textAlign = 'center';
        fpvCtx.fillText(String(Math.abs(d)), (R+24)*cA, (R+24)*sA+3);
      }
    }
    /* маркер крена: треугольник, ходящий по дуге ровно на угол крена */
    const rollRad = state.roll;
    const mA = -Math.PI/2 + clamp(rollRad, -1.4, 1.4);
    const mA1 = mA - 0.05, mA2 = mA + 0.05;
    fpvCtx.fillStyle = '#ffd23f';
    fpvCtx.beginPath();
    fpvCtx.moveTo((R-14)*Math.cos(mA),  (R-14)*Math.sin(mA));
    fpvCtx.lineTo((R+6)*Math.cos(mA1), (R+6)*Math.sin(mA1));
    fpvCtx.lineTo((R+6)*Math.cos(mA2), (R+6)*Math.sin(mA2));
    fpvCtx.closePath();
    fpvCtx.fill();
    /* цифровое значение крена */
    fpvCtx.font = '11px system-ui,Segoe UI,Arial';
    fpvCtx.fillStyle = '#ffd23f';
    fpvCtx.textAlign = 'center';
    fpvCtx.fillText('крен ' + (rollRad*180/Math.PI).toFixed(0) + '°', 0, -(R+34));
  }

  /* ---------- Центр-маркер ---------- */
  fpvCtx.strokeStyle = '#ffd23f'; fpvCtx.lineWidth = 3;
  fpvCtx.beginPath();
  fpvCtx.moveTo(-36, 0); fpvCtx.lineTo(-10, 0); fpvCtx.lineTo(-18, 9);
  fpvCtx.moveTo( 36, 0); fpvCtx.lineTo( 10, 0); fpvCtx.lineTo( 18, 9);
  fpvCtx.stroke();

  /* ---------- Компас-лента (курс вверху) ---------- */
  const hd = (state.yaw*180/Math.PI % 360 + 360) % 360;
  fpvCtx.save();
  /* Внутри уже выполнен translate(cx, cy): чтобы лента оказалась в 44 px
     от верхнего края, нужен относительный y = 44 − cy. */
  fpvCtx.translate(0, 44 - cy);
  fpvCtx.font = '11px system-ui,Segoe UI,Arial';
  fpvCtx.textAlign = 'center';
  const tapeHalf = Math.min(W*0.22, 210);
  const pxPerDeg = tapeHalf / 60;
  fpvCtx.strokeStyle = G; fpvCtx.lineWidth = 1.4;
  /* Итерируем целые мировые отметки, а не «курс+смещение»: при дробном
     курсе точное deg%30===0 почти никогда не выполнялось. */
  for(const item of compassTicks(hd)){
    const deg = item.deg;
    const x = item.offset * 60 * pxPerDeg;
    const major = item.major;
    fpvCtx.globalAlpha = major ? 0.95 : 0.4;
    fpvCtx.beginPath();
    fpvCtx.moveTo(x, 0); fpvCtx.lineTo(x, major ? 9 : 5);
    fpvCtx.stroke();
    if(major){
      if(deg % 90 === 0){
        fpvCtx.fillStyle = '#ffd23f';
        fpvCtx.fillText(deg===0?'С':deg===90?'В':deg===180?'Ю':'З', x, 24);
      } else {
        fpvCtx.fillStyle = G;
        fpvCtx.fillText(String(deg/10), x, 24);
      }
    }
  }
  fpvCtx.globalAlpha = 1;
  fpvCtx.fillStyle = '#ffd23f';
  fpvCtx.beginPath();
  fpvCtx.moveTo(0, 27); fpvCtx.lineTo(-5, 35); fpvCtx.lineTo(5, 35);
  fpvCtx.closePath(); fpvCtx.fill();
  fpvCtx.fillText(hd.toFixed(0) + '°', 0, 49);
  fpvCtx.restore();

  /* ---------- Скорость (слева), высота и вариометр (справа) ----------
     Начало координат уже сдвинуто в центр экрана, поэтому здесь только
     смещения от центра (cx/cy прибавлять нельзя — получится 2·cx). */
  const sideX = Math.min(186, Math.max(70, W * 0.30));
  const speed = state.vel.length();
  const vsi = state.vel.y;
  const alt = aglAlt();
  fpvCtx.textAlign = 'left';
  fpvCtx.fillStyle = G;
  fpvCtx.font = '11px system-ui,Segoe UI,Arial';
  fpvCtx.fillText('СКОРОСТЬ', -sideX, -34);
  fpvCtx.font = 'bold 20px system-ui,Segoe UI,Arial';
  fpvCtx.fillText(speed.toFixed(1), -sideX, -10);
  fpvCtx.font = '11px system-ui,Segoe UI,Arial';
  fpvCtx.fillStyle = (vsi >= 0) ? G : WARN;
  fpvCtx.fillText((vsi>=0?'▲ ':'▼ ') + Math.abs(vsi).toFixed(1) + ' м/с', -sideX, 8);
  /* угол наклона камеры (Shift + ↑/↓) */
  fpvCtx.fillStyle = G;
  fpvCtx.fillText('КАМ ' + (camTiltDeg()>=0?'+':'') + camTiltDeg().toFixed(0) + '°', -sideX, 26);

  fpvCtx.textAlign = 'right';
  fpvCtx.fillStyle = G;
  fpvCtx.fillText('ВЫСОТА', sideX, -34);
  fpvCtx.font = 'bold 20px system-ui,Segoe UI,Arial';
  fpvCtx.fillText(alt.toFixed(1), sideX, -10);
  fpvCtx.font = '11px system-ui,Segoe UI,Arial';
  fpvCtx.fillText('м', sideX, 10);

  /* предупреждение о низкой высоте при быстром снижении */
  if(alt < 3 && state.vel.y < -1){
    fpvCtx.fillStyle = WARN;
    fpvCtx.font = 'bold 13px system-ui,Segoe UI,Arial';
    fpvCtx.textAlign = 'center';
    fpvCtx.fillText('НИЗКАЯ ВЫСОТА', 0, 88);
  }

  fpvCtx.restore();
}

/* ============================================================
   СИСТЕМА ОБУЧАЮЩИХ УРОВНЕЙ
   ============================================================ */
const overlayEl   = document.getElementById('overlay');
const levelmenuEl = document.getElementById('levelmenu');
const menuBtnEl   = document.getElementById('menuBtn');
const lvNameEl    = document.getElementById('lvName');
const lvObjEl     = document.getElementById('lvObj');
const lvProgEl    = document.getElementById('lvProg');
const lvTimeEl    = document.getElementById('lvTime');
const lvDistEl    = document.getElementById('lvDist');
const lvWarnEl    = document.getElementById('lvWarn');

let currentLevelIndex = 0;
let levelSpec = null;        // замороженная спека текущего уровня (только чтение)
let levelGates = [];         // рантайм-копии ворот: done/timer/mat/visual
let levelState = null;
let npcState = null;        // NPC свободного полёта (только одиночный режим)
let npcRaceState = null;    // NPC одиночной гонки на время
let paused = false;
let pauseOverlay = false;   // открыто окно паузы (Esc)
let modalPause = false;     // полёт остановлен на время открытой модалки

/* --- построение сцены уровня --- */
function disposeTree(node){
  node.traverse(o=>{
    if(o.userData && o.userData.assetCancel) releaseAssetRoot(o);
    /* InstancedMesh держит instanceMatrix/instanceColor отдельными буферами:
       geometry.dispose() их не освобождает, на каждой трассе копилась память. */
    if(o.isInstancedMesh) o.dispose();
    if(o.geometry && !(o.geometry.userData && o.geometry.userData.keep)) o.geometry.dispose();
    if(o.material){
      (Array.isArray(o.material)?o.material:[o.material]).forEach(m=>{
        /* Материалы, живущие всю сессию (логотип, GLB-кэш), не трогаем. */
        if(!m || (m.userData && m.userData.keep)) return;
        if(m.map) m.map.dispose();
        m.dispose();
      });
    }
  });
}

/* Пилотные GLB-ассеты: пак выбирается по уровню, загрузка идёт параллельно
   сборке сцены, а до её окончания и при ?assets=off видны процедурные модели. */
const PILOT_TERRAIN_PACKS = {
  forest:'forest', city:'city', village:'village', quarry:'quarry', port:'port', alpine:'alpine',
  metro:'metro', skyport:'skyport', foundry:'foundry', city17:'city17', ravenholm:'ravenholm',
};
function pilotAssetPackForLevel(lv){
  if(!lv) return [];
  const packs = [];
  if(lv.terrain && PILOT_TERRAIN_PACKS[lv.terrain]) packs.push(PILOT_TERRAIN_PACKS[lv.terrain]);
  else if(lv.race && lv.map === 'stadium') packs.push('stadium');
  else if(lv.free) packs.push((typeof cfg !== 'undefined' && cfg.map === 'city') ? 'free_city' : 'free');
  else if(!lv.race) packs.push('free');
  if(lv.race && lv.map !== 'stadium'){
    packs.push('gates');
    if(lv.terrain !== 'forest') packs.push('arches');
  }
  if(['skyport', 'foundry', 'city17'].includes(lv.terrain)) packs.push('compact');
  if(['city17', 'ravenholm'].includes(lv.terrain)) packs.push('houses');
  if(lv.free) packs.push('free');
  return Array.from(new Set(packs));
}
function preloadPilotAssets(lv){
  const packs = pilotAssetPackForLevel(lv);
  packs.forEach(p => preloadPack(p));
  return packs;
}
function addLevelAsset(key, opts, fallback){
  const root = spawnAsset(key, opts || {}, fallback ? (g)=>fallback(g) : null);
  levelRoot.add(root);
  return root;
}
function addLevelInstancedAsset(key, items, fallback){
  const root = spawnInstancedAsset(key, items, fallback ? (g)=>fallback(g) : null);
  levelRoot.add(root);
  return root;
}
if(typeof window !== 'undefined'){
  window.__flyAssetStats = assetStats;
  window.__flyPreloadPilotAssets = preloadPilotAssets;
}
function clearLevelRoot(){
  levelDyn = null;
  npcState = null;     /* визуалы NPC лежат в levelRoot и освобождаются ниже */
  npcRaceState = null; /* гоночные NPC и их искры тоже живут в levelRoot */
  for(let i=levelRoot.children.length-1;i>=0;i--){
    const c = levelRoot.children[i];
    disposeTree(c);
    levelRoot.remove(c);
  }
  raceAssets = null;   /* общие материалы/геометрии трасс пересоздаются на новый уровень */
  vehicleAssets = null;/* геометрии/материалы машин пересоздаются на новый уровень */
  stadiumSolids = [];  /* объёмные коллайдеры стадиона пересобираются на новый уровень */
  trackSolids = [];    /* коллайдеры городских/деревенских построек */
  forestTrees = [];    /* деревья лесной/городской/деревенской трасс */
  forestGrid = null;
}

function buildGateVisual(g, race, idx){
  g.done = false; g.timer = 0;
  g._cross = null;                     /* состояние пересечения плоскости */
  g.raceGate = false;                 /* квадратная рама (гонки) или круглое кольцо */
  if(g.type === 'ring' && race){ buildRaceGate(g, idx); return; }
  const grp = new THREE.Group();
  if(g.type === 'ring'){
    const color = 0x3b9dff;
    g.baseColor = color;
    g.mat = new THREE.MeshStandardMaterial({ color, emissive:color, emissiveIntensity:.4, roughness:.4, transparent:true, opacity:.92 });
    grp.add(new THREE.Mesh(new THREE.TorusGeometry(g.r, 0.22, 14, 48), g.mat));
    grp.position.set(g.pos[0], g.pos[1], g.pos[2]);
    grp.rotation.y = g.faceYaw || 0;
  } else if(g.type === 'hover'){
    const color = 0xffd23f;
    g.baseColor = color;
    g.alt = g.pos[1];
    const altTol = g.altTol || 2;
    const zoneMat = new THREE.MeshBasicMaterial({ color, transparent:true, opacity:.13, side:THREE.DoubleSide, depthWrite:false });
    const cyl = new THREE.Mesh(new THREE.CylinderGeometry(g.r,g.r,altTol*2,28,1,true), zoneMat);
    cyl.position.y = g.alt; grp.add(cyl);
    g.zoneMat = zoneMat;
    g.mat = new THREE.MeshStandardMaterial({ color, emissive:color, emissiveIntensity:.5, roughness:.4 });
    const base = new THREE.Mesh(new THREE.TorusGeometry(g.r,0.14,10,48), g.mat);
    base.rotation.x = Math.PI/2; base.position.y = 0.08; grp.add(base);
    const halo = new THREE.Mesh(new THREE.TorusGeometry(g.r,0.12,10,48), g.mat);
    halo.rotation.x = Math.PI/2; halo.position.y = g.alt; grp.add(halo);
    grp.position.set(g.pos[0], 0, g.pos[2]);
  } else if(g.type === 'land'){
    const color = 0x39d353;
    g.baseColor = color;
    const disc = new THREE.Mesh(new THREE.CylinderGeometry(g.r,g.r,0.12,40), new THREE.MeshStandardMaterial({color:0x22303a, roughness:.9}));
    disc.position.y = 0.06; disc.receiveShadow = true; grp.add(disc);
    g.mat = new THREE.MeshStandardMaterial({ color, emissive:color, emissiveIntensity:.6, roughness:.4 });
    const ring = new THREE.Mesh(new THREE.TorusGeometry(Math.max(0.6,g.r-0.5),0.15,10,48), g.mat);
    ring.rotation.x = Math.PI/2; ring.position.y = 0.16; grp.add(ring);
    grp.position.set(g.pos[0],0,g.pos[2]);
  } else if(g.type === 'altitude'){
    const color = 0xffd23f;
    g.baseColor = color;
    g.mat = new THREE.MeshStandardMaterial({ color, emissive:color, emissiveIntensity:.6, roughness:.4 });
    const ring = new THREE.Mesh(new THREE.TorusGeometry(Math.max(2.2, g.r||3),0.14,10,48), g.mat);
    ring.rotation.x = Math.PI/2;
    ring.position.set(g.pos[0], g.pos[1], g.pos[2]);
    grp.add(ring);
  } else {
    g.mat = null;  /* heading — только подсказка в HUD */
  }
  levelRoot.add(grp);
  g.visual = grp;
}

function buildObstacle(o){
  const [w,h,d] = o.size;
  const box = new THREE.Mesh(
    new THREE.BoxGeometry(w,h,d),
    new THREE.MeshStandardMaterial({ color:0xff8a3b, emissive:0x662200, emissiveIntensity:.25, roughness:.6, transparent:true, opacity:.9 })
  );
  box.position.set(o.pos[0],o.pos[1],o.pos[2]);
  box.castShadow = true; box.receiveShadow = true;
  levelRoot.add(box);
}

/* --- детализированные объекты гоночных трасс (MultiGP-стиль) ---
   Общий кэш материалов/геометрий живёт в пределах одной сборки уровня:
   clearLevelRoot() сбрасывает его, а disposeTree() освобождает ресурсы. */
let raceAssets = null;
let vehicleAssets = null;
/* Номера ворот одинаковы на всех трассах: кэшируем материалы с пометкой
   keep, иначе disposeTree уничтожит текстуры, а каждая загрузка/рестарт
   заново рисует 40 canvas-текстур. */
const gateLabelMaterials = new Map();
function gateLabelMaterial(n){
  let mat = gateLabelMaterials.get(n);
  if(!mat){
    const tex = makeTextTexture(String(n), 128, 128, null, '#ffe066', 'bold 80px sans-serif');
    mat = new THREE.MeshBasicMaterial({ map:tex, transparent:true, depthWrite:false, side:THREE.DoubleSide });
    mat.userData.keep = true;
    gateLabelMaterials.set(n, mat);
  }
  return mat;
}
function makeTextTexture(text, w, h, bg, fg, font){
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d');
  if(bg){ g.fillStyle = bg; g.fillRect(0, 0, w, h); }
  g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle';
  /* Если надпись длиннее полотна — плавно уменьшаем кегль. */
  const px = /(\d+(?:\.\d+)?)px/.exec(font);
  if(px){
    let size = parseFloat(px[1]);
    while(size > 14 && g.measureText(text).width > w - 16){
      size -= 2;
      g.font = font.replace(/\d+(?:\.\d+)?px/, size + 'px');
    }
  }
  g.lineWidth = Math.max(3, h*0.07); g.strokeStyle = 'rgba(10,14,20,.85)';
  g.strokeText(text, w/2, h/2+2);
  g.fillStyle = fg; g.fillText(text, w/2, h/2+2);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
function getRaceAssets(){
  if(raceAssets) return raceAssets;
  const s = 128, n = 8, c = document.createElement('canvas'); c.width = c.height = s;
  const g = c.getContext('2d');
  g.fillStyle = '#f4f7fb'; g.fillRect(0, 0, s, s);
  g.fillStyle = '#12161c';
  const q = s/n;
  for(let y=0;y<n;y++) for(let x=0;x<n;x++) if((x+y)&1) g.fillRect(x*q, y*q, q, q);
  const checker = new THREE.CanvasTexture(c); checker.colorSpace = THREE.SRGBColorSpace;
  raceAssets = {
    checker,
    pole:      new THREE.MeshStandardMaterial({ color:0xe8eef7, roughness:.6, metalness:.1 }),
    cone:      new THREE.MeshStandardMaterial({ color:0xff6a2b, roughness:.75 }),
    coneBand:  new THREE.MeshStandardMaterial({ color:0xf4f7fb, roughness:.75 }),
    flagRed:   new THREE.MeshStandardMaterial({ color:0xff5a3c, roughness:.8, side:THREE.DoubleSide }),
    flagWhite: new THREE.MeshStandardMaterial({ color:0xf4f7fb, roughness:.8, side:THREE.DoubleSide }),
    pillar:    new THREE.MeshStandardMaterial({ color:0x2b313c, roughness:.6, metalness:.25 }),
    poleGeo:   new THREE.CylinderGeometry(0.05, 0.05, 3.2, 6),
    flagGeo:   new THREE.PlaneGeometry(1.05, 0.65),
    coneGeo:   new THREE.ConeGeometry(0.42, 0.95, 10),
    bandGeo:   new THREE.TorusGeometry(0.24, 0.06, 6, 14),
    unitBox:   new THREE.BoxGeometry(1, 1, 1),
    unitPlane: new THREE.PlaneGeometry(1, 1),
    gateNet:   new THREE.MeshBasicMaterial({ color:0x3b9dff, transparent:true, opacity:.13, side:THREE.DoubleSide, depthWrite:false }),
    gateChecker: new THREE.MeshBasicMaterial({ map:checker, side:THREE.DoubleSide }),
  };
  return raceAssets;
}
/* Квадратные ворота как на реальных трассах: рама, косынки, сетка,
   шахматный флаг сверху и номер ворот. */
function buildRaceGate(g, idx){
  const r = g.r, t = 0.28, A = getRaceAssets();
  g.raceGate = true;
  g.baseColor = g.baseColor || 0xffb03a;
  g.mat = new THREE.MeshStandardMaterial({ color:g.baseColor, emissive:g.baseColor, emissiveIntensity:.35, roughness:.45, metalness:.15 });
  /* Хост-материал переиспользует GLB-рама через onAsset: disposeFallback не
     должен его освобождать при замене фолбэка; уровень освободит позже. */
  g.mat.userData.assetHost = true;
  const grp = new THREE.Group();
  /* Рама — GLB (одна отрисовка, один материал g.mat); до загрузки — прежние
     8 боксов в InstancedMesh. Сетка, баннер и номер остаются сверху. */
  const frameRoot = spawnAsset('race_gate', {
    scale: r / 3.0,
    onAsset: (clone)=>{
      clone.traverse(o => {
        if(o.isMesh){ o.material = g.mat; o.castShadow = true; o.receiveShadow = false; }
      });
    },
  }, (fb)=>{
    const frame = new THREE.InstancedMesh(A.unitBox, g.mat, 8);
    frame.castShadow = true; frame.receiveShadow = false;
    const m4 = new THREE.Matrix4(), q4 = new THREE.Quaternion(), sc4 = new THREE.Vector3(), tr4 = new THREE.Vector3();
    const setPart = (i, x, y, sx, sy, sz)=>{
      tr4.set(x, y, 0); sc4.set(sx, sy, sz); m4.compose(tr4, q4, sc4); frame.setMatrixAt(i, m4);
    };
    const span = r*2 + t*2;
    setPart(0, -(r+t/2), 0, t, span, t);
    setPart(1,  (r+t/2), 0, t, span, t);
    setPart(2, 0,  (r+t/2), span, t, t);
    setPart(3, 0, -(r+t/2), span, t, t);
    let gi = 4;
    for(const sx of [-1,1]) for(const sy of [-1,1]){
      setPart(gi++, sx*(r-t*0.1), sy*(r-t*0.1), t*1.25, t*1.25, t*1.25);
    }
    frame.instanceMatrix.needsUpdate = true;
    fb.add(frame);
  });
  grp.add(frameRoot);
  const net = new THREE.Mesh(A.unitPlane, A.gateNet);
  net.scale.set(r*2, r*2, 1);
  net.renderOrder = 2; grp.add(net);
  const banner = new THREE.Mesh(A.unitPlane, A.gateChecker);
  banner.scale.set(r*2 + t*2, 0.7, 1);
  banner.position.set(0, r + t + 0.45, 0.03); grp.add(banner);
  const plate = new THREE.Mesh(A.unitPlane, gateLabelMaterial(idx + 1));
  plate.scale.set(0.95, 0.95, 1);
  /* номер развёрнут навстречу пилоту (локальный −Z — откуда он летит) */
  plate.position.set(0, r + t + 1.2, -0.05);
  plate.rotation.y = Math.PI;
  grp.add(plate);
  grp.position.set(g.pos[0], g.pos[1], g.pos[2]);
  grp.rotation.y = g.faceYaw || 0;
  levelRoot.add(grp);
  g.visual = grp;
}


/* Стартово-финишная арка над центральной площадкой. */
function buildStartGantry(){
  const H = 6.4, W = 10.4;
  /* Новая ферма — GLB; до загрузки рисуем прежние стойки и балку. */
  addLevelAsset('stadium_gantry', {}, (g)=>{
    const A = getRaceAssets();
    const ps = 0.42;
    const pillarGeo = new THREE.BoxGeometry(ps, H, ps);
    for(const sx of [-1,1]){
      const p = new THREE.Mesh(pillarGeo, A.pillar);
      p.position.set(sx*W/2, H/2, 0); p.castShadow = true; g.add(p);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(W+ps, 0.5, 0.5), A.pillar);
    beam.position.set(0, H, 0); beam.castShadow = true; g.add(beam);
  });
  const tex = makeTextTexture('СТАРТ · ФИНИШ', 512, 96, '#0d1117', '#ffe066', 'bold 54px sans-serif');
  const banner = new THREE.Mesh(
    new THREE.PlaneGeometry(W, 1.5),
    new THREE.MeshBasicMaterial({ map:tex, transparent:true, side:THREE.DoubleSide })
  );
  banner.position.set(0, H-1.1, 0.3); banner.rotation.y = Math.PI; levelRoot.add(banner);
}
/* Флажки у ворот и конусы вдоль гоночной линии. */
function buildRaceProps(lv){
  buildStartGantry();
  const gates = lv.gates || [];
  const A = getRaceAssets();
  const flagsRed = [], flagsWhite = [], cones = [];
  let fi = 0;
  for(const g of gates){
    if(g.type !== 'ring') continue;
    const off = (g.r||3) + 1.4, th = g.faceYaw || 0;
    const ox = Math.cos(th)*off, oz = -Math.sin(th)*off;
    const left = { x:g.pos[0]-ox, z:g.pos[2]-oz };
    const right = { x:g.pos[0]+ox, z:g.pos[2]+oz };
    (fi % 2 === 0 ? flagsRed : flagsWhite).push(left);
    (fi % 2 === 0 ? flagsWhite : flagsRed).push(right);
    fi++;
  }
  for(let i=1;i<gates.length;i++){
    const a = gates[i-1].pos, b = gates[i].pos;
    const dx = b[0]-a[0], dz = b[2]-a[2];
    const len = Math.hypot(dx, dz);
    if(len < 2) continue;
    const steps = Math.max(1, Math.floor(len/7));
    for(let s=1;s<steps;s++){
      const u = s/steps;
      const x = a[0]+dx*u, z = a[2]+dz*u;
      if(Math.hypot(x, z) < 6) continue;
      cones.push({ x, z });
    }
  }

  const m4 = new THREE.Matrix4(), q4 = new THREE.Quaternion(), sc4 = new THREE.Vector3(1,1,1), tr4 = new THREE.Vector3();
  const makeFlags = (list, mat) => {
    if(!list.length) return;
    const poles = new THREE.InstancedMesh(A.poleGeo, A.pole, list.length);
    const cloth = new THREE.InstancedMesh(A.flagGeo, mat, list.length);
    poles.castShadow = true; cloth.castShadow = false;
    list.forEach((f, i)=>{
      tr4.set(f.x, 1.6, f.z); m4.compose(tr4, q4, sc4); poles.setMatrixAt(i, m4);
      tr4.set(f.x + 0.58, 2.75, f.z); m4.compose(tr4, q4, sc4); cloth.setMatrixAt(i, m4);
    });
    poles.instanceMatrix.needsUpdate = cloth.instanceMatrix.needsUpdate = true;
    levelRoot.add(poles); levelRoot.add(cloth);
  };
  makeFlags(flagsRed, A.flagRed);
  makeFlags(flagsWhite, A.flagWhite);

  if(cones.length){
    const coneInst = new THREE.InstancedMesh(A.coneGeo, A.cone, cones.length);
    const bandInst = new THREE.InstancedMesh(A.bandGeo, A.coneBand, cones.length);
    coneInst.castShadow = true; bandInst.castShadow = false;
    const bandQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0), Math.PI/2);
    cones.forEach((c, i)=>{
      tr4.set(c.x, 0.48, c.z); m4.compose(tr4, q4, sc4); coneInst.setMatrixAt(i, m4);
      tr4.set(c.x, 0.46, c.z); m4.compose(tr4, bandQ, sc4); bandInst.setMatrixAt(i, m4);
    });
    coneInst.instanceMatrix.needsUpdate = bandInst.instanceMatrix.needsUpdate = true;
    levelRoot.add(coneInst); levelRoot.add(bandInst);
  }
}

/* ============================================================
   ЛЕСНАЯ ТРАССА — длинная дорога среди деревьев с рельефом.
   Дорога — замкнутое волнистое кольцо; высота задаётся forestTerrain(x,z),
   общей для физики приземления (groundHeightAt) и постановки объектов.
   ============================================================ */
const FOREST_R    = 235;      /* радиус, до которого строится рельеф */
const FOREST_FLAT = 196;      /* отсюда рельеф сходит к плоской земле */

function forestSmooth(a, b, x){ const t = clamp((x-a)/(b-a), 0, 1); return t*t*(3-2*t); }

function forestPath(t){
  const a = t*Math.PI*2;
  const r = 120 + 40*Math.sin(3*a) + 24*Math.cos(5*a + 0.6);
  return { x: Math.cos(a)*r, z: Math.sin(a)*r };
}
function forestTangent(t){
  const e = 0.002;
  const a = forestPath(t-e), b = forestPath(t+e);
  const dx = b.x-a.x, dz = b.z-a.z, L = Math.hypot(dx, dz) || 1;
  return { x: dx/L, z: dz/L };
}
function forestTerrain(x, z){
  const r = Math.hypot(x, z);
  const f = 1 - forestSmooth(FOREST_FLAT, FOREST_R, r);   /* к краю — ровно */
  const h = 22
          + 8.0*Math.sin(x*0.020)
          + 7.0*Math.cos(z*0.023)
          + 4.0*Math.sin((x + z)*0.028);
  return Math.max(0.25, f*h);
}
/* 40 ворот вдоль дороги; высота — над местным рельефом (выше на холмах) */
function buildForestTrack(n){
  const gates = [];
  for(let i = 0; i < n; i++){
    const p = forestPath(i/n), tg = forestTangent(i/n);
    const clr = Math.max(4, 4 + 1.6*Math.sin(i*0.9) + 0.8*Math.sin(i*2.3));
    gates.push({ type:'ring', pos:[p.x, forestTerrain(p.x, p.z) + clr, p.z], r:3.0,
                 faceYaw: Math.atan2(tg.x, tg.z) });
  }
  return gates;
}
/* расстояние от точки до дороги (по ломаной из сэмплов) */
function distToRoad(pts, x, z){
  let best = Infinity;
  for(let i = 1; i < pts.length; i++){
    const d = segDist2(pts[i-1][0], pts[i-1][1], pts[i][0], pts[i][1], x, z);
    if(d < best) best = d;
  }
  return Math.sqrt(best);
}

/* Процедурный фолбэк деревьев для списка инстансов (до загрузки GLB или при ?assets=off). */
function treeFallbackGroup(g, list, opts){
  opts = opts || {};
  if(!list.length) return;
  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.24, 1.7, 6);
  const leafGeo  = new THREE.ConeGeometry(opts.leafR || 1.5, opts.leafH || 2.3, 7);
  const trunkMat = new THREE.MeshStandardMaterial({ color:opts.trunkColor || 0x5a4327, roughness:1 });
  const leafA = new THREE.MeshStandardMaterial({ color:opts.leafA || 0x2f6d33, roughness:1 });
  const leafB = new THREE.MeshStandardMaterial({ color:opts.leafB || 0x255227, roughness:1 });
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, list.length);
  const leaf1  = new THREE.InstancedMesh(leafGeo, leafA, list.length);
  const leaf2  = new THREE.InstancedMesh(leafGeo, leafB, list.length);
  trunks.castShadow = leaf1.castShadow = leaf2.castShadow = true;
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
  list.forEach((it, i)=>{
    const s = it.s || 1;
    q.setFromAxisAngle(Y_AXIS, it.yaw || 0); sc.set(s, s, s);
    tr.set(it.x, it.y + 0.85*s, it.z); m.compose(tr, q, sc); trunks.setMatrixAt(i, m);
    tr.set(it.x, it.y + 1.9*s,  it.z); m.compose(tr, q, sc); leaf1.setMatrixAt(i, m);
    tr.set(it.x, it.y + 3.0*s,  it.z); m.compose(tr, q, sc); leaf2.setMatrixAt(i, m);
  });
  trunks.instanceMatrix.needsUpdate = leaf1.instanceMatrix.needsUpdate = leaf2.instanceMatrix.needsUpdate = true;
  g.add(trunks); g.add(leaf1); g.add(leaf2);
}
function spawnTreeInstances(pines, birches, opts){
  if(pines.length) addLevelInstancedAsset('tree_pine', pines, (g)=>treeFallbackGroup(g, pines, opts));
  if(birches.length) addLevelInstancedAsset('tree_birch', birches, (g)=>treeFallbackGroup(g, birches, opts));
}

function buildForestTrees(pts, count){
  const pines = [], birches = [];
  let n = 0, guard = 0;
  while(n < count && guard < count*10){
    guard++;
    const ang = rnd()*Math.PI*2, rad = 22 + rnd()*(FOREST_FLAT - 32);
    const x = Math.cos(ang)*rad, z = Math.sin(ang)*rad;
    if(distToRoad(pts, x, z) < 9.5) continue;      /* не ставим на дорогу */
    const y = forestTerrain(x, z);
    const s = 0.8 + rnd()*0.9, ry = rnd()*Math.PI*2;
    const item = { x, y, z, s, yaw:ry };
    if(rnd() < 0.56) pines.push(item); else birches.push(item);
    /* коллайдер-цилиндр ствола/кроны */
    forestTrees.push({ x, z, y0:y, y1:y + 4.2*s, r:1.05*s });
    const key = Math.floor(x/FOREST_CELL) + ',' + Math.floor(z/FOREST_CELL);
    const cell = forestGrid.get(key); if(cell) cell.push(n); else forestGrid.set(key, [n]);
    n++;
  }
  spawnTreeInstances(pines, birches, {});
}

function buildForest(){
  seed = 24601;
  forestTrees = []; forestGrid = new Map();

  /* --- рельеф --- */
  const seg = 84;
  const geo = new THREE.PlaneGeometry(FOREST_R*2, FOREST_R*2, seg, seg);
  geo.rotateX(-Math.PI/2);
  const pos = geo.attributes.position;
  for(let i = 0; i < pos.count; i++) pos.setY(i, forestTerrain(pos.getX(i), pos.getZ(i)));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  const terrain = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color:0x35502f, roughness:1 }));
  terrain.receiveShadow = true; levelRoot.add(terrain);

  /* --- дорога: лента вдоль кольца --- */
  const N = 300, halfW = 3.6;
  const verts = [], uvs = [], idx = [];
  for(let i = 0; i <= N; i++){
    const t = i/N, p = forestPath(t), tg = forestTangent(t);
    const nx = tg.z, nz = -tg.x;
    const y = forestTerrain(p.x, p.z) + 0.2;
    verts.push(p.x + nx*halfW, y, p.z + nz*halfW);
    verts.push(p.x - nx*halfW, y, p.z - nz*halfW);
    uvs.push(0, i*0.5, 1, i*0.5);
    if(i < N){ const a = i*2; idx.push(a, a+1, a+2, a+1, a+3, a+2); }
  }
  const rgeo = new THREE.BufferGeometry();
  rgeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  rgeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  rgeo.setIndex(idx); rgeo.computeVertexNormals();
  const road = new THREE.Mesh(rgeo, new THREE.MeshStandardMaterial({ color:0x5b5246, roughness:1 }));
  road.receiveShadow = true; levelRoot.add(road);

  /* --- деревья --- */
  const pts = [];
  for(let i = 0; i <= 200; i++){ const p = forestPath(i/200); pts.push([p.x, p.z]); }
  buildForestTrees(pts, 900);
  buildLoopProps(forestPath, forestTerrain);
  buildPilotProps(forestPath, forestTerrain, 'forest');

  /* --- стартовая арка «СТАРТ · ФИНИШ» на дороге, по рельефу --- */
  const t0 = -1/80, sp = forestPath(t0), stg = forestTangent(t0);
  const arch = new THREE.Group();
  const AH = 5.5, AW = 7.6;
  const archMat = new THREE.MeshStandardMaterial({ color:0x2b313c, roughness:.6, metalness:.3 });
  const postGeo = new THREE.BoxGeometry(0.35, AH, 0.35);
  for(const sx of [-1, 1]){
    const post = new THREE.Mesh(postGeo, archMat);
    post.position.set(sx*AW/2, AH/2, 0); post.castShadow = true; arch.add(post);
  }
  const beam = new THREE.Mesh(new THREE.BoxGeometry(AW + 0.35, 0.4, 0.4), archMat);
  beam.position.y = AH; beam.castShadow = true; arch.add(beam);
  const banner = new THREE.Mesh(
    new THREE.PlaneGeometry(AW, 1.1),
    new THREE.MeshBasicMaterial({ map: makeTextTexture('СТАРТ · ФИНИШ', 512, 96, '#0d1117', '#ffe066', 'bold 54px sans-serif'), transparent:true, side:THREE.DoubleSide })
  );
  banner.position.set(0, AH - 0.8, -0.22); banner.rotation.y = Math.PI; arch.add(banner);
  arch.position.set(sp.x, forestTerrain(sp.x, sp.z), sp.z);
  arch.rotation.y = Math.atan2(stg.x, stg.z);
  levelRoot.add(arch);

  /* Фоновое движение: машины по грунтовке, дроны над кронами, птицы. */
  const dyn = [], dynSolids = [];
  addCarTraffic(forestPath, { count:4, y:.22, lane:1.7, speed:.013, yFn:forestTerrain, vehicle:'pickup', colors:[0x6b7a4a, 0x8a6a3a, 0x556b2f] }, dyn);
  addAmbientDrone(forestPath, { offset:-6, height:16, speed:.013, phase:.12, body:0xcfd8e2, led:0xff3b30, terrain:forestTerrain }, dyn);
  addAmbientDrone(forestPath, { offset:7, height:26, speed:.016, phase:.47, body:0xb9c6d2, led:0x39d353, terrain:forestTerrain }, dyn);
  addBirdFlock(forestPath, { count:8, height:15, spread:4, speed:.021, terrain:forestTerrain, color:0x22282b }, dyn);
  /* Подвижные препятствия на траектории. */
  addLoopHazard(forestPath, forestTerrain, .1375, { kind:'log', len:9, body:0x6b4a2f, speed:.42, phase:.3, travel:4.4 }, dyn, dynSolids);
  addLoopHazard(forestPath, forestTerrain, .2875, { kind:'hook', len:3.4, body:0x5a3d26, speed:.46, phase:1.5, amp:.95 }, dyn, dynSolids);
  addLoopHazard(forestPath, forestTerrain, .4375, { kind:'platform', w:3.6, h:1.1, d:2.4, body:0x6b4a2f, speed:.4, phase:2.6, travel:4.4 }, dyn, dynSolids);
  addLoopHazard(forestPath, forestTerrain, .5875, { kind:'drone', speed:.75, phase:.8, body:0xcfd8e2, led:0x39d353, travel:5.0, bob:true }, dyn, dynSolids);
  addLoopHazard(forestPath, forestTerrain, .7375, { kind:'log', len:8, body:0x7a5534, motion:'shuttle', speed:.5, phase:1.2, travel:4.2 }, dyn, dynSolids);
  addLoopHazard(forestPath, forestTerrain, .8875, { kind:'shutter', w:7.6, h:2.8, d:1.0, body:0x5a4028, cycle:5.4, phase:.9 }, dyn, dynSolids);
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* ============================================================
   КОЛЬЦЕВЫЕ ТРАССЫ: город, деревня, карьер, порт, зимний перевал.
   Длинное замкнутое кольцо с 40 воротами. Город/деревня/порт —
   плоские, карьер и зимний перевал — с рельефом.
   ============================================================ */
const LOOP_PATH_R = 235;      /* радиус декора/фона карты */

function loopTangent(fn, t){
  const e = 0.002, a = fn(t-e), b = fn(t+e);
  const dx = b.x-a.x, dz = b.z-a.z, L = Math.hypot(dx, dz) || 1;
  return { x: dx/L, z: dz/L };
}
function cityPath(t){
  const a = t*Math.PI*2;
  const r = 132 + 32*Math.sin(3*a + 0.4) + 20*Math.cos(5*a - 0.7);
  return { x: Math.cos(a)*r, z: Math.sin(a)*r };
}
function villagePath(t){
  const a = t*Math.PI*2;
  const r = 144 + 34*Math.sin(2*a + 0.9) + 24*Math.cos(4*a + 0.2);
  return { x: Math.cos(a)*r, z: Math.sin(a)*r };
}
function quarryPath(t){
  const a = t*Math.PI*2;
  const r = 150 + 28*Math.sin(2*a + 0.8) + 18*Math.cos(4*a - 0.4);
  return { x: Math.cos(a)*r, z: Math.sin(a)*r };
}
function portPath(t){
  const a = t*Math.PI*2;
  const r = 152 + 26*Math.sin(2*a + 1.1) + 14*Math.cos(5*a - 0.2);
  return { x: Math.cos(a)*r, z: Math.sin(a)*r };
}
function alpinePath(t){
  const a = t*Math.PI*2;
  const r = 146 + 32*Math.sin(3*a + 0.2) + 20*Math.cos(5*a + 0.9);
  return { x: Math.cos(a)*r, z: Math.sin(a)*r };
}
function cityTangent(t){ return loopTangent(cityPath, t); }
function villageTangent(t){ return loopTangent(villagePath, t); }
function quarryTangent(t){ return loopTangent(quarryPath, t); }
function portTangent(t){ return loopTangent(portPath, t); }
function alpineTangent(t){ return loopTangent(alpinePath, t); }

/* Карьер: ступенчатая чаша в центре и высокий борт по краю. */
const QUARRY_R = 235;
function quarryTerrain(x, z){
  const r = Math.hypot(x, z);
  const t = clamp(r/92, 0, 1);
  const step = Math.round(t*4)/4;
  const pit = 10*step;
  const rim = 28*forestSmooth(92, 200, r);
  const h = pit + rim + 1.4*Math.sin(x*0.05)*Math.cos(z*0.045)*(1 - 0.5*step);
  return Math.max(0.2, h);
}

/* Зимний перевал: пологие снежные холмы с перепадом высот. */
const ALPINE_R = 235, ALPINE_FLAT = 196;
function alpineTerrain(x, z){
  const r = Math.hypot(x, z);
  const f = 1 - forestSmooth(ALPINE_FLAT, ALPINE_R, r);
  const h = 20
          + 11*Math.sin(x*0.018 + 0.4)
          + 8.0*Math.cos(z*0.021 - 0.2)
          + 5.0*Math.sin((x - z)*0.030);
  return Math.max(0.25, f*h);
}

/* Общие описания кольцевых трасс: путь, касательная, рельеф. */
const TRACK_LOOPS = {
  forest:  { path: forestPath,  tangent: forestTangent,  terrain: forestTerrain },
  city:    { path: cityPath,    tangent: cityTangent,    terrain: null },
  village: { path: villagePath, tangent: villageTangent, terrain: null },
  quarry:  { path: quarryPath,  tangent: quarryTangent,  terrain: quarryTerrain },
  port:    { path: portPath,    tangent: portTangent,    terrain: null },
  alpine:  { path: alpinePath,  tangent: alpineTangent,  terrain: alpineTerrain },
  metro:   { path: metroPath,   tangent: metroTangent,   terrain: null },
  skyport: { path: skyportPath, tangent: skyportTangent, terrain: null },
  foundry: { path: foundryPath, tangent: foundryTangent, terrain: null },
  city17:  { path: city17Path,  tangent: city17Tangent,  terrain: null, height: city17Height },
  ravenholm: { path: ravenholmPath, tangent: ravenholmTangent, terrain: null, height: ravenholmHeight },
};

function loopStart(pathFn, terrainFn){
  const t0 = -1/80, p = pathFn(t0), tg = loopTangent(pathFn, t0);
  return { x:p.x, y:GROUND_REST + (terrainFn ? terrainFn(p.x, p.z) : 0), z:p.z,
           yaw: Math.atan2(tg.x, tg.z) };
}
function buildLoopGates(pathFn, n, terrainFn){
  const gates = [];
  for(let i = 0; i < n; i++){
    const p = pathFn(i/n), tg = loopTangent(pathFn, i/n);
    const clr = Math.max(4, 4 + 1.6*Math.sin(i*0.9) + 0.8*Math.sin(i*2.3));
    const base = terrainFn ? terrainFn(p.x, p.z) : 0;
    gates.push({ type:'ring', pos:[p.x, GROUND_REST + base + clr, p.z], r:3.0,
                 faceYaw: Math.atan2(tg.x, tg.z) });
  }
  /* LEVELS — только данные. Декор добавляется при сборке конкретной сцены,
     иначе первый clearLevelRoot() удаляет его, а на пяти трассах он больше
     не создаётся. */
  return gates;
}
/* Высота полётной линии между воротами: интерполируем клиренс соседних
   ворот, чтобы подвижные помехи стояли ровно на траектории. */
function loopFlightHeight(pathFn, terrainFn, t, n){
  n = n || 40;
  const gx = t * n, i0 = Math.floor(gx) % n, i1 = (i0 + 1) % n;
  const f = gx - Math.floor(gx);
  const altAt = (i)=>{
    const p = pathFn((i % n) / n);
    const clr = Math.max(4, 4 + 1.6*Math.sin(i*0.9) + 0.8*Math.sin(i*2.3));
    return (terrainFn ? terrainFn(p.x, p.z) : 0) + clr;
  };
  return altAt(i0) * (1 - f) + altAt(i1) * f;
}
function addLoopHazard(pathFn, terrainFn, t, opts, dyn, dynSolids){
  opts = Object.assign({ span:15, travel:4.2 }, opts);
  const p = pathFn(t), tg = loopTangent(pathFn, t);
  const nx = tg.z, nz = -tg.x;
  const h = loopFlightHeight(pathFn, terrainFn, t);
  const railY = opts.railY != null ? opts.railY : 3.6;
  const span = opts.span;
  /* Для каждой стойки — своя высота до рельефа под ней. */
  opts.supportH = [-1, 1].map((side)=>{
    const x = p.x + nx*side*(span/2 - .4);
    const z = p.z + nz*side*(span/2 - .4);
    const ground = terrainFn ? terrainFn(x, z) : 0;
    return railY + GROUND_REST + h - ground;
  });
  addCrossingHazard(pathFn, t, h, opts, dyn, dynSolids);
}
/* Дорожная обстановка кольцевых трасс: стопки покрышек и вешки.
   Всё инстансами — 3 draw call на трассу вместо сотен отдельных мешей. */
function buildLoopProps(pathFn, terrainFn){
  const tireGeo = new THREE.TorusGeometry(0.55, 0.17, 6, 12);
  const tireMat = new THREE.MeshStandardMaterial({ color:0x17191c, roughness:.95 });
  const stackCount = 12;
  const tires = new THREE.InstancedMesh(tireGeo, tireMat, stackCount * 3);
  tires.castShadow = true; tires.receiveShadow = false;
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1,1,1), tr = new THREE.Vector3();
  const flat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0), Math.PI/2);
  let k = 0;
  for(let i = 0; i < stackCount; i++){
    const t = 0.03 + (i + 0.5) / stackCount * 0.94;
    const p = pathFn(t), tg = loopTangent(pathFn, t);
    const side = i % 2 ? 1 : -1;
    const x = p.x + tg.z * side * 8.2;
    const z = p.z - tg.x * side * 8.2;
    const base = terrainFn ? terrainFn(x, z) : 0;
    for(let layer = 0; layer < 3; layer++){
      tr.set(x, base + 0.18 + layer * 0.34, z);
      m.compose(tr, flat, sc);
      tires.setMatrixAt(k++, m);
    }
  }
  tires.instanceMatrix.needsUpdate = true;
  levelRoot.add(tires);

  const postGeo = new THREE.CylinderGeometry(0.045, 0.07, 0.95, 5);
  const postMat = new THREE.MeshStandardMaterial({ color:0xf2f2f2, roughness:.55 });
  const bandGeo = new THREE.CylinderGeometry(0.075, 0.075, 0.13, 5);
  const bandMat = new THREE.MeshStandardMaterial({ color:0xff3b30, emissive:0x7a120c, emissiveIntensity:.25, roughness:.5 });
  const perSide = 18;
  const posts = new THREE.InstancedMesh(postGeo, postMat, perSide * 2);
  const bands = new THREE.InstancedMesh(bandGeo, bandMat, perSide * 2);
  posts.castShadow = false; bands.castShadow = false;
  k = 0;
  for(let i = 0; i < perSide; i++){
    const t = 0.02 + (i + 0.5) / perSide * 0.96;
    const p = pathFn(t), tg = loopTangent(pathFn, t);
    for(const side of [-1, 1]){
      const x = p.x + tg.z * side * 6.4;
      const z = p.z - tg.x * side * 6.4;
      const base = terrainFn ? terrainFn(x, z) : 0;
      tr.set(x, base + 0.475, z); m.compose(tr, q, sc); posts.setMatrixAt(k, m);
      tr.set(x, base + 0.78, z); m.compose(tr, q, sc); bands.setMatrixAt(k, m);
      k++;
    }
  }
  posts.instanceMatrix.needsUpdate = bands.instanceMatrix.needsUpdate = true;
  levelRoot.add(posts); levelRoot.add(bands);
}
/* Пилотный уличный декор: общие пропсы, малые формы и придорожные детали.
   Всё новое (раньше этого не было) — поэтому фолбэк не нужен: до загрузки GLB
   просто ничего не рисуется, а процедурная сцена остаётся целой. */
function buildPilotProps(pathFn, terrainFn, kind){
  const ground = (x, z)=> terrainFn ? terrainFn(x, z) : 0;
  const roadPoint = (t, side, off)=>{
    const p = pathFn(t), tg = loopTangent(pathFn, t);
    const nx = tg.z*side, nz = -tg.x*side;
    return { x:p.x + nx*off, z:p.z + nz*off, tg, nx, nz, yaw:Math.atan2(tg.x, tg.z) };
  };
  const faceRoad = (nx, nz)=> Math.atan2(-nx, -nz);
  const alongRoad = (tg)=> Math.atan2(-tg.z, tg.x);
  const benches = [], barrels = [], crates = [], barriers = [], bales = [];
  const benchCount = kind === 'city' ? 14 : (kind === 'village' ? 9 : 8);
  for(let i = 0; i < benchCount; i++){
    const t = 0.04 + (i + 0.5) / benchCount * 0.92;
    const side = i % 2 ? 1 : -1;
    const q = roadPoint(t, side, kind === 'city' ? 7.6 : 8.4);
    benches.push({ x:q.x, y:ground(q.x, q.z), z:q.z, s:1, yaw:faceRoad(q.nx, q.nz) });
  }
  addLevelInstancedAsset('bench', benches);

  const barrelCount = kind === 'forest' ? 10 : 16;
  for(let i = 0; i < barrelCount; i++){
    const t = 0.035 + (i + 0.43) / barrelCount * 0.93;
    const side = (i % 3 === 0) ? 1 : -1;
    const q = roadPoint(t, side, 8.6 + (i % 4) * 0.55);
    barrels.push({ x:q.x, y:ground(q.x, q.z), z:q.z, s:0.95 + (i % 3) * 0.06, yaw:(i * 1.7) % 6.28 });
  }
  addLevelInstancedAsset('barrel', barrels);

  const crateCount = kind === 'forest' ? 8 : 14;
  for(let i = 0; i < crateCount; i++){
    const t = 0.055 + (i + 0.27) / crateCount * 0.9;
    const side = (i % 2) ? -1 : 1;
    const q = roadPoint(t, side, 9.1 + (i % 3) * 0.7);
    crates.push({ x:q.x, y:ground(q.x, q.z), z:q.z, s:0.85 + (i % 4) * 0.08, yaw:(i * 0.9) % 6.28 });
  }
  addLevelInstancedAsset('crate', crates);

  const barrierCount = kind === 'forest' ? 8 : 12;
  for(let i = 0; i < barrierCount; i++){
    const t = 0.02 + (i + 0.5) / barrierCount * 0.96;
    const side = i % 2 ? 1 : -1;
    const q = roadPoint(t, side, 6.7);
    barriers.push({ x:q.x, y:ground(q.x, q.z), z:q.z, s:1, yaw:alongRoad(q.tg) });
  }
  addLevelInstancedAsset('barrier', barriers);

  if(kind === 'city'){
    const kiosks = [];
    [0.115, 0.365, 0.615, 0.865].forEach((t, i) => {
      const side = i % 2 ? 1 : -1;
      const q = roadPoint(t, side, 9.7);
      kiosks.push({ x:q.x, y:0, z:q.z, s:1, yaw:faceRoad(q.nx, q.nz) });
      addSolid(q.x, 1.4, q.z, 3.9, 2.8, 1.8, faceRoad(q.nx, q.nz));
    });
    addLevelInstancedAsset('kiosk', kiosks);
  }
  if(kind === 'village'){
    const carts = [], hay = [];
    for(let i = 0; i < 6; i++){
      const t = 0.07 + i * 0.158;
      const side = i % 2 ? 1 : -1;
      const q = roadPoint(t, side, 34 + (i % 3) * 3.5);
      if(Math.hypot(q.x, q.z) < LOOP_PATH_R - 10)
        carts.push({ x:q.x, y:0, z:q.z, s:1, yaw:alongRoad(q.tg) + (i % 2 ? 0.25 : -0.2) });
    }
    for(let i = 0; i < 11; i++){
      const t = 0.03 + i * 0.087;
      const side = i % 2 ? -1 : 1;
      const q = roadPoint(t, side, 31 + (i % 4) * 4.5);
      if(Math.hypot(q.x, q.z) < LOOP_PATH_R - 8)
        hay.push({ x:q.x, y:0, z:q.z, s:0.9 + (i % 3) * 0.12, yaw:(i * 1.3) % 6.28 });
    }
    addLevelInstancedAsset('village_cart', carts);
    addLevelInstancedAsset('village_haystack', hay);
  }
  if(kind === 'forest'){
    const logs = [], stumps = [], rocks = [];
    for(let i = 0; i < 14; i++){
      const t = 0.03 + (i + 0.2) / 14 * 0.94;
      const side = i % 2 ? 1 : -1;
      const q = roadPoint(t, side, 11 + (i % 4) * 4.5);
      logs.push({ x:q.x, y:ground(q.x, q.z), z:q.z, s:0.85 + (i % 3) * 0.12, yaw:alongRoad(q.tg) + (i % 3 - 1) * 0.4 });
    }
    for(let i = 0; i < 18; i++){
      const t = 0.02 + (i + 0.35) / 18 * 0.96;
      const side = i % 3 === 0 ? -1 : 1;
      const q = roadPoint(t, side, 9.5 + (i % 4) * 3.2);
      stumps.push({ x:q.x, y:ground(q.x, q.z), z:q.z, s:0.8 + (i % 4) * 0.13, yaw:(i * 1.1) % 6.28 });
    }
    for(let i = 0; i < 34; i++){
      const t = 0.015 + (i + 0.6) / 34 * 0.97;
      const side = i % 2 ? 1 : -1;
      const q = roadPoint(t, side, 13 + (i % 5) * 5.2);
      if(Math.hypot(q.x, q.z) > FOREST_FLAT - 6) continue;
      rocks.push({ x:q.x, y:ground(q.x, q.z) - 0.05, z:q.z, s:0.7 + (i % 5) * 0.2, yaw:(i * 0.8) % 6.28 });
    }
    addLevelInstancedAsset('log', logs);
    addLevelInstancedAsset('stump', stumps);
    addLevelInstancedAsset('rock_boulder', rocks);
  }
}
function trackLoopPoints(pathFn, n){
  const pts = [];
  for(let i = 0; i <= n; i++){ const p = pathFn(i/n); pts.push([p.x, p.z]); }
  return pts;
}
function addSolid(x, y, z, w, h, d, yaw){
  trackSolids.push({ pos:[x, y, z], size:[w, h, d], yaw: yaw || 0 });
}

/* --- текстуры дорог/тротуаров/полей --- */
function makeCityRoadTexture(){
  const W = 128, H = 128;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#343a42'; g.fillRect(0, 0, W, H);
  g.fillStyle = 'rgba(255,255,255,.055)';
  for(let i = 0; i < 220; i++) g.fillRect(rnd()*W, rnd()*H, 1, 1);
  g.fillStyle = 'rgba(226,232,240,.72)';
  g.fillRect(5, 0, 3, H); g.fillRect(W - 8, 0, 3, H);
  g.fillStyle = '#ffd23f';
  g.fillRect(W/2 - 2, 8, 4, 44);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}
function makeVillageRoadTexture(){
  const W = 128, H = 128;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#8b7352'; g.fillRect(0, 0, W, H);
  g.fillStyle = 'rgba(60,45,28,.18)';
  for(let i = 0; i < 240; i++) g.fillRect(rnd()*W, rnd()*H, 2, 1);
  g.fillStyle = 'rgba(70,54,34,.30)';
  g.fillRect(W*0.29, 0, 9, H); g.fillRect(W*0.62, 0, 9, H);
  g.fillStyle = 'rgba(196,178,140,.12)';
  g.fillRect(W/2 - 5, 0, 10, H);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}
function makeRavenholmRoadTexture(){
  const W = 128, H = 128;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#4a4438'; g.fillRect(0, 0, W, H);
  /* Неровная каменная кладка: старые булыжники и заплаты. */
  for(let y = 0; y < H; y += 12){
    for(let x = (y / 12 % 2) * 6; x < W; x += 13){
      const shade = 58 + (rnd() * 26 | 0);
      g.fillStyle = 'rgb(' + shade + ',' + (shade - 3) + ',' + (shade - 10) + ')';
      g.fillRect(x + 1, y + 1, 11, 10);
      g.strokeStyle = 'rgba(30,26,20,.32)';
      g.strokeRect(x + .5, y + .5, 12, 11);
    }
  }
  /* Колеи и грязные разводы. */
  g.fillStyle = 'rgba(34,29,23,.30)';
  g.fillRect(W * .22, 0, 11, H);
  g.fillRect(W * .65, 0, 10, H);
  g.fillStyle = 'rgba(120,112,92,.12)';
  for(let i = 0; i < 90; i++){
    g.fillRect(rnd() * W, rnd() * H, 1 + rnd() * 4, 1 + rnd() * 2);
  }
  /* Мох по краям. */
  g.fillStyle = 'rgba(70,92,48,.16)';
  for(let i = 0; i < 40; i++){
    g.fillRect(rnd() * W, rnd() * H, 2 + rnd() * 5, 1 + rnd() * 3);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}
function makePavementTexture(){
  const W = 256, H = 256;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#747980'; g.fillRect(0, 0, W, H);
  for(let i = 0; i < 1200; i++){
    g.fillStyle = 'rgba(255,255,255,' + (0.02 + rnd()*0.04).toFixed(3) + ')';
    g.fillRect(rnd()*W, rnd()*H, 1 + rnd()*2, 1 + rnd()*2);
  }
  g.strokeStyle = 'rgba(20,24,30,.20)'; g.lineWidth = 2;
  for(let x = 0; x <= W; x += 32){ g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
  for(let y = 0; y <= H; y += 32){ g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}
function makeCropTexture(base, stripe){
  const W = 128, H = 128;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = base; g.fillRect(0, 0, W, H);
  g.fillStyle = stripe;
  for(let y = 0; y < H; y += 16) g.fillRect(0, y + 4, W, 4);
  g.fillStyle = 'rgba(30,50,20,.10)';
  for(let i = 0; i < 180; i++) g.fillRect(rnd()*W, rnd()*H, 1, 2);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}
function makeCityFacadeTexture(){
  const W = 128, H = 256;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#4a5260'; g.fillRect(0, 0, W, H);
  g.fillStyle = 'rgba(255,255,255,.05)';
  for(let y = 0; y < H; y += 32) g.fillRect(0, y, W, 2);
  const cols = 4, rows = 8, cw = W/cols, rh = H/rows;
  for(let y = 0; y < rows; y++){
    for(let x = 0; x < cols; x++){
      const lit = rnd() < 0.28;
      g.fillStyle = lit ? '#ffe6a6' : '#161d28';
      g.fillRect(x*cw + cw*0.22, y*rh + rh*0.20, cw*0.56, rh*0.48);
      if(lit){
        g.fillStyle = 'rgba(255,214,120,.30)';
        g.fillRect(x*cw + cw*0.18, y*rh + rh*0.16, cw*0.64, rh*0.56);
      }
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

/* --- лента дороги вдоль замкнутого пути (с опорой на рельеф) --- */
function buildLoopRoad(pathFn, halfW, y, color, texture, uvScale, terrainFn){
  const N = 320, verts = [], uvs = [], idx = [];
  for(let i = 0; i <= N; i++){
    const t = i/N, p = pathFn(t), tg = loopTangent(pathFn, t);
    const nx = tg.z, nz = -tg.x;
    const base = (terrainFn ? terrainFn(p.x, p.z) : 0) + y;
    verts.push(p.x + nx*halfW, base, p.z + nz*halfW);
    verts.push(p.x - nx*halfW, base, p.z - nz*halfW);
    const v = i * (uvScale || 0.35);
    uvs.push(0, v, 1, v);
    if(i < N){ const a = i*2; idx.push(a, a+1, a+2, a+1, a+3, a+2); }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(idx); geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({
    color: texture ? 0xffffff : color, roughness:1, map: texture || null
  });
  const road = new THREE.Mesh(geo, mat);
  road.receiveShadow = true; levelRoot.add(road);
  return road;
}

/* --- стартовая арка (общая для городской/деревенской трасс) --- */
function buildLoopStartArch(pathFn, terrainFn, matColor){
  const t0 = -1/80, p = pathFn(t0), tg = loopTangent(pathFn, t0);
  const AH = 5.5, AW = 7.6;
  const arch = new THREE.Group();
  const archMat = new THREE.MeshStandardMaterial({ color:matColor, roughness:.6, metalness:.3 });
  arch.add(spawnAsset('start_arch_loop', {}, (fb)=>{
    const postGeo = new THREE.BoxGeometry(0.35, AH, 0.35);
    for(const sx of [-1, 1]){
      const post = new THREE.Mesh(postGeo, archMat);
      post.position.set(sx*AW/2, AH/2, 0); post.castShadow = true; fb.add(post);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(AW + 0.35, 0.4, 0.4), archMat);
    beam.position.y = AH; beam.castShadow = true; fb.add(beam);
  }));
  const banner = new THREE.Mesh(
    new THREE.PlaneGeometry(AW, 1.1),
    new THREE.MeshBasicMaterial({ map: makeTextTexture('СТАРТ · ФИНИШ', 512, 96, '#0d1117', '#ffe066', 'bold 54px sans-serif'), transparent:true, side:THREE.DoubleSide })
  );
  banner.position.set(0, AH - 0.8, -0.22); banner.rotation.y = Math.PI; arch.add(banner);
  arch.position.set(p.x, terrainFn ? terrainFn(p.x, p.z) : 0, p.z);
  arch.rotation.y = Math.atan2(tg.x, tg.z);
  levelRoot.add(arch);
}

/* --- деревья-инстансы для городского парка и деревни --- */
function buildScatterTrees(pts, count, opts){
  opts = opts || {};
  const yFn = opts.yFn || null;
  const rMin = (opts.rMin != null) ? opts.rMin : 22;
  const rMax = (opts.rMax != null) ? opts.rMax : FOREST_FLAT - 32;
  const roadClear = (opts.roadClear != null) ? opts.roadClear : 9.5;
  const blocked = opts.blocked || null;
  const pines = [], birches = [], snowItems = [];
  let n = 0, guard = 0;
  while(n < count && guard < count*12){
    guard++;
    const ang = rnd()*Math.PI*2, rad = rMin + rnd()*(rMax - rMin);
    const x = Math.cos(ang)*rad, z = Math.sin(ang)*rad;
    if(distToRoad(pts, x, z) < roadClear) continue;
    if(blocked && blocked(x, z)) continue;
    const y = yFn ? yFn(x, z) : 0;
    const s = 0.8 + rnd()*0.9, ry = rnd()*Math.PI*2;
    if(!opts.snow){
      /* Пилотные город/деревня/лес: настоящие ассеты деревьев (инстансы),
         а до загрузки GLB — прежние конусы-фолбэки. */
      const item = { x, y, z, s, yaw:ry };
      if(rnd() < 0.55) pines.push(item); else birches.push(item);
    } else {
      snowItems.push({ x, y, z, s, yaw:ry });
    }
    forestTrees.push({ x, z, y0:y, y1:y + 4.2*s, r:1.05*s });
    const key = Math.floor(x/FOREST_CELL) + ',' + Math.floor(z/FOREST_CELL);
    const cell = forestGrid.get(key); if(cell) cell.push(n); else forestGrid.set(key, [n]);
    n++;
  }
  if(!opts.snow){
    spawnTreeInstances(pines, birches, opts);
    return;
  }
  /* Снежный перевал: GLB-ели со снежными шапками, до загрузки — прежние конусы. */
  addLevelInstancedAsset('alpine_snow_pine', snowItems, (g)=>{
    const trunkGeo = new THREE.CylinderGeometry(0.16, 0.24, 1.7, 6);
    const leafGeo  = new THREE.ConeGeometry(opts.leafR || 1.5, opts.leafH || 2.3, 7);
    const trunkMat = new THREE.MeshStandardMaterial({ color:opts.trunkColor || 0x5a4327, roughness:1 });
    const leafA = new THREE.MeshStandardMaterial({ color:opts.leafA || 0x2f6d33, roughness:1 });
    const leafB = new THREE.MeshStandardMaterial({ color:opts.leafB || 0x255227, roughness:1 });
    const snowMat = new THREE.MeshStandardMaterial({ color:0xeef6fb, roughness:1 });
    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, n);
    const leaf1  = new THREE.InstancedMesh(leafGeo, leafA, n);
    const leaf2  = new THREE.InstancedMesh(leafGeo, leafB, n);
    const leafSnow = new THREE.InstancedMesh(leafGeo, snowMat, n);
    trunks.castShadow = leaf1.castShadow = leaf2.castShadow = true;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
    snowItems.forEach((it, k)=>{
      const s = it.s, x = it.x, y = it.y, z = it.z;
      q.setFromAxisAngle(Y_AXIS, it.yaw); sc.set(s, s, s);
      tr.set(x, y + 0.85*s, z); m.compose(tr, q, sc); trunks.setMatrixAt(k, m);
      tr.set(x, y + 1.9*s,  z); m.compose(tr, q, sc); leaf1.setMatrixAt(k, m);
      tr.set(x, y + 3.0*s,  z); m.compose(tr, q, sc); leaf2.setMatrixAt(k, m);
      sc.set(s*0.76, s*0.55, s*0.76);
      tr.set(x, y + 3.42*s, z); m.compose(tr, q, sc); leafSnow.setMatrixAt(k, m);
    });
    trunks.instanceMatrix.needsUpdate = leaf1.instanceMatrix.needsUpdate = leaf2.instanceMatrix.needsUpdate = leafSnow.instanceMatrix.needsUpdate = true;
    g.add(trunks); g.add(leaf1); g.add(leaf2); g.add(leafSnow);
  });
}

/* --- город: кварталы, фонари, парк --- */
/* Базовые габариты GLB-зданий (X, Y, Z в метрах): X/Z масштабируются под
   пятно застройки, Y — под выбранную этажность; коллайдер берёт фактические размеры. */
const CITY_BUILDING_VARIANTS = [
  { key:'city_building_a', w:8,  h:10.88, d:8,  tint:0xb58b72 },
  { key:'city_building_b', w:9,  h:17.28, d:8,  tint:0x9aa4ae },
  { key:'city_building_c', w:8,  h:23.68, d:10, tint:0x5d7182 },
  { key:'city_building_d', w:10, h:30.08, d:9,  tint:0x7d8792 },
  { key:'city_building_e', w:7,  h:7.68,  d:7,  tint:0xd2bf9d },
  { key:'city_building_f', w:9,  h:14.08, d:9,  tint:0xc9b28c },
];
function cityBuildingVariantFor(h){
  if(h < 11) return rnd() < 0.5 ? 4 : 0;
  if(h < 18) return rnd() < 0.55 ? 5 : 0;
  if(h < 26) return rnd() < 0.5 ? 1 : 2;
  if(h < 36) return rnd() < 0.5 ? 2 : 3;
  return 3;
}
function cityBuildingFallback(g, items, variant, facade, tints){
  const roofMat = new THREE.MeshStandardMaterial({ color:0x3b4048, roughness:.95 });
  const mat = new THREE.MeshStandardMaterial({ map:facade, color:tints[variant], roughness:.85 });
  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const roofGeo = new THREE.BoxGeometry(1, 1, 1);
  for(const it of items){
    const w = variant.w * it.sx, h = variant.h * it.sy, d = variant.d * it.sz;
    const box = new THREE.Mesh(boxGeo, mat);
    box.scale.set(w, h, d); box.position.set(it.x, h/2, it.z);
    box.castShadow = true; box.receiveShadow = true; g.add(box);
    const roof = new THREE.Mesh(roofGeo, roofMat);
    roof.scale.set(w + 0.35, 0.38, d + 0.35); roof.position.set(it.x, h + 0.19, it.z);
    roof.castShadow = true; roof.receiveShadow = true; g.add(roof);
  }
}
function buildCityBuildings(pts){
  const facade = makeCityFacadeTexture();
  const tints = [0xaab2bf, 0x939dad, 0xb8b0a3, 0x8792a4, 0xc0b6a9, 0x9aa4b6];
  const buckets = CITY_BUILDING_VARIANTS.map(() => []);
  const placed = [];
  const n = 170;
  for(let i = 0; i < n; i++){
    const t = (i + 0.5)/n;
    const p = cityPath(t), tg = cityTangent(t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z*side, nz = -tg.x*side;
    const off = 20 + rnd()*17;
    const x = p.x + nx*off + tg.x*(rnd() - 0.5)*9;
    const z = p.z + nz*off + tg.z*(rnd() - 0.5)*9;
    const w = 8 + rnd()*10, d = 8 + rnd()*10;
    const h = 10 + rnd()*26 + (rnd() < 0.07 ? 16 : 0);
    if(Math.hypot(x, z) > LOOP_PATH_R - 8) continue;
    if(distToRoad(pts, x, z) < Math.hypot(w, d)*0.5 + 12) continue;
    if(placed.some(o => Math.abs(x - o.x) < (w + o.w)/2 + 4 &&
                        Math.abs(z - o.z) < (d + o.d)/2 + 4)) continue;
    placed.push({ x, z, w, d });
    const vi = cityBuildingVariantFor(h);
    const V = CITY_BUILDING_VARIANTS[vi];
    const sy = Math.max(0.80, Math.min(1.34, h / V.h));
    const hReal = V.h * sy;
    buckets[vi].push({ x, y:0, z, sx:w / V.w, sy, sz:d / V.d, yaw:0 });
    addSolid(x, hReal/2, z, w, hReal, d);
  }
  buckets.forEach((items, vi) => {
    if(!items.length) return;
    const V = CITY_BUILDING_VARIANTS[vi];
    addLevelInstancedAsset(V.key, items, (g)=>cityBuildingFallback(g, items, V, facade, tints));
  });
}

function buildCityLamps(pathFn, count, opts){
  opts = opts || {};
  const items = [];
  for(let i = 0; i < count; i++){
    const t = (i + 0.5)/count, p = pathFn(t), tg = loopTangent(pathFn, t);
    const yaw = Math.atan2(tg.x, tg.z);
    for(const side of [-1, 1]){
      const nx = tg.z*side, nz = -tg.x*side, off = 5.3;
      items.push({ x:p.x + nx*off, y:0, z:p.z + nz*off, s:1, yaw: yaw + (side > 0 ? 0 : Math.PI) });
    }
  }
  addLevelInstancedAsset('street_lamp', items, (g)=>{
    const poleGeo = new THREE.CylinderGeometry(0.10, 0.16, 6.2, 6);
    const poleMat = new THREE.MeshStandardMaterial({ color:opts.pole || 0x2b313c, roughness:.55, metalness:.45 });
    const headGeo = new THREE.BoxGeometry(1.05, 0.24, 0.42);
    const headMat = new THREE.MeshBasicMaterial({ color:opts.head || 0xffdf9a });
    const poles = new THREE.InstancedMesh(poleGeo, poleMat, items.length);
    const heads = new THREE.InstancedMesh(headGeo, headMat, items.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1,1,1), tr = new THREE.Vector3();
    items.forEach((it, k)=>{
      q.setFromAxisAngle(Y_AXIS, it.yaw);
      tr.set(it.x, 3.1, it.z); m.compose(tr, q, sc); poles.setMatrixAt(k, m);
      tr.set(it.x, 6.15, it.z); m.compose(tr, q, sc); heads.setMatrixAt(k, m);
    });
    poles.instanceMatrix.needsUpdate = heads.instanceMatrix.needsUpdate = true;
    g.add(poles); g.add(heads);
  });
}

function buildCity(){
  seed = 515151;
  forestTrees = []; forestGrid = new Map();
  const pts = trackLoopPoints(cityPath, 240);

  /* асфальтовое поле города и тротуары */
  const pavement = new THREE.Mesh(
    new THREE.PlaneGeometry(LOOP_PATH_R*2, LOOP_PATH_R*2),
    new THREE.MeshStandardMaterial({ map:makePavementTexture(), roughness:.95 })
  );
  pavement.material.map.repeat.set(26, 26);
  pavement.rotation.x = -Math.PI/2; pavement.position.y = 0.02;
  pavement.receiveShadow = true; levelRoot.add(pavement);

  buildLoopRoad(cityPath, 5.6, 0.05, 0x8d949c, null, 0);
  buildLoopRoad(cityPath, 3.8, 0.08, 0xffffff, makeCityRoadTexture(), 0.35);

  buildCityBuildings(pts);
  buildCityLamps(cityPath, 34);
  buildScatterTrees(pts, 54, {
    rMin:8, rMax:44, roadClear:26,
    leafA:0x3a8244, leafB:0x2c6b36, trunkColor:0x5d4528,
  });
  buildLoopStartArch(cityPath, null, 0x2b313c);
  buildPilotProps(cityPath, null, 'city');

  /* Фоновое движение: городской трафик, дроны над кварталами, птицы. */
  const dyn = [], dynSolids = [];
  addCarTraffic(cityPath, { count:5, y:.05, lane:1.8, side:1, speed:.02, vehicle:'car', colors:[0xd94a4a, 0x3b9dff, 0xe8eef7, 0x39d353, 0xf2c94c, 0x8e9aa6] }, dyn);
  addCarTraffic(cityPath, { count:3, y:.05, lane:1.8, side:-1, speed:.016, vehicle:'van', colors:[0xe8eef7, 0x8e9aa6, 0x2f6fb0] }, dyn);
  addAmbientDrone(cityPath, { offset:-7, height:26, speed:.014, phase:.2, body:0xd6e0ea, led:0x00d4ff }, dyn);
  addAmbientDrone(cityPath, { offset:8, height:40, speed:.011, phase:.65, body:0xcfd8e2, led:0xff3b30 }, dyn);
  addBirdFlock(cityPath, { count:6, height:18, spread:4, speed:.02, color:0x3a3f44 }, dyn);
  /* Подвижные препятствия на траектории. */
  addLoopHazard(cityPath, null, .1375, { kind:'cargo', w:3.2, h:1.6, d:2.4, body:0x2f6fb0, speed:.5, phase:.4, travel:4.4 }, dyn, dynSolids);
  addLoopHazard(cityPath, null, .2875, { kind:'train', len:7, h:2.4, d:2.4, body:0x2f3d49, win:0x9fe8ff, cycle:7, duty:.32, phase:1.1 }, dyn, dynSolids);
  addLoopHazard(cityPath, null, .4375, { kind:'shutter', w:7.6, h:2.8, d:1.0, body:0x4a5560, cycle:5.0, phase:.6 }, dyn, dynSolids);
  addLoopHazard(cityPath, null, .5875, { kind:'drone', speed:.8, phase:.9, body:0xb9c6d2, led:0x00d4ff, travel:5.2, bob:true }, dyn, dynSolids);
  addLoopHazard(cityPath, null, .7375, { kind:'hook', len:3.4, body:0x8a5a2b, speed:.5, phase:2.0, amp:.9 }, dyn, dynSolids);
  addLoopHazard(cityPath, null, .8875, { kind:'cargo', w:3.4, h:1.4, d:2.2, body:0xd9a62e, speed:.5, phase:3.1, travel:4.4 }, dyn, dynSolids);
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* --- двускатная крыша: призма с коньком вдоль Z --- */
function makeGableRoofGeo(w, d, h){
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([
    -w/2, 0, -d/2,   w/2, 0, -d/2,
    -w/2, 0,  d/2,   w/2, 0,  d/2,
        0, h, -d/2,       0, h,  d/2,
  ], 3));
  geo.setIndex([
    0, 2, 4,  2, 5, 4,      /* левый скат */
    1, 4, 3,  3, 4, 5,      /* правый скат */
    0, 4, 1,                /* передний фронтон */
    2, 3, 5,                /* задний фронтон */
  ]);
  geo.computeVertexNormals();
  return geo;
}

/* --- деревня: избы, заборы, поля, колодец --- */
const VILLAGE_IZBA_VARIANTS = [
  { key:'izba_a', w:7.2, d:6.2, wallH:3.0, totalH:5.46, tint:0xd9ceb8, roofTint:0x8a4b35 },
  { key:'izba_b', w:6.2, d:5.4, wallH:2.75, totalH:5.18, tint:0xcbb99b, roofTint:0x6d4a3a },
];
function izbaFallback(g, items, V){
  const wallMat = new THREE.MeshStandardMaterial({ color:V.tint, roughness:.95 });
  const roofMat = new THREE.MeshStandardMaterial({ color:V.roofTint, roughness:1 });
  const brickMat = new THREE.MeshStandardMaterial({ color:0x7a5a4a, roughness:1 });
  for(const it of items){
    const w = V.w * it.sx, d = V.d * it.sz, bodyH = V.wallH * it.sy, roofH = (V.totalH - V.wallH - 0.36) * it.sy;
    const body = new THREE.Mesh(new THREE.BoxGeometry(w, bodyH, d), wallMat);
    body.position.set(it.x, bodyH/2, it.z); body.rotation.y = it.yaw;
    body.castShadow = true; body.receiveShadow = true; g.add(body);
    const roof = new THREE.Mesh(makeGableRoofGeo(w*1.14, d*1.12, roofH), roofMat);
    roof.position.set(it.x, bodyH, it.z); roof.rotation.y = it.yaw;
    roof.castShadow = true; g.add(roof);
  }
}
function buildVillageHouses(pts){
  const buckets = VILLAGE_IZBA_VARIANTS.map(() => []);
  const rects = [];
  const n = 54;
  for(let i = 0; i < n; i++){
    const t = (i + 0.32)/n;
    const p = villagePath(t), tg = villageTangent(t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z*side, nz = -tg.x*side;
    /* Фасад избы (+Z модели) разворачиваем к дороге. */
    const yaw = Math.atan2(-nx, -nz);
    const off = 17 + rnd()*11;
    const x = p.x + nx*off + tg.x*(rnd() - 0.5)*6;
    const z = p.z + nz*off + tg.z*(rnd() - 0.5)*6;
    const w = 6 + rnd()*4, d = 5 + rnd()*3.5, h = 2.8 + rnd()*1.4;
    if(Math.hypot(x, z) > LOOP_PATH_R - 10) continue;
    if(distToRoad(pts, x, z) < Math.hypot(w, d)*0.5 + 11) continue;
    if(rects.some(o => Math.hypot(x - o.x, z - o.z) < o.r + Math.hypot(w, d)*0.5 + 2)) continue;
    const vi = rnd() < 0.5 ? 0 : 1;
    const V = VILLAGE_IZBA_VARIANTS[vi];
    const sx = w / V.w, sz = d / V.d, sy = Math.max(0.86, Math.min(1.2, (h + 2.3) / V.totalH));
    const hReal = V.totalH * sy;
    buckets[vi].push({ x, y:0, z, sx, sy, sz, yaw });
    addSolid(x, hReal/2, z, w, hReal, d, yaw);
    rects.push({ x, z, r:Math.hypot(w, d)*0.5 + 3 });
  }
  buckets.forEach((items, vi) => {
    if(!items.length) return;
    const V = VILLAGE_IZBA_VARIANTS[vi];
    addLevelInstancedAsset(V.key, items, (g)=>izbaFallback(g, items, V));
  });
  return rects;
}

function buildVillageFences(){
  const items = [];
  const runs = 46;
  for(let i = 0; i < runs; i++){
    const t = (i + 0.53)/runs, p = villagePath(t), tg = villageTangent(t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z*side, nz = -tg.x*side;
    const bx = p.x + nx*9.5, bz = p.z + nz*9.5;
    /* Локальный +X секции забора направлен вдоль дороги. */
    const yaw = Math.atan2(-tg.z, tg.x);
    const segs = 3 + (rnd()*4|0);
    for(let s = 0; s < segs; s++){
      const u = (s - (segs - 1)/2) * 2.2;
      items.push({ x: bx + tg.x*u, y:0, z: bz + tg.z*u, s:1, yaw });
    }
  }
  addLevelInstancedAsset('village_fence', items, (g)=>{
    const postGeo = new THREE.BoxGeometry(0.14, 1.1, 0.14);
    const railGeo = new THREE.BoxGeometry(2.2, 0.10, 0.08);
    const mat = new THREE.MeshStandardMaterial({ color:0x9b7a4e, roughness:1 });
    const posts = new THREE.InstancedMesh(postGeo, mat, items.length);
    const rails = new THREE.InstancedMesh(railGeo, mat, items.length * 2);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1,1,1), tr = new THREE.Vector3();
    items.forEach((it, i) => {
      q.setFromAxisAngle(Y_AXIS, it.yaw);
      /* столб секции — на локальном x=-1.1, жерди — по центру */
      const c = Math.cos(it.yaw), s = Math.sin(it.yaw);
      tr.set(it.x - 1.1*c, 0.55, it.z + 1.1*s); m.compose(tr, q, sc); posts.setMatrixAt(i, m);
      tr.set(it.x, 0.55, it.z); m.compose(tr, q, sc); rails.setMatrixAt(i*2, m);
      tr.set(it.x, 0.92, it.z); m.compose(tr, q, sc); rails.setMatrixAt(i*2+1, m);
    });
    posts.instanceMatrix.needsUpdate = rails.instanceMatrix.needsUpdate = true;
    g.add(posts); g.add(rails);
  });
}

function buildVillageFields(pts, houseRects){
  const palettes = [['#8f9c45', '#a8b552'], ['#6f8f3d', '#84a34a'], ['#b09a4b', '#c7b25f']];
  const baleGeo = new THREE.CylinderGeometry(1.05, 1.05, 1.6, 10);
  const baleMat = new THREE.MeshStandardMaterial({ color:0xc9a84c, roughness:1 });
  for(let i = 0; i < 14; i++){
    const ang = rnd()*Math.PI*2;
    const rad = (i % 2) ? (34 + rnd()*34) : (204 + rnd()*16);
    const x = Math.cos(ang)*rad, z = Math.sin(ang)*rad;
    const w = 20 + rnd()*24, d = 14 + rnd()*16;
    if(Math.hypot(x, z) > LOOP_PATH_R - 12) continue;
    if(distToRoad(pts, x, z) < Math.hypot(w, d)*0.55 + 8) continue;
    if(houseRects && houseRects.some(o => Math.hypot(x - o.x, z - o.z) < o.r + Math.hypot(w, d)*0.55 + 2)) continue;
    const pal = palettes[i % palettes.length];
    const tex = makeCropTexture(pal[0], pal[1]);
    const field = new THREE.Mesh(
      new THREE.PlaneGeometry(w, d),
      new THREE.MeshStandardMaterial({ map:tex, roughness:1 })
    );
    field.rotation.set(-Math.PI/2, 0, rnd()*Math.PI);
    field.position.set(x, 0.02, z);
    field.receiveShadow = true;
    levelRoot.add(field);
    for(let b = 0; b < 3; b++){
      const bale = new THREE.Mesh(baleGeo, baleMat);
      bale.rotation.z = Math.PI/2;
      bale.rotation.y = rnd()*Math.PI;
      bale.position.set(x + (rnd() - 0.5)*w*0.5, 1.05, z + (rnd() - 0.5)*d*0.5);
      bale.castShadow = true;
      levelRoot.add(bale);
    }
  }
}

function buildVillageCentre(){
  /* Церковь-ориентир в центре кольца: GLB с фолбэком в прежних габаритах. */
  addLevelAsset('village_church', {}, (g)=>{
    const wallMat = new THREE.MeshStandardMaterial({ color:0xd8d2c4, roughness:.95 });
    const roofMat = new THREE.MeshStandardMaterial({ color:0x6d4a3a, roughness:1 });
    const goldMat = new THREE.MeshStandardMaterial({ color:0xd8b44a, roughness:.45, metalness:.35 });
    const body = new THREE.Mesh(new THREE.BoxGeometry(10, 7, 16), wallMat);
    body.position.set(0, 3.5, 0); body.castShadow = true; body.receiveShadow = true; g.add(body);
    const roof = new THREE.Mesh(makeGableRoofGeo(11.6, 17.6, 5.2), roofMat);
    roof.position.set(0, 7, 0); roof.castShadow = true; g.add(roof);
    const tower = new THREE.Mesh(new THREE.BoxGeometry(5, 16, 5), wallMat);
    tower.position.set(0, 8, -10); tower.castShadow = true; g.add(tower);
    const spire = new THREE.Mesh(new THREE.ConeGeometry(3.8, 8, 4), roofMat);
    spire.position.set(0, 20, -10); spire.rotation.y = Math.PI/4; spire.castShadow = true; g.add(spire);
    const crossV = new THREE.Mesh(new THREE.BoxGeometry(0.22, 3.2, 0.22), goldMat);
    crossV.position.set(0, 25.2, -10); g.add(crossV);
    const crossH = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.22, 0.22), goldMat);
    crossH.position.set(0, 25.4, -10); g.add(crossH);
  });
  addSolid(0, 3.5, 0, 10, 7, 16);
  addSolid(0, 8, -10, 5, 16, 5);

  /* Колодец рядом с церковью. */
  addLevelAsset('village_well', { position:[9, 0, 9] }, (g)=>{
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.6, 1.0, 16),
      new THREE.MeshStandardMaterial({ color:0x8d8a82, roughness:1 }));
    ring.position.y = 0.5; ring.castShadow = true; g.add(ring);
    const postGeo = new THREE.BoxGeometry(0.16, 2.4, 0.16);
    const woodMat = new THREE.MeshStandardMaterial({ color:0x7b5a37, roughness:1 });
    for(const sx of [-1, 1]){
      const post = new THREE.Mesh(postGeo, woodMat);
      post.position.set(sx*1.15, 1.2, 0); post.castShadow = true; g.add(post);
    }
    const top = new THREE.Mesh(new THREE.BoxGeometry(2.8, 0.18, 1.1), woodMat);
    top.position.y = 2.35; top.castShadow = true; g.add(top);
  });
  addSolid(9, 0.5, 9, 3.2, 1.0, 3.2);
}

function buildVillage(){
  seed = 771177;
  forestTrees = []; forestGrid = new Map();
  const pts = trackLoopPoints(villagePath, 240);

  buildLoopRoad(villagePath, 6.2, 0.04, 0x6f7a48, null, 0);
  buildLoopRoad(villagePath, 3.5, 0.07, 0xffffff, makeVillageRoadTexture(), 0.42);

  const houseRects = buildVillageHouses(pts);
  const blocked = (x, z) => {
    for(const r of houseRects){
      const dx = x - r.x, dz = z - r.z;
      if(dx*dx + dz*dz < r.r*r.r) return true;
    }
    if(Math.hypot(x, z) < 16) return true;      /* центр — церковь/колодец */
    return false;
  };
  buildScatterTrees(pts, 560, {
    rMin:22, rMax:LOOP_PATH_R - 18, roadClear:10.5, blocked,
    leafA:0x337a3a, leafB:0x275f2d, trunkColor:0x5b4428,
    leafR:1.35, leafH:2.2,
  });
  buildVillageFences();
  buildVillageFields(pts, houseRects);
  buildVillageCentre();
  buildLoopStartArch(villagePath, null, 0x4a3a2a);
  buildPilotProps(villagePath, null, 'village');

  /* Фоновое движение: телеги/тракторы, дроны, птицы над полями. */
  const dyn = [], dynSolids = [];
  addCarTraffic(villagePath, { count:3, y:.05, lane:1.8, side:1, speed:.012, vehicle:'pickup', colors:[0xc9a227, 0x8a6a3a, 0x6b7a4a] }, dyn);
  addCarTraffic(villagePath, { count:2, y:.05, lane:1.8, side:-1, speed:.011, vehicle:'van', colors:[0xd9ceb8, 0x8a6a3a] }, dyn);
  addAmbientDrone(villagePath, { offset:-6, height:14, speed:.015, phase:.3, body:0xd6e0ea, led:0xff3b30 }, dyn);
  addAmbientDrone(villagePath, { offset:7, height:22, speed:.012, phase:.72, body:0xcfd8e2, led:0x39d353 }, dyn);
  addBirdFlock(villagePath, { count:6, height:12, spread:4, speed:.019, color:0x33383c }, dyn);
  /* Подвижные препятствия на траектории. */
  addLoopHazard(villagePath, null, .1375, { kind:'log', len:7, body:0x6b5a3a, speed:.42, phase:.2, travel:4.2 }, dyn, dynSolids);
  addLoopHazard(villagePath, null, .2875, { kind:'bag', len:6, body:0x6b7a4a, speed:.4, phase:1.0, travel:4.2 }, dyn, dynSolids);
  addLoopHazard(villagePath, null, .4375, { kind:'shutter', w:7.2, h:2.6, d:1.0, body:0x6b4a2f, cycle:5.6, phase:.7 }, dyn, dynSolids);
  addLoopHazard(villagePath, null, .5875, { kind:'drone', speed:.7, phase:.5, body:0xd6e0ea, led:0xffb03a, travel:4.8, bob:true }, dyn, dynSolids);
  addLoopHazard(villagePath, null, .7375, { kind:'hook', len:3.2, body:0x6b4a2f, speed:.44, phase:1.8, amp:.95 }, dyn, dynSolids);
  addLoopHazard(villagePath, null, .8875, { kind:'platform', w:3.4, h:1.2, d:2.2, body:0xc9a227, speed:.38, phase:2.7, travel:4.2 }, dyn, dynSolids);
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* ============================================================
   КАРЬЕР, ПОРТ, ЗИМНИЙ ПЕРЕВАЛ.
   ============================================================ */
function buildTrackTerrainMesh(terrainFn, radius, color, segments, texture){
  const seg = segments || 96;
  const geo = new THREE.PlaneGeometry(radius*2, radius*2, seg, seg);
  geo.rotateX(-Math.PI/2);
  const pos = geo.attributes.position;
  for(let i = 0; i < pos.count; i++) pos.setY(i, terrainFn(pos.getX(i), pos.getZ(i)));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  const mat = new THREE.MeshStandardMaterial({
    color: texture ? 0xffffff : color, roughness:1, map: texture || null
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  levelRoot.add(mesh);
  return mesh;
}

function buildTrackBackdrop(color, y){
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(1400, 1400),
    new THREE.MeshStandardMaterial({ color, roughness:1 })
  );
  mesh.rotation.x = -Math.PI/2;
  mesh.position.y = y;
  levelRoot.add(mesh);
}

function makeTerrainTexture(base, dark, light, bands){
  const W = 256, H = 256;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = base; g.fillRect(0, 0, W, H);
  if(bands){
    g.lineWidth = 2;
    for(let y = 6; y < H; y += 18){
      g.strokeStyle = 'rgba(66,52,34,.16)';
      g.beginPath();
      for(let x = 0; x <= W; x += 16){
        const yy = y + Math.sin((x + y)*0.06)*3;
        if(x) g.lineTo(x, yy); else g.moveTo(x, yy);
      }
      g.stroke();
      g.strokeStyle = 'rgba(220,200,165,.10)';
      g.beginPath();
      for(let x = 0; x <= W; x += 16){
        const yy = y + 5 + Math.sin((x + y)*0.05)*2;
        if(x) g.lineTo(x, yy); else g.moveTo(x, yy);
      }
      g.stroke();
    }
  }
  for(let i = 0; i < 900; i++){
    g.fillStyle = (i & 1) ? dark : light;
    const s = 1 + rnd()*2;
    g.fillRect(rnd()*W, rnd()*H, s, s);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

function makeSnowRoadTexture(){
  const W = 128, H = 128;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#d8e2e9'; g.fillRect(0, 0, W, H);
  g.fillStyle = 'rgba(255,255,255,.55)';
  for(let i = 0; i < 180; i++) g.fillRect(rnd()*W, rnd()*H, 2, 1);
  g.fillStyle = 'rgba(110,135,155,.28)';
  g.fillRect(W*0.26, 0, 10, H); g.fillRect(W*0.64, 0, 10, H);
  g.fillStyle = 'rgba(255,255,255,.25)';
  g.fillRect(W/2 - 5, 0, 10, H);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

function makeWaterTexture(){
  const W = 256, H = 256;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#2f6f8f'; g.fillRect(0, 0, W, H);
  g.strokeStyle = 'rgba(190,225,240,.18)'; g.lineWidth = 2;
  for(let y = 8; y < H; y += 14){
    g.beginPath();
    for(let x = 0; x <= W; x += 16){
      const yy = y + Math.sin((x + y)*0.09)*3;
      if(x) g.lineTo(x, yy); else g.moveTo(x, yy);
    }
    g.stroke();
  }
  g.fillStyle = 'rgba(255,255,255,.08)';
  for(let i = 0; i < 300; i++) g.fillRect(rnd()*W, rnd()*H, 2, 1);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

/* ---------- КАРЬЕР ---------- */
const QUARRY_ROCK_KEYS = ['rock_spire_a', 'rock_spire_b', 'rock_spire_c'];
const QUARRY_ROCK_H = 7.2;
function buildQuarryRocks(pts){
  const count = 230;
  const buckets = QUARRY_ROCK_KEYS.map(() => []);
  let n = 0, guard = 0;
  const put = (x, y, z, rx, rz, h)=>{
    const yaw = rnd()*Math.PI*2;
    const vi = n % 3;
    buckets[vi].push({ x, y, z, sx: rx * 0.9, sy: h / QUARRY_ROCK_H, sz: rz * 0.9, yaw });
    addSolid(x, y + h/2, z, rx*1.7, h, rz*1.7);
    n++;
  };
  /* внешняя скальная стена вдоль трассы */
  for(let i = 0; i < 46 && n < count; i++){
    const t = (i + 0.5)/46;
    const p = quarryPath(t);
    const len = Math.hypot(p.x, p.z) || 1;
    const off = 26 + rnd()*10;
    const x = p.x + (p.x/len)*off, z = p.z + (p.z/len)*off;
    if(Math.hypot(x, z) > LOOP_PATH_R - 6) continue;
    const rx = 6 + rnd()*6, rz = 6 + rnd()*6, h = 15 + rnd()*18;
    if(distToRoad(pts, x, z) < Math.max(rx, rz) + 6) continue;
    put(x, quarryTerrain(x, z), z, rx, rz, h);
  }
  while(n < count && guard < count*12){
    guard++;
    const big = rnd() < 0.30;
    const ang = rnd()*Math.PI*2;
    const rad = 26 + rnd()*(LOOP_PATH_R - 40);
    const x = Math.cos(ang)*rad, z = Math.sin(ang)*rad;
    const rx = big ? (5 + rnd()*9) : (1.2 + rnd()*3.4);
    const rz = big ? (5 + rnd()*9) : (1.2 + rnd()*3.4);
    const h  = big ? (12 + rnd()*22) : (3 + rnd()*8);
    if(distToRoad(pts, x, z) < Math.max(rx, rz) + 6) continue;
    if(Math.hypot(x, z) > LOOP_PATH_R - 8) continue;
    put(x, quarryTerrain(x, z), z, rx, rz, h);
  }
  buckets.forEach((items, vi) => {
    if(!items.length) return;
    addLevelInstancedAsset(QUARRY_ROCK_KEYS[vi], items, (g)=>{
      const inst = new THREE.InstancedMesh(new THREE.ConeGeometry(1, 1, 7),
        new THREE.MeshStandardMaterial({ color:0x7d6c52, roughness:1 }), items.length);
      inst.castShadow = true; inst.receiveShadow = true;
      const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
      items.forEach((it, i)=>{
        const h = it.sy * QUARRY_ROCK_H;
        q.setFromAxisAngle(Y_AXIS, it.yaw);
        sc.set(it.sx / 0.9, h, it.sz / 0.9);
        tr.set(it.x, it.y + h/2, it.z);
        m.compose(tr, q, sc); inst.setMatrixAt(i, m);
      });
      inst.instanceMatrix.needsUpdate = true; g.add(inst);
    });
  });
}

function buildQuarryProps(pts){
  const excavators = [], trucks = [];
  for(let i = 0; i < 10; i++){
    const t = (i + 0.3)/10;
    const p = quarryPath(t), tg = quarryTangent(t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z*side, nz = -tg.x*side;
    const off = 15 + rnd()*7;
    const x = p.x + nx*off, z = p.z + nz*off;
    if(Math.hypot(x, z) > LOOP_PATH_R - 12) continue;
    if(distToRoad(pts, x, z) < 13) continue;
    const y = quarryTerrain(x, z);
    const yaw = Math.atan2(tg.x, tg.z) + (rnd() - 0.5)*0.5;
    if(i % 3 === 0){
      excavators.push({ x, y, z, s:1, yaw });
      addSolid(x, y + 2.8, z, 5.4, 5.6, 9.0, yaw);
    } else {
      trucks.push({ x, y, z, s:1, yaw });
      addSolid(x, y + 2.35, z, 4.25, 4.7, 9.2, yaw);
    }
  }
  addLevelInstancedAsset('quarry_excavator', excavators, (g)=>{
    const m = new THREE.MeshStandardMaterial({ color:0xd7a53a, roughness:.7, metalness:.2 });
    const geo = new THREE.BoxGeometry(4.6, 4.6, 8.4), body = new THREE.InstancedMesh(geo, m, excavators.length);
    const xf = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1,1,1), tr = new THREE.Vector3();
    excavators.forEach((it, i)=>{ q.setFromAxisAngle(Y_AXIS, it.yaw); tr.set(it.x, it.y + 2.6, it.z); xf.compose(tr, q, sc); body.setMatrixAt(i, xf); });
    body.instanceMatrix.needsUpdate = true; body.castShadow = true; g.add(body);
  });
  addLevelInstancedAsset('quarry_truck', trucks, (g)=>{
    const m = new THREE.MeshStandardMaterial({ color:0xd7a53a, roughness:.7, metalness:.2 });
    const geo = new THREE.BoxGeometry(3.6, 4.4, 8.8), body = new THREE.InstancedMesh(geo, m, trucks.length);
    const xf = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1,1,1), tr = new THREE.Vector3();
    trucks.forEach((it, i)=>{ q.setFromAxisAngle(Y_AXIS, it.yaw); tr.set(it.x, it.y + 2.3, it.z); xf.compose(tr, q, sc); body.setMatrixAt(i, xf); });
    body.instanceMatrix.needsUpdate = true; body.castShadow = true; g.add(body);
  });
}

function buildQuarry(){
  seed = 330033;
  forestTrees = []; forestGrid = new Map();
  const pts = trackLoopPoints(quarryPath, 240);
  buildTrackBackdrop(0x8d7a5b, 0.15);
  const tex = makeTerrainTexture('#8d7a5b', 'rgba(62,49,32,.22)', 'rgba(205,185,148,.12)', true);
  tex.repeat.set(26, 26);
  buildTrackTerrainMesh(quarryTerrain, QUARRY_R, 0x8d7a5b, 128, tex);
  buildLoopRoad(quarryPath, 4.2, 0.12, 0xffffff, makeVillageRoadTexture(), 0.42, quarryTerrain);
  buildQuarryRocks(pts);
  buildQuarryProps(pts);
  buildLoopStartArch(quarryPath, quarryTerrain, 0x4a3a2a);

  /* Фоновое движение: самосвалы по террасам, дроны, пыль из-под колёс. */
  const dyn = [], dynSolids = [];
  addCarTraffic(quarryPath, { count:5, y:.1, lane:1.8, speed:.012, yFn:quarryTerrain, vehicle:'dumpTruck', colors:[0xd9a62e, 0x8c8c8c, 0xc98b2f] }, dyn);
  addAmbientDrone(quarryPath, { offset:-8, height:16, speed:.013, phase:.36, body:0xcfd8e2, led:0xffb03a, terrain:quarryTerrain }, dyn);
  addAmbientDrone(quarryPath, { offset:9, height:28, speed:.011, phase:.74, body:0xd6e0ea, led:0x00d4ff, terrain:quarryTerrain }, dyn);
  for(const [du, dside] of [[.22, 10], [.7, -10]]){
    const dp = quarryPath(du), dtg = loopTangent(quarryPath, du);
    const dx = dp.x + dtg.z*dside, dz = dp.z - dtg.x*dside;
    addSteamPlume(dx, quarryTerrain(dx, dz) + 1.2, dz,
      { height:8, size:1.3, count:10, rate:.22, drift:7, color:0xb9a482, opacity:.16 }, dyn);
  }
  /* Подвижные препятствия на траектории. */
  addLoopHazard(quarryPath, quarryTerrain, .1375, { kind:'press', w:3.2, h:1.8, d:2.6, body:0x8c8c8c, cycle:5.0, phase:.3, rod:.16 }, dyn, dynSolids);
  addLoopHazard(quarryPath, quarryTerrain, .2875, { kind:'rock', r:1.5, body:0x7c7367, motion:'drop', cycle:5.2, phase:1.6 }, dyn, dynSolids);
  addLoopHazard(quarryPath, quarryTerrain, .4375, { kind:'rock', r:1.6, body:0x8a857a, motion:'drop', cycle:5.2, phase:.7 }, dyn, dynSolids);
  addLoopHazard(quarryPath, quarryTerrain, .5875, { kind:'train', len:7, h:2.4, d:2.4, body:0x5a4a3a, win:0xffb03a, cycle:7, duty:.32, phase:2.2 }, dyn, dynSolids);
  addLoopHazard(quarryPath, quarryTerrain, .7375, { kind:'hook', len:3.4, body:0x8c8c8c, speed:.46, phase:1.1, amp:.95 }, dyn, dynSolids);
  addLoopHazard(quarryPath, quarryTerrain, .8875, { kind:'cargo', w:3.2, h:1.6, d:2.4, body:0x8a7a5a, speed:.48, phase:3.0, travel:4.2 }, dyn, dynSolids);
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* ---------- ПОРТ ---------- */
function buildPortContainers(pts){
  const keys = ['port_container_a', 'port_container_b', 'port_container_c'];
  const tints = [0xb43a2f, 0x266a9f, 0x2e7d5b];
  const buckets = keys.map(() => []);
  const n = 0;
  let total = 0;
  for(let i = 0; i < 96 && total < 240; i++){
    const t = (i + 0.31)/96;
    const p = portPath(t), tg = portTangent(t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z*side, nz = -tg.x*side;
    const off = 8.5 + rnd()*4.2;
    const x = p.x + nx*off + tg.x*(rnd() - 0.5)*3;
    const z = p.z + nz*off + tg.z*(rnd() - 0.5)*3;
    if(Math.hypot(x, z) > LOOP_PATH_R - 16) continue;
    if(distToRoad(pts, x, z) < 8) continue;
    const along = (i % 3 === 0);
    const cw = along ? 6.1 : 2.6;
    const cd = along ? 2.6 : 6.1;
    const stack = 1 + ((i*5) % 3);
    for(let s = 0; s < stack && total < 240; s++){
      const cy = 1.42 + s*2.62;
      const vi = (i + s) % 3;
      buckets[vi].push({ x, y:0.145 + s*2.62, z, sx:6.1/6.0, sy:1, sz:2.6/2.4, yaw: along ? 0 : Math.PI/2 });
      addSolid(x, cy, z, cw + 0.1, 2.55, cd + 0.1);
      total++;
    }
  }
  buckets.forEach((items, vi) => {
    if(!items.length) return;
    addLevelInstancedAsset(keys[vi], items, (g)=>{
      const mat = new THREE.MeshStandardMaterial({ color:tints[vi], roughness:.72, metalness:.18 });
      const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(6.0, 2.55, 2.4), mat, items.length);
      inst.castShadow = true; inst.receiveShadow = true;
      const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
      items.forEach((it, i)=>{
        q.setFromAxisAngle(Y_AXIS, it.yaw); sc.set(it.sx, it.sy, it.sz);
        tr.set(it.x, it.y + 1.275, it.z); m.compose(tr, q, sc); inst.setMatrixAt(i, m);
      });
      inst.instanceMatrix.needsUpdate = true; g.add(inst);
    });
  });
}

function buildPortWarehouses(pts){
  const items = [];
  for(let i = 0; i < 8; i++){
    const t = (i + 0.42)/8;
    const p = portPath(t), tg = portTangent(t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z*side, nz = -tg.x*side;
    const off = 15.2;
    const x = p.x + nx*off, z = p.z + nz*off;
    if(Math.hypot(x, z) > LOOP_PATH_R - 20) continue;
    if(distToRoad(pts, x, z) < 13) continue;
    const yaw = Math.atan2(tg.x, tg.z);
    items.push({ x, y:0.12, z, s:1, yaw });
    addSolid(x, 0.12 + 3.25, z, 12.6, 6.5, 12.6);
  }
  addLevelInstancedAsset('port_warehouse', items, (g)=>{
    const wallMat = new THREE.MeshStandardMaterial({ color:0x9aa0a8, roughness:.9 });
    const roofMat = new THREE.MeshStandardMaterial({ color:0x4d5560, roughness:.9 });
    const doorMat = new THREE.MeshStandardMaterial({ color:0x2f5570, roughness:.8 });
    for(const it of items){
      const body = new THREE.Mesh(new THREE.BoxGeometry(7, 6.5, 12), wallMat);
      body.position.set(it.x, it.y + 3.25, it.z); body.rotation.y = it.yaw; body.castShadow = true; body.receiveShadow = true; g.add(body);
      const roof = new THREE.Mesh(new THREE.BoxGeometry(7.6, 0.5, 12.6), roofMat);
      roof.position.set(it.x, it.y + 6.75, it.z); roof.rotation.y = it.yaw; roof.castShadow = true; g.add(roof);
      const door = new THREE.Mesh(new THREE.BoxGeometry(4.2, 4.4, 0.2), doorMat);
      door.position.set(it.x + Math.sin(it.yaw) * 6.1, it.y + 2.2, it.z + Math.cos(it.yaw) * 6.1); door.rotation.y = it.yaw; door.position.y += 0.12; g.add(door);
    }
  });
}

function buildPortCrane(x, z, yaw, orangeMat, darkMat){
  const legs = [];
  for(const lx of [-3.2, 3.2]) for(const lz of [0, 11]) legs.push({ lx, lz });
  addLevelAsset('port_crane', { position:[x, 0.12, z], yaw }, (g)=>{
    const legGeo = new THREE.BoxGeometry(0.8, 18, 0.8);
    for(const l of legs){
      const leg = new THREE.Mesh(legGeo, orangeMat);
      leg.position.set(l.lx, 9, l.lz); leg.castShadow = true; g.add(leg);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.2, 12.6), orangeMat);
    beam.position.set(0, 18, 5.5); beam.castShadow = true; g.add(beam);
    const jib = new THREE.Mesh(new THREE.BoxGeometry(1.3, 1.0, 15), orangeMat);
    jib.position.set(0, 18, 18); jib.castShadow = true; g.add(jib);
    const cabin = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.0, 2.2), darkMat);
    cabin.position.set(2.2, 16.4, 7); cabin.castShadow = true; g.add(cabin);
  });
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  for(const l of legs){
    const wx = x + l.lx*cs + l.lz*sn;
    const wz = z - l.lx*sn + l.lz*cs;
    addSolid(wx, 9.12, wz, 1.3, 18, 1.3);
  }
}

function buildPortCranes(pts){
  const orangeMat = new THREE.MeshStandardMaterial({ color:0xd1662f, roughness:.65, metalness:.25 });
  const darkMat = new THREE.MeshStandardMaterial({ color:0x2b313c, roughness:.8, metalness:.3 });
  for(let i = 0; i < 4; i++){
    const t = (i + 0.56)/4;
    const p = portPath(t), tg = portTangent(t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z*side, nz = -tg.x*side;
    const x = p.x + nx*8.5, z = p.z + nz*8.5;
    if(Math.hypot(x, z) > LOOP_PATH_R - 12) continue;
    if(distToRoad(pts, x, z) < 8) continue;
    buildPortCrane(x, z, Math.atan2(nx, nz), orangeMat, darkMat);
  }
}

function makePortShip(x, z, yaw, hullMat, deckMat){
  addLevelAsset('port_ship', { position:[x, 0, z], yaw }, (g)=>{
    const hull = new THREE.Mesh(new THREE.BoxGeometry(8, 3.2, 30), hullMat);
    hull.position.y = 1.0; hull.castShadow = true; g.add(hull);
    const bridge = new THREE.Mesh(new THREE.BoxGeometry(5.5, 5.0, 5.0), deckMat);
    bridge.position.set(0, 5.2, -10); bridge.castShadow = true; g.add(bridge);
  });
}

function buildPortPiers(){
  const quayMat = new THREE.MeshStandardMaterial({ color:0x7b828a, roughness:.95 });
  const bollardMat = new THREE.MeshStandardMaterial({ color:0x2b313c, roughness:.7 });
  for(let i = 0; i < 6; i++){
    const t = (i + 0.5)/6;
    const p = portPath(t), tg = portTangent(t);
    const nx = tg.z, nz = -tg.x;
    const gx = p.x + nx*18, gz = p.z + nz*18;
    if(Math.hypot(gx, gz) > LOOP_PATH_R - 14) continue;
    const yaw = Math.atan2(nx, nz);
    const g = new THREE.Group();
    const pier = new THREE.Mesh(new THREE.BoxGeometry(9, 0.7, 16), quayMat);
    pier.position.set(0, 0.35, 8); pier.receiveShadow = true; g.add(pier);
    for(const sx of [-3.2, 0, 3.2]){
      const bollard = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.45, 1.0, 8), bollardMat);
      bollard.position.set(sx, 0.55, 13); g.add(bollard);
    }
    g.position.set(gx, 0, gz); g.rotation.y = yaw;
    levelRoot.add(g);
    const sx = gx + nx*14, sz = gz + nz*14;
    if(Math.hypot(sx, sz) < LOOP_PATH_R - 8){
      makePortShip(sx, sz, Math.atan2(tg.x, tg.z), new THREE.MeshStandardMaterial({ color:0x34495e, roughness:.8 }), new THREE.MeshStandardMaterial({ color:0x8b939c, roughness:.9 }));
    }
  }
}

function buildPort(){
  seed = 880044;
  forestTrees = []; forestGrid = new Map();
  const pts = trackLoopPoints(portPath, 240);

  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(1200, 1200),
    new THREE.MeshStandardMaterial({ map:makeWaterTexture(), color:0x9fd0e0, roughness:.45, metalness:.15 })
  );
  water.material.map.repeat.set(46, 46);
  water.rotation.x = -Math.PI/2; water.position.y = 0.02;
  water.receiveShadow = true; levelRoot.add(water);

  buildLoopRoad(portPath, 20, 0.10, 0x8d949c, null, 0);
  buildLoopRoad(portPath, 4.2, 0.16, 0xffffff, makeCityRoadTexture(), 0.35);
  buildPortContainers(pts);
  buildPortWarehouses(pts);
  buildPortCranes(pts);
  buildPortPiers();
  buildLoopStartArch(portPath, null, 0x2b313c);

  /* Фоновое движение: контейнеровозы, дроны, чайки и корабли на рейде. */
  const dyn = [], dynSolids = [];
  addCarTraffic(portPath, { count:4, y:.05, lane:4.5, side:1, speed:.016, vehicle:'boxTruck', colors:[0xd9a62e, 0x3b9dff, 0xd94a4a, 0xe8eef7] }, dyn);
  addCarTraffic(portPath, { count:2, y:.05, lane:4.5, side:-1, speed:.018, vehicle:'van', colors:[0xe8eef7, 0x2f6fb0] }, dyn);
  addAmbientDrone(portPath, { offset:-9, height:18, speed:.013, phase:.28, body:0xd6e0ea, led:0x00d4ff }, dyn);
  addAmbientDrone(portPath, { offset:10, height:32, speed:.011, phase:.68, body:0xcfd8e2, led:0xffb03a }, dyn);
  addBirdFlock(portPath, { count:8, height:15, spread:6, speed:.022, color:0xd8dee4 }, dyn);
  addShip(-150, -215, { len:26, wid:7, range:150, speed:.012, phase:.3 }, dyn);
  addShip(175, -190, { len:18, wid:6, range:120, speed:.009, phase:2.1, yaw:Math.PI }, dyn);
  /* Подвижные препятствия на траектории. */
  addLoopHazard(portPath, null, .1375, { kind:'cargo', w:3.2, h:2.0, d:2.2, body:0x3b9dff, speed:.5, phase:.3, travel:4.4 }, dyn, dynSolids);
  addLoopHazard(portPath, null, .2875, { kind:'train', len:8, h:2.6, d:2.6, body:0x5a3328, win:0xffb03a, cycle:7.5, duty:.3, phase:1.4 }, dyn, dynSolids);
  addLoopHazard(portPath, null, .4375, { kind:'hook', len:3.4, body:0xd9a62e, speed:.5, phase:2.3, amp:.95 }, dyn, dynSolids);
  addLoopHazard(portPath, null, .5875, { kind:'shutter', w:7.6, h:2.8, d:1.0, body:0x4a5560, cycle:5.2, phase:.8 }, dyn, dynSolids);
  addLoopHazard(portPath, null, .7375, { kind:'cargo', w:3.4, h:2.2, d:2.6, body:0xa83a3a, speed:.5, phase:3.2, travel:4.4 }, dyn, dynSolids);
  addLoopHazard(portPath, null, .8875, { kind:'drone', speed:.8, phase:.6, body:0xcfd8e2, led:0xffb03a, travel:5.0, bob:true }, dyn, dynSolids);
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* ---------- ЗИМНИЙ ПЕРЕВАЛ ---------- */
const ALPINE_CHALET_BASE = { w:9.0, d:8.0, h:9.9 };
function buildAlpineChalets(pts){
  const items = [];
  const rects = [];
  const n = 34;
  for(let i = 0; i < n; i++){
    const t = (i + 0.37)/n;
    const p = alpinePath(t), tg = alpineTangent(t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z*side, nz = -tg.x*side;
    const off = 16 + rnd()*9;
    const x = p.x + nx*off + tg.x*(rnd() - 0.5)*5;
    const z = p.z + nz*off + tg.z*(rnd() - 0.5)*5;
    const w = 6.5 + rnd()*3.5, d = 5.5 + rnd()*3.0, h = 3.0 + rnd()*1.4;
    if(Math.hypot(x, z) > LOOP_PATH_R - 14) continue;
    if(distToRoad(pts, x, z) < Math.hypot(w, d)*0.5 + 11) continue;
    if(rects.some(o => Math.hypot(x - o.x, z - o.z) < o.r + Math.hypot(w, d)*0.5 + 2)) continue;
    const roofH = 2.4 + rnd()*1.2;
    const y = alpineTerrain(x, z);
    const B = ALPINE_CHALET_BASE;
    const sy = Math.max(0.82, Math.min(1.16, (h + roofH) / B.h));
    const hReal = B.h * sy;
    const yaw = Math.atan2(-nx, -nz) + (rnd() - 0.5) * 0.1;
    items.push({ x, y, z, sx:w / B.w, sy, sz:d / B.d, yaw });
    addSolid(x, y + hReal/2, z, w + 0.4, hReal, d + 0.4, yaw);
    rects.push({ x, z, r:Math.hypot(w, d)*0.5 + 3 });
  }
  addLevelInstancedAsset('alpine_chalet', items, (g)=>{
    const wallMat = new THREE.MeshStandardMaterial({ color:0xa97a4d, roughness:.95 });
    const roofMat = new THREE.MeshStandardMaterial({ color:0x3f3a36, roughness:1 });
    for(const it of items){
      const body = new THREE.Mesh(new THREE.BoxGeometry(6.4 * it.sx, 5.4 * it.sy, 5.6 * it.sz), wallMat);
      body.position.set(it.x, it.y + 3.1 * it.sy, it.z); body.rotation.y = it.yaw; body.castShadow = true; g.add(body);
      const roof = new THREE.Mesh(makeGableRoofGeo(7.4 * it.sx, 6.6 * it.sz, 3.0 * it.sy), roofMat);
      roof.position.set(it.x, it.y + 5.8 * it.sy, it.z); roof.rotation.y = it.yaw; roof.castShadow = true; g.add(roof);
    }
  });
  return rects;
}

function buildAlpineCableCar(terrainFn){
  const A = { x:-64, z:28 }, B = { x:66, z:-24 };
  const yA = terrainFn(A.x, A.z), yB = terrainFn(B.x, B.z);
  const towerH = 19;
  const topA = yA + towerH, topB = yB + towerH;
  const steel = new THREE.MeshStandardMaterial({ color:0x4b5560, roughness:.6, metalness:.4 });
  const cabinMat = new THREE.MeshStandardMaterial({ color:0xd8e2e9, roughness:.7, metalness:.2 });
  for(const P of [{ ...A, y:yA }, { ...B, y:yB }]){
    addLevelAsset('alpine_cable_tower', { position:[P.x, P.y, P.z] }, (g)=>{
      const tower = new THREE.Mesh(new THREE.BoxGeometry(2.4, towerH, 2.4), steel);
      tower.position.set(0, towerH/2, 0); tower.castShadow = true; g.add(tower);
      const cross = new THREE.Mesh(new THREE.BoxGeometry(7, 0.6, 0.6), steel);
      cross.position.set(0, towerH, 0); cross.castShadow = true; g.add(cross);
    });
    addSolid(P.x, P.y + towerH/2, P.z, 3.2, towerH, 3.2);
    const sy = terrainFn(P.x, P.z + 8);
    addLevelAsset('alpine_cable_station', { position:[P.x, sy, P.z + 8] }, (g)=>{
      const station = new THREE.Mesh(new THREE.BoxGeometry(9, 5, 11), new THREE.MeshStandardMaterial({ color:0x6d4f36, roughness:.95 }));
      station.position.set(0, 2.5, 0); station.castShadow = true; g.add(station);
    });
    addSolid(P.x, sy + 2.5, P.z + 8, 9, 5, 11);
  }
  for(let i = 0; i < 2; i++){
    const off = i ? 1.4 : -1.4;
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(A.x + off, topA, A.z),
        new THREE.Vector3(B.x + off, topB, B.z),
      ]),
      new THREE.LineBasicMaterial({ color:0x22262c })
    );
    levelRoot.add(line);
    for(let k = 1; k <= 3; k++){
      const u = k/4;
      const cx = A.x + (B.x - A.x)*u;
      const cz = A.z + (B.z - A.z)*u;
      const cy = topA + (topB - topA)*u - 2.6;
      addLevelAsset('alpine_cable_cabin', { position:[cx + off, cy, cz] }, (g)=>{
        const cabin = new THREE.Mesh(new THREE.BoxGeometry(2.0, 2.4, 2.0), cabinMat);
        cabin.castShadow = true; g.add(cabin);
      });
      const hanger = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(cx + off, cy + 1.2, cz),
          new THREE.Vector3(cx + off, cy + 3.8, cz),
        ]),
        new THREE.LineBasicMaterial({ color:0x22262c })
      );
      levelRoot.add(hanger);
    }
  }
}

function buildAlpine(){
  seed = 990099;
  forestTrees = []; forestGrid = new Map();
  const pts = trackLoopPoints(alpinePath, 240);
  buildTrackBackdrop(0xe4ecf2, 0.15);
  const tex = makeTerrainTexture('#e4ecf2', 'rgba(120,145,165,.10)', 'rgba(255,255,255,.45)', false);
  tex.repeat.set(20, 20);
  buildTrackTerrainMesh(alpineTerrain, ALPINE_R, 0xe4ecf2, 128, tex);
  buildLoopRoad(alpinePath, 4.0, 0.12, 0xffffff, makeSnowRoadTexture(), 0.42, alpineTerrain);
  const chalets = buildAlpineChalets(pts);
  const cableSpots = [{ x:-64, z:28, r:15 }, { x:66, z:-24, r:15 }];
  const blocked = (x, z) => {
    for(const r of chalets){
      const dx = x - r.x, dz = z - r.z;
      if(dx*dx + dz*dz < r.r*r.r) return true;
    }
    for(const r of cableSpots){
      const dx = x - r.x, dz = z - r.z;
      if(dx*dx + dz*dz < r.r*r.r) return true;
    }
    return false;
  };
  buildScatterTrees(pts, 640, {
    yFn:alpineTerrain, rMin:24, rMax:ALPINE_R - 30, roadClear:10.5, blocked,
    leafA:0x2d5a3a, leafB:0x24492f, trunkColor:0x4a3826,
    leafR:1.4, leafH:2.4, snow:true,
  });
  buildAlpineCableCar(alpineTerrain);
  buildLoopStartArch(alpinePath, alpineTerrain, 0x4a3a2a);

  /* Фоновое движение: ратраки по снегу, дроны, орлы и ветроуказатели. */
  const dyn = [], dynSolids = [];
  addCarTraffic(alpinePath, { count:4, y:.12, lane:1.8, speed:.01, yFn:alpineTerrain, vehicle:'snowcat', colors:[0xe8eef7, 0x9aa6b2, 0xd9a62e] }, dyn);
  addAmbientDrone(alpinePath, { offset:-8, height:20, speed:.013, phase:.22, body:0xd6e0ea, led:0x00d4ff, terrain:alpineTerrain }, dyn);
  addAmbientDrone(alpinePath, { offset:9, height:32, speed:.011, phase:.58, body:0xcfd8e2, led:0xff3b30, terrain:alpineTerrain }, dyn);
  addBirdFlock(alpinePath, { count:6, height:24, spread:6, speed:.017, terrain:alpineTerrain, color:0x3a3f44 }, dyn);
  for(const [wu, wside, wp] of [[.30, 8, .5], [.68, -9, 2.4]]){
    const wpp = alpinePath(wu), wtg = loopTangent(alpinePath, wu);
    const wx = wpp.x + wtg.z*wside, wz = wpp.z - wtg.x*wside;
    addWindsock(wx, alpineTerrain(wx, wz), wz, { yaw:.4, phase:wp }, dyn);
  }
  /* Подвижные препятствия на траектории. */
  addLoopHazard(alpinePath, alpineTerrain, .1375, { kind:'log', len:7, body:0x8a6a4a, speed:.4, phase:.3, travel:4.2 }, dyn, dynSolids);
  addLoopHazard(alpinePath, alpineTerrain, .2875, { kind:'rock', r:1.4, body:0xdfe8ef, motion:'drop', cycle:5.4, phase:1.5 }, dyn, dynSolids);
  addLoopHazard(alpinePath, alpineTerrain, .4375, { kind:'shutter', w:7.6, h:2.8, d:1.0, body:0x8a6a4a, cycle:5.2, phase:.9 }, dyn, dynSolids);
  addLoopHazard(alpinePath, alpineTerrain, .5875, { kind:'drone', speed:.7, phase:.4, body:0xd6e0ea, led:0x00d4ff, travel:4.8, bob:true }, dyn, dynSolids);
  addLoopHazard(alpinePath, alpineTerrain, .7375, { kind:'hook', len:3.4, body:0x8a5a2b, speed:.45, phase:2.1, amp:.95 }, dyn, dynSolids);
  addLoopHazard(alpinePath, alpineTerrain, .8875, { kind:'cargo', w:3.2, h:1.4, d:2.2, body:0xc9d6e0, speed:.45, phase:3.0, travel:4.2 }, dyn, dynSolids);
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* ============================================================
   КОМПАКТНЫЕ МНОГОУРОВНЕВЫЕ ТРАССЫ
   Метро-депо, небесный порт и кибер-завод. Общие помощники ниже
   используют InstancedMesh и не создают тяжёлых коллайдеров на пути.
   ============================================================ */
/* Четырёхлепестковая роза: четыре петли, четыре прохода через центр.
   Модификатор cos(2a) сохраняет точное самопересечение в (cx,cz). */
function rose4Path(cx, cz, R, rot, wx, wz, t){
  const a = t * Math.PI * 2;
  const petal = Math.cos(2*a);
  const x0 = petal * (R * Math.cos(a) + wx * Math.cos(3*a));
  const z0 = petal * (R * Math.sin(a) + wz * Math.sin(3*a));
  const cr = Math.cos(rot), sr = Math.sin(rot);
  return { x: cx + x0*cr - z0*sr, z: cz + x0*sr + z0*cr };
}
/* Трёхлепестковая кривая с тремя самопересечениями и свободным центром:
   внутри остаётся место для печи и ёмкостей завода. */
function trefoilPath(cx, cz, R, rot, t){
  const a = t * Math.PI * 2;
  const x0 = R * (Math.sin(a) + 2 * Math.sin(2*a));
  const z0 = R * (Math.cos(a) - 2 * Math.cos(2*a));
  const cr = Math.cos(rot), sr = Math.sin(rot);
  return { x: cx + x0*cr - z0*sr, z: cz + x0*sr + z0*cr };
}
/* Спортивные трассы FPV: замкнутая 3D-кривая Catmull-Rom с двумя ярусами,
   разворотом, спиралью и кубом. Контрольные точки задаются как [x,z,y]. */
function sportHelix(cx, cz, r, a0deg, turns, y0, y1, steps){
  const out = [];
  for(let i = 0; i <= steps; i++){
    const a = (a0deg + turns * 360 * i / steps) * Math.PI / 180;
    out.push([cx + Math.cos(a) * r, cz + Math.sin(a) * r, y0 + (y1 - y0) * i / steps]);
  }
  return out;
}
function makeSportPath(points, tension){
  const clean = [];
  for(const p of points){
    const q = clean[clean.length - 1];
    if(!q || Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > .05) clean.push(p);
  }
  if(clean.length > 1){
    const a = clean[0], b = clean[clean.length - 1];
    if(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < .05) clean.pop();
  }
  const vecs = clean.map(p => new THREE.Vector3(p[0], p[2], p[1]));
  const curve = new THREE.CatmullRomCurve3(vecs, true, 'catmullrom', tension != null ? tension : .35);
  curve.arcLengthDivisions = 3000;
  curve.updateArcLengths();
  const point = (t)=>{
    const p = curve.getPointAt(((t % 1) + 1) % 1);
    return { x:p.x, y:p.y, z:p.z };
  };
  const path = (t)=>{ const p = point(t); return { x:p.x, z:p.z }; };
  const tangent = (t)=>{
    const e = .001, a = point(t - e), b = point(t + e);
    const dx = b.x - a.x, dz = b.z - a.z, L = Math.hypot(dx, dz) || 1;
    return { x:dx / L, z:dz / L };
  };
  let length = 0, prev = point(0);
  for(let i = 1; i <= 1200; i++){
    const p = point(i / 1200);
    length += Math.hypot(p.x - prev.x, p.y - prev.y, p.z - prev.z);
    prev = p;
  }
  return { curve, point, path, tangent, height:(t)=>point(t).y, length };
}

const CITY17_SPORT_POINTS = (()=>{
  let A = [
    [0,80,7], [50,84,7], [95,68,7], [120,50,7],
    [140,65,7], [158,50,7], [140,32,7], [115,40,7],
    [90,25,8], [50,12,8], [0,8,8], [-50,12,8],
    [-85,30,8], [-100,45,8],
  ];
  A = A.concat(sportHelix(-100, 55, 14, -90, 1.5, 8, 27, 16));
  A = A.concat([
    [-65,75,27], [-25,70,27], [10,55,27], [0,40,27],
    [-15,25,27], [-30,5,27], [-25,-20,27], [0,-35,27],
    [30,-25,27], [45,0,27], [40,25,27], [55,45,27],
    [70,40,27], [84,20,27], [84,6,27],
  ]);
  A = A.concat(sportHelix(100, 0, 16, 180, -1.5, 27, 7, 16));
  A = A.concat([
    [120,20,7], [135,40,7], [120,65,7], [90,80,7], [50,86,7], [0,80,7],
  ]);
  const i = A.findIndex(p => p[0] === 0 && p[1] === 8 && p[2] === 8);
  return A.slice(i).concat(A.slice(0, i));
})();

const RAVENHOLM_SPORT_POINTS = (()=>{
  let A = [
    [0,96,6], [55,93,6], [95,78,6], [120,55,6],
    [145,65,6], [162,45,6], [145,25,6], [120,30,6],
    [105,5,6], [70,-30,6], [20,-48,6], [0,-48,6],
    [-40,-45,6], [-85,-20,6], [-105,10,6], [-105,45,6],
  ];
  A = A.concat(sportHelix(-105, 60, 15, -90, 1.5, 6, 26, 16));
  A = A.concat([
    [-75,85,26], [-35,92,26], [5,88,26], [35,70,26],
    [55,45,26], [50,15,26], [30,-10,26], [0,-25,26],
    [-35,-20,26], [-60,0,26], [-65,30,26], [-50,60,26],
    [-25,78,26], [20,80,26], [55,70,26], [75,50,26], [80,35,26],
  ]);
  A = A.concat(sportHelix(80, 20, 15, 90, -1.5, 26, 6, 16));
  A = A.concat([
    [95,20,6], [125,30,6], [140,55,6], [125,80,6], [90,95,6], [45,98,6], [0,96,6],
  ]);
  const i = A.findIndex(p => p[0] === 0 && p[1] === -48 && p[2] === 6);
  return A.slice(i).concat(A.slice(0, i));
})();

const CITY17_SPORT = makeSportPath(CITY17_SPORT_POINTS, .35);
const RAVENHOLM_SPORT = makeSportPath(RAVENHOLM_SPORT_POINTS, .35);

function metroPath(t){ return rose4Path(-18, 22, 128, 0.12, 16.6, 11.5, t); }
function skyportPath(t){ return rose4Path(12, 14, 120, -0.10, 14.4, 11.4, t); }
function foundryPath(t){ return trefoilPath(-18, 30, 58, 0.10, t); }
function city17Path(t){ return CITY17_SPORT.path(t); }
function ravenholmPath(t){ return RAVENHOLM_SPORT.path(t); }
function city17Height(t){ return CITY17_SPORT.height(t); }
function ravenholmHeight(t){ return RAVENHOLM_SPORT.height(t); }
function metroTangent(t){ return loopTangent(metroPath, t); }
function skyportTangent(t){ return loopTangent(skyportPath, t); }
function foundryTangent(t){ return loopTangent(foundryPath, t); }
function city17Tangent(t){ return CITY17_SPORT.tangent(t); }
function ravenholmTangent(t){ return RAVENHOLM_SPORT.tangent(t); }

function compactHeightsFromAnchors(anchors){
  const out = [];
  for(let i = 0; i < 40; i++){
    const u = i / 40;
    let a = anchors[0], b = anchors[anchors.length - 1];
    for(let k = 0; k < anchors.length - 1; k++){
      if(u >= anchors[k][0] && u <= anchors[k+1][0]){ a = anchors[k]; b = anchors[k+1]; break; }
    }
    const span = (b[0] - a[0]) || 1;
    out.push(a[1] + (b[1] - a[1]) * (u - a[0]) / span);
  }
  return out;
}
function compactRoseHeights40(cross){
  return compactHeightsFromAnchors([
    [0, 4], [5/40, cross[0]], [15/40, cross[1]],
    [25/40, cross[2]], [35/40, cross[3]], [1, 4],
  ]);
}
function compactTrefoilHeights40(){
  return compactHeightsFromAnchors([
    [0, 4], [0.042, 6], [0.29, 14], [0.375, 20],
    [0.623, 26], [0.708, 32], [0.957, 10], [1, 4],
  ]);
}
/* Высоты спортивных трасс берутся прямо из 3D-кривой. */



function sportStart(sport){
  const t = -1 / 80, p = sport.point(t), tg = sport.tangent(t);
  return { x:p.x, y:GROUND_REST + p.y, z:p.z, yaw:Math.atan2(tg.x, tg.z) };
}
function buildSportGates(sport, n, palette){
  const gates = [];
  for(let i = 0; i < n; i++){
    const t = i / n, p = sport.point(t), tg = sport.tangent(t);
    const colors = p.y > 16 ? palette.upper : palette.lower;
    gates.push({
      type:'ring', pos:[p.x, GROUND_REST + p.y, p.z], r:2.9,
      faceYaw:Math.atan2(tg.x, tg.z),
      baseColor:colors[i % colors.length],
    });
  }
  return gates;
}

/* План ворот Сити-17: спортивные элементы сгруппированы по типам.
   22 «элементных» ворот + 18 обычных = 40. */
const CITY17_GATE_PLAN = [
  { t:.000, tag:'regular' }, { t:.015, tag:'regular' }, { t:.030, tag:'regular' },
  { t:.050, tag:'regular' }, { t:.062, tag:'regular' },
  { t:.070, tag:'right' },   { t:.076, tag:'uturn' },   { t:.083, tag:'uturn' },
  { t:.093, tag:'right' },   { t:.099, tag:'vert' },    { t:.110, tag:'vspiral' },
  { t:.130, tag:'vspiral' }, { t:.150, tag:'vspiral' }, { t:.163, tag:'vert' },
  { t:.177, tag:'uturn' },   { t:.183, tag:'uturn' },
  { t:.200, tag:'regular' }, { t:.225, tag:'regular' },
  { t:.256, tag:'right' },   { t:.269, tag:'right' },
  { t:.300, tag:'regular' }, { t:.340, tag:'regular' }, { t:.380, tag:'regular' },
  { t:.420, tag:'regular' }, { t:.455, tag:'regular' },
  { t:.481, tag:'vert' },    { t:.492, tag:'vert' },    { t:.505, tag:'hspiral' },
  { t:.535, tag:'hspiral' }, { t:.554, tag:'vert' },    { t:.566, tag:'vert' },
  { t:.580, tag:'hspiral' },
  { t:.620, tag:'regular' }, { t:.670, tag:'regular' }, { t:.720, tag:'regular' },
  { t:.780, tag:'regular' }, { t:.837, tag:'uturn' },   { t:.892, tag:'uturn' },
  { t:.920, tag:'regular' }, { t:.960, tag:'regular' },
];
/* Группы для видимых сдвоенных/тройных рам: общая балка/стойки. */
const CITY17_GATE_GROUPS = [
  { kind:'uturn', ts:[.076, .083] },
  { kind:'uturn', ts:[.177, .183] },
  { kind:'uturn', ts:[.837, .892] },
  { kind:'vert',  ts:[.481, .554], beams:false },
  { kind:'vert',  ts:[.492, .566], beams:false },
  { kind:'vert',  ts:[.099, .163] },
  { kind:'right', ts:[.070, .093] },
  { kind:'right', ts:[.256, .269] },
  { kind:'hspiral', ts:[.505, .535, .580], beams:false },
  { kind:'vspiral', ts:[.110, .130, .150] },
];
const CITY17_GATE_COLORS = {
  regularLow:0x9fe8ff, regularHigh:0xffb03a,
  uturn:0xff5a3c, vert:0x63d4ff, hspiral:0xffd23f,
  vspiral:0xb57bff, right:0x39d353,
};
function buildCity17Gates(){
  return CITY17_GATE_PLAN.map(item => {
    const p = CITY17_SPORT.point(item.t), tg = CITY17_SPORT.tangent(item.t);
    const color = item.tag === 'regular'
      ? (p.y > 16 ? CITY17_GATE_COLORS.regularHigh : CITY17_GATE_COLORS.regularLow)
      : CITY17_GATE_COLORS[item.tag];
    return {
      type:'ring', pos:[p.x, GROUND_REST + p.y, p.z], r:2.9,
      faceYaw:Math.atan2(tg.x, tg.z), baseColor:color,
    };
  });
}
/* Видимые сдвоенные/тройные рамы: общая верхняя балка, боковые стойки
   или угловая связка. Это не коллайдеры — только каркас элемента. */
function addCity17GateRig(){
  const kindMat = {
    uturn:CITY17_GATE_COLORS.uturn, vert:CITY17_GATE_COLORS.vert,
    right:CITY17_GATE_COLORS.right, hspiral:CITY17_GATE_COLORS.hspiral,
    vspiral:CITY17_GATE_COLORS.vspiral,
  };
  const mats = {};
  for(const k in kindMat) mats[k] = new THREE.MeshBasicMaterial({ color:kindMat[k] });
  const beam = (a, b, mat, radius)=>{
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    if(len < .05) return;
    const m = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, len, 6), mat);
    m.position.copy(a).add(b).multiplyScalar(.5);
    m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    levelRoot.add(m);
  };
  const top = (t)=>{
    const p = CITY17_SPORT.point(t);
    return new THREE.Vector3(p.x, GROUND_REST + p.y + 2.9, p.z);
  };
  const side = (t, sd)=>{
    const p = CITY17_SPORT.point(t), tg = CITY17_SPORT.tangent(t);
    return new THREE.Vector3(
      p.x + tg.z * sd * 2.9,
      GROUND_REST + p.y,
      p.z - tg.x * sd * 2.9
    );
  };
  for(const g of CITY17_GATE_GROUPS){
    if(g.beams === false) continue;
    const mat = mats[g.kind];
    if(!mat) continue;
    if(g.kind === 'uturn'){
      beam(top(g.ts[0]), top(g.ts[1]), mat, .17);
    } else if(g.kind === 'vert'){
      for(const sd of [-1, 1]) beam(side(g.ts[0], sd), side(g.ts[1], sd), mat, .16);
    } else if(g.kind === 'right'){
      const corner = top((g.ts[0] + g.ts[1]) / 2);
      beam(top(g.ts[0]), corner, mat, .17);
      beam(corner, top(g.ts[1]), mat, .17);
    } else {
      for(let i = 0; i < g.ts.length - 1; i++){
        beam(top(g.ts[i]), top(g.ts[i + 1]), mat, .14);
      }
      /* Жёлтый треугольник у 28–30 ворот не замыкаем. */
      if(g.kind !== 'hspiral'){
        beam(top(g.ts[g.ts.length - 1]), top(g.ts[0]), mat, .11);
      }
    }
  }
}

function buildCompactGates(pathFn, heights, colors){
  return heights.map((h, i) => {
    const t = i / heights.length;
    const p = pathFn(t), tg = loopTangent(pathFn, t);
    return {
      type:'ring', pos:[p.x, GROUND_REST + h, p.z], r:2.9,
      faceYaw: Math.atan2(tg.x, tg.z),
      baseColor: colors[i % colors.length],
    };
  });
}

function addSearchlightRig(x, z, y, color, radius, speed, phase, dyn){
  if(isMobile) return;
  const light = new THREE.SpotLight(color, 6, radius * 2.6, 0.4, 0.62, 1.1);
  light.castShadow = false;
  light.position.set(x, y, z);
  light.target.position.set(x, 0, z);
  levelRoot.add(light);
  levelRoot.add(light.target);
  dyn.push((t)=>{
    const a = t * speed + phase;
    light.position.set(x + Math.cos(a)*radius, y, z + Math.sin(a)*radius);
    light.target.position.set(x + Math.cos(a + 0.8)*radius*0.3, 0, z + Math.sin(a + 0.8)*radius*0.3);
    light.target.updateMatrixWorld();
  });
}

/* ============================================================
   Транспорт: общий low-poly конструктор машин.
   ============================================================ */
function getVehicleAssets(){
  if(vehicleAssets) return vehicleAssets;
  const A = {
    geo: {
      box: new THREE.BoxGeometry(1, 1, 1),
      wheel: new THREE.CylinderGeometry(1, 1, 1, 10),
    },
    mat: {
      tire: new THREE.MeshStandardMaterial({ color:0x14181c, roughness:.95 }),
      rim: new THREE.MeshStandardMaterial({ color:0x9aa4ae, roughness:.35, metalness:.65 }),
      glass: new THREE.MeshStandardMaterial({
        color:0x1d2b37, roughness:.18, metalness:.4,
        emissive:0x0a141c, emissiveIntensity:.3,
      }),
      dark: new THREE.MeshStandardMaterial({ color:0x2b333c, roughness:.8, metalness:.25 }),
      chrome: new THREE.MeshStandardMaterial({ color:0xadb8c2, roughness:.35, metalness:.7 }),
      head: new THREE.MeshBasicMaterial({ color:0xfff0b8 }),
      tail: new THREE.MeshBasicMaterial({ color:0xff3328 }),
    },
    bodyCache: new Map(),
  };
  A.geo.wheelX = new THREE.CylinderGeometry(1, 1, 1, 10);
  A.geo.wheelX.rotateZ(Math.PI / 2);
  A.body = (color)=>{
    const key = color | 0;
    if(!A.bodyCache.has(key)){
      A.bodyCache.set(key, new THREE.MeshStandardMaterial({ color:key, roughness:.55, metalness:.28 }));
    }
    return A.bodyCache.get(key);
  };
  vehicleAssets = A;
  return A;
}

/* Машина строится «вперёд по +Z», колёса стоят на y=0.
   Возвращает { grp, wheels, dims } — wheels крутятся в анимации. */
function makeVehicle(type, opts){
  opts = opts || {};
  const types = ['car', 'van', 'pickup', 'boxTruck', 'dumpTruck', 'snowcat', 'cart'];
  if(!types.includes(type)) type = 'car';
  const A = getVehicleAssets();
  const grp = new THREE.Group();
  grp.userData.vehicle = type;
  const wheels = [];
  const body = A.body(opts.color != null ? opts.color : 0x8e9aa6);
  const accent = A.body(opts.accent != null ? opts.accent : (opts.color != null ? opts.color : 0x5a6673));
  const detail = opts.detail !== false;
  const shadow = !!opts.shadow;
  const box = (mat, w, h, d, x, y, z, rotX, rotY, rotZ)=>{
    const m = new THREE.Mesh(A.geo.box, mat);
    m.scale.set(w, h, d);
    m.position.set(x, y, z);
    if(rotX) m.rotation.x = rotX;
    if(rotY) m.rotation.y = rotY;
    if(rotZ) m.rotation.z = rotZ;
    m.castShadow = shadow; m.receiveShadow = shadow;
    grp.add(m);
    return m;
  };
  const wheel = (x, z, r, width)=>{
    const wg = new THREE.Group();
    wg.position.set(x, r, z);
    wg.rotation.z = Math.PI / 2;
    const spin = new THREE.Group();
    wg.add(spin);
    const tire = new THREE.Mesh(A.geo.wheel, A.mat.tire);
    tire.scale.set(r, width, r);
    tire.castShadow = shadow;
    spin.add(tire);
    if(detail){
      const rim = new THREE.Mesh(A.geo.wheel, A.mat.rim);
      rim.scale.set(r*.52, width*1.04, r*.52);
      spin.add(rim);
      const hub = new THREE.Mesh(A.geo.wheel, A.mat.dark);
      hub.scale.set(r*.24, width*1.06, r*.24);
      spin.add(hub);
    }
    grp.add(wg);
    wheels.push(spin);
  };
  const lights = (zFront, zBack, y, halfW)=>{
    for(const sx of [-1, 1]){
      box(A.mat.head, .28, .12, .05, sx*halfW, y, zFront);
      box(A.mat.tail, .26, .11, .05, sx*halfW, y, zBack);
    }
  };

  if(type === 'car'){
    const len = 4.1, wid = 1.78, hgt = 1.38;
    box(body, 1.72, .5, 3.8, 0, .72, 0);
    box(body, 1.46, .55, 1.75, 0, 1.2, -.2);
    box(A.mat.glass, 1.32, .38, .06, 0, 1.23, .7);
    box(A.mat.glass, 1.32, .34, .06, 0, 1.2, -1.08);
    box(A.mat.glass, .05, .32, 1.35, -.72, 1.2, -.2);
    box(A.mat.glass, .05, .32, 1.35, .72, 1.2, -.2);
    box(A.mat.dark, 1.8, .16, .3, 0, .48, 1.9);
    box(A.mat.dark, 1.8, .16, .3, 0, .48, -1.9);
    box(A.mat.chrome, 1.15, .14, .06, 0, .72, 1.92);
    lights(1.94, -1.94, .75, .58);
    for(const sx of [-1, 1]) for(const sz of [1.3, -1.3]) wheel(sx*.79, sz, .34, .22);
    if(detail){
      box(A.mat.dark, .14, .12, .3, -.94, 1.3, .75);
      box(A.mat.dark, .14, .12, .3, .94, 1.3, .75);
    }
    return { grp, wheels, dims:{ len, w:wid, h:hgt } };
  }
  if(type === 'van'){
    const len = 4.9, wid = 2.0, hgt = 2.15;
    box(body, 1.92, 1.55, 4.6, 0, 1.03, 0);
    box(body, 1.84, .55, 2.1, 0, 1.95, .9);
    box(A.mat.glass, 1.56, .46, .06, 0, 1.45, 2.32);
    box(A.mat.glass, .05, .38, 1.9, -.98, 1.42, -.55);
    box(A.mat.glass, .05, .38, 1.9, .98, 1.42, -.55);
    box(A.mat.dark, 1.9, .16, .28, 0, .5, 2.34);
    box(A.mat.dark, 1.9, .16, .28, 0, .5, -2.34);
    box(A.mat.dark, .06, .5, .06, 0, 1.35, -2.33);
    lights(2.36, -2.36, .82, .66);
    for(const sx of [-1, 1]) for(const sz of [1.55, -1.55]) wheel(sx*.9, sz, .38, .24);
    return { grp, wheels, dims:{ len, w:wid, h:hgt } };
  }
  if(type === 'pickup'){
    const len = 5.0, wid = 1.96, hgt = 1.82;
    box(body, 1.86, .55, 4.7, 0, .72, 0);
    box(body, 1.72, .62, 1.9, 0, 1.24, .75);
    box(A.mat.glass, 1.46, .44, .06, 0, 1.3, 1.68);
    box(A.mat.glass, .05, .36, 1.35, -.83, 1.28, .7);
    box(A.mat.glass, .05, .36, 1.35, .83, 1.28, .7);
    box(body, .14, .55, 2.0, -.88, .95, -1.05);
    box(body, .14, .55, 2.0, .88, .95, -1.05);
    box(body, 1.76, .14, .14, 0, .98, -2.05);
    box(A.mat.dark, 1.9, .16, .3, 0, .5, 2.32);
    box(A.mat.dark, 1.9, .16, .3, 0, .5, -2.32);
    lights(2.34, -2.34, .78, .7);
    for(const sx of [-1, 1]) for(const sz of [1.55, -1.5]) wheel(sx*.87, sz, .4, .25);
    return { grp, wheels, dims:{ len, w:wid, h:hgt } };
  }
  if(type === 'boxTruck'){
    const len = 6.2, wid = 2.25, hgt = 2.95;
    box(A.mat.dark, 1.8, .3, 5.6, 0, .48, 0);
    box(body, 2.1, 1.55, 1.95, 0, 1.38, 2.0);
    box(A.mat.glass, 1.8, .52, .06, 0, 1.66, 2.94);
    box(A.mat.glass, .05, .42, 1.15, -1.06, 1.52, 2.0);
    box(A.mat.glass, .05, .42, 1.15, 1.06, 1.52, 2.0);
    box(accent, 2.16, 2.15, 3.15, 0, 1.75, -1.0);
    box(A.mat.dark, 2.22, .08, .1, 0, .72, -2.58);
    box(A.mat.dark, 2.1, .16, .3, 0, .48, 3.05);
    box(A.mat.chrome, 1.5, .34, .06, 0, .86, 3.06);
    lights(3.08, -2.62, .82, .78);
    for(const sx of [-1, 1]){
      wheel(sx*.92, 2.05, .52, .3);
      wheel(sx*.92, -1.15, .52, .3);
      wheel(sx*.92, -2.3, .52, .3);
    }
    if(detail){
      for(const sx of [-1, 1]){
        for(let i = 0; i < 4; i++) box(A.mat.dark, .05, 1.9, .1, sx*1.09, 1.75, -1.9 + i*.62);
        box(A.mat.dark, .06, 1.9, .06, sx*1.09, 1.75, -1.0);
      }
      box(A.mat.dark, 1.8, .16, .08, 0, 1.85, -2.6);
      box(A.mat.chrome, .1, .1, 1.4, -1.12, 1.55, 2.0);
      box(A.mat.chrome, .1, .1, 1.4, 1.12, 1.55, 2.0);
    }
    return { grp, wheels, dims:{ len, w:wid, h:hgt } };
  }
  if(type === 'dumpTruck'){
    const len = 6.7, wid = 2.5, hgt = 3.05;
    box(A.mat.dark, 2.0, .35, 6.0, 0, .55, 0);
    box(body, 2.25, 1.8, 2.05, 0, 1.55, 2.15);
    box(A.mat.glass, 1.88, .58, .06, 0, 1.85, 3.14);
    box(A.mat.glass, .05, .46, 1.2, -1.14, 1.68, 2.15);
    box(A.mat.glass, .05, .46, 1.2, 1.14, 1.68, 2.15);
    box(accent, 2.3, .9, 3.5, 0, 1.35, -1.1);
    box(accent, .18, 1.3, 3.3, -1.12, 1.85, -1.1, 0, 0, -.18);
    box(accent, .18, 1.3, 3.3, 1.12, 1.85, -1.1, 0, 0, .18);
    box(A.mat.dark, 2.4, .2, .3, 0, .6, 3.25);
    lights(3.27, -2.9, .85, .84);
    for(const sx of [-1, 1]){
      wheel(sx*1.02, 2.2, .64, .34);
      wheel(sx*1.02, -1.2, .64, .34);
      wheel(sx*1.02, -2.45, .64, .34);
    }
    if(detail){
      box(A.mat.dark, 2.0, .3, .3, 0, 2.9, -2.85);
      box(A.mat.chrome, .12, .12, 1.5, -1.22, 1.8, 2.15);
      box(A.mat.chrome, .12, .12, 1.5, 1.22, 1.8, 2.15);
    }
    return { grp, wheels, dims:{ len, w:wid, h:hgt } };
  }
  if(type === 'snowcat'){
    const len = 5.5, wid = 2.55, hgt = 2.7;
    box(A.mat.dark, 1.9, .6, 5.0, 0, .65, 0);
    box(body, 2.2, 1.7, 2.3, 0, 1.6, 1.2);
    box(A.mat.glass, 1.85, .55, .06, 0, 1.9, 2.38);
    box(A.mat.glass, .05, .45, 1.2, -1.12, 1.7, 1.2);
    box(A.mat.glass, .05, .45, 1.2, 1.12, 1.7, 1.2);
    box(A.mat.dark, .65, .9, 4.4, -.95, .45, 0);
    box(A.mat.dark, .65, .9, 4.4, .95, .45, 0);
    box(A.mat.chrome, 2.3, .18, .18, 0, 1.0, 2.45);
    box(body, 2.4, 1.0, .2, 0, .9, 2.55, .25, 0, 0);
    box(A.mat.dark, 2.2, .16, .3, 0, .5, 2.65);
    lights(2.7, -2.45, .85, .86);
    if(detail){
      box(A.mat.dark, .14, .5, .5, -1.3, 1.2, 2.15);
      box(A.mat.dark, .14, .5, .5, 1.3, 1.2, 2.15);
    }
    return { grp, wheels, dims:{ len, w:wid, h:hgt } };
  }
  /* cart */
  {
    const len = 3.3, wid = 1.5, hgt = 1.75;
    box(A.mat.dark, 1.25, .22, 3.0, 0, .42, 0);
    box(body, 1.15, .5, 1.3, 0, .82, 1.05);
    box(body, .9, .8, .8, 0, 1.25, -1.0);
    box(A.mat.glass, .7, .3, .05, 0, 1.42, -.58);
    box(A.mat.dark, 1.2, .14, .2, 0, .38, 1.62);
    box(A.mat.dark, .35, .35, .35, 0, .35, 1.35);
    lights(1.62, -1.65, .62, .42);
    for(const sx of [-1, 1]) for(const sz of [.95, -1.0]) wheel(sx*.55, sz, .3, .2);
    return { grp, wheels, dims:{ len, w:wid, h:hgt } };
  }
}

/* Упрощённые части для инстанс-трафика: [material, w,h,d, x,y,z]. */
function trafficSpec(type){
  const parts = [];
  const P = (mat, w, h, d, x, y, z)=>parts.push([mat, w, h, d, x, y, z]);
  const light = (zf, zb, y, halfW)=>{
    P('head', .28, .12, .05, -halfW, y, zf);
    P('head', .28, .12, .05,  halfW, y, zf);
    P('tail', .26, .11, .05, -halfW, y, zb);
    P('tail', .26, .11, .05,  halfW, y, zb);
  };
  let wheels = null;
  if(type === 'van'){
    P('body', 1.92, 1.55, 4.6, 0, 1.03, 0);
    P('body', 1.84, .55, 2.1, 0, 1.95, .9);
    P('glass', 1.56, .46, .06, 0, 1.45, 2.32);
    P('glass', 1.56, .4, .06, 0, 1.45, -2.32);
    P('glass', .05, .38, 1.9, -.98, 1.42, -.55);
    P('glass', .05, .38, 1.9, .98, 1.42, -.55);
    P('dark', 1.9, .16, .28, 0, .5, 2.34);
    P('dark', 1.9, .16, .28, 0, .5, -2.34);
    light(2.36, -2.36, .82, .66);
    wheels = { r:.38, w:.24, xs:[-.9, .9], zs:[1.55, -1.55] };
  } else if(type === 'pickup'){
    P('body', 1.86, .55, 4.7, 0, .72, 0);
    P('body', 1.72, .62, 1.9, 0, 1.24, .75);
    P('body', .14, .55, 2.0, -.88, .95, -1.05);
    P('body', .14, .55, 2.0, .88, .95, -1.05);
    P('body', 1.76, .14, .14, 0, .98, -2.05);
    P('glass', 1.46, .44, .06, 0, 1.3, 1.68);
    P('glass', .05, .36, 1.35, -.83, 1.28, .7);
    P('glass', .05, .36, 1.35, .83, 1.28, .7);
    P('dark', 1.9, .16, .3, 0, .5, 2.32);
    P('dark', 1.9, .16, .3, 0, .5, -2.32);
    light(2.34, -2.34, .78, .7);
    wheels = { r:.4, w:.25, xs:[-.87, .87], zs:[1.55, -1.5] };
  } else if(type === 'boxTruck'){
    P('body', 2.1, 1.55, 1.95, 0, 1.38, 2.0);
    P('accent', 2.16, 2.15, 3.15, 0, 1.75, -1.0);
    P('glass', 1.8, .52, .06, 0, 1.66, 2.94);
    P('glass', .05, .42, 1.15, -1.06, 1.52, 2.0);
    P('glass', .05, .42, 1.15, 1.06, 1.52, 2.0);
    P('dark', 1.8, .3, 5.6, 0, .48, 0);
    P('dark', 2.1, .16, .3, 0, .48, 3.05);
    light(3.08, -2.62, .82, .78);
    wheels = { r:.52, w:.3, xs:[-.92, .92], zs:[2.05, -1.15, -2.3] };
  } else if(type === 'dumpTruck'){
    P('body', 2.25, 1.8, 2.05, 0, 1.55, 2.15);
    P('accent', 2.3, .9, 3.5, 0, 1.35, -1.1);
    P('accent', .18, 1.3, 3.3, -1.12, 1.85, -1.1);
    P('accent', .18, 1.3, 3.3, 1.12, 1.85, -1.1);
    P('glass', 1.88, .58, .06, 0, 1.85, 3.14);
    P('glass', .05, .46, 1.2, -1.14, 1.68, 2.15);
    P('glass', .05, .46, 1.2, 1.14, 1.68, 2.15);
    P('dark', 2.0, .35, 6.0, 0, .55, 0);
    P('dark', 2.4, .2, .3, 0, .6, 3.25);
    light(3.27, -2.9, .85, .84);
    wheels = { r:.64, w:.34, xs:[-1.02, 1.02], zs:[2.2, -1.2, -2.45] };
  } else if(type === 'snowcat'){
    P('body', 2.2, 1.7, 2.3, 0, 1.6, 1.2);
    P('body', 2.4, 1.0, .2, 0, .9, 2.55);
    P('dark', .65, .9, 4.4, -.95, .45, 0);
    P('dark', .65, .9, 4.4, .95, .45, 0);
    P('dark', 1.9, .6, 5.0, 0, .65, 0);
    P('glass', 1.85, .55, .06, 0, 1.9, 2.38);
    P('glass', .05, .45, 1.2, -1.12, 1.7, 1.2);
    P('glass', .05, .45, 1.2, 1.12, 1.7, 1.2);
    light(2.7, -2.45, .85, .86);
  } else if(type === 'cart'){
    P('body', 1.15, .5, 1.3, 0, .82, 1.05);
    P('body', .9, .8, .8, 0, 1.25, -1.0);
    P('glass', .7, .3, .05, 0, 1.42, -.58);
    P('dark', 1.25, .22, 3.0, 0, .42, 0);
    P('dark', 1.2, .14, .2, 0, .38, 1.62);
    light(1.62, -1.65, .62, .42);
    wheels = { r:.3, w:.2, xs:[-.55, .55], zs:[.95, -1.0] };
  } else {
    P('body', 1.72, .5, 3.8, 0, .72, 0);
    P('body', 1.46, .55, 1.75, 0, 1.2, -.2);
    P('glass', 1.32, .38, .06, 0, 1.23, .7);
    P('glass', 1.32, .34, .06, 0, 1.2, -1.08);
    P('glass', .05, .32, 1.35, -.72, 1.2, -.2);
    P('glass', .05, .32, 1.35, .72, 1.2, -.2);
    P('dark', 1.8, .16, .3, 0, .48, 1.9);
    P('dark', 1.8, .16, .3, 0, .48, -1.9);
    light(1.94, -1.94, .75, .58);
    wheels = { r:.34, w:.22, xs:[-.79, .79], zs:[1.3, -1.3] };
  }
  return { parts, wheels };
}

function addCarTraffic(pathFn, opts, dyn){
  const vtype = opts.vehicle || 'car';
  const glbKey = ({ car:'parked_car', van:'parked_van', boxTruck:'parked_boxtruck' })[vtype];
  /* Движущийся транспорт: для car/van/boxTruck — GLB-кузова (колёса в модели),
     колесо-анимация остаётся у процедурного фолбэка и остальных типов. */
  if(glbKey && getAssetTemplate(glbKey)){
    const count = opts.count || 8;
    const y = opts.y != null ? opts.y : 0.05;
    const lane = opts.lane || 2.4;
    const palette = opts.colors || [0xd94a4a, 0x3b9dff, 0xe8eef7, 0x39d353, 0xf2c94c, 0x8e9aa6];
    const cars = [];
    for(let i = 0; i < count; i++){
      const color = palette[(rnd() * palette.length) | 0];
      const grp = spawnAsset(glbKey, {
        onAsset: (clone)=>{
          clone.traverse(o => {
            if(o.isMesh && o.material && o.material.name === 'pv_body'){
              o.material = o.material.clone();
              /* Клон материала принадлежит уровню, а не общему кэшу GLB:
                 clone() копирует userData.keep — иначе disposeTree его не тронет. */
              o.material.userData = {};
              o.material.color.setHex(color);
              o.material.needsUpdate = true;
            }
          });
        },
      }, null);
      grp.traverse(o => { if(o.isMesh){ o.castShadow = false; o.frustumCulled = false; } });
      levelRoot.add(grp);
      cars.push({
        t: (i + 0.5) / count,
        speed: opts.speed || 0.012,
        lane: (opts.side != null ? opts.side : (i % 2 ? 1 : -1)) * lane,
        grp,
      });
    }
    dyn.push((elapsed, dt)=>{
      for(const c of cars){
        c.t = (c.t + c.speed * dt) % 1;
        const p = pathFn(c.t), tg = loopTangent(pathFn, c.t);
        const x = p.x + tg.z * c.lane, z = p.z - tg.x * c.lane;
        const gy = opts.yFn ? opts.yFn(x, z) : 0;
        c.grp.position.set(x, y + gy, z);
        c.grp.rotation.y = Math.atan2(tg.x, tg.z);
      }
    });
    return;
  }
  const A = getVehicleAssets();
  const count = opts.count || 8;
  const y = opts.y != null ? opts.y : 0.05;
  const lane = opts.lane || 2.4;
  const spec = trafficSpec(opts.vehicle || 'car');
  const groups = {};
  for(const p of spec.parts){ (groups[p[0]] || (groups[p[0]] = [])).push(p); }
  const mats = {
    body: new THREE.MeshStandardMaterial({ color:0xffffff, roughness:.55, metalness:.28 }),
    accent: new THREE.MeshStandardMaterial({ color:opts.accent != null ? opts.accent : 0x5a6673, roughness:.6, metalness:.2 }),
    glass: A.mat.glass, dark: A.mat.dark, head: A.mat.head, tail: A.mat.tail,
  };
  const meshes = {};
  for(const key in groups){
    const mesh = new THREE.InstancedMesh(A.geo.box, mats[key], count * groups[key].length);
    mesh.castShadow = false; mesh.frustumCulled = false;
    levelRoot.add(mesh); meshes[key] = mesh;
  }
  const wheelN = spec.wheels ? spec.wheels.xs.length * spec.wheels.zs.length : 0;
  const wheelMesh = spec.wheels
    ? new THREE.InstancedMesh(A.geo.wheelX, A.mat.tire, count * wheelN)
    : null;
  if(wheelMesh){ wheelMesh.castShadow = false; wheelMesh.frustumCulled = false; levelRoot.add(wheelMesh); }

  const palette = opts.colors || [0xd94a4a, 0x3b9dff, 0xe8eef7, 0x39d353, 0xf2c94c, 0x8e9aa6];
  const cars = [];
  const col = new THREE.Color();
  for(let i = 0; i < count; i++){
    cars.push({
      t: (i + 0.5) / count,
      /* Одинаковая скорость в наборе: машины не догоняют и не проезжают
         друг сквозь друга. Разные полосы — через opts.side. */
      speed: opts.speed || 0.012,
      lane: (opts.side != null ? opts.side : (i % 2 ? 1 : -1)) * lane,
      color: palette[(rnd() * palette.length) | 0],
      spin: 0,
    });
  }
  if(meshes.body){
    const n = groups.body.length;
    for(let i = 0; i < count; i++){
      col.setHex(cars[i].color);
      for(let k = 0; k < n; k++) meshes.body.setColorAt(i*n + k, col);
    }
    if(meshes.body.instanceColor) meshes.body.instanceColor.needsUpdate = true;
  }

  const m = new THREE.Matrix4(), q = new THREE.Quaternion();
  const qs = new THREE.Quaternion(), v = new THREE.Vector3(), sc = new THREE.Vector3();
  const axisX = new THREE.Vector3(1, 0, 0);
  dyn.push((elapsed, dt)=>{
    for(let i = 0; i < cars.length; i++){
      const c = cars[i];
      c.t = (c.t + c.speed * dt) % 1;
      const p = pathFn(c.t), tg = loopTangent(pathFn, c.t);
      const x = p.x + tg.z * c.lane, z = p.z - tg.x * c.lane;
      const gy = opts.yFn ? opts.yFn(x, z) : 0;
      const baseY = y + gy;
      const yaw = Math.atan2(tg.x, tg.z);
      const cy = Math.cos(yaw), sy = Math.sin(yaw);
      q.setFromAxisAngle(Y_AXIS, yaw);
      for(const key in groups){
        const mesh = meshes[key], arr = groups[key];
        for(let k = 0; k < arr.length; k++){
          const p2 = arr[k];
          v.set(x + p2[4]*cy + p2[6]*sy, baseY + p2[5], z - p2[4]*sy + p2[6]*cy);
          sc.set(p2[1], p2[2], p2[3]);
          m.compose(v, q, sc);
          mesh.setMatrixAt(i*arr.length + k, m);
        }
        mesh.instanceMatrix.needsUpdate = true;
      }
      if(wheelMesh && spec.wheels){
        c.spin += (opts.speed || .012) * dt * 260;
        qs.setFromAxisAngle(axisX, c.spin);
        q.multiply(qs);
        let wi = i * wheelN;
        for(const wx of spec.wheels.xs){
          for(const wz of spec.wheels.zs){
            v.set(x + wx*cy + wz*sy, baseY + spec.wheels.r, z - wx*sy + wz*cy);
            sc.set(spec.wheels.w, spec.wheels.r, spec.wheels.r);
            m.compose(v, q, sc);
            wheelMesh.setMatrixAt(wi++, m);
          }
        }
        wheelMesh.instanceMatrix.needsUpdate = true;
      }
    }
  });
}

function addLinearTrain(ax, az, bx, bz, y, color, dyn){
  const dx = bx - ax, dz = bz - az;
  const yaw = Math.atan2(dx, dz);
  const group = new THREE.Group();
  group.rotation.y = yaw;
  const bodyMat = new THREE.MeshStandardMaterial({ color:0x26313a, roughness:.48, metalness:.55 });
  const winMat = new THREE.MeshBasicMaterial({ color });
  /* Три вагона из GLB; до загрузки — прежние коробки-фолбэки. */
  for(let i = 0; i < 3; i++){
    const place = (i - 1) * 7.7;
    const car = spawnAsset('metro_train_car', {}, (g)=>{
      const box = new THREE.Mesh(new THREE.BoxGeometry(2.5, 2.7, 7.2), bodyMat);
      box.castShadow = true; g.add(box);
      const win = new THREE.Mesh(new THREE.BoxGeometry(.06, 1.1, 5.5), winMat);
      win.position.set(1.28, .1, 0); g.add(win);
      const win2 = win.clone(); win2.position.x = -1.28; g.add(win2);
    });
    car.position.z = place;
    group.add(car);
  }
  levelRoot.add(group);
  dyn.push((elapsed)=>{
    let u = (elapsed * 0.035) % 2;
    let dir = 1;
    if(u > 1){ u = 2 - u; dir = -1; }
    group.position.set(ax + dx * u, y + 1.35, az + dz * u);
    group.rotation.y = yaw + (dir < 0 ? Math.PI : 0);
  });
}

function addElevatorRig(x, z, y0, y1, color, dyn, phase){
  const material = new THREE.MeshStandardMaterial({ color:0x6f8ca3, roughness:.25, metalness:.45, transparent:true, opacity:.72 });
  const cab = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.3, 2.2), material);
  const strip = new THREE.Mesh(new THREE.BoxGeometry(2.0, .1, .06),
    new THREE.MeshStandardMaterial({ color, emissive:color, emissiveIntensity:1.3 }));
  strip.position.set(0, .9, 1.13);
  cab.add(strip);
  cab.position.set(x, y0, z);
  cab.castShadow = true;
  levelRoot.add(cab);
  dyn.push((elapsed)=>{
    const u = (Math.sin(elapsed * .55 + (phase || 0)) + 1) / 2;
    cab.position.y = y0 + (y1 - y0) * u;
  });
}

const COMPACT_BUILDING_VARIANTS = {
  airport: [
    { key:'compact_night_office', w:9, h:20.48, d:8, roof:'flat' },
    { key:'compact_airport_hub', w:9, h:23.68, d:9, roof:'flat' },
    { key:'compact_night_tower', w:8, h:33.28, d:8, roof:'flat' },
  ],
  industrial: [
    { key:'compact_industrial_hall', w:10, h:14.08, d:9, roof:'flat' },
    { key:'compact_night_office', w:9, h:20.48, d:8, roof:'flat' },
    { key:'compact_night_tower', w:8, h:33.28, d:8, roof:'flat' },
  ],
  night: [
    { key:'compact_city_gable_a', w:8, h:13.4, d:8, roof:'gable', roofH:3.2, wallH:10.2 },
    { key:'compact_city_gable_b', w:9, h:16.6, d:8, roof:'gable', roofH:3.2, wallH:13.0 },
  ],
};
function compactVariantIndex(style, h){
  if(style === 'night') return h < 15 ? 0 : 1;
  if(style === 'airport') return h < 19 ? 0 : (h < 28 ? 1 : 2);
  return h < 16 ? 0 : (h < 25 ? 1 : 2);
}
function compactBuildingFallback(g, items, V, style){
  const tints = { airport:0x708090, industrial:0x6a6056, night:0x5a5148 };
  const wallMat = new THREE.MeshStandardMaterial({ color:tints[style] || 0x6a6056, roughness:.88, metalness:.08 });
  const roofMat = new THREE.MeshStandardMaterial({ color:0x2a2f36, roughness:.92 });
  const unit = new THREE.BoxGeometry(1, 1, 1);
  for(const it of items){
    const w = V.w * it.sx, d = V.d * it.sz;
    if(V.roof === 'gable'){
      const bodyH = V.wallH * it.sy, roofH = V.roofH * it.sy;
      const body = new THREE.Mesh(unit, wallMat);
      body.scale.set(w, bodyH, d); body.position.set(it.x, it.y + bodyH/2, it.z);
      body.castShadow = true; body.receiveShadow = true; g.add(body);
      const roof = new THREE.Mesh(makeGableRoofGeo(w * 1.06, d * 1.08, roofH), roofMat);
      roof.position.set(it.x, it.y + bodyH, it.z); roof.castShadow = true; g.add(roof);
    } else {
      const hReal = V.h * it.sy;
      const body = new THREE.Mesh(unit, wallMat);
      body.scale.set(w, hReal, d); body.position.set(it.x, it.y + hReal/2, it.z);
      body.castShadow = true; body.receiveShadow = true; g.add(body);
      const roof = new THREE.Mesh(unit, roofMat);
      roof.scale.set(w + .3, .35, d + .3); roof.position.set(it.x, it.y + hReal + .18, it.z);
      roof.castShadow = true; g.add(roof);
    }
  }
}
function addCompactBuildings(pathFn, pts, opts){
  const n = opts.count || 40;
  const radius = opts.radius || LOOP_PATH_R;
  const style = opts.style || (opts.gable ? 'night' : 'industrial');
  const variants = COMPACT_BUILDING_VARIANTS[style] || COMPACT_BUILDING_VARIANTS.industrial;
  const buckets = variants.map(() => []);
  const placed = [];
  const roofDetails = [];
  const signs = [];
  for(let i = 0; i < n; i++){
    const p = pathFn((i + 0.5) / n), tg = loopTangent(pathFn, (i + 0.5) / n);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z * side, nz = -tg.x * side;
    const off = (opts.offMin || 18) + rnd() * ((opts.offMax || 34) - (opts.offMin || 18));
    const x = p.x + nx * off + tg.x * (rnd() - .5) * 8;
    const z = p.z + nz * off + tg.z * (rnd() - .5) * 8;
    const w = (opts.wMin || 7) + rnd() * ((opts.wMax || 14) - (opts.wMin || 7));
    const d = (opts.dMin || 7) + rnd() * ((opts.dMax || 14) - (opts.dMin || 7));
    const h = (opts.hMin || 10) + rnd() * ((opts.hMax || 30) - (opts.hMin || 10));
    if(Math.hypot(x, z) > radius) continue;
    if(distToRoad(pts, x, z) < Math.hypot(w, d) * .5 + (opts.clear || 12)) continue;
    if(opts.blocked && opts.blocked(x, z)) continue;
    if(placed.some(o => Math.abs(x-o.x) < (w+o.w)/2 + 2 && Math.abs(z-o.z) < (d+o.d)/2 + 2)) continue;
    placed.push({ x, z, w, d });
    const vi = compactVariantIndex(style, h);
    const V = variants[vi];
    const sy = Math.max(style === 'night' ? 0.82 : 0.76, Math.min(1.35, h / V.h));
    const hReal = V.h * sy;
    const it = { x, y:0, z, sx:w / V.w, sy, sz:d / V.d, yaw:0 };
    buckets[vi].push(it);
    if(opts.solids) addSolid(x, hReal/2, z, w, hReal, d);
    if(V.roof !== 'gable' && opts.ac && rnd() < .55){
      roofDetails.push({ x:x + (rnd()-.5)*w*.5, y:hReal, z:z + (rnd()-.5)*d*.5 });
    }
    if(opts.neon && rnd() < .38){
      signs.push({
        x:x + nx*(w*.5 + .08), y:hReal*.55 + rnd()*hReal*.25, z:z + nz*(w*.5 + .08),
        yaw:Math.atan2(nx, nz), w:1.8 + rnd()*2.6, h:.22 + rnd()*.45,
        color:opts.signColors ? opts.signColors[(rnd()*opts.signColors.length)|0] : 0x00d4ff,
      });
    }
  }
  buckets.forEach((items, vi) => {
    if(!items.length) return;
    const V = variants[vi];
    addLevelInstancedAsset(V.key, items, (g)=>compactBuildingFallback(g, items, V, style));
  });
  if(roofDetails.length){
    const ac = new THREE.InstancedMesh(new THREE.BoxGeometry(1.1, .6, .8),
      new THREE.MeshStandardMaterial({ color:0x9aa3ad, roughness:.8, metalness:.2 }), roofDetails.length);
    ac.castShadow = false;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1,1,1), tr = new THREE.Vector3();
    roofDetails.forEach((d, i)=>{ tr.set(d.x, d.y + .3, d.z); m.compose(tr, q, sc); ac.setMatrixAt(i, m); });
    ac.instanceMatrix.needsUpdate = true;
    levelRoot.add(ac);
  }
  if(signs.length){
    const signGeo = new THREE.BoxGeometry(1, 1, .06);
    const signMat = new THREE.MeshBasicMaterial({ color:0xffffff });
    const inst = new THREE.InstancedMesh(signGeo, signMat, signs.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
    const col = new THREE.Color();
    signs.forEach((s, i)=>{
      tr.set(s.x, s.y, s.z); q.setFromAxisAngle(Y_AXIS, s.yaw); sc.set(s.w, s.h, 1);
      m.compose(tr, q, sc); inst.setMatrixAt(i, m);
      col.setHex(s.color); inst.setColorAt(i, col);
    });
    inst.instanceMatrix.needsUpdate = true;
    if(inst.instanceColor) inst.instanceColor.needsUpdate = true;
    levelRoot.add(inst);
  }
}

function addBillboard(text, x, y, z, yaw, color, bg){
  const tex = makeTextTexture(text, 512, 128, bg || '#08121c', color || '#9fe8ff', 'bold 64px sans-serif');
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(10, 2.5),
    new THREE.MeshBasicMaterial({ map:tex, transparent:true, side:THREE.DoubleSide })
  );
  mesh.position.set(x, y, z);
  mesh.rotation.y = yaw || 0;
  levelRoot.add(mesh);
  return mesh;
}

/* ============================================================
   Фоновое движение вдоль трасс: дроны, техника, ветроуказатели,
   пар и вентиляторы. Это декор, коллайдеров не создаёт.
   ============================================================ */
function addAmbientDrone(pathFn, opts, dyn){
  const group = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color:opts.body || 0xd6e0ea, roughness:.42, metalness:.3 });
  const darkMat = new THREE.MeshStandardMaterial({ color:0x2b333c, roughness:.6, metalness:.4 });
  const body = new THREE.Mesh(new THREE.BoxGeometry(1.1, .3, 1.35), bodyMat);
  body.castShadow = true; group.add(body);
  const rotors = [];
  for(const ax of [-1, 1]) for(const az of [-1, 1]){
    const arm = new THREE.Mesh(new THREE.BoxGeometry(.62, .07, .07), darkMat);
    arm.position.set(ax*.72, .08, az*.55); group.add(arm);
    const disc = new THREE.Mesh(new THREE.CylinderGeometry(.5, .5, .035, 10),
      new THREE.MeshBasicMaterial({ color:0x1c2733, transparent:true, opacity:.45 }));
    disc.position.set(ax*1.0, .15, az*.78); group.add(disc);
    const bar = new THREE.Mesh(new THREE.BoxGeometry(.95, .03, .1),
      new THREE.MeshBasicMaterial({ color:0xdfeaf5, transparent:true, opacity:.55 }));
    bar.position.copy(disc.position); bar.position.y += .02; group.add(bar);
    rotors.push(bar);
  }
  const ledMat = new THREE.MeshBasicMaterial({ color:opts.led || 0xff3b30 });
  const led = new THREE.Mesh(new THREE.SphereGeometry(.14, 8, 6), ledMat);
  led.position.set(0, -.18, .55); group.add(led);
  const navMat = new THREE.MeshBasicMaterial({ color:0x9fe8ff });
  for(const sx of [-1, 1]){
    const nav = new THREE.Mesh(new THREE.SphereGeometry(.1, 6, 5), navMat);
    nav.position.set(sx*.45, .05, .7); group.add(nav);
  }
  group.userData.ambient = 'drone';
  levelRoot.add(group);
  const phase = opts.phase || 0, speed = opts.speed || .012;
  dyn.push((t)=>{
    const u = (t*speed + phase) % 1;
    const p = pathFn(u), tg = loopTangent(pathFn, u);
    const side = opts.offset || 0;
    const x = p.x + tg.z*side, z = p.z - tg.x*side;
    const gy = opts.terrain ? opts.terrain(x, z) : 0;
    group.position.set(
      x,
      gy + (opts.height || 10) + Math.sin(t*(opts.bobSpeed || .7) + phase*6.28) * (opts.bob || 1.4),
      z
    );
    group.rotation.y = Math.atan2(tg.x, tg.z) + (opts.yaw || 0);
    for(let i = 0; i < rotors.length; i++) rotors[i].rotation.y = t*42 + i;
    ledMat.color.setHex(Math.sin(t*4.5 + phase*10) > 0 ? (opts.led || 0xff3b30) : 0x551014);
  });
}

function addWindsock(x, y, z, opts, dyn){
  const grp = new THREE.Group();
  grp.position.set(x, y, z);
  const poleMat = new THREE.MeshStandardMaterial({ color:0x8d99a5, roughness:.6, metalness:.4 });
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(.08, .1, 5.2, 6), poleMat);
  pole.position.y = 2.6; pole.castShadow = true; grp.add(pole);
  const sock = new THREE.Group();
  sock.position.y = 5.25; grp.add(sock);
  const orange = new THREE.MeshStandardMaterial({ color:0xff7a2f, emissive:0x4a1400, emissiveIntensity:.7, roughness:.7, side:THREE.DoubleSide });
  const white = new THREE.MeshStandardMaterial({ color:0xf2f4f7, emissive:0x222426, emissiveIntensity:.4, roughness:.7, side:THREE.DoubleSide });
  for(let i = 0; i < 4; i++){
    const r0 = .42 - i*.085, r1 = .42 - (i + 1)*.085;
    const seg = new THREE.Mesh(new THREE.CylinderGeometry(r1, r0, .55, 10, 1, true),
      i % 2 ? white : orange);
    seg.rotation.z = -Math.PI/2;
    seg.position.x = i*.55 + .27;
    sock.add(seg);
  }
  grp.userData.ambient = 'windsock';
  levelRoot.add(grp);
  const phase = opts.phase || 0;
  dyn.push((t)=>{
    grp.rotation.y = opts.yaw || 0;
    sock.rotation.y = Math.sin(t*.35 + phase)*.5;
    sock.rotation.z = .08 + Math.sin(t*2.6 + phase)*.14;
  });
}

function addSteamPlume(x, y, z, opts, dyn){
  const count = opts.count || 12;
  const mat = new THREE.MeshBasicMaterial({
    color:opts.color || 0xcfd6de, transparent:true,
    opacity:opts.opacity || .22, depthWrite:false,
  });
  const inst = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 6, 5), mat, count);
  inst.frustumCulled = false;
  inst.userData.ambient = 'steam';
  levelRoot.add(inst);
  const seeds = [];
  for(let i = 0; i < count; i++){
    seeds.push({ ph:rnd(), rx:(rnd() - .5)*2, rz:(rnd() - .5)*2, sp:.9 + rnd()*.5 });
  }
  const m = new THREE.Matrix4(), q = new THREE.Quaternion();
  const sc = new THREE.Vector3(), tr = new THREE.Vector3();
  const rate = opts.rate || .2, drift = opts.drift || 5;
  const rise = opts.height || 12, size = opts.size || 1.1;
  dyn.push((t)=>{
    for(let i = 0; i < count; i++){
      const s = seeds[i];
      const u = (t*rate*s.sp + s.ph) % 1;
      tr.set(x + s.rx*drift*u, y + u*rise, z + s.rz*drift*u);
      sc.setScalar(size * (.35 + u*1.5) * (1 - u*.3));
      m.compose(tr, q, sc);
      inst.setMatrixAt(i, m);
    }
    inst.instanceMatrix.needsUpdate = true;
  });
}

function addRotatingFan(x, y, z, r, opts, dyn){
  const grp = new THREE.Group();
  grp.position.set(x, y, z);
  grp.rotation.y = opts.yaw || 0;
  const metal = new THREE.MeshStandardMaterial({ color:0x7d8995, roughness:.5, metalness:.55, side:THREE.DoubleSide });
  const housing = new THREE.Mesh(new THREE.CylinderGeometry(r*1.08, r*1.08, .45, 16, 1, true), metal);
  housing.rotation.x = Math.PI/2; housing.castShadow = true; grp.add(housing);
  const back = new THREE.Mesh(new THREE.CircleGeometry(r*1.04, 16),
    new THREE.MeshBasicMaterial({ color:0x101820 }));
  back.position.z = -.22; grp.add(back);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(r, .1, 6, 20), metal);
  ring.position.z = .27; grp.add(ring);
  const fan = new THREE.Group();
  fan.position.z = .3;
  grp.add(fan);
  const bladeMat = new THREE.MeshStandardMaterial({
    color:0xc2ccd6, roughness:.35, metalness:.5,
    emissive:0x1a232b, emissiveIntensity:.5,
  });
  for(let i = 0; i < 4; i++){
    const holder = new THREE.Group();
    holder.rotation.z = i*Math.PI/2;
    const blade = new THREE.Mesh(new THREE.BoxGeometry(r*.9, r*.3, .08), bladeMat);
    blade.position.x = r*.45; blade.rotation.z = .42;
    holder.add(blade); fan.add(holder);
  }
  const glow = new THREE.Mesh(new THREE.SphereGeometry(.2, 6, 5),
    new THREE.MeshBasicMaterial({ color:opts.color || 0xff8a3c }));
  glow.position.z = .42; grp.add(glow);
  if(opts.pole !== false){
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(.22, .34, y, 6), metal);
    pole.position.y = -y/2; pole.castShadow = true; grp.add(pole);
  }
  grp.userData.ambient = 'fan';
  levelRoot.add(grp);
  dyn.push((t)=>{ fan.rotation.z = t*(opts.speed || 3); });
}

function addBirdFlock(pathFn, opts, dyn){
  const count = opts.count || 7;
  const mat = new THREE.MeshStandardMaterial({ color:opts.color || 0x2a2f33, roughness:.9 });
  const birds = [];
  for(let i = 0; i < count; i++){
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(.34, .2, .85), mat);
    g.add(body);
    const lp = new THREE.Group(), rp = new THREE.Group();
    const wingGeo = new THREE.BoxGeometry(1.15, .05, .42);
    const lw = new THREE.Mesh(wingGeo, mat); lw.position.x = -.62; lp.add(lw);
    const rw = new THREE.Mesh(wingGeo, mat); rw.position.x = .62; rp.add(rw);
    g.add(lp); g.add(rp);
    g.userData.ambient = 'bird';
    levelRoot.add(g);
    birds.push({
      g, lp, rp,
      ph: i/count + (opts.phase || 0),
      side: (i % 2 ? 1 : -1) * (opts.spread || 3) * (.6 + (i % 3) * .2),
      lift: (i % 3) * 1.3,
    });
  }
  const speed = opts.speed || .018, height = opts.height || 14;
  dyn.push((t)=>{
    for(let i = 0; i < count; i++){
      const b = birds[i];
      const u = (t*speed + b.ph) % 1;
      const p = pathFn(u), tg = loopTangent(pathFn, u);
      const x = p.x + tg.z*b.side, z = p.z - tg.x*b.side;
      const gy = opts.terrain ? opts.terrain(x, z) : 0;
      b.g.position.set(x, gy + height + b.lift + Math.sin(t*.9 + b.ph*9)*1.1, z);
      b.g.rotation.y = Math.atan2(tg.x, tg.z);
      const flap = Math.sin(t*7 + b.ph*11) * .85;
      b.lp.rotation.z = flap; b.rp.rotation.z = -flap;
    }
  });
}

function addGantryCrane(x, z, opts, dyn){
  const span = opts.span || 34, h = opts.h || 20;
  const grp = new THREE.Group();
  grp.position.set(x, 0, z);
  const metal = new THREE.MeshStandardMaterial({ color:0x7d8792, roughness:.55, metalness:.5 });
  const beamMat = new THREE.MeshStandardMaterial({ color:opts.color || 0xe0a83c, roughness:.5, metalness:.35 });
  for(const sx of [-1, 1]){
    const leg = new THREE.Mesh(new THREE.BoxGeometry(1.2, h, 1.2), metal);
    leg.position.set(sx*span/2, h/2, 0); leg.castShadow = true; grp.add(leg);
    const foot = new THREE.Mesh(new THREE.BoxGeometry(2.6, .5, 2.6), metal);
    foot.position.set(sx*span/2, .25, 0); grp.add(foot);
  }
  const bridge = new THREE.Mesh(new THREE.BoxGeometry(span + 3, 1.1, 1.4), beamMat);
  bridge.position.y = h; bridge.castShadow = true; grp.add(bridge);
  const trolley = new THREE.Group();
  grp.add(trolley);
  const cart = new THREE.Mesh(new THREE.BoxGeometry(2.4, 1.2, 2.2), metal);
  trolley.add(cart);
  const cable = new THREE.Mesh(new THREE.CylinderGeometry(.06, .06, 6, 6), metal);
  cable.position.y = -3; trolley.add(cable);
  const hook = new THREE.Mesh(new THREE.BoxGeometry(1.3, 1.2, 1.3), beamMat);
  hook.position.y = -6.2; trolley.add(hook);
  const beaconMat = new THREE.MeshBasicMaterial({ color:0xff3b30 });
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(.22, 8, 6), beaconMat);
  beacon.position.set(span/2, h + .8, 0); grp.add(beacon);
  grp.userData.ambient = 'gantry';
  levelRoot.add(grp);
  dyn.push((t)=>{
    const u = (Math.sin(t*(opts.speed || .12)) + 1)/2;
    grp.position.z = z + (u - .5)*(opts.travel || 24);
    trolley.position.set(Math.sin(t*(opts.trolleySpeed || .35))*span*.3, h - .9, 0);
    beaconMat.color.setHex(Math.sin(t*5) > 0 ? 0xff3b30 : 0x501010);
  });
}

function addShip(x, z, opts, dyn){
  const grp = new THREE.Group();
  const len = opts.len || 22, wid = opts.wid || 6;
  const dark = new THREE.MeshStandardMaterial({ color:0x2c3a44, roughness:.6, metalness:.35 });
  const white = new THREE.MeshStandardMaterial({ color:0xdbe4ea, roughness:.7 });
  const hull = new THREE.Mesh(new THREE.BoxGeometry(len, 2.4, wid), dark);
  hull.position.y = .2; hull.castShadow = true; grp.add(hull);
  const deck = new THREE.Mesh(new THREE.BoxGeometry(len - 2, .3, wid - 1), white);
  deck.position.y = 1.45; grp.add(deck);
  const bridge = new THREE.Mesh(new THREE.BoxGeometry(4, 3.6, wid - 1.4), white);
  bridge.position.set(-len/2 + 2.6, 3.2, 0); grp.add(bridge);
  const fun = new THREE.Mesh(new THREE.CylinderGeometry(.7, .8, 2.4, 8), dark);
  fun.position.set(-len/2 + 1.8, 5.9, 0); grp.add(fun);
  const palette = [0xd94a4a, 0x3b9dff, 0x39d353, 0xf2c94c];
  for(let i = 0; i < 6; i++){
    const box = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.4, 2.2),
      new THREE.MeshStandardMaterial({ color:palette[i % palette.length], roughness:.7 }));
    box.position.set(-len/2 + 6 + i*2.7, 2.4, (i % 2 ? 1.4 : -1.4));
    grp.add(box);
  }
  const beaconMat = new THREE.MeshBasicMaterial({ color:0xffffff });
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(.2, 6, 5), beaconMat);
  beacon.position.set(-len/2 + 2.6, 5.3, 0); grp.add(beacon);
  grp.position.set(x, 0, z);
  grp.rotation.y = opts.yaw || 0;
  grp.userData.ambient = 'ship';
  levelRoot.add(grp);
  const range = opts.range || 140, speed = opts.speed || .02;
  dyn.push((t)=>{
    grp.position.x = x + Math.sin(t*speed + (opts.phase || 0))*range;
    grp.position.y = Math.sin(t*.6 + (opts.phase || 0))*.12;
    grp.rotation.z = Math.sin(t*.5 + (opts.phase || 0))*.012;
    beaconMat.color.setHex(Math.sin(t*3) > 0 ? 0xffffff : 0x334455);
  });
}

/* Подвижная помеха над трассой: направляющая поперёк коридора и тело,
   которое ходит по ней. Тело — настоящий коллайдер (levelDyn.solids: AABB,
   для брёвен — цилиндр по стволу), поэтому в него можно врезаться; тайминг
   прохода — часть испытания.
   opts.motion: swing | shuttle | pass | drop | pendulum | door.
   opts.kind: platform | cargo | ladle | train | bag | press | hook | drone | shutter | billet | log | truck | rock. */
function addCrossingHazard(pathFn, t, height, opts, dyn, dynSolids){
  const p = pathFn(t), tg = loopTangent(pathFn, t);
  const yaw = Math.atan2(tg.x, tg.z) + (opts.skew || 0);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const span = opts.span || 26;
  const travel = opts.travel || 8.5;
  const railY = opts.railY != null ? opts.railY : 3.6;
  const kind = opts.kind || 'cargo';
  const motion = opts.motion || ({
    train:'pass', billet:'pass', bag:'shuttle', press:'drop', hook:'pendulum', shutter:'door',
    log:'swing', truck:'shuttle', rock:'drop',
  }[kind] || 'swing');
  const grp = new THREE.Group();
  grp.position.set(p.x, GROUND_REST + height, p.z);
  grp.rotation.y = yaw;
  levelRoot.add(grp);

  const steel = new THREE.MeshStandardMaterial({ color:0x3a444e, roughness:.52, metalness:.42 });
  const rail = new THREE.Mesh(new THREE.BoxGeometry(span, .26, .34), steel);
  rail.position.y = railY; rail.castShadow = true; grp.add(rail);
  for(const sx of [-span/2 + .4, span/2 - .4]){
    const block = new THREE.Mesh(new THREE.BoxGeometry(.5, .5, .5), steel);
    block.position.set(sx, railY + .33, 0); grp.add(block);
  }
  /* Опоры направляющей до земли (для трасс под открытым небом). */
  if(opts.supportH){
    const hs = Array.isArray(opts.supportH) ? opts.supportH : [opts.supportH, opts.supportH];
    for(let i = 0; i < 2; i++){
      const sh = Number(hs[i]);
      if(!(sh > .6)) continue;
      const sx = i ? span/2 - .4 : -span/2 + .4;
      const post = new THREE.Mesh(new THREE.BoxGeometry(.42, sh, .42), steel);
      post.position.set(sx, railY - sh/2, 0);
      post.castShadow = true; grp.add(post);
      const foot = new THREE.Mesh(new THREE.BoxGeometry(1.1, .35, 1.1), steel);
      foot.position.set(sx, railY - sh + .175, 0);
      grp.add(foot);
    }
  }

  const bodyMat = new THREE.MeshStandardMaterial({ color:opts.body || 0x4a5560, roughness:.58, metalness:.28 });
  const stripeMat = new THREE.MeshStandardMaterial({ color:0xffb03a, emissive:0x6a4300, emissiveIntensity:.7, roughness:.5 });
  const beaconMat = new THREE.MeshBasicMaterial({ color:0xff3b30 });
  const beaconColor = opts.beacon || 0xff3b30;
  const speed = opts.speed || .5, phase = opts.phase || 0;
  /* Габарит AABB с учётом поворота направляющей. */
  const sizeFor = (w, h, d) => [
    Math.abs(cy) * w + Math.abs(sy) * d + .5,
    h + .4,
    Math.abs(sy) * w + Math.abs(cy) * d + .5,
  ];
  const addBeacon = (parent, x, y, z) => {
    const b = new THREE.Mesh(new THREE.SphereGeometry(.24, 8, 6), beaconMat);
    b.position.set(x, y, z); parent.add(b); return b;
  };
  /* Предупреждающие лампы на концах направляющей перед проездом. */
  let warnMat = null;
  if(motion === 'pass'){
    warnMat = new THREE.MeshBasicMaterial({ color:0x3a1512 });
    for(const sx of [-span/2 + .9, span/2 - .9]){
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(.18, 8, 6), warnMat);
      lamp.position.set(sx, railY + .28, 0); grp.add(lamp);
    }
  }

  /* Двустворчатый затвор: створки съезжаются к центру коридора. */
  if(kind === 'shutter'){
    const w = opts.w || 7.6, hh = opts.h || 2.8, dd = opts.d || 1.0;
    const leafW = w/2;
    const closedX = leafW/2, openX = opts.openX || leafW * 1.4;
    const makeLeaf = (side)=>{
      const g = new THREE.Group();
      const slab = new THREE.Mesh(new THREE.BoxGeometry(leafW, hh, dd), bodyMat);
      slab.castShadow = true; slab.receiveShadow = true; g.add(slab);
      for(const yy of [-hh*.28, hh*.28]){
        for(const sz of [-1, 1]){
          const st = new THREE.Mesh(new THREE.BoxGeometry(leafW*.86, .2, .06), stripeMat);
          st.position.set(0, yy, sz * (dd/2 + .04)); g.add(st);
        }
      }
      addBeacon(g, side * leafW * .36, hh/2 + .18, 0);
      return g;
    };
    const leafL = makeLeaf(-1), leafR = makeLeaf(1);
    grp.add(leafL); grp.add(leafR);
    dynSolids.push({ obj:leafL, size:sizeFor(leafW, hh, dd) });
    dynSolids.push({ obj:leafR, size:sizeFor(leafW, hh, dd) });
    dyn.push((tsec)=>{
      const cycle = opts.cycle || 5.2;
      const u = (((tsec + phase) / cycle) % 1 + 1) % 1;
      let k;
      if(u < .14) k = u/.14;
      else if(u < .46) k = 1;
      else if(u < .60) k = 1 - (u - .46)/.14;
      else k = 0;
      k = k*k*(3 - 2*k);
      const cx = closedX + (openX - closedX) * k;
      leafL.position.x = -cx; leafR.position.x = cx;
      const blink = Math.sin(tsec * 5 + phase) > 0;
      beaconMat.color.setHex(blink ? beaconColor : 0x5a1512);
    });
    return { grp, car:grp };
  }

  const car = new THREE.Group();
  let pivot = null;
  let size = null;
  let solid = null;
  const spinners = [];
  const w = opts.w || 3.4, hh = opts.h || 1.2, dd = opts.d || 2.2;

  if(kind === 'hook'){
    const len = opts.len || railY;
    pivot = new THREE.Group();
    pivot.position.y = railY;
    grp.add(pivot);
    const wire = new THREE.Mesh(new THREE.CylinderGeometry(.05, .05, len, 6), steel);
    wire.position.y = -len/2; pivot.add(wire);
    car.position.y = -len;
    pivot.add(car);
    if(opts.load === 'ladle'){
      const bucket = new THREE.Mesh(new THREE.CylinderGeometry(1.25, .9, 1.5, 14), bodyMat);
      bucket.castShadow = true; car.add(bucket);
      const melt = new THREE.Mesh(new THREE.CylinderGeometry(1.0, .96, .1, 14),
        new THREE.MeshBasicMaterial({ color:0xff9a3c }));
      melt.position.y = .76; car.add(melt);
      const lip = new THREE.Mesh(new THREE.BoxGeometry(.35, .3, 1.1), steel);
      lip.position.set(1.08, .2, 0); car.add(lip);
      addBeacon(car, .9, .95, 0);
      /* Ковш-подвес качается вокруг Z (±~0.95 рад): AABB должен вмещать
         повёрнутый габарит (ширина ковша 2.5, высота с расплавом ~1.6). */
      size = sizeFor(2.7, 2.65, 2.7);
    } else if(opts.load === 'hose'){
      const hose = new THREE.Mesh(new THREE.CylinderGeometry(.16, .1, 2.0, 8), bodyMat);
      hose.position.y = -.75; hose.rotation.z = .22; car.add(hose);
      const nozzle = new THREE.Mesh(new THREE.CylinderGeometry(.28, .2, .38, 8), stripeMat);
      nozzle.position.set(.22, -1.72, 0); car.add(nozzle);
      addBeacon(car, .3, .2, 0);
      /* Шланг с соплом свисает от точки подвеса вниз до y≈-1.9; на маятнике
         (±0.95 рад) его горизонтальный габарит вырастает до ~2.3 м. */
      size = sizeFor(1.9, 2.2, 1.9);
      solid = { offset:[.06, -.825, 0] };
    } else {
      const hotMat = new THREE.MeshStandardMaterial({ color:0xffa54a, emissive:0xff5a00, emissiveIntensity:1.5, roughness:.45 });
      const load = new THREE.Mesh(new THREE.BoxGeometry(1.9, 1.5, 1.5), opts.hot ? hotMat : bodyMat);
      load.castShadow = true; car.add(load);
      for(const sz of [-1, 1]){
        const st = new THREE.Mesh(new THREE.BoxGeometry(1.7, .2, .06), stripeMat);
        st.position.set(0, 0, sz * .78); car.add(st);
      }
      addBeacon(car, .82, .7, 0);
      /* При качании (±0.95 рад) углы груза выходят за вертикальный габарит
         1.5 м до ~2.42 м — увеличиваем высоту AABB, чтобы коллайдер не резал
         корпус на крайних точках маятника. */
      size = sizeFor(2.1, 2.15, 1.7);
    }
  } else {
    grp.add(car);
    if(kind === 'ladle'){
      const bucket = new THREE.Mesh(new THREE.CylinderGeometry(1.28, .92, 1.55, 14), bodyMat);
      bucket.castShadow = true; bucket.position.y = -.15; car.add(bucket);
      const melt = new THREE.Mesh(new THREE.CylinderGeometry(1.02, .98, .08, 14),
        new THREE.MeshBasicMaterial({ color:0xff9a3c }));
      melt.position.y = .64; car.add(melt);
      const lip = new THREE.Mesh(new THREE.BoxGeometry(.35, .3, 1.1), steel);
      lip.position.set(1.1, .2, 0); car.add(lip);
      addBeacon(car, .9, .92, 0);
      size = sizeFor(2.7, 2.2, 2.7);
    } else if(kind === 'train'){
      const len = opts.len || 9, th = opts.h || 2.6, td = opts.d || 2.6;
      const winMat = new THREE.MeshBasicMaterial({ color: opts.win || 0x9fe8ff });
      const body = new THREE.Mesh(new THREE.BoxGeometry(len, th, td), bodyMat);
      body.castShadow = true; body.receiveShadow = true; car.add(body);
      const roof = new THREE.Mesh(new THREE.BoxGeometry(len*.96, .26, td*.86), steel);
      roof.position.y = th/2 + .1; car.add(roof);
      for(let i = 0; i < 5; i++){
        for(const sz of [-1, 1]){
          const win = new THREE.Mesh(new THREE.BoxGeometry(len*.13, .62, .06), winMat);
          win.position.set(-len*.32 + i*len*.16, .32, sz * (td/2 + .035)); car.add(win);
        }
      }
      for(const sx of [-1, 1]){
        const bogie = new THREE.Mesh(new THREE.BoxGeometry(2.0, .6, td*.8), steel);
        bogie.position.set(sx * len*.28, -th/2 - .25, 0); car.add(bogie);
      }
      const head = new THREE.Mesh(new THREE.BoxGeometry(.08, .35, td*.4),
        new THREE.MeshBasicMaterial({ color:0xfff2c0 }));
      head.position.x = len/2 + .02; car.add(head);
      addBeacon(car, 0, th/2 + .3, 0);
      /* Тележки ниже кузова на .55 и крыша выше на .23: центр AABB
         смещён вниз на .16, высота — с учётом обоих выступов. */
      size = sizeFor(len, th + .8, td);
      solid = { offset:[0, -.16, 0] };
    } else if(kind === 'bag'){
      const len = opts.len || 7;
      const palette = [0xd94a4a, 0x3b9dff, 0xf2c94c, 0x39d353];
      const bagWheelMat = new THREE.MeshStandardMaterial({ color:0x15191d, roughness:.95 });
      const bagWheel = (x, y, z)=>{
        const wheel = new THREE.Mesh(new THREE.CylinderGeometry(.26, .26, .16, 8), bagWheelMat);
        wheel.rotation.x = Math.PI/2;
        wheel.position.set(x, y, z);
        car.add(wheel);
      };
      const spots = [-len*.36, 0, len*.36];
      spots.forEach((cx, ci)=>{
        const base = new THREE.Mesh(new THREE.BoxGeometry(1.9, .26, 1.5), steel);
        base.position.set(cx, -.55, 0); car.add(base);
        const caseMat = new THREE.MeshStandardMaterial({ color: palette[(ci + (opts.tint || 0)) % palette.length], roughness:.6 });
        const c1 = new THREE.Mesh(new THREE.BoxGeometry(1.15, .62, .92), caseMat);
        c1.position.set(cx, -.2, 0); car.add(c1);
        const c2 = new THREE.Mesh(new THREE.BoxGeometry(.85, .5, .76), caseMat);
        c2.position.set(cx + .06, .38, 0); car.add(c2);
        for(const wx of [-.65, .65]) for(const wz of [-.5, .5]) bagWheel(cx + wx, -.76, wz);
      });
      const tractor = new THREE.Mesh(new THREE.BoxGeometry(1.4, .95, 1.35), bodyMat);
      tractor.position.set(len/2 + .1, -.2, 0); tractor.castShadow = true; car.add(tractor);
      for(const wx of [-.45, .45]) for(const wz of [-.45, .45]) bagWheel(len/2 + .1 + wx, -.72, wz);
      const bar = new THREE.Mesh(new THREE.BoxGeometry(.5, .1, .1), steel);
      bar.position.set(len*.5 - .7, -.5, 0); car.add(bar);
      addBeacon(car, len/2 + .1, .5, 0);
      /* Колёса багажной тележки опускаются до y≈-1.02, верх багажа — .63. */
      size = sizeFor(len + 1.5, 1.65, 1.5);
      solid = { offset:[0, -.2, 0] };
    } else if(kind === 'saw'){
      /* Рама с дисковыми пилами: пилы вращаются и едут поперёк коридора.
         Встречается в Равенхольме — лесопилка и шахтные механизмы. */
      const len = opts.len || 4.6;
      const arm = new THREE.Mesh(new THREE.BoxGeometry(len, .28, .28), steel);
      arm.castShadow = true; car.add(arm);
      const bladeMat = new THREE.MeshStandardMaterial({ color:0xb9c4ce, roughness:.3, metalness:.75 });
      const toothMat = new THREE.MeshStandardMaterial({ color:0xe8eef5, roughness:.35, metalness:.6 });
      const bladeGeo = new THREE.CylinderGeometry(.82, .82, .09, 18);
      const hubGeo = new THREE.CylinderGeometry(.19, .19, .22, 8);
      for(const bx of [-len*.32, 0, len*.32]){
        const spin = new THREE.Group();
        spin.position.set(bx, 0, 0);
        spin.userData.spin = (opts.spin || 7) * (bx < 0 ? 1 : (bx > 0 ? -1 : 1.12));
        const disc = new THREE.Mesh(bladeGeo, bladeMat);
        disc.rotation.x = Math.PI/2; disc.castShadow = true; spin.add(disc);
        const hub = new THREE.Mesh(hubGeo, steel);
        hub.rotation.x = Math.PI/2; spin.add(hub);
        for(let k = 0; k < 8; k++){
          const tooth = new THREE.Mesh(new THREE.BoxGeometry(.18, .16, .11), toothMat);
          const a = k / 8 * Math.PI * 2;
          tooth.position.set(Math.cos(a)*.9, Math.sin(a)*.9, 0);
          tooth.rotation.z = a; spin.add(tooth);
        }
        car.add(spin); spinners.push(spin);
      }
      addBeacon(car, -len*.42, .42, 0);
      size = sizeFor(len + .8, 1.9, 1.9);
    } else if(kind === 'log'){
      const len = opts.len || 8, rad = opts.r || .65;
      const barkMat = new THREE.MeshStandardMaterial({ color:opts.body || 0x6b4a2f, roughness:.95 });
      const endMat = new THREE.MeshStandardMaterial({ color:0xc9a26b, roughness:.85 });
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(rad, rad*1.1, len, 10), barkMat);
      trunk.rotation.z = Math.PI/2; trunk.castShadow = true; car.add(trunk);
      for(const sx of [-1, 1]){
        const cap = new THREE.Mesh(new THREE.CylinderGeometry(rad*.82, rad*.82, .06, 10), endMat);
        cap.rotation.z = Math.PI/2; cap.position.x = sx*(len/2 + .03); car.add(cap);
      }
      const stub = new THREE.Mesh(new THREE.BoxGeometry(.22, .22, 1.1), barkMat);
      stub.position.set(-len*.2, rad*.8, .3); stub.rotation.x = .4; car.add(stub);
      addBeacon(car, -len*.34, rad + .25, 0);
      size = sizeFor(len, rad*2 + .3, rad*2 + .5);   /* запас для pass/drop */
      /* Точный коллайдер ствола: цилиндр радиуса толстого торца (конус rad…1.1·rad)
         вдоль оси бревна; длина — с учётом торцевых шайб. */
      solid = { shape:'cylinder', yaw, radius: rad*1.1, halfLen: len/2 + .06 };
    } else if(kind === 'truck'){
      const v = makeVehicle(opts.variant || 'boxTruck', {
        color: opts.body || 0x4a5560,
        accent: opts.accent,
        detail: true,
        shadow: true,
      });
      /* Машина строится вдоль +Z; у помехи ход поперёк трассы (локальный X). */
      v.grp.rotation.y = Math.PI / 2;
      v.grp.position.y = -v.dims.h / 2;
      car.add(v.grp);
      addBeacon(car, v.dims.w*.32, v.dims.h/2 + .25, 0);
      size = sizeFor(v.dims.len, v.dims.h, v.dims.w);
    } else if(kind === 'rock'){
      const r = opts.r || 1.3;
      const rockMat = new THREE.MeshStandardMaterial({
        color:opts.body || 0x7c7a72, roughness:.95, flatShading:true,
      });
      const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(r, 0), rockMat);
      rock.rotation.set(rnd()*3, rnd()*3, rnd()*3); rock.castShadow = true; car.add(rock);
      const chip = new THREE.Mesh(new THREE.DodecahedronGeometry(r*.42, 0), rockMat);
      chip.position.set(r*.7, -r*.45, r*.3); car.add(chip);
      addBeacon(car, 0, r + .3, 0);
      size = sizeFor(r*2.2, r*2.2, r*2.2);
    } else if(kind === 'press'){
      const pw = opts.w || 3.2, ph = opts.h || 1.8, pd = opts.d || 2.6;
      const slab = new THREE.Mesh(new THREE.BoxGeometry(pw, ph, pd), bodyMat);
      slab.castShadow = true; slab.receiveShadow = true; car.add(slab);
      for(const sz of [-1, 1]){
        for(const yy of [ph*.18, -ph*.18]){
          const st = new THREE.Mesh(new THREE.BoxGeometry(pw*.9, .22, .06), stripeMat);
          st.position.set(0, yy, sz * (pd/2 + .04)); car.add(st);
        }
      }
      addBeacon(car, pw*.34, ph/2 + .25, 0);
      size = sizeFor(pw, ph, pd);
    } else if(kind === 'drone'){
      const body = new THREE.Mesh(new THREE.BoxGeometry(1.1, .3, 1.3), bodyMat);
      body.castShadow = true; car.add(body);
      const lampMat = new THREE.MeshBasicMaterial({ color:0x9fe8ff });
      for(const sz of [-1, 1]){
        const strip = new THREE.Mesh(new THREE.BoxGeometry(1.02, .06, .06), lampMat);
        strip.position.set(0, .04, sz * .67); car.add(strip);
      }
      const rotors = [];
      for(const ax of [-1, 1]) for(const az of [-1, 1]){
        const arm = new THREE.Mesh(new THREE.BoxGeometry(.6, .07, .07), steel);
        arm.position.set(ax*.72, .07, az*.55); car.add(arm);
        const disc = new THREE.Mesh(new THREE.CylinderGeometry(.54, .54, .035, 12),
          new THREE.MeshBasicMaterial({ color:0x223040, transparent:true, opacity:.55 }));
        disc.position.set(ax*1.02, .15, az*.78); car.add(disc);
        const bar = new THREE.Mesh(new THREE.BoxGeometry(1.02, .035, .12),
          new THREE.MeshBasicMaterial({ color:0xd8e6f2, transparent:true, opacity:.6 }));
        bar.position.copy(disc.position); bar.position.y += .02; car.add(bar);
        rotors.push(bar);
      }
      addBeacon(car, 0, .34, 0);
      dyn.push((t)=>{ for(let i = 0; i < rotors.length; i++) rotors[i].rotation.y = t * 46 + i; });
      /* Габарит с винтами: 3.12 по X (центры моторов 2.04 + радиус 2×0.54)
         и 2.64 по Z; размеры с запасом, чтобы AABB не резал винты на любом yaw. */
      size = sizeFor(2.7, 1.0, 2.2);
    } else if(kind === 'billet'){
      const len = opts.len || 8;
      const hotMat = new THREE.MeshStandardMaterial({ color:0xffa54a, emissive:0xff5a00, emissiveIntensity:1.6, roughness:.4 });
      const slab = new THREE.Mesh(new THREE.BoxGeometry(len, .55, 1.7), hotMat);
      slab.castShadow = true; car.add(slab);
      for(const sx of [-1, 0, 1]){
        const roller = new THREE.Mesh(new THREE.CylinderGeometry(.28, .28, 1.9, 8), steel);
        roller.rotation.x = Math.PI/2; roller.position.set(sx * len*.3, -.52, 0); car.add(roller);
      }
      addBeacon(car, len*.4, .5, 0);
      /* Ролики под слитком уходят вниз до y≈-0.8, слиток — до +0.275. */
      size = sizeFor(len, 1.1, 1.9);
      solid = { offset:[0, -.26, 0] };
    } else {
      /* platform | cargo — прежние каретки. */
      const body = new THREE.Mesh(new THREE.BoxGeometry(w, hh, dd), bodyMat);
      body.castShadow = true; body.receiveShadow = true; car.add(body);
      for(const sx of [-1, 1]){
        const stripe = new THREE.Mesh(new THREE.BoxGeometry(.34, hh + .06, dd + .06), stripeMat);
        stripe.position.x = sx * (w/2 - .3); car.add(stripe);
      }
      if(kind === 'platform'){
        for(const sz of [-1, 1]){
          const bar = new THREE.Mesh(new THREE.BoxGeometry(w, .08, .08), steel);
          bar.position.set(0, hh/2 + .55, sz * (dd/2 - .08)); car.add(bar);
          for(const sx of [-1, 1]){
            const post = new THREE.Mesh(new THREE.BoxGeometry(.08, .55, .08), steel);
            post.position.set(sx * (w/2 - .12), hh/2 + .28, sz * (dd/2 - .08)); car.add(post);
          }
        }
        /* Поручни поднимаются на .59 выше корпуса: коллайдер выше и сдвинут
           вверх вслед за надстройкой, иначе верхние перекладины проходят сквозь дрон. */
        size = sizeFor(w, hh + .6, dd);
        solid = { offset:[0, .3, 0] };
      } else if(kind === 'cargo'){
        for(const sz of [-1, 1]){
          for(let k = -1; k <= 1; k++){
            const rib = new THREE.Mesh(new THREE.BoxGeometry(.08, hh + .1, .08), steel);
            rib.position.set(k * w * .3, 0, sz * (dd/2 + .04)); car.add(rib);
          }
        }
        size = sizeFor(w, hh, dd);
      } else {
        size = sizeFor(w, hh, dd);
      }
      addBeacon(car, w*.32, hh/2 + .32, 0);
    }
  }

  /* Трос/кабель или шток пресса для груза, опускаемого сверху. */
  let cableMesh = null;
  if(motion === 'drop'){
    const r = opts.rod || .05;
    cableMesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 1, 6), steel);
    grp.add(cableMesh);
  }

  dyn.push((tsec)=>{
    if(motion === 'pendulum'){
      pivot.rotation.z = Math.sin(tsec * speed + phase) * (opts.amp || 1.0);
    } else if(motion === 'swing'){
      car.position.x = Math.sin(tsec * speed + phase) * travel;
      if(opts.bob) car.position.y = Math.sin(tsec * speed * 2.7 + phase) * .22;
    } else if(motion === 'shuttle'){
      const u = ((tsec + phase) * speed) % 2;
      const k = u < 1 ? u : 2 - u;
      car.position.x = -travel + 2 * travel * k;
    } else if(motion === 'pass'){
      /* Без телепорта: объект плавно едет туда и обратно, не исчезая
         и не появляясь в поле зрения игрока. */
      const cycle = opts.cycle || 6.5;
      const u = (((tsec + phase) / cycle) % 1 + 1) % 1;
      const half = span/2 + size[0] / 2;
      const k = .5 - .5 * Math.cos(u * Math.PI * 2);
      car.visible = true; car.position.y = 0;
      car.position.x = -half + k * 2 * half;
      const warn = k < .10 || k > .90;
      if(warnMat) warnMat.color.setHex(warn && Math.sin(tsec * 18) > 0 ? 0xff3b30 : 0x3a1512);
    } else if(motion === 'drop'){
      const cycle = opts.cycle || 5.2;
      const u = (((tsec + phase) / cycle) % 1 + 1) % 1;
      const topY = railY - size[1]/2 - .15;
      let k;
      if(u < .12) k = 1 - u/.12;
      else if(u < .44) k = 0;
      else if(u < .64) k = (u - .44)/.20;
      else k = 1;
      k = k*k*(3 - 2*k);
      car.position.y = topY * k;
      const topOfBody = car.position.y + size[1]/2;
      const L = Math.max(.05, railY - topOfBody);
      cableMesh.scale.y = L;
      cableMesh.position.y = railY - L/2;
    }
    for(const sp of spinners) sp.rotation.z = tsec * sp.userData.spin;
    const blink = Math.sin(tsec * 5 + phase) > 0;
    beaconMat.color.setHex(blink ? beaconColor : 0x5a1512);
  });

  dynSolids.push(Object.assign({ obj:car, size }, solid || {}));
  return { grp, car };
}

/* ============================================================
   ТРАССА 1: МЕТРО-ДЕПО
   ============================================================ */
function buildMetro(){
  seed = 710001;
  const pts = trackLoopPoints(metroPath, 220);
  buildTrackBackdrop(0x161d24, 0.03);
  buildLoopRoad(metroPath, 4.8, 0.10, 0x303941, makePavementTexture(), 0.4, null);
  buildLoopStartArch(metroPath, null, 0x2b313c);

  const wallMat = new THREE.MeshStandardMaterial({ color:0x5a6672, roughness:.9, metalness:.06 });
  const columnMat = new THREE.MeshStandardMaterial({ color:0x6b7885, roughness:.76, metalness:.18 });
  const neonMat = new THREE.MeshStandardMaterial({ color:0x21c7ff, emissive:0x21c7ff, emissiveIntensity:1.35 });
  const beamMat = new THREE.MeshStandardMaterial({ color:0x2a333c, roughness:.65, metalness:.35 });
  /* Секции тоннеля идут вдоль всей трассы. У самопересечений секцию
     пропускаем, если она попадает на другой ярус восьмёрки — иначе стена
     перекроет коридор верхнего/нижнего прохода. */
  const segs = 126;
  const nearOtherBranch = (x, z, t, r) => {
    const ti = Math.round(t * pts.length);
    for(let k = 0; k < pts.length; k++){
      let d = Math.abs(k - ti); d = Math.min(d, pts.length - d);
      if(d < 8) continue;
      if(Math.hypot(pts[k][0] - x, pts[k][1] - z) < r) return true;
    }
    return false;
  };
  const wallSpots = [], colSpots = [];
  for(let i = 0; i < segs; i++){
    const t = (i + .5) / segs, p = metroPath(t), tg = metroTangent(t);
    const yaw = Math.atan2(tg.x, tg.z);
    for(const side of [-1, 1]){
      const nx = tg.z * side, nz = -tg.x * side;
      const wx = p.x + nx*9, wz = p.z + nz*9;
      if(!nearOtherBranch(wx, wz, t, 7)) wallSpots.push({ x:wx, z:wz, yaw, sx:p.x + nx*8.15, sz:p.z + nz*8.15 });
    }
    const cx = p.x + tg.z*6.8, cz = p.z - tg.x*6.8;
    if(!nearOtherBranch(cx, cz, t, 4.5)) colSpots.push({ x:cx, z:cz, yaw });
  }
  const walls = new THREE.InstancedMesh(new THREE.BoxGeometry(1.1, 24, 5.7), wallMat, wallSpots.length);
  const strips = new THREE.InstancedMesh(new THREE.BoxGeometry(.12, .14, 5.2), neonMat, wallSpots.length);
  const beamCount = 64;
  const beams = new THREE.InstancedMesh(new THREE.BoxGeometry(20, .4, .5), beamMat, beamCount);
  walls.castShadow = false; beams.castShadow = true;
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1,1,1), tr = new THREE.Vector3();
  wallSpots.forEach((w, i)=>{
    q.setFromAxisAngle(Y_AXIS, w.yaw);
    tr.set(w.x, 12.02, w.z); m.compose(tr, q, sc); walls.setMatrixAt(i, m);
    tr.set(w.sx, 3.4, w.sz); m.compose(tr, q, sc); strips.setMatrixAt(i, m);
  });
  for(let i = 0; i < beamCount; i++){
    const t = (i + .5) / beamCount, p = metroPath(t), tg = metroTangent(t);
    tr.set(p.x, 35.0, p.z); q.setFromAxisAngle(Y_AXIS, Math.atan2(tg.x, tg.z)); m.compose(tr, q, sc); beams.setMatrixAt(i, m);
  }
  walls.instanceMatrix.needsUpdate = strips.instanceMatrix.needsUpdate = true;
  beams.instanceMatrix.needsUpdate = true;
  levelRoot.add(walls); levelRoot.add(strips); levelRoot.add(beams);
  addLevelInstancedAsset('metro_column', colSpots.map(c => ({ x:c.x, y:0, z:c.z, s:1, yaw:c.yaw })), (g)=>{
    const cols = new THREE.InstancedMesh(new THREE.CylinderGeometry(.4, .55, 35, 8), columnMat, colSpots.length);
    cols.castShadow = true;
    colSpots.forEach((c, i)=>{
      q.setFromAxisAngle(Y_AXIS, c.yaw);
      tr.set(c.x, 17.5, c.z); m.compose(tr, q, sc); cols.setMatrixAt(i, m);
    });
    cols.instanceMatrix.needsUpdate = true; g.add(cols);
  });
  /* Стены и колонны — твёрдые OBB-коллайдеры: сквозь них не пролетать. */
  wallSpots.forEach((w)=>{ addSolid(w.x, 12.02, w.z, 1.1, 24, 5.7, w.yaw); });
  colSpots.forEach((c)=>{ addSolid(c.x, 17.5, c.z, 1.0, 35, 1.0, c.yaw); });

  /* Плотная застройка внутри кольца: кассы, киоски, служебные блоки. */
  const shopFacade = makeCityFacadeTexture();
  const shopMat = new THREE.MeshStandardMaterial({ map:shopFacade, color:0x8794a0, roughness:.86 });
  const shopRoof = new THREE.MeshStandardMaterial({ color:0x2b333b, roughness:.95 });
  const shopSigns = [];
  for(let i = 0; i < 30; i++){
    const a = rnd() * Math.PI * 2;
    const rad = 9 + rnd() * 32;
    const x = Math.cos(a) * rad, z = Math.sin(a) * rad;
    if(Math.hypot(x, z + 28) < 8) continue;
    if(Math.hypot(x, z) < 8) continue;
    const w = 4 + rnd() * 7, d = 4 + rnd() * 7, h = 3 + rnd() * 9;
    if(distToRoad(pts, x, z) < Math.hypot(w, d) * .5 + 5) continue;
    const box = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), shopMat);
    box.position.set(x, h/2, z);
    box.castShadow = true; box.receiveShadow = true;
    levelRoot.add(box);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(w + .25, .3, d + .25), shopRoof);
    roof.position.set(x, h + .15, z); levelRoot.add(roof);
    addSolid(x, h/2, z, w, h, d);
    if(rnd() < .55){
      shopSigns.push({
        x: x + Math.cos(a) * (w/2 + .05), z: z + Math.sin(a) * (w/2 + .05),
        y: h * .6, yaw: Math.atan2(x, z), w: 1.4 + rnd() * 2.2, h: .18 + rnd() * .22,
        color: [0x39d353, 0x00d4ff, 0xffb03a, 0xff5ad0][(rnd()*4)|0],
      });
    }
  }
  if(shopSigns.length){
    const signMat = new THREE.MeshBasicMaterial({ color:0xffffff });
    const signInst = new THREE.InstancedMesh(new THREE.BoxGeometry(1,1,.06), signMat, shopSigns.length);
    const col = new THREE.Color();
    shopSigns.forEach((s, i)=>{
      tr.set(s.x, s.y, s.z); q.setFromAxisAngle(Y_AXIS, s.yaw); sc.set(s.w, s.h, 1);
      m.compose(tr, q, sc); signInst.setMatrixAt(i, m);
      col.setHex(s.color); signInst.setColorAt(i, col);
    });
    signInst.instanceMatrix.needsUpdate = true;
    if(signInst.instanceColor) signInst.instanceColor.needsUpdate = true;
    levelRoot.add(signInst);
  }

  addBillboard('МЕТРО · ЛИНИЯ 7', 0, 10, -78, 0, '#9fe8ff');
  addBillboard('ВЫХОД →', 72, 7, 0, Math.PI/2, '#ffd23f');

  /* Потолочные лампы: их яркость «дышит», а неон периодически меняет цвет. */
  const lampMat = new THREE.MeshStandardMaterial({ color:0xfff2d0, emissive:0xffe2a8, emissiveIntensity:1.2, roughness:.4 });
  const lampCount = 24;
  const lamps = new THREE.InstancedMesh(new THREE.BoxGeometry(2.6, .14, .7), lampMat, lampCount);
  sc.set(1, 1, 1);
  for(let i = 0; i < lampCount; i++){
    const t = (i + .5) / lampCount, p = metroPath(t), tg = metroTangent(t);
    tr.set(p.x, 34.3, p.z); q.setFromAxisAngle(Y_AXIS, Math.atan2(tg.x, tg.z)); m.compose(tr, q, sc); lamps.setMatrixAt(i, m);
  }
  lamps.instanceMatrix.needsUpdate = true; levelRoot.add(lamps);

  const dyn = [], dynSolids = [];
  addLinearTrain(-170, -170, 170, -170, .55, 0x5fe3ff, dyn);
  addLinearTrain(-170, 170, 170, 170, .55, 0xffb03a, dyn);
  addElevatorRig(0, -28, 3, 15, 0x39d353, dyn, 0);
  addSearchlightRig(-68, -54, 20, 0x9fe8ff, 30, .45, 0, dyn);
  addSearchlightRig(68, 54, 20, 0xffd23f, 30, .38, 2, dyn);
  /* Фоновое движение: сервисные дроны в коридоре, тележки по полу,
     бегущие огни по стенам тоннеля. */
  addAmbientDrone(metroPath, { offset:-4.5, height:9.5, speed:.014, phase:.05, body:0xd6e0ea, led:0xff3b30 }, dyn);
  addAmbientDrone(metroPath, { offset:4.5, height:19, speed:.011, phase:.42, body:0xb9c6d2, led:0x00d4ff }, dyn);
  addAmbientDrone(metroPath, { offset:-3.0, height:26.5, speed:.017, phase:.73, body:0xcfd8e2, led:0x39d353 }, dyn);
  addAmbientDrone(metroPath, { offset:0, height:4.5, speed:.02, phase:.31, body:0xd6e0ea, led:0xffb03a }, dyn);
  addCarTraffic(metroPath, { count:6, y:.24, lane:1.6, speed:.012, vehicle:'cart', colors:[0xf2c94c, 0x39d353, 0x00d4ff] }, dyn);
  for(const [fu, fside] of [[.33, 7], [.66, -7]]){
    const fp = metroPath(fu), ftg = metroTangent(fu);
    const fx = fp.x + ftg.z*fside, fz = fp.z - ftg.x*fside;
    addRotatingFan(fx, 4.2, fz, 1.6, {
      yaw: fside > 0 ? Math.atan2(-ftg.z, ftg.x) : Math.atan2(ftg.z, -ftg.x),
      speed:3.4, color:0x21c7ff,
    }, dyn);
  }
  const chaseRows = [];
  for(const [chaseY, chasePh] of [[4.5, 0], [12.5, 3.1], [20.5, 1.7]]){
    const chase = new THREE.InstancedMesh(
      new THREE.SphereGeometry(.17, 6, 5),
      new THREE.MeshBasicMaterial({ color:0xffffff }), wallSpots.length
    );
    wallSpots.forEach((w, i)=>{
      q.setFromAxisAngle(Y_AXIS, w.yaw);
      sc.set(1, 1, 1); tr.set(w.sx, chaseY, w.sz); m.compose(tr, q, sc);
      chase.setMatrixAt(i, m);
    });
    chase.instanceMatrix.needsUpdate = true;
    levelRoot.add(chase);
    chaseRows.push({ chase, ph:chasePh });
  }
  const chaseCol = new THREE.Color();
  dyn.push((t)=>{
    for(const {chase, ph} of chaseRows){
      for(let i = 0; i < wallSpots.length; i++){
        const k = Math.max(0, Math.sin(t*3.2 - i*.32 + ph));
        chaseCol.setHex(0x21c7ff).multiplyScalar(.08 + .92*k*k);
        chase.setColorAt(i, chaseCol);
      }
      chase.instanceColor.needsUpdate = true;
    }
  });
  addCrossingHazard(metroPath, .2125, 6.8, { span:18, travel:5.8, kind:'platform', speed:.42, phase:.4 }, dyn, dynSolids);
  addCrossingHazard(metroPath, .4375, 14.0, { span:18, kind:'train', len:9, h:2.6, d:2.6, body:0x2f3d49, cycle:6.8, phase:1.4 }, dyn, dynSolids);
  addCrossingHazard(metroPath, .5375, 17.2, { span:18, travel:5.8, kind:'platform', body:0x46515c, speed:.5, phase:2.1 }, dyn, dynSolids);
  addCrossingHazard(metroPath, .6875, 22.0, { span:18, kind:'shutter', w:7.6, h:2.8, d:1.0, body:0x4a5560, cycle:5.2, phase:.6 }, dyn, dynSolids);
  addCrossingHazard(metroPath, .8125, 26.0, { span:18, travel:5.8, kind:'cargo', body:0x3d4a55, speed:.58, phase:4.2 }, dyn, dynSolids);
  addCrossingHazard(metroPath, .9375, 16.0, { span:18, travel:6.2, kind:'drone', speed:.7, phase:2.4, body:0xb9c6d2, bob:true }, dyn, dynSolids);
  dyn.push((t)=>{
    neonMat.emissiveIntensity = 1.05 + .35 * Math.sin(t * 3.2);
    neonMat.color.setHSL((t * .035) % 1, .85, .62);
    neonMat.emissive.copy(neonMat.color);
    lampMat.emissiveIntensity = 1.1 + .45 * Math.sin(t * 2.1) + .12 * Math.sin(t * 9.1);
  });
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* ============================================================
   ТРАССА 2: НЕБЕСНЫЙ ПОРТ
   ============================================================ */
function addSkyportPlane(dyn, opts){
  const group = new THREE.Group();
  group.add(spawnAsset('skyport_airliner', {}, (g)=>{
    const bodyMat = new THREE.MeshStandardMaterial({ color:0xdce7f2, roughness:.4, metalness:.35 });
    const fuselage = new THREE.Mesh(new THREE.CylinderGeometry(.55, .72, 8.5, 10), bodyMat);
    fuselage.rotation.x = Math.PI / 2; fuselage.castShadow = true; g.add(fuselage);
    const wing = new THREE.Mesh(new THREE.BoxGeometry(9.2, .14, 1.8), bodyMat);
    wing.position.z = .6; wing.castShadow = true; g.add(wing);
    const fin = new THREE.Mesh(new THREE.BoxGeometry(.12, 1.4, 1.1), bodyMat);
    fin.position.set(0, .8, -3.8); g.add(fin);
  }));
  group.position.set(opts.x, opts.y || .8, opts.z);
  group.rotation.y = opts.yaw || Math.PI/2;
  levelRoot.add(group);
  dyn.push((t)=>{
    const u = (t * (opts.speed || .025) + (opts.phase || 0)) % 1;
    const x = opts.x + (opts.dx || 120) * (u - .5);
    group.position.x = x;
    group.position.y = (opts.y || .8) + (opts.takeoff ? Math.max(0, u - .3) * opts.takeoff : 0);
  });
}

function buildSkyport(){
  seed = 810002;
  const pts = trackLoopPoints(skyportPath, 220);
  buildTrackBackdrop(0x39434d, 0.03);
  buildLoopRoad(skyportPath, 5.6, .12, 0x424b55, makePavementTexture(), .38, null);
  buildLoopStartArch(skyportPath, null, 0x42515f);

  const concrete = new THREE.MeshStandardMaterial({ color:0x7b8794, roughness:.85 });
  const dark = new THREE.MeshStandardMaterial({ color:0x3a4652, roughness:.55, metalness:.35 });
  const glass = new THREE.MeshStandardMaterial({ color:0x9fdcff, emissive:0x174c6a, emissiveIntensity:.45, roughness:.2, metalness:.35 });
  addLevelAsset('skyport_terminal', { position:[-160, 0, 0] }, (g)=>{
    const terminal = new THREE.Mesh(new THREE.BoxGeometry(46, 12, 14), concrete);
    terminal.position.set(0, 6, 0); terminal.castShadow = true; g.add(terminal);
    for(let i = 0; i < 5; i++){
      const strip = new THREE.Mesh(new THREE.BoxGeometry(7, 2.2, .12), glass);
      strip.position.set(-18 + i*9, 7.2, 7.1); g.add(strip);
    }
    const terminalRoof = new THREE.Mesh(new THREE.BoxGeometry(47, .4, 15), dark);
    terminalRoof.position.set(0, 12.35, 0); g.add(terminalRoof);
  });
  addSolid(-160, 6, 0, 46, 12, 14);
  const hangarBeacons = [], hangarItems = [];
  for(const [x,z] of [[-42,-130],[32,-130],[165,90]]){
    const h = 9 + rnd()*3;
    hangarItems.push({ x, y:0, z, sx:1, sy:h / 11.0, sz:1, yaw:0 });
    addSolid(x, h/2, z, 24, h, 17);
    hangarBeacons.push([x, 13.4 * (h / 11.0), z]);
  }
  addLevelInstancedAsset('skyport_hangar', hangarItems, (g)=>{
    for(const it of hangarItems){
      const h = it.sy * 11.0;
      const hangar = new THREE.Mesh(new THREE.BoxGeometry(24, h, 17), dark);
      hangar.position.set(it.x, h/2, it.z); hangar.castShadow = true; g.add(hangar);
      const roof = new THREE.Mesh(new THREE.BoxGeometry(25, .45, 18), concrete);
      roof.position.set(it.x, h + .35, it.z); g.add(roof);
    }
  });
  addLevelAsset('skyport_tower', { position:[125, 0, 70] }, (g)=>{
    const tower = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 3.1, 22, 12), concrete);
    tower.position.set(0, 11, 0); tower.castShadow = true; g.add(tower);
    const cab = new THREE.Mesh(new THREE.CylinderGeometry(4.2, 3.6, 3.2, 12), glass);
    cab.position.set(0, 22.2, 0); g.add(cab);
  });
  addSolid(125, 11, 70, 6, 22, 6);
  const beaconMat = new THREE.MeshStandardMaterial({ color:0xff3b30, emissive:0xff3b30, emissiveIntensity:1.4 });
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(.32, 8, 6), beaconMat);
  beacon.position.set(125, 24.2, 70); levelRoot.add(beacon);

  /* Вращающийся радар на диспетчерской вышке. */
  const radar = new THREE.Group();
  radar.position.set(125, 25.2, 70);
  levelRoot.add(radar);
  const radarMast = new THREE.Mesh(new THREE.CylinderGeometry(.11, .11, 1.8, 6), dark);
  radarMast.position.y = .9; radar.add(radarMast);
  const radarDish = new THREE.Mesh(new THREE.BoxGeometry(2.7, .14, .9), concrete);
  radarDish.position.set(0, 1.9, .35); radarDish.rotation.x = -.22; radar.add(radarDish);
  const radarBar = new THREE.Mesh(new THREE.BoxGeometry(.16, .16, 1.5), dark);
  radarBar.position.set(0, 2.05, .1); radar.add(radarBar);

  /* Огни на крышах ангаров: мигают вразнобой. */
  const hangarBeaconMat = new THREE.MeshBasicMaterial({ color:0xffffff });
  const hangarBeaconMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(.32, 8, 6), hangarBeaconMat, hangarBeacons.length);
  {
    const m0 = new THREE.Matrix4();
    hangarBeacons.forEach(([x,y,z], i)=>{ m0.makeTranslation(x, y, z); hangarBeaconMesh.setMatrixAt(i, m0); });
    hangarBeaconMesh.instanceMatrix.needsUpdate = true;
    levelRoot.add(hangarBeaconMesh);
  }

  /* Плотная застройка вокруг перрона: терминалы, офисы, склады и парковки. */
  addCompactBuildings(skyportPath, pts, {
    style:'airport',
    count: 52, offMin: 14, offMax: 32,
    wMin: 7, wMax: 14, dMin: 7, dMax: 14, hMin: 10, hMax: 32,
    radius: 190, clear: 6, solids: true, ac: true, neon: true,
    tints: [0x8a98a8, 0x708090, 0x9aa6b2, 0x637181],
    roof: 0x2b3440,
    signColors: [0x00d4ff, 0xff5ad0, 0xffb03a],
    blocked: (x, z) => {
      const near = (cx, cz, r) => Math.hypot(x - cx, z - cz) < r;
      return near(-160, 0, 46) || near(-42, -130, 26) || near(32, -130, 26)
        || near(165, 90, 26) || near(125, 70, 18) || near(0, -130, 30)
        || near(0, 134, 30);
    },
  });

  const runway = new THREE.Mesh(new THREE.BoxGeometry(150, .12, 15), dark);
  runway.position.set(0, .05, -130); levelRoot.add(runway);
  const dashMat = new THREE.MeshBasicMaterial({ color:0xe8f2ff });
  const dash = new THREE.InstancedMesh(new THREE.BoxGeometry(3.5, .03, .35), dashMat, 18);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1,1,1), tr = new THREE.Vector3();
  for(let i = 0; i < 18; i++){ tr.set(-72 + i*8.5, .16, -130); m.compose(tr, q, sc); dash.setMatrixAt(i, m); }
  dash.instanceMatrix.needsUpdate = true; levelRoot.add(dash);
  const edgeMat = new THREE.MeshBasicMaterial({ color:0xffffff });
  const edges = new THREE.InstancedMesh(new THREE.BoxGeometry(.28, .18, .28), edgeMat, 32);
  for(let i = 0; i < 16; i++){
    tr.set(-72 + i*9.6, .22, -138); m.compose(tr, q, sc); edges.setMatrixAt(i*2, m);
    tr.set(-72 + i*9.6, .22, -122); m.compose(tr, q, sc); edges.setMatrixAt(i*2+1, m);
  }
  {
    const c0 = new THREE.Color(0x38bfff);
    for(let i = 0; i < 32; i++) edges.setColorAt(i, c0);
    if(edges.instanceColor) edges.instanceColor.needsUpdate = true;
  }
  edges.instanceMatrix.needsUpdate = true; levelRoot.add(edges);

  const containerGeo = new THREE.BoxGeometry(6, 2.6, 2.6);
  const containerMat = new THREE.MeshStandardMaterial({ color:0xffffff, roughness:.7 });
  const containers = new THREE.InstancedMesh(containerGeo, containerMat, 14);
  const ccol = new THREE.Color();
  const palette = [0xd94a4a, 0x3b9dff, 0x39d353, 0xf2c94c, 0x9b59b6];
  for(let i = 0; i < 14; i++){
    tr.set(-25 + (i % 7)*7, 1.3 + ((i/7)|0)*2.7, 132 + ((i/7)|0)*2.8);
    m.compose(tr, q, sc); containers.setMatrixAt(i, m);
    ccol.setHex(palette[i % palette.length]); containers.setColorAt(i, ccol);
  }
  containers.instanceMatrix.needsUpdate = true;
  if(containers.instanceColor) containers.instanceColor.needsUpdate = true;
  levelRoot.add(containers);

  addBillboard('НЕБЕСНЫЙ ПОРТ', -24, 5, 136, 0, '#9fe8ff');
  addBillboard('РУЛЕНИЕ →', 48, 5, -104, Math.PI, '#ffe066');

  const dyn = [], dynSolids = [];
  addSkyportPlane(dyn, { x:-36, z:-130, y:1.0, dx:110, speed:.028, phase:0 });
  addSkyportPlane(dyn, { x:48, z:-126, y:1.0, dx:100, speed:.022, phase:.45, takeoff:10 });
  addCarTraffic(skyportPath, { count:5, y:.24, lane:8.2, side:1, speed:.008, vehicle:'car', colors:[0xd94a4a, 0xe8eef7, 0x3b9dff] }, dyn);
  addCarTraffic(skyportPath, { count:4, y:.24, lane:8.2, side:-1, speed:.013, vehicle:'van', colors:[0xffd23f, 0xe8eef7, 0x9aa6b2] }, dyn);
  addElevatorRig(125, 70, 3, 19, 0x39d353, dyn, 1.2);
  addSearchlightRig(-40, -50, 23, 0x9fe8ff, 36, .32, .5, dyn);
  addSearchlightRig(44, 54, 23, 0xffd23f, 34, .28, 2.2, dyn);
  /* Фоновое движение: патрульные дроны и ветроуказатели у полосы. */
  addAmbientDrone(skyportPath, { offset:-6, height:14, speed:.012, phase:.18, body:0xd6e0ea, led:0x00d4ff }, dyn);
  addAmbientDrone(skyportPath, { offset:7, height:23, speed:.015, phase:.55, body:0xcfd8e2, led:0xff3b30 }, dyn);
  addAmbientDrone(skyportPath, { offset:-10, height:9, speed:.018, phase:.37, body:0xb9c6d2, led:0xffb03a }, dyn);
  addAmbientDrone(skyportPath, { offset:10, height:30, speed:.013, phase:.83, body:0xd6e0ea, led:0x39d353 }, dyn);
  addBirdFlock(skyportPath, { count:7, height:16, spread:5, speed:.02, color:0xe8eef7 }, dyn);
  for(const [wu, wside, wp, wy] of [[.18, 10, .4, .6], [.28, 10, .4, .6], [.72, -10, 2.1, -.4], [.84, -9, 3.2, -.2]]){
    const wpp = skyportPath(wu), wtg = loopTangent(skyportPath, wu);
    addWindsock(wpp.x + wtg.z*wside, 0, wpp.z - wtg.x*wside, { yaw:wy, phase:wp }, dyn);
  }
  addCrossingHazard(skyportPath, .3125, 13.0, { span:26, travel:9, kind:'cargo', body:0x46525e, speed:.45, phase:.8 }, dyn, dynSolids);
  addCrossingHazard(skyportPath, .4375, 17.0, { span:26, travel:8.5, kind:'bag', len:7, speed:.42, phase:.9, body:0x3d5568 }, dyn, dynSolids);
  addCrossingHazard(skyportPath, .5625, 21.0, { span:26, travel:9, kind:'cargo', body:0x3d4a55, speed:.52, phase:1.9 }, dyn, dynSolids);
  addCrossingHazard(skyportPath, .6875, 25.0, { span:26, kind:'cargo', motion:'drop', w:3.2, h:2.0, d:2.2, body:0x5a6673, cycle:5.4, phase:2.2 }, dyn, dynSolids);
  addCrossingHazard(skyportPath, .8125, 29.0, { span:26, travel:9, kind:'cargo', body:0x46525e, speed:.55, phase:3.2 }, dyn, dynSolids);
  addCrossingHazard(skyportPath, .9375, 17.5, { span:26, kind:'hook', len:3.4, load:'hose', body:0xd8c23a, speed:.55, phase:3.4, amp:.95 }, dyn, dynSolids);
  const edgeCol = new THREE.Color();
  dyn.push((t)=>{
    radar.rotation.y = t * .65;
    const pulse = Math.max(0, Math.sin(t * 3.1));
    beacon.scale.setScalar(.75 + .5 * pulse);
    beaconMat.emissiveIntensity = .45 + 1.7 * pulse;
    glass.emissiveIntensity = .34 + .2 * Math.sin(t * .8);
    for(let i = 0; i < 32; i++){
      edgeCol.setHex(0x38bfff).multiplyScalar(.18 + .82 * Math.max(0, Math.sin(t * 2.6 - i * .55)));
      edges.setColorAt(i, edgeCol);
    }
    edges.instanceColor.needsUpdate = true;
    for(let i = 0; i < hangarBeacons.length; i++){
      edgeCol.setHex(0xff3b30).multiplyScalar(.25 + .9 * Math.max(0, Math.sin(t * 2.2 + i * 1.7)));
      hangarBeaconMesh.setColorAt(i, edgeCol);
    }
    hangarBeaconMesh.instanceColor.needsUpdate = true;
  });
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* ============================================================
   ТРАССА 3: КИБЕР-ЗАВОД
   ============================================================ */
function buildFoundry(){
  seed = 910003;
  const pts = trackLoopPoints(foundryPath, 220);
  buildTrackBackdrop(0x211b16, 0.03);
  buildLoopRoad(foundryPath, 5.2, .12, 0x3a332a, makePavementTexture(), .42, null);
  buildLoopStartArch(foundryPath, null, 0x4b3a2a);

  const steel = new THREE.MeshStandardMaterial({ color:0x5b666f, roughness:.55, metalness:.55 });
  const dark = new THREE.MeshStandardMaterial({ color:0x343a42, roughness:.65, metalness:.4 });
  const hot = new THREE.MeshStandardMaterial({ color:0xff5a1f, emissive:0xff3b00, emissiveIntensity:1.6, roughness:.4 });
  const hotSoft = new THREE.MeshStandardMaterial({ color:0xffa54a, emissive:0xff6a00, emissiveIntensity:.9, roughness:.5 });
  const tankItems = [];
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1,1,1), tr = new THREE.Vector3();
  for(let i = 0; i < 9; i++){
    const a = i * Math.PI * 2 / 9 + .25;
    const x = -18 + Math.cos(a) * 20, z = 30 + Math.sin(a) * 20;
    tankItems.push({ x, y:0.05, z, s:1, yaw:a });
    addSolid(x, 6.55, z, 7.6, 13, 7.6);
  }
  addLevelInstancedAsset('foundry_tank', tankItems, (g)=>{
    const tanks = new THREE.InstancedMesh(new THREE.CylinderGeometry(3.2, 3.8, 13, 12), steel, tankItems.length);
    tanks.castShadow = true;
    tankItems.forEach((it, i)=>{ q.setFromAxisAngle(Y_AXIS, it.yaw); tr.set(it.x, 6.55, it.z); m.compose(tr, q, sc); tanks.setMatrixAt(i, m); });
    tanks.instanceMatrix.needsUpdate = true; g.add(tanks);
  });
  addLevelAsset('foundry_furnace', { position:[-18, 0, 30] }, (g)=>{
    const furnace = new THREE.Mesh(new THREE.CylinderGeometry(7, 8.5, 17, 16), dark);
    furnace.position.set(0, 8.55, 0); furnace.castShadow = true; g.add(furnace);
    for(let i = 0; i < 3; i++){
      const ring = new THREE.Mesh(new THREE.TorusGeometry(7.2, .28, 6, 20), hot);
      ring.rotation.x = Math.PI / 2; ring.position.set(0, 3 + i*4.5, 0); g.add(ring);
    }
    const chimney = new THREE.Mesh(new THREE.CylinderGeometry(1.8, 2.3, 20, 10), steel);
    chimney.position.set(0, 27.25, 0); chimney.castShadow = true; g.add(chimney);
  });
  addSolid(-18, 8.55, 30, 16, 17, 16);

  /* Живой свет печи: пульсирует и иногда «вспыхивает». */
  const furnaceLight = new THREE.PointLight(0xff7a30, 2.2, 90, 1.6);
  furnaceLight.position.set(-18, 15, 30);
  levelRoot.add(furnaceLight);

  const vent = new THREE.Mesh(new THREE.BoxGeometry(160, .6, .6), steel);
  vent.position.set(0, 18, 0); levelRoot.add(vent);
  const catwalk = new THREE.InstancedMesh(new THREE.BoxGeometry(6, .25, 1.2), steel, 22);
  for(let i = 0; i < 22; i++){
    const t = (i + .5) / 22, p = foundryPath(t), tg = foundryTangent(t);
    tr.set(p.x + tg.z*9.5, 11.5, p.z - tg.x*9.5); q.setFromAxisAngle(Y_AXIS, Math.atan2(tg.x, tg.z));
    m.compose(tr, q, sc); catwalk.setMatrixAt(i, m);
  }
  catwalk.instanceMatrix.needsUpdate = true; levelRoot.add(catwalk);

  const glow = new THREE.InstancedMesh(new THREE.BoxGeometry(1.1, .08, 4.2), hotSoft, 34);
  for(let i = 0; i < 34; i++){
    const t = (i + .5) / 34, p = foundryPath(t), tg = foundryTangent(t);
    tr.set(p.x + tg.z*4.5, .20, p.z - tg.x*4.5); q.setFromAxisAngle(Y_AXIS, Math.atan2(tg.x, tg.z));
    m.compose(tr, q, sc); glow.setMatrixAt(i, m);
  }
  glow.instanceMatrix.needsUpdate = true; levelRoot.add(glow);

  /* Плотная промышленная застройка вокруг кольца. */
  addCompactBuildings(foundryPath, pts, {
    style:'industrial',
    count: 56, offMin: 14, offMax: 32,
    wMin: 7, wMax: 15, dMin: 7, dMax: 15, hMin: 8, hMax: 28,
    radius: 210, clear: 5, solids: true, ac: false, neon: true,
    tints: [0x6a6056, 0x746454, 0x58606a, 0x7a6a58, 0x655a50],
    roof: 0x24282e,
    signColors: [0xff8a50, 0x00d4ff, 0xffb03a],
    blocked: (x, z) => {
      const near = (cx, cz, r) => Math.hypot(x - cx, z - cz) < r;
      return near(-18, 30, 26) || near(-18, 10, 20);
    },
  });

  addBillboard('ЛИТЕЙНЫЙ ЦЕХ', -4, 8, 76, 0, '#ffb45a');
  addBillboard('ОПАСНАЯ ЗОНА', 100, 7, -30, Math.PI/2, '#ff5a3c');

  const dyn = [], dynSolids = [];
  /* Фоновое движение: дроны-инспекторы, техника внизу, пар и вентиляторы. */
  addAmbientDrone(foundryPath, { offset:-8, height:13, speed:.011, phase:.25, body:0xcfd8e2, led:0xff8a3c }, dyn);
  addAmbientDrone(foundryPath, { offset:9, height:24, speed:.014, phase:.62, body:0xd6e0ea, led:0x00d4ff }, dyn);
  addCarTraffic(foundryPath, { count:4, y:.24, lane:2.0, speed:.012, vehicle:'cart', colors:[0xffb03a, 0xd97a2f, 0x8e9aa6] }, dyn);
  addSteamPlume(-18, 37.4, 30, { height:16, size:1.4, count:14, rate:.16, drift:5, color:0xbfc8d2 }, dyn);
  const ventP = foundryPath(.55), vtg = loopTangent(foundryPath, .55);
  addSteamPlume(ventP.x + vtg.z*10, 1.2, ventP.z - vtg.x*10,
    { height:10, size:1.1, count:10, rate:.2, drift:6, color:0xaeb8c2 }, dyn);
  const fanA = foundryPath(.30), fta = loopTangent(foundryPath, .30);
  const fanB = foundryPath(.70), ftb = loopTangent(foundryPath, .70);
  addRotatingFan(fanA.x + fta.z*9, 5, fanA.z - fta.x*9, 2.2,
    { yaw:Math.atan2(-fta.z, fta.x), speed:2.6, color:0xff8a3c }, dyn);
  addRotatingFan(fanB.x - ftb.z*9, 4.5, fanB.z + ftb.x*9, 1.8,
    { yaw:Math.atan2(ftb.z, -ftb.x), speed:-3.1, color:0x8fe0ff }, dyn);
  addAmbientDrone(foundryPath, { offset:0, height:6, speed:.018, phase:.4, body:0xb9c6d2, led:0xffb03a }, dyn);
  addGantryCrane(0, -80, { span:34, h:22, travel:20, speed:.11, trolleySpeed:.3 }, dyn);
  for(const [su, sside] of [[.15, 10], [.82, -10]]){
    const sp2 = foundryPath(su), stg2 = loopTangent(foundryPath, su);
    const sx = sp2.x + stg2.z*sside, sz = sp2.z - stg2.x*sside;
    addSteamPlume(sx, 1.2, sz,
      { height:9, size:1.0, count:9, rate:.24, drift:6, color:0x9aa4ae, opacity:.18 }, dyn);
  }
  for(const [fu, fside] of [[.45, 9], [.85, -9]]){
    const fp2 = foundryPath(fu), ftg2 = loopTangent(foundryPath, fu);
    const fx = fp2.x + ftg2.z*fside, fz = fp2.z - ftg2.x*fside;
    addRotatingFan(fx, 4.8, fz, 1.9, {
      yaw: fside > 0 ? Math.atan2(-ftg2.z, ftg2.x) : Math.atan2(ftg2.z, -ftg2.x),
      speed: fside > 0 ? 3.6 : -2.8, color:0xff8a3c,
    }, dyn);
  }
  const crane = new THREE.Group();
  const craneMat = steel;
  const leg = new THREE.Mesh(new THREE.BoxGeometry(.8, 16, .8), craneMat); leg.position.set(-11, 8.05, 0); crane.add(leg);
  const leg2 = leg.clone(); leg2.position.x = 11; crane.add(leg2);
  const beam = new THREE.Mesh(new THREE.BoxGeometry(25, 1, 1.2), craneMat); beam.position.set(0, 16, 0); crane.add(beam);
  const trolley = new THREE.Mesh(new THREE.BoxGeometry(2, 1.2, 2), dark); trolley.position.set(0, 15, 0); crane.add(trolley);
  const hook = new THREE.Mesh(new THREE.CylinderGeometry(.08, .08, 5, 6), dark); hook.position.set(0, 12, 0); crane.add(hook);
  const craneBeaconMat = new THREE.MeshBasicMaterial({ color:0xff3b30 });
  const craneBeacon = new THREE.Mesh(new THREE.SphereGeometry(.28, 8, 6), craneBeaconMat);
  craneBeacon.position.set(11.6, 16.9, 0); crane.add(craneBeacon);
  crane.position.set(-18, 0, 10); levelRoot.add(crane);
  dyn.push((t)=>{
    crane.position.z = 10 + Math.sin(t * .35) * 3.5;
    trolley.position.x = Math.sin(t * .55) * 8;
    hook.position.x = trolley.position.x;
  });

  const conveyorMat = new THREE.MeshStandardMaterial({ color:0x59636e, roughness:.7 });
  const boxes = new THREE.InstancedMesh(new THREE.BoxGeometry(1.3, .9, 1.3), conveyorMat, 10);
  boxes.frustumCulled = false;
  const boxPos = [];
  for(let i = 0; i < 10; i++) boxPos.push({ t: i / 10 });
  levelRoot.add(boxes);
  dyn.push((t)=>{
    for(let i = 0; i < 10; i++){
      const u = (boxPos[i].t + t * .03) % 1;
      tr.set(-34 + u * 32, 12 + Math.sin(u * Math.PI) * .3, 10);
      m.compose(tr, q, sc); boxes.setMatrixAt(i, m);
    }
    boxes.instanceMatrix.needsUpdate = true;
  });

  for(const side of [-1, 1]){
    const arm = new THREE.Group();
    arm.position.set(-18 + side*12, 0, 12);
    arm.add(spawnAsset('foundry_robot', {}, (g)=>{
      const base = new THREE.Mesh(new THREE.CylinderGeometry(1.8, 2.4, 1.2, 10), steel);
      base.position.y = .65; g.add(base);
      const segment = new THREE.Mesh(new THREE.BoxGeometry(1.2, .8, 7), hotSoft);
      segment.position.set(0, 1.45, 3.2); g.add(segment);
      const jaw = new THREE.Mesh(new THREE.BoxGeometry(1.4, .6, 1.8), dark);
      jaw.position.set(0, 1.45, 6.8); g.add(jaw);
    }));
    levelRoot.add(arm);
    dyn.push((t)=>{ arm.rotation.y = Math.sin(t * .7 + side) * .8; });
  }

  /* Искры из печи: 42 инстанса, один draw call. */
  const sparkCount = 42;
  const sparkMat = new THREE.MeshBasicMaterial({ color:0xffb347 });
  const sparks = new THREE.InstancedMesh(new THREE.BoxGeometry(.16, .16, .16), sparkMat, sparkCount);
  sparks.frustumCulled = false;
  const sparkSeed = [];
  for(let i = 0; i < sparkCount; i++){
    sparkSeed.push({ a:rnd()*Math.PI*2, r:2 + rnd()*6, sp:.3 + rnd()*.5, ph:rnd() });
  }
  levelRoot.add(sparks);

  addCrossingHazard(foundryPath, .1875, 10.7, { span:26, travel:9, kind:'ladle', h:1.6, speed:.36, phase:.5 }, dyn, dynSolids);
  addCrossingHazard(foundryPath, .3125, 15.6, { span:26, kind:'press', w:3.2, h:1.8, d:2.6, body:0x5b666f, cycle:5.0, phase:.3, rod:.16 }, dyn, dynSolids);
  addCrossingHazard(foundryPath, .5125, 23.3, { span:26, travel:9, kind:'cargo', body:0x5a3328, speed:.48, phase:2.6 }, dyn, dynSolids);
  addCrossingHazard(foundryPath, .5625, 24.5, { span:26, kind:'hook', len:3.4, load:'ladle', hot:true, body:0x5a3328, speed:.5, phase:1.8, amp:.95 }, dyn, dynSolids);
  addCrossingHazard(foundryPath, .7375, 29.4, { span:26, kind:'billet', len:8, cycle:6.2, duty:.3, phase:.7 }, dyn, dynSolids);
  addCrossingHazard(foundryPath, .8125, 22.8, { span:26, travel:9, kind:'cargo', body:0x4a3a30, speed:.42, phase:4.1 }, dyn, dynSolids);

  addSearchlightRig(-44, -34, 18, 0xff8a50, 30, .3, 0, dyn);
  addSearchlightRig(44, 34, 18, 0x8fe0ff, 30, .34, 1.5, dyn);
  dyn.push((t)=>{
    const flare = Math.max(0, Math.sin(t * .37));
    hot.emissiveIntensity = 1.25 + .35 * Math.sin(t * 1.4) + .9 * flare;
    hotSoft.emissiveIntensity = .7 + .3 * Math.sin(t * 1.1 + 1.3) + .5 * flare;
    furnaceLight.intensity = 1.6 + .8 * Math.sin(t * 1.1 + 2) + 1.8 * flare;
    craneBeaconMat.color.setHex(Math.sin(t * 6) > 0 ? 0xff3b30 : 0x5a1512);
    for(let i = 0; i < sparkCount; i++){
      const s = sparkSeed[i], u = (t * s.sp + s.ph) % 1, rr = s.r * (.5 + u);
      tr.set(-18 + Math.cos(s.a) * rr, 13 + 14 * u - 22 * u * u, 30 + Math.sin(s.a) * rr);
      m.compose(tr, q, sc); sparks.setMatrixAt(i, m);
    }
    sparks.instanceMatrix.needsUpdate = true;
  });
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* ============================================================
   ТРАССА 4: СИТИ-17 (по мотивам Half-Life 2)
   Две петли лемнискаты вокруг центральной площади, два прохода
   через центр на разных высотах, кварталы, вокзал и Цитадель.
   ============================================================ */
function addCombineCitadel(x, z, dyn){
  const grp = new THREE.Group();
  grp.position.set(x, 0, z);
  const shell = new THREE.MeshStandardMaterial({ color:0x232a33, roughness:.5, metalness:.55 });
  const shellDark = new THREE.MeshStandardMaterial({ color:0x151b23, roughness:.42, metalness:.6 });
  const glow = new THREE.MeshBasicMaterial({ color:0x63d4ff });
  /* Статичная оболочка Цитадели — GLB; пульсирующие кольца, маяк и луч — ниже. */
  grp.add(spawnAsset('city17_citadel', {}, (g)=>{
    const base = new THREE.Mesh(new THREE.CylinderGeometry(26, 34, 18, 8), shellDark);
    base.position.y = 9; base.castShadow = true; g.add(base);
    for(let i = 0; i < 3; i++){
      const a = i * Math.PI * 2 / 3 + .4;
      const butt = new THREE.Mesh(new THREE.BoxGeometry(7, 118, 9), shell);
      butt.position.set(Math.cos(a) * 17, 71, Math.sin(a) * 17);
      butt.rotation.y = -a; butt.castShadow = true; g.add(butt);
    }
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(11, 19, 150, 8), shell);
    shaft.position.y = 93; shaft.castShadow = true; g.add(shaft);
    const crown = new THREE.Mesh(new THREE.ConeGeometry(15, 38, 8), shellDark);
    crown.position.y = 187; crown.castShadow = true; g.add(crown);
  }));
  for(const [yy, rr] of [[54, 17.8], [104, 15.2], [146, 13.0]]){
    const ring = new THREE.Mesh(new THREE.TorusGeometry(rr, .55, 6, 24), glow);
    ring.rotation.x = Math.PI / 2; ring.position.y = yy; grp.add(ring);
  }
  for(let i = 0; i < 3; i++){
    const a = i * Math.PI * 2 / 3 + .4;
    const strip = new THREE.Mesh(new THREE.BoxGeometry(.5, 100, .5), glow);
    strip.position.set(Math.cos(a) * 20.7, 72, Math.sin(a) * 20.7);
    grp.add(strip);
  }
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(2.8, 16, 12),
    new THREE.MeshBasicMaterial({ color:0xbff2ff }));
  beacon.position.y = 208; grp.add(beacon);
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(1.4, 9, 160, 12, 1, true),
    new THREE.MeshBasicMaterial({ color:0x63d4ff, transparent:true, opacity:.06, depthWrite:false, side:THREE.DoubleSide })
  );
  beam.position.y = 284; grp.add(beam);
  const numTex = makeTextTexture('17', 256, 256, null, '#bff2ff', 'bold 200px sans-serif');
  const num = new THREE.Mesh(new THREE.PlaneGeometry(14, 14),
    new THREE.MeshBasicMaterial({ map:numTex, transparent:true, depthWrite:false }));
  num.position.set(0, 112, 15.5); grp.add(num);
  levelRoot.add(grp);
  if(dyn){
    dyn.push((t)=>{
      const pulse = .5 + .5 * Math.sin(t * 1.7);
      beacon.scale.setScalar(.8 + .35 * pulse);
      glow.color.setHex(pulse > .55 ? 0x9fe8ff : 0x4aa6d6);
      beam.material.opacity = .035 + .035 * pulse;
    });
  }
}

/* Силовое ограждение Combine вдоль края дороги: стойки и голубые панели. */
function addCombineFence(pathFn, t0, t1, side, opts, dyn){
  opts = opts || {};
  const n = opts.segments || 14;
  const off = opts.offset || 7.6;
  const h = opts.height || 3.4;
  const postMat = new THREE.MeshStandardMaterial({ color:0x2a333d, roughness:.5, metalness:.5 });
  const panelMat = new THREE.MeshBasicMaterial({
    color:0x57c8ff, transparent:true, opacity:.13, side:THREE.DoubleSide, depthWrite:false,
  });
  const stripMat = new THREE.MeshBasicMaterial({ color:0x9fe8ff });
  const postGeo = new THREE.BoxGeometry(.2, h + .5, .2);
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const posts = new THREE.InstancedMesh(postGeo, postMat, n + 1);
  const panels = new THREE.InstancedMesh(unitBox, panelMat, n);
  const strips = new THREE.InstancedMesh(unitBox, stripMat, n * 2);
  posts.castShadow = true;
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
  const world = (t, sd)=>{
    const p = pathFn(t), tg = loopTangent(pathFn, t);
    return { x:p.x + tg.z * sd * off, z:p.z - tg.x * sd * off };
  };
  for(let i = 0; i <= n; i++){
    const u = t0 + (t1 - t0) * i / n;
    const a = world(u, side), tg = loopTangent(pathFn, u);
    q.setFromAxisAngle(Y_AXIS, Math.atan2(tg.x, tg.z));
    tr.set(a.x, (h + .5) / 2, a.z);
    m.compose(tr, q, new THREE.Vector3(1, 1, 1)); posts.setMatrixAt(i, m);
  }
  for(let i = 0; i < n; i++){
    const u0 = t0 + (t1 - t0) * i / n, u1 = t0 + (t1 - t0) * (i + 1) / n;
    const a = world(u0, side), b = world(u1, side);
    const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || .1;
    const yaw = Math.atan2(dx, dz);
    q.setFromAxisAngle(Y_AXIS, yaw);
    tr.set((a.x + b.x) / 2, h / 2 + .1, (a.z + b.z) / 2); sc.set(.07, h, len);
    m.compose(tr, q, sc); panels.setMatrixAt(i, m);
    tr.set((a.x + b.x) / 2, .18, (a.z + b.z) / 2); sc.set(.12, .09, len);
    m.compose(tr, q, sc); strips.setMatrixAt(i * 2, m);
    tr.set((a.x + b.x) / 2, h + .16, (a.z + b.z) / 2); sc.set(.12, .09, len);
    m.compose(tr, q, sc); strips.setMatrixAt(i * 2 + 1, m);
    addSolid((a.x + b.x) / 2, h / 2 + .1, (a.z + b.z) / 2, .14, h, len, yaw);
  }
  posts.instanceMatrix.needsUpdate = panels.instanceMatrix.needsUpdate = strips.instanceMatrix.needsUpdate = true;
  levelRoot.add(posts); levelRoot.add(panels); levelRoot.add(strips);
  if(dyn){
    dyn.push((t)=>{
      panelMat.opacity = .09 + .05 * (.5 + .5 * Math.sin(t * 2.8 + (opts.phase || 0)));
      stripMat.color.setHSL(.55, .85, .5 + .12 * Math.sin(t * 3.4 + (opts.phase || 0)));
    });
  }
}

/* Контрольный пост Combine над дорогой: пилоны, балка, сканер. */
function addCombineCheckpoint(pathFn, t, dyn){
  const p = pathFn(t), tg = loopTangent(pathFn, t);
  const yaw = Math.atan2(tg.x, tg.z);
  const grp = new THREE.Group();
  grp.position.set(p.x, 0, p.z);
  grp.rotation.y = yaw;
  const dark = new THREE.MeshStandardMaterial({ color:0x252d36, roughness:.55, metalness:.45 });
  const glow = new THREE.MeshStandardMaterial({ color:0x63d4ff, emissive:0x1f7ea8, emissiveIntensity:1.3, roughness:.4 });
  for(const sx of [-1, 1]){
    addSolid(p.x + sx * 9.4 * tg.z, 6.5, p.z - sx * 9.4 * tg.x, 1.1, 13, 1.1, yaw);
  }
  grp.add(spawnAsset('city17_checkpoint', {}, (g)=>{
    for(const sx of [-1, 1]){
      const pillar = new THREE.Mesh(new THREE.BoxGeometry(1.0, 13, 1.0), dark);
      pillar.position.set(sx * 9.4, 6.5, 0); pillar.castShadow = true; g.add(pillar);
      const strip = new THREE.Mesh(new THREE.BoxGeometry(.12, 10, .12), glow);
      strip.position.set(sx * 9.4 - sx * .55, 6.4, 0); g.add(strip);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(20.2, 1.0, 1.2), dark);
    beam.position.y = 12.5; beam.castShadow = true; g.add(beam);
  }));
  const panel = new THREE.Mesh(new THREE.PlaneGeometry(8.4, 2.1),
    new THREE.MeshBasicMaterial({
      map:makeTextTexture('C17 · КОНТРОЛЬ', 512, 128, '#111820', '#9fe8ff', 'bold 64px sans-serif'),
      transparent:true, side:THREE.DoubleSide,
    }));
  panel.position.set(0, 12.4, .65); grp.add(panel);
  const scanner = new THREE.Group();
  scanner.position.y = 11.4;
  const rod = new THREE.Mesh(new THREE.CylinderGeometry(.06, .06, 1.2, 6), dark);
  rod.position.y = .6; scanner.add(rod);
  const eye = new THREE.Mesh(new THREE.SphereGeometry(.3, 10, 8), glow);
  eye.position.y = 0; scanner.add(eye);
  grp.add(scanner);
  levelRoot.add(grp);
  if(dyn){
    dyn.push((tsec)=>{
      scanner.position.x = Math.sin(tsec * .9 + t * 20) * 5.4;
      eye.scale.setScalar(.8 + .4 * Math.max(0, Math.sin(tsec * 3.2)));
    });
  }
}

/* Бочка с огнём — главный источник света и тепла Равенхольма. */
function addFireBarrel(x, z, opts, dyn){
  opts = opts || {};
  const baseY = opts.y || 0;
  const grp = new THREE.Group();
  grp.position.set(x, baseY, z);
  const rust = new THREE.MeshStandardMaterial({ color:0x4a3126, roughness:.95, metalness:.2 });
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(.56, .6, 1.15, 10), rust);
  barrel.position.y = .58; barrel.castShadow = true; grp.add(barrel);
  for(const yy of [.24, .94]){
    const hoop = new THREE.Mesh(new THREE.TorusGeometry(.58, .045, 5, 12),
      new THREE.MeshStandardMaterial({ color:0x2a211c, roughness:.85, metalness:.35 }));
    hoop.rotation.x = Math.PI / 2; hoop.position.y = yy; grp.add(hoop);
  }
  const coal = new THREE.Mesh(new THREE.CircleGeometry(.46, 12),
    new THREE.MeshBasicMaterial({ color:0xff7a24 }));
  coal.rotation.x = -Math.PI / 2; coal.position.y = 1.16; grp.add(coal);
  const flames = [];
  const flameMats = [
    new THREE.MeshBasicMaterial({ color:0xffb03a, transparent:true, opacity:.92 }),
    new THREE.MeshBasicMaterial({ color:0xff6a1f, transparent:true, opacity:.8 }),
    new THREE.MeshBasicMaterial({ color:0xffe066, transparent:true, opacity:.75 }),
  ];
  for(let i = 0; i < 3; i++){
    const f = new THREE.Mesh(new THREE.ConeGeometry(.22 - i * .04, .9 + i * .18, 7), flameMats[i]);
    f.position.set((rnd() - .5) * .28, 1.55 + i * .1, (rnd() - .5) * .28);
    grp.add(f); flames.push(f);
  }
  let light = null;
  if(opts.light){
    light = new THREE.PointLight(0xff7a2e, 2.4, 28, 1.6);
    light.position.set(0, 1.8, 0); grp.add(light);
  }
  levelRoot.add(grp);
  addSolid(x, baseY + .58, z, 1.1, 1.15, 1.1);
  if(opts.smoke){
    addSteamPlume(x, baseY + 1.4, z,
      { height:5.5, size:.55, count:7, rate:.22, drift:2.2, color:0x6b6259, opacity:.13 }, dyn);
  }
  if(dyn){
    dyn.push((t)=>{
      const flick = .5 + .5 * Math.sin(t * 7.3 + z * .7) * Math.sin(t * 3.1 + x * .4);
      for(let i = 0; i < flames.length; i++){
        const f = flames[i];
        f.scale.setScalar(.8 + .35 * flick + i * .05);
        f.position.y = 1.5 + i * .12 + .1 * Math.sin(t * 6 + i * 2.1);
        f.scale.y = 1.2 + .7 * flick;
      }
      if(light) light.intensity = 1.7 + 1.1 * flick;
    });
  }
}

/* Деревянные дома Равенхольма: двускатные крыши, тёплые окна, трубы. */
const RAVENHOLM_HOUSE_VARIANTS = [
  { key:'house_fachwerk_a', w:8.0, h:8.95, d:8.0 },
  { key:'house_fachwerk_b', w:9.0, h:9.25, d:8.0 },
];
function ravenholmHouseFallback(g, items, V){
  const wallMat = new THREE.MeshStandardMaterial({ color:0x8a7a66, roughness:.96 });
  const roofMat = new THREE.MeshStandardMaterial({ color:0x4a4038, roughness:1 });
  for(const it of items){
    const w = V.w * it.sx, d = V.d * it.sz, h = V.h * it.sy;
    const body = new THREE.Mesh(new THREE.BoxGeometry(w, h * 0.68, d), wallMat);
    body.position.set(it.x, h * 0.34, it.z); body.rotation.y = it.yaw; body.castShadow = true; g.add(body);
    const roof = new THREE.Mesh(makeGableRoofGeo(w * 1.1, d * 1.1, h * 0.32), roofMat);
    roof.position.set(it.x, h * 0.68, it.z); roof.rotation.y = it.yaw; roof.castShadow = true; g.add(roof);
  }
}
function addRavenholmHouses(pathFn, pts, opts){
  opts = opts || {};
  const buckets = RAVENHOLM_HOUSE_VARIANTS.map(() => []);
  const placed = [];
  const chimneys = [];
  const count = opts.count || 44;
  const centre = opts.centre || { x:0, z:18, r:47 };
  for(let i = 0; i < count; i++){
    const t = (i + .37) / count;
    const p = pathFn(t), tg = loopTangent(pathFn, t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z * side, nz = -tg.x * side;
    const off = (opts.offMin || 16) + rnd() * ((opts.offMax || 32) - (opts.offMin || 16));
    const x = p.x + nx * off + tg.x * (rnd() - .5) * 6;
    const z = p.z + nz * off + tg.z * (rnd() - .5) * 6;
    if(Math.hypot(x - centre.x, z - centre.z) < centre.r) continue;
    if(opts.blocked && opts.blocked(x, z)) continue;
    const w = 5.5 + rnd() * 4.5, d = 6 + rnd() * 5.5, h = 3.2 + rnd() * 3.6;
    if(distToRoad(pts, x, z) < Math.hypot(w, d) * .5 + (opts.clear || 9)) continue;
    if(placed.some(o => Math.hypot(x - o.x, z - o.z) < o.r + Math.hypot(w, d) * .5 + 2)) continue;
    const roofH = 2.0 + rnd() * 1.6;
    const yaw = Math.atan2(-nx, -nz) + (rnd() - .5) * .16;
    const vi = i % 2;
    const V = RAVENHOLM_HOUSE_VARIANTS[vi];
    const sy = Math.max(0.72, Math.min(1.18, (h + roofH) / V.h));
    const totalH = V.h * sy;
    const sx = w / V.w, sz = d / V.d;
    buckets[vi].push({ x, y:0, z, sx, sy, sz, yaw });
    addSolid(x, totalH / 2, z, w, totalH, d, yaw);
    placed.push({ x, z, r:Math.hypot(w, d) * .5 + 3 });
    if(rnd() < 0.8){
      const lx = V.w * 0.24 * sx, lz = -V.d * 0.2 * sz;
      const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
      chimneys.push({
        x: x + lx * cyaw + lz * syaw,
        y: totalH * 0.88,
        z: z - lx * syaw + lz * cyaw,
      });
    }
  }
  buckets.forEach((items, vi) => {
    if(!items.length) return;
    const V = RAVENHOLM_HOUSE_VARIANTS[vi];
    addLevelInstancedAsset(V.key, items, (g)=>ravenholmHouseFallback(g, items, V));
  });
  return chimneys;
}

/* Церковь на холме в центре Равенхольма. */
function addRavenholmChurch(cx, cz, dyn){
  const hillMat = new THREE.MeshStandardMaterial({ color:0x343a2e, roughness:1 });
  const hill = new THREE.Mesh(new THREE.CylinderGeometry(38, 46, 5, 28), hillMat);
  hill.position.set(cx, 2.5, cz); hill.receiveShadow = true; levelRoot.add(hill);
  const baseY = 5;
  const windowMat = new THREE.MeshBasicMaterial({ color:0xff9a3c });
  /* Неф, башня, шпиль и окна — GLB на вершине холма; фолбэк — прежние коробки. */
  addLevelAsset('ravenholm_church', { position:[cx, baseY, cz] }, (g)=>{
    const wallMat = new THREE.MeshStandardMaterial({ color:0x8a8374, roughness:.96 });
    const roofMat = new THREE.MeshStandardMaterial({ color:0x3a342e, roughness:1 });
    const goldMat = new THREE.MeshStandardMaterial({ color:0x9a7a32, roughness:.45, metalness:.4 });
    const body = new THREE.Mesh(new THREE.BoxGeometry(16, 10, 26), wallMat);
    body.position.set(0, 5, 3); body.castShadow = true; g.add(body);
    const roof = new THREE.Mesh(makeGableRoofGeo(18, 28.5, 8.5), roofMat);
    roof.position.set(0, 10, 3); roof.castShadow = true; g.add(roof);
    const tower = new THREE.Mesh(new THREE.BoxGeometry(7, 24, 7), wallMat);
    tower.position.set(0, 12, -12); tower.castShadow = true; g.add(tower);
    const spire = new THREE.Mesh(new THREE.ConeGeometry(5.2, 10, 4), roofMat);
    spire.position.set(0, 29, -12); spire.rotation.y = Math.PI / 4; spire.castShadow = true; g.add(spire);
    const crossV = new THREE.Mesh(new THREE.BoxGeometry(.22, 3.4, .22), goldMat);
    crossV.position.set(0, 35.7, -12); g.add(crossV);
    const crossH = new THREE.Mesh(new THREE.BoxGeometry(1.8, .22, .22), goldMat);
    crossH.position.set(0, 36, -12); g.add(crossH);
  });
  addSolid(cx, baseY + 5, cz + 3, 16, 10, 26);
  addSolid(cx, baseY + 12, cz - 12, 7, 24, 7);

  const churchLight = new THREE.PointLight(0xff9a3c, 1.9, 62, 1.4);
  churchLight.position.set(cx, baseY + 9, cz + 3);
  levelRoot.add(churchLight);
  if(dyn){
    dyn.push((t)=>{
      const f = .72 + .2 * Math.sin(t * 1.7) + .08 * Math.sin(t * 6.1);
      windowMat.color.setRGB(1, .56 + .13 * f, .2 + .09 * f);
      churchLight.intensity = 1.4 + .8 * f;
    });
  }
}

/* Кладбище: кресты, надгробия и кованая ограда вокруг церкви. */
function addRavenholmGraveyard(cx, cz, dyn){
  const baseY = 5;
  const stoneMat = new THREE.MeshStandardMaterial({ color:0x6a675e, roughness:.98 });
  const ironMat = new THREE.MeshStandardMaterial({ color:0x2a2c2e, roughness:.65, metalness:.5 });
  const crossCount = 42, stoneCount = 25;
  const crossV = new THREE.InstancedMesh(new THREE.BoxGeometry(.18, 1.5, .18), stoneMat, crossCount);
  const crossH = new THREE.InstancedMesh(new THREE.BoxGeometry(.95, .18, .18), stoneMat, crossCount);
  const stones = new THREE.InstancedMesh(new THREE.BoxGeometry(1.0, 1.25, .24), stoneMat, stoneCount);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1, 1, 1), tr = new THREE.Vector3();
  const e = new THREE.Euler();
  let ci = 0, si = 0;
  for(let guard = 0; guard < 500 && (ci < crossCount || si < stoneCount); guard++){
    const a = rnd() * Math.PI * 2;
    const rad = 12 + rnd() * 19;
    const x = cx + Math.cos(a) * rad, z = cz + Math.sin(a) * rad;
    if(Math.abs(x - cx) < 10 && Math.abs(z - (cz + 3)) < 15) continue;
    e.set((rnd() - .5) * .12, rnd() * Math.PI * 2, (rnd() - .5) * .12);
    q.setFromEuler(e);
    if(ci < crossCount && rnd() < .62){
      tr.set(x, baseY + .75, z); m.compose(tr, q, sc); crossV.setMatrixAt(ci, m);
      tr.set(x, baseY + 1.2, z); m.compose(tr, q, sc); crossH.setMatrixAt(ci, m);
      ci++;
    } else if(si < stoneCount){
      tr.set(x, baseY + .62, z); m.compose(tr, q, sc); stones.setMatrixAt(si, m);
      si++;
    }
  }
  crossV.count = ci; crossH.count = ci; stones.count = si;
  crossV.instanceMatrix.needsUpdate = crossH.instanceMatrix.needsUpdate = stones.instanceMatrix.needsUpdate = true;
  levelRoot.add(crossV); levelRoot.add(crossH); levelRoot.add(stones);

  /* Ограда по краю холма. */
  const postGeo = new THREE.BoxGeometry(.12, 2.2, .12);
  const railGeo = new THREE.BoxGeometry(1, 1, 1);
  const segments = 40;
  const posts = new THREE.InstancedMesh(postGeo, ironMat, segments);
  const rails = new THREE.InstancedMesh(railGeo, ironMat, segments * 2);
  const ringPts = [];
  for(let i = 0; i < segments; i++){
    const a = i / segments * Math.PI * 2;
    ringPts.push({
      x: cx + Math.cos(a) * 33.5,
      z: cz + Math.sin(a) * 33.5,
      yaw: Math.atan2(-Math.sin(a), Math.cos(a)),
    });
  }
  ringPts.forEach((p, i)=>{
    q.setFromAxisAngle(Y_AXIS, p.yaw);
    tr.set(p.x, baseY + 1.1, p.z); m.compose(tr, q, sc); posts.setMatrixAt(i, m);
    const b = ringPts[(i + 1) % segments];
    const dx = b.x - p.x, dz = b.z - p.z, len = Math.hypot(dx, dz);
    const my = (p.x + b.x) / 2, mz = (p.z + b.z) / 2;
    const ryaw = Math.atan2(dx, dz);
    q.setFromAxisAngle(Y_AXIS, ryaw);
    for(let k = 0; k < 2; k++){
      tr.set(my, baseY + .55 + k * .95, mz); sc.set(.08, .1, len);
      m.compose(tr, q, sc); rails.setMatrixAt(i * 2 + k, m);
    }
  });
  posts.instanceMatrix.needsUpdate = rails.instanceMatrix.needsUpdate = true;
  levelRoot.add(posts); levelRoot.add(rails);

  if(dyn){
    addFireBarrel(cx + 27, cz + 9, { y:baseY, light:false, smoke:true }, dyn);
    addFireBarrel(cx - 28, cz - 6, { y:baseY, light:false, smoke:true }, dyn);
  }
}

/* Заборы вдоль дороги Равенхольма. */
function addRavenholmFences(pathFn, pts){
  const postGeo = new THREE.BoxGeometry(.13, 1.15, .13);
  const railGeo = new THREE.BoxGeometry(.08, .1, 2.1);
  const mat = new THREE.MeshStandardMaterial({ color:0x5a4836, roughness:1 });
  const posts = [], rails = [];
  const runs = 36;
  for(let i = 0; i < runs; i++){
    const t = (i + .53) / runs, p = pathFn(t), tg = loopTangent(pathFn, t);
    const side = (i % 2) ? 1 : -1;
    const nx = tg.z * side, nz = -tg.x * side;
    const bx = p.x + nx * 8.6, bz = p.z + nz * 8.6;
    if(distToRoad(pts, bx, bz) < 6.5) continue;
    const yaw = Math.atan2(tg.x, tg.z);
    const segs = 3 + (rnd() * 4 | 0);
    for(let s = 0; s < segs; s++){
      const u = (s - (segs - 1) / 2) * 2.1;
      const x = bx + tg.x * u, z = bz + tg.z * u;
      posts.push({ x, z, yaw });
      if(s < segs - 1){
        const rx = x + tg.x * 1.05, rz = z + tg.z * 1.05;
        rails.push({ x:rx, z:rz, yaw, y:.55 });
        rails.push({ x:rx, z:rz, yaw, y:.95 });
      }
    }
  }
  const mkInst = (geo, list, isPost) => {
    const inst = new THREE.InstancedMesh(geo, mat, list.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(1, 1, 1), tr = new THREE.Vector3();
    list.forEach((o, i)=>{
      q.setFromAxisAngle(Y_AXIS, o.yaw);
      tr.set(o.x, isPost ? .57 : o.y, o.z);
      m.compose(tr, q, sc); inst.setMatrixAt(i, m);
    });
    inst.instanceMatrix.needsUpdate = true;
    levelRoot.add(inst);
  };
  mkInst(postGeo, posts, true);
  mkInst(railGeo, rails, false);
}

/* Лесопилка Равенхольма: сарай с открытым фронтоном и дисковой пилой. */
function addRavenholmSawmill(x, z, yaw, dyn){
  const grp = new THREE.Group();
  grp.position.set(x, 0, z);
  grp.rotation.y = yaw;
  const wood = new THREE.MeshStandardMaterial({ color:0x7a6650, roughness:.96 });
  const woodDark = new THREE.MeshStandardMaterial({ color:0x3f342a, roughness:1 });
  const roofMat = new THREE.MeshStandardMaterial({ color:0x3a3028, roughness:1 });
  const bladeMat = new THREE.MeshStandardMaterial({ color:0xb9c4ce, roughness:.3, metalness:.75 });
  /* Корпус пилорамы и штабель — GLB; вывеска, диск и свет остаются динамическими. */
  grp.add(spawnAsset('ravenholm_sawmill', {}, (g)=>{
    const body = new THREE.Mesh(new THREE.BoxGeometry(14, 5.5, 9), wood);
    body.position.y = 2.75; body.castShadow = true; body.receiveShadow = true; g.add(body);
    const roof = new THREE.Mesh(makeGableRoofGeo(16, 10, 3.6), roofMat);
    roof.position.y = 5.5; roof.castShadow = true; g.add(roof);
    const opening = new THREE.Mesh(new THREE.PlaneGeometry(7, 3.2),
      new THREE.MeshStandardMaterial({ color:0x120e0b, roughness:1 }));
    opening.position.set(0, 1.9, 4.52); g.add(opening);
  }));
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(6.4, 1.3),
    new THREE.MeshBasicMaterial({
      map:makeTextTexture('ПИЛОРАМА', 256, 64, '#1a120c', '#ffb45a', 'bold 44px sans-serif'),
      transparent:true, side:THREE.DoubleSide,
    }));
  sign.position.set(0, 6.8, 5.06); grp.add(sign);
  /* Вращающаяся пила перед проёмом. */
  const spin = new THREE.Group();
  spin.position.set(2.8, 2.6, 4.85);
  const disc = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.5, .12, 20), bladeMat);
  disc.rotation.x = Math.PI / 2; disc.castShadow = true; spin.add(disc);
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(.2, .2, .28, 10), woodDark);
  hub.rotation.x = Math.PI / 2; spin.add(hub);
  for(let i = 0; i < 12; i++){
    const tooth = new THREE.Mesh(new THREE.BoxGeometry(.2, .18, .13), bladeMat);
    const a = i / 12 * Math.PI * 2;
    tooth.position.set(Math.cos(a) * 1.56, Math.sin(a) * 1.56, 0);
    tooth.rotation.z = a; spin.add(tooth);
  }
  grp.add(spin);
  /* Штабель брёвен уже в GLB; здесь остаются опилки. */
  const dust = new THREE.Mesh(new THREE.ConeGeometry(1.2, .5, 12),
    new THREE.MeshStandardMaterial({ color:0xc9a86a, roughness:1 }));
  dust.position.set(2.8, .25, 3.0); grp.add(dust);
  /* Тёплый свет из проёма: пилорама работает даже ночью. */
  const workLight = new THREE.PointLight(0xffa54a, 1.5, 20, 1.6);
  workLight.position.set(0, 3.0, 3.7); grp.add(workLight);
  levelRoot.add(grp);
  addSolid(x, 2.75, z, 14, 5.5, 9, yaw);
  if(dyn) dyn.push((t)=>{ spin.rotation.z = t * 5.5; });
}

/* Колодец, поленницы и старые телеги вдоль деревенской дороги. */
function addRavenholmProps(pathFn, pts){
  const wood = new THREE.MeshStandardMaterial({ color:0x5a4632, roughness:1 });
  const stone = new THREE.MeshStandardMaterial({ color:0x77746a, roughness:.98 });
  const spots = [[.07, -1], [.21, 1], [.36, -1], [.58, 1], [.77, -1], [.91, 1]];
  for(const [u, side] of spots){
    const p = pathFn(u), tg = loopTangent(pathFn, u);
    const x = p.x + tg.z * side * 10.6, z = p.z - tg.x * side * 10.6;
    if(distToRoad(pts, x, z) < 9.5) continue;
    const grp = new THREE.Group();
    grp.position.set(x, 0, z);
    grp.rotation.y = Math.atan2(tg.x, tg.z);
    for(let layer = 0; layer < 3; layer++){
      for(let k = 0; k < 2; k++){
        const log = new THREE.Mesh(new THREE.CylinderGeometry(.2, .2, 2.6, 7), wood);
        log.rotation.z = Math.PI / 2;
        log.position.set(0, .22 + layer * .4, (k - .5) * .46);
        log.castShadow = true; grp.add(log);
      }
    }
    levelRoot.add(grp);
  }
  /* Телеги у домов. */
  for(const [u, side] of [[.33, -1], [.70, 1]]){
    const p = pathFn(u), tg = loopTangent(pathFn, u);
    const x = p.x + tg.z * side * 9.8, z = p.z - tg.x * side * 9.8;
    const yaw = Math.atan2(tg.x, tg.z) + (side > 0 ? Math.PI : 0);
    const v = makeVehicle('cart', { color:0x4a3a2c, accent:0x2a211b, detail:false, shadow:true });
    v.grp.position.set(x, .04, z);
    v.grp.rotation.y = yaw;
    levelRoot.add(v.grp);
    addSolid(x, .04 + v.dims.h / 2, z, v.dims.w, v.dims.h, v.dims.len, yaw);
  }
  /* Колодец у южной петли. */
  const wp = pathFn(.55), wtg = loopTangent(pathFn, .55);
  const wx = wp.x + wtg.z * 11.2, wz = wp.z - wtg.x * 11.2;
  const well = new THREE.Group();
  well.position.set(wx, 0, wz);
  const ring = new THREE.Mesh(new THREE.CylinderGeometry(1.45, 1.55, 1.0, 14), stone);
  ring.position.y = .5; ring.castShadow = true; well.add(ring);
  for(const sx of [-1, 1]){
    const post = new THREE.Mesh(new THREE.BoxGeometry(.16, 2.6, .16), wood);
    post.position.set(sx * 1.15, 1.3, 0); post.castShadow = true; well.add(post);
  }
  const wellRoof = new THREE.Mesh(makeGableRoofGeo(3.1, 2.2, 1.2),
    new THREE.MeshStandardMaterial({ color:0x3a3028, roughness:1 }));
  wellRoof.position.y = 2.5; wellRoof.castShadow = true; well.add(wellRoof);
  levelRoot.add(well);
  addSolid(wx, .5, wz, 2.9, 1.0, 2.9);
}

/* --- спортивное оформление трасс FPV --- */
function closestSportT(sport, x, z){
  let best = 0, bd = Infinity;
  for(let i = 0; i < 1800; i++){
    const p = sport.point(i / 1800);
    const d = (p.x - x) * (p.x - x) + (p.z - z) * (p.z - z);
    if(d < bd){ bd = d; best = i / 1800; }
  }
  return best;
}
/* Идеальная гоночная линия: общий рендерер для спортивных и остальных трасс.
   Для Сити-17 и Равенхольма берём уже существующую спортивную кривую, для
   остальных — расчёт по воротам (public/race-line.js). */
const raceLineCache = new Map();
function raceLineFor(lv){
  if(!lv || !lv.race) return null;
  if(lv.raceId === 'city17') return { curve:CITY17_SPORT.curve, closed:true };
  if(lv.raceId === 'ravenholm') return { curve:RAVENHOLM_SPORT.curve, closed:true };
  if(lv.raceId && raceLineCache.has(lv.raceId)) return raceLineCache.get(lv.raceId);
  const hasLand = (lv.gates || []).some(g => g && g.type === 'land');
  const solids = [];
  if(Array.isArray(lv.obstacles)) for(const o of lv.obstacles) solids.push(o);
  for(const o of trackSolids) solids.push(o);
  for(const o of stadiumSolids) solids.push(o);
  let bounds = null;
  if(lv.map === 'stadium' && !lv.terrain){
    bounds = {
      minX:ST_CX - ST_HW + 1.5, maxX:ST_CX + ST_HW - 1.5,
      minZ:ST_CZ - ST_HD + 1.5, maxZ:ST_CZ + ST_HD - 1.5,
    };
  }
  const line = buildRaceLine({
    gates: lv.gates,
    start: lv.start,
    terrain: terrainFn,
    solids,
    trees: forestTrees,
    bounds,
    maxDeviation: hasLand ? 3.6 : 2.4,
  });
  if(lv.raceId && line) raceLineCache.set(lv.raceId, line);
  return line;
}
function addRaceLine(line, color){
  if(!line) return;
  /* Небезопасную линию (касается коллайдера/рельефа) не рисуем как идеал. */
  if(Number(line.blocked) > 0){
    console.warn('[raceline] линия заблокирована: blocked=' + line.blocked);
    return;
  }
  let curve = line.curve || null;
  if(!curve && Array.isArray(line.points) && line.points.length >= 3){
    const vecs = line.points.map(p => new THREE.Vector3(p[0], p[1], p[2]));
    curve = new THREE.CatmullRomCurve3(vecs, line.closed !== false, 'centripetal');
    curve.arcLengthDivisions = 2400;
    curve.updateArcLengths();
  }
  if(!curve) return;
  const closed = line.closed !== false;
  const outer = new THREE.Mesh(
    new THREE.TubeGeometry(curve, 760, .24, 4, closed),
    new THREE.MeshBasicMaterial({ color, transparent:true, opacity:.10, depthWrite:false, blending:THREE.AdditiveBlending })
  );
  const inner = new THREE.Mesh(
    new THREE.TubeGeometry(curve, 980, .075, 4, closed),
    new THREE.MeshBasicMaterial({ color, transparent:true, opacity:.82, depthWrite:false })
  );
  outer.frustumCulled = false; inner.frustumCulled = false;
  levelRoot.add(outer); levelRoot.add(inner);
}
function buildSportStartArch(sport, color, theme){
  const t = 0, p = sport.point(t), tg = sport.tangent(t);
  const yaw = Math.atan2(tg.x, tg.z);
  const H = p.y + 5.4, W = 15.2;
  const grp = new THREE.Group();
  grp.position.set(p.x, 0, p.z); grp.rotation.y = yaw;
  const mat = new THREE.MeshStandardMaterial({
    color:color, roughness:theme === 'wood' ? .9 : .58,
    metalness:theme === 'wood' ? .05 : .35,
  });
  const oldArch = (fb)=>{
    for(const sx of [-1, 1]){
      const post = new THREE.Mesh(new THREE.BoxGeometry(.55, H, .55), mat);
      post.position.set(sx * W / 2, H / 2, 0); post.castShadow = true; fb.add(post);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(W + .6, .5, .5), mat);
    beam.position.y = p.y + 4.4; beam.castShadow = true; fb.add(beam);
  };
  /* Тематическая GLB-арка построена под высоту дороги 7 м (Сити-17) и 6 м
     (Равенхольм); при другом p.y остаётся процедурный вариант. */
  const archKey = theme === 'wood' ? 'start_arch_sport_ravenholm' : 'start_arch_sport_city17';
  const archBaseY = theme === 'wood' ? 6 : 7;
  if(Math.abs(p.y - archBaseY) < 0.05) grp.add(spawnAsset(archKey, {}, oldArch));
  else oldArch(grp);
  const banner = new THREE.Mesh(
    new THREE.PlaneGeometry(W - .4, 1.2),
    new THREE.MeshBasicMaterial({
      map:makeTextTexture('СТАРТ · ФИНИШ', 512, 96, '#0d1117', '#ffe066', 'bold 54px sans-serif'),
      transparent:true, side:THREE.DoubleSide,
    })
  );
  banner.position.set(0, p.y + 3.55, .3); banner.rotation.y = Math.PI; grp.add(banner);
  levelRoot.add(grp);
  const nx = tg.z, nz = -tg.x;
  for(const sx of [-1, 1]){
    addSolid(p.x + nx * sx * W / 2, H / 2, p.z + nz * sx * W / 2, .65, H, .65, yaw);
  }
}
function addSportSign(sport, t, text, color, side, offset){
  const p = sport.point(t), tg = sport.tangent(t);
  const sd = side || 1, off = offset || 9;
  const nx = tg.z * sd, nz = -tg.x * sd;
  addBillboard(text, p.x + nx * off, p.y + 3.2, p.z + nz * off,
    Math.atan2(-nx, -nz), color, '#090f16');
}
/* Знак, плоскость которого перпендикулярна траектории: пилот видит его
   анфас, а не сбоку. */
function addSportSignPerp(sport, t, text, color, opts){
  const o = opts || {};
  const p = sport.point(t), tg = sport.tangent(t);
  const yaw = Math.atan2(tg.x, tg.z) + Math.PI;
  const nx = tg.z, nz = -tg.x;
  const side = o.side || 0;
  addBillboard(text, p.x + nx * side, p.y + (o.dy != null ? o.dy : 4.8),
    p.z + nz * side, yaw, color, '#090f16');
}
function addSportCube(sport, t, size, theme, dyn){
  const p = sport.point(t), tg = sport.tangent(t);
  const yaw = Math.atan2(tg.x, tg.z);
  const grp = new THREE.Group();
  grp.position.set(p.x, p.y, p.z); grp.rotation.y = yaw;
  const s = size, b = .38;
  const frameMat = new THREE.MeshStandardMaterial({
    color:theme.frame, roughness:.45, metalness:.55,
    emissive:theme.edge, emissiveIntensity:.12,
  });
  const edgeMat = new THREE.MeshBasicMaterial({ color:theme.edge });
  const addBeam = (x, y, z, w, h, d)=>{
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), frameMat);
    m.position.set(x, y, z); m.castShadow = true; grp.add(m);
  };
  for(const sx of [-1, 1]) for(const sz of [-1, 1]) addBeam(sx*s/2, 0, sz*s/2, b, s, b);
  for(const sy of [-1, 1]) for(const sz of [-1, 1]) addBeam(0, sy*s/2, sz*s/2, s, b, b);
  for(const sx of [-1, 1]) for(const sy of [-1, 1]) addBeam(sx*s/2, sy*s/2, 0, b, b, s);
  const faceMat = new THREE.MeshBasicMaterial({
    color:theme.face, transparent:true, opacity:.045, side:THREE.DoubleSide, depthWrite:false,
  });
  const faceGeo = new THREE.PlaneGeometry(s, s);
  for(const [px, py, pz, rx, ry] of [
    [ s/2, 0, 0, 0, Math.PI/2], [-s/2, 0, 0, 0, Math.PI/2],
    [0, s/2, 0, Math.PI/2, 0], [0, -s/2, 0, Math.PI/2, 0],
    [0, 0, s/2, 0, 0], [0, 0, -s/2, 0, 0],
  ]){
    const f = new THREE.Mesh(faceGeo, faceMat);
    f.position.set(px, py, pz); f.rotation.set(rx, ry, 0); grp.add(f);
  }
  for(const sx of [-1, 1]) for(const sy of [-1, 1]) for(const sz of [-1, 1]){
    const c = new THREE.Mesh(new THREE.SphereGeometry(.24, 8, 6), edgeMat);
    c.position.set(sx*s/2, sy*s/2, sz*s/2); grp.add(c);
  }
  levelRoot.add(grp);
  /* Коллайдеры рёбер, чтобы куб был настоящим препятствием. */
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const wlocal = (lx, ly, lz)=>({ x:p.x + lx*cy + lz*sy, y:p.y + ly, z:p.z - lx*sy + lz*cy });
  for(const sx of [-1, 1]) for(const sz of [-1, 1]){
    const q = wlocal(sx*s/2, 0, sz*s/2);
    addSolid(q.x, q.y, q.z, b, s, b, yaw);
  }
  for(const sy of [-1, 1]) for(const sz of [-1, 1]){
    const q = wlocal(0, sy*s/2, sz*s/2);
    addSolid(q.x, q.y, q.z, s, b, b, yaw);
  }
  for(const sx of [-1, 1]) for(const sy of [-1, 1]){
    const q = wlocal(sx*s/2, sy*s/2, 0);
    addSolid(q.x, q.y, q.z, b, b, s, yaw);
  }
  if(dyn){
    dyn.push((t)=>{
      const k = .55 + .45 * Math.max(0, Math.sin(t * 2.4 + p.x * .1));
      edgeMat.color.setHex(theme.edge);
      faceMat.opacity = .025 + .03 * k;
    });
  }
}
function addSportSpiralRig(cx, cz, r, y0, y1, theme, dyn){
  const top = Math.max(y0, y1);
  const mastH = top + 5;
  const frameMat = new THREE.MeshStandardMaterial({
    color:theme.frame, roughness:theme.wood ? .9 : .45, metalness:theme.wood ? .05 : .55,
  });
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(.55, .9, mastH, 8), frameMat);
  mast.position.set(cx, mastH / 2, cz); mast.castShadow = true; levelRoot.add(mast);
  addSolid(cx, mastH / 2, cz, 1.4, mastH, 1.4);
  /* Синие линии спиралей можно спутать с траекторией — для Сити-17
     оставляем только мачту, без колец и спиральной направляющей. */
  if(theme.lines === false) return;
  const ringMat = new THREE.MeshBasicMaterial({
    color:theme.edge, transparent:true, opacity:.55, depthWrite:false,
  });
  for(let i = 0; i < 6; i++){
    const yy = y0 + (y1 - y0) * i / 5;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(r + 1.9, .13, 6, 28), ringMat);
    ring.rotation.x = Math.PI / 2; ring.position.set(cx, yy, cz); levelRoot.add(ring);
  }
  const pts = [], turns = 1.5, steps = 90;
  for(let i = 0; i <= steps; i++){
    const a = i / steps * turns * Math.PI * 2;
    pts.push(new THREE.Vector3(
      cx + Math.cos(a) * (r + 2.7),
      y0 + (y1 - y0) * i / steps,
      cz + Math.sin(a) * (r + 2.7)
    ));
  }
  const helix = new THREE.Mesh(
    new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts, false, 'catmullrom', .3), 180, .10, 4, false),
    ringMat
  );
  levelRoot.add(helix);
  if(dyn){
    dyn.push((t)=>{ ringMat.opacity = .38 + .25 * (.5 + .5 * Math.sin(t * 1.8 + cx * .02)); });
  }
}
function addSportSupports(sport, tList, theme){
  const mat = new THREE.MeshStandardMaterial({
    color:theme.frame, roughness:theme.wood ? .95 : .5, metalness:theme.wood ? .05 : .4,
  });
  for(const t of tList){
    const p = sport.point(t);
    if(p.y < 12) continue;
    const h = p.y - 3.6;
    const yaw = Math.atan2(sport.tangent(t).x, sport.tangent(t).z);
    const pylon = new THREE.Mesh(new THREE.BoxGeometry(.55, h, .55), mat);
    pylon.position.set(p.x, h / 2, p.z); pylon.castShadow = true; levelRoot.add(pylon);
    const cap = new THREE.Mesh(new THREE.BoxGeometry(2.8, .28, .5), mat);
    cap.position.set(p.x, h, p.z); cap.rotation.y = yaw; levelRoot.add(cap);
    addSolid(p.x, h / 2, p.z, .65, h, .65, yaw);
  }
}

/* --- европейская застройка вдоль канала --- */
const EUROPEAN_ROW_VARIANTS = [
  { key:'house_stone', w:8.0, h:15.25, d:9.0 },
  { key:'house_fachwerk_b', w:9.0, h:9.25, d:8.0 },
];
function addEuropeanRow(cx, cz, dx, dz, count, spacing, yaw, opts){
  opts = opts || {};
  const buckets = EUROPEAN_ROW_VARIANTS.map(() => []);
  const roofMat = new THREE.MeshStandardMaterial({ color:opts.roof || 0x4a3a32, roughness:1 });
  for(let i = 0; i < count; i++){
    const off = (i - (count - 1) / 2) * spacing;
    const x = cx + dx * off, z = cz + dz * off;
    const w = Math.max(5, spacing - 1.4), d = (opts.depth || 10) + rnd() * 3;
    const h = (opts.hMin || 12) + rnd() * ((opts.hMax || 22) - (opts.hMin || 12));
    const vi = h < 14 ? 1 : 0;
    const V = EUROPEAN_ROW_VARIANTS[vi];
    const sy = Math.max(0.82, Math.min(1.35, h / V.h));
    const totalH = V.h * sy;
    buckets[vi].push({ x, y:0, z, sx:w / V.w, sy, sz:d / V.d, yaw });
    addSolid(x, totalH / 2, z, w, totalH, d, yaw);
  }
  buckets.forEach((items, vi) => {
    if(!items.length) return;
    const V = EUROPEAN_ROW_VARIANTS[vi];
    addLevelInstancedAsset(V.key, items, (g)=>{
      const wallMat = new THREE.MeshStandardMaterial({ color:0x8a7d6c, roughness:.9 });
      for(const it of items){
        const w = V.w * it.sx, d = V.d * it.sz, h = V.h * it.sy;
        const body = new THREE.Mesh(new THREE.BoxGeometry(w, h * .8, d), wallMat);
        body.position.set(it.x, h * .4, it.z); body.rotation.y = it.yaw; body.castShadow = true; g.add(body);
        const roof = new THREE.Mesh(makeGableRoofGeo(w * 1.1, d * 1.1, h * .2), roofMat);
        roof.position.set(it.x, h * .8, it.z); roof.rotation.y = it.yaw; roof.castShadow = true; g.add(roof);
      }
    });
  });
}

/* --- канал Water Hazard: вода, бетонные стенки, мосты и баржа --- */
function addCityCanal(dyn){
  const cx = -155, z0 = -110, z1 = 100, len = z1 - z0, midz = (z0 + z1) / 2;
  const waterTex = makeWaterTexture();
  waterTex.repeat.set(3, 24);
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(16, len),
    new THREE.MeshStandardMaterial({
      map:waterTex, color:0x8fb8c0, roughness:.28, metalness:.18,
      transparent:true, opacity:.86,
    })
  );
  water.rotation.x = -Math.PI / 2; water.position.set(cx, .28, midz); levelRoot.add(water);
  const bottom = new THREE.Mesh(new THREE.PlaneGeometry(18, len),
    new THREE.MeshStandardMaterial({ color:0x122026, roughness:1 }));
  bottom.rotation.x = -Math.PI / 2; bottom.position.set(cx, .06, midz); levelRoot.add(bottom);
  const wallMat = new THREE.MeshStandardMaterial({ color:0x58636c, roughness:.92 });
  for(const sx of [-1, 1]){
    const wall = new THREE.Mesh(new THREE.BoxGeometry(1.5, 2.6, len), wallMat);
    wall.position.set(cx + sx * 8.6, 1.3, midz); wall.castShadow = true; wall.receiveShadow = true; levelRoot.add(wall);
    const pipe = new THREE.Mesh(new THREE.BoxGeometry(.22, .22, len),
      new THREE.MeshStandardMaterial({ color:0x3a444d, roughness:.6, metalness:.4 }));
    pipe.position.set(cx + sx * 7.9, 2.15, midz); levelRoot.add(pipe);
  }
  /* Два моста через канал. */
  for(const bz of [-22, 58]){
    const deck = new THREE.Mesh(new THREE.BoxGeometry(22, .55, 8),
      new THREE.MeshStandardMaterial({ color:0x6a737c, roughness:.9 }));
    deck.position.set(cx, 2.55, bz); deck.castShadow = true; levelRoot.add(deck);
    for(const sz of [-1, 1]){
      const rail = new THREE.Mesh(new THREE.BoxGeometry(22, .16, .16),
        new THREE.MeshStandardMaterial({ color:0x2a333c, roughness:.6, metalness:.5 }));
      rail.position.set(cx, 3.45, bz + sz * 3.7); levelRoot.add(rail);
      for(let i = -4; i <= 4; i++){
        const post = new THREE.Mesh(new THREE.BoxGeometry(.12, 1.0, .12),
          new THREE.MeshStandardMaterial({ color:0x2a333c, roughness:.6, metalness:.5 }));
        post.position.set(cx + i * 2.4, 3.0, bz + sz * 3.7); levelRoot.add(post);
      }
    }
  }
  /* Баржа с контейнером. */
  const barge = new THREE.Group();
  barge.position.set(cx, .45, 30);
  barge.add(spawnAsset('city17_barge', {}, (fb)=>{
    const hull = new THREE.Mesh(new THREE.BoxGeometry(5, 1.4, 14),
      new THREE.MeshStandardMaterial({ color:0x3a444e, roughness:.8, metalness:.2 }));
    hull.position.y = .7; hull.castShadow = true; fb.add(hull);
    const cabin = new THREE.Mesh(new THREE.BoxGeometry(3.6, 2.4, 4),
      new THREE.MeshStandardMaterial({ color:0x8a929c, roughness:.8 }));
    cabin.position.set(0, 2.3, -3.6); fb.add(cabin);
    const crate = new THREE.Mesh(new THREE.BoxGeometry(4, 2.2, 5),
      new THREE.MeshStandardMaterial({ color:0x8a5a2b, roughness:.95 }));
    crate.position.set(0, 2.2, 3.2); fb.add(crate);
  }));
  levelRoot.add(barge);
  if(dyn){
    dyn.push((t)=>{
      waterTex.offset.y = (t * .018) % 1;
      waterTex.offset.x = Math.sin(t * .11) * .012;
      barge.position.y = .45 + Math.sin(t * .8) * .05;
    });
  }
}

/* --- Strider Combine: трёхногий шагоход для городского фона --- */
function makeStrider(x, z, yaw, opts, dyn){
  opts = opts || {};
  const scale = opts.scale || 1;
  const grp = new THREE.Group();
  grp.position.set(x, opts.y || 0, z);
  grp.rotation.y = yaw;
  grp.scale.setScalar(scale);
  const metal = new THREE.MeshStandardMaterial({ color:0x3a4148, roughness:.48, metalness:.55 });
  const dark = new THREE.MeshStandardMaterial({ color:0x20262c, roughness:.55, metalness:.5 });
  const eyeMat = new THREE.MeshBasicMaterial({ color:0xff3b30 });
  const body = new THREE.Group();
  body.position.y = 12.5; grp.add(body);
  /* Детализированный корпус — GLB; ноги и красный глаз остаются анимируемыми. */
  body.add(spawnAsset('city17_strider_body', {}, (fb)=>{
    const hull = new THREE.Mesh(new THREE.BoxGeometry(3.6, 2.6, 7.2), metal);
    hull.castShadow = true; fb.add(hull);
    const head = new THREE.Mesh(new THREE.BoxGeometry(2.2, 1.8, 3.2), dark);
    head.position.set(0, .9, 4.5); head.castShadow = true; fb.add(head);
    const beak = new THREE.Mesh(new THREE.BoxGeometry(1.0, .55, 2.2), dark);
    beak.position.set(0, .85, 6.2); fb.add(beak);
  }));
  const eye = new THREE.Mesh(new THREE.SphereGeometry(.28, 8, 6), eyeMat);
  eye.position.set(0, 1.15, 6.6); body.add(eye);
  const legs = [];
  for(let i = 0; i < 3; i++){
    const a = i * Math.PI * 2 / 3 + .2;
    const hip = new THREE.Group();
    hip.position.set(Math.sin(a) * 2.0, 12.0, Math.cos(a) * 2.2);
    hip.rotation.y = a;
    hip.rotation.x = -.22;
    grp.add(hip);
    const upper = new THREE.Mesh(new THREE.BoxGeometry(.55, 6.5, .55), metal);
    upper.position.y = -3.25; upper.castShadow = true; hip.add(upper);
    const knee = new THREE.Group();
    knee.position.y = -6.5; knee.rotation.x = .38; hip.add(knee);
    const shin = new THREE.Mesh(new THREE.BoxGeometry(.45, 7.0, .45), metal);
    shin.position.y = -3.5; shin.castShadow = true; knee.add(shin);
    const foot = new THREE.Mesh(new THREE.BoxGeometry(.7, .5, 1.25), dark);
    foot.position.set(0, -7.0, .22); knee.add(foot);
    legs.push({ hip, knee, phase:i * 2.1 });
  }
  levelRoot.add(grp);
  if(dyn){
    dyn.push((t)=>{
      const walk = opts.walk;
      let moving = 0;
      if(walk){
        const u = (t * (walk.speed || .03) + (walk.phase || 0)) % 2;
        const k = u < 1 ? u : 2 - u;
        const dir = u < 1 ? 1 : -1;
        const gx = walk.ax + (walk.bx - walk.ax) * k;
        const gz = walk.az + (walk.bz - walk.az) * k;
        grp.position.set(gx, opts.y || 0, gz);
        grp.rotation.y = Math.atan2((walk.bx - walk.ax) * dir, (walk.bz - walk.az) * dir) + (walk.yaw || 0);
        moving = 1;
      }
      for(const l of legs){
        l.hip.rotation.x = -.22 + Math.sin(t * (moving ? 2.6 : 1.1) + l.phase) * (moving ? .16 : .05);
        l.knee.rotation.x = .38 + Math.sin(t * (moving ? 2.6 : 1.1) + l.phase + 1.1) * (moving ? .20 : .06);
      }
      body.position.y = 12.5 + Math.sin(t * 2.2) * .14;
      eyeMat.color.setHex(Math.sin(t * 3.1) > 0 ? 0xff3b30 : 0x551010);
    });
  }
}

/* --- туннели как часть локации (не ворота) --- */
function addTunnelPortal(sport, t, w, h, mat){
  const p = sport.point(t), tg = sport.tangent(t);
  const yaw = Math.atan2(tg.x, tg.z);
  const grp = new THREE.Group();
  grp.position.set(p.x, p.y, p.z); grp.rotation.y = yaw;
  for(const sx of [-1, 1]){
    const post = new THREE.Mesh(new THREE.BoxGeometry(.7, h + 1.2, .7), mat);
    post.position.set(sx * (w / 2 + .5), 0, 0);
    post.castShadow = true; grp.add(post);
  }
  const lintel = new THREE.Mesh(new THREE.BoxGeometry(w + 2.0, .8, .7), mat);
  lintel.position.y = h / 2 + .4; lintel.castShadow = true; grp.add(lintel);
  const sill = new THREE.Mesh(new THREE.BoxGeometry(w + 2.0, .55, .7), mat);
  sill.position.y = -h / 2 - .28; grp.add(sill);
  levelRoot.add(grp);
}
function addTunnelAlongPath(sport, t0, t1, opts){
  opts = opts || {};
  const n = opts.segments || 10;
  const w = opts.width || 10;
  const h = opts.height || 7.4;
  const th = opts.thickness || .5;
  const mat = new THREE.MeshStandardMaterial({ color:opts.color || 0x5a636e, roughness:.92 });
  const lightMat = new THREE.MeshBasicMaterial({ color:opts.light || 0x9fe8ff });
  for(let i = 0; i < n; i++){
    const u0 = t0 + (t1 - t0) * i / n;
    const u1 = t0 + (t1 - t0) * (i + 1) / n;
    const a = sport.point(u0), b = sport.point(u1);
    const mx = (a.x + b.x) / 2, mz = (a.z + b.z) / 2, my = (a.y + b.y) / 2;
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz) + .8;
    const yaw = Math.atan2(dx, dz);
    const grp = new THREE.Group();
    grp.position.set(mx, my, mz); grp.rotation.y = yaw;
    for(const sx of [-1, 1]){
      const wall = new THREE.Mesh(new THREE.BoxGeometry(th, h, len), mat);
      wall.position.set(sx * w / 2, 0, 0); wall.castShadow = true; wall.receiveShadow = true; grp.add(wall);
    }
    const ceiling = new THREE.Mesh(new THREE.BoxGeometry(w, th, len), mat);
    ceiling.position.y = h / 2; ceiling.castShadow = true; grp.add(ceiling);
    const floor = new THREE.Mesh(new THREE.BoxGeometry(w, th, len), mat);
    floor.position.y = -h / 2; grp.add(floor);
    const strip = new THREE.Mesh(new THREE.BoxGeometry(w * .5, .1, .1), lightMat);
    strip.position.y = h / 2 - .15; grp.add(strip);
    levelRoot.add(grp);
    if(opts.piers && i % 2 === 0){
      const floorY = my - h / 2 - .3;
      if(floorY > 1.0){
        const pier = new THREE.Mesh(new THREE.BoxGeometry(.9, floorY, .9), mat);
        pier.position.set(mx, floorY / 2, mz); pier.castShadow = true; levelRoot.add(pier);
      }
    }
  }
  addTunnelPortal(sport, t0, w, h, mat);
  addTunnelPortal(sport, t1, w, h, mat);
}

/* Ответвление канала к туннелю. */
function addCanalBranch(dyn){
  const zc = 43, x0 = -155, x1 = -84, len = x1 - x0, xc = (x0 + x1) / 2;
  const tex = makeWaterTexture();
  tex.repeat.set(10, 3);
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(len, 12),
    new THREE.MeshStandardMaterial({
      map:tex, color:0x8fb8c0, roughness:.28, metalness:.18,
      transparent:true, opacity:.86,
    })
  );
  water.rotation.x = -Math.PI / 2; water.position.set(xc, .3, zc); levelRoot.add(water);
  const wallMat = new THREE.MeshStandardMaterial({ color:0x58636c, roughness:.92 });
  for(const sz of [-1, 1]){
    const wall = new THREE.Mesh(new THREE.BoxGeometry(len, 2.2, 1.2), wallMat);
    wall.position.set(xc, 1.1, zc + sz * 6.6); wall.castShadow = true; wall.receiveShadow = true; levelRoot.add(wall);
  }
  if(dyn){
    dyn.push((t)=>{
      tex.offset.x = (t * .02) % 1;
      tex.offset.y = Math.sin(t * .13) * .02;
    });
  }
}

/* Туннель в самом канале: вода проходит сквозь бетонный портал.
   Это локация, а не ворота; трасса сюда не заходит, поэтому ничего не перекрывает. */
function addCanalTunnel(dyn){
  const cx = -155, z0 = -100, z1 = -60, len = z1 - z0, zc = (z0 + z1) / 2;
  const mat = new THREE.MeshStandardMaterial({ color:0x56616b, roughness:.92 });
  for(const sx of [-1, 1]){
    const wall = new THREE.Mesh(new THREE.BoxGeometry(1.2, 8, len), mat);
    wall.position.set(cx + sx * 9.2, 4, zc); wall.castShadow = true; wall.receiveShadow = true; levelRoot.add(wall);
  }
  const ceiling = new THREE.Mesh(new THREE.BoxGeometry(19.6, .7, len), mat);
  ceiling.position.set(cx, 8.15, zc); ceiling.castShadow = true; levelRoot.add(ceiling);
  const lightMat = new THREE.MeshBasicMaterial({ color:0x9fe8ff });
  for(const zz of [z0 + 8, zc, z1 - 8]){
    const strip = new THREE.Mesh(new THREE.BoxGeometry(.25, .18, 6), lightMat);
    strip.position.set(cx, 7.65, zz); levelRoot.add(strip);
  }
  for(const zz of [z0, z1]){
    for(const sx of [-1, 1]){
      const post = new THREE.Mesh(new THREE.BoxGeometry(.9, 8.8, .9), mat);
      post.position.set(cx + sx * 9.2, 4.4, zz); post.castShadow = true; levelRoot.add(post);
    }
    const lintel = new THREE.Mesh(new THREE.BoxGeometry(20.0, 1.0, .9), mat);
    lintel.position.set(cx, 8.9, zz); lintel.castShadow = true; levelRoot.add(lintel);
  }
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(12, 2.4),
    new THREE.MeshBasicMaterial({
      map:makeTextTexture('КАНАЛ · C17', 512, 96, '#0b131c', '#9fe8ff', 'bold 58px sans-serif'),
      transparent:true, side:THREE.DoubleSide,
    }));
  sign.position.set(cx, 10.2, z1 + .5); levelRoot.add(sign);
  if(dyn){
    dyn.push((t)=>{ lightMat.color.setHSL(.55, .8, .55 + .12 * Math.sin(t * 2.2)); });
  }
}

/* Здание с туннелем: путь проходит сквозь дом, как через портал. */
function addBuildingTunnel(sport, t0, t1){
  addTunnelAlongPath(sport, t0, t1, { width:11, height:7.4, segments:8, color:0x5a636e, light:0xfff0b8 });
  const tm = (t0 + t1) / 2;
  const p = sport.point(tm), tg = sport.tangent(tm);
  const yaw = Math.atan2(tg.x, tg.z);
  const facade = makeCityFacadeTexture();
  const bodyMat = new THREE.MeshStandardMaterial({ map:facade, color:0x8a7a66, roughness:.9 });
  const roofMat = new THREE.MeshStandardMaterial({ color:0x3a3028, roughness:1 });
  const grp = new THREE.Group();
  grp.position.set(p.x, 0, p.z); grp.rotation.y = yaw;
  const W = 39, D = 34, H = 45;
  const sideW = 14, gap = 11, holeBottom = p.y - 3.7, holeTop = p.y + 3.7;
  /* Боковые массивы. */
  for(const sx of [-1, 1]){
    const block = new THREE.Mesh(new THREE.BoxGeometry(sideW, H, D), bodyMat);
    block.position.set(sx * (gap / 2 + sideW / 2), H / 2, 0);
    block.castShadow = true; block.receiveShadow = true; grp.add(block);
  }
  /* Массив под туннелем и над ним. */
  const bottom = new THREE.Mesh(new THREE.BoxGeometry(gap, holeBottom, D), bodyMat);
  bottom.position.set(0, holeBottom / 2, 0); bottom.castShadow = true; bottom.receiveShadow = true; grp.add(bottom);
  const top = new THREE.Mesh(new THREE.BoxGeometry(W, H - holeTop, D), bodyMat);
  top.position.set(0, holeTop + (H - holeTop) / 2, 0); top.castShadow = true; top.receiveShadow = true; grp.add(top);
  const roof = new THREE.Mesh(new THREE.BoxGeometry(W + 1, .6, D + 1), roofMat);
  roof.position.y = H + .3; roof.castShadow = true; grp.add(roof);
  /* Вывеска над порталом. */
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(10, 2),
    new THREE.MeshBasicMaterial({
      map:makeTextTexture('ТОННЕЛЬ · C17', 512, 96, '#111820', '#9fe8ff', 'bold 58px sans-serif'),
      transparent:true, side:THREE.DoubleSide,
    }));
  sign.position.set(0, holeTop + 2.4, D / 2 + .35); grp.add(sign);
  levelRoot.add(grp);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const wlocal = (lx, ly, lz)=>({ x:p.x + lx * cy + lz * sy, y:ly, z:p.z - lx * sy + lz * cy });
  for(const sx of [-1, 1]){
    const q = wlocal(sx * (gap / 2 + sideW / 2), H / 2, 0);
    addSolid(q.x, q.y, q.z, sideW, H, D, yaw);
  }
  let q = wlocal(0, holeBottom / 2, 0);
  addSolid(q.x, q.y, q.z, gap, holeBottom, D, yaw);
  q = wlocal(0, holeTop + (H - holeTop) / 2, 0);
  addSolid(q.x, q.y, q.z, W, H - holeTop, D, yaw);
}

/* Городские бордюры вдоль дороги: узкие бетонные полосы по краям. */
function addRoadCurbs(pathFn, opts){
  opts = opts || {};
  const n = opts.segments || 150;
  const off = opts.offset || 5.45;
  const curbMat = new THREE.MeshStandardMaterial({
    color:opts.color || 0x8d96a0, roughness:.92,
  });
  const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), curbMat, n * 2);
  inst.receiveShadow = true;
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
  let k = 0;
  for(let i = 0; i < n; i++){
    const t = (i + .5) / n;
    const p = pathFn(t), tg = loopTangent(pathFn, t);
    const pa = pathFn(t - .4 / n), pb = pathFn(t + .4 / n);
    const len = Math.hypot(pb.x - pa.x, pb.z - pa.z) * 1.04;
    const yaw = Math.atan2(tg.x, tg.z);
    q.setFromAxisAngle(Y_AXIS, yaw);
    for(const side of [-1, 1]){
      const x = p.x + tg.z * side * off, z = p.z - tg.x * side * off;
      tr.set(x, opts.y != null ? opts.y : .11, z);
      sc.set(opts.w || .22, opts.h || .16, Math.max(.4, len));
      m.compose(tr, q, sc); inst.setMatrixAt(k++, m);
    }
  }
  inst.count = k; inst.instanceMatrix.needsUpdate = true;
  levelRoot.add(inst);
}

/* Пешеходные переходы: белые полосы поперёк дороги. */
function addCrosswalks(pathFn, tList){
  const stripes = 6;
  const inst = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color:0xd9e0e6, roughness:.78 }),
    tList.length * stripes
  );
  inst.receiveShadow = true;
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
  let k = 0;
  for(const t of tList){
    const p = pathFn(t), tg = loopTangent(pathFn, t);
    const yaw = Math.atan2(tg.x, tg.z);
    q.setFromAxisAngle(Y_AXIS, yaw);
    for(let s = 0; s < stripes; s++){
      const along = (s - (stripes - 1) / 2) * 1.25;
      tr.set(p.x + tg.x * along, .137, p.z + tg.z * along);
      /* local X — поперёк дороги, local Z — вдоль неё. */
      sc.set(9.8, .02, .58);
      m.compose(tr, q, sc); inst.setMatrixAt(k++, m);
    }
  }
  inst.instanceMatrix.needsUpdate = true;
  levelRoot.add(inst);
}

/* Припаркованные у тротуара машины: стоят на земле, а не висят в воздухе. */
function addParkedCars(pathFn, list){
  for(const item of list){
    const p = pathFn(item.t), tg = loopTangent(pathFn, item.t);
    const off = item.off || 6.75;
    const side = item.side || 1;
    const x = p.x + tg.z * side * off;
    const z = p.z - tg.x * side * off;
    const yaw = Math.atan2(tg.x, tg.z) + (item.dir ? Math.PI : 0) + (rnd() - .5) * .06;
    const type = item.type || 'car';
    const opt = {
      color:item.color || 0x4a5360,
      accent:item.accent || 0x2b323a,
      detail:!!item.detail,
      shadow:true,
    };
    const key = ({ car:'parked_car', van:'parked_van', boxTruck:'parked_boxtruck' })[type];
    if(key){
      const dims = ({ car:{len:4.1,w:1.78,h:1.38}, van:{len:4.9,w:2.0,h:2.15}, boxTruck:{len:6.2,w:2.25,h:2.95} })[type];
      addLevelAsset(key, { position:[x, .14, z], yaw }, (fb)=>{ fb.add(makeVehicle(type, opt).grp); });
      addSolid(x, .14 + dims.h / 2, z, dims.w, dims.h, dims.len, yaw);
    } else {
      const v = makeVehicle(type, opt);
      v.grp.position.set(x, .14, z);
      v.grp.rotation.y = yaw;
      levelRoot.add(v.grp);
      addSolid(x, .14 + v.dims.h / 2, z, v.dims.w, v.dims.h, v.dims.len, yaw);
    }
  }
}

function buildCity17(){
  seed = 170017;
  const pts = trackLoopPoints(city17Path, 280);
  buildTrackBackdrop(0x2f363e, .02);
  const pavement = new THREE.Mesh(
    new THREE.PlaneGeometry(460, 460),
    new THREE.MeshStandardMaterial({ map:makePavementTexture(), roughness:.95 })
  );
  pavement.material.map.repeat.set(30, 30);
  pavement.rotation.x = -Math.PI / 2; pavement.position.y = .03;
  pavement.receiveShadow = true; levelRoot.add(pavement);
  buildLoopRoad(city17Path, 7.4, .08, 0x626b76, null, 0);
  buildLoopRoad(city17Path, 5.2, .12, 0x3b434d, makeCityRoadTexture(), .4);
  buildSportStartArch(CITY17_SPORT, 0x2b333d, 'metal');
  addRoadCurbs(city17Path);
  addCrosswalks(city17Path, [.12, .38, .64, .88]);

  const dyn = [], dynSolids = [];
  /* Центральная площадь под стартом и кубом. */
  const plaza = new THREE.Mesh(new THREE.CylinderGeometry(25, 25, .1, 36),
    new THREE.MeshStandardMaterial({ color:0x59616b, roughness:.85 }));
  plaza.position.y = .08; plaza.receiveShadow = true; levelRoot.add(plaza);
  const plazaTex = makeTextTexture('17', 256, 256, null, '#7fa8c0', 'bold 200px sans-serif');
  const plazaNum = new THREE.Mesh(new THREE.PlaneGeometry(18, 18),
    new THREE.MeshBasicMaterial({ map:plazaTex, transparent:true, opacity:.55, depthWrite:false }));
  plazaNum.rotation.x = -Math.PI / 2; plazaNum.position.set(0, .14, 0); levelRoot.add(plazaNum);

  /* Европейские кварталы: узкие дома с двускатными крышами. */
  addCompactBuildings(city17Path, pts, {
    style:'night',
    count: 58, offMin: 14, offMax: 29,
    wMin: 7, wMax: 13, dMin: 8, dMax: 14, hMin: 10, hMax: 26,
    radius: 212, clear: 6, solids: true, ac: false, neon: true, gable: true,
    tints: [0x9a8a76, 0xb8a98f, 0x8a7a66, 0xc4b49a, 0x7c8591],
    roof: 0x4a3a32,
    signColors: [0x9fe8ff, 0xff7a2f, 0xffd23f, 0x63d4ff],
    blocked: (x, z) => {
      const near = (cx, cz, r) => Math.hypot(x - cx, z - cz) < r;
      return near(0, 8, 21) || near(0, 40, 18) || near(0, 0, 22)
        || near(-45, 72, 34) || near(-95, 43, 20)
        || near(0, 172, 58) || x < -130 || (Math.abs(z - 132) < 9 && Math.abs(x) < 90);
    },
  });
  addEuropeanRow(-176, -70, 0, 1, 8, 14, Math.PI / 2, {
    depth:11, hMin:12, hMax:20, roof:0x4a3a32, awning:0x6a2f2a,
    tints:[0xc9b79a, 0xb8a98f, 0xd0c0a8, 0xa89a82],
  });
  addEuropeanRow(-134, -78, 0, 1, 6, 14, -Math.PI / 2, {
    depth:10, hMin:11, hMax:18, roof:0x42342b, awning:0x2f4a5a,
    tints:[0xb8a98f, 0x9a8a76, 0xc4b49a],
  });
  addCityCanal(dyn);
  addCanalBranch(dyn);
  /* Туннель в канале — вне трассы, чтобы не перекрывать ворота 6–10. */
  addCanalTunnel(dyn);
  addBuildingTunnel(CITY17_SPORT, .21, .23);
  buildCityLamps(city17Path, 30, { head:0xbfe6ff, pole:0x2b333c });
  addParkedCars(city17Path, [
    { t:.04, side: 1, type:'car',      color:0x3e4852 },
    { t:.15, side:-1, type:'van',      color:0x4a5360, dir:true },
    { t:.27, side: 1, type:'boxTruck', color:0x39434f },
    { t:.39, side:-1, type:'car',      color:0x55606c, dir:true },
    { t:.51, side: 1, type:'car',      color:0x2f3742 },
    { t:.63, side:-1, type:'van',      color:0x46505c, dir:true },
    { t:.75, side: 1, type:'boxTruck', color:0x3e4852 },
    { t:.87, side:-1, type:'car',      color:0x4a5360, dir:true },
  ]);

  /* Вокзал, платформа и железная дорога. */
  const stationMat = new THREE.MeshStandardMaterial({ color:0x7a838e, roughness:.85 });
  const stationGlass = new THREE.MeshStandardMaterial({ color:0x9fdcff, emissive:0x174c6a, emissiveIntensity:.4, roughness:.2, metalness:.35 });
  const station = new THREE.Mesh(new THREE.BoxGeometry(76, 14, 18), stationMat);
  station.position.set(0, 7, 172); station.castShadow = true; station.receiveShadow = true; levelRoot.add(station);
  addSolid(0, 7, 172, 76, 14, 18);
  for(let i = 0; i < 8; i++){
    const strip = new THREE.Mesh(new THREE.BoxGeometry(7, 2.4, .12), stationGlass);
    strip.position.set(-31 + i * 9, 8.2, 162.9); levelRoot.add(strip);
  }
  const stationRoof = new THREE.Mesh(new THREE.BoxGeometry(77, .5, 19), new THREE.MeshStandardMaterial({ color:0x39434f, roughness:.9 }));
  stationRoof.position.set(0, 14.3, 172); levelRoot.add(stationRoof);
  const platform = new THREE.Mesh(new THREE.BoxGeometry(92, .45, 6), new THREE.MeshStandardMaterial({ color:0x8a949f, roughness:.9 }));
  platform.position.set(0, .22, 150); levelRoot.add(platform);
  const canopyMat = new THREE.MeshStandardMaterial({ color:0x3c4652, roughness:.8, metalness:.25 });
  const canopy = new THREE.Mesh(new THREE.BoxGeometry(90, .35, 7.2), canopyMat);
  canopy.position.set(0, 7.4, 150); canopy.castShadow = true; levelRoot.add(canopy);
  for(let i = 0; i < 9; i++){
    const cx = -40 + i * 10;
    for(const cz of [146.8, 153.2]){
      const col = new THREE.Mesh(new THREE.BoxGeometry(.38, 7.2, .38), canopyMat);
      col.position.set(cx, 3.6, cz); col.castShadow = true; levelRoot.add(col);
    }
  }
  for(const zz of [129.4, 133.6]){
    const rail = new THREE.Mesh(new THREE.BoxGeometry(300, .12, .16), new THREE.MeshStandardMaterial({ color:0x8d96a0, metalness:.6, roughness:.4 }));
    rail.position.set(0, .18, zz); levelRoot.add(rail);
  }
  addLinearTrain(-250, 133.6, 250, 133.6, .2, 0x9fe8ff, dyn);
  addBillboard('ВОКЗАЛ СИТИ-17', 0, 9.5, 160, Math.PI, '#9fe8ff');

  addCombineCitadel(0, -275, dyn);
  addCombineFence(city17Path, .52, .60, 1, { phase:.4 }, dyn);
  addCombineFence(city17Path, .68, .74, -1, { phase:2.1 }, dyn);
  addCombineFence(city17Path, .84, .94, 1, { phase:4.2 }, dyn);
  addCombineCheckpoint(city17Path, .16, dyn);
  addCombineCheckpoint(city17Path, .72, dyn);

  /* Агитационные щиты и указатели. */
  const signAt = (u, side, text, color)=>{
    const p = city17Path(u), tg = loopTangent(city17Path, u);
    addBillboard(text, p.x + tg.z * side * 13.5, 7.2, p.z - tg.x * side * 13.5,
      Math.atan2(-tg.z * side, tg.x * side), color);
  };
  signAt(.19, 1, 'СИТИ-17 · СЕКТОР 17', '#9fe8ff');
  signAt(.52, -1, 'ГРАЖДАНИН! СОБЛЮДАЙТЕ ЧАС', '#ffb45a');
  signAt(.84, 1, 'ЦЕНТР СОПРОТИВЛЕНИЯ', '#ff7a2f');

  /* Спортивные элементы: куб, спирали, разворот, опоры верхнего яруса. */
  const cubeT = closestSportT(CITY17_SPORT, 0, 40);
  addSportCube(CITY17_SPORT, cubeT, 16, { frame:0x2a333c, edge:0x63d4ff, face:0x1e6a8a }, dyn);
  addSportSpiralRig(-100, 55, 14, 8, 27, { frame:0x2b333c, edge:0x63d4ff, lines:false }, dyn);
  addSportSpiralRig(100, 0, 16, 27, 7, { frame:0x2b333c, edge:0x63d4ff, lines:false }, dyn);
  addSportSupports(CITY17_SPORT, [
    closestSportT(CITY17_SPORT, -40, 70),
    closestSportT(CITY17_SPORT, 20, 60),
    closestSportT(CITY17_SPORT, 50, 40),
    closestSportT(CITY17_SPORT, 45, 10),
    closestSportT(CITY17_SPORT, -20, -10),
    closestSportT(CITY17_SPORT, -30, -30),
  ], { frame:0x3a444e });
  addSportSign(CITY17_SPORT, .0795, '↺ РАЗВОРОТ', '#ff5a3c', 1, 4.2);
  addSportSign(CITY17_SPORT, .180, '↺ РАЗВОРОТ', '#ff5a3c', -1);
  addSportSign(CITY17_SPORT, .8645, '↺ РАЗВОРОТ', '#ff5a3c', 1);
  addSportSign(CITY17_SPORT, .0815, '↰ 90°', '#39d353', -1, 4.2);
  addSportSign(CITY17_SPORT, .2625, '↰ 90°', '#39d353', 1);
  addSportSign(CITY17_SPORT, .5425, 'СПИРАЛЬ ↻', '#ffd23f', -1);
  addSportSign(CITY17_SPORT, .130, 'СПИРАЛЬ ↺', '#b57bff', 1);
  addSportSignPerp(CITY17_SPORT, .720, '↺ РАЗВОРОТ', '#ff5a3c', { dy:5.2 });
  addSportSign(CITY17_SPORT, cubeT, 'КУБ', '#ff7a2f', 1);
  addCity17GateRig();

  /* Фоновое движение: патрули, техника, поезд, дроны-сканеры и Strider. */
  addCarTraffic(city17Path, { count:4, y:.18, lane:2.0, side:1, speed:.012, vehicle:'van', colors:[0x39424e, 0x2f3742, 0x4a5360, 0x55606c] }, dyn);
  addCarTraffic(city17Path, { count:2, y:.18, lane:2.0, side:-1, speed:.009, vehicle:'boxTruck', colors:[0x46505c, 0x333b45] }, dyn);
  addAmbientDrone(city17Path, { offset:-6, height:18, speed:.012, phase:.15, body:0x9faab6, led:0x63d4ff }, dyn);
  addAmbientDrone(city17Path, { offset:7, height:31, speed:.015, phase:.52, body:0xb9c6d2, led:0xff7a2f }, dyn);
  addAmbientDrone(city17Path, { offset:-9, height:44, speed:.010, phase:.81, body:0xcfd8e2, led:0x9fe8ff }, dyn);
  addSearchlightRig(-58, -48, 25, 0x9fe8ff, 42, .34, 0, dyn);
  addSearchlightRig(62, 54, 25, 0x63d4ff, 40, .29, 2.2, dyn);
  makeStrider(-155, 10, Math.PI / 2, {
    y:.3,
    walk:{ ax:-155, az:-70, bx:-155, bz:70, speed:.028, phase:.2, legSpeed:2.4 },
  }, dyn);
  makeStrider(-120, 88, 0, {
    walk:{ ax:-120, az:70, bx:-70, bz:95, speed:.024, phase:1.1, legSpeed:2.2 },
  }, dyn);
  makeStrider(45, -190, Math.PI, {
    scale:.9,
    walk:{ ax:30, az:-198, bx:80, bz:-178, speed:.02, phase:.7, legSpeed:2.0 },
  }, dyn);

  /* Подвижные помехи на трассе. */
  const hAt = (u)=>CITY17_SPORT.height(u);
  addCrossingHazard(city17Path, .11, hAt(.11), { span:22, travel:7, kind:'cargo', w:3.2, h:1.8, d:2.4, body:0x46505c, speed:.42, phase:.4, supportH:hAt(.11) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(city17Path, .24, hAt(.24), { span:22, kind:'shutter', w:8.2, h:3.0, d:1.0, body:0x323b45, beacon:0x63d4ff, cycle:5.4, phase:.8, supportH:hAt(.24) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(city17Path, .37, hAt(.37), { span:22, kind:'train', len:8, h:2.5, d:2.4, body:0x2f3d49, win:0x9fe8ff, cycle:7.2, phase:1.1, supportH:hAt(.37) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(city17Path, .51, hAt(.51), { span:22, travel:7, kind:'cargo', body:0x46525e, speed:.48, phase:2.2, supportH:hAt(.51) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(city17Path, .66, hAt(.66), { span:22, travel:7, kind:'platform', body:0x3d4a55, speed:.45, phase:3.3, supportH:hAt(.66) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(city17Path, .80, hAt(.80), { span:22, travel:6, kind:'drone', speed:.72, phase:2.4, body:0xb9c6d2, led:0x63d4ff, bob:true }, dyn, dynSolids);

  dyn.push((t)=>{
    plazaNum.material.opacity = .4 + .2 * Math.sin(t * 1.9);
  });
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* ============================================================
   ТРАССА 5: РАВЕНХОЛЬМ (по мотивам Half-Life 2)
   Ночная шахтёрская деревня: три петли вокруг церкви на холме,
   кладбище, деревянные дома, лесопилка и огни в темноте.
   ============================================================ */
function buildRavenholm(){
  seed = 660066;
  forestTrees = []; forestGrid = new Map();
  const pts = trackLoopPoints(ravenholmPath, 280);
  buildTrackBackdrop(0x2a2822, .02);
  const groundTex = makeTerrainTexture('#3a382e', '#2e2c24', '#484636', true);
  groundTex.repeat.set(24, 24);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(460, 460),
    new THREE.MeshStandardMaterial({ map:groundTex, roughness:1 }));
  ground.rotation.x = -Math.PI / 2; ground.position.y = .03;
  ground.receiveShadow = true; levelRoot.add(ground);
  buildLoopRoad(ravenholmPath, 6.6, .08, 0x50483d, null, 0);
  buildLoopRoad(ravenholmPath, 4.8, .12, 0xffffff, makeRavenholmRoadTexture(), .4);
  buildSportStartArch(RAVENHOLM_SPORT, 0x4a3c30, 'wood');

  const dyn = [], dynSolids = [];
  addRavenholmChurch(0, 18, dyn);
  addRavenholmGraveyard(0, 18, dyn);
  const windowMat = new THREE.MeshBasicMaterial({ color:0xffb45a });
  /* Место лесопилки резервируем до расстановки домов. */
  const smT = .46, smSide = 1;
  const smP = ravenholmPath(smT), smTg = loopTangent(ravenholmPath, smT);
  const smX = smP.x + smTg.z * smSide * 20, smZ = smP.z - smTg.x * smSide * 20;
  const smYaw = Math.atan2(-smTg.z * smSide, smTg.x * smSide);
  const chimneys = addRavenholmHouses(ravenholmPath, pts, {
    count:52, windowMat,
    blocked:(x, z)=>Math.hypot(x - smX, z - smZ) < 16,
  });
  addRavenholmSawmill(smX, smZ, smYaw, dyn);
  addRavenholmFences(ravenholmPath, pts);
  addRavenholmProps(ravenholmPath, pts);
  buildCityLamps(ravenholmPath, 18, { head:0xffb45a, pole:0x241f1b });
  buildScatterTrees(pts, 52, {
    rMin:52, rMax:205, roadClear:15,
    leafA:0x2a3028, leafB:0x20271f, trunkColor:0x3a3028,
    leafR:1.2, leafH:1.9,
  });

  /* Дым из труб: деревня живая, а не декорация. */
  const smokeStep = Math.max(1, Math.floor(chimneys.length / 6));
  for(let i = 0, n = 0; i < chimneys.length && n < 6; i += smokeStep, n++){
    const c = chimneys[i];
    addSteamPlume(c.x, c.y, c.z,
      { height:4.5, size:.55, count:6, rate:.18, drift:1.4, color:0x8a8a86, opacity:.10 }, dyn);
  }

  /* Луна и холодный свет над деревней. */
  const moon = new THREE.Mesh(new THREE.SphereGeometry(15, 18, 14),
    new THREE.MeshBasicMaterial({ color:0xd8e6ff, fog:false }));
  moon.position.set(-260, 150, -300); levelRoot.add(moon);
  const moonGlow = new THREE.Mesh(new THREE.SphereGeometry(22, 16, 12),
    new THREE.MeshBasicMaterial({ color:0x9fb8d8, transparent:true, opacity:.16, fog:false, depthWrite:false }));
  moonGlow.position.copy(moon.position); levelRoot.add(moonGlow);

  /* Огни: бочки вдоль трассы и на кладбище. */
  for(const [u, side, light] of [[.10, 1, true], [.27, -1, false], [.43, 1, true], [.60, -1, false], [.74, 1, true], [.90, -1, false]]){
    const p = ravenholmPath(u), tg = loopTangent(ravenholmPath, u);
    addFireBarrel(p.x + tg.z * side * 8.4, p.z - tg.x * side * 8.4,
      { light, smoke:true }, dyn);
  }

  const signAt = (u, side, text, color)=>{
    const p = ravenholmPath(u), tg = loopTangent(ravenholmPath, u);
    addBillboard(text, p.x + tg.z * side * 13.5, 6.2, p.z - tg.x * side * 13.5,
      Math.atan2(-tg.z * side, tg.x * side), color);
  };
  signAt(.12, 1, 'РАВЕНХОЛЬМ', '#ff9a3c');
  signAt(.46, -1, 'ЛЕСОПИЛКА →', '#ffb45a');
  signAt(.82, 1, 'ОСТЕРЕГАЙТЕСЬ', '#ff5a3c');

  /* Спортивные элементы: куб, спирали, разворот, опоры верхнего яруса. */
  const cubeT = closestSportT(RAVENHOLM_SPORT, 0, -25);
  addSportCube(RAVENHOLM_SPORT, cubeT, 14, { frame:0x4a3a2c, edge:0xffb45a, face:0x5a3a1e }, dyn);
  addSportSpiralRig(-105, 60, 15, 6, 26, { frame:0x4a3a2c, edge:0xffb45a, wood:true, lines:false }, dyn);
  addSportSpiralRig(80, 20, 15, 26, 6, { frame:0x4a3a2c, edge:0xffb45a, wood:true, lines:false }, dyn);
  addSportSupports(RAVENHOLM_SPORT, [
    closestSportT(RAVENHOLM_SPORT, -35, 92),
    closestSportT(RAVENHOLM_SPORT, 35, 70),
    closestSportT(RAVENHOLM_SPORT, 55, 45),
    closestSportT(RAVENHOLM_SPORT, 30, -10),
    closestSportT(RAVENHOLM_SPORT, -35, -20),
    closestSportT(RAVENHOLM_SPORT, -65, 30),
  ], { frame:0x4a3a2c, wood:true });
  addSportSignPerp(RAVENHOLM_SPORT, .775, '↺ РАЗВОРОТ', '#ff5a3c', { dy:5.2 });
  addSportSign(RAVENHOLM_SPORT, closestSportT(RAVENHOLM_SPORT, -90, 60), 'СПИРАЛЬ ↑', '#ffb45a', -1);
  addSportSign(RAVENHOLM_SPORT, cubeT, 'КУБ', '#9fe8ff', 1);

  /* Фоновое движение: старый пикап, вороны, редкие дроны. */
  addCarTraffic(ravenholmPath, { count:2, y:.20, lane:1.8, speed:.007, vehicle:'pickup', colors:[0x4a4238, 0x5a5044] }, dyn);
  addBirdFlock(ravenholmPath, { count:7, height:22, spread:5, speed:.016, color:0x11151a }, dyn);
  addAmbientDrone(ravenholmPath, { offset:-7, height:26, speed:.009, phase:.31, body:0x6b7480, led:0xff9a3c }, dyn);
  addAmbientDrone(ravenholmPath, { offset:9, height:38, speed:.007, phase:.68, body:0x7c8591, led:0x9fe8ff }, dyn);
  makeStrider(-80, -140, 0, {
    scale:.9,
    walk:{ ax:-100, az:-145, bx:-50, bz:-125, speed:.02, phase:.6, legSpeed:2.0 },
  }, dyn);
  makeStrider(150, -80, Math.PI, {
    scale:.85,
    walk:{ ax:130, az:-95, bx:170, bz:-65, speed:.018, phase:1.4, legSpeed:1.9 },
  }, dyn);

  /* Подвижные помехи на трассе. */
  const hAt = (u)=>RAVENHOLM_SPORT.height(u);
  addCrossingHazard(ravenholmPath, .10, hAt(.10), { span:20, travel:5.0, kind:'saw', len:4.2, speed:.5, phase:.4, body:0x4a3a30, supportH:hAt(.10) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(ravenholmPath, .24, hAt(.24), { span:20, travel:5.0, kind:'log', len:7, body:0x4a3a2c, speed:.42, phase:1.2, supportH:hAt(.24) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(ravenholmPath, .38, hAt(.38), { span:20, travel:5.0, kind:'cargo', w:3.0, h:1.5, d:2.2, body:0x4a3a30, speed:.4, phase:2.0, supportH:hAt(.38) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(ravenholmPath, .52, hAt(.52), { span:20, kind:'shutter', w:8.0, h:3.0, d:.8, body:0x4a3a30, beacon:0xff9a3c, cycle:5.6, phase:.7, supportH:hAt(.52) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(ravenholmPath, .66, hAt(.66), { span:20, kind:'hook', len:3.2, body:0x5a3d26, speed:.44, phase:2.8, amp:.85, supportH:hAt(.66) + 3.6 }, dyn, dynSolids);
  addCrossingHazard(ravenholmPath, .80, hAt(.80), { span:20, travel:5.0, kind:'log', len:6.5, body:0x4a3a2c, speed:.46, phase:3.6, supportH:hAt(.80) + 3.6 }, dyn, dynSolids);

  dyn.push((t)=>{
    windowMat.color.setRGB(1, .60 + .10 * Math.sin(t * 2.3), .25 + .08 * Math.sin(t * 5.1));
    moonGlow.scale.setScalar(1 + .05 * Math.sin(t * .9));
  });
  levelDyn = { solids:dynSolids, update(dt, t){ for(const fn of dyn) fn(t, dt); } };
}

/* --- описания уровней (возрастающая сложность) ---
   Спека уровня — только данные: она замораживается после создания, а всё
   изменяемое состояние прогона (done, mat, visual, таймеры) живёт в
   levelGates/levelState (см. loadLevel). Новые поля сюда не писать из сцены. */

/**
 * @typedef {'ring'|'hover'|'heading'|'altitude'|'land'} GateType
 * @typedef {Object} GateSpec
 * @property {GateType} type          ring/hover/land/altitude — геометрия, heading — только курс
 * @property {number[]} [pos]         [x, y, z] в мировых координатах (м)
 * @property {number} [r]             радиус кольца/зоны (м)
 * @property {number} [faceYaw]       поворот плоскости ворот (рад)
 * @property {number} [altTol]        допуск по высоте зоны висения (м)
 * @property {number} [hold]          удержание цели (с)
 * @property {number} [target]        курс для heading (градусы, 0…360)
 * @property {number} [tol]           допуск курса (градусы)
 * @property {number} [minAlt]        нижняя граница высоты (м)
 * @property {number} [maxAlt]        верхняя граница высоты (м)
 * @property {number} [maxSpeed]      предел скорости посадки (м/с)
 * @property {number} [baseColor]     цвет рамы трассы
 * @property {boolean} [done]         только рантайм-копия
 * @property {number} [timer]         только рантайм-копия
 *
 * @typedef {Object} LevelStart
 * @property {number} x
 * @property {number} y
 * @property {number} z
 * @property {number} [yaw]
 *
 * @typedef {Object} LevelSpec
 * @property {string} id              стабильный идентификатор (URL, прогресс, отчёты)
 * @property {string} name
 * @property {string} brief
 * @property {LevelStart} start
 * @property {GateSpec[]} gates
 * @property {boolean} [race]
 * @property {string} [raceId]        сетевое имя трассы (utt1…ravenholm)
 * @property {string} [terrain]       карта/локация: forest, city, …, city17, ravenholm
 * @property {string} [map]           декор свободного полёта или stadium
 * @property {string} [atmosphere]    пресет освещения LEVEL_ATMOS
 * @property {number} [timeLimit]
 * @property {number} [star3]
 * @property {number} [star2]
 * @property {{maxAlt?:number,maxSpeed?:number,maxRoll?:number,grace?:number}} [constraints]
 * @property {{pos:number[],size:number[],yaw?:number}[]} [obstacles]
 * @property {{delay:number,yawBias:number,climbScale:number,pitchScale:number,rollScale:number}} [emergency]
 * @property {boolean} [free]
 * @property {boolean} [unordered]
 */

/** @type {LevelSpec[]} */
const LEVELS = [
  {
    name:'Взлёт и посадка',
    id:'takeoff',
    brief:'Поднимитесь выше 4 м и мягко приземлитесь в центр площадки.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    gates:[
      { type:'altitude', pos:[0,4,0], r:3.5 },
      { type:'land', pos:[0,GROUND_REST,0], r:3.5, maxSpeed:1.5 },
    ],
  },
  {
    name:'Рыскание',
    id:'yaw-turn',
    brief:'На высоте 2–8 м разверните нос на 180° (курс «юг») и удержите 1.2 с.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    gates:[
      { type:'heading', target:180, tol:20, hold:1.2, minAlt:2, maxAlt:8 },
    ],
  },
  {
    name:'Висение в зоне',
    id:'hover-zone',
    brief:'Перелетите в жёлтую зону и удерживайте дрон внутри 4 секунды.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    gates:[
      { type:'hover', pos:[0,4,14], r:2.6, altTol:2.0, hold:4 },
    ],
  },
  {
    name:'Полёт по прямой',
    id:'straight-line',
    brief:'Пролетите последовательно через 4 кольца. Двигайтесь вперёд тангажом.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    gates:[
      { type:'ring', pos:[0,4,10], r:3.2 },
      { type:'ring', pos:[0,4,20], r:3.2 },
      { type:'ring', pos:[0,5,30], r:3.2 },
      { type:'ring', pos:[0,5,40], r:3.2 },
    ],
  },
  {
    name:'Слалом',
    id:'slalom',
    brief:'Пройдите змейкой через кольца, работая креном.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    gates:[
      { type:'ring', pos:[4,4,10], r:3.0 },
      { type:'ring', pos:[-4,4,20], r:3.0 },
      { type:'ring', pos:[4,4,30], r:3.0 },
      { type:'ring', pos:[-4,4,40], r:3.0 },
      { type:'ring', pos:[0,4,50], r:3.0 },
    ],
  },
  {
    name:'Маршрут с разворотом',
    id:'turn-route',
    brief:'Пройдите ворота, развернитесь на курс 90° и финишируйте висением.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    gates:[
      { type:'ring', pos:[0,5,12], r:3.2 },
      { type:'heading', target:90, tol:20, hold:1.0, minAlt:3, maxAlt:12 },
      { type:'ring', pos:[20,6,12], r:3.2, faceYaw:Math.PI/2 },
      { type:'hover', pos:[30,6,12], r:2.5, altTol:2.5, hold:3 },
    ],
  },
  {
    name:'Точная посадка',
    id:'precision-landing',
    brief:'Перелетите к удалённой площадке и сядьте в центр на скорости ниже 1.2 м/с.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    gates:[
      { type:'hover', pos:[0,6,15], r:3.0, altTol:3.0, hold:2 },
      { type:'ring', pos:[0,6,30], r:3.2 },
      { type:'land', pos:[0,GROUND_REST,45], r:3.0, maxSpeed:1.2 },
    ],
  },
  {
    name:'Полоса препятствий',
    id:'obstacle-course',
    brief:'Пройдите ворота, не поднимаясь выше 10 м и не быстрее 9 м/с. Избегайте препятствий.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    constraints:{ maxAlt:10, maxSpeed:9, grace:1.5 },
    obstacles:[
      { pos:[0,3,16], size:[7,6,1.2] },
      { pos:[0,3,28], size:[7,6,1.2] },
    ],
    gates:[
      { type:'ring', pos:[0,7,16], r:2.4 },
      { type:'ring', pos:[0,3,22], r:2.0 },
      { type:'ring', pos:[0,7,34], r:2.4 },
      { type:'land', pos:[0,GROUND_REST,48], r:3.0, maxSpeed:1.2 },
    ],
  },
  {
    name:'Восьмёрка',
    id:'figure-eight',
    brief:'Опишите «восьмёрку» через 6 колец, удерживая плавный крен. Резкие развороты не помогут.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    constraints:{ maxRoll:55, grace:2.0 },
    gates:[
      { type:'ring', pos:[ 10,9,14], r:3.0, faceYaw:-0.6 },
      { type:'ring', pos:[ 16,10,6], r:3.0, faceYaw:-1.2 },
      { type:'ring', pos:[ 10,9,0], r:3.0, faceYaw:-2.0 },
      { type:'ring', pos:[-10,9,0], r:3.0, faceYaw: 2.0 },
      { type:'ring', pos:[-16,10,6], r:3.0, faceYaw: 1.2 },
      { type:'ring', pos:[-10,9,14], r:3.0, faceYaw: 0.6 },
    ],
  },
  {
    name:'Коридор',
    id:'corridor',
    brief:'Пройдите коридор на высоте не выше 2.5 м, не задевая стены. Точность важнее скорости.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    constraints:{ maxAlt:2.5, maxSpeed:5, grace:1.5 },
    obstacles:[
      { pos:[ 3,1.5,14], size:[2,3,26] },
      { pos:[-3,1.5,14], size:[2,3,26] },
      { pos:[ 3,1.5,44], size:[2,3,26] },
      { pos:[-3,1.5,44], size:[2,3,26] },
    ],
    gates:[
      { type:'ring', pos:[0,2,12], r:1.8 },
      { type:'ring', pos:[0,2,24], r:1.8 },
      { type:'ring', pos:[0,2,38], r:1.8 },
      { type:'ring', pos:[0,2,52], r:1.8 },
      { type:'land', pos:[0,GROUND_REST,62], r:2.6, maxSpeed:1.2 },
    ],
  },
  {
    name:'Гонка на время',
    id:'time-trial',
    brief:'Пролетите 8 ворот на время. Норматив — 27 с; уложитесь в 22 с для трёх звёзд.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    timeLimit:40, star3:22, star2:27,
    gates:[
      { type:'ring', pos:[ 6,6,10], r:2.8, faceYaw:-0.4 },
      { type:'ring', pos:[ 14,8,20], r:2.8, faceYaw:-0.9 },
      { type:'ring', pos:[ 10,10,34], r:2.8, faceYaw:-0.2 },
      { type:'ring', pos:[ -6,9,40], r:2.8, faceYaw: 1.4 },
      { type:'ring', pos:[-16,8,28], r:2.8, faceYaw: 2.2 },
      { type:'ring', pos:[-14,7,12], r:2.8, faceYaw: 2.8 },
      { type:'ring', pos:[ -4,6,4],  r:2.8, faceYaw: 3.5 },
      { type:'land', pos:[0,GROUND_REST,0], r:3.2, maxSpeed:2.0 },
    ],
  },
  {
    name:'Диагонали',
    id:'diagonals',
    brief:'Маршрут по диагоналям: ворота развёрнуты под углом. Отработайте пространственное мышление.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    gates:[
      { type:'ring', pos:[ 12,7,12], r:2.8, faceYaw:-Math.PI/4 },
      { type:'ring', pos:[ -2,10,26], r:2.8, faceYaw:Math.PI/2 },
      { type:'ring', pos:[-14,8,38], r:2.8, faceYaw:-Math.PI/4 },
      { type:'ring', pos:[ -4,11,52], r:2.8, faceYaw:Math.PI },
      { type:'heading', target:270, tol:18, hold:1.5, minAlt:3, maxAlt:14 },
      { type:'ring', pos:[ 12,8,56], r:2.8, faceYaw:Math.PI/2 },
      { type:'hover', pos:[18,7,44], r:2.6, altTol:2.5, hold:2.5 },
    ],
  },
  {
    name:'Узкие ворота',
    id:'narrow-gates',
    brief:'Ювелирный проход через 5 малых колец. Крен ограничен 25° — крените плавно.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    constraints:{ maxRoll:25, maxSpeed:6, grace:2.0 },
    gates:[
      { type:'ring', pos:[0,5,10], r:1.5 },
      { type:'ring', pos:[ 3.5,6,18], r:1.4 },
      { type:'ring', pos:[-3.5,7,26], r:1.4 },
      { type:'ring', pos:[ 3.5,8,34], r:1.4 },
      { type:'ring', pos:[0,7,42], r:1.5 },
      { type:'hover', pos:[0,6,50], r:2.4, altTol:2.2, hold:2.5 },
    ],
  },
  {
    name:'Отказ мотора',
    id:'motor-failure',
    brief:'Через 3 с откажет один мотор: управление ослабнет, дрон начнёт вращаться. Снизьтесь и сядьте в зелёную зону.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    emergency:{ delay:3.0, yawBias:0.9, climbScale:0.5, pitchScale:0.55, rollScale:0.6 },
    gates:[
      { type:'hover', pos:[0,12,18], r:3.2, altTol:3.0, hold:1.5 },
      { type:'land', pos:[0,GROUND_REST,34], r:3.4, maxSpeed:1.6 },
    ],
  },
  /* --- трассы-гонки на время (по мотивам MultiGP Universal Time Trial):
     компактные круги, старт и финиш — посадочная площадка в центре --- */
  {
    name:'Серпантин (UTT-1)',
    id:'utt1',
    brief:'Змейка по мотивам MultiGP UTT-1: три длинных прохода и быстрый возврат. Норматив — 50 с, три звезды — до 40 с.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    race:true, raceId:'utt1', map:'stadium',
    timeLimit:75, star3:40, star2:50,
    gates:[
      { type:'ring', pos:[  0,5,16], r:2.9, faceYaw: 0 },
      { type:'ring', pos:[ 22,5,16], r:2.9, faceYaw: Math.PI/2 },
      { type:'ring', pos:[ 22,5,32], r:2.9, faceYaw: 0 },
      { type:'ring', pos:[  0,5,32], r:2.9, faceYaw:-Math.PI/2 },
      { type:'ring', pos:[  0,6,48], r:2.9, faceYaw: 0 },
      { type:'ring', pos:[ 22,6,48], r:2.9, faceYaw: Math.PI/2 },
      { type:'ring', pos:[ 22,6,62], r:2.9, faceYaw: 0 },
      { type:'ring', pos:[-16,6,62], r:2.9, faceYaw:-Math.PI/2 },
      { type:'ring', pos:[-16,5,24], r:2.9, faceYaw: Math.PI },
      { type:'land', pos:[0,GROUND_REST,0], r:3.2, maxSpeed:2.2 },
    ],
  },
  {
    name:'Цунами (UTT-2)',
    id:'utt2',
    brief:'Петля с длинной прямой и пикированием сквозь вертикальные ворота (MultiGP UTT-2). Норматив — 34 с, три звезды — до 27 с.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    race:true, raceId:'utt2', map:'stadium',
    timeLimit:50, star3:27, star2:34,
    gates:[
      { type:'ring', pos:[  0,4,16], r:2.9, faceYaw: 0 },
      { type:'ring', pos:[-14,4,30], r:2.9, faceYaw:-0.79 },
      { type:'ring', pos:[  0,4,42], r:2.9, faceYaw: 0.86 },
      { type:'ring', pos:[  0,10,54], r:2.7, faceYaw: 0 },
      { type:'ring', pos:[  0,16,54], r:2.7, faceYaw: 0 },
      { type:'ring', pos:[ 16,6,44], r:2.8, faceYaw: 2.13 },
      { type:'ring', pos:[ 14,4,22], r:2.9, faceYaw:-3.05 },
      { type:'land', pos:[0,GROUND_REST,0], r:3.2, maxSpeed:2.2 },
    ],
  },
  {
    name:'Спираль (UTT-5)',
    id:'utt5',
    brief:'Раковина Nautilus: ворота закручиваются внутрь с постоянным снижением (MultiGP UTT-5). Норматив — 29 с, три звезды — до 23 с.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    race:true, raceId:'utt5', map:'stadium',
    timeLimit:45, star3:23, star2:29,
    gates:[
      { type:'ring', pos:[ 22,8,  6], r:3.0, faceYaw: 1.30 },
      { type:'ring', pos:[ 18,8, 22], r:2.9, faceYaw:-0.25 },
      { type:'ring', pos:[  2,8, 32], r:2.8, faceYaw:-1.01 },
      { type:'ring', pos:[-14,8, 26], r:2.7, faceYaw:-1.93 },
      { type:'ring', pos:[-22,8,  8], r:2.6, faceYaw:-2.72 },
      { type:'ring', pos:[-16,8, -8], r:2.5, faceYaw: 2.78 },
      { type:'ring', pos:[ -2,7,-16], r:2.4, faceYaw: 2.09 },
      { type:'ring', pos:[ 10,6, -8], r:2.4, faceYaw: 0.98 },
      { type:'land', pos:[0,GROUND_REST,0], r:3.2, maxSpeed:2.2 },
    ],
  },
  {
    name:'Высокое напряжение (UTT-4)',
    id:'utt4',
    brief:'Городской слалом со сменой направления между домами и разворотом домой (MultiGP UTT-4). Норматив — 45 с, три звезды — до 36 с.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    race:true, raceId:'utt4', map:'stadium',
    timeLimit:70, star3:36, star2:45,
    gates:[
      { type:'ring', pos:[  0,5,14], r:2.9, faceYaw: 0 },
      { type:'ring', pos:[-12,6,26], r:2.8, faceYaw:-0.79 },
      { type:'ring', pos:[ 12,7,30], r:2.8, faceYaw: 1.41 },
      { type:'ring', pos:[-10,8,44], r:2.7, faceYaw:-1.00 },
      { type:'ring', pos:[ 14,6,50], r:2.7, faceYaw: 1.33 },
      { type:'ring', pos:[  0,5,64], r:2.9, faceYaw:-0.79 },
      { type:'ring', pos:[-16,6,50], r:2.8, faceYaw:-2.29 },
      { type:'ring', pos:[-14,5,22], r:2.9, faceYaw: 3.07 },
      { type:'land', pos:[0,GROUND_REST,0], r:3.2, maxSpeed:2.2 },
    ],
  },
  {
    name:'Лесная дорога (40 ворот)',
    id:'forest',
    brief:'Длинная лесная гонка на время: 40 ворот вдоль дороги, рельеф то поднимается, то опускается. Держитесь дороги. Норматив — 158 с, три звезды — до 126 с.',
    start:(()=>{
      const t0 = -1/80, p = forestPath(t0), tg = forestTangent(t0);
      return { x:p.x, y:GROUND_REST + forestTerrain(p.x, p.z), z:p.z, yaw:Math.atan2(tg.x, tg.z) };
    })(),
    terrain:'forest',
    race:true,
    raceId:'forest',
    timeLimit:240, star3:126, star2:158,
    gates: buildForestTrack(40),
  },
  {
    name:'Городская трасса (40 ворот)',
    id:'city',
    brief:'Длинная гонка по городским кварталам: 40 ворот вдоль асфальтового кольца, между домами и фонарями. Держитесь дороги и не врезайтесь в стены. Норматив — 152 с, три звезды — до 122 с.',
    start: loopStart(cityPath, null),
    terrain:'city',
    race:true,
    raceId:'city',
    timeLimit:235, star3:122, star2:152,
    gates: buildLoopGates(cityPath, 40),
  },
  {
    name:'Деревенская дорога (40 ворот)',
    id:'village',
    brief:'Длинная гонка по деревне: 40 ворот вдоль грунтовки, мимо изб, заборов и полей. В центре — церковь и колодец. Норматив — 147 с, три звезды — до 118 с.',
    start: loopStart(villagePath, null),
    terrain:'village',
    race:true,
    raceId:'village',
    timeLimit:225, star3:118, star2:147,
    gates: buildLoopGates(villagePath, 40),
  },
  {
    name:'Каменный карьер (40 ворот)',
    id:'quarry',
    brief:'Гонка по ступенчатому карьеру: 40 ворот на террасах и по краю чаши, между скалами и техникой. Перепад высот и пыль. Норматив — 145 с, три звезды — до 116 с.',
    start: loopStart(quarryPath, quarryTerrain),
    terrain:'quarry',
    race:true,
    raceId:'quarry',
    timeLimit:220, star3:116, star2:145,
    gates: buildLoopGates(quarryPath, 40, quarryTerrain),
  },
  {
    name:'Порт (40 ворот)',
    id:'port',
    brief:'Плотный слалом по причалам: 40 ворот среди контейнеров, кранов и складов, часть трассы — над водой. Норматив — 144 с, три звезды — до 115 с.',
    start: loopStart(portPath, null),
    terrain:'port',
    race:true,
    raceId:'port',
    timeLimit:220, star3:115, star2:144,
    gates: buildLoopGates(portPath, 40),
  },
  {
    name:'Зимний перевал (40 ворот)',
    id:'alpine',
    brief:'Снежная горная гонка: 40 ворот через холмы и перевал, мимо шале, елей и канатной дороги. Длинные планирования. Норматив — 164 с, три звезды — до 131 с.',
    start: loopStart(alpinePath, alpineTerrain),
    terrain:'alpine',
    race:true,
    raceId:'alpine',
    timeLimit:250, star3:131, star2:164,
    gates: buildLoopGates(alpinePath, 40, alpineTerrain),
  },
  {
    name:'Метро-депо (40 ворот)',
    id:'metro',
    brief:'Четырёхлепестковая трасса в подземном депо: четыре прохода через центр на разных высотах, поезда и неон. Норматив — 177 с, три звезды — до 142 с.',
    start: loopStart(metroPath, null),
    terrain:'metro',
    atmosphere:'metro',
    race:true,
    raceId:'metro',
    timeLimit:270, star3:142, star2:177,
    gates: buildCompactGates(metroPath,
      compactRoseHeights40([4, 12, 20, 28]),
      [0xffb03a,0x39d353,0x00d4ff,0xff5ad0]),
  },
  {
    name:'Небесный порт (40 ворот)',
    id:'skyport',
    brief:'Четырёхлепестковая трасса над перроном: четыре прохода через центр на разных высотах, самолёты и огни полосы. Норматив — 167 с, три звезды — до 134 с.',
    start: loopStart(skyportPath, null),
    terrain:'skyport',
    atmosphere:'skyport',
    race:true,
    raceId:'skyport',
    timeLimit:255, star3:134, star2:167,
    gates: buildCompactGates(skyportPath,
      compactRoseHeights40([7, 15, 23, 31]),
      [0xffb03a,0x00d4ff,0xff5ad0,0x39d353]),
  },
  {
    name:'Кибер-завод (40 ворот)',
    id:'foundry',
    brief:'Трёхлепестковая трасса через цеха: литейный пол, трубы и три самопересечения на разных высотах. Норматив — 202 с, три звезды — до 162 с.',
    start: loopStart(foundryPath, null),
    terrain:'foundry',
    atmosphere:'foundry',
    race:true,
    raceId:'foundry',
    timeLimit:310, star3:162, star2:202,
    gates: buildCompactGates(foundryPath,
      compactTrefoilHeights40(),
      [0xffb03a,0xff5a3c,0x00d4ff,0x39d353]),
  },
  {
    name:'Сити-17 · спорт (40 ворот)',
    id:'city17',
    brief:'Спортивная FPV-трасса в два яруса над оккупированным городом: разворот, спираль, куб, канал с баржами и патрули Strider. Лимит — 270 с, норматив — 195 с, три звезды — до 155 с.',
    start: sportStart(CITY17_SPORT),
    terrain:'city17',
    atmosphere:'city17',
    race:true,
    raceId:'city17',
    timeLimit:270, star3:155, star2:195,
    gates: buildCity17Gates(),
  },
  {
    name:'Равенхольм · спорт (40 ворот)',
    id:'ravenholm',
    brief:'Ночная спортивная трасса в два яруса вокруг церкви на холме: разворот, спираль, куб, лесопилка и поленницы. Лимит — 360 с, норматив — 240 с, три звезды — до 195 с.',
    start: sportStart(RAVENHOLM_SPORT),
    terrain:'ravenholm',
    atmosphere:'ravenholm',
    race:true,
    raceId:'ravenholm',
    timeLimit:360, star3:195, star2:240,
    gates: buildSportGates(RAVENHOLM_SPORT, 40, {
      lower:[0xff9a3c, 0xd9a62e],
      upper:[0x9fe8ff, 0xffb03a],
    }),
  },
  {
    name:'Свободный полёт',
    id:'free-flight',
    brief:'Соберите 5 колец в любом порядке. Никаких ограничений — летайте свободно.',
    start:{x:0,y:GROUND_REST,z:0,yaw:0},
    unordered:true, free:true,
    gates:[
      { type:'ring', pos:[12,5,12], r:3.2 },
      { type:'ring', pos:[-14,7,8], r:3.2 },
      { type:'ring', pos:[8,10,-12], r:3.2 },
      { type:'ring', pos:[-10,4,-16], r:3.2 },
      { type:'ring', pos:[16,6,-4], r:3.2 },
    ],
  },
];
const RACE_TOTAL   = LEVELS.filter(l => l.race).length;
const LESSON_TOTAL = LEVELS.length - RACE_TOTAL;

/* Спека неизменяема: сцена и прогресс работают с копиями (см. loadLevel). */
function deepFreeze(obj){
  if(obj && typeof obj === 'object' && !Object.isFrozen(obj)){
    Object.freeze(obj);
    for(const k of Object.keys(obj)) deepFreeze(obj[k]);
  }
  return obj;
}
deepFreeze(LEVELS);

/* --- стабильные id и локальный прогресс --- */
const LEVEL_KEY    = 'pioneer-web-fly-level';
const PROGRESS_KEY = 'pioneer-web-fly-progress';
function levelIndexById(id){
  const key = String(id == null ? '' : id).trim();
  if(!key) return -1;
  const byId = LEVELS.findIndex(l => l.id === key);
  if(byId >= 0) return byId;
  /* raceId принимается как алиас: сети/релею id трасс известны именно так */
  return LEVELS.findIndex(l => l.raceId === key);
}
/** Индекс уровня по номеру (старое поведение) или по id/raceId. */
function resolveLevelIndex(sel, fallback){
  if(typeof sel === 'number' && Number.isFinite(sel)){
    return ((Math.trunc(sel) % LEVELS.length) + LEVELS.length) % LEVELS.length;
  }
  const byId = levelIndexById(sel);
  if(byId >= 0) return byId;
  const n = parseInt(String(sel == null ? '' : sel), 10);
  if(Number.isFinite(n)) return ((n % LEVELS.length) + LEVELS.length) % LEVELS.length;
  return Number.isInteger(fallback) ? fallback : 0;
}
function loadLevelProgress(){
  try{
    const raw = localStorage.getItem(PROGRESS_KEY);
    const data = raw ? JSON.parse(raw) : null;
    return data && typeof data === 'object' ? data : {};
  }catch(_){ return {}; }
}
let levelProgress = loadLevelProgress();
function saveLevelProgress(){
  try{ localStorage.setItem(PROGRESS_KEY, JSON.stringify(levelProgress)); }catch(_){}
}
/** Фиксирует прохождение уровня: лучшие звёзды/время, число заходов. */
function noteLevelResult(lv, stars, time){
  if(!lv || !lv.id) return;
  const prev = levelProgress[lv.id] || {};
  const next = {
    done: true,
    stars: Math.max(prev.stars || 0, Math.max(0, Math.min(3, stars | 0))),
    runs: (prev.runs || 0) + 1,
  };
  if(Number.isFinite(time)) next.best = prev.best != null ? Math.min(prev.best, time) : time;
  levelProgress[lv.id] = next;
  saveLevelProgress();
}
/** Короткая отметка прогресса для меню: «✓ · 12.4 с ★★☆». */
function levelProgressLabel(lv){
  const p = lv && levelProgress ? levelProgress[lv.id] : null;
  if(!p || !p.done) return '';
  const best = Number.isFinite(p.best) ? ` · ${p.best.toFixed(1)} с` : '';
  /* Прогресс лежит в localStorage и мог быть испорчен правкой руками:
     '☆'.repeat(-2) бросает RangeError и ломает всё меню. */
  const s = Math.max(0, Math.min(3, Math.trunc(Number(p.stars) || 0)));
  const stars = '★'.repeat(s) + '☆'.repeat(3 - s);
  return `${best} · ${stars}`;
}

/* ============================================================
   Опыт пилота, ранг за 30 дней и достижения (localStorage + сайт).
   Чистые правила — public/achievements.js; здесь хранение, события
   из игры, синхронизация с /api/results/progress.php и уведомления.
   ============================================================ */
const PILOT_KEY = PILOT_STORAGE_KEY;
let pilotState = null;
let pilotRun = null;                 // текущая попытка: рестарты/касания/посадка
let pilotSyncTimer = 0;
let pilotRetryTimer = 0;
let pilotSyncing = false;
let pilotSyncQueued = false;

function pilotSave(){
  try{
    /* Merge-before-write: вторая вкладка (/pilot.html) могла сохранить
       синхронизированные данные/достижения, пока шёл fetch — не затираем.
       F-19: у каждого аккаунта свой ключ, гостевой профиль — в базовом. */
    if(!pilotState) return;
    const key = pilotStorageKey(pilotState.accountId);
    const raw = localStorage.getItem(key);
    if(raw){
      let cur = null;
      try{ cur = normalizePilotState(JSON.parse(raw)); }catch(_){}
      if(cur) pilotMergeLocal(pilotState, cur);
    }
    localStorage.setItem(key, JSON.stringify(pilotState));
  }catch(_){}
}
function pilotLoadStored(accountId) {
  try{
    const key = pilotStorageKey(accountId);
    const raw = localStorage.getItem(key) || (!accountId ? localStorage.getItem(PILOT_KEY) : null);
    if(raw){
      let parsed = null;
      try{ parsed = JSON.parse(raw); }catch(_){}
      return normalizePilotState(parsed);
    }
  }catch(_){}
  return null;
}
function pilotSeedFromProgress(state){
  let seeded = 0;
  for(const lv of LEVELS){
    const p = levelProgress && levelProgress[lv.id];
    if(!p || !p.done) continue;
    if(lv.race && lv.raceId){
      const key = lv.raceId + '|' + (p.mode === 'acro' ? 'acro' : 'angle');
      const cur = state.stats.tracks[key];
      if(!cur){
        state.stats.tracks[key] = {
          done: true,
          stars: Math.max(1, Math.min(3, Number(p.stars) || 1)),
          best: Number(p.best) || 0,
          runs: Math.max(1, Number(p.runs) || 1),
          clean: false,
        };
        seeded++;
      }
    } else {
      if(!state.stats.levels[lv.id]){
        state.stats.levels[lv.id] = {
          done: true,
          stars: Math.max(0, Math.min(3, Number(p.stars) || 0)),
          best: Number(p.best) || 0,
          runs: Math.max(1, Number(p.runs) || 1),
          clean: false,
          acro: false,
        };
        seeded++;
      }
    }
  }
  return seeded;
}
function pilotLoadState(){
  const stored = pilotLoadStored(0);
  if(stored) return stored;
  const fresh = createPilotState();
  const seeded = pilotSeedFromProgress(fresh);
  if(seeded){
    const unlocked = pilotEvaluateAchievements(fresh, Date.now());
    for(const a of unlocked){
      if(fresh.achievements[a.id]) fresh.achievements[a.id].seen = true;
    }
  }
  return fresh;
}
function pilotFrontendReady(){ return !REPLAY_MODE; }
function pilotAuthReady(){ return typeof authUser !== 'undefined' && !!authUser && !NET_RELAY; }

function pilotTimeLeftText(ms){
  const left = Math.max(0, ms);
  const h = Math.floor(left / 3600000);
  const m = Math.max(1, Math.floor((left % 3600000) / 60000));
  if(h > 0) return h + ' ч ' + m + ' мин';
  return m + ' мин';
}
function pilotChipHtml(){
  if(!pilotState) return '';
  const sum = pilotSummary(pilotState);
  const fc = sum.forecast;
  const left = pilotTimeLeftText(sum.nextUpdateAt - Date.now());
  const delta = fc.windowXp - sum.windowXp;
  const deltaTxt = delta > 0 ? ` · завтра +${delta}` : (delta < 0 ? ` · завтра ${delta}` : '');
  return `<a class="st-pilot" id="stPilotChip" href="/pilot.html" target="_blank" rel="noopener" title="Лётная книжка: ранг за последние 30 дней, обновление раз в сутки">` +
    `<span class="sp-rank">🎖️ ${escapeHtml(sum.rank.title)}</span>` +
    `<span class="sp-xp">${sum.windowXp} XP за 30 дней${deltaTxt}</span>` +
    `<span class="sp-next">обновление через ${left}${sum.todayXp ? ` · сегодня +${sum.todayXp}` : ''}</span>` +
    `</a>`;
}
function renderPilotChip(){
  const el = document.getElementById('stPilotChip');
  if(el) el.outerHTML = pilotChipHtml();
}
function pilotResultHtml(res){
  if(!res) return '';
  const sum = pilotSummary(pilotState);
  const parts = [];
  parts.push(`<div class="pilot-result-card">` +
    `<div class="pr-line"><b>🎖️ ${escapeHtml(sum.rank.title)}</b> · ${sum.windowXp} XP за 30 дней` +
    (res.xp > 0 ? ` · <span class="pr-gain">+${res.xp} XP</span>` : '') + `</div>`);
  if(res.unlocked && res.unlocked.length){
    parts.push('<div class="pr-ach">' + res.unlocked.map(a =>
      `<span class="pr-ach-item">${escapeHtml(a.icon || '🏅')} ${escapeHtml(a.title)} <em>+${a.xp}</em></span>`).join('') + '</div>');
  }
  const fc = sum.forecast;
  if(sum.todayXp > 0 || fc.windowXp !== sum.windowXp){
    parts.push(`<div class="pr-next">Завтра ранг обновится: ${fc.windowXp} XP` +
      (fc.title !== sum.rank.title ? ` → ${escapeHtml(fc.title)}` : '') + `</div>`);
  }
  parts.push('</div>');
  return parts.join('');
}
function pilotToast(icon, title, sub){
  const host = document.getElementById('pilotToasts');
  if(!host) return;
  const el = document.createElement('div');
  el.className = 'pilot-toast';
  const ic = document.createElement('span');
  ic.className = 'pt-icon';
  ic.textContent = icon || '🏅';
  const body = document.createElement('span');
  body.className = 'pt-body';
  const b = document.createElement('b');
  b.textContent = title || '';
  body.appendChild(b);
  if(sub){
    const sm = document.createElement('small');
    sm.textContent = sub;
    body.appendChild(sm);
  }
  el.appendChild(ic);
  el.appendChild(body);
  host.appendChild(el);
  /* Не копим бесконечно: не больше 4 одновременно. */
  while(host.children.length > 4) host.removeChild(host.firstChild);
  setTimeout(()=>{
    el.classList.add('hide');
    setTimeout(()=>{ try{ el.remove(); }catch(_){} }, 350);
  }, 4200);
}
function pilotNotify(res){
  if(!res || !pilotFrontendReady()) return;
  for(const a of (res.unlocked || [])){
    pilotToast(a.icon || '🏅', 'Достижение: ' + a.title, '+' + a.xp + ' XP');
  }
  if((!res.unlocked || !res.unlocked.length) && res.xp > 0){
    pilotToast('✨', '+' + res.xp + ' XP', 'Опыт пилота');
  }
}
function pilotRenderUI(){
  renderPilotChip();
}
function pilotQueueSync(delay = 900){
  if(!pilotFrontendReady() || !pilotAuthReady()) return;
  if(pilotSyncTimer) clearTimeout(pilotSyncTimer);
  pilotSyncTimer = setTimeout(()=>{ pilotSyncTimer = 0; pilotSyncNow(); }, Math.max(0, delay));
}
function pilotUnsyncedAchievements(){
  const out = {};
  for(const [id, a] of Object.entries(pilotState.achievements || {})){
    if(a && !a.synced) out[id] = { at: Number(a.at) || Date.now() };
  }
  return out;
}
function pilotHandleEvent(ev, opts = {}){
  const now = Number.isFinite(opts.at) ? opts.at : Date.now();
  pilotEnsureRank(pilotState, now);
  const res = pilotApplyEvent(pilotState, Object.assign({ at: now }, ev), now);
  pilotSave();
  if(!opts.silent) pilotNotify(res);
  pilotRenderUI();
  const unsynced = Object.keys(pilotState.achievements || {}).some(id => pilotState.achievements[id] && !pilotState.achievements[id].synced);
  if(pilotState.pending.length || unsynced || (res.xp > 0) || ev.kind === 'race') pilotQueueSync(1000);
  return res;
}
async function pilotSyncNow(){
  if(!pilotFrontendReady() || !pilotAuthReady()) return false;
  if(pilotSyncing){ pilotSyncQueued = true; return false; }
  pilotSyncing = true;
  pilotSyncQueued = false;
  if(pilotRetryTimer){ clearTimeout(pilotRetryTimer); pilotRetryTimer = 0; }
  const events = pilotState.pending.slice(0, 200).map(e => {
    const out = { kind: e.kind, ref: e.ref, day: e.day };
    if(e.mode) out.mode = e.mode;
    if(e.level) out.level = e.level;
    return out;
  });
  const sentKeys = new Set(pilotState.pending.slice(0, 200).map(e => e.key || pilotEventKey(e)));
  const sentAch = pilotUnsyncedAchievements();
  const sentAchIds = Object.keys(sentAch);
  try{
    const res = await fetch(PILOT_API_URL, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ action: 'sync', events, achievements: sentAch }),
    });
    if(!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if(!data || !data.state) throw new Error('bad response');
    const sync = data.sync || data.state.sync || null;
    if(sync && Array.isArray(sync.acceptedEvents)){
      const accepted = new Set(sync.acceptedEvents);
      pilotState.pending = pilotState.pending.filter(e => !accepted.has(e.key || pilotEventKey(e)));
    }else{
      /* Старый сервер без ack: интерфейс совместимости. */
      pilotState.pending = pilotState.pending.filter(e => !sentKeys.has(e.key));
    }
    const srvAch = data.state.achievements && typeof data.state.achievements === 'object' ? data.state.achievements : {};
    const acceptedAch = sync && Array.isArray(sync.acceptedAchievements) ? new Set(sync.acceptedAchievements) : null;
    for(const id of sentAchIds){
      const local = pilotState.achievements[id];
      if(!local) continue;
      if(srvAch[id]) local.synced = true;
      else if(acceptedAch) local.synced = acceptedAch.has(id);
      else if(PILOT_ACHIEVEMENTS_BY_ID[id] && PILOT_ACHIEVEMENTS_BY_ID[id].verified) local.synced = false;
      else local.synced = true;
      if(!local.synced) local.rejected = true;
      else delete local.rejected;
    }
    for(const id of Object.keys(srvAch)){
      if(pilotState.achievements[id]){
        pilotState.achievements[id].synced = true;
        delete pilotState.achievements[id].rejected;
      }
    }
    const merged = pilotMergeServer(pilotState, data.state, Date.now());
    pilotSave();
    if(merged.unlocked && merged.unlocked.length){
      for(const a of merged.unlocked) pilotToast(a.icon || '🏅', a.title, '+' + a.xp + ' XP');
    }
    pilotRenderUI();
    if(merged.unlocked && merged.unlocked.length) pilotQueueSync(800);
    return true;
  }catch(_){
    /* Офлайн — работаем с локальным профилем; повторим позже. */
    if(pilotAuthReady() && (pilotState.pending.length || Object.keys(pilotState.achievements || {}).some(id => !pilotState.achievements[id].synced))){
      if(pilotRetryTimer) clearTimeout(pilotRetryTimer);
      pilotRetryTimer = setTimeout(()=>{ pilotRetryTimer = 0; pilotSyncNow(); }, 20000);
    }
    return false;
  }finally{
    pilotSyncing = false;
    if(pilotSyncQueued && pilotAuthReady()){
      pilotSyncQueued = false;
      pilotQueueSync(400);
    }
    /* F-16: отклонённые/неподтверждённые события остаются в pending —
       повторяем позже (например, solo ждёт записи в solo_records). */
    const unsyncedLeft = pilotState && (
      (pilotState.pending && pilotState.pending.length) ||
      Object.values(pilotState.achievements || {}).some(a => a && !a.synced));
    if(unsyncedLeft && pilotAuthReady() && !pilotRetryTimer && !pilotSyncQueued){
      pilotRetryTimer = setTimeout(()=>{ pilotRetryTimer = 0; pilotSyncNow(); }, 20000);
    }
  }
}
function pilotOnAuthChange(){
  if(pilotAuthReady()){
    const uid = Number(authUser && authUser.id) || 0;
    /* Смена аккаунта в том же браузере: не сливаем чужой локальный профиль
       в новый аккаунт. Гостевой профиль при первом входе, наоборот,
       подхватывается и синхронизируется с аккаунтом. */
    if(uid && Number(pilotState.accountId || 0) !== uid){
      const prevUid = Number(pilotState.accountId || 0);
      if(prevUid) pilotSave();            /* сохранить старый профиль под его ключом */
      const own = pilotLoadStored(uid);
      if(own){
        pilotState = own;
        pilotState.accountId = uid;
      }else if(!prevUid){
        /* Первый вход с гостевого профиля: клонируем гостя в аккаунт,
           но гостевой ключ не удаляем (F-19). */
        pilotState = normalizePilotState(JSON.parse(JSON.stringify(pilotState)));
        pilotState.accountId = uid;
      }else{
        pilotState = createPilotState();
        pilotState.accountId = uid;
      }
      pilotEnsureRank(pilotState, Date.now());
      pilotSave();
      pilotRenderUI();
    }
    pilotSyncNow();
  }else{
    pilotRenderUI();
  }
}

function pilotCollectRunMeta(lv){
  const run = pilotRun || {};
  return {
    restarts: Math.max(0, Math.trunc(Number(run.restarts) || 0)),
    gateHits: Math.max(0, Math.trunc(Number(run.gateHits) || 0)),
    softLanding: !!run.softLanding,
    lowBattery: !!run.lowBattery,
    motorFail: !!(lv && lv.emergency && levelState && levelState.emergencyAt != null),
    gates: levelState ? Math.max(0, Number(levelState.progress) || 0) : 0,
  };
}
function pilotLocalFinish(lv, stars, time){
  if(!lv || !pilotFrontendReady()) return null;
  const meta = pilotCollectRunMeta(lv);
  const ev = lv.race && lv.raceId
    ? Object.assign({ kind: 'solo', ref: lv.raceId, mode: flightMode, stars, time }, meta)
    : Object.assign({ kind: 'lesson', ref: lv.id, mode: flightMode, stars, time }, meta);
  return pilotHandleEvent(ev, { silent: true });
}
function pilotVisitLevelMap(lv){
  if(!lv || !pilotFrontendReady() || !pilotState) return;
  if(typeof netRoom !== 'undefined' && netRoom.active && typeof netSelfIsSpectator === 'function' && netSelfIsSpectator()) return;
  let mapId = '';
  if(lv.free){
    mapId = (typeof cfgMaps !== 'undefined' && cfgMaps.some(o => o.id === cfg.map)) ? cfg.map : 'meadow';
  } else if(lv.race){
    mapId = lv.terrain || (lv.map === 'stadium' ? 'stadium' : '');
  }
  if(!mapId || pilotState.stats.maps[mapId]) return;
  pilotHandleEvent({ kind: 'map', ref: mapId }, { silent: false });
}
function pilotRecordNetRace(){
  if(!pilotFrontendReady() || !pilotState) return;
  if(!netRoom.active || netSelfIsSpectator && netSelfIsSpectator()) return;
  const epoch = String(netRace.epoch || '');
  if(!epoch || netRace.pilotRecordEpoch === epoch) return;
  const myId = Number(netRoom.selfId);
  const rows = netRaceSortRows();
  const idx = rows.findIndex(r => Number(r.id) === myId);
  if(idx < 0) return;
  netRace.pilotRecordEpoch = epoch;
  const params = (netRoom.info && netRoom.info.params) || {};
  const total = Math.max(1, rows.filter(r => {
    const p = netRace.roster.get(Number(r.id));
    return !p || (p.role || 'racer') === 'racer';
  }).length);
  const src = params.pair ? 'pair' : 'net';
  pilotHandleEvent({
    kind: 'race', source: src, first: src === 'pair',
    place: idx + 1, total, rated: !!params.rated,
    failed: !!netRace.selfFailed, time: raceElapsedTime(),
  });
}
function pilotRecordTournamentHeat(state){
  if(!pilotFrontendReady() || !state || !netIsTournament()) return;
  const round = Number(state.round) || 0;
  const heat = state.heats && state.heats[String(round)];
  const rows = heat && Array.isArray(heat.rows) ? heat.rows : [];
  if(!rows.length) return;
  const key = round + ':' + String(state.phase || '');
  if(netRoom.tournamentPilotKey === key) return;
  const me = rows.find(r => Number(r.user_id) === Number(netRoom.selfId));
  if(!me) return;
  netRoom.tournamentPilotKey = key;
  pilotHandleEvent({
    kind: 'race', source: 'tournament', first: round === 1,
    place: Number(me.place) || 0, total: rows.length,
    failed: !!me.failed && !me.done,
    time: Number(me.fin != null ? me.fin : me.time) || 0,
  });
}
function pilotRecordCompHeat(failed){
  if(!pilotFrontendReady()) return;
  pilotHandleEvent({
    kind: 'race', source: 'comp', first: true,
    place: 0, total: 0, failed: !!failed, time: raceElapsedTime(),
  }, { silent: true });
}
function pilotInit(){
  pilotState = pilotLoadState();
  pilotEnsureRank(pilotState, Date.now());
  pilotSave();
}
pilotInit();

/* --- валидация описаний уровней (?debug / ?validate и tools/check-levels.mjs) --- */
const GATE_TYPES = new Set(['ring', 'hover', 'heading', 'altitude', 'land']);
const LEVEL_TERRAINS = new Set([
  'forest', 'city', 'village', 'quarry', 'port', 'alpine',
  'metro', 'skyport', 'foundry', 'city17', 'ravenholm',
]);
function validateLevels(){
  const errors = [], ids = new Set(), raceIds = new Set();
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  const okPos = pos => Array.isArray(pos) && pos.length === 3 && pos.every(isNum);
  LEVELS.forEach((lv, i)=>{
    const at = `LEVELS[${i}] (${lv && lv.id ? lv.id : 'без id'})`;
    const err = (m)=>{ errors.push(`${at}: ${m}`); };
    if(!lv || typeof lv !== 'object'){ err('не объект'); return; }
    if(typeof lv.id !== 'string' || !lv.id.trim()) err('нет id');
    else if(ids.has(lv.id)) err(`повтор id «${lv.id}»`);
    else ids.add(lv.id);
    if(typeof lv.name !== 'string' || !lv.name) err('нет name');
    if(typeof lv.brief !== 'string' || !lv.brief) err('нет brief');
    const s = lv.start;
    if(!s || !isNum(s.x) || !isNum(s.y) || !isNum(s.z)) err('start: нужны числа x/y/z');
    else if(s.yaw != null && !isNum(s.yaw)) err('start.yaw должен быть числом');
    if(!Array.isArray(lv.gates) || !lv.gates.length) err('пустой gates');
    const gates = Array.isArray(lv.gates) ? lv.gates : [];
    gates.forEach((g, gi)=>{
      const gAt = `gates[${gi}]`;
      if(!g || typeof g !== 'object'){ err(`${gAt}: не объект`); return; }
      if(!GATE_TYPES.has(g.type)) err(`${gAt}: неизвестный type «${g.type}»`);
      if(['ring', 'hover', 'land', 'altitude'].includes(g.type) && !okPos(g.pos)) err(`${gAt}: pos должен быть [x, y, z]`);
      if(['ring', 'hover', 'land'].includes(g.type) && !(isNum(g.r) && g.r > 0)) err(`${gAt}: r > 0`);
      if(g.type === 'hover' && g.altTol != null && !(isNum(g.altTol) && g.altTol > 0)) err(`${gAt}: altTol > 0`);
      if((g.type === 'hover' || g.type === 'heading') && !(isNum(g.hold) && g.hold > 0)) err(`${gAt}: hold > 0`);
      if(g.type === 'heading'){
        if(!(isNum(g.target) && g.target >= 0 && g.target <= 360)) err(`${gAt}: target 0…360`);
        if(g.tol != null && !(isNum(g.tol) && g.tol > 0)) err(`${gAt}: tol > 0`);
        if(g.minAlt != null && g.maxAlt != null && g.minAlt >= g.maxAlt) err(`${gAt}: minAlt < maxAlt`);
      }
      if(g.type === 'land' && g.maxSpeed != null && !(isNum(g.maxSpeed) && g.maxSpeed > 0)) err(`${gAt}: maxSpeed > 0`);
      if(g.faceYaw != null && !isNum(g.faceYaw)) err(`${gAt}: faceYaw должен быть числом`);
    });
    if(lv.constraints){
      for(const k of ['maxAlt', 'maxSpeed', 'maxRoll', 'grace']){
        const v = lv.constraints[k];
        if(v != null && !(isNum(v) && v > 0)) err(`constraints.${k} > 0`);
      }
    }
    if(lv.obstacles != null && !Array.isArray(lv.obstacles)) err('obstacles должен быть массивом');
    (Array.isArray(lv.obstacles) ? lv.obstacles : []).forEach((o, oi)=>{
      if(!okPos(o && o.pos)) err(`obstacles[${oi}].pos`);
      if(!Array.isArray(o && o.size) || o.size.length !== 3 || !o.size.every(v => isNum(v) && v > 0)) err(`obstacles[${oi}].size`);
      if(o && o.yaw != null && !isNum(o.yaw)) err(`obstacles[${oi}].yaw`);
    });
    if(lv.emergency){
      for(const k of ['delay', 'yawBias', 'climbScale', 'pitchScale', 'rollScale']){
        if(!isNum(lv.emergency[k])) err(`emergency.${k} должен быть числом`);
      }
    }
    if(lv.timeLimit != null && !(isNum(lv.timeLimit) && lv.timeLimit > 0)) err('timeLimit > 0');
    for(const k of ['star3', 'star2']){
      if(lv[k] != null && !(isNum(lv[k]) && lv[k] > 0)) err(`${k} > 0`);
    }
    if(isNum(lv.star3) && isNum(lv.star2) && lv.star3 >= lv.star2) err('star3 должен быть меньше star2');
    if(isNum(lv.star2) && isNum(lv.timeLimit) && lv.star2 >= lv.timeLimit) err('star2 должен быть меньше timeLimit');
    if(lv.race){
      if(typeof lv.raceId !== 'string' || !lv.raceId) err('для race нужен raceId');
      else if(raceIds.has(lv.raceId)) err(`повтор raceId «${lv.raceId}»`);
      else raceIds.add(lv.raceId);
    }
    if(lv.terrain && !LEVEL_TERRAINS.has(lv.terrain)) err(`неизвестный terrain «${lv.terrain}»`);
  });
  return errors;
}
/** Возвращает список ошибок (пусто — всё в порядке) и печатает его в консоль. */
function reportLevelValidation(){
  const errors = validateLevels();
  if(errors.length) console.error('[levels] найдены ошибки:\n' + errors.join('\n'));
  else console.info(`[levels] ${LEVELS.length} уровней: ошибок нет`);
  return errors;
}
function maybeReportLevelValidation(){
  if(!(NET_QS.has('debug') || NET_QS.has('validate'))) return;
  /* Отладочные точки входа: проверка данных и загрузка по id из консоли. */
  window.flyLevels = LEVELS;
  window.flyValidateLevels = validateLevels;
  window.flyLoadLevel = loadLevel;
  window.flyLevelProgress = () => JSON.parse(JSON.stringify(levelProgress));
  window.flyNoteLevelResult = noteLevelResult;
  /* Дымовой прогон старта соревнования без реальной комнаты/WS. */
  window.flyDebugCompBegin = compBeginHeat;
  window.flyDebugRace = netRace;
  window.flyDebugSolo = () => ({
    active: !!soloCountdown.active,
    left: Number(soloCountdown.left) || 0,
    goLeft: Number(soloCountdown.goLeft) || 0,
    visible: !!soloCountdown.visible,
    text: countdownEl ? countdownEl.textContent : '',
    shown: !!(countdownEl && countdownEl.classList.contains('show')),
    elapsed: raceElapsedTime(),
    levelId: (LEVELS[currentLevelIndex] || {}).id || '',
    paused: !!paused,
  });
  window.flyDebugCfg = () => ({
    model: cfg.model | 0, motor: cfg.motor | 0, prop: cfg.prop | 0, battery: cfg.battery | 0,
  });
  window.flyDebugNpc = npcDebugInfo;
  window.flyDebugNpcRace = npcRaceDebugInfo;
  window.flyDebugNpcRaceForce = npcRaceDebugForce;
  window.flyDebugCompleteLevel = () => completeLevel();
  window.flyDebugRestart = () => restartLevel();
  window.flyPilot = () => JSON.parse(JSON.stringify(pilotState));
  window.flyPilotSummary = () => pilotSummary(pilotState);
  window.flyPilotEvent = (ev) => pilotHandleEvent(ev || {});
  window.flyPilotSync = () => pilotSyncNow();
  window.flyPilotReset = () => {
    pilotState = createPilotState();
    pilotEnsureRank(pilotState, Date.now());
    pilotSave();
    pilotRenderUI();
    return JSON.parse(JSON.stringify(pilotState));
  };
  window.flyDebugRaceLine = () => {
    const lv = LEVELS[currentLevelIndex];
    const line = raceLineFor(lv);
    const tubes = levelRoot.children.filter(c => c && c.geometry && c.geometry.type === 'TubeGeometry'
      && c.geometry.parameters && (c.geometry.parameters.radius === .24 || c.geometry.parameters.radius === .075)).length;
    if(!line) return { id:lv && lv.id, raceId:lv && lv.raceId, race:!!(lv && lv.race), line:null, tubes };
    const pts = line.points || [];
    return {
      id:lv && lv.id, raceId:lv && lv.raceId, race:!!(lv && lv.race),
      hasCurve:!!line.curve, points:pts.length, closed:line.closed !== false,
      finite:pts.length ? pts.every(p => p.every(Number.isFinite)) : true,
      length:line.length || 0, lapTime:line.lapTime || 0, maxSpeed:line.maxSpeed || 0,
      blocked:line.blocked != null ? line.blocked : 0,
      tubes,
    };
  };
  window.flyDebugDynInfo = (t) => {
    const lv = LEVELS[currentLevelIndex];
    if(typeof t === 'number' && levelDyn && typeof levelDyn.update === 'function'){
      levelDyn.update(0, t);
    }
    if(!levelDyn) return { id: lv && lv.id, race: !!(lv && lv.race), terrain: (lv && lv.terrain) || '', count: 0, solids: [] };
    const solids = levelDyn.solids.map((s) => {
      s.obj.updateWorldMatrix(true, true);
      const p = new THREE.Vector3(); s.obj.getWorldPosition(p);
      const cp = p.clone();
      if(s.offset){
        const q = new THREE.Quaternion(); s.obj.getWorldQuaternion(q);
        cp.add(new THREE.Vector3(s.offset[0] || 0, s.offset[1] || 0, s.offset[2] || 0).applyQuaternion(q));
      }
      const box = new THREE.Box3();
      const vtx = new THREE.Vector3();
      s.obj.traverse((o) => {
        if(!o.isMesh || !o.geometry) return;
        const prm = o.geometry.parameters || {};
        if(o.geometry.type === 'SphereGeometry' && prm.radius <= 0.3) return; /* маячок-лампа */
        const attr = o.geometry.attributes && o.geometry.attributes.position;
        if(!attr) return;
        for(let i = 0; i < attr.count; i++){
          vtx.fromBufferAttribute(attr, i).applyMatrix4(o.matrixWorld);
          box.expandByPoint(vtx);
        }
      });
      const vs = new THREE.Vector3(); box.getSize(vs);
      const vc = new THREE.Vector3(); box.getCenter(vc);
      return {
        shape: s.shape || 'box',
        pos: [p.x, p.y, p.z],
        cpos: [cp.x, cp.y, cp.z],
        offset: s.offset || null,
        size: s.size || null,
        radius: s.radius, halfLen: s.halfLen, yaw: s.yaw,
        visMin: [box.min.x, box.min.y, box.min.z],
        visMax: [box.max.x, box.max.y, box.max.z],
        visSize: [vs.x, vs.y, vs.z],
        visCenter: [vc.x, vc.y, vc.z],
        visible: !!s.obj.visible,
      };
    });
    return {
      id: lv && lv.id, race: !!(lv && lv.race), terrain: (lv && lv.terrain) || '',
      count: solids.length, solids,
    };
  };
  window.flyDebugDynCollide = (index) => {
    if(!levelDyn || !levelDyn.solids || !levelDyn.solids[index]) return null;
    const s = levelDyn.solids[index];
    s.obj.updateWorldMatrix(true, true);
    const p = new THREE.Vector3(); s.obj.getWorldPosition(p);
    if(s.offset){
      const q = new THREE.Quaternion(); s.obj.getWorldQuaternion(q);
      p.add(new THREE.Vector3(s.offset[0] || 0, s.offset[1] || 0, s.offset[2] || 0).applyQuaternion(q));
    }
    const savedPos = state.pos.clone(), savedVel = state.vel.clone();
    let moved = 0, dv = 0;
    for(const v of [[1, .3, -.5], [-1, -.3, .5], [0, 1, 0], [0, -1, 0]]){
      state.pos.copy(p); state.vel.set(v[0], v[1], v[2]);
      const v0 = state.vel.clone();
      resolveCollisions();
      moved = Math.max(moved, state.pos.distanceTo(p));
      dv = Math.max(dv, state.vel.distanceTo(v0));
    }
    state.pos.copy(savedPos); state.vel.copy(savedVel);
    return { moved, dv };
  };
  window.flyPreloadAssets = (pack) => {
    const packs = pack || pilotAssetPackForLevel(LEVELS[currentLevelIndex]);
    return Promise.all((Array.isArray(packs) ? packs : [packs]).filter(Boolean).map(p => preloadPack(p)));
  };
  window.flyDebugAssets = () => {
    const s = assetStats();
    let assetRoots = 0, assetInstancedMeshes = 0, assetMeshes = 0;
    levelRoot.traverse(o => {
      if(o.userData && o.userData.assetKey) assetRoots++;
      if(o.userData && o.userData.assetShared) assetMeshes++;
      if(o.isInstancedMesh) assetInstancedMeshes++;
    });
    const lv = LEVELS[currentLevelIndex];
    return {
      ...s, level: lv && lv.id, terrain: lv && lv.terrain, raceId: lv && lv.raceId,
      assetRoots, assetMeshes, assetInstancedMeshes,
      drawCalls: renderer.info.render.calls, triangles: renderer.info.render.triangles,
    };
  };
  window.flyDebugNet = {
    connect: () => { if(NET_RELAY) relayConnect(); },
    create: netCreate,
    quick: netQuick,
    start: hostStart,
    send: () => netRaceSendState(true),
    snapshot: () => ({
      relayReady,
      active: netRoom.active,
      roomId: Number(netRoom.id) || 0,
      hostId: Number(netRoom.info && netRoom.info.host_user_id) || 0,
      selfId: Number(netRoom.selfId) || 0,
      peers: [...netRoom.peers.values()].map((p) => ({ id: p.userId, open: !!p.open })),
      phase: netRace.phase,
      raceActive: !!netRace.active,
      epoch: netRace.epoch,
      startedAt: Number(netRace.startedAt) || 0,
      elapsed: raceElapsedTime(),
      /* Синхронизация часов релея: без неё старт считается от получения. */
      clockOk: !!relayClock.ok,
      clockRtt: Number(relayClock.rtt) || 0,
      lobby: netRoom.lobbyRooms.map((r) => ({ id: r.id, count: r.count, started: r.started })),
    }),
  };
  reportLevelValidation();
}

/* --- гидирующая стрелка --- */
const guideArrow = new THREE.Group();
{
  const m = new THREE.MeshBasicMaterial({ color:0x9fd0ff, transparent:true, opacity:.92, depthTest:false });
  const shaft = new THREE.Mesh(new THREE.BoxGeometry(0.12,0.12,0.5), m);
  shaft.position.z = 0.15; guideArrow.add(shaft);
  const head = new THREE.Mesh(new THREE.ConeGeometry(0.24,0.44,12), m);
  head.rotation.x = Math.PI/2; head.position.z = 0.58; guideArrow.add(head);
}
guideArrow.visible = false; guideArrow.renderOrder = 999; scene.add(guideArrow);

/* --- подсветка активной цели (всё кольцо целиком) --- */
const HL_ACTIVE = new THREE.Color(0xffe066);
const HL_ACTIVE_EM = new THREE.Color(0xffcf33);
const HL_DONE = new THREE.Color(0x39d353);
function updateGateHighlight(t){
  if(!levelState) return;
  const active = activeGate();
  const pulse = 0.5 + 0.5*Math.sin(t*6);
  for(const g of levelGates){
    if(!g.mat) continue;                 /* heading — без меша */
    if(g.done){
      g.mat.color.copy(HL_DONE);
      g.mat.emissive.copy(HL_DONE);
      g.mat.emissiveIntensity = 0.45;
      if(g.mat.transparent) g.mat.opacity = 0.4;
      if(g.zoneMat) g.zoneMat.opacity = 0.06;
    } else if(g === active){
      g.mat.color.copy(HL_ACTIVE);
      g.mat.emissive.copy(HL_ACTIVE_EM);
      g.mat.emissiveIntensity = 0.9 + 1.1*pulse;
      if(g.mat.transparent) g.mat.opacity = 1.0;
      if(g.zoneMat) g.zoneMat.opacity = 0.16 + 0.14*pulse;
    } else {
      g.mat.color.setHex(g.baseColor ?? 0x3b9dff);
      g.mat.emissive.setHex(g.baseColor ?? 0x3b9dff);
      g.mat.emissiveIntensity = 0.22;
      if(g.mat.transparent) g.mat.opacity = 0.7;
      if(g.zoneMat) g.zoneMat.opacity = 0.09;
    }
    if(g.netMat){
      g.netMat.color.copy(g.mat.color);
      if(g.done) g.netMat.opacity = 0.05;
      else if(g === active) g.netMat.opacity = 0.24 + 0.14*pulse;
      else g.netMat.opacity = 0.12;
    }
  }
}

/* --- декор карт свободного полёта --- */

function makeBuildingRow(x, z, w, h, d, color){
  const box = new THREE.Mesh(
    new THREE.BoxGeometry(w,h,d),
    new THREE.MeshStandardMaterial({ color, roughness:.8 })
  );
  box.position.set(x, h/2, z);
  box.castShadow = true; box.receiveShadow = true;
  levelRoot.add(box);
  addSolid(x, h/2, z, w, h, d);
}
function makeRock(x, z, s=1){
  const h = (7 + rnd()*14) * s;
  const r = (2 + rnd()*3.4) * s;
  const rock = new THREE.Mesh(
    new THREE.ConeGeometry(r, h, 7+rnd()*5|0),
    new THREE.MeshStandardMaterial({ color:0x8a7a5f, roughness:1 })
  );
  rock.position.set(x, h/2, z);
  rock.rotation.y = rnd()*Math.PI*2;
  rock.castShadow = true; rock.receiveShadow = true;
  levelRoot.add(rock);
  /* Приближённый габарит скалы: важнее не пролетать сквозь неё, чем
     повторить форму конуса пиксель-в-пиксель. */
  addSolid(x, h/2, z, r*1.5, h, r*1.5);
}

/* Квадрат расстояния от точки (ax,az) до отрезка (px,pz)-(qx,qz). */
function segDist2(px, pz, qx, qz, ax, az){
  const dx = qx-px, dz = qz-pz;
  const l2 = dx*dx + dz*dz;
  let t = l2 > 0 ? ((ax-px)*dx + (az-pz)*dz) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = px + dx*t, cz = pz + dz*t;
  return (ax-cx)*(ax-cx) + (az-cz)*(az-cz);
}
/* Коридор вдоль трассы: точка свободна, если она дальше `clear` от любой
   цели и от отрезков между последовательными целями. Без списка целей —
   свободно везде (обычный декор карты). */
function makeDecorClear(gates, clear){
  if(!gates || !gates.length) return ()=>true;
  const pts = gates.map(g=>[g.pos[0], g.pos[2]]);
  const c2 = clear*clear;
  return (x, z)=>{
    for(let i=0;i<pts.length;i++){
      const dx = x-pts[i][0], dz = z-pts[i][1];
      if(dx*dx + dz*dz < c2) return false;
      if(i > 0 && segDist2(pts[i-1][0], pts[i-1][1], pts[i][0], pts[i][1], x, z) < c2) return false;
    }
    return true;
  };
}

function buildMapDecor(kind, gates){
  seed = (kind === 'city') ? 4242 : (kind === 'canyon') ? 90210 : 1337;
  const clear = makeDecorClear(gates, kind === 'city' ? 15 : kind === 'canyon' ? 15 : 9);
  const pines = [], birches = [];
  if(kind === 'city'){
    /* кварталы — GLB-здания (6 вариантов) и деревья; коллайдеры как раньше */
    const buckets = CITY_BUILDING_VARIANTS.map(() => []);
    for(let i = 0; i < 30; i++){
      const a = rnd()*Math.PI*2, r = 26 + rnd()*190;
      const x = Math.cos(a)*r, z = Math.sin(a)*r;
      const w = 8+rnd()*7, h = 9+rnd()*22, d = 8+rnd()*7;
      if(!clear(x, z)) continue;
      const vi = cityBuildingVariantFor(h);
      const V = CITY_BUILDING_VARIANTS[vi];
      const sy = Math.max(0.8, Math.min(1.34, h / V.h));
      const hReal = V.h * sy;
      buckets[vi].push({ x, y:0, z, sx:w / V.w, sy, sz:d / V.d, yaw:0 });
      addSolid(x, hReal/2, z, w, hReal, d);
    }
    const facade = makeCityFacadeTexture();
    const tints = [0xaab2bf, 0x939dad, 0xb8b0a3, 0x8792a4, 0xc0b6a9, 0x9aa4b6];
    buckets.forEach((items, vi) => {
      if(!items.length) return;
      const V = CITY_BUILDING_VARIANTS[vi];
      addLevelInstancedAsset(V.key, items, (g)=>cityBuildingFallback(g, items, V, facade, tints));
    });
    for(let i = 0; i < 22; i++){
      const a = rnd()*Math.PI*2, r = 22 + rnd()*120;
      const x = Math.cos(a)*r, z = Math.sin(a)*r;
      if(!clear(x, z)) continue;
      const item = { x, y:0, z, s:0.8 + rnd()*0.8, yaw:rnd()*Math.PI*2 };
      if(rnd() < 0.55) pines.push(item); else birches.push(item);
    }
    spawnTreeInstances(pines, birches, {});
  } else if(kind === 'canyon'){
    /* скальные шпили a/b/c (как в карьере) вместо растянутых валунов */
    const buckets = QUARRY_ROCK_KEYS.map(() => []);
    let rn = 0;
    for(let i = 0; i < 42; i++){
      const a = rnd()*Math.PI*2, r = 18 + rnd()*200;
      const x = Math.cos(a)*r, z = Math.sin(a)*r;
      if(!clear(x, z)) continue;
      const s = 0.9 + rnd()*1.5;
      const h = (7 + rnd()*14) * s;
      const rad = (2 + rnd()*3.4) * s;
      buckets[rn % 3].push({ x, y:0, z, sx:rad * 0.9, sy:h / QUARRY_ROCK_H, sz:rad * 0.9, yaw:rnd()*Math.PI*2 });
      addSolid(x, h/2, z, rad*1.5, h, rad*1.5);
      rn++;
    }
    buckets.forEach((items, vi) => {
      if(!items.length) return;
      addLevelInstancedAsset(QUARRY_ROCK_KEYS[vi], items, (g)=>{
        const rock = new THREE.InstancedMesh(new THREE.ConeGeometry(1, 1, 8),
          new THREE.MeshStandardMaterial({ color:0x8a7a5f, roughness:1 }), items.length);
        const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
        items.forEach((it, i)=>{
          const h = it.sy * QUARRY_ROCK_H;
          q.setFromAxisAngle(Y_AXIS, it.yaw); sc.set(it.sx / 0.9, h, it.sz / 0.9);
          tr.set(it.x, h / 2, it.z); m.compose(tr, q, sc); rock.setMatrixAt(i, m);
        });
        rock.instanceMatrix.needsUpdate = true; rock.castShadow = true; g.add(rock);
      });
    });
    /* редкие деревья в расщелинах */
    for(let i = 0; i < 12; i++){
      const a = rnd()*Math.PI*2, r = 25 + rnd()*160;
      const x = Math.cos(a)*r, z = Math.sin(a)*r;
      if(!clear(x, z)) continue;
      const item = { x, y:0, z, s:0.7 + rnd()*0.9, yaw:rnd()*Math.PI*2 };
      if(rnd() < 0.6) pines.push(item); else birches.push(item);
    }
    spawnTreeInstances(pines, birches, {});
  } else {
    /* луг — GLB-деревья вместо конусов */
    for(let i = 0; i < 46; i++){
      const a = rnd()*Math.PI*2, r = 20 + rnd()*170;
      const x = Math.cos(a)*r, z = Math.sin(a)*r;
      if(!clear(x, z)) continue;
      const item = { x, y:0, z, s:0.8 + rnd()*1.4, yaw:rnd()*Math.PI*2 };
      if(rnd() < 0.55) pines.push(item); else birches.push(item);
    }
    spawnTreeInstances(pines, birches, {});
  }
}

/* ============================================================
   NPC СВОБОДНОГО ПОЛЁТА
   Компания/соперники для одиночного «Свободного полёта»: замкнутые
   маршруты над картой (проверены buildRaceLine по коллайдерам), плавные
   манёвры, расхождение с игроком и между собой. Контакта нет — физика
   игрока не меняется. В сети/гонках/повторе NPC не создаются.
   ============================================================ */
const NPC_FREE_ROUTE_SPECS = Object.freeze({
  meadow: Object.freeze({
    radii:[42, 72, 108], base:[11, 18, 26], wave:[2.2, 3.0, 4.0],
    phase:[0.4, 1.8, 3.3],
  }),
  city: Object.freeze({
    radii:[44, 76, 110], base:[20, 28, 38], wave:[2.2, 3.2, 4.2],
    phase:[0.9, 2.3, 4.0],
  }),
  canyon: Object.freeze({
    radii:[46, 80, 114], base:[27, 39, 52], wave:[3.0, 4.2, 5.4],
    phase:[0.2, 1.7, 3.6],
  }),
});

/* Верхняя точка коллайдеров рядом с (x,z): нужна, чтобы опорные точки
   маршрута гарантированно проходили выше домов и скал. */
function npcMaxTopNear(x, z, radius, solids){
  let top = 0;
  for(let i=0;i<solids.length;i++){
    const o = solids[i];
    if(!o || !o.pos || !o.size) continue;
    const h = o.size[1];
    const r = Math.hypot(o.size[0], o.size[2]) * .5 + radius;
    const dx = x - o.pos[0], dz = z - o.pos[2];
    if(dx*dx + dz*dz <= r*r) top = Math.max(top, o.pos[1] + h*.5);
  }
  return top;
}

/* Замкнутый маршрут-эшелон для карты: кольцо с плавной волной радиуса и
   высоты, поднятое над местными препятствиями. Если после сглаживания
   остались заблокированные точки — поднимаем эшелон и пробуем снова. */
function buildNpcFreeRoute(mapId, variant, altitudeBonus){
  const spec = NPC_FREE_ROUTE_SPECS[mapId] || NPC_FREE_ROUTE_SPECS.meadow;
  const altBonus = Number.isFinite(altitudeBonus) ? Math.max(0, altitudeBonus) : 0;
  const lv = levelSpec || LEVELS[currentLevelIndex];
  const solids = (lv && Array.isArray(lv.obstacles) ? lv.obstacles : []).concat(trackSolids);
  const bounds = {
    minX:-WORLD_LIMIT + 28, maxX:WORLD_LIMIT - 28,
    minZ:-WORLD_LIMIT + 28, maxZ:WORLD_LIMIT - 28,
  };
  const count = 20;
  const R0 = spec.radii[variant] || spec.radii[0];
  const baseY = spec.base[variant] || spec.base[0];
  const waveY = spec.wave[variant] || spec.wave[0];
  const phase0 = spec.phase[variant] || 0;
  for(let attempt=0; attempt<6; attempt++){
    const lift = attempt * 5;
    const anchors = [];
    for(let k=0;k<count;k++){
      const th = (k / count) * Math.PI * 2 + phase0;
      const r = R0 * (1 + .075*Math.sin(3*th + variant*1.3) + .035*Math.cos(2*th + .6));
      const x = Math.cos(th) * r, z = Math.sin(th) * r;
      const top = npcMaxTopNear(x, z, 13, solids);
      const wv = waveY * Math.sin(2*th + .8 + variant*.9) + waveY*.35*Math.sin(3*th + 2.1);
      const overTop = top > 0 ? top + 5.6 + Math.max(0, wv)*.45 : 0;
      const y = Math.max(baseY + lift + wv, overTop, 7.5) + altBonus;
      anchors.push({ type:'ring', pos:[x, y, z], r:3 });
    }
    const line = buildRaceLine({
      gates:anchors,
      terrain:null,
      solids,
      bounds,
      minAlt:4.5,
      groundClearance:3.0,
      solidMargin:1.25,
      maxDeviation:4.5,
      passes:6,
    });
    if(!line || line.blocked !== 0 || !Array.isArray(line.points) || line.points.length < 8) continue;
    const route = normalizeNpcRoute(line.points);
    if(!route) continue;
    route.mapId = mapId;
    route.variant = variant;
    route.attempts = attempt;
    route.pointCount = route.points.length;
    return route;
  }
  return null;
}

/* F-14: подготовленные статические коллайдеры уровня (cos/sin и полугабариты
   считаются один раз на уровень, а не на каждый trial каждого NPC 120 Гц). */
const _npcStaticCache = { ref:null, trackLen:-1, stadiumLen:-1, list:null };
function npcStaticBoxes(){
  const lv = levelSpec || LEVELS[currentLevelIndex];
  const ref = levelState || lv;
  if(_npcStaticCache.ref === ref && _npcStaticCache.list
     && _npcStaticCache.trackLen === trackSolids.length
     && _npcStaticCache.stadiumLen === stadiumSolids.length) return _npcStaticCache.list;
  const list = [];
  const add = (o)=>{
    if(!o || !o.pos || !o.size) return;
    const yaw = o.yaw || 0;
    list.push({
      cx:o.pos[0], cy:o.pos[1], cz:o.pos[2],
      hx:o.size[0]*.5, hy:o.size[1]*.5, hz:o.size[2]*.5,
      cos:Math.cos(yaw), sin:Math.sin(yaw),
    });
  };
  if(lv && lv.obstacles) for(const o of lv.obstacles) add(o);
  for(const o of trackSolids) add(o);
  for(const o of stadiumSolids) add(o);
  _npcStaticCache.ref = ref;
  _npcStaticCache.trackLen = trackSolids.length;
  _npcStaticCache.stadiumLen = stadiumSolids.length;
  _npcStaticCache.list = list;
  return list;
}
function npcBoxBlocks(b, x, y, z, margin){
  const dy = y - b.cy;
  if(Math.abs(dy) >= b.hy + margin) return false;
  const dx = x - b.cx, dz = z - b.cz;
  const lx = dx * b.cos - dz * b.sin;
  const lz = dx * b.sin + dz * b.cos;
  return Math.abs(lx) < b.hx + margin && Math.abs(lz) < b.hz + margin;
}

/* Точка свободна для NPC: над землёй, в границах мира, вне AABB/OBB
   домов и скал (с запасом на габарит дрона и отклонение от линии). */
function npcPointSafe(x, y, z){
  if(!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  if(y < 4.5 || y > 130) return false;
  const lim = WORLD_LIMIT - 16;
  if(Math.abs(x) > lim || Math.abs(z) > lim) return false;
  if(terrainFn && y < terrainFn(x, z) + 3.2) return false;
  const boxes = npcStaticBoxes();
  for(let i = 0; i < boxes.length; i++) if(npcBoxBlocks(boxes[i], x, y, z, 1.15)) return false;
  return true;
}

function makeNpcVisual(pilot){
  const root = new THREE.Group();
  const model = DRONE_MODELS[pilot.index % DRONE_MODELS.length];
  const built = makeDroneMeshLow(model);
  built.group.rotation.order = 'YXZ';
  /* Цветной маячок, чтобы различать борта с дистанции. */
  const beacon = new THREE.Mesh(
    new THREE.SphereGeometry(.11, 8, 6),
    new THREE.MeshBasicMaterial({ color:pilot.color })
  );
  beacon.position.set(0, .42 * model.scale, 0);
  built.group.add(beacon);
  root.add(built.group);
  const label = makeNameLabel(pilot.name);
  label.position.set(0, 1.5 + .22 * model.scale, 0);
  root.add(label);
  root.position.set(pilot.pos.x, pilot.pos.y, pilot.pos.z);
  root.rotation.y = pilot.yaw;
  built.group.rotation.set(pilot.pitch, 0, pilot.roll);
  return { root, mesh:built.group, props:built.props, label };
}

/* Собрать NPC для текущего свободного полёта (после buildLevelScene). */
function buildNpcRivals(lv){
  npcState = null;
  if(!lv || !lv.free || REPLAY_MODE) return;
  if(netRoom.info || netRoom.active || netRoom.compBlocked || netRace.active || netSpectator) return;
  if(COMP_ADMIN_PAGE || NET_AUTO_COMP) return;
  const prefs = normalizeNpcSettings(npcPrefs);
  if(prefs.count <= 0) return;
  const mapId = NPC_FREE_ROUTE_SPECS[cfg.map] ? cfg.map : 'meadow';
  const specs = NPC_FREE_ROUTE_SPECS[mapId];
  const altBonus = npcDifficulty(prefs.difficulty).altitudeBonus || 0;
  const routes = [];
  for(let v=0; v<specs.radii.length; v++){
    const route = buildNpcFreeRoute(mapId, v, altBonus);
    if(route) routes.push({ index:v, route, length:route.length, points:route.pointCount, attempts:route.attempts });
  }
  if(!routes.length) return;

  const group = new THREE.Group();
  group.name = 'npc-rivals';
  levelRoot.add(group);
  const slots = routes.map(()=>0);
  for(let i=0;i<prefs.count;i++) slots[i % routes.length]++;
  const baseSeed = hashSeed('fly-npc:' + mapId);
  const pairs = [];
  const pilots = [];
  let idx = 0;
  for(let r=0; r<routes.length; r++){
    const rr = routes[r];
    for(let j=0; j<slots[r]; j++){
      const phase = ((j + .15 + r*.11) / slots[r]) % 1;
      const pilot = createNpcPilot({
        index:idx,
        difficulty:prefs.difficulty,
        route:rr.route,
        routeIndex:r,
        phase,
        seed:(baseSeed + idx*7919 + r*104729) >>> 0,
      });
      if(!pilot) continue;
      const visual = makeNpcVisual(pilot);
      group.add(visual.root);
      pairs.push({ pilot, visual });
      pilots.push(pilot);
      idx++;
    }
  }
  if(!pairs.length){
    levelRoot.remove(group);
    disposeTree(group);
    return;
  }
  npcState = { mapId, difficulty:prefs.difficulty, count:pairs.length, routes, pairs, pilots, group };
  renderNpcRivals(0);
}

/* Шаг симуляции NPC (вызывается из фиксированного шага физики). */
function updateNpcRivals(dt){
  if(!npcState) return;
  stepNpcPilots(npcState.pilots, dt, {
    player:{
      x:state.pos.x, y:state.pos.y, z:state.pos.z,
      vx:state.vel.x, vy:state.vel.y, vz:state.vel.z,
    },
    safe:npcPointSafe,
  });
}

/* Перенос состояния NPC в меши (раз в кадр). */
function renderNpcRivals(dt){
  if(!npcState) return;
  const spinDt = Math.min(.05, Math.max(0, Number(dt) || 0));
  for(const pair of npcState.pairs){
    const p = pair.pilot, v = pair.visual;
    v.root.position.set(p.pos.x, p.pos.y, p.pos.z);
    v.root.rotation.y = p.yaw;
    v.mesh.rotation.set(p.pitch, 0, p.roll);
    for(const prop of v.props) prop.rotation.y += prop.userData.dir * (8 + p.speed * .9) * spinDt;
  }
}

function npcDebugInfo(){
  const prefs = normalizeNpcSettings(npcPrefs);
  const info = {
    active: !!npcState,
    map: npcState ? npcState.mapId : null,
    count: npcState ? npcState.count : 0,
    difficulty: npcState ? npcState.difficulty : prefs.difficulty,
    prefCount: prefs.count,
    prefDifficulty: prefs.difficulty,
    label: npcState ? npcSummaryLabel({ count:npcState.count, difficulty:npcState.difficulty }) : npcSummaryLabel(prefs),
    routes: [], pilots: [], safe: true, minPairDist: null, minPlayerDist: null,
  };
  if(!npcState) return info;
  info.routes = npcState.routes.map(r=>({
    index:r.index, length:Number(r.length.toFixed(2)), points:r.points, attempts:r.attempts,
    safe:r.route.points.every(p=>npcPointSafe(p[0], p[1], p[2])),
  }));
  info.safe = info.routes.every(r=>r.safe);
  let minPair = Infinity, minPlayer = Infinity;
  for(const pair of npcState.pairs){
    const p = pair.pilot;
    const safe = npcPointSafe(p.pos.x, p.pos.y, p.pos.z);
    if(!safe) info.safe = false;
    const dPlayer = Math.hypot(p.pos.x - state.pos.x, p.pos.y - state.pos.y, p.pos.z - state.pos.z);
    minPlayer = Math.min(minPlayer, dPlayer);
    info.pilots.push({
      name:p.name, route:p.routeIndex,
      x:+p.pos.x.toFixed(3), y:+p.pos.y.toFixed(3), z:+p.pos.z.toFixed(3),
      speed:+p.speed.toFixed(3), yaw:+p.yaw.toFixed(4), pitch:+p.pitch.toFixed(4), roll:+p.roll.toFixed(4),
      lateral:+p.lateral.toFixed(3), vertical:+p.vertical.toFixed(3), distPlayer:+dPlayer.toFixed(3),
      safe,
    });
  }
  for(let i=0;i<npcState.pilots.length;i++){
    for(let j=i+1;j<npcState.pilots.length;j++){
      const a = npcState.pilots[i].pos, b = npcState.pilots[j].pos;
      minPair = Math.min(minPair, Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z));
    }
  }
  info.minPairDist = Number.isFinite(minPair) ? +minPair.toFixed(3) : null;
  info.minPlayerDist = Number.isFinite(minPlayer) ? +minPlayer.toFixed(3) : null;
  info.groupChildren = npcState.group ? npcState.group.children.length : 0;
  return info;
}

/* ============================================================
   NPC ОДИНОЧНЫХ ГОНОК НА ВРЕМЯ
   Летят по идеальной линии трассы, проходят ворота по порядку,
   ошибаются (промах/рамка) и возвращаются, финишируют и уходят с трассы.
   Контакта с игроком нет; рекорды и звёзды считаются только по игроку.
   ============================================================ */
const _npcDynP = new THREE.Vector3();
const _npcDynQ = new THREE.Quaternion();
const _npcDynOff = new THREE.Vector3();

/* Статическая безопасность гоночного NPC: линия трассы проверена с запасом
   0.7 м, поэтому здесь 0.68; пол — рельеф + 0.55 (посадка UTT на 0.6 м). */
function npcRaceStaticSafe(x, y, z){
  if(!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  const gy = terrainFn ? terrainFn(x, z) : 0;
  if(y < gy + 0.55 || y > 170) return false;
  const lim = WORLD_LIMIT - 6;
  if(Math.abs(x) > lim || Math.abs(z) > lim) return false;
  const boxes = npcStaticBoxes();
  for(let i = 0; i < boxes.length; i++) if(npcBoxBlocks(boxes[i], x, y, z, 0.68)) return false;
  return true;
}

/* Безопасность с учётом подвижных помех: NPC притормаживает/смещается перед
   ними и не пролетает сквозь. Цилиндры (брёвна) считаем как в resolveCollisions,
   коробки — консервативной сферой по габариту. */
/* F-14: подготовленный снимок подвижных коллайдеров (мировые позиции и
   cos/sin считаются один раз перед шагом, а не в каждом trial). */
const _npcDynPool = [];
let _npcDynCache = { solids: null, list: null };
function npcPrepareRaceDyn(){
  const solids = levelDyn && Array.isArray(levelDyn.solids) ? levelDyn.solids : null;
  if(!solids || !solids.length){ _npcDynCache.solids = null; _npcDynCache.list = []; return; }
  const list = [];
  let n = 0;
  for(const s of solids){
    if(!s || !s.obj) continue;
    s.obj.updateWorldMatrix(true, false);
    s.obj.getWorldPosition(_npcDynP);
    if(s.offset){
      s.obj.getWorldQuaternion(_npcDynQ);
      _npcDynOff.set(s.offset[0] || 0, s.offset[1] || 0, s.offset[2] || 0).applyQuaternion(_npcDynQ);
      _npcDynP.add(_npcDynOff);
    }
    let it = _npcDynPool[n];
    if(!it) it = _npcDynPool[n] = { shape:'box', x:0, y:0, z:0, cos:1, sin:0, rad:1, half:2, r:1 };
    n++;
    it.x = _npcDynP.x; it.y = _npcDynP.y; it.z = _npcDynP.z;
    if(s.shape === 'cylinder'){
      const yaw = s.yaw || 0;
      it.shape = 'cylinder'; it.cos = Math.cos(yaw); it.sin = Math.sin(yaw);
      it.rad = Math.max(.2, Number(s.radius) || 1);
      it.half = Math.max(.2, Number(s.halfLen) || 2);
    }else{
      const sz = s.size || [1, 1, 1];
      it.shape = 'box';
      it.r = Math.hypot(sz[0], sz[1], sz[2]) * .5 + 0.6;
    }
    list.push(it);
  }
  _npcDynCache.solids = solids;
  _npcDynCache.list = list;
}
function npcRacePointSafe(x, y, z){
  if(!npcRaceStaticSafe(x, y, z)) return false;
  const solids = levelDyn && Array.isArray(levelDyn.solids) ? levelDyn.solids : null;
  if(!solids || !solids.length) return true;
  if(_npcDynCache.solids !== solids || !_npcDynCache.list) npcPrepareRaceDyn();
  const list = _npcDynCache.list;
  for(let i = 0; i < list.length; i++){
    const s = list[i];
    const dx = x - s.x, dy = y - s.y, dz = z - s.z;
    if(s.shape === 'cylinder'){
      const lx = dx*s.cos - dz*s.sin, lz = dx*s.sin + dz*s.cos;
      const qx = clamp(lx, -s.half, s.half);
      const rr = Math.hypot(dy, lz);
      const k = rr > s.rad ? s.rad / rr : 1;
      const ex = lx - qx, ey = dy * (1 - k), ez = lz * (1 - k);
      if(ex*ex + ey*ey + ez*ez < 0.65*0.65) return false;
    }else if(dx*dx + dy*dy + dz*dz < s.r*s.r) return false;
  }
  return true;
}

/* Достаточно ли места для конкретной ошибки у ворот (без подвижных помех:
   они проверяются в рантайме). Точка пересечения плоскости ворот, коридор
   подлёта и полоса возврата не должны пересекать статические коллайдеры. */
function npcRaceErrorFeasible(gate, desc){
  if(!gate || gate.type !== 'ring' || !Array.isArray(gate.pos)) return false;
  const r = Number(gate.r) || 3;
  const off = desc.type === 'miss' ? r + 2.0 : r + 0.45;
  const yaw = gate.faceYaw || 0;
  const nx = Math.sin(yaw), nz = Math.cos(yaw);
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);
  const lat = desc.axis === 'side' ? desc.side * off : 0;
  const vert = desc.axis === 'up' ? off : 0.25;
  const gx = gate.pos[0], gy = gate.pos[1], gz = gate.pos[2];
  for(const along of [-3, -1.5, 0, 1.5, 3]){
    if(!npcRaceStaticSafe(gx + rx*lat + nx*along, gy + vert, gz + rz*lat + nz*along)) return false;
  }
  /* Полоса возврата сбоку от линии на подходе и после ворот. */
  const side = desc.axis === 'side' ? desc.side : 1;
  for(const along of [-9, -5, 0, 3, 5]){
    if(!npcRaceStaticSafe(gx + rx*(side*1.3) + nx*along, gy + 0.6, gz + rz*(side*1.3) + nz*along)) return false;
  }
  return true;
}

/* Маршрут гонки из идеальной линии: кольцевые трассы замкнуты, UTT — открыты
   «старт → кольца → посадка», спортивные кривые сэмплируются в точки. */
function buildNpcRaceRouteForLevel(lv){
  const line = raceLineFor(lv);
  if(!line) return null;
  if(Number(line.blocked) > 0) return null;
  let pts = null;
  let closed = line.closed !== false;
  if(Array.isArray(line.points) && line.points.length >= 3){
    pts = line.points;
    closed = line.closed !== false;
  } else if(line.curve && typeof line.curve.getSpacedPoints === 'function'){
    const samples = line.curve.getSpacedPoints(900);
    pts = samples.map(p=>[p.x, p.y, p.z]);
    closed = line.closed !== false;
  }
  if(!pts) return null;
  const route = buildNpcRaceRoute(pts, { closed });
  if(!route) return null;
  const gates = lv.gates || [];
  const gateDists = gatePositionsOnRoute(route, gates);
  if(gateDists.length !== gates.length) return null;
  /* Fail-safe: отметки ворот должны монотонно возрастать и совпадать с
     центрами ворот. Иначе (например, независимая спортивная кривая
     city17/ravenholm) NPC зависли бы навечно — лучше не создавать их. */
  if(!npcRaceGateRouteValid(route, gates, gateDists)) return null;
  return { route, closed: route.closed !== false, gates, gateDists };
}

/* Продольная доля игрока на маршруте между пройденными и следующими воротами:
   честное сравнение с NPC (а не фиксированные +0.5 за воротами). */
function npcRacePlayerProgress(){
  const total = levelGates ? levelGates.length : 0;
  const passed = levelState ? Math.max(0, Math.min(total, Math.floor(Number(levelState.progress) || 0))) : 0;
  if(passed >= total || !npcRaceState || !npcRaceState.route || !Array.isArray(npcRaceState.gateDists)
     || npcRaceState.gateDists.length !== total) {
    return { progress: passed, totalGates: total, finished: false };
  }
  const gd = npcRaceState.gateDists;
  const prev = passed > 0 && gd[passed - 1] != null ? gd[passed - 1] : 0;
  const next = gd[passed] != null ? gd[passed] : npcRaceState.route.length;
  if(!(next > prev)) return { progress: passed, totalGates: total, finished: false };
  const probe = { x:0, y:0, z:0, tx:0, ty:0, tz:1 };
  const step = Math.max(0.5, (next - prev) / 40);
  let bestD = Infinity, bestS = prev;
  const px = state.pos.x, py = state.pos.y, pz = state.pos.z;
  for(let s = prev; s <= next + 1e-6; s += step){
    const ss = Math.min(next, s);
    sampleNpcRoute(npcRaceState.route, ss, probe);
    const dx = probe.x - px, dy = probe.y - py, dz = probe.z - pz;
    const d = dx*dx + dy*dy + dz*dz;
    if(d < bestD){ bestD = d; bestS = ss; }
  }
  const frac = Math.max(0, Math.min(1, (bestS - prev) / (next - prev)));
  return { progress: passed + frac, totalGates: total, finished: false };
}
function npcRaceSummaryRows(){
  if(!npcRaceState || !levelState) return [];
  return buildNpcRaceStandings(npcRaceState.pilots, npcRacePlayerProgress());
}

function npcRacePlaceNow(){
  const rows = npcRaceSummaryRows();
  if(!rows.length) return null;
  return { place:npcRacePlayerPlace(rows), total:rows.length };
}

function renderNpcRaceBoard(force){
  if(!raceBoardEl) return;
  if(!npcRaceState || npcRaceState.boardHidden || !npcRaceState.pilots || !npcRaceState.pilots.length){
    if(!netRace.active){ raceBoardEl.classList.remove('show'); if(!npcRaceState || npcRaceState.boardHidden) raceBoardEl.innerHTML = ''; }
    return;
  }
  const now = performance.now();
  if(!force && now - npcRaceState.boardAt < 180) return;
  npcRaceState.boardAt = now;
  const rows = npcRaceSummaryRows();
  if(!rows.length) return;
  const place = npcRacePlayerPlace(rows);
  const html = `<div class="ttl">ГОНКА · место ${place} из ${rows.length}</div>` +
    rows.map(r=>{
      const cls = 'rr' + (r.kind === 'player' ? ' me' : '') + (r.finished ? ' done' : '') +
        (/^[⚠↩]/.test(r.status) ? ' err' : '');
      return `<div class="${cls}"><span class="nm">${r.place}. ${r.kind === 'player' ? 'Вы' : escapeHtml(r.name)}</span><span class="tm">${escapeHtml(r.status)}</span></div>`;
    }).join('');
  if(html !== npcRaceState.boardHtml){
    npcRaceState.boardHtml = html;
    raceBoardEl.innerHTML = html;
  }
  raceBoardEl.classList.add('show');
}

function npcRaceResultForPlayer(t){
  if(!npcRaceState || !npcRaceState.pilots || !npcRaceState.pilots.length) return null;
  const totalGates = levelGates ? levelGates.length : 0;
  const rows = buildNpcRaceStandings(npcRaceState.pilots, {
    progress:totalGates,
    totalGates,
    finished:true,
    finishTime:t,
  });
  const place = npcRacePlayerPlace(rows);
  if(!place) return null;
  /* На момент финиша игрока отставшие NPC ещё «в гонке». */
  for(const r of rows) if(r.kind === 'npc' && !r.finished) r.status = 'в гонке';
  return { place, total:rows.length, rows };
}

function npcRaceResultHtml(res){
  if(!res) return '';
  const cls = 'npc-place' + (res.place === 1 ? ' gold' : '');
  const rows = res.rows.map(r=>{
    const me = r.kind === 'player' ? ' me' : '';
    return `<div class="nr${me}"><span>${r.place}. ${r.kind === 'player' ? 'Вы' : escapeHtml(r.name)}</span><b>${escapeHtml(r.status)}</b></div>`;
  }).join('');
  return `<p class="${cls}">🏆 ${res.place}-е место из ${res.total}</p><div class="npc-result">${rows}</div>`;
}

function npcSpawnSparks(x, y, z){
  if(!npcRaceState) return;
  const count = 9;
  const pos = new Float32Array(count * 3);
  const vel = [];
  for(let i=0;i<count;i++){
    pos[i*3] = x; pos[i*3+1] = y; pos[i*3+2] = z;
    const a = Math.random() * Math.PI * 2, up = 1.5 + Math.random() * 4;
    const sp = 1.5 + Math.random() * 3.5;
    vel.push([Math.cos(a) * sp, up, Math.sin(a) * sp]);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({
    color:0xffd166, size:.18, transparent:true, opacity:1, depthWrite:false,
    blending:THREE.AdditiveBlending, sizeAttenuation:true,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  levelRoot.add(points);
  npcRaceState.fx.push({ points, geo, mat, vel, age:0, life:.42 });
}

function updateNpcRaceFx(dt){
  if(!npcRaceState || !npcRaceState.fx.length) return;
  for(let i=npcRaceState.fx.length-1;i>=0;i--){
    const fx = npcRaceState.fx[i];
    fx.age += dt;
    const arr = fx.geo.attributes.position.array;
    for(let j=0;j<fx.vel.length;j++){
      const v = fx.vel[j];
      arr[j*3] += v[0] * dt;
      arr[j*3+1] += v[1] * dt;
      arr[j*3+2] += v[2] * dt;
      v[1] -= 9.5 * dt;
    }
    fx.geo.attributes.position.needsUpdate = true;
    fx.mat.opacity = Math.max(0, 1 - fx.age / fx.life);
    if(fx.age >= fx.life){
      levelRoot.remove(fx.points);
      fx.geo.dispose();
      fx.mat.dispose();
      npcRaceState.fx.splice(i, 1);
    }
  }
}

function renderNpcRace(dt, forceBoard){
  if(!npcRaceState) return;
  const spinDt = Math.min(.05, Math.max(0, Number(dt) || 0));
  for(const pair of npcRaceState.pairs){
    const p = pair.pilot, v = pair.visual;
    v.root.position.set(p.pos.x, p.pos.y, p.pos.z);
    v.root.rotation.y = p.yaw;
    v.mesh.rotation.set(p.pitch, 0, p.roll);
    for(const prop of v.props) prop.rotation.y += prop.userData.dir * (8 + p.speed * .9) * spinDt;
  }
  const boardDirty = npcRaceState.events.some(e=>e.type === 'gate' || e.type === 'finish');
  drainNpcRaceEvents();
  updateNpcRaceFx(spinDt || dt || 0);
  renderNpcRaceBoard(!!forceBoard || boardDirty);
}

/* Собрать гоночных NPC для одиночной гонки (после buildLevelScene). */
function buildNpcRaceRivals(lv){
  npcRaceState = null;
  if(raceBoardEl && !netRace.active){ raceBoardEl.classList.remove('show'); raceBoardEl.innerHTML = ''; }
  if(!lv || !lv.race || !Array.isArray(lv.gates) || !lv.gates.length || REPLAY_MODE) return;
  if(netRoom.info || netRoom.active || netRoom.compBlocked || netRace.active || netSpectator) return;
  if(COMP_ADMIN_PAGE || NET_AUTO_COMP) return;
  const prefs = normalizeNpcSettings(npcPrefs);
  if(prefs.count <= 0) return;
  if(!lv.gates.some(g=>g.type === 'ring')) return;
  const built = buildNpcRaceRouteForLevel(lv);
  if(!built) return;

  const group = new THREE.Group();
  group.name = 'npc-race-rivals';
  levelRoot.add(group);
  const pairs = [];
  const pilots = [];
  for(let i=0;i<prefs.count;i++){
    const row = Math.floor(i / 2), col = i % 2;
    const seed = hashSeed('fly-race:' + lv.id + ':' + i);
    const pilot = createNpcRacePilot({
      index:i,
      difficulty:prefs.difficulty,
      route:built.route,
      closed:built.closed,
      gates:built.gates,
      gateDists:built.gateDists,
      gridBack:2.4 * (row + 1),
      gridLane:(col ? 1 : -1) * 1.7,
      seed,
    });
    if(!pilot) continue;
    planNpcRaceMistakes(pilot, hashSeed('fly-race-errors:' + lv.id + ':' + i), (gi, desc)=>{
      return npcRaceErrorFeasible(built.gates[gi], desc);
    });
    const visual = makeNpcVisual(pilot);
    group.add(visual.root);
    pairs.push({ pilot, visual });
    pilots.push(pilot);
  }
  if(!pairs.length){
    levelRoot.remove(group);
    disposeTree(group);
    return;
  }
  npcRaceState = {
    lvId:lv.id, map:cfg.map, count:pairs.length, difficulty:prefs.difficulty,
    route:built.route, closed:built.closed, gateDists:built.gateDists,
    pilots, pairs, group, fx:[], events:[],
    boardAt:0, boardHtml:'', boardHidden:false,
  };
  renderNpcRace(0, true);
}

/* Шаг гонки NPC (вызывается в фиксированном шаге физики после «СТАРТ!»). */
function updateNpcRace(dt){
  if(!npcRaceState || !levelState || levelState.done) return;
  npcPrepareRaceDyn();
  const events = stepNpcRacePilots(npcRaceState.pilots, dt, {
    elapsed:raceElapsedTime(),
    safe:npcRacePointSafe,
  });
  if(events.length){
    for(const e of events) npcRaceState.events.push(e);
    if(npcRaceState.events.length > 80) npcRaceState.events.splice(0, npcRaceState.events.length - 80);
  }
}

/* Разбор накопленных событий (искры удара) — раз в кадр перед отрисовкой. */
function drainNpcRaceEvents(){
  if(!npcRaceState || !npcRaceState.events.length) return;
  for(const e of npcRaceState.events){
    if(e.type === 'frame') npcSpawnSparks(e.x, e.y, e.z);
  }
  npcRaceState.events.length = 0;
}

function npcRaceDebugInfo(){
  const info = {
    active:!!npcRaceState, count:npcRaceState ? npcRaceState.count : 0,
    lvId:npcRaceState ? npcRaceState.lvId : null,
    difficulty:npcRaceState ? npcRaceState.difficulty : null,
    closed:npcRaceState ? npcRaceState.closed : null,
    routeLength:npcRaceState ? Number(npcRaceState.route.length.toFixed(2)) : 0,
    routePoints:npcRaceState ? npcRaceState.route.points.length : 0,
    routeSafe:true, gateDists:npcRaceState ? npcRaceState.gateDists.map(d=>+Number(d).toFixed(2)) : [],
    boardShown:!!(raceBoardEl && raceBoardEl.classList.contains('show')),
    boardText:raceBoardEl ? raceBoardEl.textContent : '',
    place:null, total:0, pilots:[], routeSamplesSafe:true,
  };
  if(!npcRaceState) return info;
  /* Безопасность линии: проверяем точки маршрута статически (без помех). */
  for(const pt of npcRaceState.route.points){
    if(!npcRaceStaticSafe(pt[0], pt[1], pt[2])){ info.routeSafe = false; break; }
  }
  const rows = npcRaceSummaryRows();
  info.place = npcRacePlayerPlace(rows);
  info.total = rows.length;
  info.pilots = npcRaceState.pilots.map(p=>({
    name:p.name, mode:p.mode, gateIndex:p.gateIndex, gates:p.gates.length,
    x:+p.pos.x.toFixed(3), y:+p.pos.y.toFixed(3), z:+p.pos.z.toFixed(3),
    speed:+p.speed.toFixed(3), travel:+p.travel.toFixed(2), s:+p.s.toFixed(2),
    yaw:+p.yaw.toFixed(4), pitch:+p.pitch.toFixed(4), roll:+p.roll.toFixed(4),
    finishTime:p.finishTime != null ? +p.finishTime.toFixed(3) : null,
    hitCount:p.hitCount, missCount:p.missCount, recoveryCount:p.recoveryCount,
    planned:[...p.plannedErrors.values()].map(e=>({ gateIndex:e.gateIndex, type:e.type, axis:e.axis, side:e.side })),
    plannedCount:p.plannedErrors.size,
    errorsDone:p.errorsPlan.filter(e=>!p.plannedErrors.has(e.gateIndex)).length,
    recover:p.recover ? { gateIndex:p.recover.gateIndex, type:p.recover.type, phase:p.recover.phase } : null,
    errorApproach:p.errorCurrent ? { gateIndex:p.errorCurrent.gateIndex, type:p.errorCurrent.type } : null,
    safe:npcRacePointSafe(p.pos.x, p.pos.y, p.pos.z),
    impactSeq:p.impactSeq, lastImpact:p.lastImpact,
  }));
  return info;
}

/* Отладка: принудительно запланировать ошибку ближайшему (или указанному)
   борту на ближайших/указанных кольцевых воротах. */
function npcRaceDebugForce(pilotIndex, type, gateIndex){
  if(!npcRaceState) return { ok:false, error:'NPC гонки не активны' };
  const p = npcRaceState.pilots[pilotIndex | 0];
  if(!p) return { ok:false, error:'нет борта' };
  const typ = type === 'frame' ? 'frame' : 'miss';
  const tryGate = (gi)=>{
    const gate = p.gates[gi];
    if(!gate || gate.type !== 'ring') return null;
    const variants = [
      { gateIndex:gi, type:typ, axis:'side', side:1 },
      { gateIndex:gi, type:typ, axis:'side', side:-1 },
      { gateIndex:gi, type:typ, axis:'up', side:1 },
    ];
    for(const desc of variants){
      if(!npcRaceErrorFeasible(gate, desc)) continue;
      p.plannedErrors.set(gi, desc);
      if(p.errorCurrent && p.errorCurrent.gateIndex === gi) p.errorCurrent = null;
      return { ok:true, gateIndex:gi, descriptor:desc };
    }
    return null;
  };
  if(Number.isInteger(gateIndex) && gateIndex >= 0){
    if(gateIndex < p.gateIndex) return { ok:false, error:'ворота уже пройдены' };
    const r = tryGate(gateIndex);
    return r || { ok:false, error:'нет места для ошибки у ворот' };
  }
  for(let gi=p.gateIndex; gi<p.gates.length; gi++){
    const r = tryGate(gi);
    if(r) return r;
  }
  return { ok:false, error:'нет подходящих ворот впереди' };
}

/* ============================================================
   СТАДИОН — арена для всех гоночных трасс на время.
   Тёмное поле с разметкой и логотипом, борта, LED-борта,
   ступенчатые трибуны с козырьком, мачты прожекторов и табло
   с названием трассы. Габариты подобраны так, чтобы все четыре
   трассы UTT целиком лежали внутри поля.
   ============================================================ */
const ST_CX = 0, ST_CZ = 24;      /* центр поля */
const ST_HW = 32, ST_HD = 50;     /* внутренние полуразмеры поля (X и Z) */

function makeFieldTexture(){
  const W = 1024, H = 1600;       /* пропорции под поле 64×100 м */
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#2a3038'; g.fillRect(0, 0, W, H);
  /* метровая сетка */
  g.strokeStyle = 'rgba(120,150,190,.10)'; g.lineWidth = 2;
  for(let x = 0; x <= W; x += W/16){ g.beginPath(); g.moveTo(x,0); g.lineTo(x,H); g.stroke(); }
  for(let y = 0; y <= H; y += H/25){ g.beginPath(); g.moveTo(0,y); g.lineTo(W,y); g.stroke(); }
  /* центральный круг и логотип */
  g.strokeStyle = 'rgba(120,180,255,.30)'; g.lineWidth = 10;
  g.beginPath(); g.arc(W/2, H/2, 250, 0, Math.PI*2); g.stroke();
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = 'rgba(150,200,255,.16)';
  g.font = 'bold 150px sans-serif'; g.fillText('АРЕНА', W/2, H/2 - 70);
  g.font = 'bold 96px sans-serif';  g.fillText('БПЛА', W/2, H/2 + 70);
  /* стартовая прямая */
  g.fillStyle = 'rgba(255,210,63,.22)'; g.fillRect(0, H/2 - 8, W, 16);
  /* шахматная окантовка по периметру */
  const q = 32;
  for(let i = 0; i < W/q; i++){
    g.fillStyle = (i & 1) ? '#e8eef7' : '#12161c';
    g.fillRect(i*q, 0, q, q); g.fillRect(i*q, H-q, q, q);
  }
  for(let j = 0; j < H/q; j++){
    g.fillStyle = (j & 1) ? '#e8eef7' : '#12161c';
    g.fillRect(0, j*q, q, q); g.fillRect(W-q, j*q, q, q);
  }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
function makeAdTexture(){
  const W = 1024, H = 128;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  const seg = W/4, cols = ['#1f6fd0','#ffb03a','#39d353','#e8483c'];
  const words = ['АРЕНА','ДРОНЫ','ГОНКИ','ТРАССЫ'];
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.font = 'bold 58px sans-serif';
  for(let i = 0; i < 4; i++){
    g.fillStyle = cols[i]; g.fillRect(i*seg, 0, seg - 6, H);
    g.fillStyle = '#08111c'; g.fillText(words[i], i*seg + seg/2, H/2 + 2);
  }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.RepeatWrapping;
  return t;
}
function makeScreenTexture(title, sub){
  const W = 1024, H = 576;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  const grd = g.createLinearGradient(0, 0, 0, H);
  grd.addColorStop(0, '#0e1622'); grd.addColorStop(1, '#060a11');
  g.fillStyle = grd; g.fillRect(0, 0, W, H);
  g.strokeStyle = 'rgba(120,180,255,.35)'; g.lineWidth = 8; g.strokeRect(6, 6, W-12, H-12);
  g.textAlign = 'center'; g.textBaseline = 'middle';
  let size = 150; g.font = 'bold ' + size + 'px sans-serif';
  while(g.measureText(title).width > W - 120 && size > 28){ size -= 4; g.font = 'bold ' + size + 'px sans-serif'; }
  g.fillStyle = '#ffe066'; g.fillText(title, W/2, H*0.42);
  g.font = 'bold 62px sans-serif'; g.fillStyle = '#9fd0ff'; g.fillText(sub, W/2, H*0.74);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/* AABB-коллайдер арены (обрабатывается resolveCollisions) */
function stadiumSolid(x, y, z, w, h, d){
  stadiumSolids.push({ pos:[x, y, z], size:[w, h, d] });
}

function buildStadium(lv){
  const A = getRaceAssets();
  const cx = ST_CX, cz = ST_CZ, HW = ST_HW, HD = ST_HD;
  const wallMat = new THREE.MeshStandardMaterial({ color:0x171d27, roughness:.7, metalness:.2 });
  const concMat = new THREE.MeshStandardMaterial({ color:0x8b929c, roughness:.9 });
  const darkMat = new THREE.MeshStandardMaterial({ color:0x2b313c, roughness:.55, metalness:.4 });

  /* --- поле --- */
  const field = new THREE.Mesh(
    new THREE.PlaneGeometry(HW*2, HD*2),
    new THREE.MeshStandardMaterial({ map:makeFieldTexture(), roughness:.92, metalness:.05 })
  );
  field.rotation.x = -Math.PI/2; field.position.set(cx, 0.04, cz);
  field.receiveShadow = true; levelRoot.add(field);

  /* --- борта по периметру --- */
  const wallT = 0.5, wallH = 1.15;
  const rails = [
    [cx+HW+wallT/2, cz, wallT, HD*2+wallT*2],
    [cx-HW-wallT/2, cz, wallT, HD*2+wallT*2],
    [cx, cz+HD+wallT/2, HW*2+wallT*2, wallT],
    [cx, cz-HD-wallT/2, HW*2+wallT*2, wallT],
  ];
  for(const [x, z, w, d] of rails){
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, wallH, d), wallMat);
    m.position.set(x, wallH/2, z);
    m.castShadow = true; m.receiveShadow = true; levelRoot.add(m);
    stadiumSolid(x, wallH/2, z, w, wallH, d);
  }

  /* --- LED-борта (реклама) вдоль поля, между отбойником и трибунами --- */
  const adSides = [
    [cx+HW+1.6, cz, HD*2, -Math.PI/2],
    [cx-HW-1.6, cz, HD*2,  Math.PI/2],
    [cx, cz+HD+1.6, HW*2,  Math.PI],
    [cx, cz-HD-1.6, HW*2,  0],
  ];
  for(const [x, z, len, rot] of adSides){
    const tex = makeAdTexture();
    tex.wrapS = THREE.RepeatWrapping; tex.repeat.set(Math.max(1, Math.round(len/12)), 1);
    const board = new THREE.Mesh(
      new THREE.PlaneGeometry(len, 1.1),
      new THREE.MeshBasicMaterial({ map:tex })
    );
    board.position.set(x, 1.0, z); board.rotation.y = rot;
    levelRoot.add(board);
  }

  /* --- трибуны (ступени + сиденья + задняя стена) --- */
  const T = 5, dep = 2.4, rise = 1.1, baseY = 0.6;
  const stepGeo = new THREE.BoxGeometry(1, rise, dep);
  const seatGeo = new THREE.BoxGeometry(1, 0.12, dep*0.8);
  const backGeo = new THREE.BoxGeometry(1, 1, 0.5);
  const seatA = new THREE.MeshStandardMaterial({ color:0x2f6fb5, roughness:.85 });
  const seatB = new THREE.MeshStandardMaterial({ color:0x24517f, roughness:.85 });
  const crowd = [];
  const crowdColors = [0xd94a4a, 0x3b9dff, 0x39d353, 0xf2c94c, 0xf4f7fb, 0x9b59b6, 0xf2994a, 0x2c3e50];
  function addStand(len, px, pz, rotY){
    const nMod = Math.max(1, Math.ceil(len / 12));
    const segLen = len / nMod;
    const items = [];
    for(let k = 0; k < nMod; k++){
      const lx = -len/2 + (k + 0.5) * segLen;
      items.push({
        x: px + Math.cos(rotY) * lx, y:0, z: pz - Math.sin(rotY) * lx,
        sx: segLen / 12, sy:1, sz:1, yaw: rotY,
      });
    }
    addLevelInstancedAsset('stadium_stand_module', items, (fb)=>{
      const grp = new THREE.Group();
      for(let i = 0; i < T; i++){
        const step = new THREE.Mesh(stepGeo, concMat);
        step.scale.x = len;
        step.position.set(0, baseY + i*rise + rise/2, i*dep + dep/2);
        step.castShadow = true; step.receiveShadow = true; grp.add(step);
        const seat = new THREE.Mesh(seatGeo, i % 2 ? seatA : seatB);
        seat.scale.x = len;
        seat.position.set(0, baseY + (i+1)*rise + 0.06, i*dep + dep/2);
        grp.add(seat);
      }
      const backH = T*rise + 1.4;
      const back = new THREE.Mesh(backGeo, wallMat);
      back.scale.set(len, backH, 1);
      back.position.set(0, baseY + backH/2, T*dep + 0.25);
      back.castShadow = true; grp.add(back);
      grp.position.set(px, 0, pz); grp.rotation.y = rotY;
      fb.add(grp);
    });
    const totalD = T*dep + 0.5, totalH = baseY + T*rise + 0.3;
    const c = Math.abs(Math.cos(rotY)), s = Math.abs(Math.sin(rotY));
    stadiumSolid(px + Math.sin(rotY)*totalD/2, totalH/2, pz + Math.cos(rotY)*totalD/2,
                 c*len + s*totalD, totalH, s*len + c*totalD);

    /* Зрители: инстансовые капсулы + головы, без теней. */
    const seats = Math.max(2, Math.floor(len / 3.1));
    for(let row = 0; row < T; row++){
      const seatY = baseY + (row + 1) * rise + 0.06;
      for(let j = 0; j < seats; j++){
        if(rnd() < 0.34) continue;
        const lx = -len/2 + (j + 0.5) * (len / seats);
        const lz = row * dep + dep * 0.5;
        const wx = px + Math.cos(rotY)*lx + Math.sin(rotY)*lz;
        const wz = pz - Math.sin(rotY)*lx + Math.cos(rotY)*lz;
        crowd.push({
          x: wx, z: wz,
          y: seatY + 0.52,
          s: 0.88 + rnd() * 0.24,
          color: crowdColors[(rnd() * crowdColors.length) | 0],
        });
      }
    }
  }
  addStand(HD*2, cx+HW+2.6, cz, Math.PI/2);
  addStand(HD*2, cx-HW-2.6, cz, -Math.PI/2);
  addStand(HW*2, cx, cz+HD+2.6, 0);
  addStand(HW*2, cx, cz-HD-2.6, Math.PI);

  /* Зрители — два InstancedMesh на весь стадион, без теней. */
  if(crowd.length){
    const bodyGeo = new THREE.CylinderGeometry(0.15, 0.18, 0.55, 6);
    const bodyMat = new THREE.MeshStandardMaterial({ color:0xffffff, roughness:.88 });
    const headGeo = new THREE.SphereGeometry(0.135, 6, 5);
    const headMat = new THREE.MeshStandardMaterial({ color:0xd8b08a, roughness:.9 });
    const bodies = new THREE.InstancedMesh(bodyGeo, bodyMat, crowd.length);
    const heads = new THREE.InstancedMesh(headGeo, headMat, crowd.length);
    bodies.castShadow = false; heads.castShadow = false;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), tr = new THREE.Vector3();
    const col = new THREE.Color();
    crowd.forEach((p, i)=>{
      sc.set(p.s, p.s, p.s);
      tr.set(p.x, p.y, p.z); m.compose(tr, q, sc); bodies.setMatrixAt(i, m);
      tr.set(p.x, p.y + 0.43 * p.s, p.z); m.compose(tr, q, sc); heads.setMatrixAt(i, m);
      col.setHex(p.color); bodies.setColorAt(i, col);
    });
    bodies.instanceMatrix.needsUpdate = true;
    heads.instanceMatrix.needsUpdate = true;
    if(bodies.instanceColor) bodies.instanceColor.needsUpdate = true;
    levelRoot.add(bodies); levelRoot.add(heads);
  }

  /* --- козырёк над трибунами с опорами --- */
  const roofY = baseY + T*rise + 3.4;
  const roofD = T*dep + 2.6;
  const pillarGeo = new THREE.CylinderGeometry(0.28, 0.28, roofY, 8);
  const roofGeo = new THREE.BoxGeometry(1, 0.5, 1);
  function addRoof(len, px, pz, rotY){
    const roof = new THREE.Mesh(roofGeo, darkMat);
    roof.scale.set(len + roofD, 1, roofD);
    roof.position.set(px + Math.sin(rotY)*roofD/2, roofY, pz + Math.cos(rotY)*roofD/2);
    roof.rotation.y = rotY; roof.castShadow = true; levelRoot.add(roof);
    const n = Math.max(2, Math.round(len/16));
    for(let i = 1; i < n; i++){
      const lx = -len/2 + len*i/n, lz = roofD*0.85;
      const wx = px + Math.cos(rotY)*lx + Math.sin(rotY)*lz;
      const wz = pz - Math.sin(rotY)*lx + Math.cos(rotY)*lz;
      const pil = new THREE.Mesh(pillarGeo, A.pillar);
      pil.position.set(wx, roofY/2, wz); pil.castShadow = true; levelRoot.add(pil);
    }
  }
  addRoof(HD*2, cx+HW+2.6, cz, Math.PI/2);
  addRoof(HD*2, cx-HW-2.6, cz, -Math.PI/2);
  addRoof(HW*2, cx, cz+HD+2.6, 0);
  addRoof(HW*2, cx, cz-HD-2.6, Math.PI);

  /* --- мачты прожекторов по углам --- */
  const towerH = 17;
  const towerGeo = new THREE.CylinderGeometry(0.35, 0.6, towerH, 10);
  const headGeo = new THREE.BoxGeometry(4.4, 2.2, 0.7);
  const lampGeo = new THREE.PlaneGeometry(0.8, 1.4);
  const lampMat = new THREE.MeshBasicMaterial({ color:0xfff6d8 });
  for(const sx of [-1, 1]) for(const sz of [-1, 1]){
    const x = cx + sx*(HW + 7), z = cz + sz*(HD + 7);
    addLevelAsset('stadium_floodlight', { position:[x, 0, z], yaw: Math.atan2(cx - x, cz - z) }, (g)=>{
      const pole = new THREE.Mesh(towerGeo, A.pillar);
      pole.position.set(0, towerH/2, 0); pole.castShadow = true; g.add(pole);
      const head = new THREE.Mesh(headGeo, darkMat);
      head.position.set(0, towerH + 0.6, 0); head.castShadow = true; g.add(head);
      for(let i = 0; i < 4; i++){
        const lamp = new THREE.Mesh(lampGeo, lampMat);
        lamp.position.set(-1.65 + i*1.1, towerH + 0.6, 0.38);
        g.add(lamp);
      }
    });
    stadiumSolid(x, towerH/2, z, 1.2, towerH, 1.2);
  }

  /* --- табло с названием трассы на дальнем торце --- */
  const SW = 17, SH = 9.5, jz = cz + HD + T*dep + 9, jy = roofY + 4.5;
  const jgrp = new THREE.Group();
  jgrp.add(spawnAsset('stadium_scoreboard', {}, (g)=>{
    const panel = new THREE.Mesh(new THREE.BoxGeometry(SW + 1.2, SH + 1.2, 0.8), darkMat);
    panel.castShadow = true; g.add(panel);
  }));
  const face = new THREE.Mesh(
    new THREE.PlaneGeometry(SW, SH),
    new THREE.MeshBasicMaterial({ map: makeScreenTexture(lv.name, 'АРЕНА · ГОНКИ') })
  );
  face.position.z = 0.42; jgrp.add(face);
  jgrp.position.set(cx, jy, jz);
  jgrp.rotation.y = Math.PI;          /* экран развёрнут в поле (−Z) */
  levelRoot.add(jgrp);
  for(const sx of [-1, 1]){
    const leg = new THREE.Mesh(pillarGeo, A.pillar);
    leg.position.set(cx + sx*(SW/2 - 1), jy/2, jz);
    leg.castShadow = true; levelRoot.add(leg);
  }
}

/* --- сборка сцены уровня --- */
/* Логотип академии: щиты вдоль трасс, эмблема на старте и на поле стадиона.
   Текстура и материал кэшируются на сессию: иначе PNG перезагружался и
   пересоздавался при каждом заходе на уровень/рестарте. */
let academyLogoAssets = null;
function academyLogoAssetsGet(){
  if(academyLogoAssets) return academyLogoAssets;
  const tex = new THREE.TextureLoader().load('academy-logo.png');
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const logoMat = new THREE.MeshBasicMaterial({
    map: tex, transparent: true, side: THREE.DoubleSide,
    depthWrite: false, toneMapped: false,
  });
  /* disposeTree не должен освобождать общий материал при смене уровня. */
  logoMat.userData.keep = true;
  academyLogoAssets = { tex, logoMat };
  return academyLogoAssets;
}
function addAcademyLogos(lv){
  const { logoMat } = academyLogoAssetsGet();
  const poleMat = new THREE.MeshStandardMaterial({ color:0x3a444e, roughness:.6, metalness:.4 });
  const poleGeo = new THREE.CylinderGeometry(.08, .11, 1, 8);
  const sign = (x, z, size, yaw, groundY)=>{
    const centerY = groundY + size/2 + 1.1;
    const g = new THREE.Group();
    g.position.set(x, centerY, z);
    g.rotation.y = yaw;
    g.add(new THREE.Mesh(new THREE.PlaneGeometry(size, size), logoMat));
    /* Столб только до нижнего края щита и позади полотна. */
    const h = centerY - size/2 - groundY;
    if(h > .1){
      const pole = new THREE.Mesh(poleGeo, poleMat);
      pole.scale.y = h;
      pole.position.set(0, -(size/2 + h/2), -.16);
      pole.castShadow = true;
      g.add(pole);
    }
    levelRoot.add(g);
  };
  const flat = (x, z, size, surfaceY)=>{
    const m = new THREE.Mesh(new THREE.PlaneGeometry(size, size), logoMat);
    m.rotation.x = -Math.PI/2;
    m.position.set(x, surfaceY + .06, z);
    levelRoot.add(m);
  };

  const loop = lv.raceId ? TRACK_LOOPS[lv.raceId] : null;
  if(loop){
    const compact = lv.terrain === 'metro' || lv.terrain === 'skyport' || lv.terrain === 'foundry'
      || lv.terrain === 'city17' || lv.terrain === 'ravenholm';
    const off = lv.terrain === 'metro' ? 7.5 : (compact ? 10 : 10.5);
    const spots = lv.terrain === 'metro'
      ? [[.13, 1, off], [.38, -1, off + .3], [.63, 1, off - .2], [.88, -1, off]]
      : [[.13, 1, off], [.38, -1, off + .8], [.63, 1, off], [.88, -1, off + .4]];
    for(const [t, side, d] of spots){
      const p = loop.path(t), tg = loop.tangent(t);
      const nx = tg.z*side, nz = -tg.x*side;
      const x = p.x + nx*d, z = p.z + nz*d;
      const gy = loop.terrain ? loop.terrain(x, z) : 0;
      sign(x, z, compact ? 3.8 : 4.4, Math.atan2(-nx, -nz), gy);
    }
    if(lv.start){
      const roadLift = {
        forest:.20, city:.08, village:.07, quarry:.12,
        port:.16, alpine:.12, metro:.10, skyport:.12, foundry:.12,
        city17:.12, ravenholm:.12,
      }[lv.terrain] || 0;
      const gy = loop.height ? 0 : Math.max(0, (lv.start.y || GROUND_REST) - GROUND_REST);
      flat(lv.start.x, lv.start.z, 5.2, gy + roadLift);
    }
    return;
  }

  if(lv.race){
    /* Стадион: эмблема на поле и щиты у кромки. */
    flat(ST_CX, ST_CZ, 12, .04);
    for(const [x, z] of [
      [ST_CX - ST_HW*.72, ST_CZ - ST_HD*.55],
      [ST_CX + ST_HW*.72, ST_CZ - ST_HD*.55],
      [ST_CX - ST_HW*.72, ST_CZ + ST_HD*.55],
    ]){
      sign(x, z, 4.6, x < ST_CX ? Math.PI/2 : -Math.PI/2, 0);
    }
    return;
  }

  /* Упражнения и свободный полёт — у стартовой площадки. */
  const s = lv.start || { x:0, z:0, y:GROUND_REST };
  const gy = Math.max(0, (s.y || GROUND_REST) - GROUND_REST);
  flat(s.x, s.z, 4.2, gy + .06);
  sign(s.x + 7, s.z - 5, 3.4, Math.atan2(-7, 5), gy);
  sign(s.x - 7, s.z + 5, 3.4, Math.atan2(7, -5), gy);
}

/* Обучающие упражнения без карты: несколько новых пропсов вокруг стартовой
   площадки (без коллайдеров, вне коридора первого кольца). */
function buildTrainingProps(lv){
  if(!lv || lv.race || lv.free || lv.terrain || lv.map) return;
  const s = lv.start || { x:0, y:GROUND_REST, z:0 };
  const gy = Math.max(0, (s.y || GROUND_REST) - GROUND_REST);
  const barrels = [], crates = [], benches = [];
  [[0.25, 7.4], [2.15, 8.0], [4.05, 7.6], [5.35, 8.4]].forEach(([a, d], i) => {
    barrels.push({ x:s.x + Math.cos(a)*d, y:gy, z:s.z + Math.sin(a)*d, s:0.95 + (i % 2) * 0.08, yaw:a });
  });
  [[1.15, 8.4], [3.1, 8.8], [5.75, 8.6]].forEach(([a, d], i) => {
    crates.push({ x:s.x + Math.cos(a)*d, y:gy, z:s.z + Math.sin(a)*d, s:0.9 + (i % 2) * 0.1, yaw:a * 1.7 });
  });
  benches.push({ x:s.x + Math.cos(0.75) * 10.2, y:gy, z:s.z + Math.sin(0.75) * 10.2, s:1, yaw:Math.atan2(-Math.cos(0.75), -Math.sin(0.75)) });
  addLevelInstancedAsset('barrel', barrels);
  addLevelInstancedAsset('crate', crates);
  addLevelInstancedAsset('bench', benches);
}

function buildLevelScene(lv, gates){
  clearLevelRoot();
  preloadPilotAssets(lv);
  applyLevelAtmosphere(lv);
  /* На «Порте» всю карту покрывает вода (y=0.02), лежащая поверх общей
     зелёной земли (y=0): на дистанции две огромные плоскости сливаются по
     глубине и вода мерцает (z-fight). Прячем подложку и стартовую площадку —
     воду они не дополняют, а только конфликтуют с ней по глубине. */
  const hideBaseGround = lv.terrain === 'port';
  ground.visible = !hideBaseGround;
  pad.visible = !hideBaseGround;
  padRing.visible = !hideBaseGround;
  const sceneGates = Array.isArray(gates) ? gates : (lv.gates || []);
  const customTrack = LEVEL_TERRAINS.has(lv.terrain);
  /* Компактные трассы выросли до ~210 м в радиусе — расширяем теневую
     камеру, иначе на земле видна граница карты теней. */
  const wideShadows = lv.terrain === 'metro' || lv.terrain === 'skyport' || lv.terrain === 'foundry'
    || lv.terrain === 'city17' || lv.terrain === 'ravenholm';
  const shR = wideShadows ? 220 : 90;
  const shCam = sun.shadow.camera;
  shCam.left = -shR; shCam.right = shR; shCam.top = shR; shCam.bottom = -shR;
  shCam.far = wideShadows ? 460 : 300;
  shCam.updateProjectionMatrix();
  terrainFn = (lv.terrain === 'forest') ? forestTerrain
            : (lv.terrain === 'quarry') ? quarryTerrain
            : (lv.terrain === 'alpine') ? alpineTerrain : null;
  (lv.obstacles||[]).forEach(buildObstacle);
  sceneGates.forEach((g,i)=>buildGateVisual(g, !!lv.race, i));
  if(lv.terrain === 'forest') buildForest();
  else if(lv.terrain === 'city') buildCity();
  else if(lv.terrain === 'village') buildVillage();
  else if(lv.terrain === 'quarry') buildQuarry();
  else if(lv.terrain === 'port') buildPort();
  else if(lv.terrain === 'alpine') buildAlpine();
  else if(lv.terrain === 'metro') buildMetro();
  else if(lv.terrain === 'skyport') buildSkyport();
  else if(lv.terrain === 'foundry') buildFoundry();
  else if(lv.terrain === 'city17') buildCity17();
  else if(lv.terrain === 'ravenholm') buildRavenholm();
  else if(lv.race) buildStadium(lv);
  else if(lv.free) buildMapDecor(cfg.map);
  else if(lv.map) buildMapDecor(lv.map, sceneGates);
  buildTrainingProps(lv);
  if(['city', 'village', 'quarry', 'port', 'alpine'].includes(lv.terrain)){
    const loop = TRACK_LOOPS[lv.terrain];
    if(loop) buildLoopProps(loop.path, loop.terrain || null);
  }
  if(lv.race && !customTrack) buildRaceProps(lv);
  if(lv.race){
    const line = raceLineFor(lv);
    if(line) addRaceLine(line, 0xd6b8ff);
  }
  addAcademyLogos(lv);
}

/* --- загрузка / перезапуск / завершение --- */
/** Синхронизирует #level=<id>, не мешая ссылкам соревнования (#comp=…). */
function syncLevelHash(lv){
  if(REPLAY_MODE) return;
  if(!lv || !lv.id) return;
  if(COMP_ADMIN_PAGE || NET_AUTO_COMP) return;
  if(/(?:^#|&)comp=/.test(String(location.hash || ''))) return;
  const next = '#level=' + encodeURIComponent(lv.id);
  if(String(location.hash || '') === next) return;
  try{ history.replaceState(null, '', location.pathname + location.search + next); }catch(_){}
}
/** Стартовый уровень: #level=… → последний выбранный → первый. */
function bootLevelSelection(){
  const fromHash = new URLSearchParams(String(location.hash || '').replace(/^#/, '')).get('level');
  if(fromHash && levelIndexById(fromHash) >= 0) return fromHash;
  if(COMP_ADMIN_PAGE || NET_AUTO_COMP) return 0;
  try{
    const saved = localStorage.getItem(LEVEL_KEY);
    if(saved && levelIndexById(saved) >= 0) return saved;
  }catch(_){}
  return 0;
}

/** sel — номер уровня или стабильный id/raceId. */
function loadLevel(sel){
  const index = resolveLevelIndex(sel, currentLevelIndex);
  currentLevelIndex = index;
  const lv = LEVELS[index];
  levelSpec = lv;
  levelTime = 0;
  pilotRun = {
    levelId: lv.id, restarts: 0, gateHits: 0,
    softLanding: false, lowBattery: false,
  };
  /* Сцена меняет ворота (done/mat/visual) — только копии, спека заморожена. */
  levelGates = lv.gates.map(g => Object.assign({}, g));
  buildLevelScene(lv, levelGates);
  state.pos.set(lv.start.x, lv.start.y, lv.start.z);
  state.vel.set(0,0,0);
  state.yaw = lv.start.yaw || 0; state.pitch = 0; state.roll = 0;
  state.quat.setFromEuler(_e.set(0, state.yaw, 0, 'YXZ'));
  state.ratePitch = state.rateRoll = state.rateYaw = 0;
  state.vErrInt = 0;
  stickL.x=stickR.x=stickL.y=stickR.y=0;
  for(const k in keys) keys[k]=false;
  batteryCharge = 1;                 // полный заряд на новом уровне
  appliedThrottle = 0.5;
  /* сброс модификаторов управления (отказ мотора и т.п.) */
  ctrl.pitch=1; ctrl.roll=1; ctrl.yaw=1; ctrl.climb=1; ctrl.biasYaw=0; ctrl.emergency=false;
  levelState = {
    progress:0, hoverTime:0, headingTime:0, violationTime:0, done:false,
    elapsed:0, wallElapsed:0, warn:false, aligned:false, emergencyAt:null,
    raceStartedAt:0, gateTimes:[],
  };
  /* Одиночная гонка на время: до старта физика и таймер стоят (см. animate). */
  armSoloCountdown(lv);
  if(!NET_AUTO_COMP && !REPLAY_MODE){
    try{ localStorage.setItem(LEVEL_KEY, lv.id); }catch(_){}
  }
  syncLevelHash(lv);
  camera.position.set(lv.start.x, lv.start.y+3.4, lv.start.z-9);
  buildNpcRivals(lv);
  buildNpcRaceRivals(lv);
  hideOverlay();
  updateLevelMenu();
  updateGateHighlight(0);
  updateGuide();
  updateLevelBar(true);   /* сразу после загрузки, мимо throttle */
  pilotVisitLevelMap(lv);
}

function restartLevel(){
  const prevRestarts = pilotRun && levelSpec && pilotRun.levelId === levelSpec.id
    ? Math.max(0, Number(pilotRun.restarts) || 0) : 0;
  loadLevel(currentLevelIndex);
  if(pilotRun) pilotRun.restarts = prevRestarts + 1;
}
function nextLevel(){ loadLevel(currentLevelIndex+1); }

/* --- выбор активной цели --- */
/* Возвращает общий вектор: вызывающие читают его сразу (distanceToSquared /
   p.x,p.z), поэтому по кадру не нужно аллоцировать Vector3 на каждые ворота. */
const _gateAnchorV = new THREE.Vector3();
function gateAnchor(g){
  if(g.type === 'heading'){
    const a = g.target*Math.PI/180;
    return _gateAnchorV.set(state.pos.x+Math.sin(a)*10, state.pos.y, state.pos.z+Math.cos(a)*10);
  }
  return _gateAnchorV.set(g.pos[0], g.pos[1], g.pos[2]);
}
function activeGate(){
  if(!levelState) return null;
  const lv = levelSpec || LEVELS[currentLevelIndex];
  if(lv.unordered){
    let best = null, bd = Infinity;
    for(const g of levelGates){
      if(g.done) continue;
      const p = gateAnchor(g);
      const d = p.distanceToSquared(state.pos);
      if(d < bd){ bd = d; best = g; }
    }
    return best;
  }
  return levelGates[levelState.progress] || null;
}

function completeGate(g){
  if(g.done) return;
  if(g.type === 'land' && pilotRun){
    const spd = state.vel.length();
    if(spd < 0.5) pilotRun.softLanding = true;
    if(batteryCharge < 0.10) pilotRun.lowBattery = true;
  }
  g.done = true;
  if(g.mat){
    g.mat.color.set(0x39d353);
    g.mat.emissive.set(0x39d353);
    g.mat.emissiveIntensity = .7;
    if('opacity' in g.mat) g.mat.opacity = .5;
  }
  if(g.netMat) g.netMat.opacity = .05;
  levelState.progress++;
  if(Array.isArray(levelState.gateTimes)){
    levelState.gateTimes.push(Math.max(0, Math.round(raceElapsedTime() * 1000)));
    if(levelState.gateTimes.length > 1000) levelState.gateTimes.splice(0, levelState.gateTimes.length - 1000);
  }
  levelState.hoverTime = 0; levelState.headingTime = 0;
  if(levelState.progress >= levelGates.length) completeLevel();
}

/* --- проверка ворот --- */
const _gateV = new THREE.Vector3();
/* Пересечение плоскости ворот.
   Раньше засчитывалась близость к центру (сфера радиусом r): можно было
   «собрать» ворота, зависнув перед рамой или пройдя рядом с ней. Теперь
   сравниваем знак смещения вдоль нормали (faceYaw — направление трассы) с
   прошлым кадром и проверяем точку пересечения внутри проёма. Точку берём
   интерполяцией между кадрами — на высокой скорости ворота не «проскакивают». */
function ringCrossed(g){
  const yaw = g.faceYaw || 0;
  const nx = Math.sin(yaw), nz = Math.cos(yaw);      /* нормаль к плоскости */
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);     /* поперечная ось */
  const dx = state.pos.x - g.pos[0];
  const dy = state.pos.y - g.pos[1];
  const dz = state.pos.z - g.pos[2];
  const along = dx*nx + dz*nz;
  const side  = dx*rx + dz*rz;
  const prev = g._cross;
  g._cross = { along, side, dy, x: state.pos.x, y: state.pos.y, z: state.pos.z };
  if(!prev) return false;                            /* первый кадр — только запомнили */
  /* Телепорт (спавн в сети, перестановка борта) — не пролёт: иначе прыжок
     через плоскость засчитывал бы ворота. 25 м за кадр физически невозможно. */
  const jump = Math.hypot(state.pos.x - prev.x, state.pos.y - prev.y, state.pos.z - prev.z);
  if(jump > 25) return false;
  /* Зачёт только в прямом направлении (из отрицательной полуплоскости в
     неотрицательную), как у NPC: обратный пролёт/облёт не засчитывается. */
  if(!(prev.along < 0 && along >= 0)) return false;
  const denom = prev.along - along;
  const t = denom === 0 ? 0 : prev.along / denom;
  const cs = prev.side + (side - prev.side) * t;
  const cy = prev.dy + (dy - prev.dy) * t;
  /* Гоночные ворота — квадратная рама, уроки — тор (круг). */
  if(g.raceGate) return Math.abs(cs) <= g.r && Math.abs(cy) <= g.r;
  return cs*cs + cy*cy <= g.r*g.r;
}
function checkGate(g, dt){
  const alt = aglAlt();
  const spd = state.vel.length();
  if(g.type === 'ring'){
    if(ringCrossed(g)) completeGate(g);
  } else if(g.type === 'altitude'){
    if(alt >= g.pos[1]) completeGate(g);
  } else if(g.type === 'hover'){
    const horiz = Math.hypot(state.pos.x-g.pos[0], state.pos.z-g.pos[2]);
    const within = horiz < g.r && Math.abs(alt - g.pos[1]) < (g.altTol||2);
    if(within){
      levelState.hoverTime += dt;
      if(levelState.hoverTime >= g.hold) completeGate(g);
    } else levelState.hoverTime = Math.max(0, levelState.hoverTime - dt*1.5);
  } else if(g.type === 'heading'){
    const hd = (state.yaw*180/Math.PI % 360 + 360) % 360;
    const diff = Math.abs(((hd - g.target + 540) % 360) - 180);
    const inBand = alt >= (g.minAlt||0) && alt <= (g.maxAlt||99);
    if(inBand && diff <= g.tol){
      levelState.headingTime += dt;
      levelState.aligned = true;
      /* мягкий ассист: доворачиваем нос к целевому курсу, чтобы удержать */
      let d = g.target*Math.PI/180 - state.yaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      /* доворот вокруг мировой вертикали: в acro — кватернионом, в angle — прямым yaw */
      const yd = d * Math.min(1, 2.5*dt);
      if(flightMode === 'acro'){
        _yawQ.setFromAxisAngle(Y_AXIS, yd);
        state.quat.premultiply(_yawQ);
      } else {
        state.yaw += yd;
      }
      if(levelState.headingTime >= g.hold) completeGate(g);
    } else {
      /* медленный спад вместо мгновенного сброса */
      levelState.headingTime = Math.max(0, levelState.headingTime - dt*0.6);
      levelState.aligned = false;
    }
  } else if(g.type === 'land'){
    const horiz = Math.hypot(state.pos.x-g.pos[0], state.pos.z-g.pos[2]);
    if(horiz < g.r && alt < 0.6 && spd < (g.maxSpeed||1.5)) completeGate(g);
  }
}

/* Единое время заезда: в сети — от общего старта, одиночно — активное
   wall-clock без пауз. Не зависит от числа физических подшагов. */
function raceElapsedTime(){
  if(netRace.active && netRace.startedAt){
    return Math.max(0, (performance.now() - netRace.startedAt) / 1000);
  }
  return activeRaceTime(levelState && levelState.wallElapsed);
}

/* --- обновление уровня каждый кадр --- */
function updateLevel(dt){
  if(!levelState || levelState.done) return;
  const lv = LEVELS[currentLevelIndex];
  levelState.elapsed += dt;
  const raceTime = raceElapsedTime();
  levelState.warn = false;
  levelState.aligned = false;

  /* ограничения (maxRoll в acro не проверяется — крен не лимитируется) */
  const alt = aglAlt();
  const spd = state.vel.length();
  const rollDeg = Math.abs(state.roll * 180/Math.PI);
  if(lv.constraints){
    const c = lv.constraints;
    const violated = (c.maxAlt!=null && alt > c.maxAlt) ||
                     (c.maxSpeed!=null && spd > c.maxSpeed) ||
                     (c.maxRoll!=null && flightMode !== 'acro' && rollDeg > c.maxRoll);
    if(violated){
      levelState.violationTime += dt;
      levelState.warn = true;
      if(levelState.violationTime > (c.grace||1.5)){ failLevel('Нарушено ограничение уровня'); return; }
    } else {
      levelState.violationTime = Math.max(0, levelState.violationTime - dt*2);
    }
  }

  /* отказ мотора: через emergency.delay секунд ослабляем управление */
  if(lv.emergency && levelState.emergencyAt == null && raceTime >= lv.emergency.delay){
    levelState.emergencyAt = raceTime;
    const e = lv.emergency;
    ctrl.emergency = true;
    ctrl.yaw   = 0.35;
    ctrl.biasYaw = e.yawBias || 0.9;
    ctrl.climb = e.climbScale != null ? e.climbScale : 0.5;
    ctrl.pitch = e.pitchScale != null ? e.pitchScale : 0.55;
    ctrl.roll  = e.rollScale  != null ? e.rollScale  : 0.6;
  }

  /* гонка на время: выйти за лимит = провал */
  if(lv.timeLimit && raceTime > lv.timeLimit){
    failLevel('Время вышло'); return;
  }

  /* проверка целей */
  if(lv.unordered){
    for(const g of levelGates){
      if(g.done) continue;
      if(g.type === 'ring'){
        if(ringCrossed(g)) completeGate(g);
      } else if(state.pos.distanceTo(_gateV.set(g.pos[0],g.pos[1],g.pos[2])) < g.r){
        completeGate(g);
      }
    }
  } else {
    const g = levelGates[levelState.progress];
    if(g) checkGate(g, dt);
  }

  updateGateHighlight(levelState.elapsed);
  updateGuide();
  updateLevelBar();
}

/* --- стрелка-указатель --- */
function updateGuide(){
  const g = activeGate();
  if(!g){ guideArrow.visible = false; return; }
  const p = gateAnchor(g);
  const gy = state.pos.y + 1.6;
  const dx = p.x - state.pos.x, dz = p.z - state.pos.z;
  if(dx*dx + dz*dz > 0.04){
    guideArrow.visible = true;
    guideArrow.position.set(state.pos.x, gy, state.pos.z);
    guideArrow.lookAt(p.x, gy, p.z);
  } else guideArrow.visible = false;
}

/* --- оверлей завершения/провала --- */
function showOverlay(html){ overlayEl.innerHTML = html; overlayEl.classList.add('show'); makeCollapsible(overlayEl); paused = true; }
function hideOverlay(){
  overlayEl.classList.remove('show');
  overlayEl.innerHTML = '';
  pauseOverlay = false;
  /* Не снимаем паузу вслепую: оверлей закрывается и при открытом стартовом
     экране/модалке, иначе симуляция ехала за интерфейсом. */
  paused = (stStep !== 0) || modalPause;
}

/* Одиночная пауза: Esc, уход со вкладки или открытая модалка. */
function canPauseGame(){
  if(REPLAY_MODE) return false;
  return !paused && stStep === 0 && !!levelState && !levelState.done &&
    !netSpectator && !netRace.active && !netRoom.compBlocked &&
    !gpCalOpen && !cfgOpen && !netModalEl.classList.contains('show');
}
function openPause(){
  if(pauseOverlay || !canPauseGame()) return;
  pauseOverlay = true;
  const lv = LEVELS[currentLevelIndex];
  showOverlay(`
    <div class="card">
      <h2>Пауза</h2>
      <p><b>${lv.name}</b><br>Время: ${raceElapsedTime().toFixed(1)} с · Цели: ${levelState.progress} / ${levelGates.length}</p>
      <div class="btns">
        <button class="primary" data-action="resume">Продолжить</button>
        <button data-action="retry">Заново</button>
        <button data-action="levels">К уровням</button>
      </div>
    </div>`);
}
function closePause(){
  if(!pauseOverlay) return;
  hideOverlay();
}
function pauseForModal(){
  if(paused || stStep !== 0 || !levelState || levelState.done ||
     netSpectator || netRace.active || netRoom.compBlocked) return;
  modalPause = true;
  paused = true;
}
function resumeAfterModal(){
  if(!modalPause) return;
  modalPause = false;
  if(stStep === 0 && !pauseOverlay && !overlayEl.classList.contains('show')) paused = false;
}

/* Личный рекорд одиночного полёта — на публичную доску рекордов сайта.
   На LAN-рееле PHP нет, поэтому там результат остаётся только в локальной игре. */
function setSoloNote(text, cls){
  const el = document.getElementById('soloRecordNote');
  if(!el) return;
  el.textContent = text;
  el.className = 'solo-note' + (cls ? ' ' + cls : '');
}
function submitSoloRecord(lv, time, stars){
  if(!lv || !lv.raceId) return;
  if(NET_RELAY){
    if(!relayReady){
      setSoloNote('Релей не подключён: результат не сохранён.', 'warn');
      return;
    }
    const build = droneBuild();
    relaySend({
      t: 'solo_result',
      track: lv.raceId,
      mode: flightMode,
      model: build.model,
      motor: build.motor,
      prop: build.prop,
      battery: build.battery,
      time: Math.round(time * 100) / 100,
      stars: stars,
    });
    setSoloNote('Результат отправлен на локальную доску рекордов релея.', 'good');
    return;
  }
  const build = droneBuild();
  const body = JSON.stringify({
    track: lv.raceId,
    mode: flightMode,
    model: build.model,
    motor: build.motor,
    prop: build.prop,
    battery: build.battery,
    time: Math.round(time * 100) / 100,
    stars: stars,
  });
  fetch('/api/results/solo.php', {
    method:'POST',
    credentials:'include',
    headers:{ 'Content-Type':'application/json', 'Accept':'application/json' },
    body,
  }).then(async res => {
    let data = null;
    try{ data = await res.json(); }catch(_){}
    if(res.status === 401){
      setSoloNote('Войдите через портал, чтобы результат попал на доску рекордов.', 'warn');
      return;
    }
    if(!res.ok || !data || !data.ok){
      setSoloNote('Не удалось отправить результат на доску рекордов.', 'warn');
      return;
    }
    const rec = data.record || {};
    if(rec.improved){
      setSoloNote('🏅 Личный рекорд на доске: ' + Number(rec.best).toFixed(2) + ' с', 'good');
    }else{
      setSoloNote('Лучшее время на этой трассе: ' + Number(rec.best).toFixed(2) +
        ' с · попыток: ' + Number(rec.attempts || 0), '');
    }
  }).catch(() => {
    setSoloNote('Доска рекордов недоступна: результат не отправлен.', 'warn');
  });
}
function completeLevel(){
  levelState.done = true;
  guideArrow.visible = false;
  if(netRace.active){
    netRaceSendState(true);
    if(netIsComp()){ compLocalFinish(false); return; }
    if(netIsTournament()){ tournamentLocalFinish(false); return; }
    showRaceResult(); return;
  }
  const lv = LEVELS[currentLevelIndex];
  const t = raceElapsedTime();
  const s3 = lv.star3 != null ? lv.star3 : (lv.timeLimit ? lv.timeLimit*0.42 : 22);
  const s2 = lv.star2 != null ? lv.star2 : (lv.timeLimit ? lv.timeLimit*0.65 : 50);
  const stars = t < s3 ? 3 : t < s2 ? 2 : 1;
  noteLevelResult(lv, stars, t);
  const pilotRes = pilotLocalFinish(lv, stars, t);
  const isLast = currentLevelIndex === LEVELS.length-1;
  const npcRes = lv.race ? npcRaceResultForPlayer(t) : null;
  if(npcRes && npcRaceState) npcRaceState.boardHidden = true;
  if(npcRes && raceBoardEl) raceBoardEl.classList.remove('show');
  const title = npcRes
    ? (npcRes.place === 1 ? 'Победа в гонке!' : 'Гонка завершена!')
    : 'Уровень пройден!';
  showOverlay(`
    <div class="card">
      <h2>${title}</h2>
      ${npcRaceResultHtml(npcRes)}
      <div class="stars">${'★'.repeat(stars)}${'☆'.repeat(3-stars)}</div>
      <p><b>${lv.name}</b><br>Время: ${t.toFixed(1)} с</p>
      ${pilotResultHtml(pilotRes)}
      ${lv.raceId ? '<p class="solo-note" id="soloRecordNote">Отправляем результат на доску рекордов…</p>' : ''}
      <div class="btns">
        <button data-action="retry">Заново</button>
        <button class="primary" data-action="next">${isLast?'К первому':'Далее →'}</button>
      </div>
    </div>`);
  if(lv.raceId) submitSoloRecord(lv, t, stars);
}
function failLevel(reason){
  levelState.done = true;
  guideArrow.visible = false;
  if(netRace.active){ netRace.selfFailed = true; netRaceSendState(true); if(netIsComp()){ compLocalFinish(true); return; } if(netIsTournament()){ tournamentLocalFinish(true); return; } showRaceResult(); return; }
  if(npcRaceState) npcRaceState.boardHidden = true;
  if(raceBoardEl) raceBoardEl.classList.remove('show');
  showOverlay(`
    <div class="card">
      <h2>Не получилось</h2>
      <p>${reason}</p>
      <div class="btns">
        <button class="primary" data-action="retry">Повторить</button>
        <button data-action="menu">Уровни</button>
      </div>
    </div>`);
}
overlayEl.addEventListener('click', e=>{
  const b = e.target.closest('button[data-action]');
  if(!b) return;
  const a = b.dataset.action;
  if(a === 'resume'){ closePause(); return; }
  pauseOverlay = false;
  if(a === 'next') nextLevel();
  else if(a === 'retry') restartLevel();
  else if(a === 'close') hideOverlay();
  else if(a === 'restart'){ netRestartRace(); }
  else if(a === 'leave'){ hideOverlay(); netLeave(); }
  else if(a === 'tour-next'){ tournamentHostNext(); }
  else if(a === 'tour-finish'){ tournamentFinalizeHeat(true); }
  else if(a === 'tour-leave'){ hideOverlay(); netLeave(); }
  else if(a === 'levels'){
    if(netRaceControlsLocked()){ openNetModal(); return; }
    hideOverlay(); showStart(isMobile ? 1 : 2, 'lessons');
  }
  else if(a === 'menu'){
    if(netRaceControlsLocked()){ openNetModal(); return; }
    hideOverlay(); openLevelMenu();
  }
});

/* --- строка уровня (HUD) --- */
function objectiveText(lv){
  const g = activeGate();
  if(!g) return lv.brief;
  const alt = aglAlt();
  switch(g.type){
    case 'ring':     return 'Пролетите через подсвеченное кольцо';
    case 'hover':    return `Висение в зоне: ${levelState.hoverTime.toFixed(1)} / ${g.hold} с`;
    case 'heading':  return `Разверните нос на курс ${g.target}° и удержите: ${levelState.headingTime.toFixed(1)} / ${g.hold} с${levelState.aligned ? ' — ЕСТЬ!' : ''}`;
    case 'altitude': return `Наберите высоту ${g.pos[1].toFixed(0)} м (сейчас ${alt.toFixed(1)} м)`;
    case 'land':     return `Приземлитесь в центр: скорость < ${g.maxSpeed} м/с`;
    default:         return lv.brief;
  }
}
let levelBarLastAt = 0;
function updateLevelBar(force){
  if(!levelState) return;
  /* Строка уровня меняется максимум 10 раз в секунду, а рисовалась каждый
     кадр (slice/filter + 7 записей в DOM). Телеметрия рядом уже на 90 мс. */
  const nowAt = performance.now();
  if(!force && nowAt - levelBarLastAt < 100) return;
  levelBarLastAt = nowAt;
  const lv = LEVELS[currentLevelIndex];
  const catIdx = LEVELS.slice(0, currentLevelIndex+1).filter(l => !!l.race === !!lv.race).length;
  lvNameEl.textContent = `${lv.race ? 'Трасса' : 'Уровень'} ${catIdx}/${lv.race ? RACE_TOTAL : LESSON_TOTAL} — ${lv.name}`;
  let obj = objectiveText(lv);
  const raceTime = raceElapsedTime();
  if(lv.emergency){
    obj = levelState.emergencyAt == null
      ? `Мотор цел. Отказ через ${Math.max(0, lv.emergency.delay - raceTime).toFixed(1)} с. ` + obj
      : `⚠ ОТКАЗ МОТОРА — дрон вращается! ` + obj;
  }
  if(lv.timeLimit){
    const left = Math.max(0, lv.timeLimit - raceTime);
    obj = `⏱ Лимит: ${left.toFixed(1)} с. ` + obj;
  }
  if(lv.star3 != null || lv.star2 != null){
    /* Те же фолбэки, что в completeLevel(): star3 без timeLimit раньше давал
       «NaN с» в строке уровня. */
    const t3 = lv.star3 != null ? lv.star3 : (lv.timeLimit ? lv.timeLimit*0.42 : 22);
    const t2 = lv.star2 != null ? lv.star2 : (lv.timeLimit ? lv.timeLimit*0.65 : 50);
    obj += ` · ★★★ ${t3.toFixed(0)} с / ★★ ${t2.toFixed(0)} с`;
  }
  if(soloCountdown.active && !netRace.active){
    obj = `⏳ Старт через ${Math.max(1, Math.ceil(soloCountdown.left))} с. ` + obj;
  }
  if(lv.free && npcState && npcState.count > 0){
    obj += ' · ' + npcSummaryLabel({ count:npcState.count, difficulty:npcState.difficulty });
  }
  if(lv.race && npcRaceState && npcRaceState.pilots.length && !levelState.done){
    const pl = npcRacePlaceNow();
    if(pl) obj += ` · Место: ${pl.place} / ${pl.total}`;
  }
  lvObjEl.textContent  = obj;
  lvObjEl.classList.toggle('ok', !!levelState.aligned);
  lvProgEl.textContent = `Цели: ${levelState.progress} / ${levelGates.length}`;
  lvTimeEl.textContent = raceTime.toFixed(1) + ' с';
  const g = activeGate();
  if(g && g.type !== 'heading' && g.pos){
    lvDistEl.textContent = 'До цели: ' + Math.hypot(state.pos.x-g.pos[0], state.pos.z-g.pos[2]).toFixed(0) + ' м';
  } else lvDistEl.textContent = '';
  const rollDeg = Math.abs(state.roll * 180/Math.PI);
  lvWarnEl.textContent = levelState.warn
    ? (lv.constraints && lv.constraints.maxRoll != null && rollDeg > lv.constraints.maxRoll
        ? `КРЕН > ${lv.constraints.maxRoll}°!`
        : 'ОГРАНИЧЕНИЕ!')
    : (ctrl.emergency ? 'ОТКАЗ МОТОРА' : '');
  lvWarnEl.className = (levelState.warn || ctrl.emergency) ? 'warn' : '';
}

/* --- меню уровней --- */
function updateLevelMenu(){
  let li = 0, ri = 0;
  levelmenuEl.innerHTML = LEVELS.map((lv,i)=>{
    const label = lv.race ? `Трасса ${++ri}/${RACE_TOTAL}` : `Уровень ${++li}/${LESSON_TOTAL}`;
    const done = levelProgress[lv.id] && levelProgress[lv.id].done ? '✓ ' : '';
    return `<button data-id="${lv.id}" class="${i===currentLevelIndex?'active':''}">${done}${lv.name}<small>${label} · ${lv.brief}${levelProgressLabel(lv)}</small></button>`;
  }).join('');
}
function openLevelMenu(){ levelmenuEl.classList.add('open'); }
function closeLevelMenu(){ levelmenuEl.classList.remove('open'); }
/* Кнопка меню обрабатывается выше (открывает стартовый экран); выпадающий
   список уровней остаётся для действия «Уровни» в оверлее. */
levelmenuEl.addEventListener('click', e=>{
  const b = e.target.closest('button[data-id]');
  if(!b) return;
  loadLevel(b.dataset.id);
  closeLevelMenu();
});
document.addEventListener('click', e=>{
  if(!levelmenuEl.contains(e.target) && !menuBtnEl.contains(e.target)) closeLevelMenu();
});

/* ============================================================
   Цикл
   ============================================================ */
const clock = new THREE.Clock();
/* Физика — фиксированным шагом 120 Гц: быстрый дрон не проскакивает тонкие
   коллайдеры. Гоночный таймер считается отдельно по активному wall-clock,
   поэтому просадка fps не растягивает заезд и не даёт лишнего времени. */
const FIXED_STEP = 1 / 120;
let physAcc = 0;
function animate(){
  requestAnimationFrame(animate);
  const frameDt = Math.max(0, clock.getDelta());
  if(REPLAY_MODE){ replayFrame(frameDt); return; }
  /* Симуляция ограничена, а реальное активное время — отдельно: на 10 FPS
     нельзя отбрасывать половину кадра и растягивать заезд по wall-clock. */
  const activeDt = Math.min(0.25, frameDt);
  const dt = Math.min(0.1, frameDt);
  qTime += activeDt; qFrames++;
  gpUpdate();
  netInterpPeers(dt);
  /* Одиночная гонка на время: до «СТАРТ!» физика, таймер и мир стоят.
     Пауза, стартовый экран и скрытая вкладка останавливают отсчёт (paused). */
  if(soloCountdown.active && !soloCountdownAllowed()) soloCountdownCancel();
  const soloHold = !netRace.active && soloCountdown.active && soloCountdownAllowed();
  if(soloHold){
    if(!paused && !netSpectator && !netRoom.compBlocked){
      soloCountdown.left = Math.max(0, soloCountdown.left - activeDt);
      if(soloCountdown.left <= 0){
        soloCountdown.active = false;
        soloCountdown.goLeft = SOLO_GO_SEC;
        soloCountdown.goShown = false;
        if(levelState){ levelState.wallElapsed = 0; levelState.elapsed = 0; }
      }
      renderSoloCountdown();
      updateLevelBar();
      updateCamera(dt);
      updateCameraFov(activeDt);
    }
  } else if(!netRace.active && soloCountdown.goLeft > 0 && !paused &&
            !netSpectator && !netRoom.compBlocked){
    soloCountdown.goLeft = Math.max(0, soloCountdown.goLeft - activeDt);
    if(soloCountdown.goLeft <= 0) renderSoloCountdown();
  }
  /* Сетевой старт: до «GO» физика и таймер стоят, идёт отсчёт. */
  const frozen = netRace.active && (netRace.phase === 'waiting' || netRace.phase === 'countdown');
  if(netSpectator && !paused && !frozen && netRoom.info && netRoom.info.started){
    levelTime += dt;
    if(levelDyn) levelDyn.update(dt, levelTime);
  }
  if(frozen){
    if(netRace.phase === 'countdown'){
      if(netRace.countdownEndsAt > 0){
        netRace.countdown = countdownFromDeadline(netRace.countdownEndsAt, performance.now());
      } else {
        netRace.countdown -= activeDt;
      }
      renderCountdown();
      if(netRace.countdown <= 0){
        netRace.phase = 'running';
        /* Старт — момент окончания дедлайна, а не первый кадр после
           возвращения из фоновой вкладки. */
        netRace.startedAt = netRace.countdownEndsAt > 0
          ? netRace.countdownEndsAt : performance.now();
        netRace.countdownEndsAt = 0;
        /* Фактический старт гонки (после отсчёта) — только теперь. Серверный
           timestamp нужен reconnect-у, чтобы не включать камеру/отсчёт. */
        if(netRaceIsHost() && !netIsComp()) hostControl({ raceStartedAt: Date.now() });
        renderCountdown();
        netRaceSendState(true);
        if(netRaceIsHost() && !netIsComp()) netRaceArmReportWatchdog();
      }
    } else if(performance.now() > netRace.waitUntil){
      netRaceGo();   /* хост — по готовности/таймауту; гость — аварийный таймаут */
    } else {
      renderCountdown();   /* окно выбора камеры: секунды и текущий режим */
    }
    /* До старта физика стоит, но камеру (C) уже можно выбирать. */
    if(!netSpectator && !netRoom.compBlocked){ updateCamera(dt); updateCameraFov(activeDt); }
  }
  if(!paused && !frozen && !soloHold && !netSpectator && !netRoom.compBlocked){
    levelTime += dt;
    if(levelDyn) levelDyn.update(dt, levelTime);
    if(levelState && !levelState.done) levelState.wallElapsed += activeDt;
    physAcc += dt;
    let steps = 0;
    while(physAcc >= FIXED_STEP && steps < 12){
      updatePhysics(FIXED_STEP);
      updateLevel(FIXED_STEP);
      updateNpcRivals(FIXED_STEP);
      updateNpcRace(FIXED_STEP);
      physAcc -= FIXED_STEP;
      steps++;
      /* Уровень завершён посреди подшагов — остаток не домалываем. */
      if(levelState && levelState.done){ physAcc = 0; break; }
    }
    /* NPC — в меши раз в кадр; пауза и оверлеи их не двигают. */
    renderNpcRivals(dt);
    renderNpcRace(dt, false);
    /* Камера/наклон — раз в кадр по реальному dt (не по подшагам). */
    updateCamTilt(dt);
    updateCamera(dt);
    updateCameraFov(activeDt);
  }
  if(netSpectator){
    specHudUpdate(performance.now());
    specRingTick(performance.now());
    if(netRoom.info && (netRoom.info.started || netIsDirector())){
      renderSpectator(dt);
    } else {
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, innerWidth, innerHeight);
      renderer.render(scene, camera);
    }
  } else {
    renderer.render(scene, camera);
  }
  if(camMode === 3 && !netSpectator && !netRoom.compBlocked) drawFpvHud();
}

/* ============================================================
   3D-повтор заезда (?replay=<id>): только чтение телеметрии с релея,
   без физики, ввода и сетевого подключения. Сцена/трасса/модели бортов
   переиспользуются из обычной игры.
   ============================================================ */
const REPLAY_COLORS = 12;
const replayState = {
  data: null,
  ready: false,
  pilots: [],
  durationMs: 0,
  timeMs: 0,
  playing: false,
  speed: 1,
  view: 'overview',
  seeking: false,
  camInit: false,
  leadIds: [],
  leaderOrder: [],
  els: {},
  /* Режиссёрский вид (`view === 'director'`), только для записей v2 с timeline. */
  hasTimeline: false,
  studio: null,
  directorLastMs: null,
  directorResult: null,
  directorHudKey: '',
  cutKey: '',
  resultByPilot: new Map(),
  directorLog: [],
  directorShotKey: '',
  directorCache: new Map(),
  stickHudKey: '',
};
const _replayV = new THREE.Vector3();
const _replayV2 = new THREE.Vector3();
const _replayDesired = new THREE.Vector3();
const _REPLAY_KIND_NAMES = {
  comp: 'Соревнование',
  pair: 'Парная гонка 1×1',
  director: 'Гонка с наблюдателем',
  room: 'Сетевая игра',
};
const _REPLAY_MAP_NAMES = {
  meadow: 'Луг', city: 'Город', canyon: 'Каньон', forest: 'Лесная дорога',
};

function replayFmtTime(ms){
  const sec = Math.max(0, Number(ms) || 0) / 1000;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  if(m > 0) return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
  return s.toFixed(1) + ' с';
}
function replayPlaceTitle(data){
  if(data && data.track) return TRACKS[data.track] || String(data.track).toUpperCase();
  if(data && data.map) return _REPLAY_MAP_NAMES[data.map] || data.map;
  return 'Свободный полёт';
}
function replayTitle(data){
  if(!data) return 'Повтор заезда';
  if(data.kind === 'comp' && data.heatLabel) return (data.title || 'Соревнование') + ' · ' + data.heatLabel;
  return data.title || _REPLAY_KIND_NAMES[data.kind] || 'Сетевая гонка';
}
function replayResultText(r){
  if(!r) return '—';
  if(r.dns) return 'не явился';
  if(r.failed && !r.done) return 'сход';
  if(r.fin != null && Number.isFinite(Number(r.fin))) return Number(r.fin).toFixed(2) + ' с';
  if(r.done) return Number(r.time) > 0 ? Number(r.time).toFixed(2) + ' с' : 'финиш';
  return r.prog ? Number(r.prog) + '%' : '—';
}
/* Порядок бортов для режима «Лидеры»: сначала финишировавшие по местам
   (итоговая таблица записи), затем остальные в порядке записи. */
function replayLeaderOrder(){
  const order = [];
  const seen = new Set();
  const results = Array.isArray(replayState.data && replayState.data.results)
    ? replayState.data.results.slice()
    : [];
  results.sort((a, b) => (Number(a.place) || 999) - (Number(b.place) || 999));
  for(const r of results){
    const id = Number(r && r.pilotId) || 0;
    if(!id || seen.has(id)) continue;
    if(!replayState.pilots.some(p => p.id === id)) continue;
    seen.add(id);
    order.push(id);
  }
  for(const p of replayState.pilots){
    if(!seen.has(p.id)){ seen.add(p.id); order.push(p.id); }
  }
  return order;
}
/* Группа «Лидеры» в повторе: первый видимый борт в порядке результатов и
   ближайшие к нему — с тем же гистерезисом состава, что у наблюдателя. */
function replayLeaderGroup(pilots){
  const byId = new Map(pilots.map(p => [String(p.id), p]));
  const visiblePilots = pilots.filter(p => p && p.obj && p.obj.visible);
  if(!visiblePilots.length){ replayState.leadIds = []; return []; }
  /* Первый видимый в порядке результатов (запись), затем остальные видимые. */
  let leader = null;
  for(const id of replayState.leaderOrder){
    const p = byId.get(String(id));
    if(p && p.obj && p.obj.visible){ leader = p; break; }
  }
  if(!leader) leader = visiblePilots[0];
  const ordered = [leader, ...visiblePilots.filter(p => p !== leader)];
  const res = leaderGroupForPilots(ordered, replayState.leadIds);
  replayState.leadIds = res.nextPrev;
  return res.ids.map(id => res.byId.get(id)).filter(Boolean);
}
function replayHudLoading(){
  const hud = document.getElementById('replayHud');
  if(!hud) return;
  hud.innerHTML =
    '<div class="rp-top"><span></span>' +
    '<a class="rp-back" href="/replays.html">← Все повторы</a></div>' +
    '<div class="rp-loading">Загрузка повтора…</div>';
}
function replayHudError(message, needLogin){
  const hud = document.getElementById('replayHud');
  if(!hud) return;
  const loginUrl = 'https://auth.nayanovaacademy.ru/index.php?page=login&redirect=' + encodeURIComponent(location.href);
  hud.innerHTML =
    '<div class="rp-top"><span></span>' +
    '<a class="rp-back" href="/replays.html">← Все повторы</a></div>' +
    '<div class="rp-error" role="alert"><b>Не удалось открыть повтор</b><br>' +
    escapeHtml(message || 'ошибка') +
    (needLogin
      ? '<p><a href="' + escapeHtml(loginUrl) + '" rel="noopener">Войти через портал</a> и открыть повтор снова.</p>'
      : '<p><a href="/replays.html">К списку повторов</a></p>') +
    '</div>';
}

function replayApplyLevel(data){
  let index = 0;
  if(data.track){
    const found = LEVELS.findIndex(l => l.raceId === data.track);
    if(found >= 0) index = found;
  } else {
    if(data.map && _REPLAY_MAP_NAMES[data.map]) cfg.map = data.map;
    const freeIndex = LEVELS.findIndex(l => l.free);
    if(freeIndex >= 0) index = freeIndex;
  }
  loadLevel(index);
  /* Локальный борт игрока в повторе не нужен. */
  drone.visible = false;
  shadowBlob.visible = false;
  guideArrow.visible = false;
}

function replayBuildDrones(data){
  for(const p of replayState.pilots){
    if(p.obj){ scene.remove(p.obj); disposeTree(p.obj); }
  }
  replayState.pilots = [];
  const prevProp = cfg.prop;
  if(data.prop){
    const idx = PROP_OPTS.findIndex(o => o.id === String(data.prop));
    if(idx >= 0) cfg.prop = idx;
  }
  const m = DRONE_MODELS.find(x => x.id === data.model) || DRONE_MODELS[0];
  for(const p of (Array.isArray(data.pilots) ? data.pilots : [])){
    const built = makeDroneMeshLow(m);
    const obj = built.group;
    obj.visible = false;
    /* Ограничиваем длину только имени: метка ПК (R114-xx) должна попадать
       в подпись целиком, а не обрезаться на 24-м символе. */
    const shortName = String(p.name || 'Пилот').slice(0, 24);
    const label = makeNameLabel(shortName + (p.station ? ' · ' + p.station : ''), true);
    label.position.set(0, 1.7, 0);
    obj.add(label);
    scene.add(obj);
    const samples = Array.isArray(p.samples) ? p.samples : [];
    const gaps = [];
    for(let i = 1; i < samples.length; i++){
      const a = Number(samples[i - 1] && samples[i - 1][0]);
      const b = Number(samples[i] && samples[i][0]);
      if(Number.isFinite(a) && Number.isFinite(b) && b > a && b - a < 5000) gaps.push(b - a);
      if(gaps.length > 80) gaps.shift();
    }
    const link = linkStatsFromIntervals(gaps);
    replayState.pilots.push({
      id: Number(p.id) || (replayState.pilots.length + 1),
      name: String(p.name || 'Пилот'),
      station: String(p.station || ''),
      color: Math.max(0, Number(p.color) || replayState.pilots.length) % REPLAY_COLORS,
      samples,
      timeline: Array.isArray(p.timeline) ? p.timeline : [],
      gt: Array.isArray(p.gt) ? p.gt : [],
      linkLoss: link.loss,
      linkJitter: link.jitter,
      camTilt: 0,
      sticks: null,
      obj,
      props: built.props || [],
      label,
    });
  }
  cfg.prop = prevProp;
}

function replayRenderHud(data){
  const hud = document.getElementById('replayHud');
  if(!hud) return;
  const kind = _REPLAY_KIND_NAMES[data.kind] || _REPLAY_KIND_NAMES.room;
  const date = new Date(Number(data.startedAt) || 0);
  const when = Number.isFinite(date.getTime()) && Number(data.startedAt)
    ? date.toLocaleString('ru-RU', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' })
    : '';
  const meta = [];
  if(when) meta.push(when);
  if(data.kind === 'comp' && data.className) meta.push('класс ' + data.className);
  meta.push('трасса: ' + replayPlaceTitle(data));
  meta.push('режим: ' + (data.mode === 'acro' ? 'Акро' : 'Angle'));
  meta.push('длительность: ' + replayFmtTime(replayState.durationMs));
  if(data.interrupted) meta.push('запись прервана');

  const views = [];
  if(replayState.hasTimeline){
    views.push('<button type="button" class="rp-view rp-dir" data-replay-view="director" title="Авторежиссёр: обзор, лидеры, дуэль, FPV, камера у ворот (T)">🎬 Режиссёр</button>');
  } else {
    views.push('<button type="button" class="rp-view rp-dir" data-replay-view="director" disabled title="В этой записи нет таймлайна режиссёра (старый формат)">🎬 Режиссёр</button>');
  }
  views.push('<button type="button" class="rp-view sel" data-replay-view="overview">Обзор</button>');
  views.push('<button type="button" class="rp-view" data-replay-view="leaders" title="Следить за лидером и ближайшей группой">Лидеры</button>');
  for(const p of replayState.pilots){
    views.push('<button type="button" class="rp-view" data-replay-view="' + p.id + '" title="Следить за бортом">' +
      '<i class="rp-dot rp-color-' + p.color + '"></i>' + escapeHtml(p.name) + '</button>');
  }

  const results = Array.isArray(data.results) ? data.results.slice() : [];
  const hasFin = results.some(r => r && r.fin != null && Number.isFinite(Number(r.fin)) && Number(r.fin) > 0);
  let sideHtml = '';
  if(results.length){
    results.sort((a, b) => (Number(a.place) || 99) - (Number(b.place) || 99));
    sideHtml = results.map((r) => {
      const pilot = replayState.pilots.find(p => p.id === Number(r.pilotId));
      const fail = (r.failed && !r.done) || r.dns;
      return '<div class="rp-result' + (fail ? ' fail' : '') + '">' +
        '<b>' + (Number(r.place) || '—') + '</b>' +
        '<span>' + (pilot ? '<i class="rp-dot rp-color-' + pilot.color + '"></i>' : '') +
          escapeHtml(r.name || 'Участник') + '</span>' +
        '<em>' + escapeHtml(replayResultText(r)) + '</em>' +
      '</div>';
    }).join('');
  } else {
    sideHtml = replayState.pilots.map((p, i) =>
      '<div class="rp-result">' +
        '<b>' + (i + 1) + '</b>' +
        '<span><i class="rp-dot rp-color-' + p.color + '"></i>' + escapeHtml(p.name) +
          (p.station ? ' · ' + escapeHtml(p.station) : '') + '</span>' +
        '<em>' + p.samples.length + ' тчк.</em>' +
      '</div>').join('');
  }

  const maxMs = Math.max(1, Math.round(replayState.durationMs));
  hud.innerHTML =
    '<div class="rp-top">' +
      '<div class="rp-title-box">' +
        '<div class="rp-kicker">Повтор заезда · ' + escapeHtml(kind) + '</div>' +
        '<h1 class="rp-title">' + escapeHtml(replayTitle(data)) + '</h1>' +
        '<div class="rp-meta">' + escapeHtml(meta.join(' · ')) + '</div>' +
      '</div>' +
      '<a class="rp-back" href="/replays.html">← Все повторы</a>' +
    '</div>' +
    '<div class="rp-bottom">' +
      '<div class="rp-controls">' +
        '<div class="rp-row">' +
          '<button type="button" class="rp-play" id="rpPlay">⏸ Пауза</button>' +
          '<select id="rpSpeed" title="Скорость воспроизведения" aria-label="Скорость">' +
            '<option value="0.25">0.25×</option>' +
            '<option value="0.5">0.5×</option>' +
            '<option value="1" selected>1×</option>' +
            '<option value="2">2×</option>' +
          '</select>' +
          '<span class="rp-time" id="rpTime">0.0 с / ' + escapeHtml(replayFmtTime(replayState.durationMs)) + '</span>' +
          (hasFin ? '<button type="button" class="rp-jump" id="rpJumpFin" title="Перейти к первому финишу">⏱ К финишу</button>' : '') +
          (replayState.hasTimeline
            ? '<button type="button" class="rp-jump" id="rpEdlJson" title="Экспорт шот-листа режиссёра (EDL JSON)">⤓ EDL JSON</button>' +
              '<button type="button" class="rp-jump" id="rpEdlCsv" title="Экспорт шот-листа режиссёра (CSV)">⤓ EDL CSV</button>'
            : '') +
          '<span class="rp-hint">Пробел — пауза · ←/→ — 5 с · T — режиссёр</span>' +
        '</div>' +
        '<div class="rp-seek-wrap">' +
          '<input type="range" class="rp-seek" id="rpSeek" min="0" max="' + maxMs +
            '" step="10" value="0" aria-label="Перемотка по заезду">' +
          '<div class="rp-marks" id="rpMarks" aria-hidden="true"></div>' +
        '</div>' +
        '<div class="rp-views" id="rpViews">' + views.join('') + '</div>' +
        '<div class="rp-dir-status" id="rpDirStatus" hidden></div>' +
        '<div class="rp-stick-panel" id="rpStickPanel" hidden>' +
          '<div class="rp-stick-title" id="rpStickTitle"></div>' +
          '<div class="rp-stick-pads" id="rpStickPads"></div>' +
        '</div>' +
      '</div>' +
      '<div class="rp-pip-label" id="rpPipLabel" hidden><span></span><b></b></div>' +
      '<div class="rp-side">' +
        '<h3>' + (results.length ? 'РЕЗУЛЬТАТЫ' : 'УЧАСТНИКИ') + '</h3>' +
        sideHtml +
      '</div>' +
    '</div>';

  replayState.els = {
    play: document.getElementById('rpPlay'),
    speed: document.getElementById('rpSpeed'),
    time: document.getElementById('rpTime'),
    seek: document.getElementById('rpSeek'),
    views: document.getElementById('rpViews'),
    jump: document.getElementById('rpJumpFin'),
    marks: document.getElementById('rpMarks'),
    edlJson: document.getElementById('rpEdlJson'),
    edlCsv: document.getElementById('rpEdlCsv'),
  };
  /* Метки финишей на шкале перемотки: клик — переход к моменту финиша. */
  if(replayState.els.marks){
    const marksEl = replayState.els.marks;
    marksEl.innerHTML = '';
    const seenMs = new Set();
    for(const r of results){
      const sec = r && r.fin != null ? Number(r.fin) : NaN;
      if(!Number.isFinite(sec) || sec <= 0) continue;
      const ms = Math.max(0, Math.min(maxMs, Math.round(sec * 1000)));
      if(seenMs.has(ms)) continue;
      seenMs.add(ms);
      const mark = document.createElement('i');
      mark.className = 'rp-mark';
      mark.style.left = (ms / maxMs * 100).toFixed(2) + '%';
      mark.dataset.ms = String(ms);
      mark.title = (r.name || 'Финиш') + ' · ' + sec.toFixed(2) + ' с';
      marksEl.appendChild(mark);
    }
    marksEl.addEventListener('click', (e) => {
      const el = e.target && e.target.closest ? e.target.closest('.rp-mark') : null;
      if(!el) return;
      replaySeekTo(Number(el.dataset.ms) || 0);
      replayUpdatePlayState();
    });
  }
  if(replayState.els.jump) replayState.els.jump.addEventListener('click', replayJumpToFinish);
  if(replayState.els.edlJson) replayState.els.edlJson.addEventListener('click', () => replayExportEdl('json'));
  if(replayState.els.edlCsv) replayState.els.edlCsv.addEventListener('click', () => replayExportEdl('csv'));
  if(replayState.els.play) replayState.els.play.addEventListener('click', replayTogglePlay);
  if(replayState.els.speed){
    replayState.els.speed.addEventListener('change', () => {
      replayState.speed = Math.max(0.1, Number(replayState.els.speed.value) || 1);
    });
  }
  if(replayState.els.seek){
    const seek = replayState.els.seek;
    seek.addEventListener('input', () => {
      replayState.seeking = true;
      replaySeekTo(Number(seek.value));
    });
    seek.addEventListener('change', () => {
      replayState.seeking = false;
      replaySeekTo(Number(seek.value));
    });
  }
  if(replayState.els.views){
    replayState.els.views.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-replay-view]');
      if(!b) return;
      replaySetView(b.dataset.replayView);
    });
  }
}

function replayApplyPoses(timeMs){
  for(const p of replayState.pilots){
    const pose = sampleAt(p.samples, timeMs, 2500);
    const ex = pose ? sampleExtrasAt(p.samples, timeMs, 2500) : null;
    p.camTilt = ex ? Number(ex.ct) || 0 : 0;
    p.sticks = pose ? sampleSticksAt(p.samples, timeMs, 2500, 12) : null;
    if(!pose){
      if(p.obj) p.obj.visible = false;
      continue;
    }
    if(!p.obj) continue;
    p.obj.visible = true;
    p.obj.position.set(pose.x, pose.y, pose.z);
    p.obj.quaternion.set(pose.qx, pose.qy, pose.qz, pose.qw);
  }
}
function replayUpdateClock(){
  const els = replayState.els;
  if(els.time){
    els.time.textContent = replayFmtTime(replayState.timeMs) + ' / ' + replayFmtTime(replayState.durationMs);
  }
  if(els.seek && !replayState.seeking){
    els.seek.value = String(Math.round(replayState.timeMs));
  }
}
function replayUpdatePlayState(){
  const els = replayState.els;
  if(els.play){
    const atEnd = replayState.durationMs > 0 && replayState.timeMs >= replayState.durationMs - 1;
    els.play.textContent = replayState.playing ? '⏸ Пауза' : (atEnd ? '↻ Заново' : '▶ Играть');
  }
  if(els.speed) els.speed.value = String(replayState.speed);
  if(els.views){
    els.views.querySelectorAll('button[data-replay-view]').forEach((b) => {
      b.classList.toggle('sel', String(b.dataset.replayView) === String(replayState.view));
    });
  }
  replayUpdateClock();
}
function replayTogglePlay(){
  if(!replayState.ready || !(replayState.durationMs > 0)) return;
  if(!replayState.playing && replayState.timeMs >= replayState.durationMs - 1){
    replayState.timeMs = 0;
    replayState.camInit = false;
    replayState.leadIds = [];
    specCamOverview.userData.init = false;
    replayDirectorInvalidate();
  }
  replayState.playing = !replayState.playing;
  replayState.seeking = false;
  replayUpdatePlayState();
}
function replaySeekTo(ms){
  if(!replayState.ready) return;
  replayState.timeMs = Math.max(0, Math.min(replayState.durationMs, Number(ms) || 0));
  replayState.camInit = false;
  replayState.leadIds = [];
  specCamOverview.userData.init = false;
  replayDirectorInvalidate();
  replayApplyPoses(replayState.timeMs);
  replayUpdateClock();
}
function replaySeekBy(deltaMs){
  replaySeekTo(replayState.timeMs + deltaMs);
}
/* «⏱ К финишу»: переход к первому финишу заезда и воспроизведение. */
function replayJumpToFinish(){
  const results = Array.isArray(replayState.data && replayState.data.results) ? replayState.data.results : [];
  let best = -1;
  for(const r of results){
    const sec = r && r.fin != null ? Number(r.fin) : NaN;
    if(Number.isFinite(sec) && sec > 0 && (best < 0 || sec < best)) best = sec;
  }
  if(best < 0) return;
  replaySeekTo(Math.max(0, best * 1000 - 400));
  replayState.playing = true;
  replayUpdatePlayState();
}
function replaySetView(raw){
  let view = 'overview';
  if(raw === 'director'){
    if(!replayState.hasTimeline) return;
    view = replayState.view === 'director' ? 'overview' : 'director';
  } else if(raw === 'leaders'){
    view = 'leaders';
  } else if(raw !== 'overview'){
    const id = Number(raw) || 0;
    if(replayState.pilots.some(p => p.id === id)) view = id;
  }
  if(view === replayState.view) return;
  replayState.view = view;
  replayState.camInit = false;
  replayState.leadIds = [];
  specCamOverview.userData.init = false;
  specCamChase.userData.init = false;
  replayState.cutKey = '';
  replayState.directorHudKey = '';
  if(view === 'director') replayDirectorInvalidate();
  replayDirectorHudSync(null);
  replayUpdatePlayState();
}
function replayFollowCamera(pilot, dt){
  const obj = pilot.obj;
  const pos = obj.position;
  const q = obj.quaternion;
  _replayV.set(0.75, 2.1, -5.2).applyQuaternion(q).add(pos);
  if(!replayState.camInit){
    camera.position.copy(_replayV);
    replayState.camInit = true;
  } else {
    const k = 1 - Math.exp(-Math.max(0.001, dt) / 0.09);
    camera.position.lerp(_replayV, k);
  }
  _replayV2.set(0, 0.25, 2.4).applyQuaternion(q).add(pos);
  camera.fov = 65;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  camera.up.set(0, 1, 0);
  camera.lookAt(_replayV2.x, _replayV2.y, _replayV2.z);
  renderer.render(scene, camera);
}
/* ---------- Режиссёрский вид 3D-повтора (записи v2: timeline + gt) ---------- */
function replayDirectorInvalidate(){
  replayState.directorLastMs = null;
  replayState.directorResult = null;
  replayState.cutKey = '';
  replayState.directorHudKey = '';
  specCamOverview.userData.init = false;
  specCamChase.userData.init = false;
}
function replayDirectorEnsureStudio(){
  if(!replayState.studio){
    replayState.studio = createStudioState();
    studioReset(replayState.studio);
    studioSetEnabled(replayState.studio, true, 0);
    studioSetCfg(replayState.studio, specTune);
  }
  return replayState.studio;
}
function replayRacers(){
  return replayState.pilots.map((p) => ({
    userId: p.id, id: p.id, name: p.name, obj: p.obj,
    camTilt: Number(p.camTilt) || 0,
    linkLoss: Number(p.linkLoss) || 0,
    linkJitter: Number(p.linkJitter) || 0,
    sticks: p.sticks || null,
  }));
}
/* Снимок для studioStep на момент времени повтора: pose из samples, прогресс/
   место/флаги из timeline, в конце записи — финальные результаты. */
function replayDirectorSnapshot(timeMs){
  const durationMs = replayState.durationMs;
  const atEnd = durationMs > 0 && timeMs >= durationMs - 5;
  const entries = replayState.pilots.map((p) => {
    const rec = timelineStateAt(p.timeline, timeMs);
    let st = rec ? {
      prog: rec.prog, timeMs: rec.timeMs,
      done: rec.done, failed: rec.failed, finMs: rec.finMs,
    } : { prog: 0, timeMs: 0, done: false, failed: false, finMs: null };
    let officialPlace = 0;
    if(atEnd){
      const fr = replayState.resultByPilot.get('id:' + p.id)
        || replayState.resultByPilot.get('name:' + String(p.name || ''));
      if(fr){
        const frDone = !!fr.done;
        const frFailed = !frDone && (!!fr.failed || !!fr.dns);
        const frSec = fr.fin != null && Number.isFinite(Number(fr.fin))
          ? Number(fr.fin) : Number(fr.time);
        st = {
          prog: Number(fr.prog) || st.prog,
          timeMs: Number.isFinite(frSec) && frSec >= 0 ? Math.round(frSec * 1000) : st.timeMs,
          done: frDone,
          failed: frFailed,
          finMs: fr.fin != null && Number.isFinite(Number(fr.fin))
            ? Math.round(Number(fr.fin) * 1000) : st.finMs,
        };
        officialPlace = Math.max(0, Number(fr.place) || 0);
      }
    }
    return { p, st, hasRec: !!rec || atEnd, officialPlace };
  });
  const orderIdx = new Map((replayState.leaderOrder || []).map((id, i) => [String(id), i]));
  const sorted = entries.slice().sort((a, b) => {
    const da = a.st.done, db = b.st.done;
    if(da !== db) return da ? -1 : 1;
    if(da){
      const fa = a.st.finMs == null ? Infinity : a.st.finMs;
      const fb = b.st.finMs == null ? Infinity : b.st.finMs;
      if(fa !== fb) return fa - fb;
    } else {
      const xa = a.st.failed, xb = b.st.failed;
      if(xa !== xb) return xa ? 1 : -1;
      if(a.st.prog !== b.st.prog) return b.st.prog - a.st.prog;
      if(a.st.timeMs !== b.st.timeMs) return a.st.timeMs - b.st.timeMs;
    }
    const oa = orderIdx.has(String(a.p.id)) ? orderIdx.get(String(a.p.id)) : 999;
    const ob = orderIdx.has(String(b.p.id)) ? orderIdx.get(String(b.p.id)) : 999;
    return oa - ob || (Number(a.p.id) - Number(b.p.id));
  });
  const placeById = new Map();
  sorted.forEach((e, i) => {
    placeById.set(String(e.p.id), e.officialPlace > 0 ? e.officialPlace : i + 1);
  });
  const hasAnyData = entries.some((e) => e.hasRec);
  const allTerminal = entries.length > 0 && entries.every((e) => e.st.done || e.st.failed);
  const running = hasAnyData && !atEnd && !allTerminal;
  const phase = running ? 'running' : ((hasAnyData || atEnd) ? 'done' : 'countdown');
  const pilots = entries.map((e) => {
    const p = e.p;
    const pose = sampleAt(p.samples, timeMs, 2500);
    const prev = timeMs > 80 ? sampleAt(p.samples, timeMs - 80, 2500) : null;
    const ex = pose ? sampleExtrasAt(p.samples, timeMs, 2500) : null;
    let vx = 0, vy = 0, vz = 0, speed = 0;
    if(ex && (Math.abs(ex.vx) + Math.abs(ex.vy) + Math.abs(ex.vz)) > 0.01){
      vx = ex.vx; vy = ex.vy; vz = ex.vz;
      speed = Math.hypot(vx, vy, vz);
    } else if(pose && prev){
      vx = (pose.x - prev.x) / 0.08;
      vy = (pose.y - prev.y) / 0.08;
      vz = (pose.z - prev.z) / 0.08;
      speed = Math.hypot(vx, vy, vz);
    }
    let nearGate = false;
    if(pose && levelGates && levelGates[e.st.prog] && Array.isArray(levelGates[e.st.prog].pos)){
      const gp = levelGates[e.st.prog].pos;
      const gd = Math.hypot(pose.x - gp[0], pose.y - gp[1], pose.z - gp[2]);
      nearGate = gd < 14 && speed > 5;
    }
    return {
      id: String(p.id),
      name: p.name || 'Гонщик',
      place: placeById.get(String(p.id)) || 0,
      prog: e.st.prog,
      done: e.st.done,
      failed: e.st.failed,
      disconnected: !pose,
      fin: e.st.finMs != null ? e.st.finMs / 1000 : null,
      time: (e.st.timeMs || 0) / 1000,
      x: pose ? pose.x : null,
      y: pose ? pose.y : null,
      z: pose ? pose.z : null,
      speed, vx, vy, vz,
      alt: pose ? Math.max(0, pose.y - GROUND_REST - groundHeightAt(pose.x, pose.z)) : 0,
      staleMs: 0,
      nearGate,
      gt: gateTimesAt(p.gt, timeMs),
      linkLoss: Number(p.linkLoss) || 0,
      linkJitter: Number(p.linkJitter) || 0,
      camTilt: Number(p.camTilt) || 0,
      sticks: pose ? sampleSticksAt(p.samples, timeMs, 2500, 12) : null,
    };
  });
  return {
    running,
    phase,
    totalGates: Math.max(1, levelGates ? levelGates.length : 1),
    clockMs: Math.max(0, timeMs),
    dataRev: replayDataRev(replayState.pilots, timeMs, atEnd),
    pilots,
  };
}
function replayDirectorCachedSnapshot(timeMs){
  let cache = replayState.directorCache;
  if(!cache){ cache = replayState.directorCache = new Map(); }
  const key = Math.round(Number(timeMs) || 0);
  if(cache.has(key)) return cache.get(key);
  const snap = replayDirectorSnapshot(key);
  if(cache.size > 8000) cache.clear();
  cache.set(key, snap);
  return snap;
}
function replayTrackDirectorLog(shot, t){
  if(!shot) return;
  const key = String(shot.key || '') + '|' + String(shot.reason || '');
  if(key === replayState.directorShotKey) return;
  const log = replayState.directorLog || (replayState.directorLog = []);
  const prev = log[log.length - 1];
  if(prev) prev.tOut = Math.max(prev.tIn, Math.round(t));
  log.push({
    key, tIn: Math.round(t), tOut: Math.round(t),
    kind: String(shot.kind || ''), reason: String(shot.reason || ''),
    label: String(shot.label || ''), manual: false,
  });
  if(log.length > 600) log.splice(0, log.length - 600);
  replayState.directorShotKey = key;
}
function replayDirectorTick(timeMs){
  if(!replayState.hasTimeline) return null;
  const studio = replayDirectorEnsureStudio();
  const t = Math.max(0, Number(timeMs) || 0);
  if(replayState.directorLastMs == null || t < replayState.directorLastMs - 1
     || t - replayState.directorLastMs > 1500){
    studioReset(studio);
    studioSetEnabled(studio, true, 0);
    studioSetCfg(studio, specTune);
    replayState.directorResult = null;
    replayState.cutKey = '';
    replayState.directorLog = [];
    replayState.directorShotKey = '';
    const warmStart = Math.max(0, t - 3000);
    for(let wt = warmStart; wt < t; wt += 100){
      replayState.directorResult = studioStep(studio, replayDirectorCachedSnapshot(wt), wt);
    }
    replayState.directorLastMs = t;
    replayState.directorResult = studioStep(studio, replayDirectorCachedSnapshot(t), t);
    replayTrackDirectorLog(replayState.directorResult && replayState.directorResult.shot, t);
    return replayState.directorResult;
  }
  if(t > replayState.directorLastMs + 0.5 || !replayState.directorResult){
    replayState.directorLastMs = t;
    replayState.directorResult = studioStep(studio, replayDirectorCachedSnapshot(t), t);
    replayTrackDirectorLog(replayState.directorResult && replayState.directorResult.shot, t);
  }
  return replayState.directorResult;
}
function replayDirectorEdlPayload(){
  const log = (replayState.directorLog || []).map((s) => Object.assign({}, s));
  return {
    v: 1,
    title: replayTitle(replayState.data),
    track: (replayState.data && replayState.data.track) || '',
    durationMs: replayState.durationMs,
    shots: log,
    events: (replayState.data && Array.isArray(replayState.data.events)) ? replayState.data.events : [],
  };
}
function replayExportEdl(kind){
  const payload = replayDirectorEdlPayload();
  const id = REPLAY_ID || 'replay';
  if(kind === 'csv'){
    const quote = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const rows = ['t_in_s;t_out_s;kind;reason;label'];
    for(const s of payload.shots){
      rows.push([(s.tIn / 1000).toFixed(2), (s.tOut / 1000).toFixed(2),
        quote(s.kind), quote(s.reason), quote(s.label)].join(';'));
    }
    specDownloadText('fly-replay-edl-' + id + '.csv', 'text/csv;charset=utf-8', '\uFEFF' + rows.join('\r\n'));
  } else {
    specDownloadText('fly-replay-edl-' + id + '.json', 'application/json', JSON.stringify(payload, null, 2));
  }
}
function replayDirectorCutKey(shot){
  if(!shot) return '';
  if(shot.kind === 'fpv' || shot.kind === 'finish' || shot.kind === 'chase'){
    return shot.kind + ':' + String(shot.pilotId || (shot.ids && shot.ids[0]) || '');
  }
  if(shot.kind === 'gate'){
    return 'gate:' + (Number(shot.gateIndex) || 0) + ':' + String(shot.pilotId || '')
      + ':' + String(shot.reason || '');
  }
  if(shot.kind === 'leaders') return 'leaders:' + ((shot.ids || []).join(','));
  if(shot.kind === 'battle') return 'battle:' + String(shot.key || ((shot.ids || []).join(',')));
  return 'overview:' + String(shot.reason || shot.key || 'overview');
}
function replayRenderDirectorShot(shot, dt){
  const W = innerWidth, H = innerHeight;
  const racers = replayRacers();
  const cutKey = replayDirectorCutKey(shot);
  if(cutKey !== replayState.cutKey){
    replayState.cutKey = cutKey;
    specCamOverview.userData.init = false;
    specCamChase.userData.init = false;
  }
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, W, H);
  const pilotId = String(shot.pilotId || (shot.ids && shot.ids[0]) || '');
  const pilot = racers.find((x) => String(x.userId) === pilotId) || null;
  if(shot.kind === 'fpv' || shot.kind === 'finish'){
    if(pilot && specApplyCamera(specCamDirector, pilot)){
      specCamDirector.aspect = W / H;
      specCamDirector.updateProjectionMatrix();
      const was = pilot.obj ? pilot.obj.visible : true;
      if(pilot.obj) pilot.obj.visible = false;
      renderer.render(scene, specCamDirector);
      if(pilot.obj) pilot.obj.visible = was;
      return;
    }
  } else if(shot.kind === 'chase'){
    if(pilot){
      const cam = specChaseCamera(pilot, W / H, Math.min(0.05, Math.max(0.008, Number(dt) || 0.016)));
      if(cam){ renderer.render(scene, cam); return; }
    }
  } else if(shot.kind === 'gate'){
    if(shot.reason === 'photo-finish' && (shot.ids || []).length >= 2
      && specTune.splitScreen !== false && specFrameEma <= 0.028){
      const ids = shot.ids.map(String);
      const a = racers.find(p => p && p.obj && String(p.userId) === ids[0]);
      const b = racers.find(p => p && p.obj && String(p.userId) === ids[1]);
      if(a && b){ renderSplitPilots(a, b, dt); return; }
    }
    const cam = specGateCamera(shot.gateIndex, pilot, W / H);
    if(cam){
      renderer.render(scene, cam);
      renderStudioPip(shot, racers);
      return;
    }
  }
  let group = racers;
  let overviewOpts = { timeSec: replayState.timeMs / 1000 };
  if(shot.kind === 'leaders' || shot.kind === 'battle'){
    const ids = new Set(((shot.ids && shot.ids.length ? shot.ids : studioFocusIds(shot)) || []).map(String));
    const list = racers.filter((p) => p.obj && p.obj.visible && ids.has(String(p.userId)));
    if(list.length) group = list;
  } else if(shot.kind === 'podium'){
    const ids = new Set((shot.ids || []).map(String));
    const list = racers.filter((p) => p.obj && p.obj.visible && ids.has(String(p.userId)));
    if(list.length) group = list;
    overviewOpts = Object.assign(overviewOpts, { fov: 45, heightMin: 2.2, distMul: 1.9 });
  } else if(shot.kind === 'grid'){
    overviewOpts = Object.assign(overviewOpts, { fov: 62, heightMin: 1.5 });
  }
  const cam = specOverviewCamera(group.length ? group : racers, W / H, dt, overviewOpts);
  cam.aspect = W / H;
  cam.updateProjectionMatrix();
  renderer.render(scene, cam);
  if(shot.kind === 'battle' || shot.kind === 'gate') renderStudioPip(shot, racers);
}
function replayDirectorHudSync(res){
  const el = document.getElementById('rpDirStatus');
  const pipEl = document.getElementById('rpPipLabel');
  if(!el) return;
  if(replayState.view !== 'director' || !res || !res.shot){
    if(!el.hidden){ el.hidden = true; el.textContent = ''; }
    if(pipEl && !pipEl.hidden) pipEl.hidden = true;
    replayState.directorHudKey = '';
    return;
  }
  const shot = res.shot;
  const reason = studioReasonLabel(shot);
  const label = String(shot.label || '');
  const title = reason && label && !label.toUpperCase().startsWith(reason)
    ? reason + ' · ' + label : (label || reason);
  const events = (res.events || []).slice(-2).map((e) => e.text).filter(Boolean).join(' · ');
  const key = String(shot.key || '') + '|' + title + '|' + events + '|' + (res.manual ? 1 : 0);
  if(key !== replayState.directorHudKey){
    replayState.directorHudKey = key;
    el.textContent = '🎬 ' + (res.manual ? 'Ручной: ' : '') + (title || 'Режиссёр')
      + (events ? ' · ' + events : '');
    el.hidden = false;
  }
  /* BD-08: подпись PiP в повторе (сам #specHud в replay-mode скрыт). */
  if(pipEl){
    const pipPilot = (shot.kind === 'battle' || shot.kind === 'gate')
      ? specStudioPipPilot(shot, replayRacers()) : null;
    const showPip = !!(pipPilot && specStudioPipVisible(innerWidth, innerHeight));
    pipEl.hidden = !showPip;
    if(showPip){
      const span = pipEl.querySelector('span');
      const b = pipEl.querySelector('b');
      const pipTitle = shot.kind === 'gate'
        ? (shot.reason === 'photo-finish' ? 'FPV · ПРЕСЛЕДОВАТЕЛЬ' : 'FPV · ЛИДЕР')
        : 'FPV · ПРЕСЛЕДОВАТЕЛЬ';
      if(span && span.textContent !== pipTitle) span.textContent = pipTitle;
      const nm = pipPilot.name || 'Гонщик';
      if(b && b.textContent !== nm) b.textContent = nm;
    }
  }
}
/* Стики фокусного борта в режиссёрском повторе (и выбранного борта при
   ручном слежении): данные из сэмплов повтора (sampleSticksAt), для старых
   записей без стиков блок скрыт. */
function replayStickFocusPilots(res){
  const shot = res && res.shot;
  if(!shot) return [];
  const pick = (id) => replayState.pilots.find(p => String(p.id) === String(id)) || null;
  const ids = [];
  if(shot.kind === 'battle'){
    for(const id of studioFocusIds(shot)) ids.push(String(id));
  } else if(shot.kind === 'gate'){
    const list = (shot.ids && shot.ids.length ? shot.ids : studioFocusIds(shot)).map(String);
    if(shot.reason === 'photo-finish'){
      for(const id of list.slice(0, 2)) ids.push(id);
    } else {
      const id = list[0] || String(shot.pilotId || '');
      if(id) ids.push(id);
    }
  } else if(shot.kind === 'fpv' || shot.kind === 'finish' || shot.kind === 'chase'){
    const id = String(shot.pilotId || ((shot.ids && shot.ids[0]) || ''))
      || String(studioFocusIds(shot)[0] || '');
    if(id) ids.push(id);
  }
  const out = [];
  for(const id of ids){
    const p = pick(id);
    if(p && !out.some(x => x.id === p.id)) out.push(p);
  }
  return out;
}
function replayStickHudSync(res){
  const panel = document.getElementById('rpStickPanel');
  const titleEl = document.getElementById('rpStickTitle');
  const padsEl = document.getElementById('rpStickPads');
  if(!panel || !titleEl || !padsEl) return;
  let list = [];
  if(replayState.view === 'director' && replayState.hasTimeline){
    list = replayStickFocusPilots(res || replayState.directorResult);
  } else if(typeof replayState.view === 'number'){
    const p = replayState.pilots.find(x => x.id === replayState.view);
    if(p) list = [p];
  }
  list = list.filter(p => p && p.sticks);
  if(!list.length){
    if(!panel.hidden) panel.hidden = true;
    replayState.stickHudKey = '';
    return;
  }
  const key = list.map(p => p.id + ':' + (p.name || '')).join('|');
  if(key !== replayState.stickHudKey){
    replayState.stickHudKey = key;
    titleEl.textContent = 'СТИКИ · ' + list.map(p => p.name || 'Гонщик').join(' · ');
    padsEl.innerHTML = list.map(p =>
      '<div class="rp-stick-item" data-stick-replay="' + escapeHtml(String(p.id)) + '">' +
        '<div class="rp-stick-name">' + escapeHtml(p.name || 'Гонщик') + '</div>' +
        specStickPadsMarkup() +
      '</div>').join('');
  }
  panel.hidden = false;
  for(const p of list){
    const item = padsEl.querySelector('[data-stick-replay="' + p.id + '"]');
    if(item) specStickPadsApply(item, p.sticks);
  }
}
function replayFrame(dt){
  const W = innerWidth, H = innerHeight;
  if(!W || !H) return;
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, W, H);
  if(!replayState.ready || !replayState.data){
    renderer.render(scene, camera);
    return;
  }
  const stepDt = Math.min(0.25, Math.max(0, dt));
  specFrameEma = specFrameEma * 0.9 + Math.max(0.001, Math.min(0.25, Number(dt) || 0.016)) * 0.1;
  if(replayState.playing && !replayState.seeking && replayState.durationMs > 0){
    replayState.timeMs = Math.min(replayState.durationMs,
      replayState.timeMs + stepDt * 1000 * replayState.speed);
    if(replayState.timeMs >= replayState.durationMs){
      replayState.timeMs = replayState.durationMs;
      replayState.playing = false;
      replayUpdatePlayState();
    }
    replayUpdateClock();
  }
  /* Движущиеся препятствия и косметика трассы (RPL-02): тот же levelDyn,
     что и в игре, но время — записанное время повтора. Прессы/затворы/брёвна/
     пилы — детерминированные функции времени сцены, поэтому повтор совпадает
     с реальным заездом; фоновый транспорт догоняет по dt. */
  if(levelDyn && typeof levelDyn.update === 'function'){
    const playDt = replayState.playing && !replayState.seeking ? stepDt * replayState.speed : 0;
    levelDyn.update(playDt, replayState.timeMs / 1000);
  }
  replayApplyPoses(replayState.timeMs);
  const spinDt = replayState.playing && !replayState.seeking ? Math.min(0.1, stepDt) : 0;
  if(spinDt > 0){
    for(const p of replayState.pilots){
      if(!p.obj || !p.obj.visible) continue;
      const propSpeed = Math.max(0.1, Number(replayState.speed) || 1);
      for(const prop of p.props) prop.rotation.y += prop.userData.dir * 10 * propSpeed * spinDt;
    }
  }
  if(replayState.view === 'director' && replayState.hasTimeline){
    const res = replayDirectorTick(replayState.timeMs);
    replayDirectorHudSync(res);
    replayStickHudSync(res);
    const shot = res && res.shot;
    if(shot){ replayRenderDirectorShot(shot, stepDt); return; }
  } else if(replayState.view === 'director'){
    replayState.view = 'overview';
    replayUpdatePlayState();
  } else if(replayState.directorHudKey){
    replayDirectorHudSync(null);
    replayStickHudSync(null);
  }
  if(replayState.view !== 'director') replayStickHudSync(null);
  if(replayState.view === 'leaders'){
    const group = replayLeaderGroup(replayState.pilots);
    const visible = replayState.pilots.filter(p => p.obj && p.obj.visible);
    const cam = specOverviewCamera(group.length ? group : visible, W / H, stepDt);
    cam.aspect = W / H;
    cam.updateProjectionMatrix();
    renderer.render(scene, cam);
    return;
  }
  const selected = replayState.view === 'overview'
    ? null
    : replayState.pilots.find(p => p.id === replayState.view && p.obj && p.obj.visible);
  if(selected){
    replayFollowCamera(selected, stepDt);
    return;
  }
  const cam = specOverviewCamera(replayState.pilots, W / H, stepDt);
  cam.aspect = W / H;
  cam.updateProjectionMatrix();
  renderer.render(scene, cam);
}

async function replayBoot(){
  replayHudLoading();
  try{
    const apiMode = replayApiMode();
    const res = await fetch(replayGetUrl(apiMode, REPLAY_ID), {
      headers: { 'Accept': 'application/json' },
      credentials: 'include',
    });
    let data = null;
    try{ data = await res.json(); }catch(_){}
    if(res.status === 401) {
      replayHudError('Повторы на сайте доступны после входа через портал', true);
      return;
    }
    if(!res.ok || !data) throw new Error((data && data.error) || ('HTTP ' + res.status));
    if(!Array.isArray(data.pilots)) throw new Error('повреждённая запись');
    replayState.data = data;
    replayState.durationMs = replayDuration(data);
    replayState.timeMs = 0;
    replayState.speed = 1;
    replayState.hasTimeline = replayHasTimeline(data);
    /* Deep-link: ?replay=<id>&t=<ms>&director=1&shot=<key> — открыть момент
       (в мс от старта) и/или сразу режиссёрский вид. Неизвестный shot не
       ломает загрузку: достаточно включить режиссёра на этом времени. */
    const deepTargetRaw = Number(REPLAY_QS.get('t'));
    const deepTargetMs = Number.isFinite(deepTargetRaw) && deepTargetRaw > 0
      ? Math.round(deepTargetRaw) : 0;
    const deepShot = String(REPLAY_QS.get('shot') || '').trim();
    const deepDirector = REPLAY_QS.get('director') === '1' || !!deepShot;
    replayState.view = replayState.hasTimeline && deepDirector
      ? 'director' : 'overview';
    replayState.seeking = false;
    replayState.camInit = false;
    replayState.leadIds = [];
    replayState.ready = false;
    replayState.studio = null;
    replayState.directorLastMs = null;
    replayState.directorResult = null;
    replayState.directorHudKey = '';
    replayState.cutKey = '';
    replayState.directorLog = [];
    replayState.directorShotKey = '';
    replayState.directorCache = new Map();
    replayState.resultByPilot = new Map();
    for(const r of (Array.isArray(data.results) ? data.results : [])){
      if(!r) continue;
      if(Number(r.pilotId) > 0) replayState.resultByPilot.set('id:' + Number(r.pilotId), r);
      if(r.name) replayState.resultByPilot.set('name:' + String(r.name), r);
    }
    replayApplyLevel(data);
    replayBuildDrones(data);
    replayState.leaderOrder = replayLeaderOrder();
    replayRenderHud(data);
    replayApplyPoses(0);
    replayState.ready = true;
    replayState.playing = replayState.durationMs > 0;
    if(deepTargetMs > 0){
      /* Ссылка на момент: остаёмся на паузе в нужной точке, чтобы зритель
         мог осмотреться и нажать «Играть». */
      replayState.playing = false;
      replaySeekTo(Math.min(replayState.durationMs, deepTargetMs));
    }
    replayUpdatePlayState();
  }catch(err){
    replayHudError(err && err.message ? err.message : 'ошибка сети');
  }
}

/* Предупреждение о синхронизации повторов на сайт (лимит/нет места/офлайн). */
let replayWarningTimer = null;
function setReplayWarning(text, ms, code, persistent){
  const el = document.getElementById('replayWarning');
  if(!el) return;
  if(replayWarningTimer){ clearTimeout(replayWarningTimer); replayWarningTimer = null; }
  if(!text){
    el.hidden = true;
    el.textContent = '';
    el.dataset.code = '';
    el.dataset.persistent = '';
    return;
  }
  el.textContent = text;
  el.dataset.code = code || '';
  el.dataset.persistent = persistent ? '1' : '';
  el.hidden = false;
  if(ms > 0){
    replayWarningTimer = setTimeout(()=>{ el.hidden = true; replayWarningTimer = null; }, ms);
  }
}
function replaySizeText(bytes){
  const n = Number(bytes) || 0;
  if(n >= 1024 * 1024 * 1024) return (Math.round(n / (1024 * 1024 * 1024) * 10) / 10).toString().replace('.', ',') + ' ГБ';
  if(n >= 1024 * 1024) return Math.max(1, Math.round(n / (1024 * 1024))) + ' МБ';
  if(n >= 1024) return Math.max(1, Math.round(n / 1024)) + ' КБ';
  return n > 0 ? n + ' Б' : '500 МБ';
}
function syncReplaySiteWarning(site){
  if(!site || !site.configured) return;
  const el = document.getElementById('replayWarning');
  if(site.online && site.full){
    setReplayWarning('На сайте закончилось место для повторов (' + replaySizeText(site.limitBytes) + ') — новые заезды записываются только на локальном релее. Скачайте и удалите старые записи на сайте.', 0, 'replay_site_full', true);
  } else if(site.online && site.near){
    setReplayWarning('На сайте осталось мало места для повторов — скачайте и удалите старые записи, иначе новые перестанут туда попадать.', 0, 'replay_site_near', true);
  } else if(!site.online && site.lastCheckAt > 0){
    setReplayWarning('Сайт недоступен — повторы останутся на локальном релее и отправятся позже.', 0, 'replay_site_offline', true);
  } else if(el && el.dataset.persistent === '1'){
    setReplayWarning('', 0, '', false);
  }
}

/* Горячие клавиши повтора: пробел — пауза/пуск, стрелки — ±5 с. */
if(REPLAY_MODE){
  addEventListener('keydown', (e) => {
    const tag = e.target && e.target.tagName;
    if(tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if(e.code === 'Space'){ e.preventDefault(); replayTogglePlay(); }
    else if(e.code === 'ArrowLeft'){ e.preventDefault(); replaySeekBy(-5000); }
    else if(e.code === 'ArrowRight'){ e.preventDefault(); replaySeekBy(5000); }
    else if(e.code === 'KeyT' && !e.repeat){ e.preventDefault(); replaySetView('director'); }
  });
  addEventListener('pointerup', () => {
    if(replayState.seeking){
      replayState.seeking = false;
    }
  });
}

appInputReady = true;
if(REPLAY_MODE){
  loadLevel(0);
  replayBoot();
  animate();
} else {
  loadLevel(bootLevelSelection());
  maybeReportLevelValidation();
  animate();
  /* Стартовый экран при загрузке. */
  if(NET_AUTO_COMP){
    hideStart();
    if(NET_STATION){
      document.body.classList.add('comp-station');
      compStationNotice('Подключение к соревнованию…', false);
    } else {
      document.body.classList.add('comp-admin');
      compAdminBoot();
    }
    relayConnect();
  } else {
    showStart(1);
    /* Переход с сайта в парную гонку на релее: сразу открываем сетевое окно
       и подключаемся к релею, чтобы ученику не нужно было искать меню. */
    if(NET_AUTO_PAIR || NET_AUTO_DIRECTOR){
      hideStart();
      openNetModal();
    }
    /* Прямой вход в мастер соревнования с сайта (кнопка пульта NetcDrone):
       открываем сетевую панель и мастер, не подключаясь к LAN-релею из HTTPS
       (браузер блокирует ws:// из https-страницы). */
    if(NET_QS.has('compsetup') && !NET_RELAY){
      setTimeout(()=>{ openNetModal(); openCompSetup(); }, 0);
    }
  }
}

/* ============================================================
   Resize
   ============================================================ */
addEventListener('resize', ()=>{
  camera.aspect = innerWidth/innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

/* Подсказка в консоли */
console.log('%cСимулятор БПЛА: обучающие уровни. N — далее, R — заново, 1…9/0 — выбор уровня, C — камера. Подключите USB-пульт (BetaFPV) и настройте оси в кнопке «Настройка пульта».', 'color:#39d353');

/* ============================================================
   Сворачиваемые окна (пульт / модель / сеть / старт-экран / оверлей).
   Каждое окно получает заголовок с кнопкой свернуть/развернуть; тело
   складывается, остаётся только заголовок.
   ============================================================ */
function makeCollapsible(modalEl){
  const card = modalEl.querySelector('.gp-card, .st-card, .card');
  if(!card || !card.firstElementChild || card.querySelector('.win-head')) return;
  const title = card.firstElementChild;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'win-toggle';
  btn.title = 'Свернуть окно';
  btn.setAttribute('aria-label', 'Свернуть окно');
  btn.textContent = 'Свернуть ▾';
  const head = document.createElement('div');
  head.className = 'win-head';
  head.appendChild(title);
  head.appendChild(btn);
  const body = document.createElement('div');
  body.className = 'win-body';
  while(card.firstChild) body.appendChild(card.firstChild);
  card.appendChild(head);
  card.appendChild(body);
  btn.addEventListener('click', e=>{
    e.stopPropagation();
    const min = card.classList.toggle('min');
    btn.textContent = min ? 'Развернуть ▸' : 'Свернуть ▾';
    btn.title = min ? 'Развернуть окно' : 'Свернуть окно';
    btn.setAttribute('aria-label', btn.title);
    card.dataset.min = min ? '1' : '';
  });
  if(card.dataset.min === '1'){
    card.classList.add('min');
    btn.textContent = 'Развернуть ▸';
    btn.title = 'Развернуть окно';
  }
}
function expandWindow(modalEl){
  const card = modalEl.querySelector('.gp-card, .st-card, .card');
  if(!card) return;
  card.classList.remove('min');
  if(card.dataset) card.dataset.min = '';
  const btn = card.querySelector('.win-toggle');
  if(btn){ btn.textContent = 'Свернуть ▾'; btn.title = 'Свернуть окно'; }
}

/* --- сворачивание панелей поверх полёта (телеметрия / строка уровня / легенда) ---
   Заголовок панели оборачивается в шапку с кнопкой; содержимое после заголовка
   складывается в .panel-body и при .collapsed скрывается. */
function makePanelCollapsible(panelEl, headerEl){
  if(!panelEl || !headerEl || panelEl.querySelector('.panel-toggle')) return;
  const body = document.createElement('div');
  body.className = 'panel-body';
  let n = headerEl.nextSibling;
  while(n){ const next = n.nextSibling; body.appendChild(n); n = next; }
  panelEl.appendChild(body);
  const head = document.createElement('div');
  head.className = 'panel-head';
  panelEl.insertBefore(head, headerEl);
  head.appendChild(headerEl);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'panel-toggle';
  btn.title = 'Свернуть панель';
  btn.setAttribute('aria-label', 'Свернуть панель');
  btn.textContent = '▾';
  head.appendChild(btn);
  btn.addEventListener('click', e=>{
    e.stopPropagation();
    const col = panelEl.classList.toggle('collapsed');
    btn.textContent = col ? '▸' : '▾';
    btn.title = col ? 'Развернуть панель' : 'Свернуть панель';
    btn.setAttribute('aria-label', btn.title);
  });
}
makePanelCollapsible(document.getElementById('hud'),      document.querySelector('#hud .ttl'));
makePanelCollapsible(document.getElementById('levelbar'), document.getElementById('lvName'));

/* --- панели без своего заголовка: добавляем шапку с названием и кнопкой ---
   (правый блок с кнопкой «УРОВНИ» и нижняя панель подсказок).
   startCollapsed — свернуть панель сразу (по умолчанию). */
function makeHeaderPanel(panelEl, titleText, startCollapsed){
  if(!panelEl || panelEl.querySelector(':scope > .panel-head')) return;
  const body = document.createElement('div');
  body.className = 'panel-body';
  while(panelEl.firstChild) body.appendChild(panelEl.firstChild);
  const head = document.createElement('div');
  head.className = 'panel-head';
  const t = document.createElement('span');
  t.className = 'panel-title';
  t.textContent = titleText;
  head.appendChild(t);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'panel-toggle';
  btn.title = 'Свернуть панель';
  btn.setAttribute('aria-label', 'Свернуть панель');
  btn.textContent = '▾';
  head.appendChild(btn);
  panelEl.appendChild(head);
  panelEl.appendChild(body);
  btn.addEventListener('click', e=>{
    e.stopPropagation();
    const col = panelEl.classList.toggle('collapsed');
    btn.textContent = col ? '▸' : '▾';
    btn.title = col ? 'Развернуть панель' : 'Свернуть панель';
    btn.setAttribute('aria-label', btn.title);
  });
  if(startCollapsed){
    panelEl.classList.add('collapsed');
    btn.textContent = '▸';
    btn.title = 'Развернуть панель';
    btn.setAttribute('aria-label', btn.title);
  }
}
makeHeaderPanel(document.getElementById('legend'), 'УПРАВЛЕНИЕ', !isMobile);
makeHeaderPanel(document.getElementById('help'),   'ПОДСКАЗКИ', true);

/* ============================================================
   Полный экран (кнопка ⛶) и адаптивное качество на слабых устройствах
   ============================================================ */
/* Максимально полноэкранный режим: Fullscreen API с флагом navigationUI:'hide'
   (в вебкит-префиксе параметров нет), на мобильных — ещё и wakeLock (экран
   не гаснет) + блокировка ориентации. iOS Safari (iPhone) не даёт переводить
   элементы в fullscreen — там остаётся standalone PWA-режим. */
function isFsActive(){
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}
function fullscreenEl(){
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}
async function enterMaxFullscreen(){
  const el = document.documentElement;
  if(el.requestFullscreen) await el.requestFullscreen({ navigationUI:'hide' });
  else if(el.webkitRequestFullscreen) await el.webkitRequestFullscreen();
}
function exitMaxFullscreen(){
  const fs = fullscreenEl();
  if(!fs) return;
  if(document.exitFullscreen) document.exitFullscreen();
  else if(document.webkitExitFullscreen) document.webkitExitFullscreen();
}
function toggleFullscreen(){
  if(isFsActive()) exitMaxFullscreen();
  else enterMaxFullscreen().catch(()=>{});
}

const fsBtn = document.getElementById('fsBtn');
if(fsBtn) fsBtn.addEventListener('click', e=>{
  e.stopPropagation();
  toggleFullscreen();
  updateFsBtn();
});
function updateFsBtn(){
  if(!fsBtn) return;
  fsBtn.textContent = isFsActive() ? '⛶ СВЕРНУТЬ ФС' : '⛶ ПОЛНЫЙ ЭКРАН';
}
document.addEventListener('fullscreenchange', updateFsBtn);
document.addEventListener('webkitfullscreenchange', updateFsBtn);

/* на мобильных: включаем максимально полноэкранный режим ОДИН раз по первому
   жесту пользователя (требование браузеров) — без повторных запросов, чтобы
   не спровоцировать цикл fullscreen/orientation. Экран держим включённым. */
if(isMobile){
  let fsAutoTried = false;
  async function tryAutoMaxFs(){
    if(fsAutoTried) return;
    fsAutoTried = true;
    try{
      if(navigator.wakeLock) await navigator.wakeLock.request('screen');
    }catch(_){}
    if(isFsActive()) return;
    try{
      const el = document.documentElement;
      if(el.requestFullscreen) await el.requestFullscreen({ navigationUI:'hide' });
      else if(el.webkitRequestFullscreen) await el.webkitRequestFullscreen();
      /* блокировка ориентации (где поддерживается) — один раз */
      if(screen.orientation && screen.orientation.lock){
        try{ await screen.orientation.lock('landscape'); }catch(_){}
      }
    }catch(_){}
  }
  addEventListener('pointerdown', tryAutoMaxFs, { passive:true, once:true });
  addEventListener('touchend',    tryAutoMaxFs, { passive:true, once:true });
}

/* Адаптивное разрешение: если средний кадр тяжелее 34 мс — снижаем scale */
setInterval(()=>{
  if(qFrames < 20) return;
  const avg = qTime / qFrames;
  if(avg > 0.034 && renderScale > 0.8){
    renderScale = Math.max(0.75, renderScale - 0.25);
    renderer.setPixelRatio(Math.min(devicePixelRatio, renderScale));
    renderer.setSize(innerWidth, innerHeight);
  }
  qFrames = 0; qTime = 0;
}, 3000);
