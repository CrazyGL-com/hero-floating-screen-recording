import * as React from 'react';
interface StageProps {
    rootRef: React.RefObject<HTMLElement | null>;
    size: {
        width: number;
        height: number;
        dpr: number;
    };
    input: {
        x: number;
        y: number;
        active: boolean;
    };
    seed: number;
    reducedMotion: boolean;
    screenMedia: string;
    screenScale: number;
    screenTilt: number;
    screenX: number;
    screenY: number;
    cursorPath: string;
    followPointer: boolean;
    cursorSpeed: number;
    trailLength: number;
    trailColor: string;
    rippleStrength: number;
    rippleColor: string;
    zoomStrength: number;
    zoomRadius: number;
    floatStrength: number;
    parallaxStrength: number;
    screenGlow: number;
    accentColor: string;
    transparentBackground: boolean;
}
export default function ScreenStage(props: StageProps): import("react/jsx-runtime").JSX.Element;
export {};
