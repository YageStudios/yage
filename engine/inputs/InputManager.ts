/* eslint-disable @typescript-eslint/ban-types */
export enum InputEventData {
  ARROW_DOWN,
  ARROW_UP,
  ARROW_LEFT,
  ARROW_RIGHT,
}

export enum EventType {
  KEY_DOWN = "KEY_DOWN",
}

export enum MappedKeys {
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
  TAB = "tab",
}

export type KeyMap = Map<string, boolean>;
export type PointerState = { mousePosition: { x: number; y: number }; buttons: number; active: boolean };

export type EventRecord = { playerId: string; key: MappedKeys; value: boolean };

export enum InputEventType {
  ANY,
  TOUCH,
  KEYBOARD,
  GAMEPAD,
  MOUSE,
}

export class KeyMapInput {
  keyMap: KeyMap;

  clone(): KeyMapInput {
    const clone = new KeyMapInput();
    clone.keyMap = new Map(this.keyMap);
    return clone;
  }
}
export class InputManager {
  public keyMap: KeyMap;
  private pointerState: PointerState = { mousePosition: { x: 0, y: 0 }, buttons: 0, active: false };

  private keyMapsByType: { [key: string]: KeyMap[] } = {};

  private changes: { [key: string]: boolean } = {};
  private keyListeners: Function[] = [];
  private keyListenerPriorities = new WeakMap<Function, number>();
  private inputStateChangedListeners: ((keys: KeyMap, events: string[]) => void)[] = [];

  public getKeyMap(type?: InputEventType, typeIndex: number = 0): KeyMap {
    return this.clone(type, typeIndex);
  }

  public setPointerState(x: number, y: number, buttons: number): void {
    this.pointerState.mousePosition.x = x;
    this.pointerState.mousePosition.y = y;
    this.pointerState.buttons = buttons;
    this.pointerState.active = true;
  }

  private wheel = { x: 0, y: 0 };

  /** The pointer left the element (or was cancelled): keeps its last position, clears buttons. */
  public setPointerInactive(): void {
    this.pointerState.buttons = 0;
    this.pointerState.active = false;
  }

  /** Accumulates wheel movement in pixels until consumeWheelDelta(). */
  public addWheelDelta(x: number, y: number): void {
    this.wheel.x += x;
    this.wheel.y += y;
  }

  /** The wheel movement since the last call (pixels; +y scrolls down), then resets it. */
  public consumeWheelDelta(): { x: number; y: number } {
    const delta = { x: this.wheel.x, y: this.wheel.y };
    this.wheel.x = 0;
    this.wheel.y = 0;
    return delta;
  }

  public clearPointerState(): void {
    this.setPointerInactive();
    this.pointerState.mousePosition.x = 0;
    this.pointerState.mousePosition.y = 0;
  }

  public copyPointerState(target: { mousePosition: { x: number; y: number }; buttons: number; mouseActive: boolean }) {
    const { mousePosition, active, buttons } = this.pointerState;
    target.mousePosition.x = mousePosition.x;
    target.mousePosition.y = mousePosition.y;
    target.mouseActive = active;
    target.buttons = buttons;
  }

  public getPointerState(): PointerState {
    return {
      mousePosition: { ...this.pointerState.mousePosition },
      buttons: this.pointerState.buttons,
      active: this.pointerState.active,
    };
  }

  constructor(public combineKeyMaps = true) {
    this.keyMap = InputManager.buildKeyMap();
  }

  public toKeyMap(obj: { [key: string]: boolean }) {
    const keyMap = InputManager.buildKeyMap();
    for (const key in obj) {
      keyMap.set(key as any, obj[key]);
    }
    return keyMap;
  }

  clone(eventType?: InputEventType, typeIndex = 0): KeyMap {
    const clone = InputManager.buildKeyMap();

    let keyMap: KeyMap;
    if (this.combineKeyMaps || !eventType) {
      keyMap = this.keyMap;
    } else {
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

  public static buildKeyMap(): KeyMap {
    return new Map<string, boolean>();
  }

  public addKeyListener(
    listener: (key: string, keyPressed: boolean, eventType: InputEventType, typeIndex: number, e?: Event) => void | boolean,
    priority = 0
  ): () => void {
    if (!Number.isFinite(priority)) throw new Error("Input listener priority must be finite");
    this.keyListenerPriorities.set(listener, priority);
    const index = this.keyListeners.findIndex(existing => (this.keyListenerPriorities.get(existing) ?? 0) <= priority);
    this.keyListeners.splice(index < 0 ? this.keyListeners.length : index, 0, listener);
    return () => {
      this.keyListeners = this.keyListeners.filter((l) => l !== listener);
    };
  }

  public removeKeyListener(
    listener: (key: string, keyPressed: boolean, eventType: InputEventType, typeIndex: number, e?: Event) => void
  ): void {
    this.keyListeners = this.keyListeners.filter((l) => l !== listener);
  }

  public onInputStateChanged(cb: (keys: KeyMap, events: string[]) => void): () => void {
    this.inputStateChangedListeners.push(cb);
    return () => {
      this.inputStateChangedListeners = this.inputStateChangedListeners.filter((l) => l !== cb);
    };
  }

  dispatchEvent = (key: string, keyPressed: boolean, eventType: InputEventType, typeIndex = 0, e?: Event) => {
    let keyMap: KeyMap;

    if (this.keyListeners.some((listener) => listener(key, keyPressed, eventType, typeIndex, e) === false)) {
      return;
    }

    if (this.combineKeyMaps) {
      keyMap = this.keyMap;
    } else {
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
    } else {
      keyMap.delete(key);
    }

    if (this.inputStateChangedListeners.length > 0) {
      this.inputStateChangedListeners.forEach((listener) => listener(this.keyMap, [key]));
    }
  };

  keyMapToJsonObject(keyMap: KeyMap): { [key: string]: boolean } {
    const obj: { [key: string]: boolean } = {};
    keyMap.forEach((value, key) => {
      if (value) {
        obj[key] = value;
      }
    });
    return obj;
  }

  keyPressed(key: string, eventType?: InputEventType, typeIndex = 0) {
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
