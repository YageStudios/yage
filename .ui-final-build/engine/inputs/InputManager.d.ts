export declare enum InputEventData {
    ARROW_DOWN = 0,
    ARROW_UP = 1,
    ARROW_LEFT = 2,
    ARROW_RIGHT = 3
}
export declare enum EventType {
    KEY_DOWN = "KEY_DOWN"
}
export declare enum MappedKeys {
    ARROW_DOWN = "down",
    ARROW_UP = "up",
    ARROW_LEFT = "left",
    ARROW_RIGHT = "right",
    ARROW_DOWN_ALT = "s",
    ARROW_UP_ALT = "w",
    ARROW_LEFT_ALT = "a",
    ARROW_RIGHT_ALT = "d",
    ARROW_DOWN_ALT2 = "k",
    ARROW_UP_ALT2 = "i",
    ARROW_LEFT_ALT2 = "j",
    ARROW_RIGHT_ALT2 = "l",
    INTERACT = "e",
    USE = "q",
    SPACE = "space",
    SHIFT = "shift",
    ESC = "escape",
    TILDE = "`",
    TAB = "tab"
}
export type KeyMap = Map<string, boolean>;
export type PointerState = {
    mousePosition: {
        x: number;
        y: number;
    };
    buttons: number;
    active: boolean;
};
export type EventRecord = {
    playerId: string;
    key: MappedKeys;
    value: boolean;
};
export declare enum InputEventType {
    ANY = 0,
    TOUCH = 1,
    KEYBOARD = 2,
    GAMEPAD = 3,
    MOUSE = 4
}
export declare class KeyMapInput {
    keyMap: KeyMap;
    clone(): KeyMapInput;
}
export declare class InputManager {
    combineKeyMaps: boolean;
    keyMap: KeyMap;
    private pointerState;
    private keyMapsByType;
    private changes;
    private keyListeners;
    private keyListenerPriorities;
    private inputStateChangedListeners;
    getKeyMap(type?: InputEventType, typeIndex?: number): KeyMap;
    setPointerState(x: number, y: number, buttons: number): void;
    private wheel;
    /** The pointer left the element (or was cancelled): keeps its last position, clears buttons. */
    setPointerInactive(): void;
    /** Accumulates wheel movement in pixels until consumeWheelDelta(). */
    addWheelDelta(x: number, y: number): void;
    /** The wheel movement since the last call (pixels; +y scrolls down), then resets it. */
    consumeWheelDelta(): {
        x: number;
        y: number;
    };
    clearPointerState(): void;
    copyPointerState(target: {
        mousePosition: {
            x: number;
            y: number;
        };
        buttons: number;
        mouseActive: boolean;
    }): void;
    getPointerState(): PointerState;
    constructor(combineKeyMaps?: boolean);
    toKeyMap(obj: {
        [key: string]: boolean;
    }): KeyMap;
    clone(eventType?: InputEventType, typeIndex?: number): KeyMap;
    static buildKeyMap(): KeyMap;
    addKeyListener(listener: (key: string, keyPressed: boolean, eventType: InputEventType, typeIndex: number, e?: Event) => void | boolean, priority?: number): () => void;
    removeKeyListener(listener: (key: string, keyPressed: boolean, eventType: InputEventType, typeIndex: number, e?: Event) => void): void;
    onInputStateChanged(cb: (keys: KeyMap, events: string[]) => void): () => void;
    dispatchEvent: (key: string, keyPressed: boolean, eventType: InputEventType, typeIndex?: number, e?: Event) => void;
    keyMapToJsonObject(keyMap: KeyMap): {
        [key: string]: boolean;
    };
    keyPressed(key: string, eventType?: InputEventType, typeIndex?: number): boolean;
}
