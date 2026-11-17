import { Panel } from "./nodes.js";
import { read } from "./reactive.js";
const finite = (...values) => values.every(Number.isFinite);
export function projectIsometric(point, camera) {
    const zoom = camera.zoom ?? 1;
    if (!finite(point.x, point.y, point.z, camera.origin.x, camera.origin.y, zoom) || zoom <= 0)
        throw new Error("UIF_PROJECTION: invalid camera or world point");
    return { x: camera.origin.x + (point.x - point.y) * Math.sqrt(3) / 2 * zoom, y: camera.origin.y + ((point.x + point.y) / 2 - point.z) * zoom };
}
export function surfaceMatrix(pose) {
    if (!finite(pose.width, pose.height, pose.origin.x, pose.origin.y, pose.xAxis.x, pose.xAxis.y, pose.yAxis.x, pose.yAxis.y) || pose.width <= 0 || pose.height <= 0)
        throw new Error("UIF_SURFACE: dimensions must be positive and coordinates finite");
    const a = pose.xAxis.x / pose.width, b = pose.xAxis.y / pose.width, c = pose.yAxis.x / pose.height, d = pose.yAxis.y / pose.height;
    if (Math.abs(a * d - b * c) < 1e-10)
        throw new Error("UIF_SURFACE: projected axes must not be collinear");
    return [a, b, c, d, pose.origin.x, pose.origin.y];
}
export function surfaceTransform(pose) { return `matrix(${surfaceMatrix(pose).join(",")})`; }
/** Inverse of the same affine matrix used by DOM rendering. */
export function surfaceToLocal(pose, point) {
    if (!finite(point.x, point.y))
        throw new Error("UIF_SURFACE: invalid input point");
    const [a, b, c, d, e, f] = surfaceMatrix(pose), x = point.x - e, y = point.y - f, determinant = a * d - b * c;
    return { x: (d * x - c * y) / determinant, y: (-b * x + a * y) / determinant };
}
export function isometricSurface(options) {
    const { position, camera, width, height } = options, scale = options.worldUnitsPerPixel ?? 1;
    if (!Number.isFinite(scale) || scale <= 0)
        throw new Error("UIF_SURFACE: worldUnitsPerPixel must be positive");
    const origin = projectIsometric(position, camera);
    const plane = options.plane ?? "wall-x";
    if (!["wall-x", "wall-y", "floor"].includes(plane))
        throw new Error("UIF_SURFACE: unsupported plane");
    const across = projectIsometric({ ...position, x: position.x + (plane !== "wall-y" ? width * scale : 0), y: position.y + (plane === "wall-y" ? width * scale : 0) }, camera);
    const down = projectIsometric({ ...position, y: position.y + (plane === "floor" ? height * scale : 0), z: position.z - (plane !== "floor" ? height * scale : 0) }, camera);
    const pose = { width, height, origin, xAxis: { x: across.x - origin.x, y: across.y - origin.y }, yAxis: { x: down.x - origin.x, y: down.y - origin.y }, visible: options.visible, zIndex: options.zIndex };
    surfaceMatrix(pose);
    return pose;
}
/** Retained DOM surface: transform/layout are bound, content is never rasterized or re-created.
 * The game owns depth/occlusion via visible/zIndex. This is not a Pixi texture or a depth-buffer mesh.
 */
export function WorldSurface(options, ...children) {
    const { pose, style, ...props } = options;
    return Panel({ ...props, hidden: () => read(pose).visible === false, style: { ...style,
            position: "absolute", left: 0, top: 0, transformOrigin: "0 0", width: () => read(pose).width,
            height: () => read(pose).height, transform: () => surfaceTransform(read(pose)), zIndex: () => read(pose).zIndex ?? 0,
        } }, ...children);
}
//# sourceMappingURL=surface.js.map