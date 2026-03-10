import './style.css';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Octree } from 'three/addons/math/Octree.js';
import { Capsule } from 'three/addons/math/Capsule.js';
import { createWorldManagerClient } from './world-manager-client.js';
import { createCharacterVisuals, FEET_TO_GROUP_OFFSET } from './character-visuals.js';

// Single rule for player and NPC: group.worldY = collider_bottom + FEET_TO_GROUP_OFFSET.
// Visual feet are at group.localY = -FEET_TO_GROUP_OFFSET, so world feet = collider bottom.
// NPC: group is set at spawn (group.y = floorY + FEET_TO_GROUP_OFFSET); collider is derived from group each frame.
// Player: collider is updated by physics; group is derived from collider each frame. Same offset, opposite dependency.

const GRAVITY = 30;
const STEPS_PER_FRAME = 5;
const WS_URL = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('ws')
  ? new URLSearchParams(window.location.search).get('ws')
  : 'ws://localhost:3000';

const container = document.getElementById('container');
const connectionEl = document.getElementById('connection-status');

// Scene
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x88ccee);
scene.fog = new THREE.Fog(0x88ccee, 0, 50);

const camera = new THREE.PerspectiveCamera(90, window.innerWidth / window.innerHeight, 0.1, 1000);
camera.rotation.order = 'YXZ';

const fillLight = new THREE.HemisphereLight(0x8dc1de, 0x00668d, 1.5);
fillLight.position.set(2, 1, 1);
scene.add(fillLight);

const dirLight = new THREE.DirectionalLight(0xffffff, 2.5);
dirLight.position.set(-5, 25, -1);
dirLight.castShadow = true;
dirLight.shadow.camera.near = 0.01;
dirLight.shadow.camera.far = 500;
dirLight.shadow.camera.right = 30;
dirLight.shadow.camera.left = -30;
dirLight.shadow.camera.top = 30;
dirLight.shadow.camera.bottom = -30;
dirLight.shadow.mapSize.width = 1024;
dirLight.shadow.mapSize.height = 1024;
dirLight.shadow.radius = 4;
dirLight.shadow.bias = -0.00006;
scene.add(dirLight);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.VSMShadowMap;
container.appendChild(renderer.domElement);

// Collision: capsule dimensions match Three.js FPS example (games_fps); camera is at .end + EYE_HEIGHT_OFFSET
/** Vertical offset applied to camera from collider top (positive = higher view, negative = lower). */
const EYE_HEIGHT_OFFSET = -0.1;
const worldOctree = new Octree();
const playerCollider = new Capsule(
  new THREE.Vector3(0, 0.35, 0),
  new THREE.Vector3(0, 1, 0),
  0.35
);
const playerVelocity = new THREE.Vector3();
const playerDirection = new THREE.Vector3();
let playerOnFloor = false;
const keyStates = {};
const vector1 = new THREE.Vector3();
const vector2 = new THREE.Vector3();
const vector3 = new THREE.Vector3();
const cameraQuaternion = new THREE.Quaternion();
// Reused for capsule-capsule (character) collision
const charV1 = new THREE.Vector3();
const charV2 = new THREE.Vector3();
const charV3 = new THREE.Vector3();
const otherCapsule = new Capsule(
  new THREE.Vector3(),
  new THREE.Vector3(),
  0.35
);

// Player: same structure as NPC — group is source of truth (group.y = collider center y - 0.025)
const {
  group: localPlayerGroup,
  capsuleMesh: localCapsuleMesh,
  headMesh: localHeadMesh,
} = createCharacterVisuals({
  capsuleColor: 0x88aa44,
  headColor: 0xffcc99,
});
// Hide local player body/head so we don't see them when looking down (first-person)
localCapsuleMesh.visible = false;
localHeadMesh.visible = false;
scene.add(localPlayerGroup);

// Masks: load list from /masks/manifest.json (array of filenames)
let maskTemplates = [];
const MASK_SCALE = 0.12;
const MASK_FRONT_Z = 0.13;

// Remote players: id -> { group, capsuleMesh, headMesh }
const remotePlayers = new Map();

// NPCs: same look as player but red capsule; spawn ray/capsule reused for player spawn and manual NPC spawn
const spawnRay = new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, -1, 0));
const spawnCapsule = new Capsule(
  new THREE.Vector3(0, 0.35, 0),
  new THREE.Vector3(0, 1, 0),
  0.35
);
const spawnNormal = new THREE.Vector3();
const npcs = []; // { group, capsuleMesh, headMesh }

// Replicated NPCs we own: npcId -> { entry, transform }. Transform is same format as player (group pos + quaternion).
const replicatedNpcs = new Map();
let pendingSpawnedNpc = null; // { entry, transform } until REGISTER_NPC_OK

let levelLoaded = false;
let lastTime = 0;

// Clone mesh hierarchy with own geometry/material so disposing one mask doesn't break templates
function cloneMaskInstance(template) {
  const clone = template.clone(true);
  clone.traverse((node) => {
    if (!node.isMesh || !node.geometry) return;
    node.geometry = node.geometry.clone();
    if (node.material) {
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const cloned = mats.map((m) => {
        const c = m.clone();
        if (c.map) c.map = c.map.clone();
        return c;
      });
      node.material = cloned.length === 1 ? cloned[0] : cloned;
    }
  });
  return clone;
}

// Assign a mask to a head; use playerId so each client id gets a consistent mask (new id on reconnect = new mask)
function attachMaskToHead(headMesh, playerId) {
  if (maskTemplates.length === 0) return;
  const index = typeof playerId === 'number' ? Math.abs(playerId) % maskTemplates.length : Math.floor(Math.random() * maskTemplates.length);
  const template = maskTemplates[index];
  const mask = cloneMaskInstance(template);
  mask.position.set(0, 0, -MASK_FRONT_Z);
  mask.scale.setScalar(MASK_SCALE);
  mask.rotation.y = Math.PI;
  headMesh.add(mask);
}

function disposeHeadWithMask(headMesh) {
  headMesh.traverse((child) => {
    if (child.isMesh && child !== headMesh) {
      child.geometry?.dispose();
      if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
      else child.material?.dispose();
    }
  });
  headMesh.geometry?.dispose();
  headMesh.material?.dispose();
}

function setConnectionStatus(text, className = '') {
  connectionEl.textContent = text;
  connectionEl.className = className;
}

// World-manager client (reassignable for reconnect)
let wm = null;
let connectionGeneration = 0;

function connectWorldManager() {
  connectionGeneration += 1;
  const gen = connectionGeneration;

  if (wm) {
    wm.stopSending();
    wm.ws.close();
    wm = null;
  }

  // Clear remote players from scene and map so they disappear immediately
  remotePlayers.forEach((entry) => {
    scene.remove(entry.group);
    entry.capsuleMesh.geometry.dispose();
    entry.capsuleMesh.material.dispose();
    disposeHeadWithMask(entry.headMesh);
  });
  remotePlayers.clear();

  // Clear replicated NPCs (we lose ownership on reconnect)
  replicatedNpcs.forEach(({ entry }) => {
    scene.remove(entry.group);
    entry.capsuleMesh.geometry.dispose();
    entry.capsuleMesh.material.dispose();
    disposeHeadWithMask(entry.headMesh);
  });
  replicatedNpcs.clear();
  if (pendingSpawnedNpc) {
    scene.remove(pendingSpawnedNpc.entry.group);
    pendingSpawnedNpc.entry.capsuleMesh.geometry.dispose();
    pendingSpawnedNpc.entry.capsuleMesh.material.dispose();
    disposeHeadWithMask(pendingSpawnedNpc.entry.headMesh);
    pendingSpawnedNpc = null;
  }
  npcs.length = 0;

  wm = createWorldManagerClient(WS_URL, {
    onRegister(id) {
      if (gen !== connectionGeneration) return;
      setConnectionStatus(`Connected (id ${id})`, 'connected');
      wm.startSendingAt60Hz(getCurrentTransform, getNpcTransforms);
    },
    onRegisterNpc(npcId) {
      if (gen !== connectionGeneration) return;
      if (!pendingSpawnedNpc) return;
      const { entry, transform } = pendingSpawnedNpc;
      replicatedNpcs.set(npcId, { entry, transform });
      npcs.push(entry);
      pendingSpawnedNpc = null;
    },
    onSnapshots(snapshots) {
      if (gen !== connectionGeneration) return;
      const myId = wm.myId;
      const seen = new Set();
      for (const { id, transform, isNpc } of snapshots) {
        if (id === myId) continue;
        if (replicatedNpcs.has(id)) continue;
        seen.add(id);
        let entry = remotePlayers.get(id);
      if (!entry) {
        const isNpcVisual = isNpc === true;
        entry = createCharacterVisuals({
          capsuleColor: isNpcVisual ? 0xcc4444 : 0x4488ff,
          headColor: isNpcVisual ? 0xcc9988 : 0x88aacc,
        });
        attachMaskToHead(entry.headMesh, id);
        scene.add(entry.group);
        remotePlayers.set(id, entry);
      }
        // Same as NPC: (px, py, pz) is group position (feet + FEET_TO_GROUP_OFFSET); set directly.
        entry.group.position.set(transform.px, transform.py, transform.pz);
        entry.capsuleMesh.quaternion.identity();
        entry.headMesh.quaternion.set(transform.qx, transform.qy, transform.qz, transform.qw);
      }
      for (const [id, entry] of remotePlayers) {
        if (!seen.has(id)) {
          scene.remove(entry.group);
          entry.capsuleMesh.geometry.dispose();
          entry.capsuleMesh.material.dispose();
          disposeHeadWithMask(entry.headMesh);
          remotePlayers.delete(id);
        }
      }
    },
    onClose(closedClient) {
      if (gen !== connectionGeneration) return;
      if (closedClient === wm) wm.stopSending();
      setConnectionStatus('Disconnected', 'disconnected');
    },
  });
  wm.ws.onopen = () => setConnectionStatus('Connecting…', '');
  wm.ws.onerror = () => setConnectionStatus('Error', 'disconnected');
}

connectWorldManager();

document.getElementById('reconnect-ws').addEventListener('click', () => {
  setConnectionStatus('Reconnecting…', '');
  connectWorldManager();
});

document.getElementById('spawn-npc').addEventListener('click', () => {
  if (!levelLoaded || !wm) return;
  if (pendingSpawnedNpc) return;
  const playerX = (playerCollider.start.x + playerCollider.end.x) * 0.5;
  const playerZ = (playerCollider.start.z + playerCollider.end.z) * 0.5;
  const forward = getForwardVector();
  const spawnOffset = 2;
  const px = playerX + forward.x * spawnOffset;
  const pz = playerZ + forward.z * spawnOffset;
  const floorY = findFloorAt(px, pz);
  if (floorY == null) return;
  const groupY = floorY + FEET_TO_GROUP_OFFSET;
  const entry = createNPCGroup(px, groupY, pz);
  camera.getWorldQuaternion(cameraQuaternion);
  entry.headMesh.quaternion.set(
    cameraQuaternion.x,
    cameraQuaternion.y,
    cameraQuaternion.z,
    cameraQuaternion.w
  );
  const transform = {
    px,
    py: groupY,
    pz,
    qx: cameraQuaternion.x,
    qy: cameraQuaternion.y,
    qz: cameraQuaternion.z,
    qw: cameraQuaternion.w,
  };
  pendingSpawnedNpc = { entry, transform };
  scene.add(entry.group);
  wm.sendRegisterNpc();
});

// Same as local player group position and NPC: (x, y, z) is group at feet + FEET_TO_GROUP_OFFSET so receivers can set group.position directly.
function getCurrentTransform() {
  camera.getWorldQuaternion(cameraQuaternion);
  const cx = (playerCollider.start.x + playerCollider.end.x) * 0.5;
  const cy = (playerCollider.start.y + playerCollider.end.y) * 0.5;
  const cz = (playerCollider.start.z + playerCollider.end.z) * 0.5;
  const COLLIDER_CENTER_OFFSET_IN_GROUP = 0.025;
  return {
    px: cx,
    py: cy - COLLIDER_CENTER_OFFSET_IN_GROUP,
    pz: cz,
    qx: cameraQuaternion.x,
    qy: cameraQuaternion.y,
    qz: cameraQuaternion.z,
    qw: cameraQuaternion.w,
  };
}

function getNpcTransforms() {
  return Array.from(replicatedNpcs.entries()).map(([npcId, { transform }]) => ({ npcId, transform }));
}

// Input
container.addEventListener('mousedown', () => container.requestPointerLock());
document.body.addEventListener('mousemove', (e) => {
  if (document.pointerLockElement === container) {
    camera.rotation.y -= e.movementX / 500;
    camera.rotation.x -= e.movementY / 500;
  }
});
document.addEventListener('keydown', (e) => { keyStates[e.code] = true; });
document.addEventListener('keyup', (e) => { keyStates[e.code] = false; });

function getForwardVector() {
  camera.getWorldDirection(playerDirection);
  playerDirection.y = 0;
  playerDirection.normalize();
  return playerDirection;
}

function getSideVector() {
  camera.getWorldDirection(playerDirection);
  playerDirection.y = 0;
  playerDirection.normalize();
  playerDirection.cross(camera.up);
  return playerDirection;
}

// Closest points on two segments; returns penetration (depth and normal from B to A) if capsules overlap
function capsuleCapsulePenetration(capsuleA, capsuleB) {
  const p0 = capsuleA.start;
  const p1 = capsuleA.end;
  const q0 = capsuleB.start;
  const q1 = capsuleB.end;
  charV1.subVectors(p1, p0);
  charV2.subVectors(q1, q0);
  charV3.subVectors(p0, q0);
  const a = charV1.dot(charV1);
  const b = charV1.dot(charV2);
  const c = charV2.dot(charV2);
  const d = charV1.dot(charV3);
  const e = charV2.dot(charV3);
  const denom = a * c - b * b;
  let s = denom !== 0 ? (b * e - c * d) / denom : 0;
  let t = denom !== 0 ? (a * e - b * d) / denom : 0;
  s = Math.max(0, Math.min(1, s));
  t = Math.max(0, Math.min(1, t));
  vector2.copy(p0).addScaledVector(charV1, s);
  vector3.copy(q0).addScaledVector(charV2, t);
  vector1.subVectors(vector2, vector3);
  const dist = vector1.length();
  const sumR = capsuleA.radius + capsuleB.radius;
  if (dist >= sumR || dist < 1e-10) return null;
  const depth = sumR - dist;
  vector1.normalize();
  return { depth, normal: vector1.clone() };
}

function playerCollisions() {
  const result = worldOctree.capsuleIntersect(playerCollider);
  playerOnFloor = false;
  if (result) {
    // allow slopes up to ~81° but ignore sheer vertical walls (matches FPS example)
    playerOnFloor = result.normal.y >= 0.15;
    if (!playerOnFloor) {
      playerVelocity.addScaledVector(result.normal, -result.normal.dot(playerVelocity));
    }
    if (result.depth >= 1e-10) {
      playerCollider.translate(result.normal.multiplyScalar(result.depth));
    }
  }

  // Character-vs-character: don't walk through NPCs or remote players
  const r = 0.35;
  for (const entry of npcs) {
    const pos = entry.group.position;
    otherCapsule.start.set(pos.x, pos.y - FEET_TO_GROUP_OFFSET + 0.35, pos.z);
    otherCapsule.end.set(pos.x, pos.y - FEET_TO_GROUP_OFFSET + 1, pos.z);
    otherCapsule.radius = r;
    const pen = capsuleCapsulePenetration(playerCollider, otherCapsule);
    if (pen) {
      playerVelocity.addScaledVector(pen.normal, -pen.normal.dot(playerVelocity));
      playerCollider.translate(pen.normal.multiplyScalar(pen.depth));
    }
  }
  for (const [, entry] of remotePlayers) {
    const pos = entry.group.position;
    // Same as NPC: group.y = feet + FEET_TO_GROUP_OFFSET → segment from (pos.y - 0.3) to (pos.y + 0.35)
    otherCapsule.start.set(pos.x, pos.y - FEET_TO_GROUP_OFFSET + 0.35, pos.z);
    otherCapsule.end.set(pos.x, pos.y - FEET_TO_GROUP_OFFSET + 1, pos.z);
    otherCapsule.radius = r;
    const pen = capsuleCapsulePenetration(playerCollider, otherCapsule);
    if (pen) {
      playerVelocity.addScaledVector(pen.normal, -pen.normal.dot(playerVelocity));
      playerCollider.translate(pen.normal.multiplyScalar(pen.depth));
    }
  }
}

// Apply key input to velocity (same as FPS example controls())
function applyControls(deltaTime) {
  const speedDelta = deltaTime * (playerOnFloor ? 25 : 8);
  if (keyStates['KeyW']) playerVelocity.add(getForwardVector().multiplyScalar(speedDelta));
  if (keyStates['KeyS']) playerVelocity.add(getForwardVector().multiplyScalar(-speedDelta));
  if (keyStates['KeyA']) playerVelocity.add(getSideVector().multiplyScalar(-speedDelta));
  if (keyStates['KeyD']) playerVelocity.add(getSideVector().multiplyScalar(speedDelta));
  if (playerOnFloor && keyStates['Space']) playerVelocity.y = 7.5;
}

function updatePlayer(deltaTime) {
  let damping = Math.exp(-4 * deltaTime) - 1;
  if (!playerOnFloor) {
    playerVelocity.y -= GRAVITY * deltaTime;
    damping *= 0.1;
  }
  playerVelocity.addScaledVector(playerVelocity, damping);

  const deltaPosition = playerVelocity.clone().multiplyScalar(deltaTime);
  playerCollider.translate(deltaPosition);
  playerCollisions();
  camera.position.copy(playerCollider.end);
  camera.position.y += EYE_HEIGHT_OFFSET;
}

function teleportPlayerIfOob() {
  if (camera.position.y <= -25) {
    playerCollider.start.set(0, 0.35, 0);
    playerCollider.end.set(0, 1, 0);
    playerCollider.radius = 0.35;
    camera.position.copy(playerCollider.end);
    camera.position.y += EYE_HEIGHT_OFFSET;
    camera.rotation.set(0, 0, 0);
  }
}

function onWindowResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
}
window.addEventListener('resize', onWindowResize);

function createNPCGroup(x, y, z) {
  const entry = createCharacterVisuals({
    capsuleColor: 0xcc4444,
    headColor: 0xcc9988,
  });
  entry.group.position.set(x, y, z);
  return entry;
}

function findFloorAt(x, z) {
  const rayY = Math.max(50, 100);
  spawnRay.origin.set(x, rayY, z);
  spawnRay.direction.set(0, -1, 0);
  const hit = worldOctree.rayIntersect(spawnRay);
  if (!hit || !hit.triangle) return null;
  const floorY = spawnRay.origin.y - hit.distance;
  if (hit.triangle.getNormal(spawnNormal).y < 0.15) return null;
  return floorY;
}

function spawnPlayerOnFloor() {
  const tries = [
    [0, 0],
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
    [2, 0],
    [0, 2],
  ];
  for (const [x, z] of tries) {
    const floorY = findFloorAt(x, z);
    if (floorY == null) continue;
    spawnCapsule.start.set(x, floorY + 0.35, z);
    spawnCapsule.end.set(x, floorY + 1, z);
    spawnCapsule.radius = 0.35;
    if (worldOctree.capsuleIntersect(spawnCapsule)) continue;
    playerCollider.start.set(x, floorY + 0.35, z);
    playerCollider.end.set(x, floorY + 1, z);
    playerCollider.radius = 0.35;
    camera.position.copy(playerCollider.end);
    camera.position.y += EYE_HEIGHT_OFFSET;
    return;
  }
}

// Load level then start loop
const loader = new GLTFLoader();
const baseUrl = import.meta.env.BASE_URL;
loader.load(baseUrl + 'collision-world.glb', (gltf) => {
  scene.add(gltf.scene);
  worldOctree.fromGraphNode(gltf.scene);
  gltf.scene.traverse((child) => {
    if (child.isMesh) {
      child.castShadow = true;
      child.receiveShadow = true;
      if (child.material?.map) child.material.map.anisotropy = 4;
    }
  });
  spawnPlayerOnFloor();
  levelLoaded = true;
  lastTime = performance.now();
}, undefined, (err) => {
  console.error('Failed to load collision-world.glb:', err);
  setConnectionStatus('Level load failed', 'disconnected');
});

// Replace all mask materials with lit MeshStandardMaterial; white base so texture (white/gold) shows
function makeMaskMaterialsLit(root) {
  root.traverse((child) => {
    if (!child.isMesh || !child.material) return;
    const src = child.material;
    const mats = Array.isArray(src) ? src : [src];
    child.material = mats.map((m) => {
      const lit = new THREE.MeshStandardMaterial({
        color: 0xffffff, // neutral so map colors (white + gold) aren't darkened
        map: m.map || null,
        transparent: m.transparent || false,
        opacity: m.opacity !== undefined ? m.opacity : 1,
        roughness: 0.5,
        metalness: 0.15, // slight metalness for gold
      });
      if (lit.map) lit.map.anisotropy = 4;
      return lit;
    });
    if (child.material.length === 1) child.material = child.material[0];
    child.castShadow = true;
    child.receiveShadow = true;
  });
}

// Load all masks from /masks/; assign random mask to each remote player when they appear
function processMaskScene(scene) {
  makeMaskMaterialsLit(scene);
  const box = new THREE.Box3().setFromObject(scene);
  const center = box.getCenter(new THREE.Vector3());
  center.y += 0.065;
  scene.position.sub(center);
  scene.rotation.set(0, 0, 0);
  return scene;
}

const maskLoader = new GLTFLoader();

fetch(baseUrl + 'masks/manifest.json')
  .then((r) => (r.ok ? r.json() : null))
  .catch(() => null)
  .then((list) => {
    const paths = Array.isArray(list) && list.length > 0
      ? list.map((name) => baseUrl + 'masks/' + String(name).replace(/^\/masks\//, '').replace(/^masks\//, ''))
      : [];
    return Promise.allSettled(
      paths.map((path) =>
        new Promise((resolve, reject) => {
          maskLoader.load(
            path,
            (gltf) => resolve(processMaskScene(gltf.scene)),
            undefined,
            (err) => reject(err?.message || err)
          );
        })
      )
    ).then((results) => ({ paths, results }));
  })
  .then(({ paths, results }) => {
    maskTemplates = results
      .filter((r) => r.status === 'fulfilled')
      .map((r) => r.value);
    results.forEach((r, i) => {
      if (r.status === 'rejected') console.warn('Mask failed:', paths[i], r.reason);
    });
    if (maskTemplates.length === 0) console.warn('No masks loaded from', baseUrl + 'masks/');
    else console.log('Loaded', maskTemplates.length, 'of', paths.length, 'mask(s) from /masks/');
    remotePlayers.forEach((entry, id) => attachMaskToHead(entry.headMesh, id));
  });

function animate(now) {
  requestAnimationFrame(animate);
  if (!levelLoaded) return;

  const deltaTime = Math.min(0.05, (now - lastTime) / 1000) / STEPS_PER_FRAME;
  lastTime = now;

  for (let i = 0; i < STEPS_PER_FRAME; i++) {
    applyControls(deltaTime);
    updatePlayer(deltaTime);
    teleportPlayerIfOob();
  }

  // Player: set group so visual feet = collider bottom (same as NPC).
  // Use collider center → group: NPC has collider center in group space at (0, 0.025, 0), so group.y = colliderCenterY - 0.025.
  const pStart = playerCollider.start;
  const pEnd = playerCollider.end;
  const pR = playerCollider.radius;
  const playerColliderCenterX = (pStart.x + pEnd.x) * 0.5;
  const playerColliderCenterY = (pStart.y + pEnd.y) * 0.5;
  const playerColliderCenterZ = (pStart.z + pEnd.z) * 0.5;
  const COLLIDER_CENTER_OFFSET_IN_GROUP = 0.025; // collider center = group.y + this
  localPlayerGroup.position.set(
    playerColliderCenterX,
    playerColliderCenterY - COLLIDER_CENTER_OFFSET_IN_GROUP,
    playerColliderCenterZ
  );

  localCapsuleMesh.quaternion.identity();
  camera.getWorldQuaternion(cameraQuaternion);
  localHeadMesh.quaternion.copy(cameraQuaternion);

  renderer.render(scene, camera);
}

requestAnimationFrame(animate);
