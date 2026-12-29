import { type Child, type ElementNode, type Props } from "./nodes";
import { type Value } from "./reactive";
export interface Point2 {
    readonly x: number;
    readonly y: number;
}
export interface Point3 extends Point2 {
    readonly z: number;
}
/** Coordinates are CSS pixels in the positioned parent, not device pixels. */
export interface SurfacePose {
    readonly origin: Point2;
    /** Projected displacement across the full local width/height (not unit vectors). */
    readonly xAxis: Point2;
    readonly yAxis: Point2;
    readonly width: number;
    readonly height: number;
    readonly visible?: boolean;
    readonly zIndex?: number;
}
export interface IsometricCamera {
    readonly origin: Point2;
    readonly zoom?: number;
}
export declare function projectIsometric(point: Point3, camera: IsometricCamera): Point2;
export declare function surfaceMatrix(pose: SurfacePose): readonly [
    number,
    number,
    number,
    number,
    number,
    number
];
export declare function surfaceTransform(pose: SurfacePose): string;
/** Inverse of the same affine matrix used by DOM rendering. */
export declare function surfaceToLocal(pose: SurfacePose, point: Point2): Point2;
export interface IsometricSurfaceOptions {
    /** Top-left corner of a wall, or first corner of a floor panel, in world units. */
    position: Point3;
    width: number;
    height: number;
    /** Uniform conversion from local CSS units to world units. */
    worldUnitsPerPixel?: number;
    plane?: "wall-x" | "wall-y" | "floor";
    camera: IsometricCamera;
    visible?: boolean;
    zIndex?: number;
}
export declare function isometricSurface(options: IsometricSurfaceOptions): SurfacePose;
/** Retained DOM surface: transform/layout are bound, content is never rasterized or re-created.
 * The game owns depth/occlusion via visible/zIndex. This is not a Pixi texture or a depth-buffer mesh.
 */
export declare function WorldSurface(options: Omit<Props, "hidden"> & {
    pose: Value<SurfacePose>;
}, ...children: Child[]): ElementNode;
