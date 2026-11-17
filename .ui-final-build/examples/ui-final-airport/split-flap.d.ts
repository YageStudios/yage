export interface AirportFlight {
    readonly id: string;
    readonly flight: string;
    readonly destination: string;
    readonly gate: string;
    readonly time?: string;
    readonly status: "EARLY DEPARTURE" | "EARLY" | "ON TIME" | "BOARDING" | "DELAYED" | "DEPARTED" | "GATE OPEN";
}
export interface BillboardState {
    readonly title: string;
    readonly message: string;
    readonly flights: readonly AirportFlight[];
    readonly selectedId?: string;
    readonly flipMs?: number;
    readonly powered?: boolean;
}
export interface BillboardEvents {
    selectFlight: {
        id: string;
    };
}
export declare const BILLBOARD_WIDTH = 940;
export declare const BILLBOARD_HEIGHT = 316;
/** Ported from sky-harbor-splitflap.html: column-major perspective × rotateX. */
export declare function flapMatrix(degrees: number, perspective?: number): string;
export declare const SplitFlapBillboard: import("../../engine/ui/final/html").HTMLComponent<BillboardState, BillboardEvents>;
