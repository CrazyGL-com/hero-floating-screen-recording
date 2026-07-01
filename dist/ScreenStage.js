import { jsx as _jsx } from "react/jsx-runtime";
import * as React from 'react';
import * as THREE from 'three';
import { useHeroAnimationFrame, useHeroAssetGate } from '@crazygl/core';
const CAM_Z = 6.4;
const TRAIL_SAMPLES = 24; // ring-buffer slots for the decay trail.
const MAX_RIPPLES = 6; // simultaneous click rings.
const EMIT_INTERVAL = 0.012; // screenUV-distance between trail emissions.
function parseHex(hex) {
    const h = (hex || '#000').replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(full || '000000', 16) | 0;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function isVideoUrl(url) {
    return /\.(mp4|webm|mov|ogv|ogg|m4v)(\?|#|$)/i.test(url || '');
}
/* Parse the cursor-path textarea. Each line: "x,y [click] [zoom]" with x,y in
   0..1 TOP-LEFT path space. We flip y to bottom-left GL uv here so every
   downstream consumer is in GL uv. Lines that don't parse are skipped. */
function parsePath(src) {
    const out = [];
    const lines = (typeof src === 'string' ? src : '').split('\n');
    for (const raw of lines) {
        const line = raw.trim();
        if (!line)
            continue;
        const tokens = line.split(/\s+/);
        const coords = tokens[0].split(',');
        if (coords.length < 2)
            continue;
        const px = parseFloat(coords[0]);
        const py = parseFloat(coords[1]);
        if (!isFinite(px) || !isFinite(py))
            continue;
        const flags = tokens.slice(1).map((t) => t.toLowerCase());
        out.push({
            x: Math.min(1, Math.max(0, px)),
            y: 1 - Math.min(1, Math.max(0, py)), // top-left -> bottom-left flip
            click: flags.includes('click'),
            zoom: flags.includes('zoom'),
        });
    }
    if (out.length < 2) {
        // Fallback so the cursor always has somewhere to go.
        return [
            { x: 0.2, y: 0.25, click: false, zoom: false },
            { x: 0.7, y: 0.7, click: true, zoom: false },
            { x: 0.4, y: 0.45, click: false, zoom: true },
        ];
    }
    return out;
}
/* The screen-panel shader. Composites, in screenUV (bottom-left) space:
   base texture -> zoom lens magnification -> click ripples -> trail glow ->
   cursor dot, then a soft inner vignette to seat the UI inside the bezel. */
const SCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const SCREEN_FRAG = /* glsl */ `
precision highp float;

// Coordinate spaces in this shader:
//   vUv        screen face uv, [0..1]^2, origin BOTTOM-LEFT (GL convention).
//   aspect     screen width / height, used so circular features (cursor,
//              ripples, lens) stay round on a non-square panel — distances
//              are measured in aspect-corrected uv: p = (uv - c) * vec2(aspect,1).
//   coverUV    aspect-correct cover-fit of the media texture into the panel.
//   u_cursor   cursor position in screen uv (bottom-left).
//   u_trail    ring buffer of recent cursor uv; .z = age in seconds.
//   u_ripples  click rings: xy = centre uv, z = age (s), w = active flag.
//   u_lens     zoom lens: xy = centre uv, z = blend 0..1, w = unused.

varying vec2 vUv;

uniform sampler2D u_tex;
uniform float u_hasTex;
uniform vec2  u_texSize;       // native media pixels, for cover-fit
uniform float u_aspect;        // panel width / height

uniform vec3  u_cursorCol;
uniform vec3  u_rippleCol;
uniform float u_trailLen;      // 0..1 master trail intensity / length
uniform float u_rippleStrength;
uniform float u_zoomStrength;  // magnification factor (>=1)
uniform float u_zoomRadius;    // lens radius in aspect-corrected uv

uniform vec3  u_cursor;        // xy uv, z = active (0/1)
uniform vec4  u_trail[${TRAIL_SAMPLES}];  // xy uv, z = age(s), w = valid
uniform vec4  u_ripples[${MAX_RIPPLES}];  // xy centre, z = age(s), w = active
uniform vec4  u_lens;          // xy centre, z = blend 0..1

// Cover-fit: keep the media's native aspect and fill the panel (object-fit:cover).
vec2 coverUV(vec2 uv) {
	float texA = u_texSize.x / max(u_texSize.y, 1.0);
	float panelA = u_aspect;
	vec2 scale = vec2(1.0);
	if (texA > panelA) scale.x = panelA / texA;
	else               scale.y = texA / panelA;
	return (uv - 0.5) * scale + 0.5;
}

vec3 sampleScreen(vec2 uv) {
	if (u_hasTex > 0.5) {
		vec2 cu = coverUV(uv);
		return texture2D(u_tex, cu).rgb;
	}
	// No texture: a tasteful dark UI placeholder with a faint grid so the
	// cursor / ripples / lens still read.
	vec3 base = mix(vec3(0.07,0.09,0.14), vec3(0.10,0.13,0.20), uv.y);
	vec2 g = abs(fract(uv * vec2(14.0, 9.0)) - 0.5);
	float grid = smoothstep(0.46, 0.5, max(g.x, g.y)) * 0.06;
	return base + grid;
}

void main() {
	vec2 uv = vUv;
	float A = u_aspect;

	// ── Zoom lens (texture-space magnification) ─────────────────────────
	// Inside a soft circle around the lens centre we read a SMALLER region of
	// the source (uv -> center + (uv-center)/strength) and stretch it across
	// the lens => true magnification. Outside, sample normally.
	vec2 lensC = u_lens.xy;
	vec2 pl = (uv - lensC) * vec2(A, 1.0);   // aspect-corrected lens-local
	float dl = length(pl);
	float lensActive = clamp(u_lens.z, 0.0, 1.0);
	float inLens = (1.0 - smoothstep(u_zoomRadius * 0.82, u_zoomRadius, dl)) * lensActive;
	float mag = mix(1.0, max(1.0, u_zoomStrength), inLens);
	vec2 sampUV = lensC + (uv - lensC) / mag;
	vec3 col = sampleScreen(sampUV);

	// Lens rim — thin bright ring at the lens edge + slight outer darkening,
	// the optical signature of a loupe.
	float rim = exp(-pow((dl - u_zoomRadius) / 0.012, 2.0)) * lensActive;
	col += u_cursorCol * rim * 0.5;
	float outerDim = smoothstep(u_zoomRadius, u_zoomRadius * 1.25, dl) *
	                 (1.0 - smoothstep(u_zoomRadius * 1.25, u_zoomRadius * 1.8, dl));
	col *= 1.0 - outerDim * 0.18 * lensActive;

	// ── Click ripples (single expanding wavefronts) ─────────────────────
	for (int i = 0; i < ${MAX_RIPPLES}; i++) {
		vec4 rp = u_ripples[i];
		if (rp.w < 0.5) continue;
		vec2 pr = (uv - rp.xy) * vec2(A, 1.0);
		float dr = length(pr);
		float age = rp.z;
		float life = 0.9;                       // seconds the ring lives
		float t = clamp(age / life, 0.0, 1.0);
		float radius = t * 0.34;                // expands outward
		float width = 0.014 + t * 0.03;         // wavefront thickens slightly
		float ring = exp(-pow((dr - radius) / width, 2.0));
		float fade = (1.0 - t) * (1.0 - t);     // amplitude decay over life
		col += u_rippleCol * ring * fade * u_rippleStrength * 1.4;
	}

	// ── Cursor decay trail ──────────────────────────────────────────────
	// Each ring-buffer sample contributes a Gaussian dot fading with age.
	float TRAIL_TAU = 0.42;                     // decay time constant (s)
	for (int i = 0; i < ${TRAIL_SAMPLES}; i++) {
		vec4 s = u_trail[i];
		if (s.w < 0.5) continue;
		vec2 pt = (uv - s.xy) * vec2(A, 1.0);
		float dt = length(pt);
		float ageFade = exp(-s.z / TRAIL_TAU);
		float dot = exp(-pow(dt / 0.018, 2.0));
		col += u_cursorCol * dot * ageFade * u_trailLen * 0.9;
	}

	// ── Cursor head ─────────────────────────────────────────────────────
	// A glowing disc with a crisp accent ring and a hot white core — reads
	// clearly as an interactive cursor against any UI without depicting a
	// literal OS arrow. Built from: a wide soft halo, a filled accent disc,
	// a bright ring at the disc edge, and a white centre.
	if (u_cursor.z > 0.5) {
		vec2 pc = (uv - u_cursor.xy) * vec2(A, 1.0);
		float dc = length(pc);
		float halo = exp(-pow(dc / 0.06, 2.0)) * 0.9;            // wide soft glow
		float disc = 1.0 - smoothstep(0.018, 0.024, dc);         // filled accent disc
		float ring = exp(-pow((dc - 0.026) / 0.006, 2.0));       // crisp outer ring
		float core = 1.0 - smoothstep(0.006, 0.011, dc);         // hot white centre
		col += u_cursorCol * halo;
		col = mix(col, u_cursorCol * 1.6, disc);
		col += u_cursorCol * ring * 0.9;
		col = mix(col, vec3(1.0), core);
	}

	gl_FragColor = vec4(col, 1.0);
}
`;
/* Backlight bloom plane shader — additive radial gradient behind the panel. */
const GLOW_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const GLOW_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform vec3 u_color;
uniform float u_intensity;
void main() {
	// vUv 0..1, centre 0.5. Soft radial falloff, additive.
	float d = length(vUv - 0.5) * 2.0;
	float a = (1.0 - smoothstep(0.0, 1.0, d));
	a = pow(a, 2.2) * u_intensity;
	gl_FragColor = vec4(u_color * a, a);
}
`;
export default function ScreenStage(props) {
    const { size, input, reducedMotion, screenMedia, screenScale, screenTilt, screenX, screenY, cursorPath, followPointer, cursorSpeed, trailLength, trailColor, rippleStrength, rippleColor, zoomStrength, zoomRadius, floatStrength, parallaxStrength, screenGlow, accentColor, transparentBackground, } = props;
    const canvasRef = React.useRef(null);
    const [ready, setReady] = React.useState(false);
    // Hold the hero "not ready" until the screen media (image OR off-DOM
    // video, both invisible to the DOM) finishes loading on every terminal
    // path: success, error, and the empty-url early return.
    const [assetReady, setAssetReady] = React.useState(false);
    useHeroAssetGate(assetReady);
    const stateRef = React.useRef({
        renderer: null,
        scene: null,
        camera: null,
        panelGroup: null, // float + parallax happen here
        screenMesh: null,
        screenMat: null,
        bezelMesh: null,
        glowMesh: null,
        glowMat: null,
        // Media pipeline (epoch-guarded for StrictMode double-mount safety)
        mediaEpoch: 0,
        mediaKey: '',
        mediaTexture: null,
        mediaVideo: null,
        mediaAspect: 16 / 9,
        // Panel sizing
        panelW: 4.4,
        panelH: 4.4 / (16 / 9),
        // Path walker
        waypoints: [],
        segIndex: 0,
        segT: 0, // 0..1 progress along current segment
        pauseTimer: 0, // seconds remaining of dwell at zoom waypoint
        cursorUV: { x: 0.5, y: 0.5 },
        // Trail ring buffer (allocate once)
        trail: new Float32Array(TRAIL_SAMPLES * 4), // xy, age, valid
        trailHead: 0,
        lastEmitUV: { x: 0.5, y: 0.5 },
        distAccum: 0,
        // Ripples (allocate once)
        ripples: new Float32Array(MAX_RIPPLES * 4), // xy, age, active
        rippleHead: 0,
        // Per-waypoint click ripple slot index, so re-arrival or path re-parse
        // can't double-fire and create a phantom pulse on the prior waypoint.
        // Each entry = slot index (>=0) of the live ripple for that waypoint, or -1.
        waypointRippleSlot: [],
        // Zoom lens
        lensCenter: { x: 0.5, y: 0.5 },
        lensBlend: 0, // smoothed 0..1 (drives shader u_lens.z)
        // Raycaster for pointer→screenshot-local UV (handles tilt/yaw/pitch/scale).
        raycaster: new THREE.Raycaster(),
        ndc: new THREE.Vector2(),
        // Smoothed parallax
        yaw: 0,
        pitch: 0,
    });
    /* ── Init (one-shot) ──────────────────────────────────────────────── */
    React.useEffect(() => {
        let cancelled = false;
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const state = stateRef.current;
        const renderer = new THREE.WebGLRenderer({
            canvas,
            antialias: true,
            alpha: true,
            premultipliedAlpha: false,
            powerPreference: 'high-performance',
        });
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;
        renderer.setPixelRatio(Math.min((typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1, 1.75));
        renderer.setClearColor(0x000000, 0);
        state.renderer = renderer;
        const scene = new THREE.Scene();
        scene.background = null;
        state.scene = scene;
        const camera = new THREE.PerspectiveCamera(30, 16 / 9, 0.05, 50);
        camera.position.set(0, 0, CAM_Z);
        camera.lookAt(0, 0, 0);
        state.camera = camera;
        // Panel group — holds float bob + parallax yaw/pitch.
        const panelGroup = new THREE.Group();
        scene.add(panelGroup);
        state.panelGroup = panelGroup;
        // ── Backlight bloom plane (additive, behind the panel) ───────────
        const [acR, acG, acB] = parseHex(accentColor);
        const glowGeom = new THREE.PlaneGeometry(1, 1);
        const glowMat = new THREE.ShaderMaterial({
            uniforms: {
                u_color: { value: new THREE.Color(acR, acG, acB) },
                u_intensity: { value: screenGlow },
            },
            vertexShader: GLOW_VERT,
            fragmentShader: GLOW_FRAG,
            transparent: true,
            depthWrite: false,
            depthTest: false,
            blending: THREE.AdditiveBlending,
        });
        const glowMesh = new THREE.Mesh(glowGeom, glowMat);
        glowMesh.position.set(0, 0, -0.6);
        glowMesh.renderOrder = -10;
        panelGroup.add(glowMesh);
        state.glowMesh = glowMesh;
        state.glowMat = glowMat;
        // ── Bezel — a thin dark slab just behind the screen ──────────────
        const bezelGeom = new THREE.PlaneGeometry(1, 1);
        const bezelMat = new THREE.MeshBasicMaterial({ color: 0x0b0d12, toneMapped: false });
        const bezelMesh = new THREE.Mesh(bezelGeom, bezelMat);
        bezelMesh.position.set(0, 0, -0.012);
        panelGroup.add(bezelMesh);
        state.bezelMesh = bezelMesh;
        // ── Screen face ──────────────────────────────────────────────────
        const [tcR, tcG, tcB] = parseHex(trailColor);
        const [rcR, rcG, rcB] = parseHex(rippleColor);
        const screenGeom = new THREE.PlaneGeometry(1, 1);
        const screenMat = new THREE.ShaderMaterial({
            uniforms: {
                u_tex: { value: null },
                u_hasTex: { value: 0 },
                u_texSize: { value: new THREE.Vector2(16, 9) },
                u_aspect: { value: 16 / 9 },
                u_cursorCol: { value: new THREE.Color(tcR, tcG, tcB) },
                u_rippleCol: { value: new THREE.Color(rcR, rcG, rcB) },
                u_trailLen: { value: trailLength },
                u_rippleStrength: { value: rippleStrength },
                u_zoomStrength: { value: zoomStrength },
                u_zoomRadius: { value: zoomRadius },
                u_cursor: { value: new THREE.Vector3(0.5, 0.5, 0) },
                u_trail: { value: Array.from({ length: TRAIL_SAMPLES }, () => new THREE.Vector4(0, 0, 99, 0)) },
                u_ripples: { value: Array.from({ length: MAX_RIPPLES }, () => new THREE.Vector4(0, 0, 0, 0)) },
                u_lens: { value: new THREE.Vector4(0.5, 0.5, 0, 0) },
            },
            vertexShader: SCREEN_VERT,
            fragmentShader: SCREEN_FRAG,
            transparent: false,
        });
        const screenMesh = new THREE.Mesh(screenGeom, screenMat);
        screenMesh.position.set(0, 0, 0);
        panelGroup.add(screenMesh);
        state.screenMesh = screenMesh;
        state.screenMat = screenMat;
        setReady(true);
        return () => {
            cancelled = true;
            const s = stateRef.current;
            if (s.mediaVideo) {
                try {
                    s.mediaVideo.pause();
                    s.mediaVideo.removeAttribute('src');
                    s.mediaVideo.load();
                }
                catch (_) { }
                s.mediaVideo = null;
            }
            if (s.mediaTexture) {
                try {
                    s.mediaTexture.dispose?.();
                }
                catch (_) { }
                s.mediaTexture = null;
            }
            if (s.scene) {
                s.scene.traverse((obj) => {
                    if (obj.geometry)
                        obj.geometry.dispose?.();
                    if (obj.material) {
                        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
                        for (const m of mats)
                            m.dispose?.();
                    }
                });
            }
            if (s.renderer) {
                try {
                    s.renderer.dispose();
                }
                catch (_) { }
            }
            s.renderer = null;
            s.scene = null;
            s.camera = null;
            void cancelled;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    /* ── Media load (image OR video) — epoch-guarded ──────────────────── */
    React.useEffect(() => {
        if (!ready)
            return;
        const state = stateRef.current;
        const epoch = ++state.mediaEpoch; // any later load/unmount invalidates this one
        let localCancelled = false;
        const teardownPrior = () => {
            if (state.mediaVideo) {
                try {
                    state.mediaVideo.pause();
                    state.mediaVideo.removeAttribute('src');
                    state.mediaVideo.load();
                }
                catch (_) { }
                state.mediaVideo = null;
            }
            if (state.mediaTexture) {
                try {
                    state.mediaTexture.dispose?.();
                }
                catch (_) { }
                state.mediaTexture = null;
            }
            if (state.screenMat) {
                state.screenMat.uniforms.u_tex.value = null;
                state.screenMat.uniforms.u_hasTex.value = 0;
            }
        };
        if (!screenMedia) {
            teardownPrior();
            state.mediaKey = '';
            setAssetReady(true);
            return () => { localCancelled = true; };
        }
        if (state.mediaKey === screenMedia) {
            setAssetReady(true);
            return () => { localCancelled = true; };
        }
        state.mediaKey = screenMedia;
        teardownPrior();
        const valid = () => !localCancelled && epoch === state.mediaEpoch && !!state.screenMat;
        const applyTexture = (tex, w, h) => {
            if (!valid()) {
                try {
                    tex.dispose?.();
                }
                catch (_) { }
                return;
            }
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.minFilter = THREE.LinearFilter;
            tex.magFilter = THREE.LinearFilter;
            tex.generateMipmaps = false;
            tex.anisotropy = state.renderer?.capabilities?.getMaxAnisotropy?.() || 1;
            tex.needsUpdate = true;
            state.mediaTexture = tex;
            state.mediaAspect = Math.max(0.2, w / Math.max(1, h));
            state.screenMat.uniforms.u_tex.value = tex;
            state.screenMat.uniforms.u_hasTex.value = 1;
            state.screenMat.uniforms.u_texSize.value.set(w, h);
            applyPanelSize();
        };
        if (isVideoUrl(screenMedia)) {
            const v = document.createElement('video');
            v.crossOrigin = 'anonymous';
            v.muted = true;
            v.autoplay = true;
            v.loop = true;
            v.playsInline = true;
            v.playsInline = true;
            v.preload = 'auto';
            v.src = screenMedia;
            state.mediaVideo = v;
            const onMeta = () => {
                setAssetReady(true);
                if (!valid())
                    return;
                const w = v.videoWidth || 1920;
                const h = v.videoHeight || 1080;
                const tex = new THREE.VideoTexture(v);
                applyTexture(tex, w, h);
                const p = v.play();
                if (p && typeof p.catch === 'function')
                    p.catch(() => { });
            };
            v.addEventListener('loadedmetadata', onMeta, { once: true });
            v.addEventListener('error', () => { setAssetReady(true); if (valid())
                console.warn('[floating-screen-recording] video load failed:', screenMedia); });
            return () => {
                localCancelled = true;
                v.removeEventListener('loadedmetadata', onMeta);
                try {
                    v.pause();
                    v.removeAttribute('src');
                    v.load();
                }
                catch (_) { }
            };
        }
        const loader = new THREE.TextureLoader();
        loader.setCrossOrigin?.('anonymous');
        loader.load(screenMedia, (tex) => {
            setAssetReady(true);
            const img = tex.image;
            const w = (img?.naturalWidth || img?.width || 1600) | 0;
            const h = (img?.naturalHeight || img?.height || 900) | 0;
            applyTexture(tex, w, h);
        }, undefined, (err) => { setAssetReady(true); if (valid())
            console.warn('[floating-screen-recording] image load failed:', screenMedia, err); });
        return () => { localCancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [screenMedia, ready]);
    /* Size the panel from media aspect + screenScale; place bezel/glow. */
    function applyPanelSize() {
        const state = stateRef.current;
        if (!state.screenMesh)
            return;
        // Target height ~3.6 world units at scale 1.0 → fills ~62% vertically.
        const baseH = 3.6 * Math.max(0.1, screenScale);
        const baseW = baseH * (state.mediaAspect || 16 / 9);
        const maxW = 7.0 * Math.max(0.1, screenScale);
        const W = Math.min(baseW, maxW);
        const H = (W !== baseW) ? W / (state.mediaAspect || 16 / 9) : baseH;
        state.panelW = W;
        state.panelH = H;
        state.screenMesh.scale.set(W, H, 1);
        if (state.screenMat)
            state.screenMat.uniforms.u_aspect.value = W / Math.max(0.001, H);
        if (state.bezelMesh) {
            const b = Math.max(W, H) * 0.018;
            state.bezelMesh.scale.set(W + b * 2, H + b * 2, 1);
        }
        if (state.glowMesh) {
            state.glowMesh.scale.set(W * 2.2, H * 2.4, 1);
        }
    }
    /* ── Uniform / transform sync (mutate in place) ───────────────────── */
    React.useEffect(() => {
        if (!ready)
            return;
        const state = stateRef.current;
        if (!state.screenMat)
            return;
        const [tcR, tcG, tcB] = parseHex(trailColor);
        state.screenMat.uniforms.u_cursorCol.value.setRGB(tcR, tcG, tcB);
        const [rcR, rcG, rcB] = parseHex(rippleColor);
        state.screenMat.uniforms.u_rippleCol.value.setRGB(rcR, rcG, rcB);
        state.screenMat.uniforms.u_trailLen.value = trailLength;
        state.screenMat.uniforms.u_rippleStrength.value = rippleStrength;
        state.screenMat.uniforms.u_zoomStrength.value = zoomStrength;
        state.screenMat.uniforms.u_zoomRadius.value = zoomRadius;
        if (state.glowMat) {
            const [acR, acG, acB] = parseHex(accentColor);
            state.glowMat.uniforms.u_color.value.setRGB(acR, acG, acB);
            state.glowMat.uniforms.u_intensity.value = transparentBackground ? screenGlow * 0.6 : screenGlow;
        }
        // Panel placement + tilt.
        if (state.panelGroup) {
            state.panelGroup.position.set(screenX, screenY, 0);
        }
        applyPanelSize();
        // Re-parse path (drops the walker back to a valid segment).
        state.waypoints = parsePath(cursorPath);
        if (state.segIndex >= state.waypoints.length) {
            state.segIndex = 0;
            state.segT = 0;
        }
        // Per-waypoint click slot bookkeeping is re-sized to match the new
        // path; -1 means "no live ripple owned by this waypoint."
        state.waypointRippleSlot = new Array(state.waypoints.length).fill(-1);
        state.pauseTimer = 0;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
        ready, trailColor, rippleColor, trailLength, rippleStrength, zoomStrength,
        zoomRadius, accentColor, screenGlow, screenX, screenY, screenScale,
        cursorPath, transparentBackground,
    ]);
    /* ── Resize ───────────────────────────────────────────────────────── */
    React.useEffect(() => {
        if (!ready)
            return;
        const state = stateRef.current;
        if (!state.renderer || !state.camera)
            return;
        const w = Math.max(2, size.width || (canvasRef.current?.parentElement?.clientWidth ?? 1100));
        const h = Math.max(2, size.height || (canvasRef.current?.parentElement?.clientHeight ?? 760));
        state.renderer.setSize(w, h, false);
        state.camera.aspect = w / h;
        state.camera.updateProjectionMatrix();
    }, [size.width, size.height, ready]);
    /* Fire a click ripple at the given screen uv (bottom-left). Returns the
       ring-buffer slot index so callers can track ownership per-waypoint. */
    function fireRipple(state, ux, uy) {
        const i = state.rippleHead % MAX_RIPPLES;
        state.ripples[i * 4 + 0] = ux;
        state.ripples[i * 4 + 1] = uy;
        state.ripples[i * 4 + 2] = 0; // age
        state.ripples[i * 4 + 3] = 1; // active
        state.rippleHead++;
        // Invalidate any waypoint ownership of this slot — it's been recycled.
        const owners = state.waypointRippleSlot;
        if (owners) {
            for (let k = 0; k < owners.length; k++)
                if (owners[k] === i)
                    owners[k] = -1;
        }
        return i;
    }
    /* ── Animation loop ──────────────────────────────────────────────── */
    useHeroAnimationFrame(props.rootRef, ({ delta, elapsed }) => {
        const state = stateRef.current;
        if (!state.renderer || !state.scene || !state.camera || !state.screenMat)
            return;
        const dt = Math.min(0.05, Math.max(0.0001, delta));
        const mat = state.screenMat;
        // ── Cursor: scripted path walk OR follow real pointer ───────────
        const wps = state.waypoints.length ? state.waypoints : parsePath(cursorPath);
        // Zoom progress for the CURRENT segment, computed alongside cursor
        // movement so the lens ramps up before arrival and ramps down after
        // departure. 0 = no zoom, 1 = full zoom. Eased into u_lens.z below.
        let zoomEnvelope = 0;
        // Zoom window: lens active over the last LEAD_FRAC of the inbound
        // segment, full DWELL_SEC pause at the waypoint, and the first
        // LEAD_FRAC of the outbound segment. LEAD_FRAC = 30%.
        const LEAD_FRAC = 0.3;
        const DWELL_SEC = 0.3;
        if (followPointer && input) {
            // Real pointer in hero-normalised 0..1 top-left needs to be
            // projected into the SCREENSHOT's local UV — otherwise screenX/Y,
            // scale, base tilt, parallax yaw/pitch and float-bob silently
            // offset the cursor relative to the user's mouse.
            //
            // We use a raycaster against the actual screen mesh: it accounts
            // for every transform in the panel group's world matrix without
            // us having to invert each one manually. (Same pattern as the
            // recently-fixed hero-debugging-xray-hero pointer mapping.)
            const tx = Math.min(1, Math.max(0, input.x ?? 0.5));
            const ty = Math.min(1, Math.max(0, input.y ?? 0.5));
            // NDC: x in [-1,1] right-handed, y in [-1,1] up-positive.
            state.ndc.set(tx * 2 - 1, 1 - ty * 2);
            let targetUV = null;
            if (state.screenMesh && state.camera) {
                // Use the previous frame's world matrix — one frame stale at
                // 60fps is imperceptible and avoids re-ordering updates. The
                // scene graph keeps matrixWorld current via the prior render
                // pass, so we don't need to force an update here.
                state.raycaster.setFromCamera(state.ndc, state.camera);
                const hits = state.raycaster.intersectObject(state.screenMesh, false);
                if (hits.length > 0 && hits[0].uv) {
                    targetUV = { x: hits[0].uv.x, y: hits[0].uv.y };
                }
            }
            if (!targetUV) {
                // Ray missed the plane (pointer outside the panel): project
                // hero NDC onto the plane analytically. Build a world point
                // at z=0 on the camera ray, transform into plane local space
                // via the inverse world matrix, then convert local XY (in
                // plane geometry units, range ±0.5) to UV.
                if (state.screenMesh && state.camera) {
                    const dir = new THREE.Vector3(state.ndc.x, state.ndc.y, 0.5)
                        .unproject(state.camera)
                        .sub(state.camera.position)
                        .normalize();
                    // Intersect with the panel's plane (z=0 in plane-local).
                    const inv = new THREE.Matrix4().copy(state.screenMesh.matrixWorld).invert();
                    const camLocal = state.camera.position.clone().applyMatrix4(inv);
                    const dirLocal = dir.clone().transformDirection(inv);
                    if (Math.abs(dirLocal.z) > 1e-6) {
                        const t = -camLocal.z / dirLocal.z;
                        const hit = camLocal.clone().addScaledVector(dirLocal, t);
                        // PlaneGeometry(1,1) spans [-0.5, 0.5] in local x/y;
                        // UV runs 0..1 over the same range.
                        targetUV = { x: hit.x + 0.5, y: hit.y + 0.5 };
                    }
                }
                if (!targetUV)
                    targetUV = { x: 0.5, y: 0.5 };
            }
            // Smooth toward the projected point so the trail stays continuous.
            const k = 1 - Math.exp(-dt * 9.0);
            state.cursorUV.x += (targetUV.x - state.cursorUV.x) * k;
            state.cursorUV.y += (targetUV.y - state.cursorUV.y) * k;
        }
        else if (!reducedMotion && wps.length >= 2) {
            // Dwell at zoom waypoints before moving on.
            if (state.pauseTimer > 0) {
                state.pauseTimer -= dt;
                const a = wps[state.segIndex % wps.length];
                state.cursorUV.x = a.x;
                state.cursorUV.y = a.y;
                // Full zoom while dwelling on a zoom waypoint.
                zoomEnvelope = a.zoom ? 1 : 0;
            }
            else {
                // Advance along the current segment at a constant uv-speed.
                const a = wps[state.segIndex % wps.length];
                const b = wps[(state.segIndex + 1) % wps.length];
                const segLen = Math.max(1e-4, Math.hypot(b.x - a.x, b.y - a.y));
                // Base traverse: ~0.32 uv/sec at speed 1, scaled by segment length so
                // the dwell at each node feels even. Plus a brief ease-in/out hold.
                const speed = 0.32 * Math.max(0.05, cursorSpeed);
                state.segT += (speed / segLen) * dt;
                // Ease the segment param so the cursor decelerates into each node.
                if (state.segT >= 1) {
                    state.segT = 1;
                    // Arrive at b: clamp at b for this frame; events fire below.
                    state.cursorUV.x = b.x;
                    state.cursorUV.y = b.y;
                }
                else {
                    const e = state.segT * state.segT * (3 - 2 * state.segT); // smoothstep ease
                    state.cursorUV.x = a.x + (b.x - a.x) * e;
                    state.cursorUV.y = a.y + (b.y - a.y) * e;
                }
                // Zoom envelope: the lens belongs to the inbound waypoint
                // (b) when b.zoom, or to the outbound waypoint (a) when a.zoom.
                // Each contributes a smooth easeInOutCubic ramp over its own
                // LEAD_FRAC of THIS segment, and we take the max so adjacent
                // zoom waypoints overlap cleanly without dropping to zero.
                const easeInOutCubic = (t) => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
                const segT = state.segT;
                if (a.zoom && segT < LEAD_FRAC) {
                    // Ramp DOWN over the first LEAD_FRAC of the outbound segment.
                    const u = 1 - segT / LEAD_FRAC; // 1 → 0
                    zoomEnvelope = Math.max(zoomEnvelope, easeInOutCubic(u));
                    // Lens stays on the departing waypoint while ramping down.
                    state.lensCenter.x = a.x;
                    state.lensCenter.y = a.y;
                }
                if (b.zoom && segT > 1 - LEAD_FRAC) {
                    // Ramp UP over the last LEAD_FRAC of the inbound segment.
                    const u = (segT - (1 - LEAD_FRAC)) / LEAD_FRAC; // 0 → 1
                    zoomEnvelope = Math.max(zoomEnvelope, easeInOutCubic(u));
                    // Lens snaps to the incoming waypoint as we ramp in, so
                    // the magnified region is what the user is about to see.
                    state.lensCenter.x = b.x;
                    state.lensCenter.y = b.y;
                }
                if (state.segT >= 1) {
                    // Arrived at b. Advance to the next segment, fire events.
                    state.segT = 0;
                    state.segIndex = (state.segIndex + 1) % wps.length;
                    const node = wps[state.segIndex % wps.length];
                    // Hard-terminate any in-flight click pulse on the
                    // previously-active waypoint so it cannot ghost into
                    // this arrival (prevents the phantom click on the
                    // previous point). We do NOT touch other waypoints'
                    // historical pulses — only the one we just left.
                    const prevIdx = (state.segIndex - 1 + wps.length) % wps.length;
                    if (prevIdx !== state.segIndex &&
                        state.waypointRippleSlot[prevIdx] != null &&
                        state.waypointRippleSlot[prevIdx] >= 0) {
                        const slot = state.waypointRippleSlot[prevIdx];
                        // Only terminate if THIS waypoint still owns the slot
                        // (slot may have been recycled by another waypoint).
                        state.ripples[slot * 4 + 3] = 0;
                        state.waypointRippleSlot[prevIdx] = -1;
                    }
                    if (node.click) {
                        // Per-waypoint guard: if this waypoint already has a
                        // live pulse (e.g. tight loop, fast cursorSpeed), reuse
                        // its slot rather than spawning a second one.
                        const existing = state.waypointRippleSlot[state.segIndex];
                        if (existing != null && existing >= 0) {
                            state.ripples[existing * 4 + 0] = node.x;
                            state.ripples[existing * 4 + 1] = node.y;
                            state.ripples[existing * 4 + 2] = 0;
                            state.ripples[existing * 4 + 3] = 1;
                        }
                        else {
                            const slot = fireRipple(state, node.x, node.y);
                            state.waypointRippleSlot[state.segIndex] = slot;
                        }
                    }
                    if (node.zoom) {
                        // Pause at the zoom point for DWELL_SEC; lens is fully on.
                        state.lensCenter.x = node.x;
                        state.lensCenter.y = node.y;
                        state.pauseTimer = DWELL_SEC;
                    }
                }
            }
        }
        // else reducedMotion: cursor holds position (no motion).
        // ── Trail emission (distance-based) ─────────────────────────────
        const cx = state.cursorUV.x, cy = state.cursorUV.y;
        if (trailLength > 0.001 && !reducedMotion) {
            const moved = Math.hypot(cx - state.lastEmitUV.x, cy - state.lastEmitUV.y);
            state.distAccum += moved;
            if (state.distAccum >= EMIT_INTERVAL) {
                state.distAccum = 0;
                const i = state.trailHead % TRAIL_SAMPLES;
                state.trail[i * 4 + 0] = cx;
                state.trail[i * 4 + 1] = cy;
                state.trail[i * 4 + 2] = 0; // age
                state.trail[i * 4 + 3] = 1; // valid
                state.trailHead++;
            }
        }
        state.lastEmitUV.x = cx;
        state.lastEmitUV.y = cy;
        // Age trail samples + push to uniform.
        const trailArr = mat.uniforms.u_trail.value;
        for (let i = 0; i < TRAIL_SAMPLES; i++) {
            let valid = state.trail[i * 4 + 3];
            if (valid > 0.5) {
                state.trail[i * 4 + 2] += dt;
                if (state.trail[i * 4 + 2] > 2.0) {
                    state.trail[i * 4 + 3] = 0;
                    valid = 0;
                }
            }
            trailArr[i].set(state.trail[i * 4 + 0], state.trail[i * 4 + 1], state.trail[i * 4 + 2], valid);
        }
        // Age ripples + push to uniform. When a ripple expires we also drop
        // any per-waypoint ownership pointing at this slot so the next
        // fire can re-use it without aliasing onto a dead waypoint.
        const ripArr = mat.uniforms.u_ripples.value;
        const owners = state.waypointRippleSlot;
        for (let i = 0; i < MAX_RIPPLES; i++) {
            let active = state.ripples[i * 4 + 3];
            if (active > 0.5) {
                state.ripples[i * 4 + 2] += dt;
                if (state.ripples[i * 4 + 2] > 0.9) {
                    state.ripples[i * 4 + 3] = 0;
                    active = 0;
                    if (owners) {
                        for (let k = 0; k < owners.length; k++)
                            if (owners[k] === i)
                                owners[k] = -1;
                    }
                }
            }
            ripArr[i].set(state.ripples[i * 4 + 0], state.ripples[i * 4 + 1], state.ripples[i * 4 + 2], active);
        }
        // ── Zoom lens ───────────────────────────────────────────────────
        // `zoomEnvelope` was computed above in path-walk space (0 outside the
        // LEAD_FRAC windows, 1 during dwell at zoom waypoints, eased in/out).
        // We light-touch smooth into u_lens.z so any sub-frame jitter doesn't
        // jolt the magnification but the ramp shape is preserved by the
        // envelope itself (which is already easeInOutCubic).
        const bk = 1 - Math.exp(-dt * 16.0);
        state.lensBlend += (zoomEnvelope - state.lensBlend) * bk;
        mat.uniforms.u_lens.value.set(state.lensCenter.x, state.lensCenter.y, state.lensBlend, 0);
        // Cursor uniform (z = visible flag). The guided cursor is always shown;
        // in follow-pointer mode it's also always shown (it just smooths toward
        // the real pointer), so the cursor head reads even before first move.
        mat.uniforms.u_cursor.value.set(cx, cy, 1);
        // ── Float + parallax on the panel group ─────────────────────────
        const pg = state.panelGroup;
        if (pg) {
            const fs = Math.max(0, Math.min(1, floatStrength));
            const bobY = reducedMotion ? 0 : Math.sin(elapsed * 0.6) * 0.06 * fs + Math.sin(elapsed * 0.27 + 1.3) * 0.03 * fs;
            const swayZ = reducedMotion ? 0 : Math.sin(elapsed * 0.4 + 0.7) * 0.012 * fs;
            // Pointer parallax: top-left input → yaw/pitch.
            const ps = Math.max(0, Math.min(1, parallaxStrength));
            const ix = input?.x ?? 0.5;
            const iy = input?.y ?? 0.5;
            const targetYaw = (ix - 0.5) * 0.5 * ps; // ±~14°
            const targetPitch = (iy - 0.5) * 0.32 * ps; // ±~9° (top-left y down → +pitch)
            const ek = 1 - Math.exp(-dt * 4.0);
            state.yaw += (targetYaw - state.yaw) * ek;
            state.pitch += (targetPitch - state.pitch) * ek;
            const tiltRad = (screenTilt * Math.PI) / 180; // base pitch from slider
            pg.position.set(screenX, screenY + bobY, 0);
            pg.rotation.set(tiltRad + state.pitch, state.yaw, swayZ);
        }
        state.renderer.render(state.scene, state.camera);
    });
    return (_jsx("canvas", { ref: canvasRef, className: "crazygl-fsr-canvas", "aria-hidden": "true" }));
}
