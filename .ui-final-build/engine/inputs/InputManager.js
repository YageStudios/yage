/* eslint-disable @typescript-eslint/ban-types */
export var InputEventData;
(function (InputEventData) {
    InputEventData[InputEventData["ARROW_DOWN"] = 0] = "ARROW_DOWN";
    InputEventData[InputEventData["ARROW_UP"] = 1] = "ARROW_UP";
    InputEventData[InputEventData["ARROW_LEFT"] = 2] = "ARROW_LEFT";
    InputEventData[InputEventData["ARROW_RIGHT"] = 3] = "ARROW_RIGHT";
})(InputEventData || (InputEventData = {}));
export var EventType;
(function (EventType) {
    EventType["KEY_DOWN"] = "KEY_DOWN";
})(EventType || (EventType = {}));
export var MappedKeys;
(function (MappedKeys) {
    MappedKeys["ARROW_DOWN"] = "down";
    MappedKeys["ARROW_UP"] = "up";
    MappedKeys["ARROW_LEFT"] = "left";
    MappedKeys["ARROW_RIGHT"] = "right";
    MappedKeys["ARROW_DOWN_ALT"] = "s";
    MappedKeys["ARROW_UP_ALT"] = "w";
    MappedKeys["ARROW_LEFT_ALT"] = "a";
    MappedKeys["ARROW_RIGHT_ALT"] = "d";
    MappedKeys["ARROW_DOWN_ALT2"] = "k";
    MappedKeys["ARROW_UP_ALT2"] = "i";
    MappedKeys["ARROW_LEFT_ALT2"] = "j";
    MappedKeys["ARROW_RIGHT_ALT2"] = "l";
    MappedKeys["INTERACT"] = "e";
    MappedKeys["USE"] = "q";
    MappedKeys["SPACE"] = "space";
    MappedKeys["SHIFT"] = "shift";
    MappedKeys["ESC"] = "escape";
    MappedKeys["TILDE"] = "`";
    MappedKeys["TAB"] = "tab";
})(MappedKeys || (MappedKeys = {}));
export var InputEventType;
(function (InputEventType) {
    InputEventType[InputEventType["ANY"] = 0] = "ANY";
    InputEventType[InputEventType["TOUCH"] = 1] = "TOUCH";
    InputEventType[InputEventType["KEYBOARD"] = 2] = "KEYBOARD";
    InputEventType[InputEventType["GAMEPAD"] = 3] = "GAMEPAD";
    InputEventType[InputEventType["MOUSE"] = 4] = "MOUSE";
})(InputEventType || (InputEventType = {}));
export class KeyMapInput {
    clone() {
        const clone = new KeyMapInput();
        clone.keyMap = new Map(this.keyMap);
        return clone;
    }
}
export class InputManager {
    getKeyMap(type, typeIndex = 0) {
        return this.clone(type, typeIndex);
    }
    setPointerState(x, y, buttons) {
        this.pointerState.mousePosition.x = x;
        this.pointerState.mousePosition.y = y;
        this.pointerState.buttons = buttons;
        this.pointerState.active = true;
    }
    /** The pointer left the element (or was cancelled): keeps its last position, clears buttons. */
    setPointerInactive() {
        this.pointerState.buttons = 0;
        this.pointerState.active = false;
    }
    /** Accumulates wheel movement in pixels until consumeWheelDelta(). */
    addWheelDelta(x, y) {
        this.wheel.x += x;
        this.wheel.y += y;
    }
    /** The wheel movement since the last call (pixels; +y scrolls down), then resets it. */
    consumeWheelDelta() {
        const delta = { x: this.wheel.x, y: this.wheel.y };
        this.wheel.x = 0;
        this.wheel.y = 0;
        return delta;
    }
    clearPointerState() {
        this.setPointerInactive();
        this.pointerState.mousePosition.x = 0;
        this.pointerState.mousePosition.y = 0;
    }
    copyPointerState(target) {
        const { mousePosition, active, buttons } = this.pointerState;
        target.mousePosition.x = mousePosition.x;
        target.mousePosition.y = mousePosition.y;
        target.mouseActive = active;
        target.buttons = buttons;
    }
    getPointerState() {
        return {
            mousePosition: { ...this.pointerState.mousePosition },
            buttons: this.pointerState.buttons,
            active: this.pointerState.active,
        };
    }
    constructor(combineKeyMaps = true) {
        this.combineKeyMaps = combineKeyMaps;
        this.pointerState = { mousePosition: { x: 0, y: 0 }, buttons: 0, active: false };
        this.keyMapsByType = {};
        this.changes = {};
        this.keyListeners = [];
        this.keyListenerPriorities = new WeakMap();
        this.inputStateChangedListeners = [];
        this.wheel = { x: 0, y: 0 };
        this.dispatchEvent = (key, keyPressed, eventType, typeIndex = 0, e) => {
            let keyMap;
            if (this.keyListeners.some((listener) => listener(key, keyPressed, eventType, typeIndex, e) === false)) {
                return;
            }
            if (this.combineKeyMaps) {
                keyMap = this.keyMap;
            }
            else {
                if (!this.keyMapsByType[eventType]) {
                    this.keyMapsByType[eventType] = [];
                }
                if (!this.keyMapsByType[eventType][typeIndex]) {
                    this.keyMapsByType[eventType][typeIndex] = InputManager.buildKeyMap();
                }
                keyMap = this.keyMapsByType[eventType][typeIndex];
            }
            if (keyPressed) {
                keyMap.set(key, keyPressed);
            }
            else {
                keyMap.delete(key);
            }
            if (this.inputStateChangedListeners.length > 0) {
                this.inputStateChangedListeners.forEach((listener) => listener(this.keyMap, [key]));
            }
        };
        this.keyMap = InputManager.buildKeyMap();
    }
    toKeyMap(obj) {
        const keyMap = InputManager.buildKeyMap();
        for (const key in obj) {
            keyMap.set(key, obj[key]);
        }
        return keyMap;
    }
    clone(eventType, typeIndex = 0) {
        const clone = InputManager.buildKeyMap();
        let keyMap;
        if (this.combineKeyMaps || !eventType) {
            keyMap = this.keyMap;
        }
        else {
            if (!this.keyMapsByType[eventType]) {
                this.keyMapsByType[eventType] = [];
            }
            if (!this.keyMapsByType[eventType][typeIndex]) {
                this.keyMapsByType[eventType][typeIndex] = InputManager.buildKeyMap();
            }
            keyMap = this.keyMapsByType[eventType][typeIndex];
        }
        keyMap.forEach((value, key) => {
            clone.set(key, value);
        });
        return clone;
    }
    static buildKeyMap() {
        return new Map();
    }
    addKeyListener(listener, priority = 0) {
        if (!Number.isFinite(priority))
            throw new Error("Input listener priority must be finite");
        this.keyListenerPriorities.set(listener, priority);
        const index = this.keyListeners.findIndex(existing => (this.keyListenerPriorities.get(existing) ?? 0) <= priority);
        this.keyListeners.splice(index < 0 ? this.keyListeners.length : index, 0, listener);
        return () => {
            this.keyListeners = this.keyListeners.filter((l) => l !== listener);
        };
    }
    removeKeyListener(listener) {
        this.keyListeners = this.keyListeners.filter((l) => l !== listener);
    }
    onInputStateChanged(cb) {
        this.inputStateChangedListeners.push(cb);
        return () => {
            this.inputStateChangedListeners = this.inputStateChangedListeners.filter((l) => l !== cb);
        };
    }
    keyMapToJsonObject(keyMap) {
        const obj = {};
        keyMap.forEach((value, key) => {
            if (value) {
                obj[key] = value;
            }
        });
        return obj;
    }
    keyPressed(key, eventType, typeIndex = 0) {
        if (eventType === undefined) {
            eventType = InputEventType.KEYBOARD;
        }
        if (this.combineKeyMaps || eventType === InputEventType.ANY) {
            return !!this.keyMap.get(key);
        }
        if (!this.keyMapsByType[eventType]) {
            return false;
        }
        if (!this.keyMapsByType[eventType][typeIndex]) {
            return false;
        }
        return !!this.keyMapsByType[eventType][typeIndex].get(key);
    }
}
//# sourceMappingURL=InputManager.js.map