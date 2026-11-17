import { UIFinal, CommandQueue, type SurfacePose } from "../../engine/ui/final/index";
import { type BillboardState } from "./split-flap";
export declare const initialBillboard: BillboardState;
export declare function createAirportDemo(host?: HTMLElement, options?: {
    animate?: boolean;
}): {
    ui: UIFinal;
    board: import("../../engine/ui/final/reactive").Signal<BillboardState>;
    draft: import("../../engine/ui/final/reactive").Signal<string>;
    zoom: import("../../engine/ui/final/reactive").Signal<number>;
    flat: import("../../engine/ui/final/reactive").Signal<boolean>;
    commands: CommandQueue;
    pose: import("../../engine/ui/final/reactive").Computed<SurfacePose>;
    revision: import("../../engine/ui/final/reactive").Signal<number>;
    step(dt?: number): void;
    dispose(): void;
};
