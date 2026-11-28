// GL plumbing on top of three.js: HDR render targets, fullscreen shader passes,
// a texture compositor and Canvas2D layers uploaded as textures.
import * as THREE from 'three';
import { GLSL_COMMON } from './glsl/common';
import { SCALE } from './scale';

export { SCALE };
/** Logical canvas: scenes lay out in these px at every output scale. */
export const W = 1920;
export const H = 1080;
/** Physical (output) size: the logical canvas times SCALE (`?scale=2` → 3840x2160). */
export const PW = W * SCALE;
export const PH = H * SCALE;

/**
 * Supersampling shared across motion-blur sub-frames. Shaders that supersample internally with the
 * 4 rotated-grid taps (`rgss(k)`) take only tap `ssTap` when it is >= 0: the engine cycles the taps
 * over a frame's sub-frames (always a multiple of 4 of them), which averages to the same image for a
 * quarter of the shading cost. -1 (preview, single-sample stills): take all four.
 * Usage: `uniforms: { ssTap: SS_TAP }` and `${SS_TAP_GLSL}` in the shader, then
 * `for (int k = ssK0(); k < ssK1(); k++) col += shade(px + rgss(k)); col *= ssWeight();`
 */
export const SS_TAP: THREE.IUniform<number> = { value: -1 };
/** GLSL: the ssTap uniform, and loop bounds and weight for the taps this sub-frame takes. */
export const SS_TAP_GLSL = /* glsl */ `
uniform int ssTap;
int ssK0() { return ssTap < 0 ? 0 : ssTap; }
int ssK1() { return ssTap < 0 ? 4 : ssTap + 1; }
float ssWeight() { return ssTap < 0 ? 0.25 : 1.0; }`;

const RT_SCALE = new WeakMap<THREE.WebGLRenderTarget, number>();
/** Physical px per logical px of a render target made by makeRT (1 for other targets; SCALE for the canvas). */
export function rtScale(rt: THREE.WebGLRenderTarget | null) { return rt ? RT_SCALE.get(rt) ?? 1 : SCALE; }

/**
 * HDR render target. `w`,`h` are LOGICAL px: the target is allocated at w*SCALE x h*SCALE
 * (pass `pxScale: 1` for data-sized targets whose resolution must not follow the output scale).
 */
export function makeRT(w = W, h = H, opts: Partial<THREE.RenderTargetOptions> & { pxScale?: number } = {}) {
  const { pxScale = SCALE, ...o } = opts;
  const rt = new THREE.WebGLRenderTarget(Math.max(1, Math.round(w * pxScale)), Math.max(1, Math.round(h * pxScale)), {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: true,
    ...o,
  });
  RT_SCALE.set(rt, pxScale);
  return rt;
}

const FS_VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

let fsGeom: THREE.BufferGeometry | null = null;
function fullscreenGeometry() {
  if (!fsGeom) {
    fsGeom = new THREE.BufferGeometry();
    fsGeom.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  }
  return fsGeom;
}

/**
 * A fullscreen fragment-shader pass. Write `frag` as the body of a GLSL ES 3.0 shader that
 * declares its own uniforms and `void main()` writing `fragColor`. `vUv` (0..1) is provided,
 * and GLSL_COMMON (noise, hashes, sdf, palette, hatch helpers) is prepended.
 */
export class FSPass {
  mat: THREE.RawShaderMaterial;
  mesh: THREE.Mesh;
  scene = new THREE.Scene();
  cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  constructor(frag: string, uniforms: Record<string, THREE.IUniform> = {}, opts: { blending?: THREE.Blending; transparent?: boolean } = {}) {
    this.mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: `precision highp float;\nin vec3 position;\n${FS_VERT}`,
      fragmentShader: `precision highp float;\nprecision highp int;\nin vec2 vUv;\nout vec4 fragColor;\n${GLSL_COMMON}\n${frag}`,
      uniforms,
      depthTest: false,
      depthWrite: false,
      blending: opts.blending ?? THREE.NoBlending,
      transparent: opts.transparent ?? false,
    });
    this.mesh = new THREE.Mesh(fullscreenGeometry(), this.mat);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
  }
  get u() { return this.mat.uniforms; }
  render(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget | null, clear = false) {
    renderer.setRenderTarget(target);
    if (clear) renderer.clear();
    renderer.render(this.scene, this.cam);
  }
}

export type BlendMode = 'normal' | 'add' | 'screen' | 'multiply' | 'max' | 'replace';

/** Draws a texture over a target with a blend mode, opacity, tint and optional UV transform. */
export class Compositor {
  private passes = new Map<BlendMode, FSPass>();
  private frag = /* glsl */ `
    uniform sampler2D tex; uniform float opacity; uniform vec3 tint; uniform vec4 uvXform; uniform bool premult;
    void main() {
      vec2 uv = (vUv - 0.5) * uvXform.xy + 0.5 + uvXform.zw;
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) discard;
      vec4 c = texture(tex, uv);
      c.rgb *= tint;
      if (premult) c.rgb *= c.a;
      fragColor = vec4(c.rgb, c.a) * opacity;
    }`;
  private get(mode: BlendMode) {
    let p = this.passes.get(mode);
    if (!p) {
      const u = { tex: { value: null }, opacity: { value: 1 }, tint: { value: new THREE.Vector3(1, 1, 1) }, uvXform: { value: new THREE.Vector4(1, 1, 0, 0) }, premult: { value: true } };
      p = new FSPass(this.frag, u, { blending: THREE.CustomBlending, transparent: true });
      const m = p.mat;
      m.blendEquation = THREE.AddEquation;
      if (mode === 'normal') { m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneMinusSrcAlphaFactor; m.blendSrcAlpha = THREE.OneFactor; m.blendDstAlpha = THREE.OneMinusSrcAlphaFactor; }
      if (mode === 'add') { m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneFactor; m.blendSrcAlpha = THREE.ZeroFactor; m.blendDstAlpha = THREE.OneFactor; }
      if (mode === 'screen') { m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneMinusSrcColorFactor; m.blendSrcAlpha = THREE.ZeroFactor; m.blendDstAlpha = THREE.OneFactor; }
      if (mode === 'multiply') { m.blendSrc = THREE.DstColorFactor; m.blendDst = THREE.OneMinusSrcAlphaFactor; m.blendSrcAlpha = THREE.ZeroFactor; m.blendDstAlpha = THREE.OneFactor; }
      if (mode === 'max') { m.blendEquation = THREE.MaxEquation; m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneFactor; }
      if (mode === 'replace') { m.blending = THREE.NoBlending; }
      this.passes.set(mode, p);
    }
    return p;
  }
  /**
   * uvScale >1 zooms out (texture appears smaller), offset shifts in UV units.
   * For 'multiply' the texture should be a white-background image (premult off).
   */
  draw(renderer: THREE.WebGLRenderer, tex: THREE.Texture, target: THREE.WebGLRenderTarget | null, o: { mode?: BlendMode; opacity?: number; tint?: [number, number, number]; scale?: [number, number]; offset?: [number, number]; premult?: boolean } = {}) {
    const p = this.get(o.mode ?? 'normal');
    p.u.tex!.value = tex;
    p.u.opacity!.value = o.opacity ?? 1;
    (p.u.tint!.value as THREE.Vector3).set(...(o.tint ?? [1, 1, 1]));
    (p.u.uvXform!.value as THREE.Vector4).set(o.scale?.[0] ?? 1, o.scale?.[1] ?? 1, o.offset?.[0] ?? 0, o.offset?.[1] ?? 0);
    p.u.premult!.value = o.premult ?? o.mode !== 'multiply';
    p.render(renderer, target);
  }
}

/**
 * Make a 2D context draw in logical px on a backing store `s` times larger: a base transform of
 * `s`, and setTransform/resetTransform/getTransform, shadowBlur/shadowOffsetX/Y and `filter` px
 * lengths (which ignore the CTM) patched to work in logical px. Text, lineWidth, letterSpacing and
 * dashes follow the CTM by themselves. getImageData/putImageData still work in backing-store px.
 */
export function scaleContext2D(c: CanvasRenderingContext2D, s: number) {
  if (s === 1) return c;
  const proto = CanvasRenderingContext2D.prototype;
  const setT = proto.setTransform as (this: CanvasRenderingContext2D, a: number, b: number, c: number, d: number, e: number, f: number) => void;
  const getT = proto.getTransform;
  c.setTransform = function (this: CanvasRenderingContext2D, a?: number | DOMMatrix2DInit, b?: number, cc?: number, d?: number, e?: number, f?: number) {
    if (typeof a === 'number') return setT.call(this, a * s, b! * s, cc! * s, d! * s, e! * s, f! * s);
    const m = new DOMMatrix([(a?.a ?? a?.m11 ?? 1), (a?.b ?? a?.m12 ?? 0), (a?.c ?? a?.m21 ?? 0), (a?.d ?? a?.m22 ?? 1), (a?.e ?? a?.m41 ?? 0), (a?.f ?? a?.m42 ?? 0)]);
    return setT.call(this, m.a * s, m.b * s, m.c * s, m.d * s, m.e * s, m.f * s);
  } as CanvasRenderingContext2D['setTransform'];
  c.resetTransform = function (this: CanvasRenderingContext2D) { setT.call(this, s, 0, 0, s, 0, 0); };
  c.getTransform = function (this: CanvasRenderingContext2D) {
    const m = getT.call(this);
    return new DOMMatrix([m.a / s, m.b / s, m.c / s, m.d / s, m.e / s, m.f / s]);
  };
  for (const k of ['shadowBlur', 'shadowOffsetX', 'shadowOffsetY'] as const) {
    const d = Object.getOwnPropertyDescriptor(proto, k)!;
    Object.defineProperty(c, k, { configurable: true, get() { return d.get!.call(this) / s; }, set(v: number) { d.set!.call(this, v * s); } });
  }
  const fd = Object.getOwnPropertyDescriptor(proto, 'filter')!;
  const px = (v: string, k: number) => v.replace(/(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)px/gi, (_, n: string) => `${+n * k}px`);
  Object.defineProperty(c, 'filter', { configurable: true, get() { return px(fd.get!.call(this), 1 / s); }, set(v: string) { fd.set!.call(this, px(String(v), s)); } });
  setT.call(c, s, 0, 0, s, 0, 0);
  return c;
}

// Layer2D doesn't upload into an sRGB texture: in Chromium (measured on Linux, ANGLE GL, NVIDIA) a canvas
// uploaded into SRGB8_ALPHA8 storage takes a slow path, ~21 ms for 1920x1080 against ~1 ms into RGBA8, and
// scenes upload their layers every sub-frame. The canvas goes into a plain RGBA8 texture and a pass decodes
// it to linear, texel for texel, into a float target: the values the sRGB texture gave when sampled,
// filtered in linear as before.
let layerRenderer: THREE.WebGLRenderer | null = null;
/** The renderer Layer2D.upload() decodes with (the Engine sets it in its constructor). */
export function setLayerRenderer(r: THREE.WebGLRenderer) { layerRenderer = r; }
let decodePass: FSPass | null = null;
function srgbDecodePass() {
  return (decodePass ??= new FSPass(/* glsl */ `
    uniform sampler2D src;
    void main() {
      vec4 c = texelFetch(src, ivec2(gl_FragCoord.xy), 0);
      vec3 lo = c.rgb / 12.92, hi = pow((c.rgb + 0.055) / 1.055, vec3(2.4));
      fragColor = vec4(mix(hi, lo, vec3(lessThanEqual(c.rgb, vec3(0.04045)))), c.a);
    }`, { src: { value: null } }));
}

/**
 * A 1920x1080 (logical) Canvas2D surface uploaded as a texture of linear colour (the canvas is sRGB).
 * Draw in CSS pixels with origin top-left. Call `upload()` after drawing each frame.
 * The backing canvas is SCALE times larger (`canvas.width` = w*SCALE); the context is pre-scaled
 * (see scaleContext2D), so drawing code works in logical px at every output scale.
 * Set `decode = false` for a layer that carries data rather than colour (the canvas values as they are).
 */
export class Layer2D {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  /** false: upload() returns the canvas values undecoded (what `texture.colorSpace = NoColorSpace` used to do). */
  decode = true;
  /** The canvas as uploaded (8-bit, not decoded). */
  raw: THREE.CanvasTexture;
  /** The layer decoded to linear colour (made on the first decoding upload). */
  private lin: THREE.WebGLRenderTarget | null = null;
  /** The texture upload() fills: stable for the life of the layer, so it can go into a uniform once. */
  get texture(): THREE.Texture { return this.decode ? this.linRT().texture : this.raw; }
  /** `scale`: backing px per drawing px (default SCALE; pass 1 for a deliberately low-res layer, e.g. a soft glow). */
  constructor(public w = W, public h = H, scale = SCALE) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = Math.round(w * scale);
    this.canvas.height = Math.round(h * scale);
    this.ctx = scaleContext2D(this.canvas.getContext('2d')!, scale);
    this.raw = new THREE.CanvasTexture(this.canvas);
    this.raw.colorSpace = THREE.NoColorSpace;
    this.raw.minFilter = this.raw.magFilter = THREE.LinearFilter;
    this.raw.generateMipmaps = false;
    this.raw.flipY = true;
  }
  private linRT() {
    if (!this.lin) {
      // float (exact) where float targets filter; half float otherwise
      const floatLinear = !!layerRenderer?.getContext().getExtension('OES_texture_float_linear');
      this.lin = new THREE.WebGLRenderTarget(this.canvas.width, this.canvas.height, {
        type: floatLinear ? THREE.FloatType : THREE.HalfFloatType, format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, generateMipmaps: false,
      });
    }
    return this.lin;
  }
  clear(color?: string) {
    const c = this.ctx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
    c.filter = 'none';
    c.shadowBlur = 0;
    if (color) { c.fillStyle = color; c.fillRect(0, 0, this.w, this.h); }
    else c.clearRect(0, 0, this.w, this.h);
  }
  /** Upload the canvas (and decode it to linear, unless `decode` is off); returns `texture`. */
  upload(): THREE.Texture {
    this.raw.needsUpdate = true;
    if (!this.decode) return this.raw;
    const r = layerRenderer;
    if (!r) throw new Error('Layer2D.upload: no renderer (setLayerRenderer is called by the Engine)');
    const lin = this.linRT();
    const prev = r.getRenderTarget(), face = r.getActiveCubeFace(), level = r.getActiveMipmapLevel();
    const p = srgbDecodePass();
    p.u.src!.value = this.raw;
    p.render(r, lin);
    r.setRenderTarget(prev, face, level);
    return lin.texture;
  }
}

/** Clear a render target to a linear colour. */
export function clearRT(renderer: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget | null, rgb: [number, number, number] = [0, 0, 0], a = 1) {
  const prev = renderer.getClearColor(new THREE.Color()).clone();
  const prevA = renderer.getClearAlpha();
  renderer.setRenderTarget(rt);
  renderer.setClearColor(new THREE.Color().setRGB(rgb[0], rgb[1], rgb[2], THREE.LinearSRGBColorSpace), a);
  renderer.clear(true, true, true);
  renderer.setClearColor(prev, prevA);
}
