import { UIFinal, Model, CommandQueue } from "../../engine/ui/final/index";
interface Item {
    id: number;
    name: string;
    category: string;
    rarity: string;
    power: number;
    mass: number;
}
/** Functional, asset-free inventory showcase. No Pixi or third-party UI dependency is needed. */
export declare function createUIFinalDemo(host?: HTMLElement): {
    ui: UIFinal;
    model: Model<{
        credits: number;
        equipped: string;
        status: string;
    }>;
    query: import("../../engine/ui/final/reactive").Signal<string>;
    category: import("../../engine/ui/final/reactive").Signal<string>;
    selected: import("../../engine/ui/final/reactive").Signal<Item>;
    visible: import("../../engine/ui/final/reactive").Computed<Item[]>;
    queue: CommandQueue;
    dispose: () => void;
};
export {};
