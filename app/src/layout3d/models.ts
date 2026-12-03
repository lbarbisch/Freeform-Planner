/** Loads footprint models (OBJ + optional MTL) and builds footprint objects for the 3D view. */
import * as THREE from 'three';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { modelHash, round, type FootprintDef, type ModelSource, type Quat, type Vec3 } from '../core';

const cache = new Map<string, Promise<THREE.Group>>();
/** bumped when model files change on disk, so views rebuild their objects */
let version = 0;

/** Identity of a model source, cheap to compare (embedded texts are hashed once per object). */
export function modelKey(source: ModelSource): string {
  switch (source.kind) {
    case 'file':
      return `file:${source.library ?? '?'}/${source.path}#${version}`;
    case 'embedded':
      return `embedded:${modelHash(source)}`;
    case 'model':
      return `model:${source.ref}`;
    case 'asset':
      return `asset:${source.path}`;
    case 'none':
      return 'none';
  }
}

/** URL of a model file of a loaded library (served by the desktop shell). */
export function modelUrl(library: string, path: string, ext: 'obj' | 'mtl'): string {
  // model file names may contain spaces, '+', '#' etc.
  return `lib://${library.toLowerCase()}/${`${path}.${ext}`.split('/').map(encodeURIComponent).join('/')}`;
}

/** Forgets cached model files (they changed on disk). */
export function invalidateModels(library: string, paths: string[]): void {
  version++;
  for (const p of paths) {
    for (const key of [...cache.keys()]) if (key.startsWith(`file:${library}/${p}#`)) cache.delete(key);
  }
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url);
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

/** Parses OBJ text with optional MTL text into a group. Exposed for the footprint editor. */
export function parseModel(obj: string, mtl: string | null): THREE.Group {
  const loader = new OBJLoader();
  if (mtl) {
    const materials = new MTLLoader().parse(mtl, '');
    materials.preload();
    loader.setMaterials(materials);
  }
  const group = loader.parse(obj);
  group.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (m instanceof THREE.MeshPhongMaterial) m.shininess = Math.min(m.shininess, 60);
        m.side = THREE.DoubleSide;
      }
    }
  });
  return group;
}

function placeholder(): THREE.Group {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshPhongMaterial({ color: 0x8888aa })));
  return g;
}

export function loadModel(source: ModelSource): Promise<THREE.Group> {
  const key = modelKey(source);
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      if (source.kind === 'embedded') return parseModel(source.obj, source.mtl);
      if (source.kind !== 'file' || !source.library) return placeholder();
      const [obj, mtl] = await Promise.all([fetchText(modelUrl(source.library, source.path, 'obj')), fetchText(modelUrl(source.library, source.path, 'mtl'))]);
      if (!obj) {
        console.warn(`[models] could not load ${source.path}.obj`);
        return placeholder();
      }
      return parseModel(obj, mtl);
    })();
    cache.set(key, p);
  }
  return p;
}

/** Deep clone with own materials so highlighting one instance does not affect others. */
export function cloneWithMaterials(template: THREE.Object3D): THREE.Object3D {
  const clone = template.clone(true);
  clone.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      o.material = Array.isArray(o.material) ? o.material.map((m) => m.clone()) : o.material.clone();
    }
  });
  return clone;
}

/** Applies the footprint's model transform to a model clone. */
/** Rotation as XYZ Euler angles in degrees, for editing in the properties panels. */
export function eulerDeg(q: Quat): Vec3 {
  const e = new THREE.Euler().setFromQuaternion(new THREE.Quaternion(...q), 'XYZ');
  const [x, y, z] = [e.x, e.y, e.z].map((r) => THREE.MathUtils.radToDeg(r)) as Vec3;
  // (x+180, 180-y, z+180) is the same rotation; show whichever has the smaller angles,
  // e.g. Y 180 instead of X -180, Z -180
  const wrap = (d: number) => {
    const w = ((d % 360) + 360) % 360;
    return w > 180 ? w - 360 : w;
  };
  const alt: Vec3 = [wrap(x + 180), wrap(180 - y), wrap(z + 180)];
  const size = (v: Vec3) => v.reduce((s, d) => s + Math.abs(d), 0);
  return (size(alt) + 1e-6 < size([x, y, z]) ? alt : [x, y, z]).map((d) => round(d, 2) + 0) as Vec3;
}

export function quatFromEulerDeg(deg: Vec3): Quat {
  const [x, y, z] = deg.map((d) => THREE.MathUtils.degToRad(d)) as Vec3;
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z, 'XYZ')).toArray() as Quat;
}

export function applyModelTransform(model: THREE.Object3D, fp: FootprintDef): void {
  model.quaternion.set(...fp.modelRotation);
  model.position.set(...fp.modelOffset);
  model.scale.setScalar(fp.modelScale);
}

export function setHighlight(object: THREE.Object3D, color: number | null): void {
  object.traverse((o) => {
    if (o instanceof THREE.Mesh && o.userData.pickable !== false) {
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if ('emissive' in m && m.emissive instanceof THREE.Color) m.emissive.setHex(color ?? 0x000000);
      }
    }
  });
}
