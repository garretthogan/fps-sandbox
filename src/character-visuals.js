import * as THREE from 'three';

/** Vertical distance from feet to group origin; group.y = feetY + FEET_TO_GROUP_OFFSET. Match player collision height (1 - 0.35). */
export const FEET_TO_GROUP_OFFSET = 0.65;

/**
 * Shared character visuals: capsule (body) + sphere (head).
 * Used for local player, remote players, and NPCs. Only colors differ; same function creates both.
 * Caller positions the group at feet + FEET_TO_GROUP_OFFSET so visual feet align with collision/floor.
 *
 * @param {Object} options
 * @param {number} options.capsuleColor - Hex color for body
 * @param {number} options.headColor - Hex color for head
 * @param {number} [options.capsuleRadius=0.15]
 * @param {number} [options.capsuleLength=0.5]
 * @param {number} [options.headRadius=0.13]
 * @param {[number,number]} [options.headSegments=[32, 16]]
 * @param {number} [options.headOffsetY=0.22]
 * @returns {{ group: THREE.Group, capsuleMesh: THREE.Mesh, headMesh: THREE.Mesh }}
 */
export function createCharacterVisuals(options) {
  const {
    capsuleColor,
    headColor,
    capsuleRadius = 0.15,
    capsuleLength = 0.5,
    headRadius = 0.13,
    headSegments = [32, 16],
    headOffsetY = 0.22,
  } = options;

  const group = new THREE.Group();

  const capGeom = new THREE.CapsuleGeometry(capsuleRadius, capsuleLength, 4, 8);
  const capMat = new THREE.MeshLambertMaterial({ color: capsuleColor });
  const capsuleMesh = new THREE.Mesh(capGeom, capMat);
  const capsuleHalfHeight = capsuleRadius + capsuleLength / 2;
  capsuleMesh.position.set(0, -FEET_TO_GROUP_OFFSET + capsuleHalfHeight, 0);
  capsuleMesh.castShadow = true;
  group.add(capsuleMesh);

  const headGeom = new THREE.SphereGeometry(headRadius, headSegments[0], headSegments[1]);
  const headMat = new THREE.MeshLambertMaterial({ color: headColor });
  const headMesh = new THREE.Mesh(headGeom, headMat);
  headMesh.position.set(0, headOffsetY, 0);
  headMesh.castShadow = true;
  group.add(headMesh);

  return { group, capsuleMesh, headMesh };
}
