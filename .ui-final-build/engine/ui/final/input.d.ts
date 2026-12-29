import { InputEventType, type InputManager } from "../../inputs/InputManager";
import type { UIFinal } from "./runtime";
import type { NavigationAction } from "./nodes";
import type { Dispose } from "./reactive";
export interface InputBridgeOptions {
    /** Explicit menu ownership is recommended. By default, an active modal or native focus in the root owns input. */
    active?: () => boolean;
    playerForDevice?: (type: InputEventType, device: number) => number | undefined;
    keys?: Readonly<Record<string, NavigationAction>>;
    repeatDelayMs?: number;
    repeatIntervalMs?: number;
    captureUnmapped?: boolean;
}
/** Installs ahead of legacy UI listeners; key releases ALWAYS pass through to clear previously-held gameplay inputs. */
export declare function connectInput(manager: InputManager, ui: UIFinal, options?: InputBridgeOptions): Dispose;
