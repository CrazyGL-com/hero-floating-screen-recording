import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Floating Screen Recording — a product demo (screenshot or video) floats on
   a screen panel. A guided cursor walks a scripted path leaving a glowing,
   decaying particle trail; tagged waypoints fire expanding click ripples
   (single-wavefront rings) and a soft-edged zoom-lens magnifier briefly
   magnifies the UI under the cursor. Gentle float + pointer parallax give it
   life even over a still screenshot. The cursor can also follow the real
   pointer.

   The heavy lifting (Three.js + the screen shader that composites texture,
   zoom lens, cursor, trail and ripples in screen-local UV space) lives in
   ScreenStage.tsx, lazy-loaded so the rest of the gallery isn't penalised.
   ───────────────────────────────────────────────────────────────────────── */
const ScreenStage = React.lazy(() => import('./ScreenStage'));
function FloatingScreenRecordingHero(props) {
    const { size, input, seed, reducedMotion, rootRef, 
    // Screen
    screenMedia = 'https://crazygl.com/samples/screenshot-dashboard-dark-2.avif', screenScale = 1.0, screenTilt = -8, screenX = 0.35, screenY = 0, 
    // Cursor & trail
    cursorPath = '0.18,0.78\n0.62,0.30 click\n0.40,0.55\n0.82,0.62 click zoom\n0.30,0.24\n0.55,0.85 click', followPointer = false, cursorSpeed = 1.0, trailLength = 0.55, trailColor = '#7cc4ff', 
    // Clicks & zoom
    rippleStrength = 0.8, rippleColor = '#9fd8ff', zoomStrength = 1.6, zoomRadius = 0.22, 
    // Motion & light
    floatStrength = 0.5, parallaxStrength = 0.5, screenGlow = 0.7, accentColor = '#5b86ff', 
    // Backdrop
    bgTone1 = '#11141f', bgTone2 = '#05060c', transparentBackground = false, } = props;
    const content = useContent(props);
    useHeroReady(props);
    const [mounted, setMounted] = React.useState(false);
    React.useEffect(() => setMounted(true), []);
    const stageBg = transparentBackground
        ? 'transparent'
        : `radial-gradient(ellipse 120% 120% at 50% 42%, ${bgTone1} 0%, ${bgTone2} 100%)`;
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: {
                    position: 'absolute',
                    inset: 0,
                    zIndex: 0,
                    overflow: 'hidden',
                    background: stageBg,
                }, children: mounted ? (_jsx(React.Suspense, { fallback: null, children: _jsx(ScreenStage, { rootRef: rootRef, size: size, input: input, seed: seed, reducedMotion: reducedMotion, screenMedia: screenMedia, screenScale: screenScale, screenTilt: screenTilt, screenX: screenX, screenY: screenY, cursorPath: cursorPath, followPointer: followPointer, cursorSpeed: cursorSpeed, trailLength: trailLength, trailColor: trailColor, rippleStrength: rippleStrength, rippleColor: rippleColor, zoomStrength: zoomStrength, zoomRadius: zoomRadius, floatStrength: floatStrength, parallaxStrength: parallaxStrength, screenGlow: screenGlow, accentColor: accentColor, transparentBackground: transparentBackground }) })) : null }), _jsx("crazygl-content", { style: {
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'flex-start',
                    zIndex: 1,
                    pointerEvents: 'none',
                }, children: _jsx("div", { className: "crazygl-fsr-content", children: content.node }) })] }));
}
export default function FloatingScreenRecording(props) {
    return _jsx(CrazyGLWrapper, { hero: FloatingScreenRecordingHero, metadata: metadata, ...props });
}
export { metadata };
